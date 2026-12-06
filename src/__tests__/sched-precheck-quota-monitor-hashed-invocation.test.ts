import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { runPreCheckAsync } from '../web/schedule-runner.js'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'

// card ff7e2f96: quota-monitor's precheck is a store/ script (not under scripts/), so the
// runner's registry treats it as a verified, HASHED precheck and runs it via
// `bash -c <bytes> <path>` (preCheckInvocation, schedule-runner.ts). In that invocation form
// $0 is the script path but BASH_SOURCE is empty (documented right there in the comment).
// The script used `${BASH_SOURCE[0]}` to find its own directory (to source
// session-limit-pattern.sh); under `set -u` that is an unbound-variable error, which cascades
// to `cd: null directory` and the script exiting non-zero (measured: status 127 in
// store/dashboard.log, every ~15 min tick all day on 2026-12-05, not just after boot). A
// non-zero exit makes runPreCheckAsync fail open with NO prefix -- the LLM fires with nothing
// to act on and no marker explaining why, which is exactly the symptom MikroB measured.
const SCRIPT_PATH = join(__dirname, '../../store/sched-precheck-quota-monitor.sh')

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    name: 'quota-monitor',
    description: 'test',
    prompt: 'Do something.',
    schedule: '*/15 * * * *',
    agent: 'mikrob',
    enabled: true,
    createdAt: 0,
    type: 'heartbeat',
    preCheck: SCRIPT_PATH,
    ...overrides,
  }
}

describe('sched-precheck-quota-monitor.sh via the hashed bash -c invocation (card ff7e2f96)', () => {
  it('skips (SKIP, exit 0) when run the way production actually runs it, not just bash <path>', async () => {
    const bytes = readFileSync(SCRIPT_PATH)
    const preCheckSha256 = createHash('sha256').update(bytes).digest('hex')
    const task = makeTask({ preCheckSha256, contentHash: 'irrelevant-for-this-test' })

    const result = await runPreCheckAsync(task)

    // Before the fix: the script dies on `${BASH_SOURCE[0]}: unbound variable` inside the
    // `bash -c` form, exits 127, and runPreCheckAsync fails open with skip=false/no prefix --
    // indistinguishable from "genuinely nothing to do" to anyone reading the result.
    expect(result.skip).toBe(true)
    expect(result.prefix).toBeUndefined()
  })
})
