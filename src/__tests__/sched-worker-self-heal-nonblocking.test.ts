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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpHome = mkdtempSync(join(tmpdir(), 'sched-worker-self-heal-test-'))
process.env.MARVEEN_SCHED_WORKER_DIR = tmpHome
process.env.MARVEEN_SCHED_WORKER_SESSION = 'test-sched-worker-self-heal'
// This fork's workerStartAllowed() also refuses a second-instance checkout (a worktree or a
// temp-dir clone, card e30b6a0a merge finding) -- the fleet-test tree this suite actually runs
// in (store/fleet-test.sh) IS such a checkout, so without the opt-in every call below would be
// refused before reaching execFile, regardless of WEB_ONLY. The dedicated WEB_ONLY=true test
// below still sees a refusal: shouldRunBackgroundServices checks webOnly first.
process.env.MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES = '1'

const h = vi.hoisted(() => ({
  execFileCalls: [] as { file: string; args: string[] }[],
  launchDelayMs: 40,
  failNextNewSession: false,
}))

vi.mock('node:child_process', async (orig) => ({
  ...(await orig() as object),
  execFile: vi.fn((file: string, args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
    h.execFileCalls.push({ file, args })
    if (args.includes('new-session') && h.failNextNewSession) {
      h.failNextNewSession = false
      setTimeout(() => cb(new Error('tmux: no server running on socket')), h.launchDelayMs)
      return
    }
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

function launchArgOf(call: { args: string[] }): string {
  return call.args[call.args.length - 1]
}

describe('sched-worker self-heal is non-blocking (card abb5785b, guard 92e2bb1b)', () => {
  beforeEach(() => {
    h.execFileCalls.length = 0
  })

  it('returns to the tick before the async relaunch finishes', async () => {
    ensureSchedWorkerSession()
    // Structural, not wall-clock (card 5ab9ec57, Fix-Direction): the relaunch
    // reaches 'new-session' only after an `await` on the reap step, whose
    // mocked execFile call resolves on a setTimeout macrotask. A macrotask
    // callback cannot run before the current synchronous turn finishes, so
    // this holds regardless of host load -- unlike a wall-clock margin, which
    // a loaded CPU can blow through even with zero actual blocking.
    expect(h.execFileCalls.some((c) => c.args.includes('new-session'))).toBe(false)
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

  // CYBERSEC NO-GO 43593 F-1: the async twin's launch string had silently
  // dropped DISABLE_AUTOUPDATER (and the other two clauses, though those
  // happened to still be present). Captures the real string handed to the
  // mocked tmux new-session call and pins all three.
  it('the launch string carries the auto-updater, agent-view and root-sandbox clauses', async () => {
    ensureSchedWorkerSession()
    await schedWorkerSelfHealInFlightForTest()
    const newSessionCall = h.execFileCalls.find((c) => c.args.includes('new-session'))
    expect(newSessionCall).toBeDefined()
    const launch = launchArgOf(newSessionCall!)
    expect(launch).toContain('export DISABLE_AUTOUPDATER=1')
    expect(launch).toContain('export CLAUDE_CODE_DISABLE_AGENT_VIEW=1')
    expect(launch).toContain('{ [ "$(id -u)" != 0 ] || export IS_SANDBOX=1; }')
  })

  // CYBERSEC NO-GO 43593 F-1/F-3 (WEB_ONLY gate, mutant M7): WEB_ONLY=true must
  // refuse the self-heal launch exactly like every other startWorkerSessionFor
  // caller -- no tmux call, no config-dir write (the mock never ran ensureWorkerCwd
  // either, since execFile is the only side effect this suite can observe directly,
  // but a reached launch would show up as a new-session call here).
  it('WEB_ONLY=true refuses the self-heal launch: no execFile call at all', async () => {
    process.env.WEB_ONLY = 'true'
    try {
      ensureSchedWorkerSession()
      await schedWorkerSelfHealInFlightForTest()
      expect(h.execFileCalls.length).toBe(0)
    } finally {
      delete process.env.WEB_ONLY
    }
  })

  // CYBERSEC NO-GO 43593 F-2: the scheduler-tick-nonblocking guard only sees
  // whatever schedule-runner.ts imports directly (sched-worker-launcher.ts),
  // so it cannot see this file's own async chain at all. This pins the same
  // property directly, by source text, the way worker-model-cli-gate pins
  // startWorkerSessionFor. Accepted bounded residuals (reviewed, not caught by
  // this literal scan since they live in imported functions, not inline here):
  // sessionExistsOnHost's tmux list-sessions probe (capped 3s, agent-process.ts)
  // and tryResolveFromPath's `which claude` lookup (platform.ts) -- both run
  // once, before the chain's first await, same stance as agent-process.ts's own
  // pinned exception in the tick-path guard.
  it('the async self-heal chain has no synchronous child_process literal', async () => {
    const SRC = readFileSync(join(__dirname, '..', 'web', 'agent-worker.ts'), 'utf-8')
    const start = SRC.indexOf('async function reapOrphanedLocalTmuxServerBeforeLaunchAsync')
    const end = SRC.indexOf('function logWorkerClaudeVersion(ctx: WorkerCtx): void {')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const chain = SRC.slice(start, end)
    for (const api of ['execFileSync', 'execSync', 'spawnSync']) {
      expect(chain, `the async self-heal chain must not call ${api}`).not.toMatch(new RegExp(`\\b${api}\\(`))
    }
  })

  // CYBERSEC NO-GO 43593 F-4 (mutant M10): a failed relaunch must release the
  // latch so the NEXT tick gets its own attempt, instead of being silently
  // stuck behind a promise that already rejected.
  it('a failing launch releases the latch so the next call retries', async () => {
    h.failNextNewSession = true
    ensureSchedWorkerSession()
    const first = schedWorkerSelfHealInFlightForTest()
    await first
    expect(schedWorkerSelfHealInFlightForTest()).toBeNull()
    ensureSchedWorkerSession()
    const second = schedWorkerSelfHealInFlightForTest()
    expect(second).not.toBeNull()
    expect(second).not.toBe(first)
    await second
    const newSessionCalls = h.execFileCalls.filter((c) => c.args.includes('new-session'))
    expect(newSessionCalls.length).toBe(2)
  })
})
