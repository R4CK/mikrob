// Per-session async mutex for the pane delivery path.
//
// DELIVLOCK805: two writers streaming a chunked `send-keys -l` message into the
// SAME tmux pane interleave their chunks (proven reproduction: writer B's text
// landed inside writer A's `[Uzenet @marveen-tol]:` frame, and the two messages
// coalesced into one submitted line). Foreign text inside a trusted-sender
// frame is a prompt-injection surface, so the delivery path must be mutually
// exclusive per pane.
//
// SCOPE (measured, do not overstate): an in-process mutex serializes only the
// writers that ACQUIRE it. Same-process is NOT the same as serialized. As of
// this change EXACTLY TWO call sites take the lock (grep -rln withSessionSendLock
// src -> agent-process.ts, channel-monitor.ts): sendPromptToSession's emit span
// (so every caller that delivers through it -- message-router, schedule-runner,
// inbox-nudge-watcher, channel-monitor delivery, context-guard-runner, the
// stuck-input re-inject, agent-worker dispatch, routes/agents /login -- is
// serialized against every other), and channel-monitor's recover-mode
// clear+re-inject. The dashboard singleton (O_EXCL pidfile, index.ts) is what
// makes an in-process mutex sufficient FOR THOSE; no file lock is needed there.
//
// STILL UNGUARDED -- RE-MEASURED 2026-09-13 (card 1d421873), because this list had gone stale in
// the dangerous direction: it named writers as unguarded that have since been brought under the
// lane, and a reader trusting it would re-fix work already done or mis-scope a security review.
// What the tree actually says today, with the line evidence:
//   COVERED NOW (was listed here, no longer true):
//     channel-mcp-reconnect.ts  -- lane taken at attemptChannelMcpReconnect, released after the
//                                  last dismissMcpMenu; every send-keys in that span is inside it.
//     channel-plugin-unlock.ts  -- lane taken in runUnlockProbe before sendUnlockKeystrokes.
//     agent-worker.ts's /clear  -- clearWorkerContext runs INSIDE withSessionSendLock.
//     reauth-healer.ts          -- acquires fail-closed and logs the skip instead of writing.
//     scheduleIdentitySetup     -- the identity /rename, IDENTLANE910 (see below).
//   STILL UNGUARDED, deliberately or otherwise:
//     routes/agent-terminal.ts  -- operator keystrokes from the dashboard terminal. A human at a
//                                  keyboard is not a competing automated writer; out of scope.
//     agent-worker.ts's selfHealWorkerOnce Escape -- NOT verified either way by this pass. Said
//                                  out loud rather than assumed: an unchecked writer listed as
//                                  covered is exactly the failure this block just had.
// Also NOT covered:
// the channel plugin's own in-band delivery -- a separate bun poller process
// that injects channel text through the plugin runtime and never calls
// sendPromptToSession, so no in-process lock can reach it (a cross-process file
// lock would be a separate change). A reader must not assume the pane is fully
// serialized: it is serialized for the two acquirers above, no more.
//
// IDENTLANE910 (card 1d421873). scheduleIdentitySetup's `/rename` was the writer a security review
// named explicitly: it typed into the pane with a bare runTmux(send-keys) on a fire-and-forget
// timer, and upstream measured it splicing into the MIDDLE of a chunk-pasted prompt. It is under
// the lane now -- but the fix arrived as upstream db4e4723 + ad76037f and landed here in merge
// b92a5b66 on 2026-09-12, with nothing in this fork's suite asserting it. A fix that arrives in a
// merge can leave in one, so identity-rename-under-send-lane.test.ts now pins the behaviour:
// nothing is written while the lane is held, the rename waits its turn rather than skipping, and a
// positive control proves a broken acquire cannot pass as "safely deferred".
//
// CRON-SHELL WRITERS (card 7560bb6a). A whole class no in-process lock can ever
// reach, because they are separate processes started by cron. This is not
// theoretical: store/fleet-nudger.sh sent `-l <text>`, slept a full SECOND, then
// sent Enter into an `agent-*` pane, and its self-advance reminder spliced itself
// into the MIDDLE of inter-agent message 8701. Foreign text inside a
// trusted-sender frame is a prompt-injection surface. That one now delivers
// through POST /api/messages, i.e. through this lock.
//
// The rest of the class, measured 2026-08-07 -- NOT five equivalent offenders,
// which is why each is listed with what it actually sends:
//
//   store/context-compact-monitor.sh      FIXED (card 9cfed589). It could not take the
//       /api/messages route the nudger used: a slash command must be typed into the
//       pane as the first thing an idle input sees, and a message wrapped with the
//       trusted-peer "[Uzenet @X-tol ...]" prefix would arrive as prose, not as the
//       command. Instead: POST /api/agents/:name/compact, a new route that calls
//       sendPromptToSession directly -- through THIS lock -- with a literal
//       unwrapped '/compact', the same way /api/agents/:name/auth/init already sends
//       a literal '/login'.
//   store/quota-resume.sh:33              agent-* pane, `Escape` ONLY -- no text.
//       It can interrupt a modal mid-delivery but cannot splice content into a
//       message frame. Lower severity, different failure mode; still unserialized.
//   store/weekly-usage-panel-read.sh      targets the DEDICATED `mikrob-usage-probe`
//   store/weekly-usage-relogin.sh         pane, not an agent session, so it does not
//       contend with delivery at all. relogin takes the pane from
//       $USAGE_PROBE_PANE, so pointing that at an agent session would put it back
//       in this class.
//   store/weekly-usage-probe.sh           writes NOTHING; its only match is a comment.
// Since then, brought under the lane one by one (each with a fail-closed
// acquire -- see pane-writers-under-send-lock.test.ts for the per-writer
// contract): channel-mcp-reconnect, channel-plugin-unlock, reauth-healer,
// agent-worker's /clear, the pre-emit modal dismissals (#895), the identity
// /rename (IDENTLANE910, #1272), and the two not-ready-path janitors --
// clearStaleParkedInput and clearFeedbackModalAndRecheck (PANEWRITERS910).
// Still uncovered: routes/agent-terminal.ts (operator-driven keystrokes) and
// the cross-process channel-plugin delivery above.

const delay = (ms: number): Promise<void> => new Promise(res => setTimeout(res, ms))

// Default fail-open budget: how long a `deliver` caller waits for a busy lane
// before writing WITHOUT the lock. Sized well above a normal chunked delivery
// (a long message is seconds) so fail-open only trips on a genuinely stuck
// holder, never on ordinary queueing. What one sendPromptToSession call can hold
// the lane for: its echo and settle waits together are capped at
// PRE_ENTER_WAIT_BUDGET_MS (35 s, #2144), plus the retry loop's polls and
// placeholder clears, plus its TYPING time. Typing is NOT bounded (it predates
// #2135): about 30 ms plus one tmux call per 80 characters, once per send and
// per clear-and-resend, so a long prompt on a slow or remote pane can still
// hold the lane past this budget. A writer queued behind several holders can
// also run out of it: the budget counts from when the writer joins the queue.
export const DEFAULT_DELIVER_WAIT_BUDGET_MS = 60_000

interface Lane {
  busy: boolean
  // FIFO waiters; each resolver, when called, hands lane ownership to that waiter.
  queue: Array<() => void>
}

const lanes = new Map<string, Lane>()

function keyFor(session: string, host: string | null): string {
  return `${host ?? 'local'}::${session}`
}

function laneFor(key: string): Lane {
  let lane = lanes.get(key)
  if (!lane) {
    lane = { busy: false, queue: [] }
    lanes.set(key, lane)
  }
  return lane
}

// Hand the lane to the next waiter, or mark it free. Ownership stays "busy"
// while it passes from one holder to the next so no third caller can slip in.
function handOff(lane: Lane): void {
  const next = lane.queue.shift()
  if (next) next()
  else lane.busy = false
}

// 'held' is handled by the caller (sendPromptToSession) as "already inside the
// lane, emit directly" -- it never reaches withSessionSendLock. It lives in the
// union so callers can thread it through the same opts.lockMode field.
export type SendLockMode = 'deliver' | 'recover' | 'held'

export interface SendLockResult<T> {
  // false only in `recover` mode when the lane was busy and we skipped.
  ran: boolean
  // true in `deliver` mode when the wait budget elapsed and we ran WITHOUT the
  // lock (fail-open). The delivery still happened; the caller should log it.
  failedOpen?: boolean
  value?: T
}

export interface WithSessionSendLockOpts {
  waitBudgetMs?: number
  // Injectable for deterministic tests; defaults to real setTimeout.
  sleep?: (ms: number) => Promise<void>
}

/**
 * Run `fn` as the sole writer to `session`'s pane.
 *
 * mode 'deliver' (fail-OPEN): normal message delivery. Wait for the lane, but
 *   if the wait exceeds the budget, log-and-run WITHOUT the lock. A stuck
 *   holder must never silence the whole fleet -- a rare re-interleave is the
 *   cheaper failure than a wedged delivery path. `failedOpen:true` marks it.
 *
 * mode 'recover' (fail-CLOSED): input-box-mutating self-healing (clear buffer,
 *   blind Enter, unwedge, re-inject). If the lane is busy, DO NOT run -- return
 *   `{ran:false}`. Acting during a live delivery could submit or clear the
 *   wrong thing, so try once and skip; the caller logs the skip (a skip nobody
 *   logs is not a skip).
 */
export async function withSessionSendLock<T>(
  session: string,
  host: string | null,
  mode: SendLockMode,
  fn: () => Promise<T>,
  opts: WithSessionSendLockOpts = {},
): Promise<SendLockResult<T>> {
  const lane = laneFor(keyFor(session, host))
  const sleep = opts.sleep ?? delay

  // Free lane: take it immediately (both modes).
  if (!lane.busy) {
    lane.busy = true
    try {
      return { ran: true, value: await fn() }
    } finally {
      handOff(lane)
    }
  }

  // Busy lane.
  if (mode === 'recover') {
    return { ran: false }
  }

  // deliver + busy: queue, but bound the wait so a stuck holder cannot wedge us.
  let acquired = false
  let resolver!: () => void
  const waiter = new Promise<void>(res => {
    resolver = () => { acquired = true; res() }
    lane.queue.push(resolver)
  })
  const timedOut = await Promise.race([
    waiter.then(() => false),
    sleep(opts.waitBudgetMs ?? DEFAULT_DELIVER_WAIT_BUDGET_MS).then(() => true),
  ])

  if (timedOut && !acquired) {
    // Fail open: pull our still-pending waiter out of the queue so a later
    // handOff does not resolve a phantom holder, then run WITHOUT the lock.
    const idx = lane.queue.indexOf(resolver)
    if (idx !== -1) lane.queue.splice(idx, 1)
    return { ran: true, failedOpen: true, value: await fn() }
  }

  // Acquired within budget: we now own the lane.
  try {
    return { ran: true, value: await fn() }
  } finally {
    handOff(lane)
  }
}

// PANEWRITERS805: synchronous recover-mode acquire for the LEGACY SYNC writers
// (the /mcp reconnect + plugin-unlock healers and the worker /clear are
// execFileSync keystroke sequences that cannot await). Same fail-closed
// contract as mode 'recover': a busy lane returns null and the caller MUST
// skip-and-log, never write anyway. On success the returned release fn frees
// the lane; it is idempotent so a finally block cannot double-hand-off.
export function tryAcquireSessionSendLane(session: string, host: string | null): (() => void) | null {
  const lane = laneFor(keyFor(session, host))
  if (lane.busy) return null
  lane.busy = true
  let released = false
  return () => {
    if (released) return
    released = true
    handOff(lane)
  }
}

// Test-only: reset lane state between cases.
export function __resetSessionSendLocks(): void {
  lanes.clear()
}
