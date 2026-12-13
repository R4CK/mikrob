// DEVKEYMINT1022: once a dashboard login exists, issuing a credential (a device key,
// a Bridge pairing) and adding or removing a dashboard user take the owner's
// session; the bearer token keeps only the first-run setup (no user yet): the first user and the FIRST
// device (OWNERGATE4-1104, mayActAsOwnerOrFirstRun 'first-login' and 'first-device').
//
// KEEP FORK (card e3639e67 / CYBERSEC NO-GO 44879 F-1 / CYBERED NO-GO 44881 R-1, MikroB msg 32033/32503):
// upstream's 'first-login' and 'first-device' exceptions for the shared token are NOT adopted here (card
// 49960046 / RedHat 17005 X1 self-escalation chain -- every sub-agent holds the same shared token). No
// credential but the owner's own proof may create the first dashboard login or pair the first device, so
// the first describe block below asserts refusal, not success, and the fixture for "a login exists" is
// seeded directly through db.js instead of through the token's (now-refused) first-login path.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { initDatabase, getDb, getDashboardUser, createDashboardUser } from '../db.js'
import { resolveAuth } from '../web/auth-gate.js'
import { tryHandleAuth } from '../web/routes/auth.js'
import { tryHandleSecurity } from '../web/routes/security.js'
import { createDeviceKey, listDeviceKeys, _clearDeviceKeyCacheForTest } from '../web/auth-device-keys.js'
import { _clearSessionCacheForTest, createSession } from '../web/auth-sessions.js'
import { SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import type { RouteContext } from '../web/routes/types.js'

const TOKEN = 'b'.repeat(64)
const TOKEN_AUTH: RouteContext['auth'] = { kind: 'token' }
const SESSION_AUTH: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const GOOD_PW = 'super-secret-pw'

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
  expect(await handler({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth })).toBe(true)
  return { status: out.status, json: () => JSON.parse(out.body || '{}') as Record<string, unknown> }
}
const mint = (auth: RouteContext['auth'], name = 'agent-made', headers: Record<string, string> = {}) => call(tryHandleAuth, 'POST', '/api/auth/device-keys', auth, { name }, headers)
const addUser = (auth: RouteContext['auth'], username: string) => call(tryHandleAuth, 'POST', '/api/auth/users', auth, { username, password: GOOD_PW })
const pair = (auth: RouteContext['auth']) => call(tryHandleSecurity, 'POST', '/api/security/bridge-enroll', auth, { key_line: 'x', name: '' })

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users; DELETE FROM device_keys')
  _clearSessionCacheForTest()
  _clearDeviceKeyCacheForTest()
})

describe('first-run setup (no dashboard user yet): KEEP FORK -- the token is refused everywhere', () => {
  // KEEP FORK: upstream's OWNERGATE4-1104 would let the token reach pairing validation and mint the first key;
  // this fork excludes 'first-device' from the shared token's first-run exception too, so both are refused
  // before validation/minting, and no credential or login is ever created through the token this way.
  it('the token is refused on Bridge pairing, minting a key, and creating the first user', async () => {
    // KEEP FORK (security.ts ENROLL_KINDS = ['session'], WhiteHat card 417e2343 comment 26763): bridge-enroll
    // never admits 'token', first-run or not.
    const pairResult = await pair(TOKEN_AUTH)
    expect(pairResult.status).toBe(403)
    expect(pairResult.json().code).toBe('forbidden_credential')
    const first = await mint(TOKEN_AUTH)
    expect(first.status).toBe(403)
    expect(first.json().setup_required).toBe(true)
    expect(listDeviceKeys()).toHaveLength(0)
    const userResult = await addUser(TOKEN_AUTH, 'owner')
    expect(userResult.status).toBe(403)
    expect(getDashboardUser('owner')).toBeUndefined()
  })
})

describe('once a login exists, the token cannot issue or manage access', () => {
  beforeEach(() => {
    createDashboardUser('owner', 'x'.repeat(60))
  })

  it('a real Bearer token caller gets 403 on minting, and no key is written', async () => {
    const auth = resolveAuth({ headers: { authorization: `Bearer ${TOKEN}` } } as http.IncomingMessage,
      new URL('http://127.0.0.1:3420/api/auth/device-keys'), '/api/auth/device-keys', 'POST', TOKEN)
    expect(auth.kind).toBe('token')
    const r = await mint(auth as RouteContext['auth'])
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    expect(listDeviceKeys()).toHaveLength(0)
  })

  it('the token cannot add a user, but CAN remove one (KEEP FORK)', async () => {
    expect((await addUser(TOKEN_AUTH, 'mallory')).status).toBe(403)
    expect(getDashboardUser('mallory')).toBeUndefined()
    // KEEP FORK (auth.ts delMatch handler comment): deleting a user is deliberately token-admissible,
    // not gated behind mayActAsOwner -- an earlier round's merge wrongly imported the upstream owner
    // gate here and flipped this exact assertion from 200 to 403, caught by fleet-test. Keep as 200.
    expect((await call(tryHandleAuth, 'DELETE', '/api/auth/users/owner', TOKEN_AUTH)).status).toBe(200)
    expect(getDashboardUser('owner')).toBeUndefined()
  })

  it('the token cannot pair a Bridge: refused before the body is even read', async () => {
    const r = await pair(TOKEN_AUTH)
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('forbidden_credential')
  })

  it('a disabled account still counts as a login: the token stays refused', async () => {
    getDb().exec("UPDATE dashboard_users SET disabled = 1")
    expect((await mint(TOKEN_AUTH)).status).toBe(403)
    expect((await addUser(TOKEN_AUTH, 'mallory')).status).toBe(403)
  })

  it('the owner session still issues and manages (positive control)', async () => {
    const r = await mint(SESSION_AUTH, 'phone')
    expect(r.status).toBe(201)
    expect(r.json().scope).toBe('full')
    expect((await addUser(SESSION_AUTH, 'second')).status).toBe(201)
    expect((await call(tryHandleAuth, 'DELETE', '/api/auth/users/second', SESSION_AUTH)).status).toBe(200)
    expect((await pair(SESSION_AUTH)).status).toBe(400)
  })

  // DEVKEYREVOKETOKEN1104: revoking grants nothing, but it takes away: a revoked Bridge key locks the owner out of their
  // own Bridge, and every sub-agent can read the shared token. Listing stays open (a read, no secret in it).
  it('listing keys stays open to the token; revoking one needs the owner', async () => {
    const k = createDeviceKey('existing')
    expect((await call(tryHandleAuth, 'GET', '/api/auth/device-keys', TOKEN_AUTH)).status).toBe(200)
    const r = await call(tryHandleAuth, 'DELETE', `/api/auth/device-keys/${k.id}`, TOKEN_AUTH)
    expect(r.status).toBe(403)
    expect(r.json().code).toBe('owner_session_required')
    expect(listDeviceKeys()).toHaveLength(1)
    expect((await call(tryHandleAuth, 'DELETE', `/api/auth/device-keys/${k.id}`, SESSION_AUTH)).status).toBe(200)
    expect(listDeviceKeys()).toHaveLength(0)
  })

  // KEEP FORK (card 49960046 / RedHat 17005 X1, auth.ts's CREDENTIAL_MINT_KINDS = ['session']): the token plus a
  // valid owner-session cookie beside it is never the owner for credential issuance -- auth.kind stays 'token'
  // here, and mayIssueCredentials checks exactly that kind, with no cookie-upgrade path. Refused like a bare token.
  it('the token plus a valid owner-session cookie is refused too, same as a bare token', async () => {
    const u = getDashboardUser('owner')!
    const cookie = `${SESSION_COOKIE_NAME}=${createSession({ userId: u.id, username: u.username })}`
    expect((await mint(TOKEN_AUTH, 'phone', { cookie })).status).toBe(403)
    expect((await mint(TOKEN_AUTH, 'phone2', { cookie: `${SESSION_COOKIE_NAME}=forged` })).status).toBe(403)
    expect(listDeviceKeys()).toHaveLength(0)
  })

  it('a device key never issues further keys (unchanged)', async () => {
    expect((await mint({ kind: 'device', device: 'x', deviceId: 1, scope: 'full' })).status).toBe(403)
  })
})
