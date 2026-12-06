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
  sessionExistsOnHost: vi.fn(() => true),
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
})
