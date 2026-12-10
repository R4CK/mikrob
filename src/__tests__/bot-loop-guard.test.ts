import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'
import { agentDir } from '../web/agent-config.js'
import { initDatabase, getDb, getPendingMessages, type BotLoopPairRow } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { BOT_LOOP_PAIRS_DDL } from '../schema/agent-messages-ddl.js'
import { SYSTEM_DIRECTIVE_SENDER, LEGACY_SYSTEM_SENDER } from '../web/system-directive-id.js'
import {
  botLoopGuardEnabled,
  botLoopPairKey,
  decideBotLoopEvent,
  isBotLoopExempt,
  recordBotLoopEvent,
} from '../web/bot-loop-guard.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import type { RouteContext } from '../web/routes/types.js'

// Card 95b9cdb7 (OpenClaw S1/1): per-(from,to)-pair FIXED-window budget on the message create
// path (CYBERSEC NO-GO 44233, B2: measured as a fixed window, not sliding -- renamed here and in
// the code comments; a boundary test below pins the documented worst case: up to 2x the budget
// can cross a window boundary in quick succession). Today only completion receipts are kept from
// ping-ponging (shouldNotifyDelegator); two agents can still bounce ordinary messages without
// limit. These tests cover:
//   - the PURE decision (decideBotLoopEvent): boundary at the budget, cooldown entry, one notice
//     per window while in cooldown, and the fixed-window boundary-burst property;
//   - the real route + real SQLite: a selftest driving two agents past the budget shows the hold
//     (excluded from getPendingMessages) plus exactly one main-agent notice per window;
//   - FLAG OFF: identical behaviour to today, pinned -- no row is ever held, no DB state created;
//   - B1 (CYBERSEC NO-GO 44233): the route must key the guard, the exemption check and the
//     notice text off the SANITIZED sender id (the same value isKnownAgent already validated),
//     not the raw `from` string -- otherwise punctuation variants of one agent id each get their
//     own budget, and the exemption/notice checks split from the auth check;
//   - B3 (CYBERSEC NO-GO 44233): a guard store error (e.g. bot_loop_pairs missing) must fail
//     OPEN -- deliver the message unheld and log a warning -- since this is an additive loop
//     brake, not an authorization control.

const CFG = { maxEventsPerWindow: 3, windowSeconds: 60, cooldownSeconds: 60 }

describe('decideBotLoopEvent (pure)', () => {
  it('allows every event up to and including the budget', () => {
    let state: BotLoopPairRow | null = null
    let now = 1000
    for (let i = 1; i <= CFG.maxEventsPerWindow; i++) {
      const { decision, nextState } = decideBotLoopEvent(state, now, CFG)
      expect(decision.hold).toBe(false)
      expect(nextState.count).toBe(i)
      state = nextState
    }
  })

  it('BOUNDARY: the event one past the budget is held and triggers a cooldown + notice', () => {
    let state: BotLoopPairRow | null = null
    let now = 1000
    for (let i = 1; i <= CFG.maxEventsPerWindow; i++) {
      state = decideBotLoopEvent(state, now, CFG).nextState
    }
    const { decision, nextState } = decideBotLoopEvent(state, now, CFG)
    expect(decision.hold).toBe(true)
    expect(decision.notify).toBe(true)
    expect(decision.heldUntil).toBe(now + CFG.cooldownSeconds)
    expect(nextState.cooldown_until).toBe(now + CFG.cooldownSeconds)
  })

  it('while in cooldown, a second event is held too but does NOT re-notify inside the same window', () => {
    let state: BotLoopPairRow | null = null
    let now = 1000
    for (let i = 1; i <= CFG.maxEventsPerWindow; i++) state = decideBotLoopEvent(state, now, CFG).nextState
    const tripped = decideBotLoopEvent(state, now, CFG)
    state = tripped.nextState
    const again = decideBotLoopEvent(state, now + 5, CFG)
    expect(again.decision.hold).toBe(true)
    expect(again.decision.notify).toBe(false)
  })

  it('a notice DOES fire again once a full window has passed, still inside a longer cooldown', () => {
    const cfg = { maxEventsPerWindow: 3, windowSeconds: 60, cooldownSeconds: 120 }
    let state: BotLoopPairRow | null = null
    let now = 1000
    for (let i = 1; i <= cfg.maxEventsPerWindow; i++) state = decideBotLoopEvent(state, now, cfg).nextState
    state = decideBotLoopEvent(state, now, cfg).nextState // trips: cooldown_until = now + 120
    // windowSeconds (60) has elapsed since the notice, but cooldown_until (now + 120) has not
    const { decision } = decideBotLoopEvent(state, now + cfg.windowSeconds + 1, cfg)
    expect(decision.hold).toBe(true)
    expect(decision.notify).toBe(true)
  })

  it('after the cooldown ends, the pair gets a fresh window (not held)', () => {
    let state: BotLoopPairRow | null = null
    let now = 1000
    for (let i = 1; i <= CFG.maxEventsPerWindow; i++) state = decideBotLoopEvent(state, now, CFG).nextState
    state = decideBotLoopEvent(state, now, CFG).nextState
    const after = decideBotLoopEvent(state, now + CFG.cooldownSeconds, CFG)
    expect(after.decision.hold).toBe(false)
  })

  it('CONTROL: a lone event (no prior state) is never held', () => {
    const { decision } = decideBotLoopEvent(null, 1000, CFG)
    expect(decision.hold).toBe(false)
    expect(decision.notify).toBe(false)
    expect(decision.heldUntil).toBeNull()
  })

  it('B2 (CYBERSEC NO-GO 44233, FIXED window, not sliding -- documented): 1 event at t0, 19 more ' +
    'at t0+59 (same window, reaches the budget exactly), then 20 more at t0+60 (window has reset) ' +
    '-- none held, pinning the up-to-2x-budget boundary burst', () => {
    const cfg = { maxEventsPerWindow: 20, windowSeconds: 60, cooldownSeconds: 60 }
    let state: BotLoopPairRow | null = null
    const held: boolean[] = []
    const t0 = 1000
    held.push(decideBotLoopEvent(state, t0, cfg).decision.hold)
    state = decideBotLoopEvent(state, t0, cfg).nextState
    for (let i = 0; i < 19; i++) {
      const r = decideBotLoopEvent(state, t0 + 59, cfg)
      held.push(r.decision.hold)
      state = r.nextState
    }
    for (let i = 0; i < 20; i++) {
      const r = decideBotLoopEvent(state, t0 + 60, cfg)
      held.push(r.decision.hold)
      state = r.nextState
    }
    expect(held).toHaveLength(40)
    expect(held.every((h) => h === false)).toBe(true)
  })
})

describe('botLoopPairKey', () => {
  it('is the SAME key for both directions of a pair (bidirectional, per OpenClaw framing)', () => {
    expect(botLoopPairKey('a', 'b')).toBe(botLoopPairKey('b', 'a'))
  })
  it('differs for a different pair', () => {
    expect(botLoopPairKey('a', 'b')).not.toBe(botLoopPairKey('a', 'c'))
  })
})

describe('isBotLoopExempt', () => {
  it('exempts the main agent on either side', () => {
    expect(isBotLoopExempt(MAIN_AGENT_ID, 'backend')).toBe(true)
    expect(isBotLoopExempt('backend', MAIN_AGENT_ID)).toBe(true)
  })
  it('exempts system and system-directive', () => {
    expect(isBotLoopExempt(LEGACY_SYSTEM_SENDER, 'backend')).toBe(true)
    expect(isBotLoopExempt('backend', SYSTEM_DIRECTIVE_SENDER)).toBe(true)
  })
  it('CONTROL: an ordinary agent pair is not exempt', () => {
    expect(isBotLoopExempt('backend', 'qa')).toBe(false)
  })
})

describe('botLoopGuardEnabled', () => {
  it('is off for anything other than the literal string "true"', () => {
    expect(botLoopGuardEnabled(undefined)).toBe(false)
    expect(botLoopGuardEnabled('1')).toBe(false)
    expect(botLoopGuardEnabled('TRUE')).toBe(false)
    expect(botLoopGuardEnabled('true')).toBe(true)
  })
})

function fakeCtx(body: unknown): { ctx: RouteContext; res: { statusCode: number; body: string } } {
  const req = new EventEmitter() as unknown as RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => { /* readBody over-limit hook */ }
  const state = { statusCode: 0, body: '' }
  const res = {
    writeHead(code: number) { state.statusCode = code; return res },
    end(data?: unknown) { state.body = String(data ?? '') },
    setHeader() { /* not used by json() */ },
  } as unknown as RouteContext['res']
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const path = '/api/messages'
  return { ctx: { req, res, path, method: 'POST', url: new URL(`http://localhost${path}`), fedPeer: null }, res: state }
}

async function post(body: unknown): Promise<{ statusCode: number; json: any }> {
  const { ctx, res } = fakeCtx(body)
  expect(await tryHandleMessages(ctx)).toBe(true)
  return { statusCode: res.statusCode, json: res.body ? JSON.parse(res.body) : {} }
}

const AGENT_A = 'bot-loop-a'
const AGENT_B = 'bot-loop-b'

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
  mkdirSync(agentDir(AGENT_A), { recursive: true })
  mkdirSync(agentDir(AGENT_B), { recursive: true })
})
afterAll(() => {
  rmSync(agentDir(AGENT_A), { recursive: true, force: true })
  rmSync(agentDir(AGENT_B), { recursive: true, force: true })
})
beforeEach(() => {
  getDb().prepare('DELETE FROM agent_messages').run()
  getDb().prepare('DELETE FROM bot_loop_pairs').run()
  delete process.env.BOT_LOOP_GUARD_ENABLED
  delete process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW
  delete process.env.BOT_LOOP_WINDOW_SECONDS
  delete process.env.BOT_LOOP_COOLDOWN_SECONDS
})
afterEach(() => {
  delete process.env.BOT_LOOP_GUARD_ENABLED
  delete process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW
  delete process.env.BOT_LOOP_WINDOW_SECONDS
  delete process.env.BOT_LOOP_COOLDOWN_SECONDS
})

describe('SELFTEST: real route + real SQLite, enabled', () => {
  it('drives two agents past the budget and shows the hold + exactly one notice per window', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '3'
    process.env.BOT_LOOP_WINDOW_SECONDS = '60'
    process.env.BOT_LOOP_COOLDOWN_SECONDS = '60'

    const under = []
    for (let i = 0; i < 3; i++) {
      const r = await post({ from: AGENT_A, to: AGENT_B, content: `event ${i}` })
      expect(r.statusCode).toBe(200)
      expect(r.json.held_until).toBeFalsy()
      under.push(r.json.id)
    }
    expect(getPendingMessages(AGENT_B).map((m) => m.id)).toEqual(under)

    // the 4th event in the window trips the budget: held, not delivered, but NOT dropped --
    // the row exists and is visible (the AgentMessage the API returns, and the dashboard reads
    // the same row through the DB).
    const tripped = await post({ from: AGENT_A, to: AGENT_B, content: 'event 3 (over budget)' })
    expect(tripped.statusCode).toBe(200)
    expect(tripped.json.held_until).toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect(getPendingMessages(AGENT_B).map((m) => m.id)).toEqual(under) // excluded from delivery
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_messages WHERE id = ?').get(tripped.json.id)).toBeTruthy() // not dropped

    // a 5th event, still inside the cooldown, is held too
    const heldAgain = await post({ from: AGENT_A, to: AGENT_B, content: 'event 4 (still over budget)' })
    expect(heldAgain.json.held_until).toBeGreaterThan(Math.floor(Date.now() / 1000))

    // exactly one notice to the main agent for this trip (NOT one per held message)
    const notices = getDb().prepare(
      "SELECT COUNT(*) AS n FROM agent_messages WHERE to_agent = ? AND from_agent = 'system' AND content LIKE '[bot-loop-guard]%'",
    ).get(MAIN_AGENT_ID) as { n: number }
    expect(notices.n).toBe(1)
  })

  it('exempts the main agent as a sender or recipient -- never held, even past the budget', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '1'
    for (let i = 0; i < 4; i++) {
      const r = await post({ from: MAIN_AGENT_ID, to: AGENT_B, content: `escalation ${i}` })
      expect(r.json.held_until).toBeFalsy()
    }
    expect(getPendingMessages(AGENT_B)).toHaveLength(4)
  })
})

describe('B1 FIX (CYBERSEC NO-GO 44233): the guard keys off the sanitized sender id', () => {
  it('12 punctuation-suffixed variants of one agent id share ONE bot_loop_pairs row and trip at the budget', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '3'
    const suffixes = ['', '.', '!', '?', ';', ':', ',', '#', '%', '^', '&', '*']
    expect(suffixes).toHaveLength(12)
    let heldCount = 0
    for (const suffix of suffixes) {
      const r = await post({ from: `${AGENT_A}${suffix}`, to: AGENT_B, content: `variant ${suffix}` })
      expect(r.statusCode).toBe(200)
      if (r.json.held_until) heldCount++
    }
    expect(heldCount).toBe(suffixes.length - 3) // budget 3: the first 3 variants pass, the rest are held
    const pairRows = getDb().prepare('SELECT COUNT(*) AS n FROM bot_loop_pairs').get() as { n: number }
    expect(pairRows.n).toBe(1) // one shared pair row despite 12 distinct raw `from` strings
  })

  it('the main-agent notice text is built from the sanitized ids only, never the raw from string', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '1'
    await post({ from: AGENT_A, to: AGENT_B, content: 'event 0' })
    const raw = `${AGENT_A}‮!`
    const tripped = await post({ from: raw, to: AGENT_B, content: 'event 1 (over budget, raw from carries control chars)' })
    expect(tripped.json.held_until).toBeTruthy()
    const notice = getDb().prepare(
      "SELECT content FROM agent_messages WHERE to_agent = ? AND from_agent = 'system' AND content LIKE '[bot-loop-guard]%' ORDER BY id DESC LIMIT 1",
    ).get(MAIN_AGENT_ID) as { content: string }
    expect(notice.content).toBeTruthy()
    expect(notice.content).not.toContain('‮')
    expect(notice.content).toContain(`pair ${AGENT_A} <-> ${AGENT_B}`)
  })

  it('a punctuation-suffixed variant of the main agent id is exempt, like the main agent itself', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '1'
    for (let i = 0; i < 4; i++) {
      const r = await post({ from: `${MAIN_AGENT_ID}.`, to: AGENT_B, content: `escalation ${i}` })
      expect(r.json.held_until).toBeFalsy()
    }
  })
})

describe('B3 FIX (CYBERSEC NO-GO 44233): a guard store error fails OPEN', () => {
  it('bot_loop_pairs missing -- the message is still stored, unheld, and a warning is logged', async () => {
    process.env.BOT_LOOP_GUARD_ENABLED = 'true'
    getDb().exec('DROP TABLE bot_loop_pairs')
    const warnSpy = vi.spyOn(logger, 'warn')
    try {
      const r = await post({ from: AGENT_A, to: AGENT_B, content: 'event during guard outage' })
      expect(r.statusCode).toBe(200)
      expect(r.json.held_until).toBeFalsy()
      expect(getPendingMessages(AGENT_B).map((m) => m.id)).toEqual([r.json.id])
      const call = warnSpy.mock.calls.find((c) => JSON.stringify(c).includes('bot-loop'))
      expect(call).toBeTruthy()
    } finally {
      warnSpy.mockRestore()
      for (const stmt of BOT_LOOP_PAIRS_DDL) getDb().exec(stmt)
    }
  })
})

describe('FLAG OFF (default): identical behaviour to today', () => {
  it('never holds a message, and never writes bot_loop_pairs state, past any volume', async () => {
    // BOT_LOOP_GUARD_ENABLED intentionally left unset (the default)
    process.env.BOT_LOOP_MAX_EVENTS_PER_WINDOW = '2' // would trip on the 3rd event if the guard ran
    for (let i = 0; i < 6; i++) {
      const r = await post({ from: AGENT_A, to: AGENT_B, content: `flag-off event ${i}` })
      expect(r.statusCode).toBe(200)
      expect(r.json.held_until).toBeFalsy()
    }
    expect(getPendingMessages(AGENT_B)).toHaveLength(6)
    const pairRows = getDb().prepare('SELECT COUNT(*) AS n FROM bot_loop_pairs').get() as { n: number }
    expect(pairRows.n).toBe(0) // the guard never ran at all, not merely "ran and allowed"
  })
})

describe('recordBotLoopEvent (DB-backed wrapper)', () => {
  it('persists pair state across calls, keyed bidirectionally', () => {
    const cfg = { maxEventsPerWindow: 2, windowSeconds: 60, cooldownSeconds: 60 }
    recordBotLoopEvent(AGENT_A, AGENT_B, 1000, cfg)
    recordBotLoopEvent(AGENT_B, AGENT_A, 1001, cfg) // reverse direction, same pair
    const d3 = recordBotLoopEvent(AGENT_A, AGENT_B, 1002, cfg)
    expect(d3.hold).toBe(true) // 3rd event over a budget of 2
  })
})
