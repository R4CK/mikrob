// Agent package credential, catalog and install (MIOAGENTINSTALL1114, PR-I2/PR-I3; plan 6, 6.1,
// 6.4, 6.5), ported for card 1a1bb34f (credential/catalog, read-side) and card a7af3fe5 subtask 5b
// (install-package):
//
//   GET    /api/agent-packages/credential  -> {connected:false} | {connected:true, label, deviceTokenId, connectedAt}
//   POST   /api/agent-packages/credential  {code:"PPPP-SSSSSSSS"} -> the GET shape + replaced, replacedDeviceTokenId
//   DELETE /api/agent-packages/credential  -> {ok:true, connected:false, remoteRevoked:false}
//   GET    /api/agent-packages/catalog     -> {catalog: <the publishing side's body>, knownKids: [<kid>], origin, marveenVersion}
//   POST   /api/agents/install-package     {slug} -> {ok, name, version, modelHintApplied, skillReport}
//
// package/check and package/apply (the update path) are NOT ported here -- deferred to a further
// subtask of a7af3fe5 (Peti 15765, MikroB decision comment 45002 on this card).
//
// Every route sits behind AGENT_CATALOG_ENABLED (config-registry.ts, default '0') -- same
// kill-switch posture as kg.ts's KG_ENABLED: while it is off, every path here 404s and NOTHING
// calls out to api.marveen.io. Within that, every route also takes the owner (mayActAsOwner)
// BEFORE it reads a body: the credential lets this machine redeem a device-link token on the
// owner's account, and an install writes to the agents folder on the owner's behalf. The network
// and the credential file are remote.ts's; this file never sees the token. The Remote comes from
// `deps` (5.2): the released build is what web.ts wires, the handler called with ONE argument, so
// RELEASED_DEPS and its fixed origin apply; a test passes its own deps with a test origin.
//
// Base-creation seam (MIKROB-DONTES, kanban comment 45142, option b): install-package calls
// agent-package/install.ts's runInstallBlock, which calls routes/agents.ts's ALREADY-EXPORTED
// refuseIfCliCannotLaunch and the same agent-scaffold.ts functions POST /api/agents uses
// (writeInstalledAgentBase, pinned equivalent to routes/agents.ts:1417-1430 by
// agent-package-install-base.test.ts). routes/agents.ts itself is unmodified by this subtask.

import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID, STORE_DIR } from '../../config.js'
import { createAgentMessage } from '../../db.js'
import { isValidModelId } from '../../model-id.js'
import { logger } from '../../logger.js'
import { notifyOwner } from '../../notify.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { json, methodNotAllowed, readBodyOrRefuse } from '../http-helpers.js'
import { RELEASED_KEYS } from '../agent-package/keys.js'
import { PACKAGE_ORIGIN, deleteCredential, hasCredential, makeRemote, readCredentialView, type Remote } from '../agent-package/remote.js'
import { SLUG_RE, meetsMinMarveenVersion, parseVersion, verifyDelivery, type Jwk } from '../agent-package/verify.js'
import { agentsBaseDir, isReservedName, markerPathOf } from '../agent-package/marker.js'
import {
  flushPendingPackageNotices, ownerDisplayName, packageSkillReport, readPackageManifest, reapInterruptedPackageInstalls, runInstallBlock,
  sameDeviceLayout, OWNER_DISPLAY_NAME_MAX_INPUT,
} from '../agent-package/install.js'
import { sanitizeAgentName } from '../sanitize.js'
import { launchableInstallDefault } from '../default-model-guard.js'
import { currentVersion } from '../update-checker.js'
import { serializeSkillsDir } from '../skills-dir-queue.js'
import { agentTextLang } from '../agent-text-lang.js'
import { isAgentRunning } from '../agent-process.js'
import { listAgentNames } from '../agent-config.js'
import { refuseIfCliCannotLaunch } from './agents.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED } from './auth.js'
import type { RouteContext } from './types.js'

export type PackageDeps = {
  keys: readonly Jwk[]; fetchImpl: typeof fetch; now: () => Date; remote: Remote
  /** The owner alert path for the installer's stored notices (plan 7.3, N16); none: the notices wait for the next start. */
  notify?: (text: string) => Promise<boolean>
}

export const RELEASED_DEPS: PackageDeps = {
  keys: RELEASED_KEYS,
  fetchImpl: fetch,
  now: () => new Date(),
  remote: makeRemote(PACKAGE_ORIGIN),
  notify: notifyOwner,
}

const CREDENTIAL_PATH = '/api/agent-packages/credential'
const CATALOG_PATH = '/api/agent-packages/catalog'
const INSTALL_PATH = '/api/agents/install-package'
/** Plan 6: a request body is at most 4 KiB. */
const BODY_MAX_BYTES = 4 * 1024
const BAD_REQUEST = { error: 'bad_request' }

// CYBERSEC J-3 (card 1a1bb34f, round 2 comment 45093): "by design a plain .env line can never
// turn this on ... only an owner session override does. Worth one sentence in the owner-facing
// text when the UI lands on a7af3fe5." No dashboard UI lands in this subtask (backend-only), so
// the sentence is carried here, on the one place the disabled state is actually observable today
// (the route's own error body) -- whichever surface renders it next inherits the text instead of
// having to re-derive it.
const AGENT_CATALOG_DISABLED = {
  error: 'agent_catalog_disabled',
  message: 'Agent packages are off. An owner session (not a plain .env edit) turns this on in Settings.',
}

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

/** The install body: exactly {slug}, or {slug, display_name} (the name the owner chose for the
 *  dashboard). Any other key is a 400 bad_request; a display_name that is not a string, longer
 *  than OWNER_DISPLAY_NAME_MAX_INPUT, or against a manifest text rule after cleaning is its own
 *  400, so the dialog can say which field is wrong. */
function installBodyOf(raw: Buffer): { slug: string; displayName?: string } | 'bad_request' | 'invalid_display_name' {
  let v: unknown
  try {
    v = JSON.parse(raw.toString('utf8'))
  } catch {
    return 'bad_request'
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'bad_request'
  const keys = Object.keys(v)
  if (!keys.includes('slug') || keys.some((k) => k !== 'slug' && k !== 'display_name')) return 'bad_request'
  const { slug, display_name: rawName } = v as { slug: unknown; display_name?: unknown }
  if (typeof slug !== 'string') return 'bad_request'
  if (rawName === undefined) return { slug }
  if (typeof rawName !== 'string' || Array.from(rawName).length > OWNER_DISPLAY_NAME_MAX_INPUT) return 'invalid_display_name'
  const name = ownerDisplayName(rawName)
  if (name === null) return 'invalid_display_name'
  return name === undefined ? { slug } : { slug, displayName: name }
}

type Answer = { status: number; body: Record<string, unknown> }

/** An entry at `p`, a dangling link included (existsSync follows links). */
function entryExists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** Plan 7.3: after a cleanup or a set-aside beside a live server, the stored owner notices go out (best effort). */
function flushNotices(deps: PackageDeps): void {
  if (!deps.notify) return
  void flushPendingPackageNotices(deps.notify).catch((err) => logger.warn({ err }, 'agent package owner notices were not sent'))
}

/**
 * What stands under the name now. null when the name is free. A marker that stands is first given
 * to the reaper (it cannot belong to a running install: the block is synchronous); one that stays is stale_install.
 */
function nameStateRefusal(slug: string): Answer | null {
  if (entryExists(markerPathOf(slug))) {
    reapInterruptedPackageInstalls({ only: slug })
    if (entryExists(markerPathOf(slug))) return { status: 409, body: { error: 'stale_install' } }
  }
  const dir = join(agentsBaseDir(), slug)
  if (!entryExists(dir)) return null
  const m = readPackageManifest(dir)
  if (m.state === 'ok' && m.manifest.payload.slug === slug) {
    return { status: 409, body: { error: 'already_installed', version: m.manifest.payload.version } }
  }
  return { status: 409, body: { error: 'name_taken' } }
}

const UNSUPPORTED_LAYOUT_MESSAGE = 'Package install is not available on this layout: the agents folder and the store folder are on different volumes. Put both on one volume, then install again.'

/** The catalog row of `slug`, or null (the catalog body is the publishing side's, so every field is checked). */
function catalogEntry(catalog: Record<string, unknown>, slug: string): Record<string, unknown> | null {
  const list = catalog.packages
  if (!Array.isArray(list)) return null
  for (const p of list) {
    if (p !== null && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).slug === slug) return p as Record<string, unknown>
  }
  return null
}

/**
 * POST /api/agents/install-package. Steps 1-5 are local and download nothing: on a trial account
 * the first successful download fixes the one pick, so every local refusal comes first.
 */
async function installPackage(ctx: RouteContext, deps: PackageDeps): Promise<void> {
  const { req, res } = ctx
  // 1. the owner, before the body.
  if (!mayActAsOwner(ctx.auth, req)) { json(res, OWNER_SESSION_REQUIRED, 403); return }
  // 2. the body and the slug.
  const raw = await readBodyOrRefuse(req, res, { maxBytes: BODY_MAX_BYTES })
  if (raw === null) return
  const body = installBodyOf(raw)
  if (body === 'bad_request') { json(res, BAD_REQUEST, 400); return }
  if (body === 'invalid_display_name') { json(res, { error: 'invalid_display_name' }, 400); return }
  const slug = body.slug
  if (!SLUG_RE.test(slug) || sanitizeAgentName(slug) !== slug) { json(res, { error: 'invalid_slug' }, 400); return }
  // 3. a reserved name.
  if (isReservedName(slug)) { json(res, { error: 'name_reserved' }, 409); return }
  // 4. the layout (a set-aside must be one rename), then the name's state, in the skills-dir queue.
  if (!sameDeviceLayout(STORE_DIR)) { json(res, { error: 'unsupported_layout', message: UNSUPPORTED_LAYOUT_MESSAGE }, 409); return }
  const taken = await serializeSkillsDir(() => nameStateRefusal(slug))
  flushNotices(deps)
  if (taken !== null) { json(res, taken.body, taken.status); return }
  // 5. the own version, the CLI gate on the default model, the credential, the keys and the origin.
  const ownVersion = currentVersion()
  if (parseVersion(ownVersion) === null) { json(res, { error: 'own_version_unknown' }, 500); return }
  let model = await launchableInstallDefault('agent-package-install', { fresh: true })
  const cliGate = await refuseIfCliCannotLaunch(model)
  if (cliGate) { json(res, { error: cliGate.message, code: cliGate.code, params: cliGate.params }, 422); return }
  if (!hasCredential()) { json(res, { error: 'not_connected' }, 409); return }
  if (deps.keys.length === 0 || !deps.remote.configured()) {
    json(res, { error: 'download_failed', reason: 'not_configured' }, 502)
    return
  }
  // 5b. the signing key, BEFORE the download: on a trial account the download fixes the one pick,
  // so a package this build's keys would refuse must be refused here. The publishing side cannot
  // know our keys; the catalog names each package's kid. Fail-closed: no catalog row or no kid
  // means no download.
  const cat = await deps.remote.catalog({ fetchImpl: deps.fetchImpl, now: deps.now })
  if (!cat.ok) { json(res, cat.refusal.body, cat.refusal.status); return }
  const entry = catalogEntry(cat.catalog, slug)
  if (entry === null) { json(res, { error: 'package_not_found' }, 404); return }
  if (typeof entry.kid !== 'string' || !deps.keys.some((k) => k.kid === entry.kid)) { json(res, { error: 'unknown_kid' }, 409); return }
  // 6. the download.
  const dl = await deps.remote.download(slug, ownVersion, { fetchImpl: deps.fetchImpl, now: deps.now })
  if (!dl.ok) { json(res, dl.refusal.body, dl.refusal.status); return }
  // 7. the verification: nothing is written for a package that fails it.
  const v = verifyDelivery(dl.bytes, slug, deps.keys)
  if (!v.ok) {
    json(res, { error: 'package_rejected', step: v.step, reason: v.reason, ...(v.detail ? { detail: v.detail } : {}) }, 422)
    return
  }
  const pkg = v.pkg
  // 8. the minimum version (the publishing side decided it already; this is the safety net).
  if (!meetsMinMarveenVersion(ownVersion, pkg.minMarveenVersion)) {
    json(res, { error: 'incompatible', minMarveenVersion: pkg.minMarveenVersion }, 409)
    return
  }
  // 9. the model hint. Upstream gates this against AGENT_MODEL_CHOICES (a closed picker list);
  // this fork has no such list (card d041760b: the picker allows any provider/model shape), so the
  // substitute gate is startsWith('claude-') -- the actual security property upstream's comment M26
  // names ("the payload must not send the owner's conversations to another provider") -- plus the
  // fork's own shape check (isValidModelId, rejects shell-meaningful characters) and the same
  // CLI-launchability gate. This is narrower than upstream in one direction (any syntactically
  // valid claude-* id is accepted, not just a curated subset) and identical in the provider-safety
  // direction; flagged here for the gate to assess explicitly rather than silently narrowing scope.
  let modelHintApplied: boolean | null = null
  if (pkg.modelHint !== null) {
    modelHintApplied = false
    if (pkg.modelHint.startsWith('claude-') && isValidModelId(pkg.modelHint)
      && (await refuseIfCliCannotLaunch(pkg.modelHint)) === null) {
      model = pkg.modelHint
      modelHintApplied = true
    }
  }
  // 10. the disk phase: one synchronous block in the skills-dir queue.
  const driveFolder = String(getEffectiveSettingValue('OWNER_DRIVE_FOLDER') || '')
  const lang = agentTextLang()
  const now = deps.now()
  const out = await serializeSkillsDir(() => {
    const r = runInstallBlock({ name: slug, pkg, model, driveFolder, lang, now, ...(body.displayName ? { displayName: body.displayName } : {}) })
    if (r.ok) return { ok: true as const, skillReport: packageSkillReport(slug, pkg, now) }
    if (r.kind === 'marker_exists') return { ok: false as const, answer: { status: 409, body: { error: 'stale_install' } } }
    if (r.kind === 'dir_exists') {
      return { ok: false as const, answer: nameStateRefusal(slug) ?? { status: 409, body: { error: 'name_taken' } } }
    }
    return { ok: false as const, answer: { status: 500, body: { error: 'install_failed' } } }
  })
  if (!out.ok) {
    flushNotices(deps)
    json(res, out.answer.body, out.answer.status)
    return
  }
  // 11. the answer, then the fleet notice: the NAME only, never the package's description.
  json(res, { ok: true, name: slug, version: pkg.version, modelHintApplied, skillReport: out.skillReport })
  try {
    const running = listAgentNames().filter((a) => a !== slug && isAgentRunning(a))
    for (const target of [MAIN_AGENT_ID, ...running]) {
      createAgentMessage('system', target, `New team member arrived: ${slug}. Say hi next time you talk!`)
    }
  } catch (err) {
    logger.warn({ err, name: slug }, 'Agent package installed, but the team notification failed')
  }
}

export async function tryHandleAgentPackages(ctx: RouteContext, deps: PackageDeps = RELEASED_DEPS): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path !== CREDENTIAL_PATH && path !== CATALOG_PATH && path !== INSTALL_PATH) return false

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

  if (path === INSTALL_PATH && method === 'POST') {
    await installPackage(ctx, deps)
    return true
  }

  if (path === CREDENTIAL_PATH) { methodNotAllowed(res, method, ['GET', 'POST', 'DELETE']); return true }
  if (path === CATALOG_PATH) { methodNotAllowed(res, method, ['GET']); return true }
  if (path === INSTALL_PATH) { methodNotAllowed(res, method, ['POST']); return true }
  return false
}
