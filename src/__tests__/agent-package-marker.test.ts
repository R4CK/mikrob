// agent-package/marker.ts (card a7af3fe5, subtask 2a): install marker and shell predicates ported from
// upstream (upstream/develop @ 00113df82, src/web/agent-package/marker.ts). Pins the security-relevant
// predicates: the package-shell byte prefix, the empty-file byte class, installable-name validation,
// directory-identity comparison (TOCTOU guard for a reused/recreated agents/<name> dir), and the marker
// state machine (installMarkerState) that decides whether an install marker hides an agent name.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const mockRoot = vi.hoisted(() => {
  const os = require('node:os') as typeof import('node:os')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'marveen-marker-test-root-'))
})

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, PROJECT_ROOT: mockRoot, STORE_DIR: join(mockRoot, 'store'), MAIN_AGENT_ID: 'marveen' }
})

const {
  PACKAGE_SHELL_PREFIX_TEXT, packageShellPrefixBytes, startsWithPackageShell, isBlankBytes,
  hasPackageManifestFile, isInstallableName, isReservedName, agentsBaseDir, installingDir,
  markerPathOf, sameDirIdentity, dirIdentityOf, parseMarker, installMarkerState, isHiddenByInstallMarker,
  markerNames,
} = await import('../web/agent-package/marker.js')

describe('startsWithPackageShell', () => {
  it('matches the exact prefix bytes', () => {
    expect(startsWithPackageShell(packageShellPrefixBytes())).toBe(true)
    expect(startsWithPackageShell(Buffer.from(PACKAGE_SHELL_PREFIX_TEXT + 'extra', 'utf8'))).toBe(true)
  })

  it('rejects anything shorter or different', () => {
    expect(startsWithPackageShell(Buffer.from('@PACKAGE.md\n', 'utf8'))).toBe(false)
    expect(startsWithPackageShell(Buffer.from('', 'utf8'))).toBe(false)
    expect(startsWithPackageShell(Buffer.from('not the prefix at all, but long enough', 'utf8'))).toBe(false)
  })
})

describe('isBlankBytes', () => {
  it('accepts only the six ASCII whitespace bytes, including empty', () => {
    expect(isBlankBytes(Buffer.from('', 'utf8'))).toBe(true)
    expect(isBlankBytes(Buffer.from(' \t\n\v\f\r', 'utf8'))).toBe(true)
  })

  it('rejects a BOM or any non-whitespace byte', () => {
    expect(isBlankBytes(Buffer.from('﻿', 'utf8'))).toBe(false)
    expect(isBlankBytes(Buffer.from('x', 'utf8'))).toBe(false)
  })
})

describe('isInstallableName / isReservedName', () => {
  it('accepts a well-formed slug', () => {
    expect(isInstallableName('agent-7')).toBe(true)
  })

  it('rejects names that fail the slug shape or sanitize fixed-point', () => {
    expect(isInstallableName('A')).toBe(false)
    expect(isInstallableName('x')).toBe(false)
  })

  it('rejects reserved names (the main agent id)', () => {
    expect(isReservedName('marveen')).toBe(true)
  })
})

describe('sameDirIdentity', () => {
  it('matches on dev+ino when birth time is unreliable (equals ctime/mtime)', () => {
    const marker = { dev: '1', ino: '2', birthtimeNs: '999' }
    const st = { dev: 1n, ino: 2n, birthtimeNs: 100n, ctimeNs: 100n, mtimeNs: 100n }
    expect(sameDirIdentity(marker, st)).toBe(true)
  })

  it('requires birth time to match when it is reliable', () => {
    const marker = { dev: '1', ino: '2', birthtimeNs: '999' }
    const reliable = { dev: 1n, ino: 2n, birthtimeNs: 50n, ctimeNs: 100n, mtimeNs: 200n }
    expect(sameDirIdentity(marker, reliable)).toBe(false)
    expect(sameDirIdentity({ ...marker, birthtimeNs: '50' }, reliable)).toBe(true)
  })

  it('rejects a dev/ino mismatch outright (the directory was recreated)', () => {
    const marker = { dev: '1', ino: '2', birthtimeNs: '50' }
    const st = { dev: 1n, ino: 999n, birthtimeNs: 50n, ctimeNs: 100n, mtimeNs: 200n }
    expect(sameDirIdentity(marker, st)).toBe(false)
  })
})

describe('parseMarker', () => {
  it('parses a valid inode-less marker', () => {
    const text = JSON.stringify({ slug: 'pkg', version: '1.0.0', startedAt: '2026-12-13T00:00:00Z', pid: 123 })
    expect(parseMarker(text, 'pkg')).toEqual({ slug: 'pkg', version: '1.0.0', startedAt: '2026-12-13T00:00:00Z', pid: 123 })
  })

  it('rejects a marker whose slug does not match the file name', () => {
    const text = JSON.stringify({ slug: 'other', version: '1.0.0', startedAt: '2026-12-13T00:00:00Z', pid: 123 })
    expect(parseMarker(text, 'pkg')).toBeNull()
  })

  it('rejects malformed JSON and a marker with a non-decimal inode field', () => {
    expect(parseMarker('not json', 'pkg')).toBeNull()
    const text = JSON.stringify({ slug: 'pkg', version: '1.0.0', startedAt: 'x', pid: 1, dev: '1', ino: 'not-decimal', birthtimeNs: '1' })
    expect(parseMarker(text, 'pkg')).toBeNull()
  })
})

describe('installMarkerState / isHiddenByInstallMarker (filesystem-backed)', () => {
  it('reports none when no marker file exists', () => {
    expect(installMarkerState('no-such-agent-xyz').kind).toBe('none')
    expect(isHiddenByInstallMarker('no-such-agent-xyz')).toBe(false)
  })

  it('an inode-less marker with no directory yet is valid pre-dir, and hides the name', () => {
    const name = 'pkg-pending'
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(markerPathOf(name), JSON.stringify({ slug: name, version: '1.0.0', startedAt: 'now', pid: process.pid }))
    expect(installMarkerState(name)).toEqual({ kind: 'valid', phase: 'pre-dir' })
    expect(isHiddenByInstallMarker(name)).toBe(true)
    expect(markerNames()).toContain(name)
  })

  it('a marker for an un-installable name is invalid (bad_name), even if the file exists', () => {
    const name = 'A-Bad-Name'
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(markerPathOf(name), JSON.stringify({ slug: name, version: '1.0.0', startedAt: 'now', pid: process.pid }))
    expect(installMarkerState(name)).toEqual({ kind: 'invalid', why: 'bad_name' })
    expect(isHiddenByInstallMarker(name)).toBe(false)
  })

  it('a post-dir marker whose directory identity no longer matches is invalid (identity_mismatch)', () => {
    const name = 'pkg-moved'
    const dir = join(agentsBaseDir(), name)
    mkdirSync(dir, { recursive: true })
    const real = dirIdentityOf(dir)
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(markerPathOf(name), JSON.stringify({
      slug: name, version: '1.0.0', startedAt: 'now', pid: process.pid,
      dev: real.dev, ino: String(BigInt(real.ino) + 1n), birthtimeNs: real.birthtimeNs,
    }))
    expect(installMarkerState(name)).toEqual({ kind: 'invalid', why: 'identity_mismatch' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('a post-dir marker with a matching identity and a shell-prefixed CLAUDE.md with no launch trace is valid', () => {
    const name = 'pkg-installed'
    const dir = join(agentsBaseDir(), name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'CLAUDE.md'), PACKAGE_SHELL_PREFIX_TEXT + 'persona here\n')
    const real = dirIdentityOf(dir)
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(markerPathOf(name), JSON.stringify({
      slug: name, version: '1.0.0', startedAt: 'now', pid: process.pid,
      dev: real.dev, ino: real.ino, birthtimeNs: real.birthtimeNs,
    }))
    expect(installMarkerState(name)).toEqual({ kind: 'valid', phase: 'post-dir' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('a finished install (launch trace present) is invalid (launch_trace), not hidden', () => {
    const name = 'pkg-launched'
    const dir = join(agentsBaseDir(), name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'CLAUDE.md'),
      PACKAGE_SHELL_PREFIX_TEXT + '<!-- BEGIN GENERATED: fleet-roster (auto-generated, do not edit by hand) -->\n',
    )
    const real = dirIdentityOf(dir)
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(markerPathOf(name), JSON.stringify({
      slug: name, version: '1.0.0', startedAt: 'now', pid: process.pid,
      dev: real.dev, ino: real.ino, birthtimeNs: real.birthtimeNs,
    }))
    expect(installMarkerState(name)).toEqual({ kind: 'invalid', why: 'launch_trace' })
    expect(isHiddenByInstallMarker(name)).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('hasPackageManifestFile', () => {
  const root = mkdtempSync(join(tmpdir(), 'marveen-marker-manifest-test-'))

  it('is false when there is no manifest file', () => {
    expect(hasPackageManifestFile(root)).toBe(false)
  })

  it('is true when the manifest file exists and is non-empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marveen-marker-manifest2-'))
    mkdirSync(join(dir, '.package'), { recursive: true })
    writeFileSync(join(dir, '.package', 'manifest.json'), '{"x":1}')
    expect(hasPackageManifestFile(dir)).toBe(true)
  })

  it('fails closed: a manifest entry that is not a regular file still counts as present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marveen-marker-manifest3-'))
    mkdirSync(join(dir, '.package', 'manifest.json'), { recursive: true })
    expect(hasPackageManifestFile(dir)).toBe(true)
  })
})
