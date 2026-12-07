/**
 * Card abb5785b (Fix-Direction, MikroB 29388/29401): ensureSchedWorkerSession()
 * is called directly from the SCHEDULER TICK's own fire path
 * (schedule-runner.ts attemptFireTaskUnguarded), so unlike every other
 * startWorkerSessionFor caller (all worker-message-driven, never on a live
 * timer) it must never run the relaunch's child-process chain synchronously --
 * that is exactly what the scheduler-tick-nonblocking guard (card 92e2bb1b)
 * checks for. This pins the behaviour: the fire path returns before the
 * self-heal's relaunch finishes, and overlapping ticks share one in-flight
 * launch instead of racing to create the session twice.
 *
 * All host-touching steps (tmux, the claude binary, real ~/.claude) are
 * mocked -- this is a unit test of the non-blocking/single-flight shape, not
 * an integration test of the real launch.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpHome = mkdtempSync(join(tmpdir(), 'sched-worker-self-heal-test-'))
process.env.MARVEEN_SCHED_WORKER_DIR = tmpHome
process.env.MARVEEN_SCHED_WORKER_SESSION = 'test-sched-worker-self-heal'

const h = vi.hoisted(() => ({
  execFileCalls: [] as { file: string; args: string[] }[],
  launchDelayMs: 40,
}))

vi.mock('node:child_process', async (orig) => ({
  ...(await orig() as object),
  execFile: vi.fn((file: string, args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
    h.execFileCalls.push({ file, args })
    setTimeout(() => cb(null, { stdout: args.includes('--version') ? '2.0.0 (Claude Code)' : '', stderr: '' }), h.launchDelayMs)
  }),
}))

vi.mock('node:os', async (orig) => ({
  ...(await orig() as object),
  homedir: () => tmpHome,
}))

vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig() as object),
  sessionExistsOnHost: vi.fn(() => false),
}))

vi.mock('../web/claude-credentials.js', async (orig) => ({
  ...(await orig() as object),
  readClaudeCodeOauthJson: vi.fn(() => null),
}))

const { ensureSchedWorkerSession, schedWorkerSelfHealInFlightForTest } = await import('../web/agent-worker.js')

afterAll(() => {
  rmSync(tmpHome, { recursive: true, force: true })
})

describe('sched-worker self-heal is non-blocking (card abb5785b, guard 92e2bb1b)', () => {
  beforeEach(() => {
    h.execFileCalls.length = 0
  })

  it('returns to the tick before the async relaunch finishes', async () => {
    const before = Date.now()
    ensureSchedWorkerSession()
    const elapsed = Date.now() - before
    // The relaunch chain (reap + tmux new-session + version probe) is mocked
    // to take launchDelayMs PER call -- a synchronous block on it would make
    // elapsed close to or exceed launchDelayMs by the time control returns
    // here. A non-blocking fire-and-forget call returns in well under that.
    expect(elapsed).toBeLessThan(h.launchDelayMs)
    const inFlight = schedWorkerSelfHealInFlightForTest()
    expect(inFlight).not.toBeNull()
    await inFlight
    expect(h.execFileCalls.some((c) => c.args.includes('new-session'))).toBe(true)
  })

  it('shares a single in-flight launch across overlapping calls', async () => {
    ensureSchedWorkerSession()
    const first = schedWorkerSelfHealInFlightForTest()
    ensureSchedWorkerSession()
    const second = schedWorkerSelfHealInFlightForTest()
    expect(second).toBe(first)
    await first
    const newSessionCalls = h.execFileCalls.filter((c) => c.args.includes('new-session'))
    expect(newSessionCalls.length).toBe(1)
  })
})
