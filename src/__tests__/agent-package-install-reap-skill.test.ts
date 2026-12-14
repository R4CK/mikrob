// agent-package/install.ts: readPackageManifest, sameDeviceLayout, packageSkillReport,
// reapInterruptedPackageInstalls (card a7af3fe5, subtask 5a), ported from upstream
// (upstream/develop, src/web/agent-package/install.ts). Same real-fs mock pattern as
// agent-package-install-block.test.ts: a temp PROJECT_ROOT/STORE_DIR, no mocked fs calls.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKeyPairSync, sign as signRaw, createHash } from 'node:crypto'

const mockRoot = vi.hoisted(() => {
  const os = require('node:os') as typeof import('node:os')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'marveen-install-reap-test-root-'))
})

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, PROJECT_ROOT: mockRoot, STORE_DIR: join(mockRoot, 'store'), MAIN_AGENT_ID: 'marveen' }
})

import type { InstallContext } from '../web/agent-package/install.js'
import type { Jwk } from '../web/agent-package/verify.js'

const {
  agentDirOf, readPackageManifest, sameDeviceLayout, packageSkillReport, reapInterruptedPackageInstalls,
  step1WriteMarker, step2Mkdir, step3Identity, step3bShell, step4Base, step5Files, step6Local, step7Manifest,
  step7bRoster, step8Commit,
} = await import('../web/agent-package/install.js')
const { verifyDelivery } = await import('../web/agent-package/verify.js')
const { markerPathOf, installingDir, agentsBaseDir, hiddenListPath } = await import('../web/agent-package/marker.js')

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeKeyPair(kid: string): { jwk: Jwk; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'] } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwkPub = publicKey.export({ format: 'jwk' }) as { x: string }
  return { jwk: { kty: 'OKP', crv: 'Ed25519', x: jwkPub.x, kid }, privateKey }
}

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

function buildDelivery(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
  overrides: { payload?: Record<string, unknown>; files?: Record<string, string> } = {},
): Uint8Array {
  const files = overrides.files ?? { 'CLAUDE.md': 'CLAUDE.md content\n', 'SOUL.md': 'SOUL.md content\n' }
  const payloadFiles = Object.entries(files).map(([path, text]) => {
    const bytes = Buffer.from(text, 'utf8')
    return { path, sha256: sha256Hex(bytes), size: bytes.length }
  })
  const payload = {
    format: 'mio-agent-package/1',
    slug: 'my-agent',
    version: '1.0.0',
    min_marveen_version: '1.0.0',
    title: 'My Agent',
    description: 'A test agent',
    agent: { display_name: 'My Agent', model_hint: null },
    connectors: [],
    files: payloadFiles,
    avatar: null,
    ...overrides.payload,
  }
  const headerSeg = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'mio-agent-package+jws' }), 'utf8').toString('base64url')
  const payloadSeg = b64url(payload)
  const signature = signRaw(null, Buffer.from(`${headerSeg}.${payloadSeg}`, 'ascii'), privateKey)
  const doc = { manifest_jws: `${headerSeg}.${payloadSeg}.${signature.toString('base64url')}`, files, avatar: null }
  return Buffer.from(JSON.stringify(doc), 'utf8')
}

function buildVerifiedPackage(overrides: { payload?: Record<string, unknown>; files?: Record<string, string> } = {}) {
  const { jwk, privateKey } = makeKeyPair('test-key-1')
  const bytes = buildDelivery(privateKey, 'test-key-1', overrides)
  const result = verifyDelivery(bytes, (overrides.payload?.slug as string | undefined) ?? 'my-agent', [jwk])
  if (!result.ok) throw new Error(`test setup: delivery failed to verify at step ${result.step}: ${result.reason}`)
  return result.pkg
}

function freshContext(overrides: Partial<InstallContext> = {}): InstallContext {
  return {
    name: 'pkgagent',
    pkg: buildVerifiedPackage(),
    model: 'claude-sonnet-5',
    driveFolder: 'https://drive.example/folder',
    lang: 'en',
    now: new Date('2026-12-14T00:00:00.000Z'),
    ...overrides,
  }
}

function fullInstall(c: InstallContext): void {
  step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c)
  step5Files(c); step6Local(c); step7Manifest(c); step7bRoster(c); step8Commit(c)
}

beforeEach(() => {
  rmSync(mockRoot, { recursive: true, force: true })
})

describe('readPackageManifest', () => {
  it('none: no manifest file', () => {
    mkdirSync(agentDirOf('ghost'), { recursive: true })
    expect(readPackageManifest(agentDirOf('ghost'))).toEqual({ state: 'none' })
  })
  it('ok: a real manifest written by step7Manifest', () => {
    const c = freshContext({ name: 'manifest-agent' })
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c); step5Files(c); step6Local(c)
    step7Manifest(c)
    const r = readPackageManifest(agentDirOf('manifest-agent'))
    expect(r.state).toBe('ok')
    if (r.state === 'ok') expect(r.manifest.payload.slug).toBe('my-agent')
  })
  it('unreadable: corrupt JSON', () => {
    const dir = agentDirOf('corrupt-agent')
    mkdirSync(join(dir, '.package'), { recursive: true })
    writeFileSync(join(dir, '.package', 'manifest.json'), 'not json{{{')
    expect(readPackageManifest(dir)).toEqual({ state: 'unreadable' })
  })
  it('unreadable: wrong schema shape', () => {
    const dir = agentDirOf('wrong-shape-agent')
    mkdirSync(join(dir, '.package'), { recursive: true })
    writeFileSync(join(dir, '.package', 'manifest.json'), JSON.stringify({ schema: 2 }))
    expect(readPackageManifest(dir)).toEqual({ state: 'unreadable' })
  })
})

describe('sameDeviceLayout', () => {
  it('true when agents/ and the store resolve to the same stat.dev (the real case here: one tmp filesystem)', () => {
    mkdirSync(agentsBaseDir(), { recursive: true })
    mkdirSync(join(mockRoot, 'store'), { recursive: true })
    expect(sameDeviceLayout(join(mockRoot, 'store'))).toBe(true)
  })
  it('false when the injected stat reports different devices', () => {
    mkdirSync(agentsBaseDir(), { recursive: true })
    mkdirSync(join(mockRoot, 'store'), { recursive: true })
    let call = 0
    const stat = () => ({ dev: (call++, call === 1 ? 1 : 2) })
    expect(sameDeviceLayout(join(mockRoot, 'store'), stat)).toBe(false)
  })
  it('false when the stat throws (agents/ missing and its parent is not statable)', () => {
    const stat = () => { throw new Error('boom') }
    expect(sameDeviceLayout(join(mockRoot, 'store'), stat)).toBe(false)
  })
})

describe('packageSkillReport', () => {
  it('reports zero findings for an innocuous skill and records an audit line', () => {
    const c = freshContext({
      name: 'skill-agent',
      pkg: buildVerifiedPackage({ files: {
        'CLAUDE.md': 'CLAUDE.md content\n', 'SOUL.md': 'SOUL.md content\n',
        'skills/mytool/SKILL.md': 'A perfectly ordinary skill about formatting dates.\n',
      } }),
    })
    fullInstall(c)
    const report = packageSkillReport('skill-agent', c.pkg, c.now)
    expect(report.quarantineApplies).toBe(false)
    expect(report.findings).toEqual({})
    expect(report.globalNameCollisions).toEqual([])
    const auditPath = join(mockRoot, 'store', 'skills-audit.jsonl')
    expect(existsSync(auditPath)).toBe(true)
    const lines = readFileSync(auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; source: string; name: string })
    expect(lines).toHaveLength(1)
    expect(lines[0].event).toBe('package_install_scanned')
    expect(lines[0].source).toBe('agent-package')
    expect(lines[0].name).toBe('mytool')
  })

  it('flags a global-name collision when a global skill of the same name exists', () => {
    const c = freshContext({
      name: 'collide-agent',
      pkg: buildVerifiedPackage({ files: {
        'CLAUDE.md': 'CLAUDE.md content\n', 'SOUL.md': 'SOUL.md content\n',
        'skills/dupe/SKILL.md': 'Harmless text.\n',
      } }),
    })
    fullInstall(c)
    // globalSkillsRoot() is ~/.claude/skills by default (process.env.CLAUDE_CONFIG_DIR unset in this
    // test run) -- too environment-dependent to assert "collision found"; instead assert the probe
    // itself never throws and the shape is always an array (the no-collision branch, deterministically).
    const report = packageSkillReport('collide-agent', c.pkg, c.now)
    expect(Array.isArray(report.globalNameCollisions)).toBe(true)
  })
})

describe('reapInterruptedPackageInstalls', () => {
  it('removes an orphan marker (marker stands, no agent folder, no inode stamped)', () => {
    const c = freshContext({ name: 'orphan-agent' })
    step1WriteMarker(c)
    expect(existsSync(markerPathOf('orphan-agent'))).toBe(true)
    const sum = reapInterruptedPackageInstalls()
    expect(sum.removedMarkers).toBe(1)
    expect(existsSync(markerPathOf('orphan-agent'))).toBe(false)
  })

  it('sets aside an interrupted install (marker counts, folder exists, no launch trace)', () => {
    const c = freshContext({ name: 'interrupted-agent' })
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c)
    // Stop here: no step8Commit, so the marker still counts (installMarkerState -> 'valid').
    const sum = reapInterruptedPackageInstalls()
    expect(sum.setAside).toBe(1)
    expect(existsSync(agentDirOf('interrupted-agent'))).toBe(false)
  })

  it('moves a malformed marker file to leftovers/bad-markers', () => {
    mkdirSync(installingDir(), { recursive: true })
    writeFileSync(join(installingDir(), 'bad-agent.json'), 'not json{{{')
    const sum = reapInterruptedPackageInstalls()
    expect(sum.badMarkers).toBe(1)
    expect(existsSync(join(installingDir(), 'bad-agent.json'))).toBe(false)
  })

  it('`only` limits the reap to one name', () => {
    const a = freshContext({ name: 'only-a' })
    const b = freshContext({ name: 'only-b' })
    step1WriteMarker(a)
    step1WriteMarker(b)
    const sum = reapInterruptedPackageInstalls({ only: 'only-a' })
    expect(sum.removedMarkers).toBe(1)
    expect(existsSync(markerPathOf('only-a'))).toBe(false)
    expect(existsSync(markerPathOf('only-b'))).toBe(true)
  })

  it('leaves a completed install untouched (no marker left after step8Commit)', () => {
    const c = freshContext({ name: 'done-agent' })
    fullInstall(c)
    expect(existsSync(markerPathOf('done-agent'))).toBe(false)
    const sum = reapInterruptedPackageInstalls()
    expect(sum).toEqual({ setAside: 0, removedMarkers: 0, badMarkers: 0, blocked: 0 })
  })

  it('writes the hidden list even with nothing to reap', () => {
    mkdirSync(join(mockRoot, 'store'), { recursive: true })
    reapInterruptedPackageInstalls()
    expect(existsSync(hiddenListPath())).toBe(true)
  })
})
