// CYBERSEC NO-GO 44500 B-1 (card 2b9a116e round 2): launchWorkerSession in agent-worker.ts is a
// SYNCHRONOUS function that must finish the orphan-tmux reap before its own `tmux new-session`
// call -- the same ordering d4902522 KC4 established for every local launch path. Once
// reapOrphanedLocalTmuxServerBeforeLaunch() (agent-process.ts) became `async`, calling it as a
// bare statement here turned into a floating, un-awaited promise: the new-session call no longer
// waited for the reap, so an orphaned server on the shared default socket could race the new one
// instead of being cleared first (measured by cybersec: new-session returned ~11-12ms after the
// call, about 1.4s BEFORE the reap actually finished).
//
// The fix is a dedicated SYNC twin, reapOrphanedLocalTmuxServerBeforeLaunchSync(), used only by
// this one synchronous caller -- same body the original function had before card 2b9a116e. This
// guard pins two things a plain "it compiles" check would miss: (1) the call site actually uses
// the sync twin, not the async one left unawaited, and (2) the reap call still precedes the
// new-session call in source order (a correct-looking call in the wrong place is still the bug).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const AGENT_WORKER = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'agent-worker.ts')

/** Source minus `//` comment lines: a comment describing/justifying a call is not the call. */
function code(): string {
  const src = readFileSync(AGENT_WORKER, 'utf-8')
  expect(src.length, 'agent-worker.ts read empty -- every assertion below would be vacuous').toBeGreaterThan(1000)
  return src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n')
}

function launchWorkerSessionBody(): string {
  const src = code()
  const start = src.indexOf('function launchWorkerSession(ctx: WorkerCtx, decision: WorkerModelDecision): void {')
  expect(start, 'launchWorkerSession not found in agent-worker.ts').toBeGreaterThan(-1)
  const end = src.indexOf('\n/**', start)
  expect(end, 'end of launchWorkerSession (next doc comment) not found').toBeGreaterThan(start)
  return src.slice(start, end)
}

describe('agent-worker.ts launchWorkerSession reaps before new-session (card 2b9a116e, CYBERSEC NO-GO 44500 B-1)', () => {
  it('calls the SYNC reap twin, not the async one left unawaited', () => {
    const body = launchWorkerSessionBody()
    expect(body, 'launchWorkerSession must call the sync reap twin').toMatch(/\breapOrphanedLocalTmuxServerBeforeLaunchSync\(/)
    // Inversion, not enumeration: forbid the BARE async-named call anywhere in this body, since
    // that bare regex also matches as a substring of the Sync/Async twins -- strip those first,
    // so what remains can only be a genuine bare (floating-promise) call.
    const withoutLongNames = body
      .replace(/reapOrphanedLocalTmuxServerBeforeLaunchSync/g, '')
      .replace(/reapOrphanedLocalTmuxServerBeforeLaunchAsync/g, '')
    expect(
      withoutLongNames,
      'launchWorkerSession must not call the plain async reapOrphanedLocalTmuxServerBeforeLaunch -- ' +
        'this function is synchronous and that call would be an unawaited floating promise',
    ).not.toMatch(/\breapOrphanedLocalTmuxServerBeforeLaunch\(/)
  })

  it('reaps BEFORE the new-session call, not after', () => {
    const body = launchWorkerSessionBody()
    const reapIdx = body.search(/\breapOrphanedLocalTmuxServerBeforeLaunchSync\(/)
    const newSessionIdx = body.search(/execFileSync\(tmuxBin\(\),\s*\['new-session'/)
    expect(reapIdx, 'reap call not found').toBeGreaterThan(-1)
    expect(newSessionIdx, 'new-session call not found').toBeGreaterThan(-1)
    expect(reapIdx, 'the reap must run before new-session, same ordering d4902522 KC4 requires').toBeLessThan(newSessionIdx)
  })
})
