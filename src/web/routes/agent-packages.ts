// Agent package credential and catalog (MIOAGENTINSTALL1114, PR-I2; plan 6, 6.4, 6.5), ported for
// card 1a1bb34f -- READ-SIDE ONLY this landing:
//
//   GET    /api/agent-packages/credential  -> {connected:false} | {connected:true, label, deviceTokenId, connectedAt}
//   POST   /api/agent-packages/credential  {code:"PPPP-SSSSSSSS"} -> the GET shape + replaced, replacedDeviceTokenId
//   DELETE /api/agent-packages/credential  -> {ok:true, connected:false, remoteRevoked:false}
//   GET    /api/agent-packages/catalog     -> {catalog: <the publishing side's body>, knownKids: [<kid>], origin, marveenVersion}
//
// install-package / package/check / package/apply are NOT ported here -- that whole subsystem
// (plus the agent-creation machinery a package install needs, fleetBaseRulesBlock/
// renderFleetBaseRules and its deps) is deferred to follow-up card a7af3fe5 (Peti 15765, MikroB
// decision comment 45002 on this card).
//
// Every route sits behind AGENT_CATALOG_ENABLED (config-registry.ts, default '0') -- same
// kill-switch posture as kg.ts's KG_ENABLED: while it is off, every path here 404s and NOTHING
// calls out to api.marveen.io. Within that, every route also takes the owner (mayActAsOwner)
// BEFORE it reads a body: the credential lets this machine redeem a device-link token on the
// owner's account. The network and the credential file are remote.ts's; this file never sees the
// token. The Remote comes from `deps` (5.2): the released build is what web.ts wires, the handler
// called with ONE argument, so RELEASED_DEPS and its fixed origin apply; a test passes its own
// deps with a test origin.

import { getEffectiveSettingValue } from '../../settings-store.js'
import { json, methodNotAllowed, readBodyOrRefuse } from '../http-helpers.js'
import { RELEASED_KEYS } from '../agent-package/keys.js'
import { PACKAGE_ORIGIN, deleteCredential, makeRemote, readCredentialView, type Remote } from '../agent-package/remote.js'
import { currentVersion } from '../update-checker.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED } from './auth.js'
import type { RouteContext } from './types.js'
import type { Jwk } from '../agent-package/verify.js'

export type PackageDeps = {
  keys: readonly Jwk[]; fetchImpl: typeof fetch; now: () => Date; remote: Remote
}

export const RELEASED_DEPS: PackageDeps = {
  keys: RELEASED_KEYS,
  fetchImpl: fetch,
  now: () => new Date(),
  remote: makeRemote(PACKAGE_ORIGIN),
}

const CREDENTIAL_PATH = '/api/agent-packages/credential'
const CATALOG_PATH = '/api/agent-packages/catalog'
/** Plan 6: a request body is at most 4 KiB. */
const BODY_MAX_BYTES = 4 * 1024
const BAD_REQUEST = { error: 'bad_request' }

const AGENT_CATALOG_DISABLED = { error: 'agent_catalog_disabled' }

/** AGENT_CATALOG_ENABLED (platform kill switch, config-registry.ts) -- off (the default) means
 *  every route below 404s and the remote module is never called, same no-op-until-flagged
 *  pattern kg.ts's kgEnabled() uses. hasCredential()/readCredentialView() never run while this is
 *  off, so a stored credential does nothing until an owner explicitly turns it on.
 *
 *  The accepted "on" value is EXACTLY the trimmed string '1', not a wider true/on/yes set
 *  (CYBERSEC NO-GO 45078, F-1): the registry's `loosens` owner-flip gate only recognizes the
 *  0->1 pair, so a .env value outside that single shape (true, TRUE, on, On, yes, 01, ...)
 *  would read as enabled here while bypassing the owner-session-required flip the registry and
 *  DECISIONS.md both claim. Widening this set again silently reopens that bypass. */
function agentCatalogEnabled(): boolean {
  try {
    return String(getEffectiveSettingValue('AGENT_CATALOG_ENABLED')).trim() === '1'
  } catch {
    return false
  }
}

/**
 * The device-link code (A-side contract 4.1: `PPPP-SSSSSSSS`, Crockford base32)
 * in its canonical form, or null. As Crockford decoding reads it: case does not
 * matter, blanks and hyphens are ignored, O reads as 0 and I, L as 1.
 */
export function normalizeLinkCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(s)) return null
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

/**
 * The redeem body: exactly {code}. null for anything else (the parse error is dropped, T1), and
 * 'invalid_code' for a string code that is not a link code: that is a mistyped code, and the
 * owner is told to check it (MIOAGENTKODHIBA1203), not to reload the page.
 */
function codeFromBody(raw: Buffer): string | 'invalid_code' | null {
  let v: unknown
  try {
    v = JSON.parse(raw.toString('utf8'))
  } catch {
    return null
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const keys = Object.keys(v)
  if (keys.length !== 1 || keys[0] !== 'code') return null
  const rawCode = (v as { code: unknown }).code
  if (typeof rawCode !== 'string') return null
  return normalizeLinkCode(rawCode) ?? 'invalid_code'
}

export async function tryHandleAgentPackages(ctx: RouteContext, deps: PackageDeps = RELEASED_DEPS): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path !== CREDENTIAL_PATH && path !== CATALOG_PATH) return false

  if (!agentCatalogEnabled()) {
    json(res, AGENT_CATALOG_DISABLED, 404)
    return true
  }

  if (path === CREDENTIAL_PATH && method === 'GET') {
    if (!mayActAsOwner(ctx.auth, req)) { json(res, OWNER_SESSION_REQUIRED, 403); return true }
    // MIOAGENTB4-1122 (Marveen 84855): `configured` is the condition every outgoing call answers not_configured on.
    // While it is false the dashboard shows neither the menu item nor the connect box.
    json(res, { ...readCredentialView(), configured: deps.remote.configured() })
    return true
  }

  if (path === CREDENTIAL_PATH && method === 'POST') {
    if (!mayActAsOwner(ctx.auth, req)) { json(res, OWNER_SESSION_REQUIRED, 403); return true }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: BODY_MAX_BYTES })
    if (raw === null) return true
    const code = codeFromBody(raw)
    if (code === null) { json(res, BAD_REQUEST, 400); return true }
    if (code === 'invalid_code') { json(res, { error: 'invalid_code' }, 400); return true }
    const r = await deps.remote.redeem(code, { fetchImpl: deps.fetchImpl, now: deps.now })
    if (!r.ok) { json(res, r.refusal.body, r.refusal.status); return true }
    json(res, { ...r.view, replaced: r.replaced, replacedDeviceTokenId: r.replacedDeviceTokenId })
    return true
  }

  if (path === CREDENTIAL_PATH && method === 'DELETE') {
    if (!mayActAsOwner(ctx.auth, req)) { json(res, OWNER_SESSION_REQUIRED, 403); return true }
    try {
      deleteCredential()
    } catch {
      json(res, { error: 'credential_delete_failed' }, 500)
      return true
    }
    json(res, { ok: true, connected: false, remoteRevoked: false })
    return true
  }

  if (path === CATALOG_PATH && method === 'GET') {
    if (!mayActAsOwner(ctx.auth, req)) { json(res, OWNER_SESSION_REQUIRED, 403); return true }
    const r = await deps.remote.catalog({ fetchImpl: deps.fetchImpl, now: deps.now })
    if (!r.ok) { json(res, r.refusal.body, r.refusal.status); return true }
    // MIOAGENTB4-1122 (Samu D2): the kids this build accepts, BESIDE the unchanged body, so the dashboard can lock a
    // card before a download. Public key ids, not secrets; the server still refuses on its own. The origin is the
    // only place the dashboard loads a package picture from (Samu, extra 1); the own version locks a card whose
    // minimum is higher.
    json(res, { catalog: r.catalog, knownKids: deps.keys.map((k) => k.kid), origin: deps.remote.origin(), marveenVersion: currentVersion() })
    return true
  }

  if (path === CREDENTIAL_PATH) { methodNotAllowed(res, method, ['GET', 'POST', 'DELETE']); return true }
  if (path === CATALOG_PATH) { methodNotAllowed(res, method, ['GET']); return true }
  return false
}
