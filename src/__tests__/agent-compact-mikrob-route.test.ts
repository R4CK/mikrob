// Card f419bdae, fix round per CYBERSEC NO-GO 43180 F-2/F-3/F-4/F-6: the prior REVIEW's
// mikrob-quiet.test.ts only pinned the PURE decision function; nothing exercised the real
// POST /api/agents/:name/compact route for the main agent, so F-2 (the route 404'd for mikrob,
// no main-agent exception) and F-4 (gatherMikrobQuietInputs' wiring to hasOpenTaskRun/
// ownerQuestionHolds/getPendingMessages, none of which any test referenced) went live unpinned.
// This file calls the SHIPPED tryHandleAgents route handler directly, against a real in-memory
// DB for the task_runs and agent_messages signals (the two CYBERSEC named as having zero
// coverage), with only the pane capture and owner-question signal mocked.
//
// Uses MAIN_AGENT_ID/MAIN_CHANNELS_SESSION rather than a literal 'mikrob' -- CYBERSEC's own gate
// measured that this worktree has no .env, so MAIN_AGENT_ID falls back to 'marveen' here, not the
// live install's 'mikrob'. Hardcoding the name would silently test the wrong branch.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID } from '../config.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import type { RouteContext } from '../web/routes/types.js'

const SEP = '─'.repeat(40)
const IDLE_PANE = ['', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const BUSY_PANE = ['✢ Combobulating… (52s · ↓ 2.6k tokens · thinking some more)', ''].join('\n')

let mainPane: string | null = IDLE_PANE
const sendPromptToSessionMock = vi.fn(async (_session: string, _prompt: string, _host: string | null) => {})
const ownerQuestionHoldsMock = vi.fn(() => false)

vi.mock('../web/agent-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-process.js')>()
  return {
    ...actual,
    capturePane: (session: string) => (session === MAIN_CHANNELS_SESSION ? mainPane : actual.capturePane(session)),
    paneCurrentCommand: (session: string) => (session === MAIN_CHANNELS_SESSION ? 'claude' : actual.paneCurrentCommand(session)),
    sendPromptToSession: sendPromptToSessionMock,
  }
})

vi.mock('../web/open-question.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/open-question.js')>()
  return { ...actual, ownerQuestionHolds: ownerQuestionHoldsMock }
})

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { initDatabase, appendTaskRun, markTaskRunCompleted, createAgentMessage } = await import('../db.js')

beforeEach(() => {
  initDatabase(':memory:')
  mainPane = IDLE_PANE
  sendPromptToSessionMock.mockClear()
  ownerQuestionHoldsMock.mockReset()
  ownerQuestionHoldsMock.mockReturnValue(false)
})

afterEach(() => {
  vi.clearAllMocks()
})

async function postCompact(name: string): Promise<{ status: number; body: unknown }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  const out: { status: number; body: unknown } = { status: 0, body: null }
  const res = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
    setHeader() {},
  }
  const url = new URL(`http://localhost:3420/api/agents/${encodeURIComponent(name)}/compact`)
  process.nextTick(() => { (req as unknown as EventEmitter).emit('end') })
  const handled = await tryHandleAgents(
    { req, res, path: url.pathname, method: 'POST', url } as unknown as RouteContext,
    join(PROJECT_ROOT, 'web'),
  )
  expect(handled).toBe(true)
  return { status: out.status || 200, body: out.body }
}

describe('POST /api/agents/<main>/compact (CYBERSEC NO-GO 43180)', () => {
  it('F-2: no longer 404s for the main agent (it has no agents/<main> directory)', async () => {
    const { status } = await postCompact(MAIN_AGENT_ID)
    expect(status).not.toBe(404)
  })

  it('all four signals clear: compacts (200), the mikrob-specific instructions reach the pane', async () => {
    const { status, body } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(sendPromptToSessionMock).toHaveBeenCalledTimes(1)
    const [, promptArg] = sendPromptToSessionMock.mock.calls[0]
    expect(promptArg).toContain('pending question or request from Peti')
  })

  it('F-6: pane busy -> 409, reason named, no compact sent (server-side enforcement)', async () => {
    mainPane = BUSY_PANE
    const { status, body } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(409)
    expect(body).toMatchObject({ reason: 'pane-busy:working' })
    expect(sendPromptToSessionMock).not.toHaveBeenCalled()
  })

  it('F-4: an OPEN task_run for the main agent -> 409 task-in-flight, real DB round-trip (no test named this before)', async () => {
    const runId = appendTaskRun('some-scheduled-task', MAIN_AGENT_ID, 'fired')
    const { status, body } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(409)
    expect(body).toMatchObject({ reason: 'task-in-flight' })
    expect(sendPromptToSessionMock).not.toHaveBeenCalled()

    markTaskRunCompleted(runId, 'done')
    const after = await postCompact(MAIN_AGENT_ID)
    expect(after.status).toBe(200)
  })

  it('F-4: an open task_run for a DIFFERENT agent does not block the main agent (the SQL is agent-scoped)', async () => {
    appendTaskRun('some-scheduled-task', 'backend', 'fired')
    const { status } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(200)
  })

  it('an unanswered owner question -> 409 unanswered-telegram', async () => {
    ownerQuestionHoldsMock.mockReturnValue(true)
    const { status, body } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(409)
    expect(body).toMatchObject({ reason: 'unanswered-telegram' })
    expect(sendPromptToSessionMock).not.toHaveBeenCalled()
  })

  it('F-4: a pending inter-agent message to the main agent -> 409 pending-inter-agent-message, real DB round-trip', async () => {
    createAgentMessage('backend', MAIN_AGENT_ID, 'status update')
    const { status, body } = await postCompact(MAIN_AGENT_ID)
    expect(status).toBe(409)
    expect(body).toMatchObject({ reason: 'pending-inter-agent-message' })
    expect(sendPromptToSessionMock).not.toHaveBeenCalled()
  })

  it('a non-main agent is unaffected by any of the main-agent-only checks', async () => {
    mainPane = BUSY_PANE // would block the main agent; irrelevant to a worker agent
    ownerQuestionHoldsMock.mockReturnValue(true)
    appendTaskRun('some-scheduled-task', 'backend', 'fired')
    const { status } = await postCompact('backend')
    // backend has no scaffolded agent dir in this test env, so this 404s on existsSync, not on a
    // 409 -- proving the main-agent-only quiet branch was skipped, not that the worker path
    // fully succeeds (which is outside this card's scope).
    expect(status).toBe(404)
  })
})
