import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID, TELEGRAM_BOT_TOKEN, CHANNEL_PROVIDER, DASHBOARD_PUBLIC_URL, WEB_PORT } from '../../config.js'
import {
  consumeEmailSendApproval,
  consumeApproval,
  createApproval, getApproval, resolveApproval, listApprovals, expireTimedOutApprovals,
  createAgentMessage, setApprovalTelegramMessageId,
  type Approval,
} from '../../db.js'
import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import { approvalGranteeOf, approvalNotGrantedReason, identityDenialBody } from '../auth-gate.js'
import { ownerAlertChatOverride, resolveOwnerChatId } from '../../owner-chat.js'
import { sendOwnerMessage, sendOwnerSlackDm, slackTargetFor, noticeTargetDrift } from '../../notify.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { mainBotToken, ownerDmVerdict, SLACK_CHUNK } from '../../slack-notify.js'
import { reactionRoute, reactionsOn, repliesOn, dashboardOnlyLine, postReactionPrompt, startApprovalSlackSweeper, type RouteDeps } from '../approval-slack-route.js'
import { OWNER_TEXT, formatExpiry, type ApprovalLang } from '../approval-texts.js'
import { approvalTextLang } from '../agent-text-lang.js'
import { sendTelegramMessage } from '../telegram.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED, refuseOwner } from './auth.js'
import type { RouteContext } from './types.js'

// Kanban 80d0e3c6: APPROVING is the owner's decision, so the two routes that make a row approved
// (the born-approved POST and PATCH status=approved) take an owner credential. Measured before:
// a caller with the shared token (every agent holds it) got an approved row on both routes, and
// the real email-approval-gate then let its letter through; through STANDING_CATEGORY the same
// row made every later letter to an address approval-free. The self-declared agent_id and
// resolved_by checks below stay, but they were never what stopped this.
// Who counts as the owner is the owner gate (mayActAsOwner, #2163): the owner's session, also when
// the browser sends the stored token alongside it; the bare token never, not even before the first
// dashboard login exists (OWNERGATE4-1104: every agent holds it, and could approve its own request).
// With no login yet, refuseOwner answers setup_required and says to create one.
const OWNER_ONLY = {
  ...OWNER_SESSION_REQUIRED,
  error: 'Approving needs the dashboard login (an owner session); the shared dashboard token can file, reject or time out a request, not approve one.',
}

const AUTONOMY_CONFIG_PATH = join(PROJECT_ROOT, 'store', 'autonomy-config.json')

// APPROVALVAK821: a pending approval with timeout_at NULL can never reach the
// 'timeout' status -- the sweeper's WHERE clause skips it forever, so an
// unanswered request leaves the asking agent polling into eternity. No
// category carried timeout_minutes in any real install, which made the state
// STRUCTURALLY unreachable. Every request therefore gets a timeout: the
// caller's explicit timeout_seconds wins, then the category's
// timeout_minutes, then this default.
export const DEFAULT_TIMEOUT_MINUTES = 1440
// Cap: a timeout past a week is indistinguishable from the old "never".
export const MAX_TIMEOUT_SECONDS = 7 * 24 * 3600

function readCategoryTimeoutMinutes(category: string): number | null {
  try {
    if (!existsSync(AUTONOMY_CONFIG_PATH)) return null
    const config = JSON.parse(readFileSync(AUTONOMY_CONFIG_PATH, 'utf-8')) as {
      categories: { key: string; timeout_minutes?: number | null }[]
    }
    const cat = config.categories.find(c => c.key === category)
    if (!cat || cat.timeout_minutes == null) return null
    return cat.timeout_minutes
  } catch {
    return null
  }
}

// Pure + exported for tests. `timeoutSeconds` is the request-body value as
// received (unknown): the scaffolded agent instructions have always told
// agents to send timeout_seconds, but the old handler never read it.
export function computeTimeoutAt(category: string, timeoutSeconds: unknown, nowMs: number = Date.now()): number {
  const now = Math.floor(nowMs / 1000)
  if (typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    return now + Math.min(Math.floor(timeoutSeconds), MAX_TIMEOUT_SECONDS)
  }
  const catMinutes = readCategoryTimeoutMinutes(category)
  if (catMinutes != null && catMinutes > 0) return now + catMinutes * 60
  return now + DEFAULT_TIMEOUT_MINUTES * 60
}

// f2c5edb0: the window inside which an approved letter may still be consumed,
// counted from resolved_at. The SAME fixed value as the gate (APPROVAL_WINDOW_S
// in scripts/hooks/email-approval-gate.py; a test pins the two), so the two
// consume paths agree on when an approval has gone stale. No environment
// override on either side (ENVRELAXGATE1104): the hook cannot see the
// dashboard's launch environment, so an override here would split the two.
export const APPROVAL_WINDOW_S = 1800
export function approvalWindowSeconds(): number {
  return APPROVAL_WINDOW_S
}

// W1 fix (2a80c6cb delta, CYBERSEC NO-GO 27873 / CYBERED NO-GO 27872): consume-oneshot used to
// take window_seconds straight from the request body (any authenticated caller holds the shared
// bearer, so this was fully caller-controlled) -- a 10-day-stale approval that the default window
// correctly refused was consumed anyway by resending the SAME call with window_seconds=1e9. The
// replay-protection window for a one-shot consume must be a property of the SERVER, not a request
// parameter: the caller names which approval, never how stale it is allowed to be. Mirrors
// approvalWindowSeconds above (same env-var pattern, its own var so the two consume paths can be
// tuned independently).
export function oneshotConsumeWindowSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number.parseInt(env.ONESHOT_APPROVAL_WINDOW_S ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : 3600
}

// W2 fix (2a80c6cb delta, same NO-GOs): consume-oneshot was category-GENERIC -- any caller could
// pass category: 'email_send' (or any other real category) and burn an approved row of a DIFFERENT
// feature's approval chain through this route, without ever touching that feature's own consume
// endpoint or its content-hash check. Only one caller has ever legitimately used this route
// (store/gpu-driver-silent-install-trigger.sh); allowlist it explicitly rather than accepting
// whatever category string the request names.
export const ONESHOT_CONSUME_ALLOWED_CATEGORIES = ['gpu-driver-silent-install'] as const

// P8/H1 fix (2a80c6cb delta, CYBERSEC NO-GO 27965 H1): approving this category is hard
// fail-closed on EVERY path that can resolve a row 'approved', not only PATCH. Module-scoped
// (not local to one handler) so POST's owner_approved_message_id door below -- any shared-token
// holder can self-declare agent_id = MAIN_AGENT_ID (not a secret) and attach the field, which
// resolves the row 'approved' with no PATCH and no real check the owner said anything -- is
// refused the same way, closing the second route into the state the PATCH guard already blocked.
export const GPU_DRIVER_FAIL_CLOSED_CATEGORY = 'gpu-driver-silent-install'
export const GPU_DRIVER_APPROVE_FAIL_CLOSED = true

// Thrown by createAndNotifyApproval's own fail-closed check below; callers (the POST handler)
// catch it to produce the same 403 the PATCH handler returns.
export class ApprovalFailClosedError extends Error {
  constructor(public readonly category: string) {
    super(`Approving a ${category} request is disabled until a non-forgeable approval channel ships (card 3fb0ef97). The GPU install switch stays off.`)
    this.name = 'ApprovalFailClosedError'
  }
}

// The consumer names the sending tool in the audit trail. Printable only (no
// control characters, checked by code point so the source carries no escape),
// 1-120 characters after trimming.
export function isConsumerName(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const t = v.trim()
  if (t.length < 1 || t.length > 120) return false
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i)
    if (c < 32 || c === 127) return false
  }
  return true
}

// One RFC 5322 msg-id, angle brackets included: the sender generates it BEFORE
// the send and hands the same value to its mailer, so the approval row names the
// letter that used it.
export function isMessageId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 250 && /^<[^<>\s@]+@[^<>\s@]+>$/.test(v)
}

// for_agent names one fleet agent. Same alphabet as sanitizeAgentIdent
// (prompt-safety.ts) and the 64-char cap of the X-Agent-Id claim, so the stored
// value is exactly what an agent token resolves to.
export function isForAgentName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)
}

// The dashboard's Approvals page as the BROWSER reaches it (DASHBOARD_PUBLIC_URL, else this host's port), for the
// owner's message (APPROVALSLACK1030: the decision is one tap away). Exported for tests.
export function approvalsPageUrl(publicUrl: string = DASHBOARD_PUBLIC_URL, port: number = WEB_PORT): string {
  return `${publicUrl.trim().replace(/\/+$/, '') || `http://localhost:${port}`}/#approvals`
}

// Owner-facing text (Slack DM or the channel provider). Pure + exported for
// tests. Plain text (no markdown escaping concerns), proper accents: this is
// outgoing copy.
// APPROVALTAGEN1108: in [lang] (approval-texts.ts), the install's explicit AGENT_TEXT_LANG by default.
export function buildOwnerApprovalText(approval: Approval, lang: ApprovalLang = approvalTextLang()): string {
  const t = OWNER_TEXT[lang]
  return [
    `${t.requestTag} ${approval.agent_id} | ${approval.category}`,
    approval.action_description,
    `${t.expires}: ${formatExpiry(approval.timeout_at, lang)}`,
    t.decideOnDashboard(approval.id),
    approvalsPageUrl(),
  ].join('\n')
}

// The informative variant, for a row the owner already approved in the chat
// before it was filed. Pure + exported for tests. It must NOT read as a
// question -- the owner answering "mehet" a second time to a done deal is
// exactly the noise this replaces -- but it keeps the action visible in the
// owner's chat.
export function buildOwnerChatApprovedText(approval: Approval, ownerMessageId: number | string, lang: ApprovalLang = approvalTextLang()): string {
  const t = OWNER_TEXT[lang]
  return [
    `${t.chatApprovedTag} ${approval.agent_id} | ${approval.category}`,
    approval.action_description,
    t.chatApprovedBy(String(ownerMessageId)),
    t.nothingToDo,
    t.logOnDashboard(approval.id),
  ].join('\n')
}

// When the owner send is suppressed or fails AND the requester is the main
// agent, there is no in-band signal left at all: the leg-2 short-circuit
// below skips the main-agent message unconditionally. The old self-notify was
// useless but VISIBLE -- losing even that would rebuild the closed loop this
// card documents, one layer deeper (Marveen's review finding on #1026).
// Everyone else already got the normal main-agent notify, so the fallback is
// main-requester-only. The marker names the reason so the reader knows this
// is a degraded delivery, not the normal path.
function fallbackInBand(approval: Approval, reason: string): void {
  if (approval.agent_id !== MAIN_AGENT_ID) return
  try {
    const content = [
      `[APPROVAL_REQUEST][OWNER_UNREACHED ${reason}]`,
      `id=${approval.id}`,
      `agent=${approval.agent_id}`,
      `category=${approval.category}`,
      `action=${approval.action_description}`,
      `timeout_at=${approval.timeout_at ?? 'null'}`,
    ].join(' ')
    createAgentMessage('system', MAIN_AGENT_ID, content)
  } catch (err) {
    logger.warn({ err, approvalId: approval.id }, 'approval in-band fallback failed too -- the request is only visible on the dashboard')
  }
}

// APPROVALVAK821 (a) -- the request must reach the OWNER, not only the main
// agent's inter-agent queue. Fire-and-forget on purpose: the POST response
// must not wait on the Telegram round-trip, and a failed send must not fail
// the request -- but it must be LOUD in the logs, because a silently
// undelivered approval is exactly the closed loop this fixes.
//
// With `chatApprovedMessageId` set, the row is already approved (the owner said
// yes in that chat message) and the owner gets the informative note instead of
// the question. Two things differ on that path: the note's own message id is
// NOT stamped (telegram_message_id already names the owner's approving
// message), and a failed note does NOT fall back in-band -- the only requester
// allowed on this path is the main agent, which already knows the action is
// approved; an [APPROVAL_REQUEST] marker would mislead it.
// APPROVALSLACK1030 (2): what the reaction path reads, in one place (tests replace it).
export const reactionDeps: RouteDeps = {
  setting: (key) => String(getEffectiveSettingValue(key) ?? ''),
  token: () => mainBotToken(),
  ownerTarget: async () => (await slackTargetFor('owner')) || '',
  verdict: (channel, owner) => ownerDmVerdict(channel, owner),
  drift: (current) => noticeTargetDrift(current),
  chunk: SLACK_CHUNK,
  lang: () => approvalTextLang(),
}

function notifyOwner(approval: Approval, chatApprovedMessageId: number | string | null = null, serverFiled = false, filedLang?: ApprovalLang): void {
  const informative = chatApprovedMessageId != null
  // APPROVALTAGEN1108: the language is read ONCE per request: the text, the Slack DM, its expiry and the language
  // stored with the post (the words its replies are checked with) are the same one. A server-filed request passes the
  // language its description was worded in (Samu 73350), so the description and the post never differ.
  const lang = filedLang ?? (reactionDeps.lang ?? approvalTextLang)()
  let text = informative
    ? buildOwnerChatApprovedText(approval, chatApprovedMessageId, lang)
    : buildOwnerApprovalText(approval, lang)
  void (async () => {
    // APPROVALSLACK1030 (2): the owner decides with a Slack reaction the server itself checks, when this request may
    // (approval-slack-route.ts); otherwise the normal DM below, saying the decision is on the dashboard.
    // APPROVALSLACK1030 B: with APPROVAL_SLACK_REPLIES on, the same one-message path, and the owner's typed reply decides.
    if (!informative && (reactionsOn(reactionDeps.setting) || repliesOn(reactionDeps.setting))) {
      const expires = formatExpiry(approval.timeout_at, lang)
      const route = await reactionRoute(approval, serverFiled, reactionDeps, expires, approvalsPageUrl(), lang)
      if (route.ok && await postReactionPrompt(approval, route)) return
      text += '\n' + dashboardOnlyLine(route.ok ? 'slack_post_failed' : route.reason, lang)
    }
    // APPROVALSLACK1030: an owner who moved to Slack (NOTIFY_SLACK_TARGET set) while the channel provider stays
    // Telegram got the request on Telegram (measured 2026-10-30: both of the day's requests logged this function's
    // Telegram branch, its messageId and no provider). The owner asked for Slack only: the request goes to the owner's
    // Slack DM, and a miss falls back in-band, never to Telegram.
    const slack = await sendOwnerSlackDm(text)
    if (slack.attempted) {
      if (slack.sent) {
        logger.info({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification sent')
        return
      }
      if (slack.error === 'no_slack_token') {
        logger.warn({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification suppressed: no channel token')
        if (!informative) fallbackInBand(approval, 'no-token')
        return
      }
      if (slack.error?.startsWith('unresolved_target')) {
        logger.warn({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification suppressed: no owner chat')
        if (!informative) fallbackInBand(approval, 'no-owner-chat')
        return
      }
      logger.warn({ approvalId: approval.id, provider: 'slack', error: slack.error, informative },
        'approval owner notification FAILED -- the request is only visible on the dashboard')
      if (!informative) fallbackInBand(approval, 'send-failed')
      return
    }

    // APPROVALVAK821 fixed this path so the request reaches the OWNER and not
    // only the main agent's queue -- but the fix went out Telegram-only, so on
    // any install that speaks another provider the old silence came straight
    // back. Measured on a Discord install 2026-09-26: every approval request
    // logged `owner notification suppressed: no TELEGRAM_BOT_TOKEN`, the owner
    // was told nothing, and the only notification went to the main agent, i.e.
    // to the very agent whose request it was. An approval gate whose owner
    // never hears about it is not a gate.
    //
    // The Telegram branch is kept for Telegram installs ONLY because it also
    // records the message id (setApprovalTelegramMessageId); every other
    // provider goes through sendOwnerMessage, which resolves provider, token
    // and owner chat the same way every other owner message does.
    if (CHANNEL_PROVIDER === 'telegram' && TELEGRAM_BOT_TOKEN) {
      const ownerChat = ownerAlertChatOverride('telegram') ?? resolveOwnerChatId()
      if (!ownerChat) {
        logger.warn({ approvalId: approval.id, informative }, 'approval owner notification suppressed: no owner chat')
        if (!informative) fallbackInBand(approval, 'no-owner-chat')
        return
      }
      try {
        const messageId = await sendTelegramMessage(TELEGRAM_BOT_TOKEN, ownerChat, text)
        if (!informative && messageId != null) setApprovalTelegramMessageId(approval.id, messageId)
        logger.info({ approvalId: approval.id, messageId, informative }, 'approval owner notification sent')
      } catch (err) {
        logger.warn({ err, approvalId: approval.id, informative }, 'approval owner notification FAILED -- the request is only visible on the dashboard')
        if (!informative) fallbackInBand(approval, 'send-failed')
      }
      return
    }

    // sendOwnerMessage REPORTS whether it went out (PR1655 review, ask 2). The
    // funnel it wraps swallows every provider exception, so a `catch` here
    // would be unreachable and a failed Discord send would be recorded as a
    // delivered notification. The result is read instead.
    // The literals below are deliberate, not a computed reason string: the
    // delivery contract test (approvals-delivery.test.ts) reads this function's
    // SOURCE and requires every failure path to name its fallback explicitly.
    // That test exists so a refactor cannot quietly drop a fallback -- and it
    // caught exactly that when this branch first used a template string.
    const r = await sendOwnerMessage(text)
    if (r.sent) {
      logger.info({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative }, 'approval owner notification sent')
      return
    }
    if (r.reason === 'no-token') {
      logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative },
        'approval owner notification suppressed: no channel token')
      if (!informative) fallbackInBand(approval, 'no-token')
      return
    }
    if (r.reason === 'no-owner-chat') {
      logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative },
        'approval owner notification suppressed: no owner chat')
      if (!informative) fallbackInBand(approval, 'no-owner-chat')
      return
    }
    logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, reason: r.reason, informative },
      'approval owner notification FAILED -- the request is only visible on the dashboard')
    if (!informative) fallbackInBand(approval, 'send-failed')
  })()
}

function notifyMainAgent(approval: Approval): void {
  // APPROVALVAK821 (b): when the requester IS the main agent, this used to
  // deliver the notification back to the requester itself -- which counted as
  // "notified" while no human ever saw it. The owner Telegram above is the
  // real notification; a self-addressed message is noise that hides the gap.
  if (approval.agent_id === MAIN_AGENT_ID) {
    logger.info({ approvalId: approval.id }, 'approval main-agent notify skipped: requester is the main agent (owner is notified on Telegram)')
    return
  }
  try {
    const content = [
      `[APPROVAL_REQUEST]`,
      `id=${approval.id}`,
      `agent=${approval.agent_id}`,
      `category=${approval.category}`,
      `action=${approval.action_description}`,
      `timeout_at=${approval.timeout_at ?? 'null'}`,
    ].join(' ')
    createAgentMessage('system', MAIN_AGENT_ID, content)
  } catch (err) {
    // Non-fatal: the approval is created regardless; main-agent notification is best-effort
    logger.warn({ err, approvalId: approval.id }, 'Failed to notify main agent of approval request')
  }
}

// MARVEENGAPS1020 (a): a route that needs an approval files it itself, with a
// description it built from the real object, on the same path as POST
// /api/approvals: same row, same timeout rule, same owner and main-agent
// notification. The requester cannot word the request the owner reads.
export function fileServerApproval(params: {
  agent_id: string
  category: string
  /** APPROVALTAGEN1108 (Samu 73350): a function words it in the language the owner's post goes out in, read once here. */
  action_description: string | ((lang: ApprovalLang) => string)
  action_payload?: string | null
  content_hash: string
}): Approval {
  const lang = (reactionDeps.lang ?? approvalTextLang)()
  const description = typeof params.action_description === 'function' ? params.action_description(lang) : params.action_description
  const approval = createApproval({
    id: randomUUID(),
    agent_id: params.agent_id,
    category: params.category,
    action_description: description,
    action_payload: params.action_payload ?? null,
    timeout_at: computeTimeoutAt(params.category, undefined),
    content_hash: params.content_hash,
  })
  // serverFiled: the description is the server's own words, so the reaction path may show it (APPROVALSLACK1030 (2)).
  notifyOwner(approval, null, true, lang)
  notifyMainAgent(approval)
  logger.info({ id: approval.id, agent_id: approval.agent_id, category: approval.category }, 'Approval request filed by the server')
  return approval
}

/** APPROVALSLACK1030 (2) and B: the owner's Slack reactions and typed replies, read by the server (idle while both switches are off). */
export function startApprovalReactionSweeper(): NodeJS.Timeout {
  return startApprovalSlackSweeper({
    setting: reactionDeps.setting,
    token: reactionDeps.token,
    pageUrl: approvalsPageUrl(),
    alert: (t) => { void sendOwnerSlackDm(t).catch(() => {}) },
  })
}

export function startApprovalTimeoutSweeper(): NodeJS.Timeout {
  return setInterval(() => {
    try {
      const expired = expireTimedOutApprovals()
      if (expired > 0) logger.info({ expired }, 'Approval timeout sweep: expired pending approvals')
    } catch (err) {
      logger.warn({ err }, 'Approval timeout sweep failed')
    }
  }, 60_000)
}

// Shared by the HTTP POST handler below AND any in-process caller that needs to open an
// approval request without a round-trip through its own route (card 68254bd7, MikroB 14841:
// POST /api/fleet/import?apply=true gates on this same mechanism). Owner + main-agent
// notification always fires -- a caller that skips it would recreate exactly the closed-loop
// bug APPROVALVAK821 fixed, just from a second call site.
export function createAndNotifyApproval(params: {
  agent_id: string
  category: string
  action_description: string
  action_payload?: string | null
  timeout_seconds?: unknown
  content_hash?: string | null
  // Upstream #2066-class feature (Koteg 22): the main agent may file an approval for an
  // action the owner ALREADY approved in the chat, naming the owner's approving message.
  // Threaded through here (not left as inline-only POST-handler logic) so every caller of
  // this shared function gets the same born-approved behaviour, not just the HTTP route.
  chatApprovedMessageId?: number | string | null
  // Grants the row to ONE sub-agent, whose own token (AGENT_TOKENS) may then consume it
  // (auth-gate.ts binding on POST /api/approvals/:id/consume). Threaded through here for the
  // same reason as chatApprovedMessageId: one creation path, not a duplicate at the HTTP route.
  for_agent?: string | null
}): Approval {
  const chatApprovedMessageId = params.chatApprovedMessageId ?? null
  // P8/H1/B1 fix, centralized (QA non-verdict 27981, Cybered NO-GO 27974 B1, Cybersec NO-GO
  // 27965 H1): the fail-closed refusal for this category must live HERE, the one place that
  // can resolve a row 'approved' via chatApprovedMessageId, not duplicated at each call site
  // (the HTTP POST handler below, plus any OTHER in-process caller of this shared function --
  // e.g. POST /api/fleet/import?apply=true, see the doc comment above) where per-call-site
  // checks could drift apart again. Refuses BEFORE a row is even created: a caller probing
  // this path learns nothing it can retry with.
  if (chatApprovedMessageId != null && params.category === GPU_DRIVER_FAIL_CLOSED_CATEGORY && GPU_DRIVER_APPROVE_FAIL_CLOSED) {
    throw new ApprovalFailClosedError(params.category)
  }
  const id = randomUUID()
  const timeout_at = computeTimeoutAt(params.category, params.timeout_seconds)
  let approval = createApproval({
    id,
    agent_id: params.agent_id,
    category: params.category,
    action_description: params.action_description,
    action_payload: params.action_payload ?? null,
    timeout_at,
    content_hash: params.content_hash ?? null,
    for_agent: params.for_agent ?? null,
  })
  if (chatApprovedMessageId != null) {
    // Same resolve path as PATCH, so the row is indistinguishable from a
    // PATCH-approved one for every reader (e.g. the email-approval-gate).
    resolveApproval(id, 'approved', `${CHANNEL_PROVIDER}_text`,
      typeof chatApprovedMessageId === 'number' ? chatApprovedMessageId : null)
    approval = getApproval(id) ?? approval
  }
  notifyOwner(approval, chatApprovedMessageId)
  notifyMainAgent(approval)
  logger.info({ id, agent_id: params.agent_id, category: params.category, chatApprovedMessageId, forAgent: params.for_agent ?? null },
    chatApprovedMessageId != null ? 'Approval created as already approved in chat' : 'Approval request created')
  return approval
}

export async function tryHandleApprovals(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  // POST /api/approvals -- create new approval request
  if (path === '/api/approvals' && method === 'POST') {
    let body: { agent_id?: unknown; category?: unknown; action_description?: unknown; action_payload?: unknown; timeout_seconds?: unknown; content_hash?: unknown; owner_approved_message_id?: unknown; for_agent?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { agent_id, category, action_description, action_payload, timeout_seconds, content_hash, owner_approved_message_id, for_agent } = body
    if (typeof agent_id !== 'string' || !agent_id.trim()) {
      json(res, { error: 'agent_id is required' }, 400)
      return true
    }
    if (typeof category !== 'string' || !category.trim()) {
      json(res, { error: 'category is required' }, 400)
      return true
    }
    if (typeof action_description !== 'string' || !action_description.trim()) {
      json(res, { error: 'action_description is required' }, 400)
      return true
    }
    if (action_payload !== undefined && typeof action_payload !== 'string') {
      json(res, { error: 'action_payload must be a string (JSON) if provided' }, 400)
      return true
    }
    // EMAILKAPU901 PR2: the email-approval-gate hook hands the requesting
    // agent this exact sha256 anchor (to+cc+subject+body); a malformed value
    // could never match the gate's recomputation, so reject it loudly here
    // instead of storing a row that silently authorizes nothing.
    if (content_hash !== undefined && (typeof content_hash !== 'string' || !/^[0-9a-f]{64}$/.test(content_hash))) {
      json(res, { error: 'content_hash must be a 64-char lowercase sha256 hex string if provided' }, 400)
      return true
    }

    // for_agent grants the row to ONE sub-agent, whose own token (AGENT_TOKENS)
    // may then consume it (auth-gate.ts binding on POST /api/approvals/:id/consume).
    // Granting is the main agent's lane: the gate already refuses the field from
    // a sub-agent token (owner-lane field, 403); this repeats it at the route so
    // the grant never rests on the gate table alone.
    let forAgent: string | null = null
    if (for_agent !== undefined && for_agent !== null) {
      if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
        json(res, { error: 'for_agent is set only by the main agent; a sub-agent token cannot grant an approval' }, 403)
        return true
      }
      if (!isForAgentName(for_agent)) {
        json(res, { error: 'for_agent, if given, must be one agent name (1-64 chars: letters, digits, _ or -)' }, 400)
        return true
      }
      forAgent = for_agent
    }

    // The main agent may file an approval for an action the
    // owner ALREADY approved in the chat, naming the owner's approving
    // message. Such a row is born approved and the owner is told, not asked.
    // Only the main agent: it is the one reading the owner's chat. Any other
    // requester sending the field is refused outright (not silently ignored),
    // so a caller relying on the field learns at once that it does not apply.
    // A sub-agent that declares its own name is refused; the check rests on
    // the self-declared agent_id, and any holder of the shared dashboard token
    // can send the main agent's name and get a row born approved.
    //
    // The server does not verify the id: it does not check that the message
    // exists, came from the owner, is recent, or refers to this action. Any
    // value of the right shape passes. Whether the owner approved this action
    // in the chat is the main agent's judgement, not a server check.
    //
    // The id is the owner's approving chat message: a positive integer
    // (Telegram), or a short id string for providers whose message ids are not
    // safe integers (a Slack ts, a Discord snowflake). Only an integer id is
    // stored in the row's telegram_message_id column (INTEGER, the same column
    // PATCH writes); a string id is kept in the owner note and the log line.
    let chatApprovedMessageId: number | string | null = null
    if (owner_approved_message_id !== undefined && owner_approved_message_id !== null) {
      if (!mayActAsOwner(ctx.auth, req)) {
        logger.warn({ agent_id, category, auth: ctx.auth?.kind, agent: ctx.auth?.agent }, 'born-approved approval refused: no owner session')
        refuseOwner(res, OWNER_ONLY.error)
        return true
      }
      if (agent_id.trim() !== MAIN_AGENT_ID) {
        json(res, { error: 'owner_approved_message_id is only accepted from the main agent; a requesting agent cannot pre-approve its own request' }, 400)
        return true
      }
      const okInt = typeof owner_approved_message_id === 'number' && Number.isSafeInteger(owner_approved_message_id) && owner_approved_message_id > 0
      const okStr = typeof owner_approved_message_id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(owner_approved_message_id)
      if (!okInt && !okStr) {
        json(res, { error: 'owner_approved_message_id must be the owner\'s approving chat message id (a positive integer, or an id string of 1-64 [A-Za-z0-9._:-] characters) if provided' }, 400)
        return true
      }
      chatApprovedMessageId = owner_approved_message_id as number | string
    }

    // H1/B1 fix (2a80c6cb delta, CYBERSEC NO-GO 27965 / CYBERED NO-GO 27974): the actual
    // fail-closed check now lives inside createAndNotifyApproval itself (QA 27981's "one check
    // at the data layer, not two call-site checks that can drift apart" simplification) -- this
    // is just the HTTP-shape translation of that refusal into a 403.
    let approval: Approval
    try {
      approval = createAndNotifyApproval({
        agent_id: agent_id.trim(),
        category: category.trim(),
        action_description: action_description.trim(),
        action_payload: typeof action_payload === 'string' ? action_payload : null,
        timeout_seconds,
        content_hash: typeof content_hash === 'string' ? content_hash : null,
        chatApprovedMessageId,
        for_agent: forAgent,
      })
    } catch (err) {
      if (err instanceof ApprovalFailClosedError) {
        logger.warn({ agent_id: agent_id.trim() },
          'Approval POST hard-refused for gpu-driver-silent-install (owner_approved_message_id door, fail-closed pending card 3fb0ef97)')
        json(res, { error: err.message }, 403)
        return true
      }
      throw err
    }
    json(res, approval, 201)
    return true
  }

  // GET /api/approvals -- list with filters
  if (path === '/api/approvals' && method === 'GET') {
    const agent_id = url.searchParams.get('agent') ?? undefined
    const category = url.searchParams.get('category') ?? undefined
    const status = url.searchParams.get('status') ?? undefined
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw ? Math.min(parseInt(limitRaw, 10) || 100, 500) : 100

    const items = listApprovals({ agent_id, category, status, limit })
    json(res, items)
    return true
  }

  // POST /api/approvals/:id/consume -- f2c5edb0: one-shot consumption on the
  // SEND path. A sender the gate cannot see (a script that mails from another
  // host) calls this right BEFORE the letter goes out and sends only on 200.
  // 409 means do NOT send: the approval is used, unapproved, for another letter,
  // or stale -- and a second attempt on a used approval is the double send this
  // exists to stop.
  const consumeMatch = path.match(/^\/api\/approvals\/([^/]+)\/consume$/)
  if (consumeMatch && method === 'POST') {
    // A sub-agent's own token (AGENT_TOKENS) reaches this route only for its
    // own request or a row the main agent granted to it with for_agent (the
    // gate's identity binding). The route repeats the check so the rule never
    // rests on the gate table alone; agent_id and for_agent are written once at
    // creation and never updated. Same uniform 403 as the gate: no consume,
    // and nothing said about whether the id exists.
    const caller = ctx.auth?.kind === 'token' ? ctx.auth.tokenAgent : undefined
    if (caller && approvalGranteeOf(getApproval(consumeMatch[1])) !== caller) {
      json(res, identityDenialBody(caller, MAIN_AGENT_ID, approvalNotGrantedReason(caller)), 403)
      return true
    }
    let body: { content_hash?: unknown; consumer?: unknown; message_id?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const { content_hash, consumer, message_id } = body
    if (typeof content_hash !== 'string' || !/^[0-9a-f]{64}$/.test(content_hash)) {
      json(res, { error: 'content_hash must be the 64-char lowercase sha256 hex anchor of the letter being sent' }, 400)
      return true
    }
    if (!isConsumerName(consumer)) {
      json(res, { error: 'consumer is required: 1-120 printable characters naming the sending tool' }, 400)
      return true
    }
    if (message_id !== undefined && message_id !== null && !isMessageId(message_id)) {
      json(res, { error: 'message_id, if given, must be one RFC 5322 id like <local@domain> (max 250 chars)' }, 400)
      return true
    }
    const result = consumeEmailSendApproval({
      id: consumeMatch[1],
      contentHash: content_hash,
      consumer: consumer.trim(),
      messageId: typeof message_id === 'string' ? message_id : null,
      windowSeconds: approvalWindowSeconds(),
    })
    if (result.ok) {
      logger.info({ id: consumeMatch[1], consumer: consumer.trim(), ref: message_id ?? null }, 'Approval consumed by the send path')
      json(res, { ok: true, approval: result.approval })
      return true
    }
    if (result.reason === 'not_found') {
      json(res, { ok: false, reason: 'not_found' }, 404)
      return true
    }
    const a = result.approval
    logger.warn({ id: consumeMatch[1], consumer: consumer.trim(), reason: result.reason }, 'Approval consume refused')
    json(res, {
      ok: false,
      reason: result.reason,
      approval: a ? { id: a.id, status: a.status, consumed_at: a.consumed_at, consumed_by: a.consumed_by, consumed_ref: a.consumed_ref } : null,
    }, 409)
    return true
  }

  // POST /api/approvals/:id/consume-oneshot -- 2a80c6cb: atomic one-shot consume
  // for non-email categories (e.g. gpu-driver-silent-install). Caller: WSL trigger
  // script only (H1 fix: ps1 no longer calls this endpoint). Returns 200 on success,
  // 409 if already consumed / category mismatch / not approved / expired, 404 if not found.
  // M2 fix: delegates to consumeApproval which checks status='approved', resolved_at window,
  // and writes approval_events on both success and refusal.
  const oneshotMatch = path.match(/^\/api\/approvals\/([^/]+)\/consume-oneshot$/)
  if (oneshotMatch && method === 'POST') {
    let body: { category?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    if (typeof body.category !== 'string' || body.category.length === 0) {
      json(res, { error: 'category is required' }, 400)
      return true
    }
    // W2: reject any category outside the explicit allowlist before even looking up the row --
    // this route must not be a generic "burn any approval" primitive for categories it was never
    // built for.
    if (!(ONESHOT_CONSUME_ALLOWED_CATEGORIES as readonly string[]).includes(body.category)) {
      logger.warn({ id: oneshotMatch[1], category: body.category }, 'Approval consume-oneshot refused: category not allowed on this route')
      json(res, { ok: false, reason: 'category_not_allowed' }, 403)
      return true
    }
    // W1: the window is server-owned, never taken from the request body.
    const result = consumeApproval({
      id: oneshotMatch[1],
      category: body.category,
      consumer: 'oneshot-api',
      windowSeconds: oneshotConsumeWindowSeconds(),
    })
    if (result.ok) {
      logger.info({ id: oneshotMatch[1], category: body.category }, 'Approval consumed (oneshot)')
      json(res, { ok: true })
      return true
    }
    logger.info({ id: oneshotMatch[1], category: body.category, reason: result.reason }, 'Approval consume-oneshot refused')
    if (result.reason === 'not_found') {
      json(res, { ok: false, reason: result.reason }, 404)
      return true
    }
    json(res, { ok: false, reason: result.reason }, 409)
    return true
  }

  // GET /api/approvals/:id -- status poll
  const idMatch = path.match(/^\/api\/approvals\/([^/]+)$/)
  if (idMatch && method === 'GET') {
    const approval = getApproval(idMatch[1])
    if (!approval) {
      json(res, { error: 'Not found' }, 404)
      return true
    }
    json(res, approval)
    return true
  }

  // PATCH /api/approvals/:id -- resolve (approve/reject/timeout)
  if (idMatch && method === 'PATCH') {
    let body: { status?: unknown; resolved_by?: unknown; telegram_message_id?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { status, resolved_by, telegram_message_id } = body
    if (status !== 'approved' && status !== 'rejected' && status !== 'timeout') {
      json(res, { error: 'status must be approved, rejected, or timeout' }, 400)
      return true
    }
    if (typeof resolved_by !== 'string' || !resolved_by.trim()) {
      json(res, { error: 'resolved_by is required' }, 400)
      return true
    }
    const msgId = typeof telegram_message_id === 'number' ? telegram_message_id : null

    // Approving takes the owner (see OWNER_ONLY); rejecting or timing out does not, since
    // an agent that cancels a request gains nothing by it.
    if (status === 'approved' && !mayActAsOwner(ctx.auth, req)) {
      logger.warn({ id: idMatch[1], resolved_by, auth: ctx.auth?.kind, agent: ctx.auth?.agent }, 'approval approve refused: no owner session')
      refuseOwner(res, OWNER_ONLY.error)
      return true
    }

    // P8 fix (2a80c6cb delta, CYBERED NO-GO 27872 / CYBERSEC NO-GO 27873): the self-approval guard
    // below is self-declared (resolved_by is whatever string the caller sends) and every fleet
    // agent holds the SAME shared bearer, so any token holder can POST a gpu-driver-silent-install
    // approval, PATCH it approved with any resolved_by other than its own agent_id, then consume
    // it -- a full self-approve+consume loop with no human ever involved. This is the exact same
    // "shared bearer forges itself a credential/decision" class already closed the hard way for
    // POST /api/fleet/import?apply=true (FLEET_IMPORT_APPLY_FAIL_CLOSED, routes/fleet.ts) and
    // agent-import overwrite=1 (AGENT_IMPORT_OVERWRITE_FAIL_CLOSED, routes/agents.ts): a
    // session/device auth-kind check was tried there FIRST and shown insufficient, because the
    // shared bearer can mint itself a session/device credential too (bridge-enroll, break-glass
    // password reset+login, deleting the last dashboard user). So, same precedent: approving this
    // category is HARD fail-closed, unconditionally, until a non-forgeable approval channel ships
    // (card 3fb0ef97) -- not an auth-kind check that would just repeat the same proven-insufficient
    // pattern. This also matches the card's own standing constraint that the GPU install switch
    // stays OFF: an approval for this category can never be approved via the API, so it can never
    // be consumed, so the trigger's consume-oneshot call always refuses and the task never fires.
    const target = getApproval(idMatch[1])
    if (status === 'approved' && target && target.category === GPU_DRIVER_FAIL_CLOSED_CATEGORY && GPU_DRIVER_APPROVE_FAIL_CLOSED) {
      logger.warn({ id: idMatch[1], authKind: ctx.auth?.kind ?? 'none' },
        'Approval approve hard-refused for gpu-driver-silent-install (fail-closed pending card 3fb0ef97)')
      json(res, {
        error: 'Approving a gpu-driver-silent-install request is disabled until a non-forgeable approval channel ships (card 3fb0ef97). The GPU install switch stays off.',
      }, 403)
      return true
    }

    // Self-approval guard: the requesting agent cannot approve its own request.
    // This is a best-effort check on the self-declared resolved_by value (all fleet
    // agents share the same bearer token, so server-side identity is not enforceable).
    // It catches naive/accidental self-approvals; the real control lives on the
    // main-agent side (approval-request-handling skill).
    if (target && resolved_by.trim() === target.agent_id) {
      json(res, { error: 'The requesting agent cannot approve its own request' }, 403)
      return true
    }

    const updated = resolveApproval(idMatch[1], status, resolved_by.trim(), msgId)
    if (!updated) {
      // Either not found or already resolved
      const existing = getApproval(idMatch[1])
      if (!existing) {
        json(res, { error: 'Not found' }, 404)
      } else {
        json(res, { error: `Already resolved as ${existing.status}` }, 409)
      }
      return true
    }

    const approval = getApproval(idMatch[1])
    logger.info({ id: idMatch[1], status, resolved_by }, 'Approval resolved')
    json(res, approval)
    return true
  }

  return false
}
