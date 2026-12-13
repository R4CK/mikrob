// Card 873c48df: agent-process.ts spawned a process just to wait.
//
// `execSync('sleep 3')` after a tmux kill-session in startAgentProcess, and `execSync('sleep 2')`
// in stopAgentProcess. Both are reachable from POST /api/agents/<name>/start|stop, and both are
// SYNCHRONOUS, so a single inbound request froze the whole event loop -- every other request
// included -- for two to three seconds. It is the same shape card 89d0bfde removed from
// routes/agents.ts, in the module that drives every agent start, stop and restart.
//
// This lives in its own file rather than in scheduler-tick-nonblocking.test.ts on purpose: that
// suite's file lists are being reworked on another branch (card 095edfec), and a second edit to the
// same block would collide for no benefit. The rule below is independent of those lists.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const AGENT_PROCESS = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'agent-process.ts')

/** Source minus `//` comment lines: a comment describing the removed call is not a call. */
function code(): string {
  const src = readFileSync(AGENT_PROCESS, 'utf-8')
  expect(src.length, 'agent-process.ts read empty -- every assertion below would be vacuous').toBeGreaterThan(1000)
  return src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n')
}

describe('agent-process.ts never spawns a process just to wait (card 873c48df)', () => {
  it('has no `sleep N` child anywhere', () => {
    expect(
      code(),
      'a spawned `sleep` blocks the event loop for its full duration and does what a timer does for free. ' +
        'Use the module\'s own `delay(ms)` helper and await it.',
    ).not.toMatch(/['"`]sleep \d/)
  })

  it('the two settle waits are awaited timers, not children', () => {
    const src = code()
    // Both call sites follow a kill-session; the point is that the wait yields to the loop.
    expect(src).toMatch(/await delay\(3000\)/)
    expect(src).toMatch(/await delay\(2000\)/)
  })

  it('start/stop/restart are awaitable, so a caller can await instead of blocking', () => {
    const src = code()
    // Card 74ba7c78 split each entry point into a `export function X(): Promise<...>` wrapper that
    // takes the per-agent in-flight guard, plus the async `XUnlocked` that does the work. The
    // property this test protects is unchanged -- the caller gets a promise, not a frozen loop --
    // so it is asserted on the shape that now carries it rather than on the old keyword.
    for (const fn of ['startAgentProcess', 'stopAgentProcess', 'restartAgentProcess']) {
      expect(src, `${fn} must return a Promise`).toMatch(new RegExp(`export function ${fn}\\(`))
      expect(src, `${fn}'s work must still be async`).toMatch(new RegExp(`async function ${fn}Unlocked\\(`))
    }
    expect(src).toMatch(/Promise<\{ ok: boolean; pid\?: number; error\?: string \}>/)
  })

  // The four REMAINING sync calls -- runTmux, captureTmux and two liveness probes -- are bounded
  // tmux/ssh commands with explicit timeouts, behind two wrappers with 33 internal call sites and
  // 21 external synchronous consumers (isAgentRunning alone has 21). Converting them is an
  // architectural change, not this card, so the count is PINNED: it may not grow silently, and
  // when it shrinks this number has to come down with it.
  //
  // FIFTH call, justified (card #1904, Köteg 18/13b2648e): gitToplevelFor()'s bounded (3s
  // timeout, no shell) `git rev-parse --show-toplevel`, reached only through
  // installRootTrustKey(), which memoizes by root in installRootTrustCache -- the synchronous
  // cost is paid AT MOST ONCE per process per root, not per agent start/request, unlike the four
  // reviewed tmux/ssh calls this pin already covers.
  //
  // SIXTH call, justified (Koteg 26, upstream #2196, REMOTESAWTURN1022):
  // readRemoteTranscriptMtime()'s default `exec` dependency (overridable, so tests never hit the
  // real call) runs the existing bounded ssh path, same shape as the four tmux/ssh wrappers and
  // probes above -- a scheduled remote agent's round, read from its transcript mtime over ssh,
  // with a 3s timeout and no shell. Any failure (host unreachable, timeout, garbage output)
  // returns null and never throws.
  //
  // SEVENTH call, justified (upstream #2369, dashboard list-sessions/list-panes batching):
  // captureTmux()'s cached branch for `list-sessions` (tmuxBatch) is the SAME execFileSync
  // wrapper and the SAME tmux/ssh call type the first reviewed call already covers -- one more
  // call SITE of an already-reviewed operation, not a new kind of synchronous child, added so a
  // single dashboard request issues `list-sessions` once instead of once per agent.
  //
  // card d4902522's reapOrphanedLocalTmuxServerBeforeLaunch() USED to be the sixth reviewed call
  // here (channels.sh --reap-orphaned-tmux-servers via execFileSync). Card 2b9a116e (CYBERED GO
  // 27460 follow-up 2) moved it to a promisified, awaited execFile -- it no longer matches this
  // regex, and the count briefly dropped from 8 to 7.
  //
  // EIGHTH call, justified (CYBERSEC NO-GO 44500 B-1, card 2b9a116e round 2):
  // reapOrphanedLocalTmuxServerBeforeLaunchSync() -- a dedicated sync twin of the function above,
  // for agent-worker.ts's launchWorkerSession. That caller is itself synchronous (it already
  // blocks on its own execFileSync `tmux new-session` right after), and making the reap
  // unconditionally async turned that one call site into an unawaited floating promise, breaking
  // the reap-before-new-session ordering d4902522 KC4 requires. The sync twin's body is the exact
  // one this function had before this card: same bounded timeout, same no-op-for-remote
  // behaviour, so the count returns to 8.
  it('the remaining synchronous children stay at the reviewed count', () => {
    const matches = code().match(/\b(?:spawnSync|execSync|execFileSync)\(/g) ?? []
    expect(
      matches.length,
      'agent-process.ts changed its number of synchronous child calls. Eight are reviewed (five tmux/ssh ' +
        'wrappers and probes, the once-per-process-per-root memoized git toplevel lookup, the ' +
        'remote-transcript-mtime ssh read, and the agent-worker.ts sync-launch reap twin); a NINTH needs ' +
        'justification, and a smaller number means this pin is stale.',
    ).toBe(8)
  })
})
