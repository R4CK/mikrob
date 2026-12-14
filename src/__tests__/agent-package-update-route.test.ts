// POST /api/agents/:name/package/check and /apply (card a7af3fe5 subtask 5c; plan 6.2, 6.3, 8).
// Ported for card a7af3fe5 subtask 5c from upstream/develop's agent-package-update-route.test.ts.
// Adapted the same way agent-package-install-route.test.ts already adapts the install-route test:
// AGENT_CATALOG_ENABLED gate, OWNER_SESSION_REQUIRED instead of upstream's refuseOwner, a local
// signed-delivery builder instead of ./helpers/make-delivery.js, and a package.json fixture so
// currentVersion() resolves (own_version_unknown otherwise).
//
// The install route's harness (test deps over the in-memory fake server, the REAL owner gate, a temp tree): a 1.2.0
// install through the install route, then the update to 1.3.0 through check and apply.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync, sign as signRaw, createHash } from 'node:crypto'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-agent-package-update-route-'))
const STORE = join(tmpRoot, 'store')
const AGENTS = join(tmpRoot, 'agents')
mkdirSync(STORE, { recursive: true })
mkdirSync(AGENTS, { recursive: true })
writeFileSync(join(tmpRoot, 'package.json'), JSON.stringify({ name: 'marveen', version: '1.50.0' }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), PROJECT_ROOT: tmpRoot, STORE_DIR: STORE, MAIN_AGENT_ID: 'marveen',
}))
let agentCatalogEnabledValue = '1'
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) => (key === 'AGENT_CATALOG_ENABLED' ? agentCatalogEnabledValue : key === 'OWNER_DRIVE_FOLDER' ? '' : '0'),
}))
vi.mock('../web/agent-process.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), isAgentRunning: () => false,
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), listAgentNames: () => [],
}))
vi.mock('../web/routes/agents.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), refuseIfCliCannotLaunch: async () => null,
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

const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const TOKEN_ONLY: RouteContext['auth'] = { kind: 'token' }
const NOW = new Date('2026-11-18T10:00:00.000Z')

function makeKeyPair(kid: string): { jwk: Jwk; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'] } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwkPub = publicKey.export({ format: 'jwk' }) as { x: string }
  return { jwk: { kty: 'OKP', crv: 'Ed25519', x: jwkPub.x, kid }, privateKey }
}
function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}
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
    version: '1.2.0',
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
const CRED = join(STORE, 'agent-package-credential.json')

let fake: FakeServer
let deps: PackageDeps
const install = (body: unknown, auth: RouteContext['auth'] = SESSION, d: PackageDeps = deps) =>
  callRoute((ctx) => tryHandleAgentPackages(ctx, d), 'POST', '/api/agents/install-package', auth, body).then((r) => { expect(r.handled).toBe(true); return r.out })
const storeCredential = () => { writeFileSync(CRED, JSON.stringify({ schema: 1, token: TEST_TOKEN, deviceTokenId: TEST_DEVICE_ID, label: 'Mac', connectedAt: NOW.toISOString() }), { mode: 0o600 }); chmodSync(CRED, 0o600) }
const delivery = (over: Record<string, unknown> = {}) => buildDelivery(KEY.privateKey, KEY.jwk.kid, { payload: over.payload as Record<string, unknown> | undefined, files: over.files as Record<string, string> | undefined })

// MIOAGENTB4-1122 (5b): the route reads the catalog before the download. Its answer comes from here, so `fake`
// keeps recording the download alone and the request counts below stay what they were.
const catalog: { body: unknown; calls: number } = { body: null, calls: 0 }
const withCatalog = (download: typeof fetch): typeof fetch => (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url === `${TEST_ORIGIN}/functions/v1/agent-packages`) { catalog.calls++; return new Response(JSON.stringify(catalog.body), { status: 200 }) }
  return download(input, init)
}) as typeof fetch

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users; DELETE FROM agent_messages')
  _clearSessionCacheForTest()
  createDashboardUser('owner', 'x'.repeat(60))
  for (const f of readdirSync(STORE)) rmSync(join(STORE, f), { recursive: true, force: true })
  rmSync(AGENTS, { recursive: true, force: true })
  mkdirSync(AGENTS, { recursive: true })
  agentCatalogEnabledValue = '1'
  fake = makeFakeServer()
  catalog.body = { access: 'full', trial_pick: null, packages: [{ slug: 'invoice-helper', version: '1.2.0', kid: KEY.jwk.kid }] }
  catalog.calls = 0
  deps = { keys: [KEY.jwk], fetchImpl: withCatalog(fake.fetchImpl), now: () => NOW, remote: makeRemote(TEST_ORIGIN), notify: async () => true }
  storeCredential()
})
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

const NAME = 'invoice-helper'
const dirOf = (rel = '') => join(AGENTS, NAME, rel)
const V2 = {
  'CLAUDE.md': '# Invoice helper\n\nVersion two.\n',
  'SOUL.md': 'Calm.\n',
}
const call = (path: string, body: unknown, auth: RouteContext['auth'] = SESSION, d: PackageDeps = deps) =>
  callRoute((ctx) => tryHandleAgentPackages(ctx, d), 'POST', path, auth, body).then((r) => { expect(r.handled).toBe(true); return r.out as { status: number; body: Record<string, any> } })
const check = (body: unknown = {}, auth?: RouteContext['auth'], name = NAME) => call(`/api/agents/${name}/package/check`, body, auth)
const apply = (body: unknown, auth?: RouteContext['auth'], d?: PackageDeps) => call(`/api/agents/${NAME}/package/apply`, body, auth, d)
const serveVersion = (version: string, over: Record<string, unknown> = {}) => {
  catalog.body = { access: 'full', trial_pick: null, packages: [{ slug: NAME, version, kid: KEY.jwk.kid }] }
  fake.answer({ status: 200, body: delivery({ payload: { version }, ...over }) })
}
const snapshot = (): string[] => {
  const out: string[] = []
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = join(rel, e.name)
      if (e.isDirectory()) walk(join(d, e.name), r)
      else out.push(`${r}:${readFileSync(join(d, e.name), 'utf8').length}`)
    }
  }
  walk(dirOf(), '')
  return out.sort()
}

beforeEach(async () => {
  fake.answer({ status: 200, body: delivery() })
  const out = await install({ slug: NAME })
  expect(out.status).toBe(200)
})

describe('check (6.2)', () => {
  it('the owner first, before the body', async () => {
    expect((await check({}, TOKEN_ONLY)).status).toBe(403)
  })
  it('AGENT_CATALOG_ENABLED gate covers check and apply too', async () => {
    agentCatalogEnabledValue = '0'
    expect((await check()).status).toBe(404)
    expect((await apply({ planId: 'a'.repeat(64), decisions: {} })).status).toBe(404)
  })
  it('an upgrade: the change list, and nothing written', async () => {
    serveVersion('1.3.0', { files: V2 })
    const before = snapshot()
    const out = await check()
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ name: NAME, slug: NAME, kind: 'upgrade', installed: { version: '1.2.0' }, available: { version: '1.3.0' } })
    expect(out.body.planId).toMatch(/^[0-9a-f]{64}$/)
    expect(out.body.skillReport).toMatchObject({ quarantineApplies: false })
    expect('shellRepair' in out.body).toBe(false)
    expect(snapshot()).toEqual(before)
  })
  it('a repair answers shellRepair', async () => {
    serveVersion('1.2.0')
    const out = await check()
    expect(out.body).toMatchObject({ kind: 'repair', shellRepair: { shell: 'ok', local: 'ok' } })
  })
  it('a lower version: downgrade_refused with both versions; same version, other payload: version_conflict', async () => {
    serveVersion('1.1.0')
    expect(await check()).toMatchObject({ status: 409, body: { error: 'downgrade_refused', installed: '1.2.0', available: '1.1.0' } })
    serveVersion('1.2.0', { files: V2 })
    expect(await check()).toMatchObject({ status: 409, body: { error: 'version_conflict' } })
  })
  it('no such agent, a hand-made agent, an unreadable record', async () => {
    expect(await check({}, SESSION, 'nobody')).toMatchObject({ status: 404, body: { error: 'agent_not_found' } })
    mkdirSync(join(AGENTS, 'handmade'))
    expect(await check({}, SESSION, 'handmade')).toMatchObject({ status: 404, body: { error: 'not_a_package' } })
    writeFileSync(dirOf('.package/manifest.json'), '{broken')
    expect(await check()).toMatchObject({ status: 409, body: { error: 'manifest_unreadable' } })
  })
  it('a body that is not empty: 400', async () => {
    expect(await check({ x: 1 })).toMatchObject({ status: 400 })
  })
})

describe('apply (6.3)', () => {
  it('check then apply: the files and the record move to 1.3.0', async () => {
    serveVersion('1.3.0', { files: V2 })
    const c = await check()
    const out = await apply({ planId: c.body.planId, decisions: {} })
    expect(out).toMatchObject({ status: 200, body: { ok: true, kind: 'upgrade', version: '1.3.0', keptMine: [] } })
    expect(readFileSync(dirOf('PACKAGE.md'), 'utf8')).toBe(V2['CLAUDE.md'])
    expect(JSON.parse(readFileSync(dirOf('.package/manifest.json'), 'utf8')).payload.version).toBe('1.3.0')
  })
  it('a planId that is not the recomputed one: plan_changed with the new plan, nothing written', async () => {
    serveVersion('1.3.0', { files: V2 })
    const c = await check()
    writeFileSync(dirOf('SOUL.md'), 'owner soul\n')
    const out = await apply({ planId: c.body.planId, decisions: {} })
    expect(out).toMatchObject({ status: 409, body: { error: 'plan_changed' } })
    expect(out.body.plan.planId).not.toBe(c.body.planId)
    expect(readFileSync(dirOf('PACKAGE.md'), 'utf8')).not.toBe(V2['CLAUDE.md'])
  })
  it('a missing decision: decision_required; then keep-mine applies', async () => {
    serveVersion('1.3.0', { files: V2 })
    writeFileSync(dirOf('PACKAGE.md'), 'owner persona\n')
    const c = await check()
    expect(await apply({ planId: c.body.planId, decisions: {} })).toMatchObject({ status: 409, body: { error: 'decision_required', paths: ['CLAUDE.md'] } })
    const out = await apply({ planId: c.body.planId, decisions: { 'CLAUDE.md': 'keep-mine' } })
    expect(out).toMatchObject({ status: 200, body: { keptMine: ['CLAUDE.md'] } })
    expect(readFileSync(dirOf('PACKAGE.md'), 'utf8')).toBe('owner persona\n')
  })
  it('the owner first: 403, no request, the disk unchanged', async () => {
    serveVersion('1.3.0', { files: V2 })
    const c = await check()
    const n = fake.requests.length
    const before = snapshot()
    expect((await apply({ planId: c.body.planId, decisions: {} }, TOKEN_ONLY)).status).toBe(403)
    expect(fake.requests.length).toBe(n)
    expect(snapshot()).toEqual(before)
  })
  it('a malformed body: 400 before any download', async () => {
    const n = fake.requests.length
    for (const b of [{}, { planId: 'x', decisions: {} }, { planId: 'a'.repeat(64) }, { planId: 'a'.repeat(64), decisions: {}, extra: 1 }]) {
      expect((await apply(b)).status).toBe(400)
    }
    expect(fake.requests.length).toBe(n)
  })
  it('a second apply on the same agent while one runs: update_in_progress', async () => {
    serveVersion('1.3.0', { files: V2 })
    const c = await check()
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const slow: PackageDeps = { ...deps, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => { await gate; return deps.fetchImpl(input, init) }) as typeof fetch }
    const first = apply({ planId: c.body.planId, decisions: {} }, SESSION, slow)
    await new Promise((r) => setTimeout(r, 20))
    expect(await apply({ planId: c.body.planId, decisions: {} })).toMatchObject({ status: 409, body: { error: 'update_in_progress' } })
    release()
    expect((await first).status).toBe(200)
  })
})
