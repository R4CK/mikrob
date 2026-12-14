// POST /api/agents/install-package (card a7af3fe5, subtask 5b), wired in routes/agent-packages.ts
// against subtask 5a's install.ts gap-fillers and remote.ts's download(). Through
// tryHandleAgentPackages with its deps, the fake server stands for the publishing side, and
// PROJECT_ROOT/STORE_DIR are a temp dir so the real disk phase (runInstallBlock) actually writes
// and this test reads it back -- no mock of agent-scaffold.js: scaffoldAgentDir is disk-only
// (mkdir + stub files), no LLM/network call.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { generateKeyPairSync, sign as signRaw, createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-agent-install-route-'))
const STORE = join(tmpRoot, 'store')
const AGENTS = join(tmpRoot, 'agents')
mkdirSync(STORE, { recursive: true })
mkdirSync(AGENTS, { recursive: true })
writeFileSync(join(tmpRoot, 'package.json'), JSON.stringify({ name: 'marveen', version: '1.48.0' }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), PROJECT_ROOT: tmpRoot, STORE_DIR: STORE, MAIN_AGENT_ID: 'marveen',
}))

let agentCatalogEnabledValue = '1'
let ownerDriveFolderValue = ''
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) =>
    key === 'AGENT_CATALOG_ENABLED' ? agentCatalogEnabledValue : key === 'OWNER_DRIVE_FOLDER' ? ownerDriveFolderValue : '0',
}))

const logged: unknown[][] = []
vi.mock('../logger.js', () => {
  const rec = (...args: unknown[]) => { logged.push(args) }
  const l: any = { info: rec, warn: rec, error: rec, debug: rec, trace: rec, fatal: rec }
  l.child = () => l
  return { logger: l }
})

const sentMessages: Array<{ from: string; to: string; text: string }> = []
vi.mock('../db.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAgentMessage: (from: string, to: string, text: string) => { sentMessages.push({ from, to, text }) },
}))

vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), isAgentRunning: () => false,
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), listAgentNames: () => [],
}))
let cliLaunchRefusal: { message: string; code: string; params?: unknown } | null = null
vi.mock('../web/routes/agents.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), refuseIfCliCannotLaunch: async () => cliLaunchRefusal,
}))
vi.mock('../web/default-model-guard.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), launchableInstallDefault: async () => 'claude-sonnet-5',
}))

const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { tryHandleAgentPackages } = await import('../web/routes/agent-packages.js')
const { makeRemote } = await import('../web/agent-package/remote.js')
import { TEST_DEVICE_ID, TEST_ORIGIN, TEST_TOKEN, callRoute, makeFakeServer, type FakeServer } from './helpers/agent-package-fake-server.js'
import type { PackageDeps } from '../web/routes/agent-packages.js'
import type { RouteContext } from '../web/routes/types.js'
import type { Jwk } from '../web/agent-package/verify.js'

const CRED = join(STORE, 'agent-package-credential.json')
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const TOKEN_ONLY: RouteContext['auth'] = { kind: 'token' }
const NOW = new Date('2026-12-14T10:00:00.000Z')
const STORED = { schema: 1, token: TEST_TOKEN, deviceTokenId: TEST_DEVICE_ID, label: 'Office Mac', connectedAt: '2026-11-01T08:00:00.000Z' }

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

/** A real, signed delivery document (same shape as agent-package-verify.test.ts's buildDelivery). */
function buildDelivery(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
  overrides: { payload?: Record<string, unknown>; files?: Record<string, string> } = {},
): Buffer {
  const files = overrides.files ?? { 'CLAUDE.md': 'CLAUDE.md content\n', 'SOUL.md': 'SOUL.md content\n' }
  const payloadFiles = Object.entries(files).map(([path, text]) => {
    const bytes = Buffer.from(text, 'utf8')
    return { path, sha256: sha256Hex(bytes), size: bytes.length }
  })
  const payload = {
    format: 'mio-agent-package/1',
    slug: 'invoice-helper',
    version: '1.0.0',
    min_marveen_version: '1.0.0',
    title: 'Invoice Helper',
    description: 'A test agent package',
    agent: { display_name: 'Invoice Helper', model_hint: null },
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

const KEY = makeKeyPair('test-kid-1')
const CATALOG_WITH_ENTRY = { access: 'trial', trial_pick: null, packages: [{ slug: 'invoice-helper', version: '1.0.0', kid: KEY.jwk.kid }] }

let fake: FakeServer
let deps: PackageDeps
const call = (method: string, path: string, auth: RouteContext['auth'] = SESSION, body?: unknown, d: PackageDeps = deps) =>
  callRoute((ctx) => tryHandleAgentPackages(ctx, d), method, path, auth, body).then((r) => { expect(r.handled).toBe(true); return r.out })
const storeCredential = (c: unknown = STORED) => { writeFileSync(CRED, typeof c === 'string' ? c : JSON.stringify(c), { mode: 0o600 }); chmodSync(CRED, 0o600) }

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  createDashboardUser('owner', 'x'.repeat(60))
  for (const f of readdirSync(STORE)) rmSync(join(STORE, f), { recursive: true, force: true })
  for (const f of readdirSync(AGENTS)) rmSync(join(AGENTS, f), { recursive: true, force: true })
  logged.length = 0
  sentMessages.length = 0
  agentCatalogEnabledValue = '1'
  ownerDriveFolderValue = ''
  cliLaunchRefusal = null
  fake = makeFakeServer()
  fake.answer((r) => {
    if (r.url.endsWith('/functions/v1/agent-packages')) return { status: 200, body: JSON.stringify(CATALOG_WITH_ENTRY) }
    if (r.url.endsWith('/functions/v1/agent-package-download')) return { status: 200, body: buildDelivery(KEY.privateKey, KEY.jwk.kid) }
    return { status: 500 }
  })
  deps = { keys: [KEY.jwk], fetchImpl: fake.fetchImpl, now: () => NOW, remote: makeRemote(TEST_ORIGIN) }
})
afterEach(() => { vi.restoreAllMocks() })
afterAll(() => { rmSync(tmpRoot, { recursive: true, force: true }) })

describe('AGENT_CATALOG_ENABLED gate covers install-package too', () => {
  it('off: 404 agent_catalog_disabled, no outgoing call', async () => {
    agentCatalogEnabledValue = '0'
    storeCredential()
    const out = await call('POST', '/api/agents/install-package', TOKEN_ONLY, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 404, body: { error: 'agent_catalog_disabled' } })
    expect(fake.requests).toHaveLength(0)
  })

  it('J-3: the disabled body carries the owner-facing text (no plain .env flip, only an owner session)', async () => {
    agentCatalogEnabledValue = '0'
    const out = await call('GET', '/api/agent-packages/credential', TOKEN_ONLY)
    expect(out.body.message).toMatch(/owner session/i)
  })
})

describe('POST /api/agents/install-package', () => {
  it('requires an owner session, before the body is read', async () => {
    const out = await call('POST', '/api/agents/install-package', TOKEN_ONLY, { slug: 'invoice-helper' })
    expect(out.status).toBe(403)
    expect(fake.requests).toHaveLength(0)
  })

  it('bad_request on an unknown body shape', async () => {
    expect((await call('POST', '/api/agents/install-package', SESSION, { not_slug: 1 })).status).toBe(400)
  })

  it('invalid_slug on a slug SLUG_RE rejects', async () => {
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'Not Valid!' })
    expect(out).toMatchObject({ status: 400, body: { error: 'invalid_slug' } })
  })

  it('name_reserved for a reserved agent name', async () => {
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'marveen' })
    expect(out).toMatchObject({ status: 409, body: { error: 'name_reserved' } })
  })

  it('already_installed when the name is a package dir with the same slug', async () => {
    mkdirSync(join(AGENTS, 'invoice-helper', '.package'), { recursive: true })
    writeFileSync(join(AGENTS, 'invoice-helper', '.package', 'manifest.json'), JSON.stringify({
      schema: 1, payloadSha256: 'a'.repeat(64), kid: KEY.jwk.kid, installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      payload: { slug: 'invoice-helper', version: '2.0.0' },
    }))
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 409, body: { error: 'already_installed', version: '2.0.0' } })
    expect(fake.requests).toHaveLength(0)
  })

  it('not_connected when no credential is stored', async () => {
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 409, body: { error: 'not_connected' } })
    expect(fake.requests).toHaveLength(0)
  })

  it('package_not_found when the catalog has no row for the slug', async () => {
    storeCredential()
    fake.answer((r) => {
      if (r.url.endsWith('/functions/v1/agent-packages')) return { status: 200, body: JSON.stringify({ access: 'trial', trial_pick: null, packages: [] }) }
      return { status: 500 }
    })
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 404, body: { error: 'package_not_found' } })
  })

  it('unknown_kid when the catalog row names a kid this build does not hold', async () => {
    storeCredential()
    const otherKey = makeKeyPair('some-other-kid')
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' }, { ...deps, keys: [otherKey.jwk] })
    expect(out).toMatchObject({ status: 409, body: { error: 'unknown_kid' } })
  })

  it('CLI gate (refuseIfCliCannotLaunch) refuses before the credential/catalog/download', async () => {
    storeCredential()
    cliLaunchRefusal = { message: 'cannot launch', code: 'cli_too_old', params: {} }
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out.status).toBe(422)
    expect(fake.requests).toHaveLength(0)
  })

  it('happy path: installs the agent on disk, returns ok, and notifies the main agent', async () => {
    storeCredential()
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 200, body: { ok: true, name: 'invoice-helper', version: '1.0.0', modelHintApplied: null } })
    expect(existsSync(join(AGENTS, 'invoice-helper', 'CLAUDE.md'))).toBe(true)
    expect(existsSync(join(AGENTS, 'invoice-helper', 'PACKAGE.md'))).toBe(true)
    expect(readFileSync(join(AGENTS, 'invoice-helper', 'PACKAGE.md'), 'utf8')).toContain('CLAUDE.md content')
    expect(existsSync(join(AGENTS, 'invoice-helper', '.package', 'manifest.json'))).toBe(true)
    expect(sentMessages.some((m) => m.to === 'marveen' && m.text.includes('invoice-helper'))).toBe(true)
  })

  it('a claude-prefixed, CLI-launchable model hint is applied (M26 scope)', async () => {
    storeCredential()
    fake.answer((r) => {
      if (r.url.endsWith('/functions/v1/agent-packages')) return { status: 200, body: JSON.stringify(CATALOG_WITH_ENTRY) }
      if (r.url.endsWith('/functions/v1/agent-package-download')) {
        return { status: 200, body: buildDelivery(KEY.privateKey, KEY.jwk.kid, { payload: { agent: { display_name: 'Invoice Helper', model_hint: 'claude-opus-5-5' } } }) }
      }
      return { status: 500 }
    })
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 200, body: { ok: true, modelHintApplied: true } })
  })

  it('a non-claude model hint is NOT applied (M26: never redirect to another provider)', async () => {
    storeCredential()
    fake.answer((r) => {
      if (r.url.endsWith('/functions/v1/agent-packages')) return { status: 200, body: JSON.stringify(CATALOG_WITH_ENTRY) }
      if (r.url.endsWith('/functions/v1/agent-package-download')) {
        return { status: 200, body: buildDelivery(KEY.privateKey, KEY.jwk.kid, { payload: { agent: { display_name: 'Invoice Helper', model_hint: 'gpt-5' } } }) }
      }
      return { status: 500 }
    })
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 200, body: { ok: true, modelHintApplied: false } })
  })

  it('a second install of the same slug refuses already_installed, no second download', async () => {
    storeCredential()
    expect((await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })).status).toBe(200)
    const before = fake.requests.length
    const out = await call('POST', '/api/agents/install-package', SESSION, { slug: 'invoice-helper' })
    expect(out).toMatchObject({ status: 409, body: { error: 'already_installed' } })
    expect(fake.requests).toHaveLength(before)
  })

  it('methodNotAllowed on a non-POST verb', async () => {
    const out = await call('GET', '/api/agents/install-package', SESSION)
    expect(out.status).toBe(405)
  })
})
