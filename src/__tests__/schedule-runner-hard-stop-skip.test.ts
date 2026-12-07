import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Contract tests for card 1b3bdc99.
//
// Root cause: no scheduler code path read store/weekly-hard-stop.json. Observed 2026-11-09
// 09:00:16: with the flag active:true (percent 100) and every role agent parked, the cron fire
// of `model-pricing-weekly-check` (agent backend) hit the session-missing branch of
// attemptFireTaskUnguarded and called startAgentProcess('backend') unconditionally -- starting
// a parked agent the hard stop exists to keep down. MikroB stopped the started session by hand.
//
// Fix: the session-missing branch now checks isParkedByHardStop(agentName) (the same predicate
// weekly-hard-stop.ts exports and the kanban new-dev-stop guard already uses) BEFORE calling
// startAgentProcess, and returns a new 'hard-stop' FireOutcome instead of starting the agent.
// The main agent's own branch (isMainAgent) already returns earlier, so this check is never
// reached for the agent rule 7 keeps exempt.

const SRC = readFileSync(join(__dirname, '../web/schedule-runner.ts'), 'utf-8')

describe('schedule-runner does not auto-start a parked agent during the weekly hard stop', () => {
  const guardIdx = SRC.indexOf('if (!sessionExistsOnHost(')
  const startIdx = SRC.indexOf('startAgentProcess(agentName)', guardIdx)

  it('the missing-session guard and the real startAgentProcess(agentName) call site both exist', () => {
    expect(guardIdx).toBeGreaterThan(0)
    expect(startIdx).toBeGreaterThan(guardIdx)
  })

  it('FireOutcome carries the new "hard-stop" state', () => {
    const alias = SRC.slice(SRC.indexOf('type FireOutcome ='))
    expect(alias.slice(0, 250)).toMatch(/'hard-stop'/)
  })

  it('isParkedByHardStop is imported from the real weekly-hard-stop module, not reimplemented', () => {
    // Pins the OPERATION, not a local reimplementation of the exempt-agent check -- a hand-rolled
    // `agentName !== 'mikrob'` would drift from the real exemptAgents list (guards-that-pin-behaviour).
    expect(SRC).toMatch(/import\s*\{\s*isParkedByHardStop\s*\}\s*from\s*['"]\.\.\/costops\/weekly-hard-stop\.js['"]/)
  })

  it('the hard-stop check runs AFTER isMainAgent returns and BEFORE startAgentProcess is ever called', () => {
    const mainBranchIdx = SRC.indexOf('if (isMainAgent)', guardIdx)
    const hardStopIdx = SRC.indexOf('isParkedByHardStop(agentName)', guardIdx)
    expect(mainBranchIdx).toBeGreaterThan(guardIdx)
    expect(hardStopIdx).toBeGreaterThan(mainBranchIdx)
    expect(hardStopIdx).toBeLessThan(startIdx)
  })

  it('the hard-stop branch returns "hard-stop" and never falls through to startAgentProcess', () => {
    const hardStopIdx = SRC.indexOf('isParkedByHardStop(agentName)', guardIdx)
    const block = SRC.slice(hardStopIdx, startIdx)
    expect(block).toMatch(/return 'hard-stop'/)
    // The real auto-start call must stay textually AFTER this branch's return, i.e. not inside it.
    expect(block).not.toMatch(/startAgentProcess\(agentName\)/)
  })

  it('the skip logs one line naming the task and the agent', () => {
    const hardStopIdx = SRC.indexOf('isParkedByHardStop(agentName)', guardIdx)
    const returnIdx = SRC.indexOf("return 'hard-stop'", hardStopIdx)
    const block = SRC.slice(hardStopIdx, returnIdx)
    expect(block).toMatch(/logger\.(info|warn)\(/)
    expect(block).toMatch(/task\.name/)
    expect(block).toMatch(/agentName/)
    expect(block).toMatch(/hard stop/i)
  })

  it('a non-main agent with a genuinely missing session when hard stop is NOT active still auto-starts (pre-existing behaviour untouched)', () => {
    // isParkedByHardStop(agentId) returns false whenever flag.active is false (weekly-hard-stop.ts),
    // so the real startAgentProcess call below it is unreachable-change-free: this just pins that
    // the call site itself still exists, unconditionally reachable past the new guard.
    const startingIdx = SRC.indexOf("return 'starting'", startIdx)
    expect(startingIdx).toBeGreaterThan(startIdx)
  })
})
