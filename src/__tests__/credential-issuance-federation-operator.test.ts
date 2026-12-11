// DEVKEYFOLLOW1022: the rest of the credential-issuing routes follow DEVKEYMINT1022.
// Once a dashboard login exists, issuing a federation peer's inbound token (add,
// full-document PUT, rotate), revealing it, editing a peer (it re-points the
// peer's outbound token), switching federation on, widening the operator switches and
// listing the usernames take the owner's session. OWNERGATE4-1104: the bearer token no
// longer keeps them for the first-run setup either (none of them is a first-run path).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const h = vi.hoisted(() => ({ operatorAccess: null as unknown }))
vi.mock('../web/operator-access.js', async (orig) => {
  const real = await orig<typeof import('../web/operator-access.js')>()
  return {
    ...real,
    readOperatorAccess: () => (h.operatorAccess ?? real.defaultOperatorAccess()),
    writeOperatorAccess: (next: unknown) => { h.operatorAccess = next },
  }
})

// Card 329bda2d: setEnabled(false)/putDoc/DELETE below run through the REAL tryHandleFederation,
// which calls ensureFederationClaudeMdSection() after each write (federation.ts's own production
// wiring). This file isolates the federation CONFIG store (_setFederationStoreDirForTest below)
// but not PROJECT_ROOT, so an unmocked call wrote the REAL repo root's CLAUDE.md -- on a fresh
// checkout the federation store starts disabled, so ensureFederationClaudeMdSection's remove
// branch (ensureBlockInFile(..., null, ...)) stripped the already-committed MARVEEN-FEDERATION
// block, exactly the dirt three failed 51c68eeb land attempts attributed to an unrelated selftest
// running concurrently in another vitest worker on the same shared tree (card 99a4a2d4's
// before/after guard only sees WHEN the tree changed, not WHO). Same isolation as
// federation-lifecycle.test.ts's own fix (card a5b71f29) -- mocking it out is correct here because
// federation-onboarding.test.ts is what actually tests ensureFederationClaudeMdSection's rendering.
const { ensureFederationClaudeMdSectionMock } = vi.hoisted(() => ({
  ensureFederationClaudeMdSectionMock: vi.fn(() => false),
}))
vi.mock('../web/federation/onboarding.js', () => ({
  ensureFederationClaudeMdSection: () => ensureFederationClaudeMdSectionMock(),
}))

import { initDatabase, getDb, getDashboardUser } from '../db.js'
import { tryHandleAuth } from '../web/routes/auth.js'
import { tryHandleFederation, _resetInboxDedupForTest } from '../web/routes/federation.js'
import { tryHandleOperatorAccess } from '../web/routes/operator-access.js'
import { _setFederationStoreDirForTest, reloadFederationForTest, getFederationConfig } from '../web/federation/config.js'
import { _clearSessionCacheForTest, createSession } from '../web/auth-sessions.js'
import { SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import type { RouteContext } from '../web/routes/types.js'

const TMP = mkdtempSync(join(tmpdir(), 'devkeyfollow-test-'))
const IN_TOKEN = 'a'.repeat(64)
const TOKEN_AUTH: RouteContext['auth'] = { kind: 'token' }
const SESSION_AUTH: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const DEVICE_AUTH: RouteContext['auth'] = { kind: 'device', device: 'phone', deviceId: 1, scope: 'full' }

type Handler = (ctx: RouteContext) => Promise<boolean>
async function call(handler: Handler, method: string, path: string, auth: RouteContext['auth'], body?: unknown, headers: Record<string, string> = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = headers
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string) { if (d !== undefined) out.body += d },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await handler({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })).toBe(true)
  return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, unknown> }
}

// Card 49960046 (RedHat 17005 X1): POST /api/auth/users (first-user bootstrap) is session-only in
// this fork -- there is no HTTP path to create the first user with the shared token, by design.
// Seed the row directly, same as auth-sessions.test.ts, for scenarios that just need a user to exist.
async function seedOwner(): Promise<void> {
  const { createDashboardUser } = await import('../db.js')
  createDashboardUser('owner', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
}
const addPeer = (auth: RouteContext['auth'], id = 'teodor', headers: Record<string, string> = {}) =>
  call(tryHandleFederation, 'POST', '/api/federation/peers', auth, { id, baseUrl: 'https://teodor.example' }, headers)
const putDoc = (auth: RouteContext['auth']) => call(tryHandleFederation, 'PUT', '/api/federation/peers', auth, {
  enabled: false, systemId: 'marveen',
  peers: [{ id: 'teodor', baseUrl: 'https://teodor.example', outboundToken: '', inboundToken: 'c'.repeat(64), trust: 'untrusted' }],
})
const rotate = (auth: RouteContext['auth']) => call(tryHandleFederation, 'POST', '/api/federation/peers/teodor/rotate-inbound-token', auth)
const reveal = (auth: RouteContext['auth']) => call(tryHandleFederation, 'GET', '/api/federation/peers/teodor/inbound-token', auth)
const patchPeer = (auth: RouteContext['auth'], body: Record<string, unknown>) => call(tryHandleFederation, 'PATCH', '/api/federation/peers/teodor', auth, body)
const setEnabled = (auth: RouteContext['auth'], enabled: boolean) => call(tryHandleFederation, 'POST', '/api/federation/enabled', auth, { enabled })
const putOperator = (auth: RouteContext['auth']) => call(tryHandleOperatorAccess, 'PUT', '/api/operator-access', auth, { enabled: true, agentControl: true })
const listUsers = (auth: RouteContext['auth'], headers: Record<string, string> = {}) => call(tryHandleAuth, 'GET', '/api/auth/users', auth, undefined, headers)

function seedPeer(): void {
  writeFileSync(join(TMP, 'federation.json'), JSON.stringify({
    enabled: false, systemId: 'marveen',
    peers: [{ id: 'teodor', baseUrl: 'https://teodor.example', outboundToken: '', inboundToken: IN_TOKEN, trust: 'untrusted' }],
  }))
  reloadFederationForTest()
}

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  rmSync(join(TMP, 'federation.json'), { force: true })
  _setFederationStoreDirForTest(TMP)
  _resetInboxDedupForTest()
  h.operatorAccess = null
})

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

// Card 49960046 + OWNERGATE4-1104: no first-run exception for any of these routes -- none is on
// FIRST_RUN_PATHS, so the token is refused with the ordinary setup_required shape even before any
// dashboard user exists.
describe('first-run setup (no dashboard user yet): the token issues nothing', () => {
  it('adding a peer, rotate, reveal, the full PUT, the operator switches and the user list are 403 setup_required', async () => {
    const added = await addPeer(TOKEN_AUTH)
    expect(added.status).toBe(403)
    expect(added.json()).not.toHaveProperty('inboundToken')
    expect(getFederationConfig().peers).toEqual([])
    seedPeer()
    for (const r of [await rotate(TOKEN_AUTH), await reveal(TOKEN_AUTH), await putDoc(TOKEN_AUTH), await listUsers(TOKEN_AUTH)]) {
      expect(r.status).toBe(403)
      expect(r.json().code).toBe('owner_session_required')
      expect(r.json().setup_required).toBe(true)
    }
    // operator-access.ts's OWNER_KINDS=['session'] gates the WHOLE route before mayActAsOwner/
    // refuseOwner is ever reached -- a bare token gets the plain {error, code: undefined} shape,
    // not owner_session_required/setup_required (same "KEEP FORK" pattern as security.ts/settings.ts).
    const op = await putOperator(TOKEN_AUTH)
    expect(op.status).toBe(403)
    expect(op.json().code).toBeUndefined()
    expect(getFederationConfig().peers[0]!.inboundToken).toBe(IN_TOKEN)
    expect(h.operatorAccess).toBeNull()
  })
})

describe('once a login exists, the token cannot issue a peer token or widen the operator', () => {
  beforeEach(async () => {
    await seedOwner()
    seedPeer()
  })

  it('adding a peer is refused and nothing is written', async () => {
    const r = await addPeer(TOKEN_AUTH, 'mallory')
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    expect(r.json()).not.toHaveProperty('inboundToken')
    expect(getFederationConfig().peers.map((p) => p.id)).toEqual(['teodor'])
  })

  it('the full-document PUT cannot install an inbound token', async () => {
    const r = await putDoc(TOKEN_AUTH)
    expect(r.status).toBe(403)
    expect(getFederationConfig().peers[0]!.inboundToken).toBe(IN_TOKEN)
  })

  it('rotation and reveal are refused, the stored token is unchanged and not returned', async () => {
    const rot = await rotate(TOKEN_AUTH)
    expect(rot.status).toBe(403)
    const rev = await reveal(TOKEN_AUTH)
    expect(rev.status).toBe(403)
    expect(rev.json()).not.toHaveProperty('inboundToken')
    expect(getFederationConfig().peers[0]!.inboundToken).toBe(IN_TOKEN)
  })

  it('a full device key is refused too (it never was the owner)', async () => {
    expect((await addPeer(DEVICE_AUTH, 'mallory')).status).toBe(403)
    expect((await rotate(DEVICE_AUTH)).status).toBe(403)
    expect((await reveal(DEVICE_AUTH)).status).toBe(403)
  })

  // Card 0c508c7b (predates this koteg): /api/operator-access is already owner-session-only for
  // EVERY method, not just PUT -- the token 403s on GET too (the generic "Forbidden" gate fires
  // before mayIssueCredentials/OWNER_SESSION_REQUIRED ever runs), so GET is not "open" to it either.
  it('the operator switches cannot be widened or even read by the token', async () => {
    const r = await putOperator(TOKEN_AUTH)
    expect(r.status).toBe(403)
    expect(h.operatorAccess).toBeNull()
    expect((await call(tryHandleOperatorAccess, 'GET', '/api/operator-access', TOKEN_AUTH)).status).toBe(403)
    expect((await call(tryHandleOperatorAccess, 'GET', '/api/operator-access', SESSION_AUTH)).status).toBe(200)
  })

  it('the username list is refused to the token', async () => {
    const r = await listUsers(TOKEN_AUTH)
    expect(r.status).toBe(403)
    expect(r.json()).not.toHaveProperty('users')
  })

  it('editing a peer cannot re-point its credential to another host (Samu, #2175 review)', async () => {
    const r = await patchPeer(TOKEN_AUTH, { baseUrl: 'https://attacker.example', shareCapabilitySummaries: true })
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    const peer = getFederationConfig().peers[0]!
    expect(peer.baseUrl).toBe('https://teodor.example')
    expect(peer.shareCapabilitySummaries).toBeUndefined()
    expect((await patchPeer(DEVICE_AUTH, { baseUrl: 'https://attacker.example' })).status).toBe(403)
  })

  it('switching federation on is refused, switching it off stays open (Marveen, #2175 review)', async () => {
    const on = await setEnabled(TOKEN_AUTH, true)
    expect(on.status).toBe(403)
    expect(on.json().code).toBe('owner_session_required')
    expect(getFederationConfig().enabled).toBe(false)
    expect((await setEnabled(DEVICE_AUTH, true)).status).toBe(403)
    expect(getFederationConfig().enabled).toBe(false)
    expect((await setEnabled(SESSION_AUTH, true)).status).toBe(200)
    expect(getFederationConfig().enabled).toBe(true)
    expect((await setEnabled(TOKEN_AUTH, false)).status).toBe(200)
    expect(getFederationConfig().enabled).toBe(false)
  })

  it('reading the peers and removing one stay open: they grant nothing', async () => {
    expect((await call(tryHandleFederation, 'GET', '/api/federation/peers', TOKEN_AUTH)).status).toBe(200)
    expect((await call(tryHandleFederation, 'DELETE', '/api/federation/peers/teodor', TOKEN_AUTH)).status).toBe(200)
  })

  it('the owner session issues and manages (positive control)', async () => {
    const patched = await patchPeer(SESSION_AUTH, { baseUrl: 'https://teodor2.example' })
    expect(patched.status).toBe(200)
    expect(getFederationConfig().peers[0]!.baseUrl).toBe('https://teodor2.example')
    expect((await rotate(SESSION_AUTH)).status).toBe(200)
    expect((await reveal(SESSION_AUTH)).status).toBe(200)
    expect((await addPeer(SESSION_AUTH, 'zeta')).status).toBe(201)
    expect((await putDoc(SESSION_AUTH)).status).toBe(200)
    expect((await putOperator(SESSION_AUTH)).status).toBe(200)
    expect((await listUsers(SESSION_AUTH)).status).toBe(200)
  })

  // BRIDGEPWLOGIN1101 PR-2 (commit a59f9eea1, pre-existing on develop): these routes gate on
  // mayActAsOwner, which DOES resolve the owner's session from a valid cookie beside the main
  // token (not just a `kind: 'session'` caller). A FORGED cookie resolves to no session, so it
  // still refuses -- the mechanism is real session resolution, not blind cookie presence.
  it('the main token with a live owner session cookie counts as the owner; a forged cookie still refuses', async () => {
    const u = getDashboardUser('owner')!
    const cookie = `${SESSION_COOKIE_NAME}=${createSession({ userId: u.id, username: u.username })}`
    expect((await addPeer(TOKEN_AUTH, 'zeta', { cookie })).status).toBe(201)
    expect((await listUsers(TOKEN_AUTH, { cookie })).status).toBe(200)
    expect((await addPeer(TOKEN_AUTH, 'eta', { cookie: `${SESSION_COOKIE_NAME}=forged` })).status).toBe(403)
  })
})
