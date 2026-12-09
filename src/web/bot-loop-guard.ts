// Card 95b9cdb7 (OpenClaw S1/1): a per-(from,to)-pair FIXED-window budget on the inter-agent
// message create path (POST /api/messages). Today only completion receipts are kept from
// ping-ponging (shouldNotifyDelegator in routes/messages.ts); two agents can still bounce
// ordinary messages without limit. Design re-implemented from OpenClaw's own bot-loop-protection
// (docs/channels/bot-loop-protection.md in the read-only reference clone,
// /home/neon/.local/opt/openclaw @3ef594ce) on our own stack -- no code vendored, no plugin
// installed, just the shape of the idea: track the pair bidirectionally, windowed count,
// cooldown once the budget is exceeded.
//
// CYBERSEC NO-GO 44233 (B2): the card and the first REVIEW called this "sliding-window", but the
// window RESETS rather than slides (decideBotLoopEvent below) -- measured: a sender can get up to
// 2x maxEventsPerWindow through in quick succession by straddling a window boundary (1 event just
// before the reset, a full new budget's worth just after). Renamed here, in the tests and in
// DECISIONS.md rather than switched to a real sliding count: this is a loop BRAKE, not a hard
// cap, and a bounded 2x worst case is an accepted, documented property, pinned by a boundary test
// in bot-loop-guard.test.ts.
//
// Additive only, default OFF (BOT_LOOP_GUARD_ENABLED unset/false): with the flag off this module
// is never called from the route at all, so behaviour is pinned identical to today (see the
// "flag off" test in bot-loop-guard.test.ts).
//
// Held, not dropped: the triggering message, and every message the pair sends while in
// cooldown, is still written to agent_messages -- held_until is set on the row (db.ts,
// createAgentMessage), and getPendingMessages excludes it from delivery only until that time
// passes. No background sweep needed: the row starts matching the pending query again on its
// own once held_until <= now.
import { readEnvFile } from '../env.js'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID } from '../config.js'
import { SYSTEM_DIRECTIVE_SENDER, LEGACY_SYSTEM_SENDER } from './system-directive-id.js'
import { getBotLoopPairState, setBotLoopPairState, createAgentMessage, type BotLoopPairRow } from '../db.js'

export interface BotLoopConfig {
  maxEventsPerWindow: number
  windowSeconds: number
  cooldownSeconds: number
}

export const BOT_LOOP_MAX_EVENTS_PER_WINDOW_DEFAULT = 20
export const BOT_LOOP_WINDOW_SECONDS_DEFAULT = 60
export const BOT_LOOP_COOLDOWN_SECONDS_DEFAULT = 60

// Same lookup as message-priority.ts's envValue: process env first, then .env, read fresh on
// every call so a changed value takes effect without a restart.
function envValue(key: string): string | undefined {
  const fromProcess = process.env[key]
  if (fromProcess !== undefined && fromProcess.trim() !== '') return fromProcess
  return readEnvFile([key])[key]
}

function positiveInt(key: string, fallback: number): number {
  const raw = envValue(key)
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  if (Number.isInteger(n) && n > 0) return n
  logger.warn({ key, value: raw }, `${key} is not a whole number > 0; using ${fallback}`)
  return fallback
}

/** BOT_LOOP_GUARD_ENABLED: default OFF. Any value other than exactly "true" (case-sensitive,
 *  matching the install's other boolean env flags) stays off, so a typo cannot silently enable
 *  it. */
export function botLoopGuardEnabled(raw: string | undefined = envValue('BOT_LOOP_GUARD_ENABLED')): boolean {
  return raw === 'true'
}

export function botLoopConfig(): BotLoopConfig {
  return {
    maxEventsPerWindow: positiveInt('BOT_LOOP_MAX_EVENTS_PER_WINDOW', BOT_LOOP_MAX_EVENTS_PER_WINDOW_DEFAULT),
    windowSeconds: positiveInt('BOT_LOOP_WINDOW_SECONDS', BOT_LOOP_WINDOW_SECONDS_DEFAULT),
    cooldownSeconds: positiveInt('BOT_LOOP_COOLDOWN_SECONDS', BOT_LOOP_COOLDOWN_SECONDS_DEFAULT),
  }
}

/** System, system-directive and the main agent are exempt on EITHER side of the pair (card's own
 *  "Kész, ha": "system, system-directive and main-agent escalations exempt"). A self-message
 *  (from === to) is handled by the route separately and never reaches this guard either, but is
 *  not this function's job to check. */
export function isBotLoopExempt(from: string, to: string): boolean {
  const exempt = new Set([SYSTEM_DIRECTIVE_SENDER, LEGACY_SYSTEM_SENDER, MAIN_AGENT_ID])
  return exempt.has(from) || exempt.has(to)
}

/** The pair's bidirectional key: A-to-B and B-to-A are the SAME pair (OpenClaw's own framing,
 *  reference doc line 14), so a bounce cannot reset its own budget by swapping who sends next. */
export function botLoopPairKey(a: string, b: string): string {
  return a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

export interface BotLoopDecision {
  hold: boolean
  notify: boolean
  heldUntil: number | null
}

/** Pure decision: given the pair's CURRENT state (or null if it has none yet), what happens to
 *  the event arriving at `nowSec`, and what the pair's state becomes afterwards. Exported
 *  separately from the DB-backed wrapper below so the fixed-window/cooldown arithmetic is
 *  testable without a database. */
export function decideBotLoopEvent(state: BotLoopPairRow | null, nowSec: number, cfg: BotLoopConfig): { decision: BotLoopDecision; nextState: BotLoopPairRow } {
  // Already in cooldown: hold, and notify at most once per window while the cooldown lasts.
  if (state?.cooldown_until != null && nowSec < state.cooldown_until) {
    const notify = state.last_notice_at == null || nowSec - state.last_notice_at >= cfg.windowSeconds
    return {
      decision: { hold: true, notify, heldUntil: state.cooldown_until },
      nextState: { ...state, last_notice_at: notify ? nowSec : state.last_notice_at },
    }
  }
  // Fresh window, or the previous one aged out.
  const windowExpired = state === null || nowSec - state.window_start >= cfg.windowSeconds
  const windowStart = windowExpired || state === null ? nowSec : state.window_start
  const count = windowExpired || state === null ? 1 : state.count + 1
  if (count > cfg.maxEventsPerWindow) {
    const cooldownUntil = nowSec + cfg.cooldownSeconds
    return {
      decision: { hold: true, notify: true, heldUntil: cooldownUntil },
      nextState: { window_start: windowStart, count, cooldown_until: cooldownUntil, last_notice_at: nowSec },
    }
  }
  return {
    decision: { hold: false, notify: false, heldUntil: null },
    nextState: { window_start: windowStart, count, cooldown_until: null, last_notice_at: state?.last_notice_at ?? null },
  }
}

const NOTICE_PREFIX = '[bot-loop-guard]'

/** DB-backed: reads the pair's state, decides, persists the new state, and -- when the decision
 *  says so -- sends the main agent its one-per-window notice. Returns the decision so the caller
 *  (the route) knows whether to store the message held and until when. */
export function recordBotLoopEvent(from: string, to: string, nowSec: number, cfg: BotLoopConfig = botLoopConfig()): BotLoopDecision {
  const key = botLoopPairKey(from, to)
  const state = getBotLoopPairState(key)
  const { decision, nextState } = decideBotLoopEvent(state, nowSec, cfg)
  setBotLoopPairState(key, nextState)
  if (decision.notify) {
    createAgentMessage(
      'system',
      MAIN_AGENT_ID,
      `${NOTICE_PREFIX} pair ${from} <-> ${to} exceeded ${cfg.maxEventsPerWindow} messages / ${cfg.windowSeconds}s -- held until ${decision.heldUntil}`,
    )
  }
  return decision
}
