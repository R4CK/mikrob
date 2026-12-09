import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import { MAIN_AGENT_ID } from '../config.js'

// Card abb5785b, CYBERSEC NO-GO 43240 (F-1/F-2/F-3/F-4) fix round.
//
// Root cause (F-1): the sched-worker-down fallback (95faabc11) reassigned
// session/host to MAIN_CHANNELS_SESSION and fell through WITHOUT returning,
// intending to reach the normal delivery path further down. But it fell
// through into the GENERIC auto-start block first, which calls
// startAgentProcess(MAIN_AGENT_ID) -- the main channels session is
// service-managed, has no agents/<id> directory, so that call misreports
// "Agent not found" and the attempt returns 'missing' instead of delivering.
// CYBERSEC measured this live: 8 attempts, 0 prompts sent.
//
// F-2 (same root): the cron loop has no branch for 'missing', so that lost
// occurrence leaves no retry row and no task_runs row -- a silent loss, not
// just a slow one.
//
// F-4: ensureSchedWorkerSession() was only called BEFORE the trip; once the
// streak passed the threshold nothing ever tried to recreate the worker
// again, so one outage became permanent until a process restart.
//
// These tests drive the REAL attemptFireTaskUnguarded/resolveTaskTarget
// logic through runScheduledTaskNow and one real cron tick, with
// startAgentProcess answering exactly as production does (ok:false,
// "Agent not found", for the MAIN agent id) -- the shape that produced the
// live bug. Each must go red under: the original F-1 bug (fallback falls
// into auto-start), M1 (delete reset-on-recovery), M4 (never count the
// miss), M5 (fallback condition forced false).

const WORKER_SESSION = 'test-mikrob-sched-worker'
const MAIN_SESSION = 'test-mikrob-channels'

let workerUp = false
const mockEnsureSchedWorkerSession = vi.fn()
const mockAppendTaskRun = vi.fn()
const mockInsertPendingTaskRetryIfNew = vi.fn()
const mockCreateAgentMessage = vi.fn()
const mockListScheduledTasks = vi.fn((): ScheduledTask[] => [])
const sentPrompts: Array<{ session: string; prompt: string }> = []
// production-shaped: the main agent id has no agents/<id> dir, so a real
// startAgentProcess call for it answers "Agent not found" -- exactly the
// misreport that caused the live incident when the fallback fell through
// into this call instead of skipping it.
const mockStartAgentProcess = vi.fn(async (name: string) => {
  if (name === MAIN_AGENT_ID) return { ok: false, error: 'Agent not found' }
  return { ok: true }
})

vi.mock('../web/schedule-registry.js', () => ({
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
  registerScheduledTask: () => 'test-hash',
  unregisterScheduledTask: () => true,
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn(),
}))

vi.mock('../db.js', () => ({
  appendTaskRun: (...a: unknown[]) => mockAppendTaskRun(...a),
  createAgentMessage: (...a: unknown[]) => mockCreateAgentMessage(...a),
  listPendingTaskRetries: () => [],
  getPendingTaskRetry: () => undefined,
  deletePendingTaskRetry: vi.fn(),
  updatePendingTaskRetry: vi.fn(() => true),
  insertPendingTaskRetryIfNew: (...a: unknown[]) => mockInsertPendingTaskRetryIfNew(...a),
  markPendingTaskRetryAlert: vi.fn(() => false),
  clearPendingTaskRetryAlert: vi.fn(),
  markScheduledTaskKanbanWaiting: vi.fn(),
}))

vi.mock('../channel-provider.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../channel-provider.js')>()
  return {
    ...real,
    getProvider: (type: Parameters<typeof real.getProvider>[0]) => ({
      ...real.getProvider(type),
      sendMessage: vi.fn(async () => {}),
      sendPhoto: vi.fn(async () => {}),
    }),
  }
})

vi.mock('../web/scheduled-tasks-io.js', () => ({
  listScheduledTasks: () => mockListScheduledTasks(),
  readScheduledTask: (n: string) => mockListScheduledTasks().find(t => t.name === n) ?? null,
  SCHEDULED_TASKS_DIR: '/tmp/marveen-sched-worker-fallback-no-tasks-dir',
  SCHEDULED_TASK_INLINE_MAX_CHARS: 1_500,
  SCHEDULED_TASK_BODY_WARN_CHARS: 20_000,
  MAX_SCHEDULED_TASK_PROMPT_LEN: 50_000,
}))

vi.mock('../web/agent-process.js', () => ({
  clearFeedbackModalAndRecheck: () => false,
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: () => true,
  sendPromptToSession: async (
    session: string,
    prompt: string,
    _host: string | null,
    opts?: { onEmitStart?: () => void },
  ) => {
    opts?.onEmitStart?.()
    sentPrompts.push({ session, prompt })
    return 'sent'
  },
  startAgentProcess: (...a: [string]) => mockStartAgentProcess(...a),
  // Only the dedicated worker session is ever down in these tests; every
  // other session (the real main-channels session included) is up.
  sessionExistsOnHost: (_host: string | null, session: string) => (session === WORKER_SESSION ? workerUp : true),
  capturePane: () => null,
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: vi.fn(() => false),
  resolveAgentProvider: () => 'telegram',
}))

vi.mock('../web/agent-worker.js', () => ({
  schedWorkerSessionName: () => WORKER_SESSION,
  ensureSchedWorkerSession: (...a: unknown[]) => mockEnsureSchedWorkerSession(...a),
}))

vi.mock('../web/main-agent.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/main-agent.js')>()
  return { ...real, MAIN_CHANNELS_SESSION: MAIN_SESSION }
})

function heartbeatTask(overrides: Partial<ScheduledTask> & { name: string }): ScheduledTask {
  return {
    description: 'sched-worker fallback fixture',
    prompt: 'Do the silent mechanical thing.',
    schedule: '*/5 * * * *',
    agent: MAIN_AGENT_ID,
    enabled: true,
    createdAt: 0,
    type: 'heartbeat',
    targetSession: WORKER_SESSION,
    ...overrides,
  }
}

describe('card abb5785b: sched-worker fallback actually delivers (CYBERSEC NO-GO 43240 F-1/F-2/F-4)', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    workerUp = false
    sentPrompts.length = 0
    const { resetSchedWorkerMissStreak } = await import('../web/schedule-runner.js')
    const { schedWorkerSessionName } = await import('../web/agent-worker.js')
    resetSchedWorkerMissStreak(schedWorkerSessionName())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('attempts 1-3 (streak <= threshold) defer as "starting" and send nothing', async () => {
    const task = heartbeatTask({ name: 'fallback-trip-early' })
    mockListScheduledTasks.mockReturnValue([task])
    const { runScheduledTaskNow } = await import('../web/schedule-runner.js')
    for (let i = 0; i < 3; i++) {
      const res = await runScheduledTaskNow(task.name)
      expect(res.result).toContain('starting')
    }
    expect(sentPrompts).toHaveLength(0)
    expect(mockStartAgentProcess).not.toHaveBeenCalled()
  })

  it('the 4th consecutive miss trips the fallback and actually delivers to the main channels session (the live F-1 bug)', async () => {
    const task = heartbeatTask({ name: 'fallback-trip' })
    mockListScheduledTasks.mockReturnValue([task])
    const { runScheduledTaskNow } = await import('../web/schedule-runner.js')
    for (let i = 0; i < 3; i++) {
      await runScheduledTaskNow(task.name)
    }
    expect(sentPrompts).toHaveLength(0)

    const tripped = await runScheduledTaskNow(task.name)

    // The live bug: the fallback fell into the generic auto-start block,
    // which called startAgentProcess(MAIN_AGENT_ID) and got "Agent not
    // found" -- producing 'missing' with nothing sent. The fix must never
    // call startAgentProcess for this attempt at all: the fallback session
    // was already confirmed to exist.
    expect(mockStartAgentProcess).not.toHaveBeenCalled()
    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0].session).toBe(MAIN_SESSION)
    expect(tripped.result).toContain('fired')
    expect(mockAppendTaskRun).toHaveBeenCalledWith(task.name, MAIN_AGENT_ID, 'fired')
  })

  it('F-4: ensureSchedWorkerSession keeps being retried even after the trip', async () => {
    const task = heartbeatTask({ name: 'fallback-keeps-healing' })
    mockListScheduledTasks.mockReturnValue([task])
    const { runScheduledTaskNow } = await import('../web/schedule-runner.js')
    for (let i = 0; i < 6; i++) {
      await runScheduledTaskNow(task.name)
    }
    // 3 misses before the trip, then 3 more attempts after it -- every one of
    // them must still try to recreate the worker (best-effort). Before this
    // fix, the trip branch never called it again.
    expect(mockEnsureSchedWorkerSession.mock.calls.length).toBeGreaterThanOrEqual(6)
  })

  it('M1 guard: once tripped, the worker coming back resets the streak to 0 and delivers to the worker again', async () => {
    const task = heartbeatTask({ name: 'fallback-recovers' })
    mockListScheduledTasks.mockReturnValue([task])
    const { runScheduledTaskNow, getSchedWorkerMissStreak } = await import('../web/schedule-runner.js')
    const { schedWorkerSessionName } = await import('../web/agent-worker.js')
    for (let i = 0; i < 4; i++) {
      await runScheduledTaskNow(task.name)
    }
    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0].session).toBe(MAIN_SESSION)

    // The worker comes back.
    workerUp = true
    sentPrompts.length = 0
    const recovered = await runScheduledTaskNow(task.name)
    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0].session).toBe(WORKER_SESSION)
    expect(recovered.result).toContain('fired')
    expect(getSchedWorkerMissStreak(schedWorkerSessionName())).toBe(0)
  })

  it('M4/M5 guard: a second outage after a recovery needs its own 3 misses before tripping again', async () => {
    const task = heartbeatTask({ name: 'fallback-second-outage' })
    mockListScheduledTasks.mockReturnValue([task])
    const { runScheduledTaskNow } = await import('../web/schedule-runner.js')
    for (let i = 0; i < 4; i++) {
      await runScheduledTaskNow(task.name)
    }
    workerUp = true
    sentPrompts.length = 0
    await runScheduledTaskNow(task.name) // recovery fire, resets the streak
    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0].session).toBe(WORKER_SESSION)

    // Second outage: the first 3 misses must defer, NOT immediately
    // fall back (that would mean the streak never actually reset, i.e. the
    // reset-on-recovery line (M1) or the counting itself (M4) is gone).
    workerUp = false
    sentPrompts.length = 0
    for (let i = 0; i < 3; i++) {
      const res = await runScheduledTaskNow(task.name)
      expect(res.result).toContain('starting')
    }
    expect(sentPrompts).toHaveLength(0)

    const trippedAgain = await runScheduledTaskNow(task.name)
    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0].session).toBe(MAIN_SESSION)
    expect(trippedAgain.result).toContain('fired')
  })

  it('F-2: a NEW task fired through one real cron tick after the trip is delivered, never silently unrecorded', async () => {
    // Build the streak past the threshold with a throwaway task sharing the
    // same (main agent, worker-session) target -- the streak is keyed by
    // session, not by task name.
    const warmup = heartbeatTask({ name: 'fallback-cron-warmup' })
    mockListScheduledTasks.mockReturnValue([warmup])
    const { runScheduledTaskNow } = await import('../web/schedule-runner.js')
    for (let i = 0; i < 4; i++) {
      await runScheduledTaskNow(warmup.name)
    }
    expect(sentPrompts).toHaveLength(1) // the warmup task's own trip-delivery
    sentPrompts.length = 0
    mockAppendTaskRun.mockClear()

    // Now a brand-new task's first-ever occurrence fires through the REAL
    // cron tick (not runScheduledTaskNow) while the streak is already past
    // the threshold -- this is exactly the cron-path shape CYBERSEC's F-2
    // flagged as silently unrecorded (no retry row, no task_runs row).
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-31T10:30:00.000Z'))
    const newTask = heartbeatTask({ name: 'fallback-cron-new-occurrence', schedule: '* * * * *' })
    mockListScheduledTasks.mockReturnValue([warmup, newTask])
    const { startScheduleRunner } = await import('../web/schedule-runner.js')
    const stop = startScheduleRunner()
    await vi.advanceTimersByTimeAsync(6_000)
    clearInterval(stop)

    const newTaskSent = sentPrompts.filter(p => p.session === MAIN_SESSION)
    const newTaskRuns = mockAppendTaskRun.mock.calls.filter(c => c[0] === newTask.name)
    const newTaskRetries = mockInsertPendingTaskRetryIfNew.mock.calls.filter(c => c[0] === newTask.name)
    // Either delivered (a task_runs row) or queued for retry (a retry row) --
    // never neither, which is what "unrecorded" means.
    expect(newTaskSent.length > 0 || newTaskRuns.length > 0 || newTaskRetries.length > 0).toBe(true)
    if (newTaskSent.length > 0) {
      expect(newTaskRuns).toEqual([[newTask.name, MAIN_AGENT_ID, 'fired']])
    }
  })
})
