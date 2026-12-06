// Card 16e5cf0a (QA FAIL on the first round, item 1): a feedback-draft modal
// that leaves the idle footer visible makes isSessionReadyForPrompt() report
// the pane READY (detectPaneState() never looks at detectsFeedbackDraftModal).
// The ordinary not-ready stuck-tracking in runMessageRouterTick never engages
// for this shape, so a modal that genuinely cannot be dismissed (every
// delivery's pre-flight dismissFeedbackDraftModalIfPresent keeps failing)
// produced NO restart-needed signal at all. This file drives
// runMessageRouterTick end to end, pane always reporting READY, to pin the
// separate feedbackModalWedgedSince tracking added to close that gap.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Verbatim shape of the documented incident (feedback-draft-modal.test.ts's
// own REAL_MODAL_PANE, captured live on agent-samu 2026-08-31): the idle
// footer stays visible while the modal sits above the prompt.
const MODAL_PANE = [
  '✻ Crunched for 4m 19s · done 7:48',
  '',
  '╭──────────────────────────────────────────────────────────────────────────────╮',
  "│ ✻ Bug report drafted: Adopted a peer's rebuttal and applied it to a differe… │",
  '│ 1 to review · 2 to send · 0 to dismiss                                       │',
  '╰──────────────────────────────────────────────────────────────────────────────╯',
  '',
  '───────────────────────────────────────────────────────────────────────── Samu ─',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents · 1 feedback d…',
].join('\n')

const CLEAN_IDLE_PANE = [
  '',
  '───────────────────────────────────────────────────────────────────────── Samu ─',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n')

const mockGetPendingMessages = vi.fn()
const mockCreateAgentMessage = vi.fn((..._a: unknown[]) => ({ id: 999 }))
const mockCapturePane = vi.fn((..._a: unknown[]): string | null => null)
const mockSessionExistsOnHost = vi.fn((..._a: unknown[]) => true)

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'orin',
  SUBAGENT_TELEGRAM_WAKE_ENABLED: false,
}))

vi.mock('../db.js', () => ({
  getPendingMessages: (toAgent?: string) => (toAgent ? [] : mockGetPendingMessages()),
  getMessageStatus: (..._a: unknown[]) => 'pending',
  markMessageDelivered: (..._a: unknown[]) => true,
  markMessageFailed: (..._a: unknown[]) => true,
  markMessageDone: (..._a: unknown[]) => true,
  markPendingFederatedFailed: (..._a: unknown[]) => 0,
  closeMessagesWithoutDelivery: (..._a: unknown[]) => 0,
  setMessageResult: (..._a: unknown[]) => true,
  createAgentMessage: (...a: unknown[]) => mockCreateAgentMessage(...a),
  getKanbanCardStateByIdPrefix: (..._a: unknown[]) => null,
  countNewerMessagesFromSameSender: (..._a: unknown[]) => 0,
  stampMessageTrace: (..._a: unknown[]) => false,
  upsertOtelSpan: (..._a: unknown[]) => undefined,
  closeOtelSpanIfOpen: (..._a: unknown[]) => false,
}))

vi.mock('../web/voice-directive.js', () => ({
  resolveAgentChannelStateDir: () => '/tmp/none',
}))

vi.mock('../web/agent-config.js', () => ({
  readAgentRemoteHost: () => null,
  readAgentPullDelivery: () => false,
  readAgentVoiceConfig: () => ({ responseMode: 'text' }),
  isKnownAgent: () => true,
  readAgentChannelProvider: () => null,
  agentDir: () => '/tmp/none-agentdir',
  readAgentWorksourceChannel: () => false,
}))

// The pane always reads READY -- the exact shape QA measured: a footer-visible
// modal makes isSessionReadyForPrompt true, so the ordinary not-ready branch
// (and clearFeedbackModalAndRecheck, which lives only there) never runs.
vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isSessionReadyForPrompt: vi.fn(async () => true),
  clearStaleParkedInput: vi.fn(async () => false),
  sendPromptToSession: vi.fn(async () => 'sent'),
  sessionExistsOnHost: (...a: unknown[]) => mockSessionExistsOnHost(...a),
  capturePane: (...a: unknown[]) => mockCapturePane(...a),
  clearFeedbackModalAndRecheck: vi.fn(async () => false),
}))

vi.mock('../web/voice-modality.js', () => ({
  setLastInboundModality: vi.fn(),
}))

vi.mock('../web/main-agent.js', () => ({
  MAIN_CHANNELS_SESSION: 'orin-channels',
}))

import { runMessageRouterTick } from '../web/message-router.js'

const MIN = 60 * 1000
let clock = 0
let seq = 0

function pendingFor(agent: string) {
  return { id: 9400 + seq++, from_agent: 'marveen', to_agent: agent, content: 'queued behind a read-ready pane', status: 'pending', created_at: Math.floor(clock / 1000) }
}

function stuckAlerts(agent: string): string[] {
  return mockCreateAgentMessage.mock.calls
    .filter((c) => c[0] === 'system' && c[1] === 'orin' && String(c[2]).startsWith('[session-stuck]') && String(c[2]).includes(`'${agent}'`))
    .map((c) => String(c[2]))
}

// An hour of ticks 5 minutes apart, pane fixed for the whole run.
async function hourOfTicks(agent: string, pane: string) {
  mockGetPendingMessages.mockReturnValue([pendingFor(agent)])
  mockCapturePane.mockReturnValue(pane)
  for (let i = 0; i <= 12; i++) {
    if (i > 0) clock += 5 * MIN
    await runMessageRouterTick()
  }
}

describe('router: a feedback-draft modal that reads pane-ready still escalates (card 16e5cf0a)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSessionExistsOnHost.mockReturnValue(true)
    clock = Date.UTC(2026, 11, 6, 9, 0, 0)
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a modal stuck for an hour, reading pane-ready throughout, still raises [session-stuck]', async () => {
    const alertsBefore = stuckAlerts('wedged-modal-1')
    expect(alertsBefore).toEqual([])
    await hourOfTicks('wedged-modal-1', MODAL_PANE)
    const alerts = stuckAlerts('wedged-modal-1')
    expect(alerts.length).toBeGreaterThanOrEqual(1)
    expect(alerts[0]).toContain('wedged-modal-1')
  })

  it('MUTATION CONTROL: a clean idle pane (no modal), also reading ready, never alerts', async () => {
    // Same ready=true wiring, same hour of ticks -- the only difference is the
    // pane content. If this fired too, the tracking would be gated on
    // "paneNotReady" alone (vacuous: it would already be covered by
    // agentStuckSince) instead of on the modal detector.
    await hourOfTicks('clean-idle-1', CLEAN_IDLE_PANE)
    expect(stuckAlerts('clean-idle-1')).toEqual([])
  })

  it('does not alert before the 10-minute threshold', async () => {
    mockGetPendingMessages.mockReturnValue([pendingFor('wedged-modal-2')])
    mockCapturePane.mockReturnValue(MODAL_PANE)
    for (let i = 0; i < 2; i++) {
      await runMessageRouterTick()
      clock += 5 * MIN
    }
    expect(stuckAlerts('wedged-modal-2')).toEqual([])
  })

  it('clearing the modal mid-run resets the clock -- no alert if it clears before the threshold', async () => {
    mockGetPendingMessages.mockReturnValue([pendingFor('wedged-modal-3')])
    mockCapturePane.mockReturnValue(MODAL_PANE)
    await runMessageRouterTick()
    clock += 5 * MIN
    await runMessageRouterTick() // ~5 min stuck so far

    mockCapturePane.mockReturnValue(CLEAN_IDLE_PANE) // dismissed by the next delivery's pre-flight
    clock += 5 * MIN
    await runMessageRouterTick()
    clock += 5 * MIN
    await runMessageRouterTick() // another 10 min, but the clock reset when it cleared

    expect(stuckAlerts('wedged-modal-3')).toEqual([])
  })

  // Round 4, F-2 (CYBERSEC NO-GO be983c5e5's own P1 probe, replayed here): a
  // modal cleared by its own delivery, then a 30-min quiet gap with no pending
  // message (nothing re-evaluates the pane in between), then a BRAND NEW,
  // unrelated modal -- must not read as 30 minutes of continuous presence.
  it('F-2 pin: a cleared modal followed by a quiet gap and a fresh modal 30 min later does not alert', async () => {
    mockGetPendingMessages.mockReturnValue([pendingFor('fresh-modal-1')])
    mockCapturePane.mockReturnValue(MODAL_PANE)
    await runMessageRouterTick() // tick 0: modal seen, but this delivery's own pre-flight clears
    // it -- the post-delivery recheck (same mock) must see it cleared, not still up.
    mockCapturePane.mockReturnValue(CLEAN_IDLE_PANE)
    await runMessageRouterTick() // re-evaluate once more at tick 0 time: clock resets

    mockGetPendingMessages.mockReturnValue([]) // quiet gap: no pending message, nothing evaluates the pane
    clock += 30 * MIN
    await runMessageRouterTick()

    mockGetPendingMessages.mockReturnValue([pendingFor('fresh-modal-1')])
    mockCapturePane.mockReturnValue(MODAL_PANE) // a brand-new, unrelated modal shows up
    await runMessageRouterTick() // fresh sighting -- 0 min elapsed on ITS OWN clock

    expect(stuckAlerts('fresh-modal-1')).toEqual([])
  })

  // Round 4, F-1 (CYBERSEC NO-GO be983c5e5 / QA FAIL): the wedge probe's own
  // capturePane call must not be able to fail a real delivery or spam a
  // failed-handoff notice through the outer per-message catch.
  it('F-1 pin: a capturePane throw inside the wedge probe does not fail the delivery or create any notice', async () => {
    mockGetPendingMessages.mockReturnValue([pendingFor('throws-1')])
    // Throws on EVERY call, not just once: a single throw is already absorbed
    // by the SURROUNDING inject-retry catch (failCount 1 < MAX_INJECT_FAILURES
    // 3, which just warns and continues) whether or not the probe has its own
    // try/catch -- that would make a one-shot throw a vacuous pin. Three
    // straight throws is what distinguishes "my own try/catch swallows it
    // every time, delivery always succeeds" from "no try/catch, the outer
    // retry exhausts and marks the message failed with a notice".
    mockCapturePane.mockImplementation(() => { throw new Error('boom') })
    for (let i = 0; i < 3; i++) await runMessageRouterTick()
    expect(mockCreateAgentMessage).not.toHaveBeenCalled()
  })

  // Round 4, F-3/M3 (CYBERSEC's mutant M3 survived the first cut): the clock
  // must RE-ARM after an alert, not fire once and then go silent for the rest
  // of an hour-long wedge.
  it('M3 pin: a continuously wedged modal alerts again after another window, not on every tick', async () => {
    await hourOfTicks('rearm-1', MODAL_PANE)
    const alerts = stuckAlerts('rearm-1')
    // Worked out from the tick schedule (13 ticks, 5 min apart, 10-min window,
    // strict >): re-arming correctly fires at minute 15, 30, 45 and 60 -- exactly
    // 4 alerts. Without the re-arm (the clock never resets after notifying), the
    // elapsed-time check stays true on every later tick: 10 alerts (minutes 15
    // through 60). An exact count, not a loose bound, is what actually
    // distinguishes the two -- a loose upper bound let the no-re-arm mutant
    // through once already.
    expect(alerts.length).toBe(4)
  })

  // Round 4, F-3/M5 (CYBERSEC's mutant M5 survived the first cut): the clock is
  // cleared on the session-absent path, same as agentStuckSince -- a modal seen
  // before a restart must not read as "continuously present" across it.
  it('M5 pin: a session going absent clears the wedged clock -- no stale continuity across it', async () => {
    mockGetPendingMessages.mockReturnValue([pendingFor('absent-1')])
    mockCapturePane.mockReturnValue(MODAL_PANE)
    await runMessageRouterTick()
    clock += 9 * MIN
    await runMessageRouterTick() // ~9 min wedged, still under the 10-min threshold

    mockSessionExistsOnHost.mockReturnValue(false) // session restarts/gone
    clock += 2 * MIN
    await runMessageRouterTick() // absence detected at tick-start; clock cleared there

    mockSessionExistsOnHost.mockReturnValue(true) // back
    clock += 2 * MIN
    await runMessageRouterTick() // fresh sighting -- only ~2 min since the clock reset

    expect(stuckAlerts('absent-1')).toEqual([])
  })
})
