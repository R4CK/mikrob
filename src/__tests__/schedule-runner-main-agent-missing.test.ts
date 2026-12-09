import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveTaskTarget,
  getSchedWorkerMissStreak,
  resetSchedWorkerMissStreak,
} from '../web/schedule-runner.js'
import { schedWorkerSessionName } from '../web/agent-worker.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { MAIN_AGENT_ID } from '../config.js'

// Contract tests for the main-agent transient-respawn fix.
//
// Root cause: the main agent's tmux session (`<id>-channels`) is
// service-managed, not a directory under AGENTS_BASE_DIR. When that session
// was transiently missing (e.g. mid-respawn) at the moment a cron task
// fired, attemptFireTask's session-missing branch called
// startAgentProcess(mainAgentId), which misreported 'Agent not found'
// (agentDir() has nothing to find for the main agent) -- a real
// config-error case, not a transient one. That 'missing' result then
// reached the pending-retry loop. Confirmed incident: a scheduled task was
// lost this way while the main channels session was mid-respawn; the
// session came back on its own 11 seconds later and fired a different task
// successfully -- proof a retry would have delivered had the row survived.
//
// Fix (minimal scope): the main agent gets its own branch in the
// session-missing guard, BEFORE startAgentProcess is called. It never
// reports 'missing' for a transiently-down main session -- it reuses the
// existing 'starting' state (bypasses skipIfBusy) and leaves actual
// recovery to the mechanisms that already own it (channel-monitor's
// down-cascade, watchdog.sh, the service manager) instead of calling a
// restart itself, which would race those and risk repeating a multi-actor
// restart outage.

const SRC = readFileSync(join(__dirname, '../web/schedule-runner.ts'), 'utf-8')

describe('schedule-runner treats a transiently-down main session as "starting", not "missing"', () => {
  const guardIdx = SRC.indexOf('if (!sessionExistsOnHost(')

  it('the missing-session guard exists', () => {
    expect(guardIdx).toBeGreaterThan(0)
  })

  it('branches on isMainAgent before ever calling startAgentProcess', () => {
    const startIdx = SRC.indexOf('startAgentProcess(agentName)', guardIdx)
    const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
    expect(mainBranchIdx).toBeGreaterThan(guardIdx)
    expect(mainBranchIdx).toBeLessThan(startIdx)
  })

  it('the main-agent branch returns "starting", never "missing"', () => {
    const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
    const startIdx = SRC.indexOf('startAgentProcess(agentName)', guardIdx)
    // Slice up to the (verified-later, non-main) startAgentProcess call
    // rather than the first '}' -- the logger.info(...) call's own object
    // literal closes with a '}' before the branch's actual closing brace.
    const mainBranch = SRC.slice(mainBranchIdx, startIdx)
    expect(mainBranch).toMatch(/return 'starting'/)
    expect(mainBranch).not.toMatch(/return 'missing'/)
  })

  it('documents why the scheduler defers instead of restarting the session itself', () => {
    const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
    const rationale = SRC.slice(guardIdx, mainBranchIdx)
    expect(rationale).toMatch(/service-managed/i)
    expect(rationale).toMatch(/down-cascade|watchdog/i)
    expect(rationale).toMatch(/race/i)
  })

  it('card abb5785b: a missing sched-worker session gets a self-heal attempt before "starting"', () => {
    // Unlike mikrob-channels (service-managed: systemd/watchdog.sh/channel-monitor
    // all already own bringing it back), the dedicated sched-worker session has
    // no such actor -- worker-liveness.ts only logs its death. Without this call,
    // a dead sched-worker would return 'starting' forever with nothing to
    // actually recreate it.
    const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
    const startingIdx = SRC.indexOf("return 'starting'", mainBranchIdx)
    const mainBranch = SRC.slice(mainBranchIdx, startingIdx)
    expect(mainBranch).toMatch(/schedWorkerSessionName\(\)/)
    expect(mainBranch).toMatch(/ensureSchedWorkerSession\(\)/)
    // The self-heal call must be GUARDED by the sched-worker check (not
    // unconditional -- mikrob-channels must never be "recreated" from here,
    // that would race the service manager this test file's other cases cover).
    const sessionCheckIdx = mainBranch.indexOf('schedWorkerSessionName()')
    const healCallIdx = mainBranch.indexOf('ensureSchedWorkerSession()')
    expect(sessionCheckIdx).toBeGreaterThan(-1)
    expect(healCallIdx).toBeGreaterThan(sessionCheckIdx)
  })

  it('a non-main agent with a genuinely missing directory still returns "missing"', () => {
    // The fix must not touch the pre-existing behaviour for real sub-agents:
    // a startAgentProcess failure for them still permanently drops the retry.
    const startIdx = SRC.indexOf('startAgentProcess(agentName)', guardIdx)
    const afterStart = SRC.slice(startIdx, startIdx + 700)
    expect(afterStart).toMatch(/return 'missing'/)
  })

  it('the pending-retry loop only permanently deletes on "fired", never "missing" or "starting"', () => {
    const deleteIdx = SRC.indexOf("if (result === 'fired') {")
    expect(deleteIdx).toBeGreaterThan(0)
    // Just the if-block body (up to its closing brace), not the explanatory
    // comment right after it -- that comment legitimately SAYS "'missing'"
    // while documenting why it no longer deletes.
    const ifBlockEnd = SRC.indexOf('}', deleteIdx)
    const deleteBlock = SRC.slice(deleteIdx, ifBlockEnd)
    expect(deleteBlock).not.toMatch(/'starting'/)
    expect(deleteBlock).not.toMatch(/'missing'/)
    // The never-abandon comment block right after it documents the policy
    // this test is guarding, so a careless revert reads as self-contradictory
    // in the diff, not just a silent test failure.
    expect(SRC.slice(deleteIdx, deleteIdx + 500)).toMatch(/never-abandon|abandonment/i)
  })
})

describe('resolveTaskTarget', () => {
  it('a targetSession override is returned verbatim, host stays local', () => {
    expect(resolveTaskTarget({ targetSession: schedWorkerSessionName() }, MAIN_AGENT_ID)).toEqual({
      session: schedWorkerSessionName(),
      host: null,
    })
  })

  it('the main agent with no override resolves to the main channels session', () => {
    expect(resolveTaskTarget({ targetSession: undefined }, MAIN_AGENT_ID)).toEqual({
      session: MAIN_CHANNELS_SESSION,
      host: null,
    })
  })
})

describe('card abb5785b: sched-worker down-streak falls back to the main agent session', () => {
  const SRC = readFileSync(join(__dirname, '../web/schedule-runner.ts'), 'utf-8')
  const guardIdx = SRC.indexOf('if (!sessionExistsOnHost(')
  const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
  const schedBranchIdx = SRC.indexOf('schedWorkerSessionName()', mainBranchIdx)
  const firstReturnStarting = SRC.indexOf("return 'starting'", schedBranchIdx)
  const schedBranch = SRC.slice(schedBranchIdx, firstReturnStarting)

  beforeEach(() => {
    resetSchedWorkerMissStreak(schedWorkerSessionName())
  })

  it('getSchedWorkerMissStreak/resetSchedWorkerMissStreak: starts at 0 and reset is idempotent', () => {
    expect(getSchedWorkerMissStreak(schedWorkerSessionName())).toBe(0)
    resetSchedWorkerMissStreak(schedWorkerSessionName())
    expect(getSchedWorkerMissStreak(schedWorkerSessionName())).toBe(0)
  })

  it('has a bounded miss threshold before falling back', () => {
    expect(schedBranch).toMatch(/SCHED_WORKER_FALLBACK_AFTER_MISSES/)
    expect(schedBranch).toMatch(/streak > SCHED_WORKER_FALLBACK_AFTER_MISSES/)
  })

  it('the fallback path reassigns to MAIN_CHANNELS_SESSION and falls through (never returns there)', () => {
    const fallbackIdx = schedBranch.indexOf('streak > SCHED_WORKER_FALLBACK_AFTER_MISSES')
    const elseIdx = schedBranch.indexOf('} else {', fallbackIdx)
    const fallbackBlock = schedBranch.slice(fallbackIdx, elseIdx)
    expect(fallbackBlock).toMatch(/session = MAIN_CHANNELS_SESSION/)
    expect(fallbackBlock).toMatch(/host = null/)
    expect(fallbackBlock).not.toMatch(/return 'starting'/)
    expect(fallbackBlock).not.toMatch(/return 'missing'/)
  })

  it('only the sched-worker session escalates to the fallback -- the main channels session keeps deferring', () => {
    // The outer else-arm (session !== schedWorkerSessionName(), i.e. the real
    // mikrob-channels session) must stay the unconditional defer-and-retry
    // this file's earlier tests pin -- no streak counter, no fallback
    // reassignment for mikrob-channels itself.
    const outerElseIdx = SRC.indexOf('} else {', firstReturnStarting)
    const secondReturnStarting = SRC.indexOf("return 'starting'", outerElseIdx)
    const outerElseBlock = SRC.slice(outerElseIdx, secondReturnStarting)
    expect(outerElseBlock).not.toMatch(/SCHED_WORKER_FALLBACK_AFTER_MISSES/)
    expect(outerElseBlock).not.toMatch(/MAIN_CHANNELS_SESSION/)
  })
})
