#!/bin/bash
# Gemini Ghost runner (card 612058c2).
#
# WHY THIS EXISTS: the cf757409 Gemini-fallback pipeline (route decision -> card ordering ->
# local-LLM draft -> Gemini first-pass review, store/run-gemini-fallback.sh + dist/gemini-
# orchestrator*.js) is only ever DRIVEN by MikroB's own heartbeat/scheduled-task prompts -- and a
# scheduled-task prompt lands in MikroB's tmux pane, which does nothing while MikroB itself is
# frozen on the Claude usage limit (quota-bridge.py's Ghost mode). During a session-level quota
# outage nothing else alive drives that pipeline at all. This script is that driver: started by
# quota-bridge.py's outage_loop() the moment an outage is confirmed, killed the moment recovery is
# detected. It builds NOTHING new -- every step below is an EXISTING entry point, called exactly
# as MikroB's own heartbeat would call it.
#
# HOURLY CAP, CALL-LEVEL NOT TICK-LEVEL (card 612058c2 delta-gate, WhiteHat2 NO-GO H1 @c5e5ec28):
# this script used to count its own TICKS against scripts/seged-hivo.py's shared log and skip a
# tick once 5/hour had run. That was wrong on measurement: a single tick's dist/gemini-
# orchestrator-draft-review.js step reviews EVERY eligible card carrying a draft in one pass (live
# DB measured ~160 MikroB-project cards), each review a REAL Gemini network call -- "5 ticks/hour"
# did not bound "5 real calls/hour" at all. The cap now lives INSIDE the pipeline itself
# (src/gemini-ghost-budget.ts's reserveGhostCallSlot(), called by gemini-orchestrator.ts's ranking
# call and gemini-orchestrator-draft-review.ts's per-card review call, right before each real
# network call) against the SAME shared counter store/gemini-agy-call.sh uses -- not a second one.
# This script therefore runs every tick unconditionally; the pipeline itself decides, call by
# call, whether the shared budget still has room.
set -euo pipefail
ROOT="${MARVEEN_ROOT:-/home/neon/marveen}"
STORE="$ROOT/store"
TICK_INTERVAL_S="${GEMINI_GHOST_TICK_INTERVAL_S:-300}"
LOG="$STORE/gemini-ghost-runner.log"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$LOG"; }

# MUTUAL EXCLUSION (card 5cb861e6, daytime-mode phase c7abdf57): this script is now called from
# TWO independent drivers -- quota-bridge.py's continuous loop below, AND the new daytime-mode
# dispatcher (store/gemini-day-draft-tick.sh) calling `--once` on its own random-tick timer. The
# card's own constraint ("ne fusson parhuzamosan a quota-bridge Ghost runnerrel") means both must
# share ONE lock, and putting it here -- the single file both drivers already call through -- is
# the natural shared choke point, rather than inventing a second lock either driver would have to
# know about. Non-blocking: a tick that cannot get the lock SKIPS (logs and returns), it does not
# queue up and wait, because the next random/scheduled tick is only minutes away either way.
GHOST_RUNNER_LOCK="${GEMINI_GHOST_RUNNER_LOCK:-$STORE/gemini-ghost-runner.lock}"

# STOP-FILE (card 7f112c2f, H1 Cybersec NO-GO @f859c361b): quota-bridge.py's outage_loop() writes
# this instead of SIGTERM-ing the process group outright on switch-back, specifically so an
# in-flight tick (its own in-flight local-llm.sh draft, under the GPU lock) always gets to finish --
# the check below only runs BETWEEN ticks, never mid-tick. Without this, the superseded fallback
# either killed a draft seconds from finishing, or (if it waited instead) could leave this loop
# running forever with no parent able to stop it once the wait timed out.
GHOST_RUNNER_STOP_FILE="${GEMINI_GHOST_RUNNER_STOP_FILE:-$STORE/gemini-ghost-runner.stop}"

# Card 5a12a502 (Peti 15453, daytime mode): tells gemini-orchestrator.js (and, by the same
# mechanism, any future orchestrator*.js step) which driver started this tick -- 'daytime' only
# for the --once branch below (the ONLY caller that ever passes --once; quota-bridge.py's
# start_ghost_runner() always starts the continuous loop with no args). Exported so every `node`
# child below inherits it; defaulted here (not only in the --once branch) so a selftest run_tick
# call that never goes through either branch still sees an explicit, deliberate value rather than
# an accidentally-inherited one from the calling shell.
GEMINI_GHOST_INVOCATION_MODE="${GEMINI_GHOST_INVOCATION_MODE:-quota-bridge}"
export GEMINI_GHOST_INVOCATION_MODE

run_tick() {
  exec 8>"$GHOST_RUNNER_LOCK"
  if ! flock -n 8; then
    log "SKIP tick (locked: another tick is already running)"
    exec 8>&-
    return 0
  fi
  log "RUN tick"
  local status="ok"
  bash "$STORE/run-gemini-fallback.sh" >>"$LOG" 2>&1 || status="hiba(fallback-runner)"
  node "$ROOT/dist/gemini-orchestrator.js" >>"$LOG" 2>&1 || status="hiba(orchestrator)"
  node "$ROOT/dist/gemini-orchestrator-draft.js" >>"$LOG" 2>&1 || status="hiba(draft)"
  node "$ROOT/dist/gemini-orchestrator-draft-review.js" >>"$LOG" 2>&1 || status="hiba(review)"
  log "tick finished: $status"
  exec 8>&-
}

# Sourced (not executed) by the selftest, which defines run_tick above and calls it directly
# against a throw-away root -- the loop below must not start then.
if ! (return 0 2>/dev/null); then
  if [ "${1:-}" = "--once" ]; then
    GEMINI_GHOST_INVOCATION_MODE="daytime"
    export GEMINI_GHOST_INVOCATION_MODE
    run_tick
    exit 0
  fi
  rm -f "$GHOST_RUNNER_STOP_FILE"
  log "gemini-ghost-runner started (tick=${TICK_INTERVAL_S}s, per-call budget enforced in-pipeline)"
  while true; do
    run_tick
    # Checked AFTER run_tick, not before: the stop request is honoured only BETWEEN ticks, so a
    # tick already in flight always finishes first (see GHOST_RUNNER_STOP_FILE above).
    if [ -f "$GHOST_RUNNER_STOP_FILE" ]; then
      log "stop requested -> exiting after this tick"
      rm -f "$GHOST_RUNNER_STOP_FILE"
      exit 0
    fi
    sleep "$TICK_INTERVAL_S"
  done
fi
