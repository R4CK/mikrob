// Dashboard browser-login endpoints.
//
// All of these are OPTIONAL: with zero dashboard_users rows the gate behaves
// exactly like the token-only mode and only /api/auth/status is meaningful
// (setup_required:true). Login enforcement becomes available -- never required,
// the bearer token always works -- once the operator creates a user.
//
// Card 49960046 (RedHat 17005 X1/X3): the bearer token used to be the break-glass credential for
// BOTH creating the first user and resetting a password over HTTP -- but the shared fleet bearer
// every agent holds could use that path to mint itself a session and self-escalate from there
// (card 68254bd7/9655494c chain). Both are retired from HTTP now: the actual break-glass path is
// the local CLI (`npm run dashboard-user -- add` / `reset-password`, scripts/dashboard-user.ts),
// which talks to the database directly and has no HTTP round-trip, so there is no token to abuse.
// There is still no unauthenticated first-run setup PAGE (a claim-the-admin race on loopback) --
// the operator runs the CLI on the machine instead.
// Upstream's OWN mayIssueCredentials (DEVKEYMINT1022, Koteg 25, #2163) is NOT ADOPTED: it still
// lets the bearer token mint the first user/credential over HTTP whenever zero dashboard_users
// rows exist -- exactly the bootstrap exception card 49960046 retired. The CLI_RECOVERY_ONLY error
// message IS adopted below (a strictly better message on the same refusal this file already
// gives). Several later upstream call sites (Koteg 26, DEVKEYFOLLOW1022, #2175) gate on the
// mayIssueCredentials/OWNER_SESSION_REQUIRED names, so this file exports its OWN strict versions
// under those names (session-only, no bootstrap exception) rather than leaving every caller broken
// -- see their definitions below, next to CREDENTIAL_MINT_KINDS. See
// src/fork-upstream/acknowledged-conflicts.ts.
//
// Principal discipline: every handler that grants or removes access checks the
// caller's auth kind against an EXPLICIT allowlist. Only 'token' and 'session'
// can reach these paths today (federation tokens are endpoint-scoped inside
// resolveAuth and never resolve here), but the allowlists exist so any future
// AuthResult kind -- e.g. per-device keys -- is denied by default. What a new
// credential type may do here must be a review decision, not the accident of
// an else-branch.

import type http from 'node:http'
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { notifySecurityEvent } from '../../notify.js'
import { parseCookies, SESSION_COOKIE_NAME } from '../auth-gate.js'
import {
  hashPassword,
  verifyPassword,
  assertPasswordPolicy,
  PasswordPolicyError,
} from '../password-hash.js'
import {
  createSession,
  resolveSession,
  revokeSession,
  revokeAllForUser,
  listUserSessions,
} from '../auth-sessions.js'
import {
  checkThrottle,
  recordFailure,
  recordSuccess,
  runDummyVerify,
} from '../login-throttle.js'
import {
  createDeviceKey,
  listDeviceKeys,
  revokeDeviceKey,
  getDeviceKey,
  agentKeyToAgentId,
  DEVICE_KEY_SCOPES,
  OPERATOR_KEY_DEFAULT_EXPIRY_DAYS,
  OPERATOR_KEY_MAX_EXPIRY_DAYS,
  type DeviceKeyScope,
} from '../auth-device-keys.js'
import { removeBridgeSshAccess, sshDirOverride } from '../bridge-enroll.js'
import {
  createDashboardUser,
  getDashboardUser,
  listDashboardUsers,
  countDashboardUsers,
  updateDashboardUserPassword,
  deleteDashboardUser,
  logConfigChange,
} from '../../db.js'
import type { RouteContext } from './types.js'

const LOGIN_BODY_MAX_BYTES = 8 * 1024
const USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/
const INVALID_CREDENTIALS = { error: 'Invalid credentials' }

// Set Secure only when the request arrived over https (Tailscale Serve sets
// x-forwarded-proto). The primary transport is plain http://127.0.0.1 where an
// unconditional Secure attribute would make Safari drop the cookie (Chrome
// exempts 127.0.0.1 as trustworthy; Safari's behavior there is inconsistent).
export function isHttps(req: http.IncomingMessage): boolean {
  const xf = req.headers['x-forwarded-proto']
  const v = Array.isArray(xf) ? xf[0] : xf
  return typeof v === 'string' && v.split(',')[0]!.trim().toLowerCase() === 'https'
}

function sessionCookie(token: string, req: http.IncomingMessage): string {
  const base = `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`
  return isHttps(req) ? `${base}; Secure` : base
}

function clearCookie(req: http.IncomingMessage): string {
  const base = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
  return isHttps(req) ? `${base}; Secure` : base
}

async function parseJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, { maxBytes: LOGIN_BODY_MAX_BYTES })).toString().trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// Explicit principal allowlist. Compares on the kind string so tests can
// exercise kinds the AuthResult union does not carry yet; anything not listed
// (including undefined OR NULL auth, which the gate should have 401'd already)
// fails. `== null` on purpose (card a9417631, F-6 follow-up): a caller can hand
// this a literal `null` (not just `undefined`) -- types.ts's own doc comment on
// the sibling federation field treats "absent/undefined and null" as the same
// no-identity case, and `auth !== undefined` alone let a null auth reach
// `auth.kind` and throw instead of refusing cleanly.
//
// Exported (2026-09-03) because the transcript route needs the same predicate:
// a caller-side gate duplicated in two files is exactly the kind of security
// check that drifts apart. One definition, one place to audit.
export function kindAllowed(auth: RouteContext['auth'], kinds: readonly string[]): boolean {
  return auth != null && kinds.includes(auth.kind)
}

export const FORBIDDEN_KIND = { error: 'Forbidden for this credential type' }

// Card 93ed929a (RedHat 16876, B1): `kind === 'device'` alone is NOT a human credential -- card
// 9655494c's agent:<id> device-key issuance means a fleet agent can hold its OWN device key, which
// resolves to this exact `kind: 'device'` shape. The device branch must exclude any key that
// agentKeyToAgentId resolves to an agent id -- only a non-agent device key (phone/Bridge pairing)
// stays human. Moved here from claude-plans.ts (card 6eca461e, RedHat N2/N3 re-gate) so
// agents.ts/settings.ts can reuse the same check instead of re-deriving it.
export function rejectIfNotHumanAuth(ctx: RouteContext): boolean {
  const isAgentDeviceKey = ctx.auth?.kind === 'device' && agentKeyToAgentId(ctx.auth.device) !== null
  if (!isAgentDeviceKey && (ctx.auth?.kind === 'session' || ctx.auth?.kind === 'device')) return false
  logger.warn({ authKind: ctx.auth?.kind ?? 'none', path: ctx.path, method: ctx.method },
    'Write rejected for non-human credential')
  json(ctx.res, { error: 'This operation requires a browser session or a device key, not the shared agent token.' }, 403)
  return true
}

// Who may manage dashboard users (list/create/delete). 'session' is included
// deliberately: a logged-in operator managing users is the existing behavior.
// A device key only as the Bridge, beside the owner's cookie (bridgeOwner below).
const USER_ADMIN_KINDS = ['token', 'session'] as const

// Who may mint/list/revoke device keys. The same operator set. A device key ALONE
// never: a key that could mint further keys would turn one leaked device into
// unlimited, unexpiring access. BRIDGEPWLOGIN1101 PR-2 (Dani 65623 (2)): a FULL key
// beside a valid owner session cookie may, because the proof there is the cookie,
// which a leaked key does not carry: the owner signed in with the password in that
// window, and logging out or the session's expiry ends it.
const DEVICE_KEY_ADMIN_KINDS = ['token', 'session'] as const

// Who may MINT a new credential (a device key or a dashboard user), as opposed to listing or
// revoking/deleting an existing one. 'token' -- the shared dashboard bearer every fleet agent
// holds -- is deliberately EXCLUDED here even though it is in the two lists above: WhiteHat (card
// 68254bd7 F1, NO-GO 14284) found that the shared bearer could mint itself a device key (POST
// /api/auth/device-keys) or a dashboard user (POST /api/auth/users, then log in for a session),
// and either new credential's kind ('device'/'session') passes the apply=true human-only gate on
// POST /api/fleet/import -- a two-step bypass of that gate using nothing but the token every agent
// already has. Listing and revoking/deleting are NOT part of this escalation (they reduce or
// merely read access, never grant a new one), so they stay on the wider lists above.
// No first-run exception, unlike upstream's mayIssueCredentials/DEVKEYMINT1022 (NOT adopted, see
// the file-top comment and src/fork-upstream/acknowledged-conflicts.ts) -- the first user is
// always the local CLI (card 49960046).
const CREDENTIAL_MINT_KINDS = ['session'] as const

/** The Bridge as the owner: a FULL device key with a valid owner session cookie beside it. No audit line here; the
 *  owner gate that follows (mayActAsOwner) writes it. Adopted from upstream BRIDGEPWLOGIN1101 (Dani 65623) --
 *  this fork's own mayIssueCredentials (below, next to CREDENTIAL_MINT_KINDS) is what mayActAsOwner falls back
 *  to, NOT upstream's bootstrap-exception version, which is not adopted (see file-top comment). */
export function bridgeOwner(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  return auth?.kind === 'device' && auth.scope === 'full' && ownerCookieSession(req) !== null
}

/** The owner's password-login session riding on this request as its cookie: its user name, or null. The ONE place
 *  the cookie branch is decided (BRIDGEPWLOGIN1101, Dani 65623 (a)): isOwnerSession (gromzo.ts), mayActAsOwner and
 *  mayActAsOwnerOrFirstRun all read it, so expiry, idle limit and logout (resolveSession) are the same for every gate. */
export function ownerCookieSession(req?: http.IncomingMessage): string | null {
  const cookie = req ? parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] : undefined
  if (!cookie) return null
  return resolveSession(cookie)?.username ?? null
}

/** BRIDGEPWLOGIN1101 (Dani 65623): every owner action, credential issuance included since PR-2 (device keys,
 *  users, Bridge enrolment, operator access, the fleet's Claude credential, plan login). mayIssueCredentials, plus a
 *  FULL device key sent alongside a valid owner session cookie: the Bridge, whose webview sends its key on every call
 *  while the owner signed in with the password inside it. The cookie is the owner's proof; the key adds nothing and
 *  must not hide it. A bare device key never passes; never an operator key, a peer or a sub-agent token -- and never
 *  the SHARED token either, even with a valid owner cookie beside it (KEEP FORK, card 49960046: that is exactly the
 *  token-plus-cookie self-escalation RedHat 17005 X1 retired, and this predicate is what approvals.ts, federation.ts,
 *  fleet-freeze.ts, autonomy.ts and operator-access.ts gate on -- see the file-top comment and the comment above
 *  mayIssueCredentials below). Only a caller whose auth already resolved to kind:'session' upstream of this handler
 *  counts; a bearer token never does, cookie or not.
 *  Each pass through the key branch is one audit line naming the owner.
 *  mayIssueCredentials here is this fork's own strict, session-only version (defined below, next to
 *  CREDENTIAL_MINT_KINDS) -- upstream's first-run bootstrap exception is not adopted there either (file-top comment). */
export function mayActAsOwner(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  if (auth?.kind === 'session') return true
  return bridgeOwnerAudited(auth, req)
}

/** The device-key branch of the owner gate: a FULL key with a valid owner session cookie beside it, and on a pass the
 *  one audit line naming the owner. */
function bridgeOwnerAudited(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  if (auth?.kind !== 'device' || auth.scope !== 'full') return false
  const owner = ownerCookieSession(req)
  if (owner === null) return false
  logger.info({ owner, auth: 'device', device: auth.device, method: req?.method, path: req?.url?.split('?')[0] }, 'owner action on a Bridge key: the owner session beside it')
  return true
}

/** OWNERGATE4-1104: the closed list of paths a fresh install needs before any dashboard login exists, and why each is
 *  on it. Only these may call mayActAsOwnerOrFirstRun; a source-scan test (owner-gate-first-run-pin.test.ts) pins
 *  every call and its reason to this list, so a new first-run caller cannot appear without editing it.
 *   - 'agent-create': POST /api/agents. The customer install creates its first agent in the onboarding wizard.
 *   - 'channel-setup': POST /api/agents/:name/channels/:provider (and the legacy /telegram). Onboarding step 2: the
 *     bot token and the owner's chat id, so the owner can reach the agent at all. ONLY while that agent's that channel
 *     is unconfigured (the call site checks channelIsUnconfigured: no setting in its .env and no approved sender;
 *     unreadable counts as configured); re-setting a configured channel is strict.
 *   - 'first-pairing': the channel pairing approve, ONLY while the channel has no approved sender yet (the call site
 *     checks channelHasNoApprovedSender). Onboarding step 3: the owner pairs themself; a second sender is strict.
 *   - 'onboarding-identity': POST /api/onboarding/identity. The wizard's first step (owner and agent names).
 *     Upstream's own list also carries 'onboarding-claude-auth' (POST /api/onboarding/claude-auth) -- NOT adopted
 *     (MikroB decision, msg 26761, option b, card a9417631, see onboarding.ts's own comment on that handler): this
 *     fork has no first-run exception for replacing the fleet's Claude credential, same posture as 'first-login'
 *     for a dashboard login. The operator uses the local CLI there too.
 *   - 'claude-plans-login': the plan login (routes/claude-plans-login.ts). The first Claude login of the install.
 *     ONLY while the install has no plan at all yet, the first plan (the call site checks noPlanExistsYet: no registry
 *     entry, no plan token in the vault; unreadable counts as one). A further plan could be the rotate target.
 *   - 'first-login': POST /api/auth/users. Creating the FIRST dashboard login; without this path a login could
 *     never be created from the dashboard, and every refuseOwner answer sends the user here. DELIBERATE DIVERGENCE
 *     from upstream OWNERGATE4-1104 (MikroB decision, msg 32033, card e3639e67, re card 49960046 / RedHat 17005 X1):
 *     the shared MAIN token does NOT qualify here, even though firstRunSharedToken would otherwise grant every other
 *     first-run reason the same generic way. Card 49960046 retired exactly "the shared bearer token can mint the
 *     first dashboard login", because every fleet agent holds that token and could self-escalate from a position no
 *     dashboard login could ever revoke (card 68254bd7/9655494c chain) -- upstream's bootstrap UX does not outweigh
 *     that threat model. CYBERSEC NO-GO 44879 F-1 (card e3639e67) closed the FULL-device-key path the same way: NO
 *     credential except the owner's own proof (mayActAsOwner) may create it; see firstRunSharedToken's own comment.
 *     See src/fork-upstream/acknowledged-conflicts.ts and DECISIONS.md.
 *   - 'first-device': POST /api/security/bridge-enroll and POST /api/auth/device-keys (mint). CYBERED NO-GO 44881
 *     R-1 (card e3639e67, MikroB msg 32503): the shared token minting even the FIRST device key is the same
 *     self-escalation card 49960046 retired for 'first-login' one hop earlier in the chain (token mints a key,
 *     that key would otherwise mint a login) -- also excluded from firstRunSharedToken. No HTTP path pairs a
 *     device before a dashboard login exists; the operator pairs the first Bridge through the local CLI. */
export const FIRST_RUN_PATHS = [
  'agent-create',
  'channel-setup',
  'first-pairing',
  'onboarding-identity',
  'claude-plans-login',
  'first-login',
  'first-device',
] as const

export type FirstRunPath = (typeof FIRST_RUN_PATHS)[number]

/** OWNERGATE4-1104: the shared token as the owner while no dashboard login exists. Only the shared token (never a
 *  sub-agent's own token), only with zero dashboard users (counted with the disabled ones: a disabled account still
 *  means a login was set up, so it must not reopen this path). Its single caller is mayActAsOwnerOrFirstRun, which
 *  excludes why === 'first-login' AND why === 'first-device' from this check entirely (deliberate divergence from
 *  upstream, see mayActAsOwnerOrFirstRun's own comments and card 49960046 / RedHat 17005 X1). */
function firstRunSharedToken(auth: RouteContext['auth']): boolean {
  if (auth?.kind !== 'token' || auth.tokenAgent) return false
  return countDashboardUsers(true) === 0
}

/** OWNERGATE4-1104: mayActAsOwner, plus the first-run setup for the closed list of paths in FIRST_RUN_PATHS.
 *  Why first-run exists: on a fresh customer install no dashboard login exists yet, so no request can carry the
 *  owner's proof, and the shared token is the one credential there is. The onboarding wizard (identity, Claude
 *  credential, first agent, its channel, the owner's pairing) must work then. Everything else -- including
 *  creating the first login and pairing the first device -- waits for the owner's own proof (mayActAsOwner,
 *  refuseOwner says to create one via the local CLI).
 *  Passes when mayActAsOwner passes; or when the caller is the shared token (kind 'token', not a sub-agent's token)
 *  and no dashboard user exists, EXCEPT 'first-login' and 'first-device' (see the divergence comment above: no
 *  credential but the owner's own proof may create the first dashboard login or pair the first device, not the
 *  shared token and not a device key either -- card e3639e67 / CYBERSEC NO-GO 44879 F-1, CYBERED NO-GO 44881 R-1).
 *  Each first-run pass writes one audit line { why, path, method } (no credential in it). */
export function mayActAsOwnerOrFirstRun(auth: RouteContext['auth'], req: http.IncomingMessage | undefined, why: FirstRunPath): boolean {
  if (mayActAsOwner(auth, req)) return true
  // DELIBERATE DIVERGENCE from upstream OWNERGATE4-1104 (MikroB decision, msg 32033, card e3639e67):
  // the shared fleet token never creates a dashboard login, zero users or not (card 49960046 / RedHat 17005 X1).
  // CYBERSEC NO-GO F-1 (comment 44879, MikroB decision re 44815): a FULL device key does not qualify for
  // 'first-login' either -- the earlier device-key widening reopened the same self-escalation one credential
  // type over (any agent's own device key, scope full, could mint the first dashboard login at zero users).
  // CYBERED NO-GO R-1 (comment 44881, MikroB msg 32503): the shared token minting the FIRST device key
  // ('first-device') is the same chain one hop earlier (that key could then try to mint a login) -- excluded too.
  // No credential except the owner's own proof may create either.
  const firstRun = why === 'first-login' || why === 'first-device' ? false : firstRunSharedToken(auth)
  if (!firstRun) return false
  logger.info({ why, path: req?.url?.split('?')[0], method: req?.method, auth: auth?.kind }, 'owner action on the first-run setup: no dashboard login exists yet')
  return true
}

/** BRIDGEFIRSTLOGIN1106: the owner's notice when the first dashboard login is created with a device key. Names the
 *  login and the device, never a credential. */
export function firstLoginNotice(username: string, device: string): string {
  return `[Biztonság] Létrejött az első dashboard-belépés (${username}) egy eszközkulccsal${device ? ` (eszköz: ${device})` : ''}. ` +
    'Ha nem te hoztad létre a Bridge-ből, a géphez férő valaki tette: a gépen töröld a belépést ' +
    `(npm run dashboard-user -- remove ${username}), és vond vissza az eszközkulcsokat (npm run dashboard-user -- security:reset).`
}

// Adopted from upstream's DEVKEYMINT1022 (#2163): a strictly better error message for the SAME
// refusal this file already gave the bearer token on password reset (FORBIDDEN_KIND) -- not a new
// mechanism. mayIssueCredentials/OWNER_SESSION_REQUIRED are NOT adopted alongside it.
export const CLI_RECOVERY_ONLY = {
  error: 'Resetting a password needs the dashboard login and the current password. Without them, recover on the machine itself: npm run dashboard-user -- reset-password <username>.',
  code: 'cli_recovery_only',
}

// Koteg 26 (DEVKEYFOLLOW1022, #2175): several upstream call sites across this and other route
// files (approvals.ts, claude-plans.ts, claude-plans-login.ts, federation.ts, fleet-freeze.ts,
// operator-access.ts, settings.ts, skills.ts) now gate on mayIssueCredentials/OWNER_SESSION_REQUIRED.
// Upstream's OWN mayIssueCredentials (DEVKEYMINT1022) is NOT adopted -- it carries the
// bootstrap/token-with-a-cookie exceptions card 49960046 retired (see the file-top comment). This
// is the fork's strict replacement under the SAME exported name so every caller compiles against
// the fork's existing session-only posture instead: exactly CREDENTIAL_MINT_KINDS, no exceptions.
export function mayIssueCredentials(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  void req // kept for call-site compatibility with upstream's signature; unused in the fork's strict, session-only check
  return kindAllowed(auth, CREDENTIAL_MINT_KINDS)
}

export const OWNER_SESSION_REQUIRED = {
  error: 'This needs the dashboard login (an owner session); the shared agent token cannot do this.',
  code: 'owner_session_required',
}

/** OWNERGATE2-1104: the error text when a strict owner gate refuses and no dashboard login exists yet. Then no
 *  request can carry the owner's proof, so the per-route text ("needs the dashboard login") would send the user to a
 *  login that is not there: the login has to be created first. */
export const OWNER_LOGIN_SETUP_REQUIRED_ERROR = 'This needs the dashboard login (an owner session), and no dashboard login exists yet. Create one first: Settings, Security, dashboard login. Then sign in and try again.'

/** OWNERGATE2-1104: the 403 an owner gate (mayActAsOwner) answers with. Always code owner_session_required,
 *  so every client that keys on the code keeps working; the per-route error text unless no dashboard login exists, in
 *  which case setup_required: true and OWNER_LOGIN_SETUP_REQUIRED_ERROR say to create one first. `extra` carries
 *  route-specific fields (e.g. `fields`). */
export function refuseOwner(res: http.ServerResponse, msg: string = OWNER_SESSION_REQUIRED.error, extra: Record<string, unknown> = {}): void {
  const setup = countDashboardUsers(true) === 0
  json(res, {
    ...OWNER_SESSION_REQUIRED,
    error: msg,
    ...extra,
    ...(setup ? { setup_required: true, error: OWNER_LOGIN_SETUP_REQUIRED_ERROR } : {}),
  }, 403)
}

const DEVICE_KEY_NAME_RE = /^[\p{L}\p{N} ._-]{1,64}$/u
const DEVICE_KEY_MAX_EXPIRY_DAYS = 3650

// { authenticated, method, user, device, login_available, setup_required }.
// authenticated keeps its exact old meaning for token callers (existing probes
// parse only that field): a valid bearer -> authenticated:true. A device key is
// an authenticated principal too (method:'device', device:<key name>).
// owner_session (BRIDGEPWLOGIN1101, Samu 64763): whether the owner's password session rides on THIS request (a
// session principal, or a valid owner cookie beside the bearer). A bool only (no id, no expiry), and only for a caller
// that could hold one: absent for an anonymous caller, an operator key and a sub-agent token. The Bridge reads it to
// offer the password login once per run.
function statusPayload(auth: RouteContext['auth'], req?: http.IncomingMessage) {
  const authenticated = auth?.kind === 'token' || auth?.kind === 'session' || auth?.kind === 'device'
  const method = authenticated ? auth!.kind : null
  const user = auth?.kind === 'session' ? auth.user ?? null : null
  const device = auth?.kind === 'device' ? auth.device ?? null : null
  const mayHoldOwner = auth?.kind === 'session' || (auth?.kind === 'token' && !auth.tokenAgent) || (auth?.kind === 'device' && auth.scope === 'full')
  return {
    authenticated,
    method,
    user,
    device,
    ...(mayHoldOwner ? { owner_session: auth?.kind === 'session' || ownerCookieSession(req) !== null } : {}),
    login_available: countDashboardUsers(false) >= 1,
    setup_required: countDashboardUsers(true) === 0,
  }
}

export async function tryHandleAuth(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, auth } = ctx

  if (path === '/api/auth/status' && method === 'GET') {
    json(res, statusPayload(auth, req))
    return true
  }

  if (path === '/api/auth/login' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const username = str(body.username).trim()
    const password = str(body.password)
    const usernameLc = username.toLowerCase()

    const throttle = checkThrottle(usernameLc)
    if (throttle.locked) {
      if (throttle.global) logger.warn('login: global failure cap reached -- all logins throttled')
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(throttle.retryAfterS), 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify({ error: 'Too many attempts', retry_after_s: throttle.retryAfterS }))
      return true
    }

    const user = username ? getDashboardUser(username) : undefined
    let ok = false
    if (user && !user.disabled && password) {
      ok = await verifyPassword(password, user.password_hash)
    } else {
      // Unknown user / disabled / empty input: run the dummy verify so timing
      // and lockout are identical to a real wrong-password attempt.
      await runDummyVerify(password)
    }

    if (!ok || !user) {
      recordFailure(usernameLc)
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify(INVALID_CREDENTIALS))
      return true
    }

    recordSuccess(usernameLc)
    // Session fixation defence: if a (valid) session cookie accompanied the
    // login, revoke it -- login always mints a fresh id.
    const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    if (presented) revokeSession(presented)
    const token = createSession(
      { userId: user.id, username: user.username },
      { userAgent: str(req.headers['user-agent']) || null, remoteNote: isHttps(req) ? 'https' : 'loopback' },
    )
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookie(token, req), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true, user: user.username }))
    return true
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    if (presented) revokeSession(presented)
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearCookie(req), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true }))
    return true
  }

  if (path === '/api/auth/logout-all' && method === 'POST') {
    if (auth?.kind !== 'session' || !auth.user) {
      json(res, { error: 'Session required' }, 400)
      return true
    }
    const user = getDashboardUser(auth.user)
    if (user) revokeAllForUser(user.id)
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearCookie(req), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true }))
    return true
  }

  if (path === '/api/auth/sessions' && method === 'GET') {
    if (auth?.kind !== 'session' || !auth.user) {
      json(res, { error: 'Session required' }, 400)
      return true
    }
    const user = getDashboardUser(auth.user)
    if (!user) {
      json(res, { error: 'User not found' }, 404)
      return true
    }
    json(res, { sessions: listUserSessions(user.id) })
    return true
  }

  if (path === '/api/auth/password' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const newPassword = str(body.new_password)

    // Card 49960046 (RedHat 17005 X3): the bearer break-glass branch used to let the shared
    // fleet token reset ANY user's password with no current_password proof, then log in as
    // them -- the second half of the X1/X3 self-escalation chain. Retired from HTTP: only a
    // session (which proves current_password below) may reset here now. The actual break-glass
    // path, for when no session exists or the owner is locked out, is the local CLI
    // (`npm run dashboard-user -- reset-password`, scripts/dashboard-user.ts) -- same trust
    // root as the rest of break-glass tooling, no HTTP round-trip, no token to abuse.
    if (auth?.kind === 'token') {
      // Adopted from upstream (DEVKEYMINT1022): a more specific message than the plain
      // FORBIDDEN_KIND below, same refusal.
      logger.warn({ agent: auth.agent }, 'password reset via bearer token refused (recovery is the CLI)')
      json(res, CLI_RECOVERY_ONLY, 403)
      return true
    }
    if (auth?.kind !== 'session' || !auth.user) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    const user = getDashboardUser(auth.user)
    if (!user) {
      json(res, { error: 'User not found' }, 404)
      return true
    }
    // Session callers must prove knowledge of the current password.
    const current = str(body.current_password)
    if (!(await verifyPassword(current, user.password_hash))) {
      json(res, INVALID_CREDENTIALS, 401)
      return true
    }

    try {
      assertPasswordPolicy(newPassword)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password' }, 400)
      return true
    }
    const hash = await hashPassword(newPassword)
    updateDashboardUserPassword(user.id, hash)
    // Revoke every other session of this user; keep the caller's own if present.
    const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    revokeAllForUser(user.id, presented ?? undefined)
    json(res, { ok: true })
    return true
  }

  if (path === '/api/auth/users' && method === 'GET') {
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // The usernames are the first half of a password guess, so the list takes the owner's session too
    // (DEVKEYFOLLOW1022). OWNERGATE4-1104: before the first login there is no user to list, and refuseOwner says so.
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Listing the dashboard logins needs the dashboard login (an owner session).')
      return true
    }
    json(res, { users: listDashboardUsers() })
    return true
  }

  if (path === '/api/auth/users' && method === 'POST') {
    // Card 49960046 (RedHat 17005 X1): there used to be a first-user bootstrap exception here that
    // let the shared fleet bearer mint itself a SESSION with zero dashboard_users rows, then
    // escalate from there (card 68254bd7 F1/9655494c chain). That mechanism is retired for good:
    // mayIssueCredentials (session-only, no bearer exception, any dashboard-user count) is the gate
    // for everything that mints a credential. Creating the FIRST dashboard login itself is a
    // DIFFERENT action, OWNERGATE4-1104's adopted 'first-login' first-run path (see FIRST_RUN_PATHS's
    // doc, mayActAsOwnerOrFirstRun below) -- but here the fork DIVERGES from upstream (MikroB decision,
    // msg 32033, card e3639e67): the shared MAIN token does NOT pass 'first-login', unlike every other
    // first-run reason. CYBERSEC NO-GO F-1 (comment 44879): a FULL device key does not qualify for it
    // either, for the same reason -- no credential except the owner's own proof may create the first
    // dashboard login. There is therefore no first-run widening of this kind gate at all.
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // ONBOARDOWNERPW1107: which branch let the request through is decided ONCE, here (mayActAsOwner writes its audit
    // line on a pass, so it is not asked twice): the owner's proof, or the first-run pass, which holds only while no
    // login exists and is counted again right before the insert below.
    const asOwner = mayActAsOwner(auth, req)
    if (!asOwner && !mayActAsOwnerOrFirstRun(auth, req, 'first-login')) {
      json(res, OWNER_SESSION_REQUIRED, 403)
      return true
    }
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const username = str(body.username).trim()
    const password = str(body.password)
    if (!USERNAME_RE.test(username)) {
      json(res, { error: 'Invalid username (1-64 chars: letters, digits, . _ -)' }, 400)
      return true
    }
    if (getDashboardUser(username)) {
      json(res, { error: 'User already exists' }, 409)
      return true
    }
    try {
      assertPasswordPolicy(password)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password' }, 400)
      return true
    }
    const hash = await hashPassword(password)
    // ONBOARDOWNERPW1107: the first-run pass was decided when the request arrived; the body read and the hash were
    // awaited since. It holds only while no login exists, so count again here, AFTER the last await and right before
    // the (synchronous, better-sqlite3) insert: two racing windows create one first login, and a request that held
    // its body open is refused once a login exists. The owner's proof (asOwner) needs no recount.
    if (!asOwner && countDashboardUsers(true) !== 0) {
      json(res, OWNER_SESSION_REQUIRED, 403)
      return true
    }
    let created: ReturnType<typeof createDashboardUser>
    try {
      created = createDashboardUser(username, hash)
    } catch (err) {
      // The same name added twice at once: the UNIQUE index answers, as a 409 like the check above, not a 500.
      if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        json(res, { error: 'User already exists' }, 409)
        return true
      }
      throw err
    }
    logger.info({ username: created.username }, 'dashboard user created')
    // BRIDGEFIRSTLOGIN1106: the first login made with a device key (the first-run branch: a key, no owner session) is
    // told to the owner's channel, Slack first (notifySecurityEvent -> notifyOwner). With no channel set up yet (a
    // fresh install often has none) the notice is silent by design and the audit lines are the record: the first-run
    // one (mayActAsOwnerOrFirstRun) and this one.
    if (auth?.kind === 'device' && ownerCookieSession(req) === null) {
      logger.info({ username: created.username, device: auth.device }, 'the first dashboard login was created with a device key')
      void notifySecurityEvent(firstLoginNotice(created.username, String(auth.device ?? '')))
    }
    json(res, { ok: true, user: { id: created.id, username: created.username } }, 201)
    return true
  }

  if (path === '/api/auth/device-keys' && method === 'GET') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    json(res, { keys: listDeviceKeys() })
    return true
  }

  if (path === '/api/auth/device-keys' && method === 'POST') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // CYBERED NO-GO 44881 R-1 (card e3639e67): 'first-device' is still checked through
    // mayActAsOwnerOrFirstRun for the closed-list source pin, but it never passes for the shared token
    // any more -- only the owner's own proof (mayActAsOwner) mints a device key, same as 'first-login'.
    if (!mayActAsOwnerOrFirstRun(auth, req, 'first-device')) {
      refuseOwner(res, 'Issuing a device key needs the dashboard login (an owner session).')
      return true
    }
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const name = str(body.name).trim()
    if (!DEVICE_KEY_NAME_RE.test(name)) {
      json(res, { error: 'Invalid device name (1-64 chars: letters, digits, space, . _ -)' }, 400)
      return true
    }
    // DASHOPERATOR1005: an 'operator' key reaches /api/operator/* only and MUST
    // expire (90 days unless set); asking for one without an end date is a 400.
    const scope = body.scope === undefined ? 'full' : body.scope
    if (!(DEVICE_KEY_SCOPES as readonly unknown[]).includes(scope)) {
      json(res, { error: `Invalid scope (${DEVICE_KEY_SCOPES.join(' | ')})` }, 400)
      return true
    }
    if (scope === 'operator' && (body.expires_in_days === 0 || body.expires_in_days === null)) {
      json(res, { error: 'An operator key must expire' }, 400)
      return true
    }
    // Expiry is opt-in for a full key: absent/0 means it lives until revoked.
    let expiresInDays: number | undefined = scope === 'operator' ? OPERATOR_KEY_DEFAULT_EXPIRY_DAYS : undefined
    if (body.expires_in_days !== undefined && body.expires_in_days !== null && body.expires_in_days !== 0) {
      const n = Number(body.expires_in_days)
      // An operator key has its own, shorter ceiling (a year); a full key keeps 3650.
      const maxDays = scope === 'operator' ? OPERATOR_KEY_MAX_EXPIRY_DAYS : DEVICE_KEY_MAX_EXPIRY_DAYS
      if (!Number.isFinite(n) || n <= 0 || n > maxDays) {
        json(res, { error: `Invalid expires_in_days (1-${maxDays})` }, 400)
        return true
      }
      expiresInDays = n
    }
    const minted = createDeviceKey(name, { expiresInDays, scope: scope as DeviceKeyScope })
    logger.info({ id: minted.id, name: minted.name, expiresAt: minted.expiresAt, scope: minted.scope }, 'device key minted')
    // `key` is the one and only disclosure of the raw credential.
    json(res, { ok: true, id: minted.id, name: minted.name, key: minted.key, created_at: minted.createdAt, expires_at: minted.expiresAt, scope: minted.scope }, 201)
    return true
  }

  const deviceKeyMatch = /^\/api\/auth\/device-keys\/(\d+)$/.exec(path)
  if (deviceKeyMatch && method === 'DELETE') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // Every lane passes the owner gate (DEVKEYREVOKETOKEN1104). Revoking a key can lock the owner out of their own
    // Bridge (and drops its SSH line), so the shared access token alone is not enough once a dashboard login exists:
    // every sub-agent can read that token. The browser login (session), the token with the owner's session cookie
    // beside it, and the Bridge's full key with that cookie pass; before the first login nothing does
    // (OWNERGATE4-1104, refuseOwner says to create the login). On the device lane it also writes the audit line
    // naming the owner (Dani 65912 (2)).
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Revoking a device key needs the dashboard login (an owner session).')
      return true
    }
    const id = Number(deviceKeyMatch[1])
    const key = getDeviceKey(id)
    if (!key || !revokeDeviceKey(id)) {
      json(res, { error: 'Device key not found' }, 404)
      return true
    }
    // Bridge-paired key: revoke means BOTH halves at once -- the dashboard
    // key (above) and the SSH authorized_keys line. Idempotent on the SSH
    // side; a failure there must not resurrect the already-revoked key, so it
    // is reported, not rolled back.
    let sshRemoved: boolean | undefined
    if (key.installId) {
      try {
        sshRemoved = await removeBridgeSshAccess(key.installId)
      } catch (err) {
        logger.error({ err, id, installId: key.installId }, 'device key revoked but authorized_keys removal failed')
        sshRemoved = false
      }
      logConfigChange('security.bridge_revoke', null, `${key.name} (${key.installId}) ssh_removed=${sshRemoved}${sshDirOverride() ? ' sshdir_override=1' : ''}`, auth!.kind === 'device' ? `bridge:${ownerCookieSession(req) ?? '?'}` : auth!.kind)
    }
    logger.info({ id, name: key.name, installId: key.installId ?? undefined, sshRemoved }, 'device key revoked')
    json(res, { ok: true, ...(key.installId ? { ssh_removed: sshRemoved } : {}) })
    return true
  }

  // Card 9655494c F1-B1 (RedHat NO-GO 17005, MikroB decision 17006): mint/rotate/revoke for an
  // agent:<id> identity key is no longer reachable over HTTP AT ALL, under any auth kind --
  // including a real session. The measured bypass (at the time): a session proved nothing about a
  // human, because the shared dashboard token could itself produce one, either by creating the
  // FIRST user (bootstrap, X1) or by break-glass-resetting an existing owner's password (X3), then
  // logging in as that user. Both X1 and X3 are themselves retired now (card 49960046), but this
  // capability stays CLI-only regardless -- it was never only the X1/X3 bypass that justified it,
  // a session-only gate (the previous CREDENTIAL_MINT_KINDS check) separated "the owner" from
  // "anyone holding the one token every fleet script already has" less cleanly than no HTTP at all.
  // The fix is structural, not a stronger check: this capability is retired from HTTP entirely, and
  // moved to a local-only CLI (`npm run dashboard-user -- agent-key:mint/:revoke`, called by
  // store/agent-key-provision.sh) that talks to the database directly -- the same trust root as
  // the rest of break-glass tooling (scripts/dashboard-user.ts: "I can run this CLI IS the root
  // credential"), which has no HTTP round-trip and therefore no session to forge in the first place.
  if (path === '/api/auth/agent-keys' && method === 'POST') {
    json(res, { error: 'agent-kulcs kiadása csak helyi CLI-ből lehetséges (npm run dashboard-user -- agent-key:mint), HTTP-n nem' }, 403)
    return true
  }
  if (/^\/api\/auth\/agent-keys\/[^/]+$/.test(path) && method === 'DELETE') {
    json(res, { error: 'agent-kulcs visszavonása csak helyi CLI-ből lehetséges (npm run dashboard-user -- agent-key:revoke), HTTP-n nem' }, 403)
    return true
  }

  const delMatch = /^\/api\/auth\/users\/([^/]+)$/.exec(path)
  if (delMatch && method === 'DELETE') {
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // KEEP FORK: deleting a user is deliberately token-admissible, not gated behind
    // mayActAsOwner (see src/fork-upstream/acknowledged-conflicts.ts, auth-routes.test.ts entry --
    // an earlier round's merge wrongly imported this exact upstream check here and flipped the
    // TOKEN_AUTH delete-user assertion from 200 to 403, caught by fleet-test).
    const username = decodeURIComponent(delMatch[1]!)
    const user = getDashboardUser(username)
    if (!user) {
      json(res, { error: 'User not found' }, 404)
      return true
    }
    deleteDashboardUser(username)
    revokeAllForUser(user.id)
    // Deleting the last user is the documented way to return to token-only mode.
    logger.info({ username, remaining: countDashboardUsers(true) }, 'dashboard user deleted')
    json(res, { ok: true })
    return true
  }

  return false
}
