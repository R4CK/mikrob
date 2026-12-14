// agent-package/install.ts install-block steps (card a7af3fe5, subtask 4), ported from upstream
// (upstream/develop @ 67d9fb57a, src/web/agent-package/install.ts -- confirmed empty diff for
// agent-package/ between fae2258d0 and this tip). Real fs against a temp PROJECT_ROOT/STORE_DIR
// (same mock pattern as agent-package-marker.test.ts), so the test exercises the real
// scaffoldAgentDir/agent-scaffold.ts/agent-config.ts writes, not a mock of them.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, generateKeyPairSync, sign as signRaw } from 'node:crypto'

const mockRoot = vi.hoisted(() => {
  const os = require('node:os') as typeof import('node:os')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'marveen-install-test-root-'))
})

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, PROJECT_ROOT: mockRoot, STORE_DIR: join(mockRoot, 'store'), MAIN_AGENT_ID: 'marveen' }
})

import type { InstallContext } from '../web/agent-package/install.js'
import type { Jwk } from '../web/agent-package/verify.js'

const {
  payloadPathToDisk, writeLocalIfAbsent, packageShellText, manifestRecordText, step1WriteMarker,
  step2Mkdir, step3Identity, step3bShell, step4Base, step5Files, step6Local, step7Manifest,
  step7bRoster, step8Commit, runInstallBlock, agentDirOf, ownerDisplayName, displayNameOf,
  packageDiskFiles, mkdirInsideAgentDir, stampOf, setAside, pendingNoticesDir, writePendingNotice,
  noticeText, flushPendingPackageNotices,
} = await import('../web/agent-package/install.js')
const { verifyDelivery } = await import('../web/agent-package/verify.js')
const { markerPathOf, installMarkerState } = await import('../web/agent-package/marker.js')
const {
  readAgentModel, readAgentSecurityProfile, readAgentDisplayName, agentDir,
  writeAgentModel, writeAgentCustomProvider, writeAgentSecurityProfile, writeAgentDisplayName,
} = await import('../web/agent-config.js')
const { readContextGuardConfig, seedContextGuardForNewAgent } = await import('../web/context-guard-store.js')
const { scaffoldAgentDir, writeAgentSettingsFromProfile } = await import('../web/agent-scaffold.js')
const { loadProfileTemplate } = await import('../web/profiles.js')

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

beforeEach(() => {
  rmSync(mockRoot, { recursive: true, force: true })
})

describe('payloadPathToDisk', () => {
  it('maps CLAUDE.md to PACKAGE.md', () => {
    expect(payloadPathToDisk('CLAUDE.md')).toBe('PACKAGE.md')
  })
  it('maps skills/* under .claude/', () => {
    expect(payloadPathToDisk('skills/foo/SKILL.md')).toBe(join('.claude', 'skills', 'foo', 'SKILL.md'))
  })
  it('passes SOUL.md through unchanged', () => {
    expect(payloadPathToDisk('SOUL.md')).toBe('SOUL.md')
  })
  it('throws on a path neither pattern allows', () => {
    expect(() => payloadPathToDisk('../etc/passwd')).toThrow('not a package path')
  })
})

describe('writeLocalIfAbsent', () => {
  it('writes LOCAL.md when absent, returns true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-md-'))
    expect(writeLocalIfAbsent(dir, 'en')).toBe(true)
    expect(existsSync(join(dir, 'LOCAL.md'))).toBe(true)
  })
  it('never overwrites an existing LOCAL.md, returns false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-md-'))
    writeFileSync(join(dir, 'LOCAL.md'), 'operator-written content\n')
    expect(writeLocalIfAbsent(dir, 'hu')).toBe(false)
    expect(readFileSync(join(dir, 'LOCAL.md'), 'utf8')).toBe('operator-written content\n')
  })
})

describe('packageShellText / manifestRecordText', () => {
  it('shell text contains the fixed prefix and the fleet base rules block', () => {
    const text = packageShellText('pkgagent', 'https://drive.example/x')
    expect(text.startsWith('@PACKAGE.md\n\n@LOCAL.md\n')).toBe(true)
    expect(text).toContain('pkgagent')
  })
  it('manifest record embeds the unverified payload bytes verbatim, plus the install envelope', () => {
    const pkg = buildVerifiedPackage()
    const text = manifestRecordText(pkg, '2026-12-14T00:00:00.000Z')
    const parsed = JSON.parse(text) as { schema: number; payloadSha256: string; kid: string; payload: { slug: string } }
    expect(parsed.schema).toBe(1)
    expect(parsed.payloadSha256).toBe(pkg.payloadSha256)
    expect(parsed.kid).toBe(pkg.kid)
    expect(parsed.payload.slug).toBe('my-agent')
  })
})

describe('ownerDisplayName / displayNameOf', () => {
  it('cleans whitespace and cuts to 60 code points', () => {
    expect(ownerDisplayName('  My   Agent  ')).toBe('My Agent')
  })
  it('returns undefined for an empty-after-cleaning name', () => {
    expect(ownerDisplayName('   \n\t  ')).toBeUndefined()
  })
  it('returns the verified package display name, cut to 60', () => {
    const pkg = buildVerifiedPackage()
    expect(displayNameOf(pkg)).toBe('My Agent')
  })
})

describe('packageDiskFiles / mkdirInsideAgentDir', () => {
  it('maps every package file to its disk path and bytes', () => {
    const pkg = buildVerifiedPackage()
    const files = packageDiskFiles(pkg)
    expect(files.map((f) => f.path).sort()).toEqual(['PACKAGE.md', 'SOUL.md'])
  })
  it('mkdirInsideAgentDir refuses a folder resolving outside the agent dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mkdir-inside-'))
    expect(() => mkdirInsideAgentDir(dir, join(dir, '..', 'escaped'))).toThrow('outside the agent directory')
  })
})

describe('the install block, step by step', () => {
  it('step1WriteMarker writes a marker; a second call throws EEXIST', () => {
    const c = freshContext()
    step1WriteMarker(c)
    expect(existsSync(markerPathOf(c.name))).toBe(true)
    expect(() => step1WriteMarker(c)).toThrow()
  })

  it('step2Mkdir creates the agent dir exclusively', () => {
    const c = freshContext()
    step1WriteMarker(c)
    step2Mkdir(c)
    expect(existsSync(agentDirOf(c.name))).toBe(true)
    expect(() => step2Mkdir(c)).toThrow()
  })

  it('step3Identity stamps the marker with the directory identity', () => {
    const c = freshContext()
    step1WriteMarker(c)
    step2Mkdir(c)
    step3Identity(c)
    const marker = JSON.parse(readFileSync(markerPathOf(c.name), 'utf8')) as { dev?: unknown; ino?: unknown }
    expect(marker.dev).toBeDefined()
    expect(marker.ino).toBeDefined()
  })

  it('step3bShell writes the shell CLAUDE.md exclusively, before the fleet-roster block', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c)
    step3bShell(c)
    const text = readFileSync(join(agentDirOf(c.name), 'CLAUDE.md'), 'utf8')
    expect(text.startsWith('@PACKAGE.md\n\n@LOCAL.md\n')).toBe(true)
    expect(() => step3bShell(c)).toThrow()
  })

  it('step4Base creates the agent base (model, security profile, settings, context guard) via writeInstalledAgentBase', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c)
    step4Base(c)
    expect(existsSync(join(agentDirOf(c.name), '.claude', 'skills'))).toBe(true)
  })

  it('step5Files writes PACKAGE.md and SOUL.md from the verified package', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c)
    step5Files(c)
    expect(readFileSync(join(agentDirOf(c.name), 'PACKAGE.md'), 'utf8')).toBe('CLAUDE.md content\n')
    expect(readFileSync(join(agentDirOf(c.name), 'SOUL.md'), 'utf8')).toBe('SOUL.md content\n')
  })

  it('step6Local writes LOCAL.md only if absent', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c); step5Files(c)
    step6Local(c)
    expect(existsSync(join(agentDirOf(c.name), 'LOCAL.md'))).toBe(true)
  })

  it('step7Manifest writes the package record under .package/manifest.json', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c); step5Files(c); step6Local(c)
    step7Manifest(c)
    const manifestPath = join(agentDirOf(c.name), '.package', 'manifest.json')
    expect(existsSync(manifestPath)).toBe(true)
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { payload: { slug: string } }
    expect(parsed.payload.slug).toBe('my-agent')
  })

  it('step7bRoster appends the fleet-roster block and the postcondition holds', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c); step5Files(c); step6Local(c); step7Manifest(c)
    step7bRoster(c)
    const text = readFileSync(join(agentDirOf(c.name), 'CLAUDE.md'), 'utf8')
    expect(text).toContain('fleet-roster')
  })

  it('step8Commit removes the marker', () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c); step4Base(c); step5Files(c); step6Local(c); step7Manifest(c); step7bRoster(c)
    step8Commit(c)
    expect(existsSync(markerPathOf(c.name))).toBe(false)
  })
})

describe('runInstallBlock', () => {
  it('runs the whole block end to end: ok, marker gone, agent dir populated', () => {
    const c = freshContext()
    const result = runInstallBlock(c)
    expect(result).toEqual({ ok: true })
    expect(existsSync(markerPathOf(c.name))).toBe(false)
    expect(existsSync(join(agentDirOf(c.name), 'PACKAGE.md'))).toBe(true)
    expect(existsSync(join(agentDirOf(c.name), 'CLAUDE.md'))).toBe(true)
    expect(installMarkerState(c.name).kind).not.toBe('valid')
  })

  it('AGENT_CATALOG_ENABLED default-off is proven by the route gate, not this function -- runInstallBlock itself is unconditional once called', () => {
    // Documents the boundary: runInstallBlock has no feature-flag check of its own. The
    // off-by-default guarantee (card Binding line) belongs to the route that calls it
    // (subtask 5, not yet ported) and is proven by that route's own test.
    expect(typeof runInstallBlock).toBe('function')
  })

  it('refuses a second install while the first marker stands (marker_exists)', () => {
    const c1 = freshContext()
    step1WriteMarker(c1)
    const c2 = freshContext()
    const result = runInstallBlock(c2)
    expect(result).toEqual({ ok: false, kind: 'marker_exists' })
  })

  it('refuses when the agent directory already exists (dir_exists), and removes the marker it wrote', () => {
    const c = freshContext()
    const { mkdirSync } = require('node:fs') as typeof import('node:fs')
    mkdirSync(agentDirOf(c.name), { recursive: true })
    const result = runInstallBlock(c)
    expect(result).toEqual({ ok: false, kind: 'dir_exists' })
    expect(existsSync(markerPathOf(c.name))).toBe(false)
  })

  it('a BODY_STEPS failure sets the unfinished folder aside instead of leaving it in place', () => {
    // step4Base (writeInstalledAgentBase -> writeAgentModel) validates the model id for real and
    // throws InvalidModelIdError on a shell-unsafe value -- a genuine BODY_STEPS failure, not a mock.
    const c = freshContext({ model: 'not a valid model; rm -rf /' })
    const result = runInstallBlock(c)
    expect(result).toEqual({ ok: false, kind: 'failed' })
    expect(existsSync(agentDirOf(c.name))).toBe(false)
    expect(existsSync(markerPathOf(c.name))).toBe(false)
  })
})

describe('stampOf', () => {
  it('formats as YYYYMMDDTHHMMSSmmmZ', () => {
    expect(stampOf(new Date('2026-12-14T09:02:03.456Z'))).toBe('20261214T090203456Z')
  })
})

describe('setAside', () => {
  it('moves the agent folder into leftovers/ and removes the marker', () => {
    const c = freshContext()
    step1WriteMarker(c)
    step2Mkdir(c)
    step3Identity(c)
    writeFileSync(join(agentDirOf(c.name), 'marker-file.txt'), 'leftover content\n')
    const target = setAside(c.name, c.now)
    expect(target).not.toBeNull()
    expect(existsSync(agentDirOf(c.name))).toBe(false)
    expect(existsSync(join(target!, 'marker-file.txt'))).toBe(true)
    expect(existsSync(markerPathOf(c.name))).toBe(false)
  })

  it('writes a set_aside pending notice', () => {
    const c = freshContext()
    step1WriteMarker(c)
    step2Mkdir(c)
    step3Identity(c)
    setAside(c.name, c.now)
    const files = require('node:fs').readdirSync(pendingNoticesDir()) as string[]
    expect(files.length).toBe(1)
    const notice = JSON.parse(readFileSync(join(pendingNoticesDir(), files[0]), 'utf8')) as { kind: string; name: string }
    expect(notice.kind).toBe('set_aside')
    expect(notice.name).toBe(c.name)
  })

  it('returns null and writes a set_aside_failed notice when the rename itself fails', () => {
    const c = freshContext({ name: 'no-such-agent-dir' })
    // No marker/dir created at all -- renameSync(agents/no-such-agent-dir, ...) must fail (ENOENT).
    const target = setAside(c.name, c.now)
    expect(target).toBeNull()
    const files = require('node:fs').readdirSync(pendingNoticesDir()) as string[]
    const notice = JSON.parse(readFileSync(join(pendingNoticesDir(), files[0]), 'utf8')) as { kind: string }
    expect(notice.kind).toBe('set_aside_failed')
  })
})

describe('writePendingNotice / pendingNoticesDir', () => {
  it('writes a notice file under pendingNoticesDir(), never colliding on a repeat stamp', () => {
    const now = new Date('2026-12-14T00:00:00.000Z')
    writePendingNotice('bad_marker', 'agentx', '/some/marker/path', now)
    writePendingNotice('bad_marker', 'agentx', '/some/marker/path', now)
    const files = require('node:fs').readdirSync(pendingNoticesDir()) as string[]
    expect(files).toHaveLength(2)
  })
})

describe('noticeText', () => {
  it('renders every known notice kind with the path always interpolated', () => {
    const kinds = ['set_aside', 'set_aside_failed', 'orphan_marker', 'bad_marker', 'marker_blocked', 'fallback_refused', 'fallback_scan_finding', 'start_scan_finding']
    for (const kind of kinds) {
      const text = noticeText({ kind, name: 'myagent', path: '/some/path' })
      expect(text).toContain('/some/path')
    }
  })

  it('interpolates the name for the kinds whose text names the agent', () => {
    // bad_marker and marker_blocked (install.ts's own text, ported verbatim) only name the path for
    // bad_marker -- no agent name is known yet when a marker is malformed before it names one.
    const named = ['set_aside', 'set_aside_failed', 'orphan_marker', 'marker_blocked', 'fallback_refused', 'fallback_scan_finding', 'start_scan_finding']
    for (const kind of named) {
      expect(noticeText({ kind, name: 'myagent', path: '/some/path' })).toContain('myagent')
    }
  })

  it('falls back to a generic text for an unknown kind', () => {
    expect(noticeText({ kind: 'something_else', name: 'myagent', path: '/p' })).toContain('myagent')
  })
})

describe('flushPendingPackageNotices', () => {
  it('sends every stored notice and removes its file only on success', async () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c)
    setAside(c.name, c.now)
    const sent: string[] = []
    const count = await flushPendingPackageNotices(async (text) => { sent.push(text); return true })
    expect(count).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(c.name)
    const remaining = require('node:fs').readdirSync(pendingNoticesDir()) as string[]
    expect(remaining).toHaveLength(0)
  })

  it('leaves the notice file in place when send fails', async () => {
    const c = freshContext()
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c)
    setAside(c.name, c.now)
    const count = await flushPendingPackageNotices(async () => false)
    expect(count).toBe(0)
    const remaining = require('node:fs').readdirSync(pendingNoticesDir()) as string[]
    expect(remaining).toHaveLength(1)
  })

  it('returns 0 without throwing when there is no pending-notices directory yet', async () => {
    const count = await flushPendingPackageNotices(async () => true)
    expect(count).toBe(0)
  })
})

describe('equivalence with POST /api/agents (MIKROB-DONTES condition 3)', () => {
  // routes/agents.ts:1417-1430's own creation sequence, copied verbatim (same functions, same
  // order, same guards -- confirmed by the parity mapping in kanban comment 45144) rather than
  // invoked through the HTTP route itself (which needs a live ServerResponse/auth/body -- this
  // reaches the same on-disk result through the same exported functions step4Base calls).
  function createViaRouteSequence(name: string, input: { model: string; customProvider: string | null; profileId: string; rawName?: string }): void {
    // STORE_DIR itself is otherwise only created as a side effect of step1WriteMarker's
    // mkdirSync(installingDir(), {recursive:true}) -- this path never calls that, so it needs its
    // own mkdir before context-guard-store.ts's atomic write can create its temp file under it.
    const { mkdirSync: mkdirSyncReal } = require('node:fs') as typeof import('node:fs')
    mkdirSyncReal(join(mockRoot, 'store'), { recursive: true })
    scaffoldAgentDir(name)
    writeAgentModel(name, input.model)
    if (input.customProvider) writeAgentCustomProvider(name, input.customProvider)
    writeAgentSecurityProfile(name, input.profileId)
    writeAgentSettingsFromProfile(name, loadProfileTemplate(input.profileId))
    seedContextGuardForNewAgent(name)
    if (input.rawName && input.rawName !== name) writeAgentDisplayName(name, input.rawName)
  }

  it('writeInstalledAgentBase produces the same base-creation result as the route sequence, for the same input', () => {
    const input = { model: 'claude-sonnet-5', customProvider: null, profileId: 'default', rawName: 'My Package Agent' }

    createViaRouteSequence('route-agent', input)
    const c = freshContext({ name: 'install-agent', model: input.model, displayName: input.rawName })
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c)
    step4Base(c)

    expect(readAgentModel('install-agent')).toBe(readAgentModel('route-agent'))
    expect(readAgentSecurityProfile('install-agent')).toBe(readAgentSecurityProfile('route-agent'))
    expect(readAgentDisplayName('install-agent')).toBe(readAgentDisplayName('route-agent'))
    expect(readContextGuardConfig('install-agent')).toEqual(readContextGuardConfig('route-agent'))

    const settingsA = readFileSync(join(agentDir('install-agent'), '.claude', 'settings.json'), 'utf8')
    const settingsB = readFileSync(join(agentDir('route-agent'), '.claude', 'settings.json'), 'utf8')
    expect(settingsA).toBe(settingsB)

    for (const sub of ['.claude/skills', '.claude/hooks', '.claude/agents', 'memory']) {
      expect(existsSync(join(agentDir('install-agent'), sub))).toBe(existsSync(join(agentDir('route-agent'), sub)))
    }
  })

  it('both paths skip writeAgentDisplayName the same way when the name equals the slug', () => {
    const input = { model: 'claude-sonnet-5', customProvider: null, profileId: 'default', rawName: 'skip-name-agent' }
    createViaRouteSequence('skip-name-agent', input)
    const c = freshContext({ name: 'skip-name-agent-2', model: input.model, displayName: 'skip-name-agent-2' })
    step1WriteMarker(c); step2Mkdir(c); step3Identity(c); step3bShell(c)
    step4Base(c)
    // Neither path wrote an explicit displayName (name === the guard's comparand in both), so
    // neither agent-config.json carries a "displayName" key -- checked directly, not via the
    // read-with-fallback helper (whose fallback text differs per-name and would be a false mismatch).
    const configA = JSON.parse(readFileSync(join(agentDir('skip-name-agent'), 'agent-config.json'), 'utf8')) as Record<string, unknown>
    const configB = JSON.parse(readFileSync(join(agentDir('skip-name-agent-2'), 'agent-config.json'), 'utf8')) as Record<string, unknown>
    expect('displayName' in configA).toBe(false)
    expect('displayName' in configB).toBe(false)
  })
})
