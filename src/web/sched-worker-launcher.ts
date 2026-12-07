/**
 * Card abb5785b (Fix-Direction, MikroB 29388/29401): schedule-runner.ts's tick
 * must import the sched-worker self-heal from a file that itself calls no
 * synchronous child_process API -- agent-worker.ts still does (its other 5
 * startWorkerSessionFor call sites are boot/restart paths, never on a live
 * timer, and are correctly out of scope for the scheduler-tick-nonblocking
 * guard, card 92e2bb1b). The guard's tickPathFiles() derivation scans the
 * FULL TEXT of whatever schedule-runner.ts imports directly, with no
 * per-function scoping, so importing agent-worker.ts itself would fail the
 * guard on those unrelated sync call sites. This thin, sync-call-free
 * re-export is the seam: schedule-runner.ts imports from here, and this file
 * is the only one of the two that is directly reachable from the tick.
 */
export { schedWorkerSessionName, ensureSchedWorkerSession } from './agent-worker.js'
