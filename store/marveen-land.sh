#!/usr/bin/env bash
# marveen-land.sh -- land an agent's marveen worktree branch (card dc185b52, MikroB komment 14285).
# Sibling of store/cleancore-land.sh, matching naming on purpose: this repo now has the same
# worktree-per-agent shape CleanCore already proved out, and the landing step follows the same
# pattern -- merge in a THROWAWAY detached worktree (never the agent's own persistent worktree from
# store/agent-worktree-marveen.sh, and never the shared main checkout), verify the MERGE RESULT, push
# only on green.
#
# WHAT ELSE RIDES ALONG (card dfff9b37). This used to be a note telling you to run
# `git log --oneline origin/develop..<gate-sha>` yourself. It is now measured by the script: every
# landing PRINTS the commits in that range grouped by the card they name, and the ones naming no
# card at all. It only REFUSES when you name the card you are landing (`--card <id>`) and somebody
# else's card is in there -- because a marveen landing legitimately carries several cards (measured
# over 14 landings; MikroB's `--all` sweep does exactly that on purpose), so a blanket refusal here
# would stop the normal path, not the defect. cleancore-land.sh, which is always called with one
# card, refuses by default. Shared code, different default; the reasoning is in
# store/landing-downward-check.sh, the cherry-pick recipe in
# store/landing-cherry-pick-vs-branch-merge.md.
#
# This script's core mechanics were already present, unchanged, in the now-retired
# store/agent-branch-land.sh and were explicitly confirmed safe by Cybersec's NO-GO review on
# card dc185b52 (komment 14284: "store/agent-branch-land.sh SOHA nem erinti a megosztott
# munkakonyvtarat, csak sajat throwaway worktree-t hasznal ... ez a resz biztonsagos"). The retired
# script's problem was its SIBLING (store/agent-branch.sh, "Step 0"), which ran `git checkout` on the
# ONE shared tree every agent's Read/Edit/Write tools also targeted -- a live-reproduced TOCTOU race.
# This script never did that, so it is renamed and kept (not rewritten) alongside the new
# agent-worktree-marveen.sh, which replaces Step 0 with real filesystem isolation instead of a
# checkout on shared ground.
#
# Usage:
#   marveen-land.sh <agent> [--dry-run] [--card <id>] [--allow-stacked <id>[,<id>...]]
#                                         # land one agent's worktree branch. --card turns the
#                                         # downward report into a refusal; --allow-stacked names
#                                         # the foreign cards you are taking on purpose.
#   marveen-land.sh --card <id> --agent <agent> [--dry-run] [--allow-ungated]
#                   [--allow-ungated-reason <text>] [--allow-stacked <id>[,<id>...]]
#                                         # land that card's OWN card/<id> branch (card cd3e577b).
#                                         # REQUIRES a passing QA verdict AND an AGREE from every
#                                         # gate the card's own "Gate:" line/labels designate, on
#                                         # the sha being landed (refuse mode, card 9081d02d's
#                                         # helper + card-designated-gates-check.sh, MikroB decision
#                                         # comments 16277 and 16324 on cd3e577b) -- --allow-ungated
#                                         # tolerates a MISSING/non-AGREE verdict only, never a
#                                         # FAILING one, and leaves an "UNGATED LANDING" comment on
#                                         # the card (who/when/why); --allow-ungated-reason supplies
#                                         # the why in the open instead of a generic placeholder.
#                                         # --allow-stacked names the foreign card(s) you are
#                                         # knowingly taking on (card 78339a8a) -- same meaning as
#                                         # the agent-target mode's flag above; before this it was
#                                         # unknown-option-rejected here, forcing the full
#                                         # LANDING_DOWNWARD_CHECK=off kill switch for one stacked
#                                         # commit. --allow-carry-forward (card b20d2062) lets a
#                                         # branch tip that moved AHEAD of its gated REVIEW sha via
#                                         # a develop-drift merge land WITHOUT a fresh re-gate, but
#                                         # ONLY if git itself proves the merge range is merge-only
#                                         # with an empty --remerge-diff on every commit and the
#                                         # card's own files are byte-identical either side --
#                                         # otherwise this flag changes nothing and today's ordinary
#                                         # refusal still applies.
#   marveen-land.sh --all [--dry-run]     # REPORT ONLY (card cd3e577b, MikroB decision 16324): lists
#                                         # every agent/*/work and card/* branch that is not yet an
#                                         # ancestor of origin/develop. Lands NOTHING any more -- the
#                                         # owning agent lands its own agent/<agent>/work branch with
#                                         # a plain `marveen-land.sh <agent>` call, and a card/<id>
#                                         # branch with `--card <id> --agent <owner>`, so nothing
#                                         # reaches develop without the gate its own branch requires.
#   marveen-land.sh --selftest
#
# Env overrides (tests only):
#   MARVEEN_MAIN     default /home/neon/marveen -- also where `origin` is fetched/pushed
#   MARVEEN_LAND_TEST   default "$wt/store/fleet-test.sh --ref" (that AGENT's own merge worktree,
#                       resolved per-landing so a change to fleet-test.sh's own logic verifies
#                       itself -- cards 88a0a5e1 / 03cff5c1) -- verification command, the merge sha
#                       is appended as the final argument. fleet-test.sh hardcodes the real repo as
#                       ROOT regardless of which copy runs, so an automated test of THIS script
#                       against a throwaway repo must still override this to a stub.
#   MARVEEN_LAND_BUILD  default "npm run build" -- the rebuild run in the live install after a
#                       src/-touching land (card f1b3f2f0). MARVEEN_LAND_REBUILD=off disables the
#                       step entirely and says so in the output.
#   MARVEEN_LAND_MAX_ATTEMPTS  default 3 -- how many full merge+verify+push attempts before giving
#                       up on a repeatedly-raced push (card 65657bad).
#   LANDING_DOWNWARD_CHECK=off  disables the downward range check entirely (card dfff9b37). Scoped
#                       to THIS script's own downward_check() call only (card 78339a8a) -- it does
#                       NOT reach fleet-test.sh or anything it spawns, because run_fg_killable()
#                       unsets it inside its own subshell before running the verification command.
#   MARVEEN_LAND_DEVELOP_LOCK_FILE  default $MAIN/store/.marveen-land-develop.lock -- machine-wide
#                       flock serialising the merge+fleet-test+push window across ALL marveen-land.sh
#                       invocations, not just within one --all sweep (card 24d1543f). Override is for
#                       tests only: the real repo's store/ always exists, a throwaway test clone does
#                       not by default.
#   MARVEEN_LAND_DEVELOP_LOCK_WAIT_MAX_S  default 7200 -- give up queueing for the lock after this
#                       long and refuse (nothing pushed), rather than wait forever.
#   MARVEEN_LAND_DEVELOP_LOCK_POLL_S      default 10 -- how often to retry acquiring the lock.
#   MARVEEN_LAND_DEVELOP_LOCK_KEEPALIVE_S default 300 -- how often to refresh the PAUSED-SEMAPHORE
#                       comment on the waiting card so a long queue is not mistaken for a stuck card.
#
# Exit: 0 landed (or dry-run clean) | 2 bad usage | 3 refused a precondition
#       | 4 merge/verify/push failed | 6 nothing to land (no such branch -- never pushed anything)
#       | 7 refused by a --card gate check (no usable verdict, or designated gates do not AGREE)
#       (5 is internal: land_one lost the push race; land_with_retry consumes it and never leaks it)
#       (card 2d27b27b: 6 used to be folded into 0 here, which made land_notify_finish post a false
#       "LANDED" for a run that pushed nothing at all -- see its own call site for the fix)
#       (card 2d27b27b, msg 24478: a --card gate refusal used to share that same rc=6, which made
#       land_notify_finish post NOTHING-TO-LAND for a refused landing -- a benign-looking no-op
#       instead of a refusal. Split into its own rc=7, mapped to REFUSED-GATE.)
set -uo pipefail

MAIN="${MARVEEN_MAIN:-/home/neon/marveen}"
# card 9918f78d: all disposable land/gate worktrees go here, never scattered under /home/neon/.
# Override with MARVEEN_SCRATCH_DIR env var (tests use a subdir of their own tmpdir).
MARVEEN_SCRATCH_DIR="${MARVEEN_SCRATCH_DIR:-/home/neon/marveen-scratch-worktrees}"
# Card 0589b2d6: fleet-test.sh's own fleet-suite-lock wait (LOCK_WAIT_SECONDS, default 900s) is
# shorter than a typical full run -- measured over 7 days (store/marveen-fleet-test-lock.log,
# 168 full-scope runs): p50=1049s, p90=1174s, p95=1283s, max=4994s. A land already carries queue
# priority (FLEET_TEST_PRIORITY=land, set in land_one/land_batch below) so once it is head of the
# ticket queue the only remaining wait is for whichever run already held the lock to finish -- but
# the 900s cap still fires mid-wait, REFUSING a land that a few more minutes would have let
# through (13 genuine land-priority timeouts at exactly the 900s cap in the same 7-day window).
# 1800s clears the measured p95 with margin while staying far below the 7200s develop-lock giveup
# (LAND_LOCK_WAIT_MAX_S below), so a truly stuck holder (not just a long-but-normal run) still
# fails loudly. Exported only for land's own fleet-test.sh calls (land_set_fleet_test_lock_wait),
# not the default LOCK_WAIT_SECONDS every other caller (gates, scoped CI runs) uses -- those are
# meant to fail fast. Defined here, before --selftest's dispatch guard below, so a selftest can
# read it directly instead of only through a full land_one run.
LAND_FLEET_LOCK_WAIT_S="${MARVEEN_LAND_FLEET_LOCK_WAIT_S:-1800}"
say() { echo "  $*"; }
die() { echo "REFUSED: $2" >&2; exit "$1"; }

# Card d5638d28: structural refusal while degraded-orchestrator mode is on, same switch file and
# same fail-closed-on-unreadable rule as src/degraded-orchestrator-guard.ts (the TS port used by
# the kanban move-to-done guard and the POST /api/agents/:name/start route) -- missing file = OFF
# (card's own Kesz, ha #1), present-but-unparseable = treated as ON (MikroB decision, inter-agent
# msg 19506: an unreadable switch is an anomaly, not evidence the owner turned it off). Unlike the
# other two gated actions, landing is never owner/Telegram-triggered in practice (Peti never calls
# this script directly), so there is no bypass here -- passing --actor mikrob is the one way past
# it, reusing the SAME allowlist name src/kanban-force-actors.ts hardcodes (duplicated here on
# purpose: bash cannot import that TS module, and the name is the single fact that has to match).
#
# Round 2 (CYBERED NO-GO 32207 F3, MikroB Fix-Direction 32209 #3): the ONLY valid shape is an
# object with exactly one key, "enabled", whose value is a real JSON boolean. Anything else that
# parses (wrong type, wrong/extra/typo key, non-object top level like a bare `true`/`[]`/`1`) is
# treated the SAME as a parse failure -- ON. This must stay byte-for-byte the same rule as
# classifySwitchPayload() in src/degraded-orchestrator-guard.ts; the shared fixture-parity test
# (degraded-orchestrator-switch-parity.test.ts) feeds both implementations the same payload set.
# Round 3 (CYBERED NO-GO 32245 F1, MikroB decision 32246): capture whether the caller explicitly
# set this env var, BEFORE applying the default. Kesz ha #1 now reads: "default path absent = OFF;
# explicit override to a missing path = refuse; override to {"enabled": false} = OFF" -- an
# override the caller set but that resolves to nothing is a broken configuration, not a statement
# of normal mode, unlike the DEFAULT path simply never having been written yet.
_DEGRADED_ORCHESTRATOR_SWITCH_OVERRIDE_SET=0
[ -n "${DEGRADED_ORCHESTRATOR_SWITCH:-}" ] && _DEGRADED_ORCHESTRATOR_SWITCH_OVERRIDE_SET=1
DEGRADED_ORCHESTRATOR_SWITCH="${DEGRADED_ORCHESTRATOR_SWITCH:-$MAIN/store/degraded-orchestrator-enabled.json}"
degraded_orchestrator_is_on() {
  # python3 missing from PATH means this check CANNOT RUN AT ALL -- the old code let a 127
  # (command not found) from the subprocess below propagate as this function's own nonzero exit,
  # which the caller read as "not on", landing proceeded. Every way the check cannot run is
  # degraded, same posture as the unreadable/corrupt file case below.
  command -v python3 >/dev/null 2>&1 || return 0
  if [ ! -e "$DEGRADED_ORCHESTRATOR_SWITCH" ]; then
    [ "$_DEGRADED_ORCHESTRATOR_SWITCH_OVERRIDE_SET" = 1 ] && return 0 # explicit override to nowhere: can't verify, fail closed (ON)
    return 1 # default path never written: legit OFF (Kesz ha #1)
  fi
  python3 -c '
import json, sys
try:
    with open(sys.argv[1]) as f:
        data = json.load(f)
except Exception:
    sys.exit(0)  # unreadable/corrupt: fail closed, treat as ON
if not isinstance(data, dict) or list(data.keys()) != ["enabled"] or not isinstance(data["enabled"], bool):
    sys.exit(0)  # wrong shape/type/extra/typo key: same fail-closed rule as the TS guard
sys.exit(0 if data["enabled"] else 1)
' "$DEGRADED_ORCHESTRATOR_SWITCH"
  # Round 3 (RedHat 32245 F1): three-valued read on the subprocess's own exit code -- ONLY an
  # explicit exit 1 (the python script's own `sys.exit(1)` for a confirmed {"enabled": false})
  # means OFF. Anything else (0 explicit ON, or an unexpected 126/127/139/etc from python3 itself
  # crashing/being killed) means ON, so a corrupted interpreter state cannot silently read as OFF
  # the way a bare nonzero-vs-zero check would.
  [ $? = 1 ] && return 1
  return 0
}
# Card 2ba008f2 (WhiteHat2 probe on origin/develop, round 3): the --actor mikrob bypass below is
# self-declared, just like src/kanban-force-actors.ts's isForceActor() -- same shared-token
# caller can send it. That module already refuses the bypass outright while a session outage is
# active (store/mikrob-session-outage.json), regardless of the switch's own state; this ports the
# SAME check here so the bash landers cannot grant via --actor what the TS guard now denies via
# force+actor. Mirrors isSessionOutageActive() field-for-field (active/heartbeat, same staleness
# and future-skew windows, same fail-closed-on-malformed rule) -- not imported (bash cannot import
# a TS module), kept in exact lockstep the same way the switch-file contract above already is.
_MIKROB_SESSION_OUTAGE_PATH="${MIKROB_SESSION_OUTAGE_PATH:-$MAIN/store/mikrob-session-outage.json}"
# Round 4 (CYBERSEC NO-GO 32558 F1, Fix-Direction): the previous version read the subprocess exit
# code as `[ $? = 0 ]` -- ONLY an exact python exit 0 meant "active". Exit 1 was the intended
# "normal" signal, but EVERY other outcome (an uncaught exception default exit 1, a kill 137, a
# segfault 139, a failed interpreter start from a bad PYTHONHOME, rc 127) ALSO fell into "not
# active", wrongly granting the --actor mikrob bypass on a crash. Sentinel-based now, same shape
# as degraded_orchestrator_is_on's own three-valued read a few lines up: ONLY a dedicated,
# unlikely-to-collide sentinel exit code (3, not 0 or 1, which real crashes commonly produce)
# means "normal" (not active); everything else -- the explicit fail-closed exit 0, a plain
# exception's default exit 1, or any crash code -- means active (deny the bypass). The whole body
# is wrapped in try/except BaseException so nothing can escape as an unsentineled exit. `-I`
# (isolated mode) stops a cwd-local json.py or stray PYTHON* env var from shadowing the stdlib
# modules this depends on.
_session_outage_active() {
  # Same posture as degraded_orchestrator_is_on: if the check cannot run at all, that is not
  # "verified inactive" -- fail closed (deny the bypass). degraded_orchestrator_is_on's own
  # python3-missing fail-closed-to-ON below makes the die() fire either way in that case.
  command -v python3 >/dev/null 2>&1 || return 0
  python3 -I -c '
import sys

def main():
    import json, time
    try:
        with open(sys.argv[1]) as f:
            raw = f.read()
    except FileNotFoundError:
        sys.exit(3)  # no marker: normal operation (sentinel)
    except Exception:
        sys.exit(0)  # exists but unreadable: fail closed
    try:
        data = json.loads(raw)
    except Exception:
        sys.exit(0)  # corrupt/empty: fail closed
    if not isinstance(data, dict):
        sys.exit(0)
    active = data.get("active")
    if not isinstance(active, bool):
        sys.exit(0)  # malformed active field: fail closed
    if active is False:
        sys.exit(3)  # explicitly inactive: normal operation (sentinel)
    heartbeat = data.get("heartbeat")
    if not isinstance(heartbeat, (int, float)) or isinstance(heartbeat, bool):
        sys.exit(0)  # malformed heartbeat: fail closed
    MIN_H, MAX_H = 1_600_000_000, 4_000_000_000
    if heartbeat < MIN_H or heartbeat > MAX_H:
        sys.exit(0)  # implausible value (e.g. ms instead of s): fail closed
    age_ms = (time.time() - heartbeat) * 1000
    STALE_MS, FUTURE_TOLERANCE_MS = 15 * 60 * 1000, 60 * 1000
    if age_ms > STALE_MS:
        sys.exit(3)  # genuinely stale: normal operation resumes (sentinel)
    if age_ms < -FUTURE_TOLERANCE_MS:
        sys.exit(3)  # modest clock skew beyond tolerance: normal operation (sentinel)
    sys.exit(0)  # fresh and active: fence holds

try:
    main()
except SystemExit:
    raise  # the sentinel/fail-closed exits FROM main() itself must propagate untouched
except BaseException:
    sys.exit(0)  # anything unforeseen escaping main(): fail closed, never silently "normal"
' "$_MIKROB_SESSION_OUTAGE_PATH"
  local rc=$?
  [ "$rc" = 3 ] && return 1
  return 0
}

check_degraded_orchestrator_guard() { # $1 = actor (may be empty)
  local actor="${1:-}"
  if [ "$actor" = "mikrob" ] && ! _session_outage_active; then
    return 0
  fi
  if degraded_orchestrator_is_on; then
    die 3 "degraded-orchestrator mode is ON ($DEGRADED_ORCHESTRATOR_SWITCH) -- landing is not allowed while degraded (card d5638d28). Owner override: --actor mikrob."
  fi
}
# Run the check HERE, before any of the git/lock-file infra checks further down (several of which
# die with the same exit code 3 for unrelated reasons, which would otherwise race this one and
# make a test pass for the wrong reason). Scans the raw argv directly rather than waiting for the
# real option parser near the bottom of this file, which runs far later and well after several
# other refusals. Skipped for --selftest, which exercises unrelated internal functions and never
# touches git or the kill switch.
if [ "${1:-}" != "--selftest" ]; then
  _degraded_guard_actor=""
  _degraded_guard_args=("$@")
  for ((_dgi = 0; _dgi < ${#_degraded_guard_args[@]}; _dgi++)); do
    case "${_degraded_guard_args[$_dgi]}" in
      --actor) _degraded_guard_actor="${_degraded_guard_args[$((_dgi + 1))]:-}" ;;
      --actor=*) _degraded_guard_actor="${_degraded_guard_args[$_dgi]#--actor=}" ;;
    esac
  done
  check_degraded_orchestrator_guard "$_degraded_guard_actor"
  unset _degraded_guard_actor _degraded_guard_args _dgi
fi

# Card 9d1ee327 (CYBERSEC NO-GO 28823 LOW item 1): a signal received while bash blocks on a
# FOREGROUND subshell or pipeline is deferred until that subshell exits -- non-interactive bash
# only acts on a pending trap between commands, not while synchronously waiting on a child via
# waitpid(2) (measured on the real fleet-test call: 10s vs 0s -- the TERM trap in
# land_with_retry() below did not fire until the foreground fleet-test child finished). The
# `wait` builtin behaves differently: per the bash manual, if bash is blocked in `wait` and a
# signal arrives for which a trap is set, `wait` returns immediately and the trap runs right
# then, regardless of call-stack depth. This backgrounds $2 inside $1, records its pid in a
# global the already-registered TERM trap can act on immediately, and blocks on `wait` instead
# of a plain synchronous subshell.
run_fg_killable_pid=""
run_fg_killable() { # $1 = working dir, $2 = command string (already eval-safe)
  local dir="$1" cmd="$2" rc
  # card 81c6fbb5 Q3: close this subshell's OWN copy of LAND_LOCK_FD before cd/eval, same as the
  # old inline-subshell call sites did -- a subshell close never touches the parent's fd, and a
  # kill -9'd lander whose wrapped command survives no longer keeps the develop lock held.
  # card 07f1fe6e (CYBERSEC GO 29154 M1/M2): `set -m` makes bash put this backgrounded subshell
  # in its OWN process group (pgid == this subshell's own pid, not the script's pgid) instead of
  # the script's. Without this, the eval'd command's own children (the fleet-test/vitest tree)
  # stay in the SCRIPT's process group -- a TERM to just this one pid leaves them running as
  # orphans, reparented but alive, holding a CPU slot (measured). The TERM trap below sends the
  # signal to the whole group (`kill -- -<pgid>`), which this pgid assignment makes possible.
  # card 78339a8a: LANDING_DOWNWARD_CHECK=off, if exported at script invocation, otherwise
  # inherits into this subshell and everything it execs (fleet-test.sh, vitest workers, and any
  # selftest a test spawns) -- so a landing override meant for THIS script's own downward_check()
  # call also disables the kill switch inside the fleet-test run that verifies the merge, flipping
  # landing-downward-check.test.ts's own selftest cases (measured: 4f3c0287 land, 2026-11-13).
  # Unset it before cd/eval, not between release_land_lock_fd and eval, so the existing Q3 pin
  # (grep -cF 'cd "$dir" && release_land_lock_fd && eval "$cmd"') still matches byte-for-byte.
  set -m
  ( unset LANDING_DOWNWARD_CHECK; cd "$dir" && release_land_lock_fd && eval "$cmd" ) &
  run_fg_killable_pid=$!
  set +m
  wait "$run_fg_killable_pid"
  rc=$?
  run_fg_killable_pid=""
  return "$rc"
}
# Card 0589b2d6: fleet-test.sh exits 3 for any precondition refusal it never ran a test for
# (missing flock, no CPU slot, fleet-suite-lock timeout) -- distinct from vitest's own nonzero
# exit (normally 1) on an actual red test. Labelling rc=3 separately in the land notice lets a
# reader (or an automated re-dispatch) tell "nothing was tested, go unstick the lock" apart from
# "a real test failed", instead of both reading as the same generic "fleet-test failed".
fleet_test_refusal_label() { # $1 = run_fg_killable's captured rc
  [ "$1" -eq 3 ] && echo " (LOCK-TIMEOUT or other fleet-test precondition refusal, exit 3 -- not a red test; see the fleet-test die message above, which names the lock holder for a lock-timeout)" || true
}
# Pulled out so a selftest can call it directly (same reasoning as release_land_lock_fd's own
# placement comment) instead of running land_one's whole merge+fleet-test+push body just to
# check which value ends up exported.
land_set_fleet_test_lock_wait() {
  export FLEET_TEST_LOCK_WAIT="${FLEET_TEST_LOCK_WAIT:-$LAND_FLEET_LOCK_WAIT_S}"
}
g() { git -C "$MAIN" "$@"; }

# release_land_lock_fd (card cd3e577b, RedHat NO-GO 16401 finding B2): land_one's cleanup() calls
# THIS, so it is the one real fd-close land_one actually runs in production -- pulled out to its
# own top-level function, defined here (BEFORE the --selftest block below, which `exit`s well
# before land_one's own definition is ever reached) so --selftest can call this SAME function
# directly (it is already live by then) instead of testing a hand-written copy. RedHat measured
# the first attempt at this test (comment 16401, B2) doing exactly that: the old --selftest defined
# its own `cleanup_fixed`/`cleanup_buggy`, which pinned the test's OWN code, not land_one's
# cleanup() -- reverting land_one's real fd-close to the old bare-exec bug left all 55 cases green.
#
# RedHat NO-GO 16276, B2b (the bug this exists to prevent regressing): a bare `exec {FD}>&-
# 2>/dev/null` (no command) is not scoped to this one close -- bash applies a bare exec's
# redirections PERMANENTLY to the current shell, silencing the script's own stderr for every later
# call in the same process (the --all sweep, before R4 removed land_one from it). Wrapping the
# close in a brace group scopes the `2>/dev/null` to that group alone.
release_land_lock_fd() {
  [ -n "${LAND_LOCK_FD:-}" ] && { exec {LAND_LOCK_FD}>&-; } 2>/dev/null
  return 0
}

# Card 5d9731cd: acquire_land_lock's flock -n is NOT FIFO -- several waiters polling with `sleep`
# tend to hand the lock to whoever happens to retry right after release, not to the one that has
# been waiting longest (measured: a 106 min waiter lost the lock to arrivals 16-90 min behind it,
# three separate times). A ticket queue orders the ATTEMPTS, not the mutex itself: each waiter
# takes a numbered ticket (atomically, via a short flock on its own tiny counter file), and only
# the waiter holding the oldest still-live ticket ever calls acquire_land_lock -- everyone else
# just sleeps. acquire_land_lock/release_land_lock_fd (the actual flock on LAND_LOCK_FILE) are
# unchanged; this only changes who is allowed to try them next. Defined here (BEFORE the
# --selftest block below, same reasoning as release_land_lock_fd's own placement comment above)
# so --selftest can call these SAME functions, and reads $LAND_LOCK_FILE fresh on every call
# (never a load-time global) so a selftest run -- which overrides it before LAND_LOCK_FILE's own
# real default assignment further down ever executes -- exercises the real code path.

# card 81c6fbb5 (5d9731cd follow-up, CYBERSEC GO 28780 Q2a): a pid is not a stable identity on its
# own -- the OS can recycle it, and a recycled-pid ticket then looks alive forever (kill -0 succeeds
# against the NEW, unrelated process), blocking every later arrival until the 7200s cap. Linux keeps
# a process's start time (field 22 of /proc/<pid>/stat, clock ticks since boot) stable for that
# pid's whole life and different across any two processes that ever shared a pid, so a ticket
# records it alongside the pid and a reap compares both. $2 onward in /proc/<pid>/stat is the comm
# field in parens, which can itself contain spaces/parens, so field-count splitting is unsafe --
# this instead strips up to the LAST ")" and counts from there (same technique the kernel docs
# recommend for exactly this reason). Echoes nothing (not even a blank line) if the pid does not
# exist or /proc is unavailable, so callers must treat empty as "unknown", never as "0".
land_lock_pid_starttime() {
  local pid="$1" stat_line rest
  stat_line="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
  [ -n "$stat_line" ] || return 1
  rest="${stat_line##*) }"
  set -- $rest
  # state=1 ppid=2 pgrp=3 session=4 tty_nr=5 tpgid=6 flags=7 minflt=8 cminflt=9 majflt=10
  # cmajflt=11 utime=12 stime=13 cutime=14 cstime=15 priority=16 nice=17 num_threads=18
  # itrealvalue=19 starttime=20 (this file's own field-20-after-comm, i.e. overall field 22)
  [ "$#" -ge 20 ] || return 1
  echo "${20}"
}

# Takes the next ticket (a file named "<12-digit seq>.<pid>.<starttime>" in
# "$LAND_LOCK_FILE.tickets", content irrelevant) and echoes its path. The sequence number comes
# from a tiny counter file, read-incremented-written under its own short-lived flock so two
# waiters starting at the same instant never get the same number (the FIFO property rests on this
# being atomic, not on wall-clock arrival order).
#
# card 81c6fbb5 Q1a/Q1b fixes, both inside the SAME critical section as the increment (not two
# separate operations with a gap between them):
#   Q1a: the floor for the next number is max(counter file, any ticket already on disk) + 1, not
#   just the counter file alone -- a deleted/corrupted counter file used to fall back to 0, so the
#   very next arrival could outrank every waiter already queued (which all have ticket numbers
#   higher than a reset-to-0 counter). Scanning the ticket directory is safe here only because it
#   happens under the same flock that serializes every other write to that directory.
#   Q1b: the ticket FILE is created before the flock is released, not after -- closes the window
#   where a lower-numbered ticket's own allocation has completed (so land_lock_is_head could in
#   principle be asked about it) but the file proving it exists has not been written yet.
land_lock_take_ticket() {
  local ticket_dir="$LAND_LOCK_FILE.tickets"
  mkdir -p "$ticket_dir" 2>/dev/null || return 1
  local seq_lock_file="$LAND_LOCK_FILE.seq.lock" seq_file="$LAND_LOCK_FILE.seq"
  local seq_fd n floor existing ticket start
  exec {seq_fd}>>"$seq_lock_file" || return 1
  flock "$seq_fd" || { exec {seq_fd}>&-; return 1; }
  n="$(cat "$seq_file" 2>/dev/null || echo 0)"
  floor="$n"
  for existing in "$ticket_dir"/*; do
    [ -e "$existing" ] || continue
    existing="$(basename "$existing")"
    existing="${existing%%.*}"
    # card 81c6fbb5 N1 (CYBERSEC NO-GO 28862, regression): a stray non-numeric file in the ticket
    # directory (garbage, a half-written ticket, anything) used to hit `$((10#$existing))` on an
    # invalid base-10 literal, which made take_ticket return 1 and land_one `die 3` for EVERY
    # landing until someone deleted the file -- a hit under the pre-fix code (any file's name
    # fragment was fine, since the old code never did arithmetic on the ticket directory at all).
    # Skip anything whose seq-looking prefix is not purely digits instead of crashing on it.
    case "$existing" in
      ''|*[!0-9]*) continue ;;
    esac
    existing=$((10#$existing))
    [ "$existing" -gt "$floor" ] && floor="$existing"
  done
  n=$((floor + 1))
  echo "$n" >"$seq_file"
  start="$(land_lock_pid_starttime "$$")" || start="unknown"
  printf -v ticket '%012d.%d.%s' "$n" "$$" "$start"
  if : >"$ticket_dir/$ticket"; then
    { exec {seq_fd}>&-; } 2>/dev/null
    echo "$ticket_dir/$ticket"
  else
    { exec {seq_fd}>&-; } 2>/dev/null
    return 1
  fi
}

# Removes any ticket that is no longer a live waiter:
#   - pid part is not a positive integer (card 81c6fbb5 Q2b: a malformed/empty pid part used to
#     fall through to `kill -0 "$pid"` as-is; `kill -0 0` sends to the CALLER's own process group
#     and always succeeds, which made a ticket with pid part "0" immortal -- it could never be
#     reaped no matter how long it sat there) -- removed unconditionally, no liveness check
#     needed. CYBERSEC NO-GO 28862 N2: a bare `case ... 0)` only matched the single character
#     "0", so zero-padded spellings ("00", "000000000000") still reached `kill -0` with THEIR OWN
#     process-group semantics and survived -- the pid part is now compared NUMERICALLY (any
#     all-digit string base-10-equal to zero is reaped), not string-matched.
#   - pid is not alive (kill -0 fails) -- the original crash/kill-9 case this already covered.
#   - pid IS alive but its recorded start time no longer matches the live process's current start
#     time (card 81c6fbb5 Q2a) -- the pid was recycled by an unrelated later process; the ticket's
#     original owner is long gone. A ticket with no recorded start time ("unknown", from a
#     take_ticket call where /proc was unavailable) cannot be checked this way and keeps the old,
#     weaker pid-only liveness check -- same inherent limitation as before this card, not widened.
#     CYBERSEC NO-GO 28862 N3: a LIVE ticket written by the PRE-this-card format (two
#     dot-separated fields, "seq.pid", no third start-time field) used to be misread here --
#     `${base##*.}` then returns the pid itself as "recorded_start", which almost never equals
#     the live start time, so a still-running old-format waiter got reaped out from under
#     itself. Field COUNT (dots in the basename), not just the last field's content, now decides
#     whether a start-time comparison even applies: a two-field name is treated the same as an
#     explicit "unknown" (pid-liveness only), never compared against a start time that was never
#     recorded for it.
land_lock_reap_stale_tickets() {
  local ticket_dir="$LAND_LOCK_FILE.tickets"
  local f base pid dots recorded_start live_start
  for f in "$ticket_dir"/*; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    pid="${base#*.}"; pid="${pid%%.*}"
    case "$pid" in
      ''|*[!0-9]*)
        rm -f "$f" 2>/dev/null
        continue
        ;;
    esac
    if [ "$((10#$pid))" -le 0 ]; then
      rm -f "$f" 2>/dev/null
      continue
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$f" 2>/dev/null
      continue
    fi
    dots="${base//[^.]/}"
    [ "${#dots}" -lt 2 ] && continue
    recorded_start="${base##*.}"
    [ "$recorded_start" = "unknown" ] && continue
    live_start="$(land_lock_pid_starttime "$pid")" || live_start=""
    if [ -n "$live_start" ] && [ "$live_start" != "$recorded_start" ]; then
      rm -f "$f" 2>/dev/null
    fi
  done
}

# True (exit 0) only if $1 (this waiter's own ticket path) is the lowest-numbered ticket that
# still has a live pid behind it -- i.e. this waiter is at the head of the FIFO queue and may call
# acquire_land_lock. Reaps stale tickets first so a crashed head does not block the queue forever.
land_lock_is_head() {
  local my_ticket="$1" ticket_dir="$LAND_LOCK_FILE.tickets" head
  land_lock_reap_stale_tickets
  head="$(printf '%s\n' "$ticket_dir"/* 2>/dev/null | LC_ALL=C sort | head -n1)"
  [ "$head" = "$my_ticket" ]
}

# card 02f462e1: a landing pushes from a DISPOSABLE worktree (land_one's $wt) that shares $MAIN's
# .git, so `g fetch` above already refreshed $MAIN's origin/$DEFAULT_BRANCH ref -- but $MAIN's own
# CHECKED-OUT branch and working-tree files do not follow along on their own. Left alone, that is
# exactly the gap the card measured: 3 unrelated cards landed clean on one day while the live
# install (MikroB's own running checkout) kept serving the pre-landing code/scripts, until someone
# fetched + fast-forwarded it BY HAND. This is a plain `merge --ff-only` and NOTHING else: no
# rebuild, no service restart -- those remain ./update.sh + Peti's approval (a separate, deliberate
# gate). --ff-only is the whole safety story: it can only ever fast-forward or refuse, never force,
# so a dirty/diverged $MAIN is left untouched and reported, not overridden.
sync_live_install() {
  local current before
  current="$(git -C "$MAIN" symbolic-ref --short -q HEAD 2>/dev/null || true)"
  # Not on the tracked branch (detached, or mid manual work on something else) -- nothing to sync,
  # and merging origin/$DEFAULT_BRANCH into an unrelated checkout would not even make sense.
  # Card 08f024cd: return status now MATTERS -- callers use it to decide whether the live tree
  # actually advanced, which gates the execution-surface-tripwire rebaseline below. Returning 0
  # here unconditionally (the old behaviour) would let a skipped/failed sync still re-baseline a
  # tree that never moved (MikroB correction, msg 29308).
  [ "$current" = "$DEFAULT_BRANCH" ] || { say "live install ($MAIN) not on $DEFAULT_BRANCH -- sync skipped"; return 1; }
  before="$(git -C "$MAIN" rev-parse HEAD)"
  if git -C "$MAIN" merge --ff-only -q "origin/$DEFAULT_BRANCH" 2>/dev/null; then
    say "live install ($MAIN) fast-forwarded to origin/$DEFAULT_BRANCH"
    # card 5d365589 WhiteHat N3: this fast-forward only ever moves the SOURCE -- it never runs
    # `npm ci`, on purpose (a blind auto-install on every landing is its own risk: it would run
    # unattended against whatever the live install happens to be doing at that moment). Measured
    # consequence when nobody notices: after 2f05b3e3 (vitest 2.1.9 -> 5.0.3) landed, the live
    # node_modules stayed on 2.1.9 until someone manually ran `npm ci --include=dev` in $MAIN --
    # a step that exists nowhere in code, so the next dependency-bump land hits the exact same gap.
    # This does not auto-install either (same risk, unchanged) -- it only makes the gap loud instead
    # of silent, by diffing the two lockfile-relevant files across the fast-forward.
    # card 426adb21: a blind diff --quiet on both files fired on EVERY landing, because
    # bump_fork_version (above) touches package.json's "version" field every time. Measured
    # 2026-11-20: 4+ landings in one day advised npm ci with package-lock.json byte-identical and
    # package.json differing only in "version" -- one agent ran it, needlessly risky against a
    # concurrent fleet-test.sh reading the same node_modules. npm_ci_advisory_needed (sourced
    # above) only fires on a real lockfile change or a package.json change outside "version".
    if npm_ci_advisory_needed "$MAIN" "$before" HEAD; then
      say "live install's package.json/package-lock.json changed by this fast-forward -- run 'npm ci --include=dev' in $MAIN by hand (card 5d365589 N3, refined by card 426adb21), or the live node_modules stays on the OLD dependency set"
    fi
    return 0
  else
    say "live install ($MAIN) NOT fast-forwarded (dirty tree or diverged) -- sync it by hand, tell MikroB"
    return 1
  fi
}

# rebuild_live_install (card f1b3f2f0) -- turn a REPEATING CONDITION into a non-event.
#
# WHAT WAS ACTUALLY WRONG. store/local-llm-rag.sh imports dist/local-llm-router.js and refuses to
# use it unless checkBuildFreshness says `fresh`; anything else routes ONLINE. That is the correct
# fail-safe, but it means a stale dist SILENTLY DISABLES the whole local-model offload -- the
# symptom is one line in the output of whoever happened to call the script. And it is not a state
# that gets fixed once: every src/-touching land re-arms it, more than ten times a day.
#
# WHAT ALREADY EXISTED, measured rather than assumed (the card's premise said nobody watches this):
# scripts/build-freshness-guard.sh DOES watch it, on a live systemd --user timer every 5 minutes
# with a 300s build-time grace period -- verified running while writing this. So the gap was never
# invisible; it was just never CLOSED. Alerting is not fixing, and a condition that recurs ten times
# a day cannot be answered by a human running ./update.sh ten times a day.
#
# WHAT THIS DOES NOT DO: restart anything. mikrob-channels and mikrob-dashboard keep the modules
# they already loaded, and a restart stays the separate confirmed gate it was made in card 77075367
# -- that decision is untouched here. Rebuilding without restarting is exactly what the offload path
# needs, because local-llm-rag.sh spawns a FRESH node from dist/ on every call. Checked before
# writing this: nothing under src/web spawns node children from dist/ at runtime, so a rebuilt dist
# under the running services does not split them across two versions.
#
# SERIALIZED, because landings genuinely overlap -- two push races were observed on one evening --
# and two `tsc` runs writing the same dist/ would interleave their output.
#
# FAIL-SOFT AND LOUD. The commits are already pushed by the time this runs; failing the landing here
# would report a landing that happened as one that did not. A failed build leaves exactly today's
# situation (stale dist, guard alerts), so it is reported, not fatal.
rebuild_live_install() {
  [ "${MARVEEN_LAND_REBUILD:-on}" = "off" ] && { say "rebuild skipped (MARVEEN_LAND_REBUILD=off) -- dist/ stays stale"; return 0; }
  local current
  current="$(git -C "$MAIN" symbolic-ref --short -q HEAD 2>/dev/null || true)"
  # If the live install did not follow the landing, building it would produce a dist for SOME OTHER
  # source than the one just landed -- worse than stale, because it looks current.
  if [ "$current" != "$DEFAULT_BRANCH" ]; then
    say "rebuild skipped -- live install is not on $DEFAULT_BRANCH, so its dist/ would not match this land"
    return 0
  fi
  local out rc
  # The lock lives under .git, not store/: this script already refuses to run unless $MAIN/.git is a
  # directory, whereas store/ is not guaranteed (measured -- the land test fixture has no store/, and
  # flock exits 66 "cannot open lock file", which surfaced as a REBUILD FAILED for a build that was
  # never actually attempted).
  out="$(cd "$MAIN" && flock "$MAIN/.git/land-rebuild.lock" sh -c "$BUILD_CMD" 2>&1)"; rc=$?
  if [ $rc -eq 0 ]; then
    say "$agent: dist/ rebuilt from the landed source (services NOT restarted -- that stays ./update.sh)"
  else
    say "$agent: WARNING -- dist/ REBUILD FAILED (exit $rc). The land itself is fine and pushed; dist/ is"
    say "  stale exactly as it would have been before this step, so the local-model offload routes"
    say "  online until someone builds by hand. Last lines:"
    printf '%s\n' "$out" | tail -5 | sed 's/^/    /'
  fi
  return 0
}

# try_append_union (card cbb66abf): the ONE conflict shape (both sides purely append to
# DECISIONS.md) this script auto-resolves, shared verbatim with cleancore-land.sh so the narrow
# precondition and the header-count check cannot drift between the two copies.
# shellcheck source=./decisions-append-union.sh
. "$(dirname "$0")/decisions-append-union.sh"
# decisions_tail_append_ok (card 375a81c1): the invariant try_append_union does not check -- a pure
# addition that lands somewhere other than the file's own tail. Run on the card branch alone, before
# the merge is even attempted, so a mid-file splice is refused with a clear pointer at the branch's
# own insertion point rather than a raw conflict three steps downstream.
# shellcheck source=./decisions-tail-append-guard.sh
. "$(dirname "$0")/decisions-tail-append-guard.sh"
# shellcheck source=./bump-fork-version.sh
. "$(dirname "$0")/bump-fork-version.sh"
# shellcheck source=./bump-upstream-version.sh
. "$(dirname "$0")/bump-upstream-version.sh"
# shellcheck source=./npm-ci-advisory-check.sh
. "$(dirname "$0")/npm-ci-advisory-check.sh"
# downward_check (card dfff9b37): what ELSE rides along in origin/develop..<branch>. Shared verbatim
# with cleancore-land.sh. REPORTS here by default and refuses only under --card <id> -- the reason
# is measured and written out in landing-downward-check.sh's header (marveen lands whole agent
# branches, gate-AFTER-landing, and multi-card landings are the normal case, not the anomaly).
# shellcheck source=./landing-downward-check.sh
. "$(dirname "$0")/landing-downward-check.sh"
# shellcheck source=./readme-bullet-union.sh
. "$(dirname "$0")/readme-bullet-union.sh"
# decisions_conflict_report (card 4a769a34, Trail-ötlet 2): report-only -- quotes a past
# DECISIONS.md entry when this landing's diff touches a file that entry is about. Never refuses.
# shellcheck source=./decisions-conflict-check.sh
. "$(dirname "$0")/decisions-conflict-check.sh"

# gate_verdict_check (card 9081d02d): shared with cleancore-land.sh, but run here in REPORT mode.
# Marveen gates AFTER landing -- the root CLAUDE.md says "a visszaadott sha a Gate-SHA", i.e. the
# sha a gate will judge is the one THIS script is about to produce -- so demanding a verdict up
# front would deadlock every marveen landing rather than tighten it. Measured on the cards landed
# 2026-09-04 (b3bf3cc2, d9b1b418, af5d3dbf): each was already an ancestor of origin/develop when
# its gate ran. Same shape as downward_check above: shared code, different default.
# shellcheck source=./landing-gate-verdict-check.sh
. "$(dirname "$0")/landing-gate-verdict-check.sh"
# card_designated_gates_agree (card cd3e577b, MikroB decision 16324): QA-mandatory alone is not
# enough for --card mode -- see that file's header for RedHat's measured finding (B1, comment
# 16322) and why it is a separate check rather than a change to gate_verdict_check itself.
# shellcheck source=./card-designated-gates-check.sh
. "$(dirname "$0")/card-designated-gates-check.sh"
# find_conflict_markers (card 4b4c89eb): shared with cleancore-land.sh, same reason as the two
# libraries above -- one copy of the check, not two that can drift.
# shellcheck source=./conflict-marker-check.sh
. "$(dirname "$0")/conflict-marker-check.sh"

if [ "${1:-}" = "--selftest" ]; then
  fail=0; n=0
  t() { n=$((n+1)); [ "$2" = "$3" ] || { echo "  FAIL $1: got [$2] want [$3]"; fail=1; }; }
  # Card 8ca1f91d (MikroB comment 20797/20816): --selftest re-invokes "$0" as a REAL subprocess
  # (the fixturecard/degraded-orchestrator-guard cases below), which goes through the SAME
  # land-run-journal.sh path a genuine run would -- when $0 is the live checkout (this script run
  # directly against /home/neon/marveen, not an agent's own worktree), that writes real
  # "fixturecard" rows into the LIVE store/land-runs.jsonl (measured: exactly this wrote 4 such
  # rows there). Route every nested subprocess at its own throwaway journal for the whole
  # --selftest run, and verify at the end that the file the DEFAULT path would have used is
  # untouched.
  _SELFTEST_DEFAULT_JOURNAL="$(dirname "$0")/land-runs.jsonl"
  _SELFTEST_DEFAULT_JOURNAL_LINES_BEFORE="$([ -f "$_SELFTEST_DEFAULT_JOURNAL" ] && wc -l < "$_SELFTEST_DEFAULT_JOURNAL" || echo 0)"
  _SELFTEST_JOURNAL_TMPDIR="$(mktemp -d)"
  export LAND_RUN_JOURNAL_FILE="$_SELFTEST_JOURNAL_TMPDIR/land-runs.jsonl"
  agent_of() { case "$1" in agent/*/work) b="${1#agent/}"; echo "${b%/work}" ;; *) echo "" ;; esac; }
  t "extracts agent name from a work branch" "$(agent_of 'agent/backend/work')" "backend"
  t "rejects a non-agent branch" "$(agent_of 'develop')" ""
  t "rejects an agent branch with the wrong suffix" "$(agent_of 'agent/backend/scratch')" ""
  # Downward range check (card dfff9b37) -- the cases live in the shared lib so the two landers
  # cannot end up testing different things about the same code.
  downward_selftest_cases

  # CYBERED NO-GO LOW (card 8ca1f91d, comment 33127, mutants L10/L11): a grep pin on THIS file's
  # own source, not a stubbed call -- a future edit that drops DOWNWARD_CHECK_REPO from either
  # land_one's or the batch-landing loop's downward_check call silently reintroduces the original
  # 5dd0842a false positive, with the 404-exemption tests above giving no signal (they stub around
  # the env var entirely). Lives here, not in the shared lib, because only marveen-land.sh has a
  # Szotasz/marveen upstream remote to wire this for at all.
  t "both downward_check call sites (land_one + batch landing) export DOWNWARD_CHECK_REPO" \
    "$(grep -c 'DOWNWARD_CHECK_REPO="\$wt" downward_check' "$0")" "2"

  # Conflict-marker check (card 4b4c89eb) -- same sharing reason.
  conflict_marker_selftest_cases

  # card cd3e577b, RedHat NO-GO 16276 B2b + 16401 B2 (second finding: the FIRST version of this
  # test pinned a hand-copied `cleanup_fixed`/`cleanup_buggy`, not land_one's actual cleanup() --
  # reverting the real fix left every case here green). Fixed per MikroB decision 16402: call the
  # REAL release_land_lock_fd (defined near the top of this file, already live by the time this
  # block runs, and the exact function land_one's cleanup() calls) directly, isolated from
  # git/network/the --all sweep (which R4 now removes land_one from entirely, making the bug
  # unreachable THERE) in a subshell so neither case touches this process's own stderr.
  n=$((n + 1))
  fixed_survives="$(
    {
      exec {LAND_LOCK_FD}>/dev/null
      release_land_lock_fd
      echo stderr-alive >&2
    } 2>&1 1>/dev/null
  )"
  if [ "$fixed_survives" = "stderr-alive" ]; then
    echo "  ok   the REAL release_land_lock_fd leaves this process's own stderr untouched afterwards"
  else
    echo "  FAIL expected stderr to survive the real release_land_lock_fd -> got: [$fixed_survives]"; fail=1
  fi

  # Sensitivity check: the test above must actually CATCH a regression to the old bare-exec bug,
  # not pass vacuously. Extracts release_land_lock_fd's OWN source text out of THIS running script
  # ($0, not a hand-written copy), mutates only the brace-group back to the old bare
  # `exec ... 2>/dev/null` (RedHat NO-GO 16276 B2b) in a throwaway string, and confirms that
  # reproduces the bug.
  n=$((n + 1))
  real_fn_src="$(awk '/^release_land_lock_fd\(\) \{/{p=1} p{print} p&&/^}/{exit}' "$0")"
  mutant_fn_src="$(printf '%s\n' "$real_fn_src" | sed 's/{ exec {LAND_LOCK_FD}>&-; } 2>\/dev\/null/exec {LAND_LOCK_FD}>\&- 2>\/dev\/null/')"
  if [ -z "$real_fn_src" ] || [ "$mutant_fn_src" = "$real_fn_src" ]; then
    echo "  FAIL could not extract/mutate release_land_lock_fd's real source from $0 -- selftest and production have drifted"; fail=1
  fi
  buggy_survives="$(
    {
      eval "$mutant_fn_src"
      exec {LAND_LOCK_FD}>/dev/null
      release_land_lock_fd
      echo stderr-alive >&2
    } 2>&1 1>/dev/null
  )"
  if [ -z "$buggy_survives" ]; then
    echo "  ok   MUTATION CAUGHT: reverting release_land_lock_fd to the old bare exec silences this process's own stderr (B2b)"
  else
    echo "  FAIL the bare-exec mutation should have silenced stderr too, but got: [$buggy_survives]"; fail=1
  fi

  # RedHat NO-GO 16486, B2' (fourth round): the two tests above pin release_land_lock_fd's OWN
  # body, but RedHat measured that reverting land_one's CALL SITES (the two cleanup() definitions,
  # or acquire_land_lock's own fd-close) back to an inline bare `exec {LAND_LOCK_FD}>&- 2>/dev/null`
  # left every one of the 55 prior cases green -- nothing pinned that the call sites actually call
  # the function. Two textual (comment-stripped) pins on $0 itself, scoped to production code only
  # (excluding this --selftest block's own string literals, which quote the bug pattern on purpose).
  n=$((n + 1))
  prod_src="$(awk '
    /^if \[ "\$\{1:-\}" = "--selftest" \]; then$/ { in_st = 1 }
    in_st { if ($0 == "fi") { in_st = 0 }; next }
    /^release_land_lock_fd\(\) \{$/ { in_fn = 1 }
    in_fn { if ($0 == "}") { in_fn = 0 }; next }
    { print }
  ' "$0" | grep -v '^[[:space:]]*#')"
  # M3 (WhiteHat2 NO-GO 30647): `grep -qE` exits the instant it finds a match, closing its end of
  # the pipe -- under `set -o pipefail` (this file's own top line), the printf writer then dies of
  # SIGPIPE (rc 141) and pipefail reports the PIPELINE's status as that 141, not grep's 0, flipping
  # a genuine match to "not found". Measured: with land_batch's own +384 lines added, $prod_src grew
  # past the point where this flips, and this pin went flaky-false-negative on an ACTUAL regression
  # (the thing it exists to catch). `grep -c` never exits early -- it reads to EOF to count matching
  # lines -- so the pipe never closes underneath printf. Same fix at line ~674 below.
  if [ "$(printf '%s\n' "$prod_src" | grep -cE 'exec \{LAND_LOCK_FD\}>&-')" -gt 0 ]; then
    echo "  FAIL found a bare 'exec {LAND_LOCK_FD}>&-' in production code outside release_land_lock_fd (B2')"; fail=1
  else
    echo "  ok   no bare exec {LAND_LOCK_FD}>&- exists outside release_land_lock_fd anywhere in production code (B2')"
  fi

  n=$((n + 1))
  cleanup_bodies="$(printf '%s\n' "$prod_src" | awk '
    /cleanup\(\) \{.*\}/ { print; next }
    /cleanup\(\) \{[[:space:]]*$/ { p = 1; print; next }
    p { print }
    p && /^[[:space:]]*}[[:space:]]*$/ { p = 0 }
  ')"
  cleanup_defs="$(printf '%s\n' "$cleanup_bodies" | grep -c 'cleanup() {')"
  cleanup_calls="$(printf '%s\n' "$cleanup_bodies" | grep -c 'release_land_lock_fd')"
  # Card 6ec8e9d8 added land_batch(), which defines its OWN two cleanup() stages (lock-only, then
  # lock+worktree) on the same pattern as land_one's -- so the count grew from 2 to 4. The actual
  # property this pin protects (no cleanup() closure skips release_land_lock_fd) is defs==calls,
  # not a fixed headcount; >=2 keeps this from vacuously passing at 0.
  if [ "$cleanup_defs" -ge 2 ] && [ "$cleanup_defs" -eq "$cleanup_calls" ]; then
    echo "  ok   every cleanup() definition (land_one + land_batch) calls release_land_lock_fd, not an inline exec (B2', count=$cleanup_defs)"
  else
    echo "  FAIL expected every cleanup() definition to call release_land_lock_fd, got defs=$cleanup_defs calls=$cleanup_calls"; fail=1
  fi

  # Card 3731c807, QA2's own 4th mutant (cd3e577b comment 16517) vs. RedHat's Q1 (comment 16520):
  # the two claims were measured to be about DIFFERENT mutations, not the same one. RedHat's Q1
  # reverts acquire_land_lock's own fd-close back to a bare exec -- caught above by the B2' pin,
  # because that pin greps for the bare-exec STRING anywhere outside release_land_lock_fd. QA2's
  # mutant instead DELETES acquire_land_lock's own release_land_lock_fd call outright, leaving no
  # bare exec and no cleanup() mutation for either existing B2' pin to see -- confirmed by hand:
  # that deletion left all 57 prior cases green. Closes the gap with a pin that is actually scoped
  # to this one call site (the two above only cover release_land_lock_fd's own body and land_one's
  # two cleanup() definitions, never acquire_land_lock's).
  n=$((n + 1))
  acquire_body="$(printf '%s\n' "$prod_src" | awk '
    /^acquire_land_lock\(\) \{$/ { p = 1; next }
    p && /^}$/ { p = 0; next }
    p { print }
  ')"
  acquire_calls="$(printf '%s\n' "$acquire_body" | grep -c 'release_land_lock_fd')"
  if [ "$acquire_calls" -eq 1 ]; then
    echo "  ok   acquire_land_lock's own failed-flock path calls release_land_lock_fd exactly once (QA2 4th mutant, cd3e577b 16517)"
  else
    echo "  FAIL expected acquire_land_lock to call release_land_lock_fd exactly once, got calls=$acquire_calls (a deleted call site reads 0 here -- QA2's 4th mutant)"; fail=1
  fi

  # Card 3731c807 (RedHat 16520, Q2/Q3): every pin above reads TEXT -- it counts how many times a
  # call site mentions release_land_lock_fd, never whether calling it actually releases anything.
  # RedHat's own note: "a szoveg-pin a hivas szoveget szamolja, nem a viselkedest." This case drops
  # the text entirely and checks the OS-level effect: a held flock must become acquirable by a
  # SEPARATE process only AFTER release_land_lock_fd runs, never before. The sensitivity half (the
  # "before" check) proves the harness can tell a held lock from a released one at all -- without
  # it, a release_land_lock_fd that silently did nothing would still read as a pass.
  n=$((n + 1))
  behavioral_lock_file="$(mktemp)"
  behavioral_rc=0
  (
    exec {LAND_LOCK_FD}>>"$behavioral_lock_file" || exit 10
    flock -n "$LAND_LOCK_FD" || exit 10
    # Held: a second, independent flock on the same path must be refused.
    flock -n "$behavioral_lock_file" true 2>/dev/null && exit 11
    release_land_lock_fd
    # Released: a second, independent flock on the same path must now succeed.
    flock -n "$behavioral_lock_file" true 2>/dev/null || exit 12
    exit 0
  )
  behavioral_rc=$?
  rm -f "$behavioral_lock_file"
  if [ "$behavioral_rc" -eq 0 ]; then
    echo "  ok   release_land_lock_fd actually releases the OS-level flock -- a second flock on the same file only succeeds afterward (behavioral, not text-pin, RedHat 16520 Q2/Q3)"
  else
    echo "  FAIL behavioral lock-release check failed (rc=$behavioral_rc: 10=setup, 11=lock was never truly held before release, 12=still held after release)"; fail=1
  fi

  # Card 3731c807 (Designated: line on early exit paths): card_designated_gates_agree's own
  # CARD_DESIGNATED_GATES_CSV global must never carry a value forward from an EARLIER call once a
  # LATER call fails before it can read anything real -- otherwise land_one's "Designated:
  # ${CARD_DESIGNATED_GATES_CSV:-nincs kijelolve}" comment would post a stale or unrelated value as
  # if this call had actually determined it. Simulates a prior successful-looking call by
  # pre-seeding the variable, then forces the earliest possible failure (an unreadable token file)
  # and checks the sentinel replaced it rather than surviving untouched.
  n=$((n + 1))
  CARD_DESIGNATED_GATES_CSV="cybered,qa,qa2"
  GATE_CHECK_TOKEN_FILE="/nonexistent/$$/no-such-token" card_designated_gates_agree "whatever" "deadbeef" >/dev/null 2>&1
  case "$CARD_DESIGNATED_GATES_CSV" in
    *ismeretlen*)
      echo "  ok   an unreadable-token early exit resets CARD_DESIGNATED_GATES_CSV to the unknown sentinel, not a leftover value"
      ;;
    *)
      echo "  FAIL CARD_DESIGNATED_GATES_CSV should have been reset to the unknown sentinel, got: [$CARD_DESIGNATED_GATES_CSV]"; fail=1
      ;;
  esac

  # Card 5d9731cd: "Teszt: 3 parhuzamos szimulalt landolas, a sorrend = indulasi sorrend."
  # Three REAL background processes (not three sequential calls in this one process) simulate 3
  # concurrent landings: each races to take a ticket at the same instant, then stays alive
  # (sleeping) exactly like a real land_one waiter would while it holds its ticket -- this is what
  # proves land_lock_take_ticket's counter increment is atomic under genuine concurrency (not just
  # a single-threaded simulation) AND that land_lock_is_head's pid-liveness reaping does not treat
  # a still-queueing waiter as dead.
  n=$((n + 1))
  tq_base="$(mktemp -u)"
  tq_out="$(mktemp -d)"
  export -f land_lock_take_ticket >/dev/null 2>&1
  tq_pids=()
  for tq_i in 1 2 3; do
    ( LAND_LOCK_FILE="$tq_base" bash -c 'land_lock_take_ticket >"$1"; sleep 20' _ "$tq_out/$tq_i" 2>/dev/null ) &
    tq_pids+=("$!")
  done
  for _tq_wait in $(seq 1 100); do
    [ -s "$tq_out/1" ] && [ -s "$tq_out/2" ] && [ -s "$tq_out/3" ] && break
    sleep 0.05
  done
  tq_a="$(cat "$tq_out/1")"; tq_b="$(cat "$tq_out/2")"; tq_c="$(cat "$tq_out/3")"
  tq_seqs="$(printf '%s\n' "$tq_a" "$tq_b" "$tq_c" | sed -E 's@.*/([0-9]{12})\.[0-9]+\.[^.]+$@\1@' | LC_ALL=C sort | sed 's/^0*//')"
  if [ "$tq_seqs" = "$(printf '1\n2\n3\n')" ] && [ -n "$tq_a" ] && [ -n "$tq_b" ] && [ -n "$tq_c" ]; then
    echo "  ok   3 genuinely parallel (backgrounded) ticket-takers got distinct, gapless sequence numbers 1,2,3 -- the counter increment is atomic under real concurrency"
  else
    echo "  FAIL expected 3 parallel ticket-takers to get exactly {1,2,3}, got seqs=[$(printf '%s ' $tq_seqs)] tickets=[$tq_a][$tq_b][$tq_c]"; fail=1
  fi
  # Service order must follow TICKET order (ticket number = indulasi sorrend, the order the
  # atomic counter assigned them), never arrival-of-retry luck: with all 3 tickets still live,
  # only the lowest-numbered one may report itself head; once it is removed (simulating that
  # waiter being served and moving on), the next-lowest becomes head, then the last one. The 3
  # background waiters are still alive (sleeping) at this point, so this is a real check against
  # land_lock_reap_stale_tickets too, not just against an already-empty queue.
  n=$((n + 1))
  LAND_LOCK_FILE="$tq_base"
  tq_sorted="$(printf '%s\n' "$tq_a" "$tq_b" "$tq_c" | LC_ALL=C sort)"
  tq_first="$(printf '%s\n' "$tq_sorted" | sed -n 1p)"
  tq_second="$(printf '%s\n' "$tq_sorted" | sed -n 2p)"
  tq_third="$(printf '%s\n' "$tq_sorted" | sed -n 3p)"
  tq_order_ok=1
  land_lock_is_head "$tq_first" || tq_order_ok=0
  land_lock_is_head "$tq_second" && tq_order_ok=0
  land_lock_is_head "$tq_third" && tq_order_ok=0
  rm -f "$tq_first"
  land_lock_is_head "$tq_second" || tq_order_ok=0
  land_lock_is_head "$tq_third" && tq_order_ok=0
  rm -f "$tq_second"
  land_lock_is_head "$tq_third" || tq_order_ok=0
  if [ "$tq_order_ok" -eq 1 ]; then
    echo "  ok   with 3 simulated landings, service order (land_lock_is_head) follows ticket/indulasi sorrend exactly: lowest-numbered first, then the next, then the last"
  else
    echo "  FAIL service order did not follow ticket order -- land_lock_is_head picked a non-head ticket or missed the real head at some step"; fail=1
  fi
  for tq_pid in "${tq_pids[@]}"; do kill "$tq_pid" 2>/dev/null; done
  # The two cases above pin land_lock_is_head/land_lock_take_ticket's OWN behavior, but land_one
  # could still skip calling them -- e.g. revert to the old `while ! acquire_land_lock; do` and
  # every waiter is back to racing the raw flock on retry, exactly the starvation this card fixes.
  # Text-pin on land_one's actual wait-loop condition (same B2'-style call-site pin as
  # release_land_lock_fd's, below), scoped to production code only.
  n=$((n + 1))
  # M3: same SIGPIPE/pipefail hazard as the B2' pin above -- `grep -c` instead of `grep -q`.
  if [ "$(printf '%s\n' "$prod_src" | grep -cE 'while ! \{ land_lock_is_head "\$land_lock_ticket" && acquire_land_lock; \}; do')" -gt 0 ]; then
    echo "  ok   land_one's wait loop still gates acquire_land_lock on land_lock_is_head (card 5d9731cd)"
  else
    echo "  FAIL land_one's wait loop no longer gates acquire_land_lock on land_lock_is_head -- the FIFO fix for card 5d9731cd is not wired in"; fail=1
  fi
  # Sensitivity: confirm this pin actually catches the old bug class (anyone can be "head"), not
  # just a renamed no-op. Mutates land_lock_is_head's OWN source extracted from $0 to the vacuous
  # always-true shape and re-checks the ordering assertion above would then wrongly pass for the
  # non-head ticket too.
  n=$((n + 1))
  real_head_src="$(awk '/^land_lock_is_head\(\) \{$/{p=1} p{print} p&&/^}$/{exit}' "$0")"
  mutant_head_src="$(printf '%s\n' "$real_head_src" | sed 's/\[ "\$head" = "\$my_ticket" \]/true/')"
  if [ -z "$real_head_src" ] || [ "$mutant_head_src" = "$real_head_src" ]; then
    echo "  FAIL could not extract/mutate land_lock_is_head's real source from $0 -- selftest and production have drifted"; fail=1
  else
    ( eval "$mutant_head_src"; land_lock_is_head "$tq_second" )
    if [ $? -eq 0 ]; then
      echo "  ok   MUTATION CAUGHT: a vacuous (always-true) land_lock_is_head would wrongly let a non-head ticket proceed -- the real check does not"
    else
      echo "  FAIL the vacuous mutant should have returned true for a non-head ticket too; it did not, so this pin is not sensitive"; fail=1
    fi
  fi
  rm -rf "$tq_base" "$tq_base.tickets" "$tq_base.seq" "$tq_base.seq.lock" "$tq_out" 2>/dev/null

  # card 1ce1059a (81c6fbb5 round 2 residual, QA2 28921 + CYBERSEC GO 28925 Q1b): the ticket FILE
  # write must happen BEFORE the seq-lock is released -- land_lock_take_ticket already does this,
  # but nothing pinned the ORDER itself; a regression that swapped them (release first, write
  # second) would pass every test above untouched. Splices an injected (test-only) sleep into the
  # REAL source extracted from $0 (not a hand-reconstructed copy, same technique as the
  # land_lock_is_head mutant above), runs it in the background, and polls mid-delay: the real
  # order must show the ticket file already present AND the seq lock still held; the reorder
  # mutant (release, then the same delay, then the write) must NOT.
  n=$((n + 1))
  real_tt_src="$(awk '/^land_lock_take_ticket\(\) \{$/{p=1} p{print} p&&/^}$/{exit}' "$0")"
  tt_if_idx=-1; tt_release_idx=-1
  if [ -n "$real_tt_src" ]; then
    mapfile -t tt_lines <<<"$real_tt_src"
    for tt_i in "${!tt_lines[@]}"; do
      case "${tt_lines[$tt_i]}" in
        *'if : >"$ticket_dir/$ticket"; then'*) [ "$tt_if_idx" -lt 0 ] && tt_if_idx="$tt_i" ;;
        *'{ exec {seq_fd}>&-; } 2>/dev/null'*) [ "$tt_if_idx" -ge 0 ] && [ "$tt_release_idx" -lt 0 ] && tt_release_idx="$tt_i" ;;
      esac
    done
  fi
  if [ "$tt_if_idx" -lt 0 ] || [ "$tt_release_idx" -ne $((tt_if_idx + 1)) ]; then
    echo "  FAIL could not locate the write-then-release adjacency in land_lock_take_ticket -- selftest and production have drifted"; fail=1
  else
    tt_real_delayed=("${tt_lines[@]:0:$((tt_if_idx + 1))}" '    sleep "$TQ_DELAY"' "${tt_lines[@]:$((tt_if_idx + 1))}")
    tt_mutant=("${tt_lines[@]:0:$tt_if_idx}" "${tt_lines[$tt_release_idx]}" '    sleep "$TQ_DELAY"' "${tt_lines[$tt_if_idx]}" "${tt_lines[@]:$((tt_release_idx + 1))}")
    real_tt_delayed_src="$(printf '%s\n' "${tt_real_delayed[@]}")"
    mutant_tt_src="$(printf '%s\n' "${tt_mutant[@]}")"
    if [ "$real_tt_delayed_src" = "$mutant_tt_src" ]; then
      echo "  FAIL the reorder mutant is identical to the delayed-real source -- this pin is not sensitive"; fail=1
    else
      tt_base="$(mktemp -u)"
      ( eval "$real_tt_delayed_src"; LAND_LOCK_FILE="$tt_base" TQ_DELAY=3 land_lock_take_ticket >/dev/null 2>&1 ) &
      tt_real_pid=$!
      sleep 1
      tt_real_ticket_exists=0; [ -n "$(ls "$tt_base.tickets" 2>/dev/null)" ] && tt_real_ticket_exists=1
      exec {tt_fd}>>"$tt_base.seq.lock"
      if flock -n "$tt_fd"; then tt_real_lock_held=0; flock -u "$tt_fd"; else tt_real_lock_held=1; fi
      exec {tt_fd}>&-
      kill "$tt_real_pid" 2>/dev/null; wait "$tt_real_pid" 2>/dev/null
      rm -rf "$tt_base.tickets" "$tt_base.seq" "$tt_base.seq.lock" 2>/dev/null
      if [ "$tt_real_ticket_exists" -eq 1 ] && [ "$tt_real_lock_held" -eq 1 ]; then
        echo "  ok   land_lock_take_ticket writes the ticket file before releasing the seq lock (mid-delay: ticket present, lock still held)"
      else
        echo "  FAIL expected the ticket file to exist AND the seq lock to still be held mid-delay (ticket_exists=$tt_real_ticket_exists lock_held=$tt_real_lock_held)"; fail=1
      fi

      n=$((n + 1))
      tt_base2="$(mktemp -u)"
      ( eval "$mutant_tt_src"; LAND_LOCK_FILE="$tt_base2" TQ_DELAY=3 land_lock_take_ticket >/dev/null 2>&1 ) &
      tt_mut_pid=$!
      sleep 1
      tt_mut_ticket_exists=0; [ -n "$(ls "$tt_base2.tickets" 2>/dev/null)" ] && tt_mut_ticket_exists=1
      exec {tt_fd2}>>"$tt_base2.seq.lock"
      if flock -n "$tt_fd2"; then tt_mut_lock_held=0; flock -u "$tt_fd2"; else tt_mut_lock_held=1; fi
      exec {tt_fd2}>&-
      kill "$tt_mut_pid" 2>/dev/null; wait "$tt_mut_pid" 2>/dev/null
      rm -rf "$tt_base2.tickets" "$tt_base2.seq" "$tt_base2.seq.lock" 2>/dev/null
      if [ "$tt_mut_ticket_exists" -eq 1 ] && [ "$tt_mut_lock_held" -eq 1 ]; then
        echo "  FAIL MUTATION NOT CAUGHT: the release-before-write reorder mutant should have shown the lock already free and/or the ticket not yet written mid-delay, but it matched the real (good) state"; fail=1
      else
        echo "  ok   MUTATION CAUGHT: swapping write and release (release first) leaves the lock free and/or the ticket missing mid-delay -- the real ordering does not"
      fi
    fi
  fi

  # card 81c6fbb5 (5d9731cd follow-up, CYBERSEC GO 28780 Q2b): a ticket named with pid part "0"
  # used to be immortal, because `kill -0 0` sends to the CALLER's own process group and always
  # succeeds. Red-on-4aa472b37 + green-on-the-fix, both against the REAL functions of each commit
  # (not a hand-reconstructed copy), extracted via `git show` from this same object store (the
  # worktree shares .git with $MAIN, so the pre-fix blob is reachable without a network fetch).
  n=$((n + 1))
  q2b_base="$(mktemp -u)"
  mkdir -p "$q2b_base.tickets"
  : >"$q2b_base.tickets/000000000001.0"
  old_reap_src="$(git -C "$MAIN" show 4aa472b37:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_reap_stale_tickets\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_reap_src" ]; then
    echo "  FAIL could not extract the pre-fix land_lock_reap_stale_tickets from commit 4aa472b37 -- cannot prove red-before-fix"; fail=1
  else
    ( LAND_LOCK_FILE="$q2b_base"; eval "$old_reap_src"; land_lock_reap_stale_tickets )
    if [ -e "$q2b_base.tickets/000000000001.0" ]; then
      echo "  ok   RED CONFIRMED ON 4aa472b37: a pid-0 ticket survives the pre-fix reap (kill -0 0 always succeeds)"
    else
      echo "  FAIL the pre-fix reap should have left the pid-0 ticket in place (it did not -- the red-before-fix premise is wrong)"; fail=1
    fi
  fi
  rm -rf "$q2b_base.tickets"
  mkdir -p "$q2b_base.tickets"
  : >"$q2b_base.tickets/000000000001.0.unknown"
  ( LAND_LOCK_FILE="$q2b_base"; land_lock_reap_stale_tickets )
  if [ -e "$q2b_base.tickets/000000000001.0.unknown" ]; then
    echo "  FAIL the fixed land_lock_reap_stale_tickets should have removed the pid-0 ticket, it did not"; fail=1
  else
    echo "  ok   GREEN ON THE FIX: a pid-0 ticket is removed unconditionally, no kill -0 0 self-group false-alive (card 81c6fbb5 Q2b)"
  fi
  rm -rf "$q2b_base.tickets" "$q2b_base.seq" "$q2b_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 Q2a: a ticket whose pid was recycled (the pid is alive, but belongs to a DIFFERENT
  # process than the one that took the ticket) must still be reaped. Simulated with this process's
  # own pid ($$, genuinely alive) but a deliberately WRONG recorded start time -- exactly what a
  # ticket looks like after its pid got reused, since the new owner's start time never matches the
  # old ticket's recorded one. A positive control (this process's OWN correct ticket) proves the fix
  # is not just "remove everything live-pid".
  n=$((n + 1))
  q2a_base="$(mktemp -u)"
  mkdir -p "$q2a_base.tickets"
  : >"$q2a_base.tickets/000000000001.$$"
  old_reap_src="$(git -C "$MAIN" show 4aa472b37:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_reap_stale_tickets\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_reap_src" ]; then
    echo "  FAIL could not extract the pre-fix land_lock_reap_stale_tickets from commit 4aa472b37 -- cannot prove red-before-fix"; fail=1
  else
    ( LAND_LOCK_FILE="$q2a_base"; eval "$old_reap_src"; land_lock_reap_stale_tickets )
    if [ -e "$q2a_base.tickets/000000000001.$$" ]; then
      echo "  ok   RED CONFIRMED ON 4aa472b37: the pre-fix reap only checks pid liveness, so a recycled-pid ticket (same pid, wrong owner) survives forever"
    else
      echo "  FAIL the pre-fix reap should have left this live-pid ticket in place (it did not -- the red-before-fix premise is wrong)"; fail=1
    fi
  fi
  rm -rf "$q2a_base.tickets"
  mkdir -p "$q2a_base.tickets"
  own_start="$(land_lock_pid_starttime "$$")" || own_start="unknown"
  : >"$q2a_base.tickets/000000000001.$$.999999999999"
  : >"$q2a_base.tickets/000000000002.$$.$own_start"
  ( LAND_LOCK_FILE="$q2a_base"; land_lock_reap_stale_tickets )
  q2a_ok=1
  [ -e "$q2a_base.tickets/000000000001.$$.999999999999" ] && q2a_ok=0
  [ -e "$q2a_base.tickets/000000000002.$$.$own_start" ] || q2a_ok=0
  if [ "$q2a_ok" -eq 1 ]; then
    echo "  ok   GREEN ON THE FIX: a recycled-pid ticket (wrong recorded start time) is reaped, a ticket with the correct start time for the same live pid survives (card 81c6fbb5 Q2a)"
  else
    echo "  FAIL expected the wrong-start-time ticket reaped and the correct-start-time ticket kept; got wrong-start exists=$([ -e "$q2a_base.tickets/000000000001.$$.999999999999" ] && echo yes || echo no), correct-start exists=$([ -e "$q2a_base.tickets/000000000002.$$.$own_start" ] && echo yes || echo no)"; fail=1
  fi
  rm -rf "$q2a_base.tickets" "$q2a_base.seq" "$q2a_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 Q1a: a deleted/corrupted seq counter file must not let a new arrival outrank
  # tickets already queued -- the floor for the next number is max(counter, any ticket already on
  # disk) + 1, not the counter alone. Red-on-4aa472b37 first (same extraction technique as Q2a/Q2b
  # above), then green on the fix, against the same fixture.
  n=$((n + 1))
  q1a_base="$(mktemp -u)"
  mkdir -p "$q1a_base.tickets"
  : >"$q1a_base.tickets/000000000005.1"
  rm -f "$q1a_base.seq" 2>/dev/null
  old_take_src="$(git -C "$MAIN" show 4aa472b37:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_take_ticket\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_take_src" ]; then
    echo "  FAIL could not extract the pre-fix land_lock_take_ticket from commit 4aa472b37 -- cannot prove red-before-fix"; fail=1
  else
    old_ticket="$( ( LAND_LOCK_FILE="$q1a_base"; eval "$old_take_src"; land_lock_take_ticket ) )"
    old_seq="$(basename "$old_ticket" 2>/dev/null | sed -E 's/^([0-9]{12})\..*/\1/' | sed 's/^0*//')"
    rm -f "$old_ticket" 2>/dev/null
    if [ "${old_seq:-0}" -le 5 ]; then
      echo "  ok   RED CONFIRMED ON 4aa472b37: a missing seq file resets the counter to 0, so the pre-fix next ticket (seq $old_seq) outranks the already-queued seq-5 ticket"
    else
      echo "  FAIL the pre-fix land_lock_take_ticket should have produced seq <= 5 on a missing counter file, got $old_seq -- the red-before-fix premise is wrong"; fail=1
    fi
  fi
  q1a_new_ticket="$(LAND_LOCK_FILE="$q1a_base" land_lock_take_ticket)"
  q1a_new_seq="$(basename "$q1a_new_ticket" | sed -E 's/^([0-9]{12})\..*/\1/' | sed 's/^0*//')"
  if [ "${q1a_new_seq:-0}" -gt 5 ]; then
    echo "  ok   GREEN ON THE FIX: a missing seq counter file does not let a new arrival outrank an already-queued higher ticket (got seq $q1a_new_seq, card 81c6fbb5 Q1a)"
  else
    echo "  FAIL expected the new ticket's seq to be > 5 (the existing queued ticket), got $q1a_new_seq"; fail=1
  fi
  rm -rf "$q1a_base.tickets" "$q1a_base.seq" "$q1a_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 T1, mutant 1/4: the post-acquire ticket cleanup (land_one, success path) must run
  # right after the wait loop exits, BEFORE the announced-check -- without it, a land_with_retry
  # retry takes a NEW ticket while the OLD one (still on disk, same live pid) outranks it forever,
  # since nothing is polling to remove the old one. Context-anchored (the bare string
  # `rm -f "$land_lock_ticket" 2>/dev/null` appears twice in production code -- this one and the
  # give-up one below -- so each pin is scoped to its own surrounding block, not a bare count).
  n=$((n + 1))
  postacq_block="$(printf '%s\n' "$prod_src" | awk '/^    sleep "\$LAND_LOCK_POLL_S"$/{p=1} p{print} p&&/^  if \[ "\$land_lock_announced" -eq 1 \]; then$/{exit}')"
  if printf '%s\n' "$postacq_block" | grep -qF 'rm -f "$land_lock_ticket" 2>/dev/null'; then
    echo "  ok   land_one removes its own ticket right after the wait loop exits (success path), before the announced-check (card 81c6fbb5 T1)"
  else
    echo "  FAIL land_one's success path no longer removes its own ticket right after the wait loop -- a retry would queue behind its own live ticket until the cap"; fail=1
  fi

  # T1, mutant 2/4: same cleanup on the give-up (timeout) path, so an agent that stops waiting does
  # not leave a ghost ticket blocking everyone behind it for up to LAND_LOCK_WAIT_MAX_S more.
  n=$((n + 1))
  giveup_block="$(printf '%s\n' "$prod_src" | awk '/if \[ "\$land_lock_waited" -ge "\$LAND_LOCK_WAIT_MAX_S" \]; then$/{p=1} p{print} p&&/GIVING UP/{exit}')"
  if printf '%s\n' "$giveup_block" | grep -qF 'rm -f "$land_lock_ticket" 2>/dev/null'; then
    echo "  ok   land_one removes its own ticket on the give-up (timeout) path too (card 81c6fbb5 T1)"
  else
    echo "  FAIL land_one's give-up path no longer removes its own ticket -- a timed-out waiter would leave a ghost ticket blocking the queue"; fail=1
  fi

  # T1, mutants 3/4 and 4/4: land_lock_is_head must actually reap before checking who is head --
  # tested behaviorally (not just a text pin), against two shapes of the same regression: the CALL
  # being removed from is_head's body, and the call staying but land_lock_reap_stale_tickets itself
  # being gutted into a no-op. Both must leave a dead ticket permanently blocking a live one.
  n=$((n + 1))
  t1_base="$(mktemp -u)"
  mkdir -p "$t1_base.tickets"
  ( : ) & t1_dead_pid=$!
  wait "$t1_dead_pid" 2>/dev/null
  : >"$t1_base.tickets/000000000001.$t1_dead_pid.unknown"
  : >"$t1_base.tickets/000000000002.$$.$own_start"
  t1_live_ticket="$t1_base.tickets/000000000002.$$.$own_start"
  # mutant 3/4: the reap call removed from is_head's body.
  real_is_head_src="$(awk '/^land_lock_is_head\(\) \{$/{p=1} p{print} p&&/^}$/{exit}' "$0")"
  mutant_no_call_src="$(printf '%s\n' "$real_is_head_src" | grep -vF 'land_lock_reap_stale_tickets')"
  if [ -z "$real_is_head_src" ] || [ "$mutant_no_call_src" = "$real_is_head_src" ]; then
    echo "  FAIL could not extract/mutate land_lock_is_head's real source from $0 -- selftest and production have drifted"; fail=1
  else
    mutant3_result="$( ( LAND_LOCK_FILE="$t1_base"; eval "$mutant_no_call_src"; land_lock_is_head "$t1_live_ticket" && echo yes || echo no ) )"
    if [ "$mutant3_result" = "no" ]; then
      echo "  ok   MUTATION CAUGHT: removing the reap call from land_lock_is_head leaves a dead ticket permanently blocking a live one (card 81c6fbb5 T1, mutant 3/4)"
    else
      echo "  FAIL removing the reap call from land_lock_is_head should have left the dead ticket blocking the live one; it did not reproduce"; fail=1
    fi
  fi
  # mutant 4/4: the call stays, but land_lock_reap_stale_tickets itself is gutted into a no-op.
  mutant4_result="$( ( LAND_LOCK_FILE="$t1_base"; land_lock_reap_stale_tickets() { :; }; land_lock_is_head "$t1_live_ticket" && echo yes || echo no ) )"
  if [ "$mutant4_result" = "no" ]; then
    echo "  ok   MUTATION CAUGHT: gutting land_lock_reap_stale_tickets into a no-op leaves the same dead ticket permanently blocking a live one (card 81c6fbb5 T1, mutant 4/4)"
  else
    echo "  FAIL gutting land_lock_reap_stale_tickets into a no-op should have left the dead ticket blocking the live one; it did not reproduce"; fail=1
  fi
  # Sanity: the REAL (unmutated) functions must resolve this same fixture correctly -- otherwise the
  # two mutation checks above would be vacuous (always "no" regardless of the mutation).
  real_result="$( ( LAND_LOCK_FILE="$t1_base"; land_lock_is_head "$t1_live_ticket" && echo yes || echo no ) )"
  if [ "$real_result" != "yes" ]; then
    echo "  FAIL the real (unmutated) land_lock_is_head should resolve the live ticket as head once the dead one is reaped -- it did not, so mutants 3/4 and 4/4 above are vacuous"; fail=1
  fi
  rm -rf "$t1_base.tickets" "$t1_base.seq" "$t1_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 N1 (CYBERSEC NO-GO 28862, regression caught in re-gate): a stray non-numeric
  # file in the ticket directory must not crash the floor-scan arithmetic and refuse to issue a
  # new ticket. Red-on-2d9a0e50f (the PREVIOUS round's commit, not 4aa472b37 -- the floor-scan
  # loop that has this bug did not exist until this card, so 4aa472b37 cannot demonstrate it).
  n=$((n + 1))
  n1_base="$(mktemp -u)"
  mkdir -p "$n1_base.tickets"
  : >"$n1_base.tickets/notes.txt"
  : >"$n1_base.tickets/abc.1.x"
  : >"$n1_base.tickets/12abc.5.x"
  : >"$n1_base.tickets/-5.1.x"
  old_take_src="$(git -C "$MAIN" show 2d9a0e50f:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_take_ticket\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_take_src" ]; then
    echo "  FAIL could not extract the pre-N1-fix land_lock_take_ticket from commit 2d9a0e50f -- cannot prove red-before-fix"; fail=1
  else
    old_n1_result="$( ( LAND_LOCK_FILE="$n1_base"; eval "$old_take_src"; land_lock_take_ticket 2>/dev/null; echo "rc=$?" ) )"
    if printf '%s\n' "$old_n1_result" | grep -q 'rc=0'; then
      echo "  FAIL the pre-fix take_ticket should have failed (rc!=0) with a stray non-numeric file in the ticket dir -- the red-before-fix premise is wrong, got: $old_n1_result"; fail=1
    else
      echo "  ok   RED CONFIRMED ON 2d9a0e50f: a stray non-numeric file in the ticket dir crashes the pre-fix floor-scan arithmetic, take_ticket fails"
    fi
  fi
  n1_new_ticket="$(LAND_LOCK_FILE="$n1_base" land_lock_take_ticket)"
  if [ -n "$n1_new_ticket" ] && [ -e "$n1_new_ticket" ]; then
    echo "  ok   GREEN ON THE FIX: stray non-numeric files in the ticket dir are skipped (not crashed on) by the floor scan, take_ticket still issues a ticket (card 81c6fbb5 N1)"
  else
    echo "  FAIL take_ticket should still have issued a ticket with stray non-numeric files present, got: [$n1_new_ticket]"; fail=1
  fi
  rm -rf "$n1_base.tickets" "$n1_base.seq" "$n1_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 N2 (CYBERSEC NO-GO 28862): the pid-0 fix (Q2b) only matched the single
  # character "0" by string comparison -- zero-padded spellings ("00", a dotless all-zero name)
  # still reach `kill -0` with the caller's own process-group semantics and survive. Red-on-
  # 2d9a0e50f, same extraction technique as N1.
  n=$((n + 1))
  n2_base="$(mktemp -u)"
  mkdir -p "$n2_base.tickets"
  : >"$n2_base.tickets/000000000001.00.unknown"
  : >"$n2_base.tickets/000000000000"
  old_reap_src="$(git -C "$MAIN" show 2d9a0e50f:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_reap_stale_tickets\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_reap_src" ]; then
    echo "  FAIL could not extract the pre-N2-fix land_lock_reap_stale_tickets from commit 2d9a0e50f -- cannot prove red-before-fix"; fail=1
  else
    ( LAND_LOCK_FILE="$n2_base"; eval "$old_reap_src"; land_lock_reap_stale_tickets )
    if [ -e "$n2_base.tickets/000000000001.00.unknown" ] || [ -e "$n2_base.tickets/000000000000" ]; then
      echo "  ok   RED CONFIRMED ON 2d9a0e50f: a zero-padded (\"00\") or dotless-zero pid ticket survives the pre-fix string-only \"0\" check"
    else
      echo "  FAIL the pre-fix reap should have left at least one zero-padded/dotless-zero ticket in place -- the red-before-fix premise is wrong"; fail=1
    fi
  fi
  rm -rf "$n2_base.tickets"
  mkdir -p "$n2_base.tickets"
  : >"$n2_base.tickets/000000000001.00.unknown"
  : >"$n2_base.tickets/000000000000"
  ( LAND_LOCK_FILE="$n2_base"; land_lock_reap_stale_tickets )
  if [ -e "$n2_base.tickets/000000000001.00.unknown" ] || [ -e "$n2_base.tickets/000000000000" ]; then
    echo "  FAIL the fixed reap should have removed every zero-valued pid spelling (zero-padded, dotless), at least one survived"; fail=1
  else
    echo "  ok   GREEN ON THE FIX: zero-padded and dotless-zero pid tickets are reaped via a numeric comparison, not a bare string match (card 81c6fbb5 N2)"
  fi
  rm -rf "$n2_base.tickets" "$n2_base.seq" "$n2_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 N3 (CYBERSEC NO-GO 28862): a LIVE ticket written by the format this card's
  # PREVIOUS round shipped (two fields, "seq.pid", no third start-time field) must not be
  # misread as "recorded_start = the pid itself" and reaped out from under a still-queueing
  # waiter running the older code during a mixed-version rollout. Red-on-2d9a0e50f.
  n=$((n + 1))
  n3_base="$(mktemp -u)"
  mkdir -p "$n3_base.tickets"
  : >"$n3_base.tickets/000000000001.$$"
  old_reap_src="$(git -C "$MAIN" show 2d9a0e50f:store/marveen-land.sh 2>/dev/null | awk '/^land_lock_reap_stale_tickets\(\) \{$/{p=1} p{print} p&&/^}$/{exit}')"
  if [ -z "$old_reap_src" ]; then
    echo "  FAIL could not extract the pre-N3-fix land_lock_reap_stale_tickets from commit 2d9a0e50f -- cannot prove red-before-fix"; fail=1
  else
    ( LAND_LOCK_FILE="$n3_base"; eval "$old_reap_src"; land_lock_reap_stale_tickets )
    if [ -e "$n3_base.tickets/000000000001.$$" ]; then
      echo "  FAIL the pre-fix reap should have wrongly removed this live legacy-format ticket -- the red-before-fix premise is wrong"; fail=1
    else
      echo "  ok   RED CONFIRMED ON 2d9a0e50f: a LIVE two-field legacy ticket (no start-time field) is wrongly reaped (recorded_start misread as the pid itself, mismatches the live start)"
    fi
  fi
  rm -rf "$n3_base.tickets"
  mkdir -p "$n3_base.tickets"
  : >"$n3_base.tickets/000000000001.$$"
  ( LAND_LOCK_FILE="$n3_base"; land_lock_reap_stale_tickets )
  if [ -e "$n3_base.tickets/000000000001.$$" ]; then
    echo "  ok   GREEN ON THE FIX: a live two-field legacy ticket survives (dots-count detects the missing start field, pid-liveness-only check applies) (card 81c6fbb5 N3)"
  else
    echo "  FAIL the fixed reap should have kept this live legacy-format ticket, it removed it instead"; fail=1
  fi
  rm -rf "$n3_base.tickets" "$n3_base.seq" "$n3_base.seq.lock" 2>/dev/null

  # card 81c6fbb5 Q3 (CYBERSEC NO-GO 28862, "I do NOT accept the residual as written"): the three
  # fleet-test subshells in land_one must close their OWN copy of LAND_LOCK_FD before running
  # fleet-test (and its vitest workers), so a kill -9'd lander no longer leaves the develop lock
  # held by a surviving grandchild. Card 9d1ee327 (TERM-deferral fix) moved all 4 of these
  # subshells behind run_fg_killable() (a backgrounded subshell + `wait`, interruptible instead of
  # a plain foreground subshell) -- the FD-close moved WITH them, into run_fg_killable's own body
  # (one place now, not re-typed per call site), so the pin checks two things: that
  # run_fg_killable's body still closes the fd before cd/eval, and that the 3 fleet-test call
  # sites (the TEST_CMD override is a 4th, separate call site, not counted here) actually go
  # through run_fg_killable with the fleet-test command.
  n=$((n + 1))
  q3_fd_close_in_wrapper="$(printf '%s\n' "$prod_src" | grep -cF 'cd "$dir" && release_land_lock_fd && eval "$cmd"')"
  q3_fleet_test_fd_close_count="$(printf '%s\n' "$prod_src" | grep -cF 'run_fg_killable "$wt" "$MAIN/store/fleet-test.sh --ref $merge_sha"')"
  q3_fleet_test_fd_close_count=$((q3_fleet_test_fd_close_count + $(printf '%s\n' "$prod_src" | grep -cF 'run_fg_killable "$wt" "$wt/store/fleet-test.sh --ref $merge_sha"')))
  if [ "$q3_fd_close_in_wrapper" -ge 1 ] && [ "$q3_fleet_test_fd_close_count" -ge 3 ]; then
    echo "  ok   all 3 fleet-test subshells in land_one close their own copy of LAND_LOCK_FD before running fleet-test, via run_fg_killable (card 81c6fbb5 Q3, card 9d1ee327)"
  else
    echo "  FAIL expected all 3 fleet-test subshell call sites to close LAND_LOCK_FD before eval, found $q3_fleet_test_fd_close_count"; fail=1
  fi

  # card 81c6fbb5 N4 (CYBERSEC NO-GO 28862, test gap): land_lock_pid_starttime must read the
  # CORRECT /proc/<pid>/stat field (22 overall, field 20 after the comm paren) -- a wrong-field
  # mutant (e.g. field 19 instead of 20) was not caught by any existing case, because every
  # fixture compared the helper's OWN output against itself (self-consistent but not externally
  # verified). This compares against an INDEPENDENT parse of the same /proc file (python3, not
  # the function under test) for this process's own pid, so a field-index mutation in either
  # implementation would disagree with the other.
  n=$((n + 1))
  n4_own_start="$(land_lock_pid_starttime "$$")"
  n4_independent_start="$(python3 -I -c "
import sys
with open('/proc/$$/stat') as f:
    line = f.read()
rest = line.rsplit(')', 1)[1].split()
print(rest[19])
" 2>/dev/null)"
  if [ -n "$n4_own_start" ] && [ "$n4_own_start" = "$n4_independent_start" ]; then
    echo "  ok   land_lock_pid_starttime reads the same field an INDEPENDENT /proc/<pid>/stat parse does -- a wrong-field mutation would disagree (card 81c6fbb5 N4)"
  else
    echo "  FAIL land_lock_pid_starttime ([$n4_own_start]) disagrees with an independent /proc/\$\$/stat parse ([$n4_independent_start])"; fail=1
  fi

  # card 07f1fe6e delta (CYBERSEC GO 29326 L2): marveen-land-run-fg-killable.selftest.sh was not
  # referenced from here, from package.json, or from any src/ test -- its TERM/M2/HUP pins never
  # ran unless someone invoked the file by hand. It exercises real signals and timing (not inline
  # assertions like the cases above), so it runs as a subprocess and its PASS/FAIL folds into this
  # run's totals.
  rfk_script="$(dirname "$0")/marveen-land-run-fg-killable.selftest.sh"
  if [ -f "$rfk_script" ]; then
    rfk_out="$(bash "$rfk_script" 2>&1)"; rfk_rc=$?
    rfk_cases=$(printf '%s\n' "$rfk_out" | grep -c '^  ok \|^  FAIL ')
    n=$((n + rfk_cases))
    printf '%s\n' "$rfk_out" | grep '^  ok \|^  FAIL '
    printf '%s\n' "$rfk_out" | grep -q '^  FAIL ' && fail=1
    # M1 fix (card 07f1fe6e delta, CYBERSEC GO 29356 M1): a FATAL inside the nested script exits 1
    # without printing any '  FAIL' line, so grep never fires and the vacuous run reads as PASS.
    [ "$rfk_rc" -eq 0 ] || { echo "  FAIL marveen-land-run-fg-killable.selftest.sh exited $rfk_rc (FATAL or crash -- see output above)"; fail=1; }
    # Minimum case count guards against a silent early-exit that produces zero output lines:
    # the nested script currently has 7 cases; fewer means it bailed before finishing.
    [ "$rfk_cases" -ge 7 ] || { echo "  FAIL rfk_cases=$rfk_cases < 7 expected -- nested selftest bailed early or its output format changed"; fail=1; }
  else
    echo "  FAIL marveen-land-run-fg-killable.selftest.sh not found next to $0 -- wiring broken"; fail=1
  fi

  # Card d5638d28 round 3 (RedHat NO-GO 32245 F4d), ported from cleancore-land.sh's own parity
  # cases: one end-to-end refusal case for THIS lander's own degraded-orchestrator guard -- the
  # shared lib's unit behaviour is already covered by degraded-orchestrator-land-guard.selftest.sh,
  # but nothing proved marveen-land.sh actually wires check_degraded_orchestrator_guard in BEFORE
  # it would otherwise proceed. The guard runs before argument parsing, so no real MAIN/git
  # fixture is needed -- a fixture cardId/sha is enough.
  n=$((n+1))
  DGSW="$(mktemp -d)/switch.json"
  printf '{"enabled": true}' > "$DGSW"
  out="$(DEGRADED_ORCHESTRATOR_SWITCH="$DGSW" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run 2>&1)"
  rc=$?
  case "$out" in
    *"degraded-orchestrator mode is ON"*) [ "$rc" = 3 ] || { echo "  FAIL degraded-orchestrator guard wired in: wrong exit code $rc"; fail=1; } ;;
    *) echo "  FAIL degraded-orchestrator guard wired in: guard never fired: $out"; fail=1 ;;
  esac

  # Card d5638d28 round 4 (CYBERED NO-GO 32270 Finding 2): the F4d case above only ever tried
  # no --actor at all -- RedHat's own mutant (widening the shared lib's actor allowlist to accept
  # ANY non-empty name) left this selftest green, because nothing here ever supplied an --actor.
  # Card 2ba008f2 round 3: pin a nonexistent MIKROB_SESSION_OUTAGE_PATH so this case (and the
  # non-owner one below) do not depend on whether a REAL outage happens to be active right now.
  NOOUT="$(mktemp -d)/no-outage.json"
  n=$((n+1))
  out="$(DEGRADED_ORCHESTRATOR_SWITCH="$DGSW" MIKROB_SESSION_OUTAGE_PATH="$NOOUT" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run --actor mikrob 2>&1)"
  case "$out" in
    *"degraded-orchestrator mode is ON"*) echo "  FAIL degraded-orchestrator owner bypass: --actor mikrob was still refused: $out"; fail=1 ;;
  esac

  n=$((n+1))
  out="$(DEGRADED_ORCHESTRATOR_SWITCH="$DGSW" MIKROB_SESSION_OUTAGE_PATH="$NOOUT" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run --actor someone-else 2>&1)"
  rc=$?
  case "$out" in
    *"degraded-orchestrator mode is ON"*) [ "$rc" = 3 ] || { echo "  FAIL degraded-orchestrator non-owner actor: wrong exit code $rc"; fail=1; } ;;
    *) echo "  FAIL degraded-orchestrator non-owner actor: guard did not refuse a non-owner --actor: $out"; fail=1 ;;
  esac

  # Card 2ba008f2 round 3 (WhiteHat2 probe on origin/develop): the --actor mikrob bypass above
  # must NOT apply while a session outage is active, even though the switch itself is ON -- same
  # "refused outright during outage" rule as src/kanban-force-actors.ts's isForceActor().
  OUTJ="$(mktemp -d)/outage.json"
  printf '{"active": true, "heartbeat": %s}' "$(date +%s)" > "$OUTJ"
  n=$((n+1))
  out="$(DEGRADED_ORCHESTRATOR_SWITCH="$DGSW" MIKROB_SESSION_OUTAGE_PATH="$OUTJ" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run --actor mikrob 2>&1)"
  rc=$?
  case "$out" in
    *"degraded-orchestrator mode is ON"*) [ "$rc" = 3 ] || { echo "  FAIL degraded-orchestrator owner bypass during outage: wrong exit code $rc"; fail=1; } ;;
    *) echo "  FAIL degraded-orchestrator owner bypass during outage: --actor mikrob was NOT refused while the session outage marker is active: $out"; fail=1 ;;
  esac

  # Same outage marker, but the switch itself is OFF: the bypass is irrelevant here (no ON state
  # to bypass), so the lander must proceed normally -- an outage must not turn an OFF switch into
  # a refusal on its own.
  DGSWOFF="$(mktemp -d)/switch-off.json"
  printf '{"enabled": false}' > "$DGSWOFF"
  n=$((n+1))
  out="$(DEGRADED_ORCHESTRATOR_SWITCH="$DGSWOFF" MIKROB_SESSION_OUTAGE_PATH="$OUTJ" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run --actor mikrob 2>&1)"
  case "$out" in
    *"degraded-orchestrator mode is ON"*) echo "  FAIL switch OFF during outage: lander refused even though the switch itself is OFF: $out"; fail=1 ;;
  esac

  # Round 4 (CYBERSEC NO-GO 32558 F1): _session_outage_active's python3 subprocess crashing (an
  # uncaught exception's default exit 1, a kill 137, a segfault 139) must refuse the --actor
  # mikrob bypass, same as a fresh active marker -- the old `[ $? = 0 ]` read let any non-zero,
  # non-intended exit fall through to "not active", wrongly granting the bypass. The PATH stub
  # below crashes ONLY the outage-check's own inline script (matched by a string unique to it,
  # "FileNotFoundError", that the switch-file reader's script never contains) and passes every
  # other python3 invocation through to the real interpreter, so the switch check itself still
  # runs correctly and this pins the outage check specifically, not a side effect of the switch
  # read also failing.
  CRASHBIN="$(mktemp -d)"
  REAL_PYTHON3="$(command -v python3)"
  cat > "$CRASHBIN/python3" <<STUBEOF
#!/bin/sh
for a in "\$@"; do
  case "\$a" in
    *FileNotFoundError*) exit "\${STUB_CRASH_CODE:-1}" ;;
  esac
done
exec "$REAL_PYTHON3" "\$@"
STUBEOF
  chmod +x "$CRASHBIN/python3"
  for code in 1 137 139; do
    n=$((n+1))
    out="$(STUB_CRASH_CODE=$code PATH="$CRASHBIN:$PATH" DEGRADED_ORCHESTRATOR_SWITCH="$DGSW" MIKROB_SESSION_OUTAGE_PATH="$OUTJ" bash "$0" fixturecard deadbeefdeadbeefdeadbeefdeadbeefdeadbeef --dry-run --actor mikrob 2>&1)"
    rc=$?
    case "$out" in
      *"degraded-orchestrator mode is ON"*) [ "$rc" = 3 ] || { echo "  FAIL outage-check python3 crash (exit $code) refuses: wrong exit code $rc"; fail=1; } ;;
      *) echo "  FAIL outage-check python3 crash (exit $code) refuses: --actor mikrob was NOT refused: $out"; fail=1 ;;
    esac
  done
  rm -rf "$CRASHBIN"
  rm -rf "$(dirname "$DGSW")"

  # Card cf03d401 (MikroB, urgent): a straight before/after `wc -l` equality check races every
  # OTHER concurrent land, which legitimately appends its own started/heartbeat/finished lines to
  # this SAME live file via land-run-journal.sh while this selftest is still running (measured:
  # fullstack f8fde8e9 v3 got 103777 want 103773, diff 4; fron-ted f1e33cfb retry3 got 104257 want
  # 104253 -- both refused with nothing actually wrong). The guard's real intent (comment above)
  # is narrower than "the file must not change": it only needs to catch THIS selftest run leaking
  # its own fixture rows through the live path instead of $LAND_RUN_JOURNAL_FILE. So check content,
  # not count -- scan only the lines appended since this run started, for this run's own markers
  # (the literal "fixturecard" card id every fixture invocation above uses, and this run's own
  # tmpdir path, which would appear if LAND_RUN_JOURNAL_FILE's value itself got logged verbatim by
  # a leaking line). A concurrent sibling's real rows never contain either string.
  _SELFTEST_DEFAULT_JOURNAL_LINES_AFTER="$([ -f "$_SELFTEST_DEFAULT_JOURNAL" ] && wc -l < "$_SELFTEST_DEFAULT_JOURNAL" || echo 0)"
  _SELFTEST_LEAKED_LINE=""
  if [ "$_SELFTEST_DEFAULT_JOURNAL_LINES_AFTER" -gt "$_SELFTEST_DEFAULT_JOURNAL_LINES_BEFORE" ]; then
    _SELFTEST_LEAKED_LINE="$(tail -n "+$((_SELFTEST_DEFAULT_JOURNAL_LINES_BEFORE + 1))" "$_SELFTEST_DEFAULT_JOURNAL" 2>/dev/null \
      | grep -F -e "fixturecard" -e "$_SELFTEST_JOURNAL_TMPDIR" || true)"
  fi
  t "the LIVE land-runs.jsonl journal (default path) gained no fixture row from this --selftest run" \
    "$([ -n "$_SELFTEST_LEAKED_LINE" ] && echo "LEAKED" || echo "clean")" \
    "clean"
  rm -rf "$_SELFTEST_JOURNAL_TMPDIR"

  # Card 0589b2d6: pin the resolved value land_set_fleet_test_lock_wait actually exports, not the
  # source text (guards-that-pin-behaviour) -- run in a subshell so the export never escapes into
  # the rest of this selftest run.
  n=$((n+1))
  _0589_default="$(unset FLEET_TEST_LOCK_WAIT; land_set_fleet_test_lock_wait; echo "$FLEET_TEST_LOCK_WAIT")"
  [ "$_0589_default" = "$LAND_FLEET_LOCK_WAIT_S" ] \
    || { echo "  FAIL land_set_fleet_test_lock_wait (no pre-set FLEET_TEST_LOCK_WAIT): got [$_0589_default] want [$LAND_FLEET_LOCK_WAIT_S]"; fail=1; }

  n=$((n+1))
  _0589_override="$(export FLEET_TEST_LOCK_WAIT=42; land_set_fleet_test_lock_wait; echo "$FLEET_TEST_LOCK_WAIT")"
  [ "$_0589_override" = "42" ] \
    || { echo "  FAIL land_set_fleet_test_lock_wait (caller pre-set FLEET_TEST_LOCK_WAIT=42): got [$_0589_override] want [42]"; fail=1; }

  n=$((n+1))
  _0589_label3="$(fleet_test_refusal_label 3)"
  case "$_0589_label3" in
    *LOCK-TIMEOUT*) : ;;
    *) echo "  FAIL fleet_test_refusal_label(3) does not mention LOCK-TIMEOUT: got [$_0589_label3]"; fail=1 ;;
  esac

  n=$((n+1))
  _0589_label1="$(fleet_test_refusal_label 1)"
  [ -z "$_0589_label1" ] \
    || { echo "  FAIL fleet_test_refusal_label(1) (a real red test, not a precondition refusal) should be empty: got [$_0589_label1]"; fail=1; }

  echo "selftest: $n case(s), $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
  exit $fail
fi

[ -d "$MAIN/.git" ] || die 3 "$MAIN is not a git repository"
DEFAULT_BRANCH="$(g symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's@^origin/@@')"
[ -n "$DEFAULT_BRANCH" ] || DEFAULT_BRANCH="develop"
# OVERRIDE-ONLY SENTINEL (cards 88a0a5e1 / 03cff5c1). This used to hardcode $MAIN/store/fleet-test.sh
# here -- always the LIVE copy, regardless of what the landing itself changes. Two consequences,
# named separately by the two cards but one defect: (a) a landing that fixes a BUG in fleet-test.sh's
# own bash logic never gets verified against its own fix, only the stale live copy; (b) if the live
# copy is the one that's BROKEN, it blocks landing its own repair -- a chicken-and-egg deadlock
# (Cybersec, card 03cff5c1). The real default is now computed per-agent inside land_one, from that
# agent's own merge worktree ($wt), so the copy that runs is always the MERGE RESULT's own
# fleet-test.sh. MARVEEN_LAND_TEST still overrides globally (the selftest's stub), read once here.
TEST_CMD="${MARVEEN_LAND_TEST:-}"
# fleet-test.sh posts PAUSED-SEMAPHORE / RESUMED-SEMAPHORE to the landing agent's card while it
# queues for a shared CPU slot (card 492a6d5c). It cannot find that card on its own -- it takes a
# ref, not an agent -- so the caller that DOES know which agent it is landing for passes the name.
# Exported rather than argument-passed so MARVEEN_LAND_TEST overrides keep working unchanged.
export FLEET_TEST_AGENT=""
# Card f1b3f2f0. Same seam as MARVEEN_LAND_TEST and for the same reason: the selftest must exercise
# the rebuild branch without running a real 16s tsc against the live install.
BUILD_CMD="${MARVEEN_LAND_BUILD:-npm run build}"
MAX_ATTEMPTS="${MARVEEN_LAND_MAX_ATTEMPTS:-3}"
# card cd3e577b (F1, software-factory phase b8ac0ef1): set by the top-level `--card` invocation
# below, never otherwise. Tells land_one's success path to ALSO post the Gate-SHA onto the card it
# just landed, instead of only printing it for a human to copy -- the copy-paste step is exactly
# where the 51-card vacuous-Gate-SHA class (card 0711c19b, see the comment on `gate_sha` further
# down) kept entering.
CARD_BRANCH_MODE=0
# card cd3e577b R1 (MikroB decision, comment 16277 on cd3e577b): a --card landing's gate-verdict
# check runs in refuse mode (see land_one below), never report -- set only by the top-level --card
# invocation's own --allow-ungated flag, mirroring cleancore-land.sh's ALLOW_UNGATED exactly.
CARD_ALLOW_UNGATED=0
# card cd3e577b, RedHat NO-GO 16322 non-blocking R1 + MikroB decision 16324 ("--allow-ungated
# hagyjon kommentet a kartyan: ki, mikor, miert"): an ungated --card landing used to leave no trace
# on the card at all (measured: zero "ungated" comments on it), only a line in the script's own
# stdout nobody reads later. --allow-ungated-reason lets the caller say WHY in the open; _note_
# ungated_landing (defined after kanban-comment-lib.sh is sourced below) posts who/when/why.
CARD_ALLOW_UNGATED_REASON=""

# card b20d2062 (FELADAT, parent ca32423a): --card-mode-only, OFF by default. A card branch that
# picks up a conflict-free develop-drift merge after its REVIEW sha was gated moves AHEAD of that
# sha with a "non-churn" file touched (gate_sha_tip_check's own exclusion list is only
# package.json/DECISIONS.md/README.md) and gets REFUSED today -- 5 real incidents on one day
# (e2425f05, 11c6cab4, 1c8f6d25, 0c03aa06, f3343af0), every one needing a manual MikroB decision +
# gate-verdict restatement + REVIEW pointer + usually a force-close. This flag lets
# gate_sha_tip_check run the SAME two checks MikroB/Cybered ran by hand (merge-only range with an
# empty --remerge-diff on every commit, and byte-identical "card's own files") before refusing, and
# post the same kind of carry-forward comment a human would have. Absence of this flag is
# byte-identical to before this card.
CARD_ALLOW_CARRY_FORWARD=0

# ONE LANDING AT A TIME, MACHINE-WIDE (card 24d1543f). Measured 2026-09-18 14:30-15:40: two
# `--all` sweeps plus 3 per-agent landings plus 2 CleanCore suites plus gate vitests all in flight
# together -- backend3 lost the push race 3 times in a row, and the harness memory-guard killed 3
# of backend2's background jobs (loadavg 15-20). fleet-test.sh's own internal lock (card 2f0c7d24)
# already serialises the VITEST PORTION machine-wide, but the surrounding merge/seam-check/lockfile
# work in land_one is not covered by it, and neither is the push itself -- two landings can still
# both build a merge, both pass fleet-test (each in its own turn), and then race each other's push,
# which is recoverable (card 65657bad's retry) but not free: each lost race is a full re-merge +
# re-fleet-test. This lock removes the race at the source: only one land_one body (merge through
# push) runs at a time, everyone else queues. `--all`'s own sweep loop is already sequential
# in-process (see the usage comment above); this lock is what also serialises it against a SEPARATE
# marveen-land.sh invocation (another `--all` sweep, or a direct per-agent call) running at the same
# time -- exactly the incident shape. Same PAUSED/RESUMED-SEMAPHORE courtesy as the CleanCore CPU
# pool (card 492a6d5c), via the same shared library, so a long queue does not look like a stuck card
# (rule 3/3a).
LAND_LOCK_FILE="${MARVEEN_LAND_DEVELOP_LOCK_FILE:-$MAIN/store/.marveen-land-develop.lock}"
LAND_LOCK_WAIT_MAX_S="${MARVEEN_LAND_DEVELOP_LOCK_WAIT_MAX_S:-7200}"
LAND_LOCK_POLL_S="${MARVEEN_LAND_DEVELOP_LOCK_POLL_S:-10}"
LAND_LOCK_KEEPALIVE_S="${MARVEEN_LAND_DEVELOP_LOCK_KEEPALIVE_S:-300}"
# A LOCK DIRECTORY WE CANNOT WRITE MUST SAY SO (same reasoning as cleancore-suite-run.sh's own
# LOCK_DIR check). Without this, acquire_land_lock's `: >>"$LAND_LOCK_FILE"` would fail every single
# poll and land_one would queue silently forever, indistinguishable from a real lock-holder, until
# the wait-max timeout finally reports a misleading "another landing holds the develop lock".
LAND_LOCK_DIR="$(dirname "$LAND_LOCK_FILE")"
[ -d "$LAND_LOCK_DIR" ] || die 3 "landing lock directory '$LAND_LOCK_DIR' does not exist -- refusing to run rather than silently queueing forever. Set MARVEEN_LAND_DEVELOP_LOCK_FILE."
KANBAN_COMMENT_AGENT=""
export KANBAN_COMMENT_AGENT
# shellcheck source=./kanban-comment-lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kanban-comment-lib.sh"

# card cd3e577b, MikroB decision 16324: every time --allow-ungated actually tolerates a missing/
# non-AGREE verdict, say so ON THE CARD -- who (the landing agent), when (the comment's own
# timestamp), why (the specific check's reason plus the caller's own --allow-ungated-reason, if
# given). Best-effort like every other kanban_comment* call; never fails the landing itself.
_note_ungated_landing() {
  local agent="$1" card="$2" why="$3"
  local reason_line="(nincs kulon indok megadva a hivashoz)"
  [ -n "$CARD_ALLOW_UNGATED_REASON" ] && reason_line="$CARD_ALLOW_UNGATED_REASON"
  kanban_comment_on "$card" "UNGATED LANDING (--allow-ungated, $agent)

Ok: $why. Indok a hivastol: $reason_line" "$agent"
}

# Sets LAND_LOCK_FD (global, deliberately not `local` -- same shape as fleet-test.sh's own
# acquire_cpu_slot/CPU_FD) on success.
acquire_land_lock() {
  : >>"$LAND_LOCK_FILE" 2>/dev/null || return 1
  exec {LAND_LOCK_FD}>>"$LAND_LOCK_FILE" || return 1
  if flock -n "$LAND_LOCK_FD"; then return 0; fi
  # RedHat NO-GO 16486, B2': route this fd-close through release_land_lock_fd too, so there is
  # exactly ONE place in production code that closes LAND_LOCK_FD with a bare exec (the function
  # itself) -- a selftest pin below greps for that invariant across the whole file.
  release_land_lock_fd
  return 1
}

# _carry_forward_ok (card b20d2062): the two git facts MikroB/Cybered verified BY HAND on all 5 of
# today's drift-merge incidents, now mechanical. Only called from gate_sha_tip_check's AHEAD-with-
# non-churn branch, and only when --allow-carry-forward is set.
#
# Usage: _carry_forward_ok <gate_sha> <branch>
# Returns: 0 (carry-forward holds, $_CARRY_FORWARD_DETAIL set) | 1 (does not hold, caller falls
# through to the ordinary REFUSED path unchanged; $_CARRY_FORWARD_DETAIL set to WHY, for the
# --dry-run/verbose trail only, never shown as a refusal reason -- the ordinary one already is).
#
# Check 1: walking ONLY the card's own first-parent chain from branch back to (not including)
# gate_sha, every commit encountered is a plain 2-parent merge -- NOT "every commit in the whole
# gate_sha..branch range is a merge": that range also contains, via the merge's SECOND parent,
# every bit of unrelated history origin/develop picked up from everyone else since gate_sha, which
# is normal and must never be penalised (that is the entire POINT of a drift merge). What must
# never appear on the card's OWN first-parent line is a genuine authored commit -- that needs an
# actual re-gate, it cannot carry forward.
# Check 2 (only reached if check 1 holds): for EACH such merge, `git show --remerge-diff` is empty
# -- a hand-resolved conflict is not what this card covers.
# Check 3: "the card's own files" = the diff between merge-base(gate_sha, origin/$DEFAULT_BRANCH)
# and gate_sha (this reproduces, exactly, the 3 files MikroB/Cybered named by hand on e2425f05:
# store/wsl-cleanup.sh, store/wsl-cleanup.selftest.sh, store/wsl-home-cleanup.selftest.sh). Those
# files must be byte-identical between gate_sha and branch.
_carry_forward_ok() {
  local gate_sha="$1" branch="$2"
  _CARRY_FORWARD_DETAIL=""

  local -a _cf_mainline
  mapfile -t _cf_mainline < <(g rev-list --first-parent "${gate_sha}..$branch" 2>/dev/null || true)
  if [ "${#_cf_mainline[@]}" -eq 0 ]; then
    _CARRY_FORWARD_DETAIL="nothing on the card's own first-parent line beyond gate_sha -- nothing to carry forward"
    return 1
  fi
  local _cf_m _cf_parent_count _cf_i _cf_p
  local -a _cf_parents
  for _cf_m in "${_cf_mainline[@]}"; do
    read -ra _cf_parents <<<"$(g rev-list --parents -n1 "$_cf_m" 2>/dev/null)"
    # rev-list --parents -n1 <sha> prints "<sha> <parent1> [<parent2> ...]" -- index 0 is the
    # commit itself, parents start at index 1.
    _cf_parent_count="${#_cf_parents[@]}"
    if [ "$(( _cf_parent_count - 1 ))" -lt 2 ]; then
      _CARRY_FORWARD_DETAIL="an authored (non-merge) commit is on the card's own first-parent line: $(g rev-parse --short "$_cf_m")"
      return 1
    fi
    # --format= (card b20d2062, measured): `git show --remerge-diff` ALWAYS prints the commit's own
    # header (commit/Merge/Author/Date/message) even when the diff body is empty, so a bare
    # `[ -n "$(g show --remerge-diff ...)" ]` is non-empty for every merge, clean or not -- caught
    # by this scenario's own happy-path selftest case going red on a genuinely conflict-free merge.
    local _cf_remerge _cf_remerge_rc=0
    _cf_remerge="$(g show --format= --remerge-diff "$_cf_m" 2>/dev/null)" || _cf_remerge_rc=$?
    # Cybered NO-GO 38261 F-2 / Cybersec NO-GO 38262 MEDIUM-2 (same finding): a git FAILURE here
    # (old git, missing object, a crash -- `2>/dev/null` swallows the message) printed no output
    # EITHER, so a bare `[ -n "$out" ]` read "git failed" the same as "git proved it clean" and
    # carried forward a merge nobody actually checked. Any non-zero exit refuses, same as a
    # non-empty diff.
    if [ "$_cf_remerge_rc" -ne 0 ]; then
      _CARRY_FORWARD_DETAIL="git show --remerge-diff failed (rc=$_cf_remerge_rc) on merge $(g rev-parse --short "$_cf_m") -- cannot prove it is clean"
      return 1
    fi
    if [ -n "$_cf_remerge" ]; then
      _CARRY_FORWARD_DETAIL="merge $(g rev-parse --short "$_cf_m") has a non-empty --remerge-diff (hand-resolved conflict)"
      return 1
    fi

    # Cybered NO-GO 38261 F-1 / Cybersec NO-GO 38262 HIGH-1 (same finding, both blocking): an empty
    # --remerge-diff only proves the merge is CONFLICT-FREE -- it says nothing about what the other
    # parent(s) brought in, because a clean merge of ANY branch (a side branch, another card's
    # unlanded work) has an empty remerge-diff too. "Develop drift" additionally requires every
    # parent beyond the first to already be reachable from origin/$DEFAULT_BRANCH -- true for a
    # drift merge FROM develop, false for a merge of unreviewed content from anywhere else.
    for (( _cf_i = 2; _cf_i < _cf_parent_count; _cf_i++ )); do
      _cf_p="${_cf_parents[$_cf_i]}"
      if ! g merge-base --is-ancestor "$_cf_p" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
        _CARRY_FORWARD_DETAIL="merge $(g rev-parse --short "$_cf_m") brings in $(g rev-parse --short "$_cf_p" 2>/dev/null || echo "$_cf_p"), which is not reachable from origin/$DEFAULT_BRANCH"
        return 1
      fi
    done
  done

  local _cf_base
  _cf_base="$(g merge-base "$gate_sha" "origin/$DEFAULT_BRANCH" 2>/dev/null)"
  if [ -z "$_cf_base" ]; then
    _CARRY_FORWARD_DETAIL="could not resolve merge-base($gate_sha, origin/$DEFAULT_BRANCH)"
    return 1
  fi
  # core.quotepath=false (Cybersec NO-GO 38262 MEDIUM-2): without it, git prints a non-ASCII (or
  # other quoted-worthy) path as a quoted C-string literal ("\303\251.sh"), which then matches no
  # real pathspec in the `diff --quiet` byte-identity check below -- a silent fail-open on exactly
  # the files this function exists to compare.
  local -a _cf_owned
  mapfile -t _cf_owned < <(g -c core.quotepath=false diff --name-only "$_cf_base" "$gate_sha" 2>/dev/null || true)
  if [ "${#_cf_owned[@]}" -eq 0 ]; then
    _CARRY_FORWARD_DETAIL="card's own file set (diff of merge-base($gate_sha, origin/$DEFAULT_BRANCH)..gate_sha) is empty -- nothing to compare"
    return 1
  fi
  if ! g -c core.quotepath=false diff --quiet "$gate_sha" "$branch" -- "${_cf_owned[@]}" 2>/dev/null; then
    _CARRY_FORWARD_DETAIL="card's own file(s) changed between $gate_sha and $branch: $(g -c core.quotepath=false diff --name-only "$gate_sha" "$branch" -- "${_cf_owned[@]}" | tr '\n' ' ')"
    return 1
  fi

  _CARRY_FORWARD_DETAIL="card's own first-parent line is merge-only (${#_cf_mainline[@]} merge commit(s)), all --remerge-diff empty; card's own file(s) (${_cf_owned[*]}) byte-identical between $gate_sha and $branch"
  return 0
}

# gate_sha_tip_check (card 9d9d5ab2): the e9e1e771/35f67e7d Gate-SHA tip-vs-REVIEW check, extracted
# out of land_one so land_batch's per-card loop can reuse the SAME logic instead of re-implementing
# it (CYBERSEC FOLLOW-UP-A on e9e1e771: land_batch had no such check at all, a BEHIND ref was
# accepted by --batch --dry-run).
#
# Usage: gate_sha_tip_check <card> <branch> <agent> <work_sha> <allow_ungated 0|1> [allow_carry_forward 0|1]
# Returns: 0 (no mismatch, or tolerated by allow_ungated, or carried forward) | 4 (refused, message
# already on stderr)
# Sets GATE_SHA_TIP_TOLERATED_REASON (global, non-empty iff rc=0 because allow_ungated tolerated a
# mismatch/unresolvable sha) -- the caller decides what to do with it (land_one calls
# _note_ungated_landing, land_batch folds it into surv_ungated_reason).
# Sets GATE_SHA_TIP_CARRY_FORWARD_DETAIL (global, non-empty iff rc=0 because --allow-carry-forward
# (card b20d2062) proved the AHEAD commit(s) are a content-identical develop-drift merge -- distinct
# from TOLERATED_REASON because this is not "tolerating a gap", it is "proving equivalence"; the
# caller (land_one) posts the carry-forward comment when this is non-empty.
gate_sha_tip_check() {
  local card="$1" branch="$2" agent="$3" work_sha="$4" allow_ungated="$5" allow_carry_forward="${6:-0}"
  GATE_SHA_TIP_TOLERATED_REASON=""
  GATE_SHA_TIP_CARRY_FORWARD_DETAIL=""
  GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA=""
  [ -n "$card" ] || return 0

  local _gsha_verdict; _gsha_verdict="$(card_review_gate_sha "$card")"
  local _gsha_kind="${_gsha_verdict%%|*}" _gsha_detail="${_gsha_verdict#*|}"
  # Card e4f493c2 round 3 (CYBERSEC NO-GO 40763 F-3 / CYBERSEC NO-GO 40774 F-1): NONE (no REVIEW/
  # Gate-SHA line at all -- nothing claimed) still skips this check unchanged, but UNREADABLE (the
  # latest REVIEW's own Gate-SHA line IS present and botched -- a claim was made, it just cannot be
  # read) must not get the same silent skip. Before this, both kinds printed NONE from the parser
  # and this single `[ = OK ] || return 0` line let either one through with no comparison at all --
  # the exact fail-open MikroB's binding Fix-Direction (comment 40745) asked to close. Same
  # --allow-ungated escape every other refusal in this function already uses.
  if [ "$_gsha_kind" = "UNREADABLE" ]; then
    if [ "$allow_ungated" = "1" ]; then
      say "$agent: Gate-SHA mismatch (card e4f493c2): card $card's latest REVIEW Gate-SHA line could not be read ($_gsha_detail) -- TOLERATED by --allow-ungated"
      GATE_SHA_TIP_TOLERATED_REASON="latest REVIEW's Gate-SHA line unreadable (card e4f493c2): $_gsha_detail"
      return 0
    fi
    echo "$agent: REFUSED -- card $card's latest REVIEW has a Gate-SHA line, but it could not" >&2
    echo "$agent: be read ($_gsha_detail). Fails CLOSED (card e4f493c2): an unreadable claim" >&2
    echo "$agent: cannot be told apart from a stale one. Post a REVIEW naming an unambiguous" >&2
    echo "$agent: sha, or override with --allow-ungated if this is deliberate." >&2
    return 4
  fi
  [ "$_gsha_kind" = "OK" ] || return 0

  # rule 4b's multi-commit Gate-SHA line names several commits the card's own work rides on
  # together (e.g. a fix + its docs commit); the LAST one is the newest claim this REVIEW makes.
  local -a _gsha_list; IFS=',' read -ra _gsha_list <<<"$_gsha_detail"
  local _latest_gate_sha="${_gsha_list[${#_gsha_list[@]}-1]}"
  _latest_gate_sha="${_latest_gate_sha// /}"
  [ -n "$_latest_gate_sha" ] || return 0

  # Card 35f67e7d: resolve the REVIEW's Gate-SHA to its full 40-char commit sha before comparing.
  # work_sha (the caller's) is already full; a short Gate-SHA naming the SAME commit failed the old
  # raw string compare and was then misread by the ancestry fallback as the tip being BEHIND --
  # false REFUSED, hit live landing both cf678d23 and 7c2f9564. An unresolvable or ambiguous Gate-
  # SHA refuses explicitly here too, never silently treated as "no mismatch".
  local _latest_gate_sha_resolved
  _latest_gate_sha_resolved="$(g rev-parse --verify "${_latest_gate_sha}^{commit}" 2>/dev/null)"
  if [ -z "$_latest_gate_sha_resolved" ]; then
    if [ "$allow_ungated" = "1" ]; then
      say "$agent: Gate-SHA mismatch (card 35f67e7d): card $card's latest REVIEW Gate-SHA '$_latest_gate_sha' does not resolve to a commit -- TOLERATED by --allow-ungated"
      GATE_SHA_TIP_TOLERATED_REASON="Gate-SHA '$_latest_gate_sha' unresolvable (card 35f67e7d)"
      return 0
    fi
    echo "$agent: REFUSED -- card $card's latest REVIEW Gate-SHA '$_latest_gate_sha'" >&2
    echo "$agent: does not resolve to a commit (unknown or ambiguous prefix) -- fails" >&2
    echo "$agent: CLOSED rather than silently skip the check (card 35f67e7d). Post a" >&2
    echo "$agent: REVIEW naming an unambiguous sha, or override with --allow-ungated if" >&2
    echo "$agent: this is deliberate." >&2
    return 4
  fi

  [ "$work_sha" != "$_latest_gate_sha_resolved" ] || return 0

  local _gsha_mismatch=""
  if g merge-base --is-ancestor "$work_sha" "$_latest_gate_sha_resolved" 2>/dev/null; then
    _gsha_mismatch="$branch (tip $(g rev-parse --short "$branch")) is BEHIND card $card's latest REVIEW Gate-SHA $_latest_gate_sha_resolved -- this ref was never updated to the sha the REVIEW actually claims (card e9e1e771, the 0ae1166e shape)"
  elif g merge-base --is-ancestor "$_latest_gate_sha_resolved" "$branch" 2>/dev/null; then
    local _gsha_non_churn
    _gsha_non_churn="$(g log --name-only --format= "${_latest_gate_sha_resolved}..$branch" \
      | awk 'NF' | sort -u | awk -F/ '{print $NF}' \
      | grep -vxE 'package\.json|DECISIONS\.md|README\.md' || true)"
    if [ -n "$_gsha_non_churn" ]; then
      # card b20d2062: before refusing, ask whether this AHEAD-ness is ONLY a conflict-free
      # develop-drift merge that never touched the card's own files -- the exact shape of 5 real
      # incidents (e2425f05, 11c6cab4, 1c8f6d25, 0c03aa06, f3343af0) that otherwise needed a
      # manual MikroB decision + gate restatement every time. Scoped to --card mode only by the
      # caller (land_one passes CARD_ALLOW_CARRY_FORWARD; land_batch always passes 0).
      if [ "$allow_carry_forward" = "1" ]; then
        # Cybered NO-GO 38261 F-3: pass the already-resolved work_sha, not the symbolic ref name
        # -- the proof below and the merge that later lands it must be about the exact SAME sha,
        # never two separate reads of a ref that could move in between.
        if _carry_forward_ok "$_latest_gate_sha_resolved" "$work_sha"; then
          say "$agent: carry-forward (card b20d2062): $_CARRY_FORWARD_DETAIL"
          GATE_SHA_TIP_CARRY_FORWARD_DETAIL="$_CARRY_FORWARD_DETAIL"
          GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA="$_latest_gate_sha_resolved"
          return 0
        fi
        say "$agent: carry-forward (card b20d2062) did not apply, falling through to the ordinary refusal: $_CARRY_FORWARD_DETAIL"
      fi
      _gsha_mismatch="$branch (tip $(g rev-parse --short "$branch")) is AHEAD of card $card's latest REVIEW Gate-SHA $_latest_gate_sha_resolved with a non-churn commit touching: $(echo "$_gsha_non_churn" | tr '\n' ' ') -- that commit was never reviewed/gated (card e9e1e771)"
    fi
  else
    _gsha_mismatch="$branch (tip $(g rev-parse --short "$branch")) does not contain card $card's latest REVIEW Gate-SHA $_latest_gate_sha_resolved at all (neither is an ancestor of the other) -- this card/<id> ref looks stale or unrelated (card e9e1e771)"
  fi
  [ -n "$_gsha_mismatch" ] || return 0

  if [ "$allow_ungated" = "1" ]; then
    say "$agent: Gate-SHA mismatch (card e9e1e771): $_gsha_mismatch -- TOLERATED by --allow-ungated"
    GATE_SHA_TIP_TOLERATED_REASON="Gate-SHA mismatch (card e9e1e771): $_gsha_mismatch"
    return 0
  fi
  echo "$agent: REFUSED -- Gate-SHA mismatch (card e9e1e771): $_gsha_mismatch." >&2
  echo "$agent: Fetch and branch -f card/$card to the Gate-SHA, or re-push and post a" >&2
  echo "$agent: new REVIEW naming the current tip, then re-run. Override with" >&2
  echo "$agent: --allow-ungated if this is deliberate." >&2
  return 4
}

land_one() {
  local agent="$1" dry="$2"
  # card cd3e577b (F1): a THIRD, optional argument overrides which branch gets landed -- the
  # top-level `--card <id>` mode (below) passes `card/<id>` here so a card-worktree branch (created
  # by agent-worktree-marveen.sh --card) lands on its own, structurally unable to carry another
  # card's commits along, instead of the shared agent/<agent>/work branch every other card on that
  # agent also commits to. Every other reference in this function already reads `$branch`, not
  # `$agent`, for the branch name, so this is the only line that needed to change.
  local branch="${3:-agent/${agent}/work}"
  # Scoped to this landing: --all lands several agents in one run, and a stale name here would post
  # one agent's queueing notice onto another agent's card.
  export FLEET_TEST_AGENT="$agent"
  # Card b7d8ecc4: every fleet-test.sh call this function runs (below) holds the develop-push lock
  # for its whole wait, so it must jump fleet-test's own queue ahead of non-land callers -- see
  # fleet-test.sh's FLEET_TEST_PRIORITY/fleet_test_is_head for why. Exported once here, inherited
  # by every run_fg_killable subshell/eval in this function.
  export FLEET_TEST_PRIORITY=land
  # Card 0589b2d6: see LAND_FLEET_LOCK_WAIT_S above for why a land needs a longer fleet-suite-lock
  # wait than fleet-test.sh's own 900s default. `:=` so a pre-set FLEET_TEST_LOCK_WAIT (selftest,
  # manual override) is never clobbered.
  export FLEET_TEST_LOCK_WAIT="${FLEET_TEST_LOCK_WAIT:-$LAND_FLEET_LOCK_WAIT_S}"
  # CYBERSEC NO-GO 42195 F-1 (HIGH): the land path must NEVER consume the author-iteration result
  # cache (card d9fdc25c) -- a merge sha is a predictable function of tree/parents/message/
  # identity/timestamp, so another agent (or a stale/accidental entry) could pre-plant a green
  # entry and make this landing's verdict skip the real suite entirely. The cache is for a lone
  # author re-running the same unlanded sha repeatedly; a land always needs a fresh run. Exported
  # once here, inherited by every run_fg_killable subshell/eval this function runs, same pattern
  # as FLEET_TEST_PRIORITY above.
  export FLEET_TEST_NO_CACHE=1
  KANBAN_COMMENT_AGENT="$agent"

  # card 2d27b27b: a distinct rc, not 0 -- 0 also means "genuinely landed, push verified" further
  # down in this function, and land_notify_finish mapped both to the same "LANDED" text. A caller
  # trusting that notice (or a closure sweep) would report a phantom landing for a branch that was
  # never even pushed. land_with_retry's `rc -ne 5` loop-guard is unaffected (6 != 5).
  g show-ref --verify --quiet "refs/heads/$branch" || { say "$agent: no branch $branch -- nothing to land"; return 6; }

  # Card a8a83d48 (F2.1.2): the branch tip BEFORE the merge commit -- what a REVIEW's Gate-SHA
  # names and what a gate actually verdicted on (see the big comment near "Gate-SHA: $gate_sha"
  # further down on why that is NOT the same as the pushed develop tip). Captured here, once, so
  # every path below (including the retry loop re-entering land_one) uses the same value.
  local work_sha; work_sha="$(g rev-parse "$branch")"

  LAND_LOCK_FD=""
  local land_lock_started land_lock_announced=0 land_lock_last_note land_lock_waited
  land_lock_started="$(date +%s)"; land_lock_last_note="$land_lock_started"
  # Card 5d9731cd: take a FIFO ticket before ever trying the mutex. Only the head of this queue
  # (land_lock_is_head) is allowed to call acquire_land_lock -- everyone else sleeps without
  # touching the flock at all, which is what makes service order follow ticket order instead of
  # poll-retry luck.
  local land_lock_ticket
  land_lock_ticket="$(land_lock_take_ticket)" || die 3 "could not create a landing-queue ticket under '$LAND_LOCK_FILE.tickets' -- refusing to run rather than silently queueing forever."
  while ! { land_lock_is_head "$land_lock_ticket" && acquire_land_lock; }; do
    land_lock_waited=$(( $(date +%s) - land_lock_started ))
    if [ "$land_lock_waited" -ge "$LAND_LOCK_WAIT_MAX_S" ]; then
      rm -f "$land_lock_ticket" 2>/dev/null
      [ "$land_lock_announced" -eq 1 ] && kanban_comment "INFO-ONLY RESUMED-SEMAPHORE (GIVING UP)

Nem kaptam landolasi zart ${LAND_LOCK_WAIT_MAX_S} masodperc alatt (kartya 24d1543f: egyszerre legfeljebb 1 landolas celozhatja origin/${DEFAULT_BRANCH}-ot). A landolas NEM futott le -- nincs pusholva, $branch erintetlen."
      echo "$agent: REFUSED -- could not acquire the landing lock after $((land_lock_waited / 60)) min (another landing is stuck holding it -- find it with 'fuser -v $LAND_LOCK_FILE'). Nothing pushed; $branch is untouched." >&2
      return 4
    fi
    if [ "$land_lock_announced" -eq 0 ]; then
      land_lock_announced=1
      echo "$agent: another landing holds the develop lock -- queueing (cap ${LAND_LOCK_WAIT_MAX_S}s)" >&2
      kanban_comment "INFO-ONLY PAUSED-SEMAPHORE

Egy masik landolas foglalja az origin/${DEFAULT_BRANCH}-ot celzo landolasi zart (kartya 24d1543f: egyszerre legfeljebb 1 landolas fut a merge+fleet-test+push ablakban, a tobbi var FIFO sorrendben, kartya 5d9731cd). Amint felszabadul, ez a landolas folytatodik, es RESUMED-SEMAPHORE kommentet kap.

Ez a komment azert van itt, hogy az updated_at mozogjon: a 3. szabaly szerint egy nem mozdulo in_progress kartya beragadtnak szamit, a 3a. szerint 60 perc utan testverre szall."
    elif [ $(( $(date +%s) - land_lock_last_note )) -ge "$LAND_LOCK_KEEPALIVE_S" ]; then
      land_lock_last_note="$(date +%s)"
      kanban_comment "INFO-ONLY PAUSED-SEMAPHORE (meg mindig sorban a landolasi zaron, $((land_lock_waited / 60)) perce)"
    fi
    sleep "$LAND_LOCK_POLL_S"
  done
  rm -f "$land_lock_ticket" 2>/dev/null
  if [ "$land_lock_announced" -eq 1 ]; then
    kanban_comment "INFO-ONLY RESUMED-SEMAPHORE

Megkaptam a landolasi zart $(( ( $(date +%s) - land_lock_started ) / 60 )) perc varakozas utan, a landolas folytatodik."
  fi

  # From here on every return path (including `die`'s exit -- closing on process exit is automatic,
  # but redefining `cleanup` below to ALSO remove the worktree needs a trap already in place) must
  # release the lock, so the trap is set right after acquiring it rather than threaded through every
  # early return by hand.
  # release_land_lock_fd (defined near the top of this file, see its own header for RedHat NO-GO
  # 16276 B2b and 16401 B2): the actual fd-close, pulled into its own function so --selftest can
  # test the real one.
  cleanup() { release_land_lock_fd; }
  trap cleanup RETURN

  g fetch -q origin "$DEFAULT_BRANCH" || die 3 "could not fetch origin/$DEFAULT_BRANCH"
  local base_sha; base_sha="$(g rev-parse "origin/$DEFAULT_BRANCH")"

  # Card 507e8167: before trusting "$branch is already an ancestor of origin/$DEFAULT_BRANCH" as
  # proof the card's own work is landed, check that $branch actually CONTAINS the sha the card's
  # latest REVIEW claims to be landing. A stale/leftover card/<id> ref (left over from an older,
  # unrelated card that reused the id, or never updated after a re-push) can be an ancestor of
  # develop for a completely different reason -- it happens to sit on some old, already-landed
  # commit -- and the plain ancestor check below could not tell the two apart. Only runs in
  # --card mode (LAND_CARD set); the ordinary agent/<agent>/work path has no single card to name.
  #
  # SCOPED TO THE "ALREADY LANDED" SHORTCUT ITSELF, not to every --card landing (CYBERSEC NO-GO
  # 29485, round 2, point 3's own fix caused a regression here first: refusing on an unreadable
  # REVIEW unconditionally broke every ordinary new landing too, most of which have no REVIEW
  # comment in this file's own test fixtures and never needed one for THIS check -- if $branch is
  # not yet an ancestor of develop, there is no "already landed" claim being made and nothing for
  # a stale ref to fake). So the ancestor check runs FIRST, and the REVIEW/stale-ref verification
  # only runs when it is about to matter: the branch already looks landed.
  if [ -n "$LAND_CARD" ] && g merge-base --is-ancestor "$branch" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
    local _review_verdict; _review_verdict="$(card_review_gate_sha "$LAND_CARD")"
    local _review_kind="${_review_verdict%%|*}" _review_detail="${_review_verdict#*|}"
    if [ "$_review_kind" = "OK" ]; then
      # V2 (CYBERSEC NO-GO 29485): a multi-sha `Gate-SHA: <old-sha-already-on-develop>, <real-new-
      # sha>` line satisfied the old "ANY sha is an ancestor" loop on the first, stale token,
      # breaking before it ever looked at the real one. Rule 4b's multi-commit line names several
      # commits this card's OWN work rides on together (comment 29465 on this very card: fix +
      # docs commit), and both are expected to be on $branch -- so this requires ALL of them.
      local _review_sha _review_sha_bad=""
      IFS=',' read -ra _review_sha_list <<<"$_review_detail"
      for _review_sha in "${_review_sha_list[@]}"; do
        if ! g cat-file -e "${_review_sha}^{commit}" 2>/dev/null \
          || ! g merge-base --is-ancestor "$_review_sha" "$branch" 2>/dev/null; then
          _review_sha_bad="$_review_sha"
          break
        fi
      done
      if [ -n "$_review_sha_bad" ]; then
        echo "$agent: REFUSED -- $branch (tip $(g rev-parse --short "$branch")) does not contain" >&2
        echo "         card $LAND_CARD's latest REVIEW Gate-SHA $_review_sha_bad (full set:" >&2
        echo "         $_review_detail). This card/<id> ref looks stale (card 507e8167) -- it may" >&2
        echo "         point at an old, unrelated commit. Refusing rather than risk a false" >&2
        echo "         \"already landed\"." >&2
        return 4
      fi
    else
      # V3 (CYBERSEC NO-GO 29485): an unreadable board or a card with no REVIEW at all used to let
      # the "$branch is already an ancestor" verdict stand unchallenged -- exactly the one question
      # this card is about, answered with no check at all. Refuse, same --allow-ungated escape
      # hatch every other --card gate check in this file already uses.
      if [ "$CARD_ALLOW_UNGATED" = "1" ]; then
        say "$agent: stale-ref check: no readable REVIEW Gate-SHA for card $LAND_CARD ($_review_detail), TOLERATED by --allow-ungated"
        _note_ungated_landing "$agent" "$LAND_CARD" "stale-ref check (card 507e8167) could not read a REVIEW Gate-SHA ($_review_detail)"
      else
        echo "$agent: REFUSED -- $branch already looks like an ancestor of origin/$DEFAULT_BRANCH," >&2
        echo "         but card $LAND_CARD's latest REVIEW Gate-SHA could not be read ($_review_detail)." >&2
        echo "         Fails CLOSED: without it, a stale card/<id> ref cannot be told apart from a" >&2
        echo "         genuinely landed one (card 507e8167, CYBERSEC NO-GO 29485 V3). Override with" >&2
        echo "         --allow-ungated if this is deliberate (board down, or no REVIEW posted yet)." >&2
        return 4
      fi
    fi
  fi

  if g merge-base --is-ancestor "$branch" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
    say "$agent: $branch already fully landed on origin/$DEFAULT_BRANCH -- nothing to do"
    return 0
  fi

  # Card e9e1e771: the 507e8167 check above only runs on the "already an ancestor of develop"
  # shortcut -- $branch genuinely has unlanded work by this point. But unlanded is not the same as
  # the RIGHT commit: gate_verdict_check (further down) only asks "is there a verdict for the EXACT
  # sha about to land", which an old, still-valid-looking verdict on a SUPERSEDED sha satisfies on
  # its own. Measured live on 0ae1166e: the local card/<id> ref sat one commit BEHIND the sha the
  # latest REVIEW actually claimed (the missing commit was a selftest fix), and nothing here asked --
  # fleet-test, not this check, was the only thing that happened to catch it. The mirror case is a
  # ref AHEAD of the Gate-SHA with a commit nobody reviewed at all. Compare the branch tip against
  # the card's LATEST REVIEW Gate-SHA (same helper the 507e8167 check uses) and refuse on either
  # direction, unless the only difference is per-landing churn (package.json/DECISIONS.md/README.md,
  # the same set gate-closure-check.py already treats as not worth re-gating).
  #
  # Card 9d9d5ab2: this is now gate_sha_tip_check (defined above land_one) so land_batch's per-card
  # loop can reuse the exact same logic instead of re-implementing it.
  if [ -n "$LAND_CARD" ]; then
    # card b20d2062: carry-forward is --card branch-mode only (CARD_BRANCH_MODE=1) -- the
    # plain-agent/--card-report grammar shares this same LAND_CARD variable but names a card for
    # the downward-check/gate-verdict report on an agent/*/work landing, never a card's own
    # branch, so there is no "card's own files" to compute there.
    local _cf_flag=0
    [ "$CARD_BRANCH_MODE" = "1" ] && _cf_flag="$CARD_ALLOW_CARRY_FORWARD"
    gate_sha_tip_check "$LAND_CARD" "$branch" "$agent" "$work_sha" "$CARD_ALLOW_UNGATED" "$_cf_flag"
    local _gsha_tip_rc=$?
    [ "$_gsha_tip_rc" -eq 0 ] || return "$_gsha_tip_rc"
    [ -z "$GATE_SHA_TIP_TOLERATED_REASON" ] || _note_ungated_landing "$agent" "$LAND_CARD" "$GATE_SHA_TIP_TOLERATED_REASON"
    # Cybered NO-GO 38261 F-5: the comment used to post HERE, before the merge/fleet-test/push even
    # ran -- a later refusal on any of those (conflicts, a failing fleet-test, a lost push race)
    # left a "Landing proceeds" claim on a card that never actually landed. GATE_SHA_TIP_CARRY_
    # FORWARD_DETAIL/OLD_SHA stay set (globals, read again below); the actual kanban_comment_on
    # call moves to after the push is independently confirmed on origin/$DEFAULT_BRANCH.
  fi

  mkdir -p "$MARVEEN_SCRATCH_DIR"
  local wt="${MARVEEN_SCRATCH_DIR}/marveen-land-${agent}-$$"
  rm -rf "$wt"
  g worktree add --detach -q "$wt" "origin/$DEFAULT_BRANCH" || die 3 "could not create the landing worktree for $agent"
  # `${wt:-}` and the explicit success, both deliberate (card 65657bad, caught by its own test): the
  # RETURN trap set here also fires when land_with_retry returns, where `wt` is a dead local -- under
  # `set -u` that aborted the whole script mid-landing. Nothing to remove is not a failure, either;
  # a non-zero last command in a RETURN trap would poison the return code it is riding on. Redefines
  # `cleanup` (the trap already fires whatever `cleanup` resolves to AT TRAP TIME, so re-registering
  # is not needed) to also remove the worktree, on top of the lock release set above.
  cleanup() {
    [ -n "${wt:-}" ] && g worktree remove --force "$wt" >/dev/null 2>&1
    release_land_lock_fd
    return 0
  }

  # DECISIONS.md TAIL-APPEND PRE-CHECK (card 375a81c1), on the CARD BRANCH ALONE, before the merge
  # is even attempted. $wt's HEAD is origin/$DEFAULT_BRANCH right now (just checked out above), so
  # its merge-base with $branch is exactly the branch's own fork point.
  local _dtag_mb; _dtag_mb="$(git -C "$wt" merge-base HEAD "$branch" 2>/dev/null)"
  [ "$ALLOW_ARCHIVE" -eq 1 ] && say "$agent: allow-archive: 90-day distillation accepted on $branch (explicitly passed by caller)"
  if [ -n "$_dtag_mb" ] && ! decisions_tail_append_ok "$wt" "$_dtag_mb" "$branch" "DECISIONS.md" "$ALLOW_ARCHIVE"; then
    echo "$agent: REFUSED -- DECISIONS.md on $branch is not a pure tail append (see the lines above)."
    echo "$agent: Move the new/continued entry to the file's own end, referencing the parent entry"
    echo "$agent: by date/title, and re-push."
    return 4
  fi

  # What ELSE rides along (card dfff9b37). Runs BEFORE the merge, so a refusal costs nothing and a
  # report is on screen at the one moment somebody is watching this landing. Merges dropped -- see
  # decision 3 in landing-downward-check.sh.
  local down_log
  down_log="$(g log --no-merges --format='%h%x09%s' "origin/$DEFAULT_BRANCH..$branch")"
  # DOWNWARD_CHECK_REPO (card 8ca1f91d, Cybersec NO-GO F1): $wt shares marveen's own `upstream`
  # remote config (it is a worktree of $MAIN, not a separate clone), so the 404-card exemption can
  # confirm a citing commit is actually reachable from upstream/develop, not merely forged/deleted.
  DOWNWARD_CHECK_REPO="$wt" downward_check "$down_log" "$LAND_CARD" "$ALLOW_STACKED" "$([ -n "$LAND_CARD" ] && echo 1 || echo 0)" "$agent" || {
    echo "$agent: REFUSED -- commits belonging to OTHER cards are in $branch. Nothing merged, nothing pushed."
    return 4
  }

  # Only when the caller NAMED the card -- without one there is no single card to ask about, since
  # a marveen branch legitimately carries several. Report-only, for the reason in the source note.
  # THE SECOND ARGUMENT IS A SHA, NOT A BRANCH (card 171c9f42). It used to be "$branch", and the
  # parser compares HEX PREFIXES -- so an agent branch name could never match anything, and a fully
  # gated card (QA PASS + Cybersec GO) produced the same "no verdict for this sha" line as a card
  # with no verdict at all. The check ran, printed, and told us nothing.
  #
  # AND THE `|| true` IS GONE. In report mode the helper already returns 0 for every outcome except
  # a FAILING verdict, so `|| true` swallowed the one answer worth acting on: it made a QA FAIL
  # indistinguishable from a pass, on the branch about to be merged.
  # N2 (MikroB decision 16402, RedHat NO-GO 16401 finding N2): _note_ungated_landing used to be
  # called from inside this gate-check block, i.e. BEFORE the merge/fleet-test/push even run --
  # measured live: a fleet-test failure after an --allow-ungated tolerance left 2 "UNGATED LANDING"
  # comments on a card whose branch never actually landed (rc 4, nothing pushed). Collected here
  # instead and only posted once the push is CONFIRMED to have landed, further down.
  local -a _ungated_pending=()
  if [ -n "$LAND_CARD" ]; then
    local land_sha
    land_sha="$(git -C "$wt" rev-parse "$branch" 2>/dev/null)" || land_sha="$branch"
    # card b20d2062: when gate_sha_tip_check above already PROVED (via git, never trusted from a
    # flag alone) that land_sha is a content-identical develop-drift carry-forward of the card's
    # OLD gated sha, check the designated gates' verdicts against that OLD sha instead of
    # land_sha -- the verdict-parser was never taught carry-forward semantics (and should not be;
    # it has no git access to verify the claim itself), so this substitutes the sha it already
    # knows how to check, on the strength of the independent git proof already done above.
    # land_sha itself is UNCHANGED for every other purpose (the actual merge, card_landings row).
    local _verdict_sha="$land_sha"
    [ -n "$GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA" ] && _verdict_sha="$GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA"
    # card cd3e577b R1 (MikroB decision 16277): a --card landing is the "gate first, land after"
    # path this feature exists to build, so CARD_BRANCH_MODE switches the check to refuse mode --
    # the agent/<agent>/work path stays report-only (that sha does not exist yet when its own gate
    # ran, see this file's header comment on gate_verdict_check).
    local verdict_mode="report"
    [ "$CARD_BRANCH_MODE" = "1" ] && verdict_mode="refuse"
    GATE_CHECK_OVERRIDE_ARMED="$CARD_ALLOW_UNGATED" gate_verdict_check "$LAND_CARD" "$_verdict_sha" "$verdict_mode"
    local gate_rc=$?
    if [ "$gate_rc" -eq 2 ]; then
      echo "$agent: REFUSED -- card $LAND_CARD carries a FAILING gate verdict for $_verdict_sha."
      echo "$agent: Nothing merged, nothing pushed. Fix the finding and re-gate."
      return 5
    elif [ "$gate_rc" -ne 0 ] && [ "$verdict_mode" = "refuse" ]; then
      if [ "$CARD_ALLOW_UNGATED" = "1" ]; then
        say "$agent: gate-check: no usable verdict, TOLERATED by --allow-ungated -- this landing is deliberately ungated"
        _ungated_pending+=("no usable QA verdict for $_verdict_sha")
      else
        echo "$agent: REFUSED -- card $LAND_CARD has no passing gate verdict for $_verdict_sha."
        echo "$agent: --card landings require one; override with --allow-ungated if this is deliberate."
        # MikroB decision (card 2d27b27b, msg 24478): this is a gate REFUSAL, not nothing-to-land --
        # mapping it to the same rc=6 that land_notify_finish reads as NOTHING-TO-LAND made a refused
        # landing read as a benign no-op instead of a refusal. Distinct code, see land_notify_finish.
        return 7
      fi
    fi

    # card cd3e577b, MikroB decision 16324: the QA-mandatory check above is not enough on its own --
    # every gate the card's OWN "Gate:" line/labels designate must AGREE on this sha, not just QA.
    if [ "$verdict_mode" = "refuse" ]; then
      card_designated_gates_agree "$LAND_CARD" "$_verdict_sha"
      local designation_rc=$?
      if [ "$designation_rc" -eq 2 ]; then
        echo "$agent: REFUSED -- card $LAND_CARD's designated gates carry a FAILING verdict for $_verdict_sha."
        echo "$agent: Nothing merged, nothing pushed. Fix the finding and re-gate."
        return 5
      elif [ "$designation_rc" -ne 0 ]; then
        if [ "$CARD_ALLOW_UNGATED" = "1" ]; then
          say "$agent: designated-gate-check: no AGREE from the card's designated gates, TOLERATED by --allow-ungated"
          _ungated_pending+=("the card's designated gates do not all AGREE on $_verdict_sha")
        else
          echo "$agent: REFUSED -- card $LAND_CARD's designated gates do not all AGREE on $_verdict_sha."
          echo "$agent: --card landings require this; override with --allow-ungated if this is deliberate."
          # same rc=7 as the no-usable-verdict refusal above (card 2d27b27b, msg 24478) -- a gate
          # refusal, never NOTHING-TO-LAND's rc=6.
          return 7
        fi
      fi
    fi
  fi

  # Cybersec2 NO-GO 28230 F7 on card a8a83d48: card_id in a card_landings row used to be bound to
  # a commit SUBJECT the server could scan, which the fix for F4/F5 removed (text scan = ReDoS +
  # forgeable range). The replacement binding is structural (work_sha == merge_sha's second
  # parent) but said nothing about WHICH card -- any caller could claim any real card_id for a
  # genuine, unrelated landing. --card mode already carries its card id in $branch itself
  # ("card/<id>", a substring of $msg below); agent mode's branch name ("agent/<agent>/work")
  # never did, so this is the one place that needs an explicit line. Built from the SAME down_log
  # the dispatch above already computed (before the merge), not from anything the committer typed.
  local merge_cards=""
  if [ -z "$LAND_CARD" ]; then
    merge_cards="$(printf '%s\n' "$down_log" | distinct_cards | tr '\n' ' ')"
    merge_cards="${merge_cards% }"
  fi
  local msg="merge: $branch into $DEFAULT_BRANCH (marveen-land, base @ $(git -C "$wt" rev-parse --short HEAD))"
  if [ -n "$merge_cards" ]; then
    msg="$msg

Cards: $merge_cards"
  fi
  local merge_err
  # Cybered NO-GO 38261 F-3: merge the already-resolved work_sha, not the symbolic ref "$branch".
  # work_sha was captured once, before the gate/carry-forward checks ran; merging it instead of
  # re-reading the ref here closes the window Cybered demonstrated (a ref advanced between the
  # proof and this merge lands whatever the ref points to NOW, not what was proven). Merging a sha
  # directly produces the identical merge commit a ref pointing at that same sha would -- the
  # explicit -m message below already supplies the commit message, so there is no ref-name-derived
  # metadata this loses.
  if ! merge_err="$(git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob \
                    merge --no-ff "$work_sha" -m "$msg" 2>&1)"; then
    local conflicted; conflicted="$(git -C "$wt" diff --name-only --diff-filter=U)"
    # NARROW AUTO-UNION (card cbb66abf): only when DECISIONS.md is the SOLE conflicted file, and
    # only when try_append_union structurally confirms both sides purely appended -- see
    # decisions-append-union.sh for the full precondition and why it is safe to complete the merge
    # rather than abort it here. Everything else falls through to the unchanged refusal below.
    if [ "$conflicted" = "DECISIONS.md" ] && try_append_union "$wt" "DECISIONS.md"; then
      say "$agent: DECISIONS.md: both sides purely appended -- auto-unioned, header count verified"
      git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob commit --no-edit -q \
        || { echo "$agent: auto-unioned DECISIONS.md but the merge commit itself failed"; return 4; }
    elif [ "$conflicted" = "README.md" ] && try_readme_bullet_union "$wt" "README.md"; then
      # SEPARATE TOOL, NOT A WIDENING of the DECISIONS union (card 8b73953c, variant (b)). The two
      # files collide in different shapes: DECISIONS.md grows at the TAIL, README's fork section is
      # a run of single-line `- **` bullets in the MIDDLE, with prose before it and a sub-heading
      # plus a doc table after. Measured before building: of the ways two branches add a bullet,
      # only insertions at the SAME point conflict at all -- far apart and even ADJACENT ones git
      # merges cleanly, so this one shape is 100% of the real cases.
      say "$agent: README.md: both sides appended a bullet at the same point -- auto-unioned"
      git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob commit --no-edit -q \
        || { echo "$agent: auto-unioned README.md but the merge commit itself failed"; return 4; }
    elif [ -n "$conflicted" ]; then
      echo "$agent: CONFLICTS in:"; echo "$conflicted" | sed 's/^/    /'
      git -C "$wt" merge --abort 2>/dev/null
      return 4
    else
      echo "$agent: MERGE FAILED (not a content conflict) -- git says:"; echo "$merge_err" | sed 's/^/    /'
      git -C "$wt" merge --abort 2>/dev/null
      return 4
    fi
  fi
  local merge_sha; merge_sha="$(git -C "$wt" rev-parse HEAD)"
  # Card 0711c19b: the sha that CARRIES this card's files, captured here because the fork-own
  # version bump below commits a CHILD on top and reassigns merge_sha to it. merge_sha keeps its
  # existing meaning -- the tip about to be tested and pushed -- and every downstream use still
  # wants that tip (fleet-test runs on what actually lands, so does the ancestry check and the
  # src/ diff that triggers the rebuild). The one consumer that wants the OTHER sha is a human
  # copying a Gate-SHA into a REVIEW, and the report at the end of this function now says so.
  local gate_sha="$merge_sha"
  say "$agent: merged --no-ff, no conflicts ($(git -C "$wt" diff --name-only "$base_sha..HEAD" | wc -l) file(s) changed since $DEFAULT_BRANCH base)"

  # SEAM CHECK, both directions (same reasoning as cleancore-land.sh): "no conflict" only means git
  # found no OVERLAPPING hunks, not that both sides' additions to a shared file both survived.
  local mb; mb="$(g merge-base "$branch" "$base_sha")"
  local branch_files main_files overlap
  branch_files="$(g diff --name-only "$mb..$branch")"
  main_files="$(g diff --name-only "$mb..$base_sha")"
  overlap="$(comm -12 <(echo "$branch_files" | sort) <(echo "$main_files" | sort))"
  if [ -n "$overlap" ]; then
    local lost=0 f line body
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [ ! -f "$wt/$f" ]; then
        # Absent from BOTH tips = both sides deleted it, the merge is right to drop it (card b79078b5).
        # Absent from only one tip: the other side's content is gone, that is a real seam loss.
        if ! g cat-file -e "$branch:$f" 2>/dev/null && ! g cat-file -e "$base_sha:$f" 2>/dev/null; then continue; fi
        echo "$agent: SEAM FAIL: $f is missing from the merge result"; lost=$((lost+1)); continue
      fi
      while IFS= read -r line; do
        case "$line" in (''|'+++'*) continue ;; esac
        body="${line#+}"
        [ -n "${body// }" ] || continue
        grep -qF -- "$body" "$wt/$f" || { echo "$agent: SEAM FAIL in $f: dropped line: ${body:0:90}"; lost=$((lost+1)); }
      done < <(g diff "$mb..$branch" -- "$f" | grep '^+')
      while IFS= read -r line; do
        case "$line" in (''|'+++'*) continue ;; esac
        body="${line#+}"
        [ -n "${body// }" ] || continue
        grep -qF -- "$body" "$wt/$f" || { echo "$agent: SEAM FAIL in $f: $DEFAULT_BRANCH's own line dropped: ${body:0:90}"; lost=$((lost+1)); }
      done < <(g diff "$mb..$base_sha" -- "$f" | grep '^+')
    done < <(echo "$overlap")
    [ "$lost" -eq 0 ] || { echo "$agent: REFUSED, $lost seam loss(es)"; git -C "$wt" reset -q --hard "$base_sha"; return 4; }
    say "$agent: seam: $(echo "$overlap" | wc -l) shared file(s) checked in both directions, clean"
  else
    say "$agent: seam: no file touched by both sides"
  fi

  # npm lockfile drift on the MERGE RESULT (card c3f052ad). marveen is an npm repo, and the
  # pnpm-only store/lockfile-sync-check.sh never checked anything here -- it reported
  # ERR_PNPM_NO_LOCKFILE as drift on every landing until card fe06da0c made that "not applicable".
  # Fixing the noise left the real hole open: a dependency declared in package.json without
  # regenerating package-lock.json still reaches the deploy unseen, which is the exact incident
  # class (twice in one day, cards 8d673233 and af7441a3) that produced the pnpm check.
  #
  # ON THE MERGE RESULT, not the branch: two branches that are each internally consistent can
  # merge into an inconsistent whole (one adds a dependency, the other regenerates the lock), and
  # what matters is what LANDS. --base origin/<default> keeps it free on the majority of landings,
  # which touch no manifest at all.
  #
  # REFUSES ON 1, NEVER ON 3, mirroring cleancore-land.sh's pnpm refusal: "the lockfile is stale"
  # and "this lockfile shape is one the checker cannot read" are different facts, and treating a
  # harness fault as a policy would silently block every landing.
  NPM_LF_OUT="$("$(dirname "$0")/npm-lockfile-sync-check.sh" --repo "$wt" --ref "$merge_sha" --base "origin/$DEFAULT_BRANCH" 2>&1)"
  case $? in
    1)
      echo "$agent: REFUSED -- package-lock.json does not match package.json on the merge result."
      echo "$NPM_LF_OUT"
      echo "Regenerate the lockfile (npm install --package-lock-only) on $branch, re-gate, and land again. Nothing pushed; $branch is untouched."
      return 4 ;;
    3) say "$agent: npm lockfile check skipped (harness fault, not a verdict): $(printf '%s' "$NPM_LF_OUT" | head -1)" ;;
    *) : ;;
  esac

  # Main-version catch-up (card 165350f1), BEFORE the fork-own +mikrob.N bump below, same commit:
  # bump-fork-version.sh only ever touches +mikrob.N and documents X.Y.Z as "a SEPARATE flow this
  # script never touches" -- that flow never existed, so an upstream-sync merge (Köteg N cards,
  # landed by a separate ad hoc flow, not this script) left X.Y.Z frozen even once a higher
  # upstream vX.Y.Z tag became an ancestor of develop. Hooking the check in HERE, on every
  # fork-own landing, means X.Y.Z self-corrects on the next landing after ANY upstream-sync merge
  # lands, without relying on that separate flow to remember to call it. No-op (prints
  # "unchanged:...") on the overwhelming majority of landings, where no newer tag is an ancestor.
  if [ "$dry" != "1" ]; then
    if ! upstream_ver="$(bump_upstream_version "$wt" 2>&1)"; then
      say "$agent: upstream main-version check skipped ($upstream_ver) -- landing continues unbumped"
    elif [[ "$upstream_ver" != unchanged:* ]]; then
      say "$agent: main version caught up to $upstream_ver (upstream-sync ancestor tag)"
    fi
  fi

  # Fork-own version bump (DECISIONS.md 2026-08-20/25, automated 2026-08-26 per Peti request):
  # every fork-own landing bumps package.json's +mikrob.N build-metadata, keeping package-lock.json's
  # own version fields in sync too. Skipped on --dry-run (nothing gets pushed, so nothing to bump).
  # NON-FATAL by construction, same as the blast-radius/graphify steps further down this function:
  # this script's job is landing CODE safely, and a version-metadata hiccup must never be the reason
  # a real fork commit fails to land. On failure the merge lands with its N unbumped -- annoying, not
  # dangerous -- and the next successful landing's fresh re-read simply bumps from whatever N is
  # actually on disk.
  if [ "$dry" != "1" ]; then
    if new_ver="$(bump_fork_version "$wt" 2>&1)"; then
      git -C "$wt" add package.json package-lock.json 2>/dev/null
      if git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob \
            commit -q -m "chore(version): bump to $new_ver (marveen-land, $agent)"; then
        merge_sha="$(git -C "$wt" rev-parse HEAD)"
        say "$agent: version bumped to $new_ver"
      else
        say "$agent: version bump produced no changes to commit -- left as-is"
      fi
    else
      say "$agent: version bump skipped ($new_ver) -- landing continues unbumped"
    fi
  fi

  # Cards 88a0a5e1 / 03cff5c1, NARROWED by Cybersec NO-GO (same cards, comment 3431) after the
  # first version of this fix over-widened it. The first version defaulted EVERY landing's judge
  # to $wt/store/fleet-test.sh -- the LANDING BRANCH'S OWN, never-yet-gated copy -- not just the
  # ones that actually touch fleet-test.sh. Since marveen-land.sh is the ONLY automated technical
  # gate a branch crosses BEFORE human/QA/Cybersec review (this repo's own design: "Marveen gates
  # AFTER landing"), and `eval "$test_cmd $merge_sha"` runs with the landing shell's own rights, no
  # sandbox -- that made every branch, gated or not, its own judge. A branch could ship a
  # fleet-test.sh that always exits 0, skips security-relevant suites, or runs arbitrary code in
  # the landing process, and nothing here would catch it.
  #
  # THE NARROW CASE THE ORIGINAL BUG WAS ABOUT is real and stays fixed: a branch that ACTUALLY
  # modifies store/fleet-test.sh's own orchestration logic must be verified by running that
  # modification, not a stale reviewed copy that cannot see it. So the choice of judge now turns on
  # whether THIS branch touches that one file, decided against $mb (the branch's actual merge-base
  # with $base_sha, already computed above for the seam-check), not $base_sha itself.
  #
  # Card 728bd10d: this used to diff "$base_sha..$branch" directly. For a long-lived agent branch
  # that has not rebased, $base_sha..$branch is a two-dot diff whose left side is develop's CURRENT
  # tip, not the branch's actual fork point -- so it ALSO picks up any store/fleet-test.sh change
  # that landed on develop AFTER the branch forked, purely on develop's own side, unrelated to the
  # branch. That false positive does not corrupt the verdict (both copies still have to pass
  # either way), it just forces the costly dual-copy run (both lines 851-860 below) on a landing
  # that never touched fleet-test.sh itself -- measured at +5-10 minutes. $mb is the correct anchor:
  # it is the last commit the branch and develop actually share, so diffing $mb..$branch only sees
  # what the BRANCH changed.
  local touched_fleet_test
  touched_fleet_test="$(g diff --name-only "$mb..$branch" -- store/fleet-test.sh)"
  # card 81c6fbb5 (CYBERSEC NO-GO 28862, Q3): fleet-test (and its vitest workers) used to inherit
  # LAND_LOCK_FD across these subshells -- a kill -9'd lander whose fleet-test child survives kept
  # the develop lock held with nobody left to release it, until the 7200s give-up cap. Each
  # subshell below now closes ITS OWN copy of the fd (release_land_lock_fd, the same real
  # fd-close land_one's own cleanup() uses -- a subshell close never touches the parent's fd) as
  # the FIRST thing it does, before cd or eval; `&&` means a cd failure still short-circuits
  # exactly as before (release_land_lock_fd always returns 0, so it never changes which branch
  # the surrounding `if !` takes).
  if [ -n "$TEST_CMD" ]; then
    # Env override wins outright (selftest stub) -- exactly the old, single-judge behaviour.
    # shellcheck disable=SC2086 -- TEST_CMD is an intentional word-split command prefix
    run_fg_killable "$wt" "$TEST_CMD $merge_sha"; local _ft_rc=$?
    if [ "$_ft_rc" -ne 0 ]; then
      echo "$agent: REFUSED -- fleet-test failed on the merge result.$(fleet_test_refusal_label "$_ft_rc") Nothing pushed; $branch is untouched."
      return 4
    fi
    say "$agent: fleet-test green on the merge result"
  elif [ -z "$touched_fleet_test" ]; then
    # THE SAFE DEFAULT, UNCHANGED FROM BEFORE THIS CARD PAIR: the branch has no reason to be its
    # own judge, so the judge stays the ALREADY-REVIEWED live copy at $MAIN.
    run_fg_killable "$wt" "$MAIN/store/fleet-test.sh --ref $merge_sha"; local _ft_rc=$?
    if [ "$_ft_rc" -ne 0 ]; then
      echo "$agent: REFUSED -- fleet-test failed on the merge result (judged by \$MAIN's already-reviewed copy).$(fleet_test_refusal_label "$_ft_rc") Nothing pushed; $branch is untouched."
      return 4
    fi
    say "$agent: fleet-test green on the merge result (judged by \$MAIN's already-reviewed copy -- $branch does not touch store/fleet-test.sh)"
  else
    # THE NARROW CASE: this branch DOES touch fleet-test.sh. BOTH copies must agree -- the
    # TRUSTED $MAIN copy proves the rest of the branch does not regress under a judge the branch
    # cannot have tampered with; the branch's OWN $wt copy proves its fleet-test.sh change actually
    # works. Twice the cost, paid only on the rare landing that touches this one file, in exchange
    # for closing the "the fox guards the henhouse" hole Cybersec measured (comment 3431).
    say "$agent: $branch touches store/fleet-test.sh -- requiring BOTH the trusted \$MAIN copy AND the branch's own copy to pass (Cybersec NO-GO, cards 88a0a5e1/03cff5c1)"
    run_fg_killable "$wt" "$MAIN/store/fleet-test.sh --ref $merge_sha"; local _ft_rc=$?
    if [ "$_ft_rc" -ne 0 ]; then
      echo "$agent: REFUSED -- fleet-test (the trusted \$MAIN copy) failed on the merge result.$(fleet_test_refusal_label "$_ft_rc") Nothing pushed; $branch is untouched."
      return 4
    fi
    say "$agent: fleet-test (the trusted \$MAIN copy) green"
    run_fg_killable "$wt" "$wt/store/fleet-test.sh --ref $merge_sha"; local _ft_rc=$?
    if [ "$_ft_rc" -ne 0 ]; then
      echo "$agent: REFUSED -- fleet-test (the branch's OWN fleet-test.sh) failed on the merge result.$(fleet_test_refusal_label "$_ft_rc") Nothing pushed; $branch is untouched."
      return 4
    fi
    say "$agent: fleet-test (the branch's own copy) also green -- its own fleet-test.sh change verifies itself"
  fi

  # Merge-conflict marker check (card 4b4c89eb) -- see store/conflict-marker-check.sh for the
  # incident this closes and why only the two unambiguous markers are checked.
  local conflict_markers
  conflict_markers="$(find_conflict_markers "$wt")"
  if [ -n "$conflict_markers" ]; then
    echo "$agent: REFUSED -- unresolved merge-conflict markers are in the merge result. Nothing pushed; $branch is untouched."
    echo "$conflict_markers" | sed 's/^/    /'
    git -C "$wt" reset -q --hard "$base_sha"
    return 4
  fi
  say "$agent: no merge-conflict markers in the merge result"

  # Decision-conflict report (card 4a769a34, Trail-ötlet 2): does this landing's diff touch a file a
  # past DECISIONS.md entry made a call about? Report-only, never refuses -- see
  # decisions-conflict-check.sh's header for why. Uses decisions_conflict_diff_paths (not a plain
  # `diff --name-only`) so a renamed file's old path and a non-ASCII path are never silently missed
  # (card 40b5038f, WhiteHat F1a/F1b), and reads DECISIONS.md at base_sha, not merge_sha -- this
  # landing's OWN freshly-appended entry must never be quoted back as if it were an earlier decision
  # (card 40b5038f, WhiteHat F3).
  local -a _dcr_files=()
  while IFS= read -r _dcr_f; do [ -n "$_dcr_f" ] && _dcr_files+=("$_dcr_f"); done \
    < <(decisions_conflict_diff_paths "$MAIN" "$base_sha" "$merge_sha" . ':!DECISIONS.md' ':!package.json' ':!package-lock.json')
  if [ "${#_dcr_files[@]}" -gt 0 ]; then
    local _dcr_out
    _dcr_out="$(git -C "$wt" cat-file blob "$base_sha:DECISIONS.md" 2>/dev/null | decisions_conflict_report "${_dcr_files[@]}")"
    [ -n "$_dcr_out" ] && { echo "$agent: decision-conflict report (earlier DECISIONS.md entries about files in this diff):"; echo "$_dcr_out" | sed 's/^/    /'; }
  fi

  if [ "$dry" = "1" ]; then say "$agent: DRY-RUN -- not pushing"; return 0; fi

  # Card 65657bad: this used to be `>/dev/null 2>&1`, so PUSH FAILED never said why. On a fleet that
  # lands often the usual cause is a LOST RACE -- another agent pushed during our merge+test window,
  # leaving this push non-fast-forward -- which is not a fault at all. Indistinguishable from a real
  # one (credentials, network, a rejecting hook) without git's own words, so two agents re-ran the
  # whole landing by hand to find out. Print them.
  local push_err
  if ! push_err="$(git -C "$wt" push origin "HEAD:$DEFAULT_BRANCH" 2>&1)"; then
    echo "$agent: PUSH FAILED -- git says:"; echo "$push_err" | sed 's/^/    /'
    # A race is the one failure worth retrying, and only these exact markers identify it -- they are
    # what git prints for a non-fast-forward. Matching a bare "rejected" would also catch a
    # pre-receive hook REFUSING the push, which is a decision, not a race: retrying that burns
    # another full merge+verify cycle and fails again for the same reason.
    case "$push_err" in
      *"(fetch first)"*|*"(non-fast-forward)"*) return 5 ;;
    esac
    return 4
  fi
  g fetch -q origin "$DEFAULT_BRANCH"
  if g merge-base --is-ancestor "$merge_sha" "origin/$DEFAULT_BRANCH"; then
    # $branch itself is left untouched here on purpose: it is now an ancestor of origin/$DEFAULT_BRANCH,
    # so the agent's own next agent-worktree-marveen.sh top-up (or a plain `git pull --ff-only` inside
    # their persistent worktree) fast-forwards it there automatically. No reset attempted against a
    # branch that IS the agent's own currently-checked-out worktree.
    # SYNC FIRST, THEN INDEX (card d2f4b273). Both graph tools read the WORKING TREE -- graphify
    # and code_review_graph discover changed files with `git diff --name-status -z <base> --`, no
    # second revision -- so refreshing before the live install has been fast-forwarded indexes the
    # PRE-landing tree and records the pre-landing sha. The graph was therefore always one landing
    # behind here, quietly: the refresh reported success, just about the wrong commit. The three
    # lines below used to run in the opposite order.
    local live_synced=0
    sync_live_install && live_synced=1
    # Same reason as in cleancore-land.sh: the blast-radius graph must follow the landed state,
    # or the guard silently stops enforcing. Non-fatal by construction.
    "$(dirname "$0")/blast-radius-check.py" --refresh "$MAIN" 2>&1 | sed 's/^/  /' || true
    # The graphify code-graph feeds the local model's RAG context at dispatch
    # (card 44477615). It rotted the same way the blast-radius graph did -- built once
    # on adoption day, then 24 days stale -- so it follows the landed state here too.
    # Incremental (~13s on marveen) and non-fatal: a graph refresh must not fail a landing.
    "$(dirname "$0")/graphify.sh" build "$MAIN" 2>&1 | tail -1 | sed 's/^/  graphify: /' || true
    # Card 77075367 made this gap VISIBLE at land time, after a gated security fix (f0389e81) sat
    # inactive for ~1h. Card f1b3f2f0 CLOSES it instead: a src/-touching land now rebuilds dist/
    # here. The restart half of 77075367's decision is unchanged -- still ./update.sh, still
    # confirmed -- and scripts/build-freshness-guard.sh stays the backstop for when this step is
    # skipped or fails.
    if git -C "$wt" diff --name-only "$base_sha..$merge_sha" -- src/ | grep -q .; then
      rebuild_live_install
    fi
    # MT-09 (card 9e2c33c2): re-check knowledge-graph anchors on the files this landing touched.
    # Behind KG_ENABLED (card a400e65f: now reads the effective registry setting, default ON
    # since 70973ca7, override 0 still disables) -- a no-op (exits 0, prints nothing) when off.
    # Non-fatal by construction, same as the blast-radius/graphify steps above.
    "$(dirname "$0")/kg-check-landing.sh" --repo marveen --repo-dir "$wt" --base "$base_sha" \
      --sha "$merge_sha" --actor "marveen-land:$agent" --main-dist "$MAIN/dist" 2>&1 | sed 's/^/  /' || true
    # Card 08f024cd (MikroB correction, msg 29308): the live execution surface only actually
    # changed if sync_live_install just fast-forwarded it -- rebaselining unconditionally would
    # re-baseline a tree that never moved (dirty/diverged live install). Gated on live_synced,
    # run AFTER rebuild_live_install so the manifest reflects the post-rebuild dist/, not a
    # stale pre-rebuild snapshot.
    if [ "$live_synced" = 1 ]; then
      # CYBERSEC NO-GO 43516 F-4 (probe P6): a FIFO/socket in the watched surface hangs the
      # tripwire's own open() forever with no timeout here, blocking this land before the LANDED
      # line/journal rows below are ever written. The tripwire's own lstat check (F-4, same
      # finding) is what actually prevents the hang; this timeout is defense-in-depth for
      # anything that check doesn't anticipate (e.g. an unexpectedly slow filesystem).
      timeout 60 "$(dirname "$0")/execution-surface-tripwire.py" --main "$MAIN" --rebaseline \
        --reason "marveen-land:$agent:$merge_sha" 2>&1 | sed 's/^/  /' || true
    fi
    echo "$agent: LANDED $branch -> origin/$DEFAULT_BRANCH (develop tip $(git -C "$wt" rev-parse --short HEAD))"
    # Card a8a83d48 (F2.1.2): record this VERIFIED landing. One row per card this push actually
    # carries -- LAND_CARD alone in --card mode (that branch carries exactly one card, by
    # construction), else every card named in down_log (the commits this push just merged). The
    # server re-verifies merge_sha's ancestry itself before writing, so this call is informational,
    # never a gate the push itself depends on -- a failed call leaves a gap 3b82961f's
    # `--record-landing` repair flag closes, it does not undo an already-successful push.
    #
    # Cybersec2 NO-GO 28230 F6: this MUST be $gate_sha, not $merge_sha. $merge_sha gets reassigned
    # above (line ~811) to the +mikrob version-bump CHILD commit once one is made; $gate_sha keeps
    # its original meaning, the actual merge that carries this card's files. The server's
    # second-parent check (work_sha == merge_sha^2) has no second parent on a one-parent bump
    # child, so passing $merge_sha here made every normal landing's record_card_landing call 422,
    # silently swallowed by the caller's best-effort curl.
    if [ -n "$LAND_CARD" ]; then
      record_card_landing "$LAND_CARD" "$work_sha" "$gate_sha" marveen "$agent" "$CARD_BRANCH_MODE"
      if [ -n "$GATE_SHA_TIP_CARRY_FORWARD_DETAIL" ]; then
        # Cybered NO-GO 38261 F-5: posted HERE, after push+fetch+ancestor-check all confirmed the
        # merge is actually on origin/$DEFAULT_BRANCH -- never before, so a refusal anywhere in
        # between (conflicts, a failing fleet-test, a lost push race) leaves no "Landing proceeds"
        # claim on a card that did not land.
        #
        # author="marveen-land" (added to GENERATED_COMMENT_AUTHORS, kanban-landed-guard.ts): this
        # comment cites both shas in full, and if it were attributed to a non-gate human-shaped
        # author, kanban-gate-completeness-guard.ts's currentRoundStartTs would read the NEW sha
        # citation as a fresh round boundary, demanding a verdict AFTER this comment -- reproducing
        # exactly the "needs a force-close" gap MikroB hit by hand on every one of the 5 real
        # incidents this card fixes. Marking it generated keeps the round boundary where the real
        # verdicts already are (card b20d2062).
        kanban_comment_on "$LAND_CARD" "CARRY-FORWARD (--allow-carry-forward, card b20d2062, $agent)

Gate-SHA tip moved from $GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA (the latest REVIEW's gated sha) to $work_sha via a develop-drift merge only.
$GATE_SHA_TIP_CARRY_FORWARD_DETAIL
No new gate verdict was requested; the designated gates' latest verdicts on $GATE_SHA_TIP_CARRY_FORWARD_OLD_SHA are checked against that sha (not $work_sha) on this proven-equivalent basis. Landed." "marveen-land"
      fi
    else
      local _lc
      for _lc in $(printf '%s\n' "$down_log" | distinct_cards); do
        record_card_landing "$_lc" "$work_sha" "$gate_sha" marveen "$agent" "$CARD_BRANCH_MODE"
      done
    fi
    # Card 0711c19b, reported three times before it got a card. This line used to print ONLY the
    # develop tip, and on every landing since the version bump was automated (ea8b9b95) that tip is
    # a `chore(version)` child holding one line of package.json -- none of the card's files. Taken
    # at face value it produces a REVIEW whose Gate-SHA names a commit the card did not deliver.
    #
    # Measured on this board before the fix: 82 distinct version-bump shas appear on a `Gate-SHA:`
    # line across 51 cards, written by BUILDERS AND GATES ALIKE (qa, cybersec and cybered are all
    # among the authors) -- so it is not one agent's slip, it is what the tool told everyone.
    #
    # It also disarms the guard meant to catch exactly this. gate-closure-check.py compares the two
    # shas over "every file the declared commit delivers", minus package.json/DECISIONS.md/README.md
    # as known per-landing churn. A bump commit delivers package.json and NOTHING ELSE, so that
    # subtraction empties the comparison set and the check reports AGREE having compared zero files
    # -- the same vacuous pass its own `if not files: continue` guard was written to prevent, coming
    # in through the churn filter instead of the empty-list path. Verified live on 99fccbcf,
    # e5b7ff19, a14812e8 and f1b3f2f0.
    #
    # Printed at line start and in the exact shape a REVIEW needs, so the correct answer is the one
    # that is easy to copy. Fixing the source does not heal the 51 cards already written this way.
    echo "Gate-SHA: $gate_sha"
    [ "$gate_sha" = "$merge_sha" ] || say "$agent: the develop tip above is the +mikrob version bump committed on top of that merge -- it carries no card content, do not put it in the REVIEW"
    # card cd3e577b (F1): the --card top-level mode knows LAND_CARD is exactly the card this branch
    # belongs to (by construction -- card/<id> only ever carries that one card's commits), so it can
    # post the Gate-SHA onto the card directly instead of leaving it to be copied by hand into a
    # REVIEW comment. kanban_comment_on, not kanban_comment: the latter looks up "the agent's own
    # in_progress card by assignee", which is the wrong card if the agent has moved on to something
    # else by the time this landing (possibly queued behind the develop lock for a while) finishes.
    #
    # R1 fix (RedHat NO-GO 16276, B1): this is a POST-landing comment, after the REVIEW that already
    # carries the card's real Gate-SHA (the sha the gate actually verdicted on). gate-closure-check.py
    # reads the Gate-SHA line of the comment AFTER the latest REVIEW as a newly-declared sha with no
    # verdict of its own -- so a sor-elejen "Gate-SHA:" line here drops every successful --card
    # landing to STALE, and the gate-reconciler can never close it. "Merge-SHA:" is not that keyword
    # (measured against the real tool: a "Merge-SHA:" line, or the same sha only mentioned mid-
    # sentence, still gives AGREE), so this comment uses it instead -- the merge sha IS useful
    # information (it is what actually landed), it just must not look like a fresh gate declaration.
    if [ "$CARD_BRANCH_MODE" = "1" ] && [ -n "$LAND_CARD" ]; then
      # N1 (MikroB decision 16402): print the designation this landing actually checked against,
      # so a later weakening of the card's "Gate:" line (editable by anyone, not re-snapshotted) is
      # visible on the card itself instead of silent. "nincs kijelolve" when the card designated
      # nothing beyond the QA mandate (card_designated_gates_agree's CARD_DESIGNATED_GATES_CSV is
      # only set once the board was actually read, i.e. whenever LAND_CARD is set and the branch
      # got this far -- empty is a real answer, not "unknown").
      local _designated_note="${CARD_DESIGNATED_GATES_CSV:-nincs kijelolve}"
      [ -n "$_designated_note" ] || _designated_note="nincs kijelolve"
      kanban_comment_on "$LAND_CARD" "LANDOLVA (automatikus, marveen-land.sh --card)
Merge-SHA: $gate_sha (a gate altal mar verdiktelt Gate-SHA a korabbi REVIEW-ban all)
Designated: $_designated_note"
      # N2: ungated tolerances collected above are posted ONLY now, after the push is confirmed to
      # have actually landed -- never for a run that got this far and then failed later (there is
      # no "later" past this point in land_one).
      local _ungated_why
      for _ungated_why in "${_ungated_pending[@]}"; do
        _note_ungated_landing "$agent" "$LAND_CARD" "$_ungated_why"
      done
    fi
    return 0
  fi
  echo "$agent: PUSH reported success but $merge_sha is NOT an ancestor of origin/$DEFAULT_BRANCH -- verify by hand"
  return 4
}

# A raced push is retried from the TOP, not by pushing again: the base moved, so the merge result
# fleet-test approved no longer describes what would land. Re-merging and re-verifying is this
# script's whole point -- pushing the already-tested merge onto a different base, or skipping the
# re-test to save two minutes, would put code on develop that no fleet-test ever saw.
land_with_retry() {
  local agent="$1" dry="$2" branch_override="${3:-}" attempt=1 rc
  local disp_branch="${branch_override:-agent/${agent}/work}"
  # card 88b67fb4, requirement 2: journal this run (started/heartbeat/finished) so a killed process
  # (fullstack's land run that nobody saw die) shows up as STALE later instead of leaving no trace
  # at all. Best-effort: a journal write failure must never fail or block a landing.
  local _ljd _run_id _run_finished=0
  _ljd="$(dirname "$0")/land-run-journal.sh"
  _run_id="$(bash "$_ljd" start marveen-land.sh "$agent" "${LAND_CARD:--}" "$$" 2>/dev/null || true)"
  # card 88b67fb4, MikroB's live-D/5 gap 2 (msg_id:16818): a deliberate SIGTERM stop (an operator
  # asking an agent to stop a land run) would otherwise be indistinguishable from a crash. This
  # records it as "aborted" (not a crash, not a plain failure) BEFORE exiting, and sets
  # _run_finished so the EXIT trap below (which also fires after this `exit 143`) does not write a
  # second, competing finished line for the same run.
  # card 07f1fe6e (CYBERSEC GO 29154 M1): kill the WHOLE process group run_fg_killable put the
  # wrapped command in (`kill -- -<pgid>`, the negative-pid form), not just that one subshell pid
  # -- a plain `kill -TERM "$run_fg_killable_pid"` leaves the eval'd command's own children (the
  # fleet-test/vitest tree) running as orphans, reparented but alive, holding a CPU slot.
  # card 07f1fe6e delta (CYBERSEC GO 29326 L1): the group-kill fix above only covers TERM to the
  # LANDER's pid. Measured: HUP and KILL sent to the lander's whole PROCESS GROUP used to kill the
  # wrapped tree (no job-control subshell to reparent onto) and now orphan it instead -- a
  # regression in the opposite direction from M1. HUP and INT are trappable, so they get the same
  # group-kill as TERM. KILL cannot be trapped by any shell (SIGKILL always goes straight to
  # default disposition). With set -m, run_fg_killable puts the wrapped subshell in its OWN
  # process group (pgid = that subshell's pid), not the lander's group. A group-directed KILL to
  # the LANDER's group therefore does NOT reach the wrapped tree and still orphans it -- same
  # inherent gap as a lander-pid-only KILL, with no code-level mitigation possible.
  # (card 07f1fe6e delta, CYBERSEC GO 29356 L1: prior comment incorrectly stated group KILL killed
  # the wrapped tree; Cybersec measured the orphan.)
  _land_sig_stop() { # $1 = signal name (TERM/HUP/INT), $2 = its POSIX exit code (128+signum)
    _run_finished=1
    [ -n "${run_fg_killable_pid:-}" ] && kill -"$1" -- "-$run_fg_killable_pid" 2>/dev/null
    [ -n "${_run_id:-}" ] && bash "$_ljd" finish "$_run_id" "$2" "deliberate stop (SIG$1)" aborted >/dev/null 2>&1
    exit "$2"
  }
  trap '_land_sig_stop TERM 143' TERM
  trap '_land_sig_stop HUP 129' HUP
  trap '_land_sig_stop INT 130' INT
  # WhiteHat NO-GO 28731, L4: `land_one` can call `die()` (an internal `exit N`, not a signal) if
  # it hits a hard refusal mid-landing -- that used to terminate the whole script immediately,
  # skipping every finish call site below entirely (they only run AFTER land_one RETURNS), so a
  # clean refusal read as STALE forever, same as a real crash. An EXIT trap fires on ANY shell
  # exit, including an internal `exit N` from a function still on the call stack (verified: `$?`
  # inside an EXIT trap correctly reflects that exit code) -- covers `die()` with no extra call
  # sites to remember. Cleared (`trap - EXIT`) before every explicit return below so it never
  # leaks into a later loop iteration (`--all` sweeps call this function once per agent) with a
  # stale run_id/journal path from a DIFFERENT call's local scope.
  trap '_exit_rc=$?; if [ -n "${_run_id:-}" ] && [ "${_run_finished:-0}" != "1" ]; then bash "$_ljd" finish "$_run_id" "$_exit_rc" >/dev/null 2>&1 || true; _run_finished=1; fi' EXIT
  while :; do
    land_one "$agent" "$dry" "$branch_override"; rc=$?
    if [ "$rc" -ne 5 ]; then
      if [ -n "$_run_id" ] && [ "$_run_finished" != "1" ]; then
        bash "$_ljd" finish "$_run_id" "$rc" >/dev/null 2>&1 || true
        _run_finished=1
      fi
      trap - TERM HUP INT EXIT
      return "$rc"
    fi
    if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
      echo "$agent: REFUSED -- lost the push race $attempt time(s) in a row; origin/$DEFAULT_BRANCH keeps moving during the merge+test window. Nothing pushed; $disp_branch is untouched."
      if [ -n "$_run_id" ] && [ "$_run_finished" != "1" ]; then
        bash "$_ljd" finish "$_run_id" 4 "lost push race $attempt times" >/dev/null 2>&1 || true
        _run_finished=1
      fi
      trap - TERM HUP INT EXIT
      return 4
    fi
    attempt=$((attempt+1))
    [ -n "$_run_id" ] && bash "$_ljd" heartbeat "$_run_id" >/dev/null 2>&1 || true
    say "$agent: another agent landed during the merge+test window -- re-merging onto the new origin/$DEFAULT_BRANCH and verifying again (attempt $attempt/$MAX_ATTEMPTS)"
  done
}

# Card c4590365 (Peti 13835): one inter-agent message when a single-run land (--card or plain-agent
# mode) finishes, so the calling agent does not have to poll/tail/sleep on this process. Mirrors
# fleet-test.sh's fleet_test_notify_finish -- same /api/messages, self-addressed (from=caller,
# to=caller; "from":"system" is rejected with HTTP 403, reserved for in-process senders), best-effort, never
# changes $rc. Deliberately NOT wired into land_batch's internal land_with_retry fallback loop
# (line ~2253): that loop's $agent is a batch survivor, not "the agent that started this run" --
# the batch's own caller already gets ONE result via its own return path, and a single survivor's
# fallback-path finish is not the run the caller is waiting on.
land_notify_finish() { # $1=caller_agent $2=rc $3=card_id (may be empty) $4=dry (1 if --dry-run, may be empty)
  local caller="$1" rc="$2" card="${3:-}" dry="${4:-0}" tf
  tf="$(_kc_token_file 2>/dev/null)" || return 0
  [ -f "$tf" ] || return 0
  local verdict
  # WhiteHat F-B MEDIUM (card c4590365, comment 34613): land_one's dry-run branch (line ~1937)
  # returns 0 on a PREVIEW that never pushed anything -- without this check that rc=0 maps to
  # "LANDED" the same as a real landing, so a caller told "wait for the message, do not poll"
  # would be told a dry-run push actually happened. Checked BEFORE the rc table so dry always wins.
  if [ "$dry" = "1" ]; then
    verdict="DRY-RUN"
  else
    case "$rc" in
      0) verdict="LANDED" ;;
      2) verdict="BAD-USAGE" ;;
      3) verdict="REFUSED" ;;
      4) verdict="FAILED" ;;
      # card 2d27b27b: land_one returns 6 (never 0) when there was no branch to land at all -- it
      # never pushed anything, so this must never read as LANDED to a caller or closure sweep.
      6) verdict="NOTHING-TO-LAND" ;;
      # card 2d27b27b, msg 24478: rc=7 is a --card gate check refusal (no usable verdict, or the
      # designated gates do not all AGREE) -- distinct from rc=6's benign-looking no-op, and from
      # rc=3's generic precondition REFUSED, so a reader sees this was a gate finding, not a setup
      # problem or a no-op.
      7) verdict="REFUSED-GATE" ;;
      *) verdict="UNKNOWN" ;;
    esac
  fi
  # "from": caller, not "system" -- the dashboard rejects "system" over this Bearer-token HTTP
  # API with 403 "from is reserved for in-process system senders" (curl is never in-process).
  # A self-addressed message (from==to==caller) is accepted. Measured live, card c4590365: the
  # fleet-test.sh sibling of this function had used "system" the same way and every call 403'd
  # silently (best-effort, never surfaced).
  local payload
  payload="$(python3 -c '
import json, sys
card = sys.argv[3] or "n/a"
print(json.dumps({"from": sys.argv[1], "to": sys.argv[1],
                   "content": "[marveen-land.sh] " + sys.argv[2] + " (exit " + sys.argv[4] + ")\n" +
                              "agent=" + sys.argv[1] + " card=" + card}))
' "$caller" "$verdict" "$card" "$rc" 2>/dev/null)"
  [ -n "$payload" ] || return 0
  printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
    | curl -fsS -m 15 -o /dev/null -H @- -H 'Content-Type: application/json' \
      -X POST "$KANBAN_COMMENT_API/api/messages" --data-binary "$payload" 2>/dev/null || true
}

# BATCHED LANDING (card 6ec8e9d8, MikroB plan-grilling GO msg 18291/comment 30593). Merges several
# gate-green --card branches into ONE worktree, runs fleet-test.sh ONCE on the combined result, and
# pushes ONCE -- instead of land_with_retry's one-card-at-a-time serial cost (measured 12-38 min per
# card). Reuses land_one's own per-card refusal checks (gate_verdict_check, card_designated_gates_agree,
# downward_check, decisions_tail_append_ok, the two auto-union helpers) rather than reimplementing
# them, so a card that the single-card path would refuse is dropped here too, never silently landed.
#
# A conflict or a failed check for ONE card never fails the whole batch (MikroB's explicit question,
# answered in the design comment 30551): it is dropped, named, and the batch continues with the rest
# -- symmetric with how land_one refuses a single card today. Only a RED fleet-test (or a stale push)
# abandons the whole batch, and even then the fallback is the already-proven land_with_retry path,
# one survivor at a time, not a new failure mode.
#
# No bisection in v1 (card's own instruction) and no dependency-ordering between batch members: the
# caller names the order, nothing here infers one.
#
# Usage: land_batch <dry 0|1> "<card1>:<agent1>" "<card2>:<agent2>" ...
land_batch() {
  local dry="$1"; shift
  local -a items=("$@")
  [ "${#items[@]}" -ge 1 ] || die 2 "--batch needs at least 1 card:agent pair"

  local batch_tag="batch-$$"
  export FLEET_TEST_AGENT="$batch_tag"
  export FLEET_TEST_PRIORITY=land
  # Card 0589b2d6: same reasoning as land_one's export above.
  export FLEET_TEST_LOCK_WAIT="${FLEET_TEST_LOCK_WAIT:-$LAND_FLEET_LOCK_WAIT_S}"
  # CYBERSEC NO-GO 42195 F-1: same reasoning as land_one's export above -- the batch/hourly sweep
  # must never consume the author-iteration result cache either.
  export FLEET_TEST_NO_CACHE=1
  KANBAN_COMMENT_AGENT="mikrob"

  local cards_csv=""
  local it
  for it in "${items[@]}"; do
    case "$it" in *:*) : ;; *) die 2 "--batch item must be <card>:<agent> (got: $it)" ;; esac
    cards_csv="${cards_csv:+$cards_csv,}${it%%:*}"
  done

  # A3: started/heartbeat/finished triple under ONE run_id, same journal as a single landing, plus
  # the batch's own extra land-runs.jsonl line (below) so land-run-stale-check sees a long batch as
  # alive, not STALE, and a reader can still tell "this was a batch" from the plain journal alone.
  local _ljd _run_id _run_finished=0
  _ljd="$(dirname "$0")/land-run-journal.sh"
  _run_id="$(bash "$_ljd" start marveen-land.sh "$batch_tag" "$cards_csv" "$$" 2>/dev/null || true)"
  trap '_exit_rc=$?; if [ -n "${_run_id:-}" ] && [ "${_run_finished:-0}" != "1" ]; then bash "$_ljd" finish "$_run_id" "$_exit_rc" >/dev/null 2>&1 || true; _run_finished=1; fi' EXIT

  # M4 (WhiteHat2 NO-GO 30647): land_with_retry has had group-kill TERM/HUP/INT traps since card
  # 07f1fe6e; land_batch had none. Measured: TERM to an untrapped land_batch orphaned the wrapped
  # fleet-test (reparented, still holding a CPU slot), left the disposable worktree behind, and
  # (since the only EXIT-trap write is the journal finish above) recorded the killed run as a plain
  # "finished" with no "aborted" marker. Same fix, same shape: kill the wrapped command's whole
  # process group (not just land_batch's own pid), mark the journal run aborted BEFORE exiting, and
  # run cleanup() explicitly -- a RETURN trap (set further down, once $wt exists) never fires on a
  # signal-forced exit, only on a normal function return.
  _batch_sig_stop() { # $1 = signal name (TERM/HUP/INT), $2 = its POSIX exit code (128+signum)
    _run_finished=1
    [ -n "${run_fg_killable_pid:-}" ] && kill -"$1" -- "-$run_fg_killable_pid" 2>/dev/null
    [ -n "${_run_id:-}" ] && bash "$_ljd" finish "$_run_id" "$2" "deliberate stop (SIG$1)" aborted >/dev/null 2>&1
    declare -F cleanup >/dev/null 2>&1 && cleanup 2>/dev/null
    # Cybersec2 NO-GO 31317 L1: a signal mid-fleet-test exits here before the normal RED/GREEN
    # paths below ever reach their own `rm -f "$ft_log"` -- one leaked mktemp file per killed run.
    rm -f "${ft_log:-}" 2>/dev/null
    trap - EXIT
    exit "$2"
  }
  trap '_batch_sig_stop TERM 143' TERM
  trap '_batch_sig_stop HUP 129' HUP
  trap '_batch_sig_stop INT 130' INT

  local _batch_start_ts; _batch_start_ts="$(date +%s)"
  local -a survivors=() drop_cards=() drop_reasons=()
  local -A surv_agent=() surv_work_sha=() surv_gate_sha=() surv_ungated_reason=()
  local ALLOW_UNGATED_CARDS="${ALLOW_UNGATED_CARDS:-}"
  local fleet_test_result="" batch_outcome="" first_failing_file="" bump_note="none"

  _batch_finish() { # $1 = fleet_test "green"/"red"/"-", $2 = result, $3 = exit code
    local wall; wall=$(( $(date +%s) - _batch_start_ts ))
    local dropped_json
    dropped_json="$(python3 -c '
import json,sys
cards=sys.argv[1].split(",") if sys.argv[1] else []
reasons=sys.argv[2].split("\x1e") if sys.argv[2] else []
print(json.dumps(dict(zip(cards,reasons))))' "$(IFS=,; echo "${drop_cards[*]:-}")" "$(IFS=$'\x1e'; echo "${drop_reasons[*]:-}")" 2>/dev/null)" || dropped_json="{}"
    local line
    line="$(python3 -c '
import json,sys
print(json.dumps({"mode":"batch","cards":sys.argv[1].split(",") if sys.argv[1] else [],
  "survivors":sys.argv[2].split(",") if sys.argv[2] else [],"dropped":json.loads(sys.argv[3]),
  "fleet_test":sys.argv[4],"first_failing_file":sys.argv[5] or None,"result":sys.argv[6],
  "wall_seconds":int(sys.argv[7])}))' \
      "$cards_csv" "$(IFS=,; echo "${survivors[*]:-}")" "$dropped_json" "$1" "$first_failing_file" "$2" "$wall" \
      2>/dev/null)" || line=""
    # P7 (card 24a12714): respect LAND_RUN_JOURNAL_FILE, same override land-run-journal.sh already
    # reads -- without this the batch/unrecorded lines below always hit the REAL store/land-runs.jsonl
    # even under --selftest-land-batch, so two concurrent selftest runs interleave in one shared file.
    [ -n "$line" ] && printf '%s\n' "$line" >>"${LAND_RUN_JOURNAL_FILE:-$(dirname "$0")/land-runs.jsonl}" 2>/dev/null
    if [ -n "$_run_id" ] && [ "$_run_finished" != "1" ]; then
      bash "$_ljd" finish "$_run_id" "$3" "batch: $2" >/dev/null 2>&1 || true
      _run_finished=1
    fi
  }

  # L1 (WhiteHat2 NO-GO 30647): every fallback site used to `return 0` unconditionally, so a caller
  # could not tell "the batch fell back and every survivor still landed one-by-one" from "it fell
  # back and NOTHING landed" -- both read as success. Shared by all four fallback sites below.
  _fallback_land_all() { # $1 = fleet_test tag for the journal, $2 = result label
    local any_landed=0 fb_rc
    for card in "${survivors[@]}"; do
      LAND_CARD="$card" land_with_retry "${surv_agent[$card]}" 0 "card/$card"
      fb_rc=$?
      [ "$fb_rc" -eq 0 ] && any_landed=1
    done
    if [ "$any_landed" = 1 ]; then
      _batch_finish "$1" "$2" 0
      return 0
    fi
    _batch_finish "$1" "$2" 4
    return 4
  }

  g fetch -q origin "$DEFAULT_BRANCH" || die 3 "could not fetch origin/$DEFAULT_BRANCH"

  # Lock the batch WINDOW, same FIFO-ticket + flock as a single landing (card 5d9731cd/24d1543f) --
  # a batch is one landing-shaped unit from the lock's point of view, held once for every card in it.
  LAND_LOCK_FD=""
  local land_lock_started land_lock_announced=0 land_lock_last_note land_lock_waited land_lock_ticket
  land_lock_started="$(date +%s)"; land_lock_last_note="$land_lock_started"
  land_lock_ticket="$(land_lock_take_ticket)" || die 3 "could not create a landing-queue ticket under '$LAND_LOCK_FILE.tickets'"
  while ! { land_lock_is_head "$land_lock_ticket" && acquire_land_lock; }; do
    land_lock_waited=$(( $(date +%s) - land_lock_started ))
    if [ "$land_lock_waited" -ge "$LAND_LOCK_WAIT_MAX_S" ]; then
      rm -f "$land_lock_ticket" 2>/dev/null
      echo "batch: REFUSED -- could not acquire the landing lock after $((land_lock_waited / 60)) min. Nothing pushed." >&2
      _batch_finish "-" "lock-timeout" 4
      trap - TERM HUP INT EXIT
      return 4
    fi
    if [ "$land_lock_announced" -eq 0 ]; then
      land_lock_announced=1
      echo "batch ($cards_csv): another landing holds the develop lock -- queueing (cap ${LAND_LOCK_WAIT_MAX_S}s)" >&2
    elif [ $(( $(date +%s) - land_lock_last_note )) -ge "$LAND_LOCK_KEEPALIVE_S" ]; then
      land_lock_last_note="$(date +%s)"
      [ -n "$_run_id" ] && bash "$_ljd" heartbeat "$_run_id" >/dev/null 2>&1 || true
    fi
    sleep "$LAND_LOCK_POLL_S"
  done
  rm -f "$land_lock_ticket" 2>/dev/null

  cleanup() { release_land_lock_fd; }
  trap cleanup RETURN

  g fetch -q origin "$DEFAULT_BRANCH" || die 3 "could not fetch origin/$DEFAULT_BRANCH"
  local base_sha; base_sha="$(g rev-parse "origin/$DEFAULT_BRANCH")"
  local wt="${MARVEEN_SCRATCH_DIR}/marveen-land-${batch_tag}"
  mkdir -p "$MARVEEN_SCRATCH_DIR"
  rm -rf "$wt"
  g worktree add --detach -q "$wt" "origin/$DEFAULT_BRANCH" || die 3 "could not create the batch landing worktree"
  cleanup() {
    [ -n "${wt:-}" ] && g worktree remove --force "$wt" >/dev/null 2>&1
    release_land_lock_fd
    return 0
  }

  local card agent branch pre_head land_sha down_log mb merge_err conflicted gate_rc desig_rc work_sha gsha_tip_rc

  _batch_drop() { # $1 = card id, $2 = reason -- names the drop out loud, not just into the journal
    drop_cards+=("$1"); drop_reasons+=("$2")
    say "batch: dropping $1 -- $2"
  }

  for it in "${items[@]}"; do
    card="${it%%:*}"; agent="${it#*:}"
    branch="card/$card"

    g show-ref --verify --quiet "refs/heads/$branch" || {
      _batch_drop "$card" "no branch $branch"; continue
    }

    # A1: re-check "already landed" INSIDE the lock, after a fresh fetch -- a card another agent
    # landed with a plain --card while THIS batch queued for the lock must never be merged twice.
    g fetch -q origin "$DEFAULT_BRANCH" >/dev/null 2>&1
    if g merge-base --is-ancestor "$branch" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
      _batch_drop "$card" "already landed on origin/$DEFAULT_BRANCH (concurrent land while batch waited for the lock)"
      continue
    fi

    work_sha="$(g rev-parse "$branch")"
    pre_head="$(git -C "$wt" rev-parse HEAD)"

    local _dtag_mb; _dtag_mb="$(git -C "$wt" merge-base HEAD "$branch" 2>/dev/null)"
    if [ -n "$_dtag_mb" ] && ! decisions_tail_append_ok "$wt" "$_dtag_mb" "$branch" "DECISIONS.md" "$ALLOW_ARCHIVE" 2>/dev/null; then
      _batch_drop "$card" "DECISIONS.md on $branch is not a pure tail append"; continue
    fi

    down_log="$(git -C "$wt" log --no-merges --format='%h%x09%s' "$pre_head..$branch")"
    # DOWNWARD_CHECK_REPO (card 8ca1f91d, Cybersec NO-GO F1) -- same reasoning as land_one's call.
    if ! DOWNWARD_CHECK_REPO="$wt" downward_check "$down_log" "$card" "$ALLOW_STACKED" 1 "$agent" 2>/dev/null; then
      _batch_drop "$card" "foreign-card commits on $branch (downward check)"; continue
    fi

    land_sha="$(git -C "$wt" rev-parse "$branch" 2>/dev/null)" || land_sha="$branch"
    # M1 (WhiteHat2 NO-GO 30647): --allow-ungated used to be CARD_ALLOW_UNGATED, the SAME global
    # land_one's single-card path reads -- so one flag tolerated EVERY card in the batch, silently.
    # Scoped per-card here: a card only rides ungated if its own id is named in ALLOW_UNGATED_CARDS
    # (CSV, --allow-ungated-cards), same naming-not-blanket shape as --allow-stacked.
    local card_ungated_ok=0
    case ",$(printf '%s' "$ALLOW_UNGATED_CARDS" | tr 'A-F' 'a-f' | tr -d '[:space:]')," in
      *",$card,"*) card_ungated_ok=1 ;;
    esac

    # Card 9d9d5ab2 (CYBERSEC FOLLOW-UP-A on e9e1e771): the same tip-vs-latest-REVIEW-Gate-SHA
    # check land_one's single-card path runs, reused here via gate_sha_tip_check (not
    # re-implemented) so a card whose card/<id> tip is BEHIND/AHEAD-with-ungated-code/unrelated to
    # its own latest REVIEW's Gate-SHA is dropped, not merged, same rules including the
    # DECISIONS.md/package.json/README.md churn exception. One card's mismatch only drops that
    # card -- the loop's own `continue` lets the rest of the batch proceed.
    gate_sha_tip_check "$card" "$branch" "$agent" "$work_sha" "$card_ungated_ok"
    gsha_tip_rc=$?
    if [ "$gsha_tip_rc" -ne 0 ]; then
      _batch_drop "$card" "Gate-SHA mismatch vs latest REVIEW (card 9d9d5ab2, reusing the e9e1e771/35f67e7d check -- see the refusal above for BEHIND/AHEAD/unresolvable detail)"
      continue
    fi
    if [ -n "$GATE_SHA_TIP_TOLERATED_REASON" ]; then
      surv_ungated_reason[$card]="${surv_ungated_reason[$card]:+${surv_ungated_reason[$card]}; }$GATE_SHA_TIP_TOLERATED_REASON"
    fi

    GATE_CHECK_OVERRIDE_ARMED="$card_ungated_ok" gate_verdict_check "$card" "$land_sha" refuse >/dev/null 2>&1
    gate_rc=$?
    if [ "$gate_rc" -eq 2 ]; then
      _batch_drop "$card" "FAILING gate verdict for $land_sha"; continue
    elif [ "$gate_rc" -ne 0 ] && [ "$card_ungated_ok" != "1" ]; then
      _batch_drop "$card" "no passing gate verdict for $land_sha"; continue
    elif [ "$gate_rc" -ne 0 ]; then
      say "batch: $card gate-check: no usable verdict, TOLERATED by --allow-ungated-cards -- this card lands deliberately ungated"
      surv_ungated_reason[$card]="no usable QA verdict for $land_sha"
    fi

    card_designated_gates_agree "$card" "$land_sha" >/dev/null 2>&1
    desig_rc=$?
    if [ "$desig_rc" -eq 2 ]; then
      _batch_drop "$card" "FAILING designated-gate verdict for $land_sha"; continue
    elif [ "$desig_rc" -ne 0 ] && [ "$card_ungated_ok" != "1" ]; then
      _batch_drop "$card" "designated gates do not AGREE for $land_sha"; continue
    elif [ "$desig_rc" -ne 0 ]; then
      say "batch: $card designated-gate-check: no AGREE from the card's designated gates, TOLERATED by --allow-ungated-cards"
      surv_ungated_reason[$card]="${surv_ungated_reason[$card]:+${surv_ungated_reason[$card]}; }the card's designated gates do not all AGREE on $land_sha"
    fi

    local msg="merge: $branch into $DEFAULT_BRANCH (marveen-land --batch $batch_tag, card $card)"
    if ! merge_err="$(git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob \
                      merge --no-ff "$branch" -m "$msg" 2>&1)"; then
      conflicted="$(git -C "$wt" diff --name-only --diff-filter=U)"
      if [ "$conflicted" = "DECISIONS.md" ] && try_append_union "$wt" "DECISIONS.md"; then
        git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob commit --no-edit -q || {
          _batch_drop "$card" "auto-unioned DECISIONS.md but the merge commit failed"; git -C "$wt" merge --abort 2>/dev/null; continue
        }
      elif [ "$conflicted" = "README.md" ] && try_readme_bullet_union "$wt" "README.md"; then
        git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob commit --no-edit -q || {
          _batch_drop "$card" "auto-unioned README.md but the merge commit failed"; git -C "$wt" merge --abort 2>/dev/null; continue
        }
      else
        git -C "$wt" merge --abort 2>/dev/null
        _batch_drop "$card" "merge conflict in: ${conflicted:-$merge_err}"; continue
      fi
    fi

    # SEAM CHECK against the merge-base of this card's branch and the batch's CURRENT head (what it
    # is actually merging onto, which already carries earlier survivors) -- not the original
    # base_sha, per the design comment: a later card must be checked against what is already IN
    # the batch.
    mb="$(git -C "$wt" merge-base "$branch" "$pre_head")"
    local branch_files main_files overlap lost=0 f line body
    branch_files="$(git -C "$wt" diff --name-only "$mb..$branch")"
    main_files="$(git -C "$wt" diff --name-only "$mb..$pre_head")"
    overlap="$(comm -12 <(echo "$branch_files" | sort) <(echo "$main_files" | sort))"
    if [ -n "$overlap" ]; then
      while IFS= read -r f; do
        [ -n "$f" ] || continue
        if [ ! -f "$wt/$f" ]; then
          git -C "$wt" cat-file -e "$branch:$f" 2>/dev/null || git -C "$wt" cat-file -e "$pre_head:$f" 2>/dev/null || continue
          lost=$((lost+1)); continue
        fi
        while IFS= read -r line; do
          case "$line" in (''|'+++'*) continue ;; esac
          body="${line#+}"; [ -n "${body// }" ] || continue
          grep -qF -- "$body" "$wt/$f" || lost=$((lost+1))
        done < <(git -C "$wt" diff "$mb..$branch" -- "$f" | grep '^+')
        while IFS= read -r line; do
          case "$line" in (''|'+++'*) continue ;; esac
          body="${line#+}"; [ -n "${body// }" ] || continue
          grep -qF -- "$body" "$wt/$f" || lost=$((lost+1))
        done < <(git -C "$wt" diff "$mb..$pre_head" -- "$f" | grep '^+')
      done < <(echo "$overlap")
    fi
    if [ "$lost" -gt 0 ]; then
      git -C "$wt" reset -q --hard "$pre_head"
      _batch_drop "$card" "$lost seam loss(es) against the batch-so-far"; continue
    fi

    local this_merge_sha; this_merge_sha="$(git -C "$wt" rev-parse HEAD)"
    survivors+=("$card")
    surv_agent[$card]="$agent"
    surv_work_sha[$card]="$work_sha"
    surv_gate_sha[$card]="$this_merge_sha"
    say "batch: $card merged cleanly (own merge sha $(git -C "$wt" rev-parse --short HEAD))"
  done

  if [ "${#survivors[@]}" -eq 0 ]; then
    say "batch: no survivors -- nothing to land"
    _batch_finish "-" "nothing-to-land" 0
    trap - TERM HUP INT EXIT
    return 0
  fi

  if [ "$dry" = "1" ]; then
    say "batch: DRY-RUN -- survivors: ${survivors[*]}, dropped: ${drop_cards[*]:-none} -- not testing, not pushing"
    _batch_finish "-" "dry-run" 0
    trap - TERM HUP INT EXIT
    return 0
  fi

  # npm lockfile drift on the FINAL combined HEAD -- same check land_one runs, once here.
  local NPM_LF_OUT; NPM_LF_OUT="$("$(dirname "$0")/npm-lockfile-sync-check.sh" --repo "$wt" --ref "$(git -C "$wt" rev-parse HEAD)" --base "origin/$DEFAULT_BRANCH" 2>&1)"
  local npm_rc=$?
  if [ "$npm_rc" -eq 1 ]; then
    say "batch: npm lockfile drift on the combined result -- abandoning the batch, falling back one-by-one (that path re-checks per card)"
    say "$NPM_LF_OUT"
    git -C "$wt" worktree 2>/dev/null; # no-op, cleanup() below removes it
    cleanup
    trap - TERM HUP INT RETURN EXIT
    _fallback_land_all "-" "fallback-one-by-one (npm lockfile drift)"
    return $?
  fi

  # A2: exactly ONE version-bump commit per batch, after the last merge.
  local upstream_ver new_ver
  if upstream_ver="$(bump_upstream_version "$wt" 2>&1)" && [[ "$upstream_ver" != unchanged:* ]]; then
    say "batch: main version caught up to $upstream_ver"
  fi
  if new_ver="$(bump_fork_version "$wt" 2>&1)"; then
    git -C "$wt" add package.json package-lock.json 2>/dev/null
    if git -C "$wt" -c user.email=mikrob@marveen.local -c user.name=mikrob \
          commit -q -m "chore(version): bump to $new_ver (marveen-land --batch, $batch_tag)"; then
      bump_note="$new_ver"
      say "batch: version bumped to $new_ver (one commit for the whole batch)"
    fi
  fi

  local combined_head; combined_head="$(git -C "$wt" rev-parse HEAD)"

  # Dual-copy fleet-test.sh rule, same as land_one -- checked per SURVIVOR against the ORIGINAL
  # batch base (not per-merge-step), per the design comment.
  local touched_fleet_test="" c
  for c in "${survivors[@]}"; do
    [ -n "$(g diff --name-only "$base_sha..card/$c" -- store/fleet-test.sh)" ] && touched_fleet_test=1
  done

  # A5: tee the fleet-test output to a log so a red run's first failing test file can be named
  # (run_fg_killable streams straight to the terminal, it captures nothing on its own).
  local ft_log; ft_log="$(mktemp)"
  local ft_ok=1
  if [ -n "$TEST_CMD" ]; then
    run_fg_killable "$wt" "$TEST_CMD $combined_head 2>&1 | tee $ft_log" || ft_ok=0
  elif [ -z "$touched_fleet_test" ]; then
    run_fg_killable "$wt" "$MAIN/store/fleet-test.sh --ref $combined_head 2>&1 | tee $ft_log" || ft_ok=0
  else
    say "batch: a survivor touches store/fleet-test.sh -- requiring both the trusted \$MAIN copy and the batch's own copy"
    run_fg_killable "$wt" "$MAIN/store/fleet-test.sh --ref $combined_head 2>&1 | tee $ft_log" || ft_ok=0
    [ "$ft_ok" -eq 1 ] && { run_fg_killable "$wt" "$wt/store/fleet-test.sh --ref $combined_head 2>&1 | tee $ft_log" || ft_ok=0; }
  fi

  if [ "$ft_ok" -ne 1 ]; then
    first_failing_file="$(grep -m1 -oE '[A-Za-z0-9_./-]+\.test\.[jt]sx?' "$ft_log" 2>/dev/null || true)"
    rm -f "$ft_log" 2>/dev/null
    say "batch: fleet-test RED on the combined result (first failing file: ${first_failing_file:-unknown}) -- abandoning the batch, falling back to land_with_retry one card at a time (no bisection in v1)"
    cleanup
    trap - TERM HUP INT RETURN EXIT
    _fallback_land_all red "fallback-one-by-one"
    return $?
  fi
  rm -f "$ft_log" 2>/dev/null
  say "batch: fleet-test GREEN on the combined result ($(git -C "$wt" diff --name-only "$base_sha..$combined_head" | wc -l) file(s) changed since $DEFAULT_BRANCH base)"

  local conflict_markers; conflict_markers="$(find_conflict_markers "$wt")"
  if [ -n "$conflict_markers" ]; then
    say "batch: unresolved conflict markers in the combined result -- abandoning the batch, falling back one-by-one"
    echo "$conflict_markers" | sed 's/^/    /'
    git -C "$wt" reset -q --hard "$base_sha"
    cleanup
    trap - TERM HUP INT RETURN EXIT
    _fallback_land_all red "fallback-one-by-one (conflict markers)"
    return $?
  fi

  local push_err
  if ! push_err="$(git -C "$wt" push origin "HEAD:$DEFAULT_BRANCH" 2>&1)"; then
    say "batch: PUSH FAILED (likely lost a race against another landing) -- abandoning the batch, falling back one-by-one, which re-merges onto the new tip itself:"
    echo "$push_err" | sed 's/^/    /'
    cleanup
    trap - TERM HUP INT RETURN EXIT
    _fallback_land_all green "fallback-one-by-one (lost push race)"
    return $?
  fi
  g fetch -q origin "$DEFAULT_BRANCH"

  # L2 (WhiteHat2 NO-GO 30647): land_one runs these four steps after every single-card push so the
  # live checkout, blast-radius graph, code-graph and (if src/ moved) dist/ follow the landed state
  # -- land_batch pushed too, but never ran them, so a batch push left all four one landing stale
  # until the next single --card landing happened to refresh them. Once, for the combined result,
  # same order (sync BEFORE index) and same non-fatal-by-construction shape as land_one's copy.
  local live_synced=0
  sync_live_install && live_synced=1
  "$(dirname "$0")/blast-radius-check.py" --refresh "$MAIN" 2>&1 | sed 's/^/  /' || true
  "$(dirname "$0")/graphify.sh" build "$MAIN" 2>&1 | tail -1 | sed 's/^/  graphify: /' || true
  if git -C "$wt" diff --name-only "$base_sha..$combined_head" -- src/ | grep -q .; then
    rebuild_live_install
  fi
  "$(dirname "$0")/kg-check-landing.sh" --repo marveen --repo-dir "$wt" --base "$base_sha" \
    --sha "$combined_head" --actor "marveen-land:batch" --main-dist "$MAIN/dist" 2>&1 | sed 's/^/  /' || true
  # Card 08f024cd (MikroB correction, msg 29308): same gating as land_one's copy -- only
  # rebaseline when sync_live_install actually fast-forwarded the live tree. timeout: F-4, same
  # reasoning as land_one's copy above.
  if [ "$live_synced" = 1 ]; then
    timeout 60 "$(dirname "$0")/execution-surface-tripwire.py" --main "$MAIN" --rebaseline \
      --reason "marveen-land:batch:$combined_head" 2>&1 | sed 's/^/  /' || true
  fi

  say "batch: LANDED -- ${#survivors[@]} card(s) (${survivors[*]}) -> origin/$DEFAULT_BRANCH (develop tip $(git -C "$wt" rev-parse --short HEAD))"
  echo "Gate-SHA: n/a -- see per-card Merge-SHA below, each card's own merge commit"

  local unrecorded=()
  for card in "${survivors[@]}"; do
    # A4: if the push already succeeded, a record/comment failure must never trigger a retry of the
    # push -- it only gets named so a sweep can repair it later. Checks BOTH the card_landings row
    # and the LANDOLVA comment (record_card_landing itself is best-effort/fire-and-forget, same as
    # land_one's single-card use of it, so the row's own status is captured separately here).
    local tf; tf="$(_kc_token_file 2>/dev/null)"
    local http_code="000" rec_code="000"
    if [ -n "$tf" ] && [ -f "$tf" ]; then
      # Card 595c8f7c F-2: hardcoded "1", not $CARD_BRANCH_MODE -- a batch item is a card:agent
      # pair by definition (land_batch's own argument shape), so this landing is card-mode
      # regardless of CARD_BRANCH_MODE, which land_one's SHARED refusal checks (verdict_mode,
      # carry-forward) also read for a different purpose and which several selftest cases
      # deliberately exercise at 0 (report-mode) when calling land_batch() directly. Previously
      # this read $CARD_BRANCH_MODE, which only the real --batch CLI dispatch block (not a direct
      # land_batch() call, i.e. every selftest case) ever set to "1" -- so every batch landing this
      # selftest covered silently recorded card_mode: false.
      local rpayload; rpayload="$(python3 -c '
import json,sys
print(json.dumps({"card_id":sys.argv[1],"work_sha":sys.argv[2],"merge_sha":sys.argv[3],"repo":"marveen","landed_by":sys.argv[4],"card_mode":True}))' \
        "$card" "${surv_work_sha[$card]}" "${surv_gate_sha[$card]}" "${surv_agent[$card]}" 2>/dev/null)"
      rec_code="$(printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
        | curl -s --max-time 10 -o /dev/null -w '%{http_code}' -H @- \
          -X POST "$KANBAN_COMMENT_API/api/card-landings" -H 'Content-Type: application/json' \
          --data-binary "$rpayload" 2>/dev/null)" || rec_code="000"
    fi
    if [ -n "$tf" ] && [ -f "$tf" ]; then
      local comment_body="LANDOLVA (automatikus, marveen-land.sh --batch $batch_tag)
Merge-SHA: ${surv_gate_sha[$card]} (a gate altal mar verdiktelt Gate-SHA a korabbi REVIEW-ban all)
Batch: ${survivors[*]}, version bump: $bump_note"
      local cpayload; cpayload="$(python3 -c '
import json,sys; print(json.dumps({"card_id":sys.argv[1],"author":"mikrob","content":sys.argv[2]}))' "$card" "$comment_body" 2>/dev/null)"
      http_code="$(printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
        | curl -s --max-time 10 -o /dev/null -w '%{http_code}' -H @- \
          -X POST "$KANBAN_COMMENT_API/api/kanban/$card/comments" -H 'Content-Type: application/json' \
          --data-binary "$cpayload" 2>/dev/null)" || http_code="000"
    fi
    case "$http_code" in 2??) : ;; *) unrecorded+=("$card"); continue ;; esac
    case "$rec_code" in 2??) : ;; *) unrecorded+=("$card") ;; esac
  done
  if [ "${#unrecorded[@]}" -gt 0 ]; then
    say "batch: landed but could not post the LANDOLVA comment for: ${unrecorded[*]} (dashboard unreachable?) -- named in the journal for a repair sweep, push was NOT retried"
    local urec_line; urec_line="$(python3 -c '
import json,sys
print(json.dumps({"mode":"batch-landed-unrecorded","cards":sys.argv[1].split(","),"merge_head":sys.argv[2]}))' \
      "$(IFS=,; echo "${unrecorded[*]}")" "$combined_head" 2>/dev/null)"
    [ -n "$urec_line" ] && printf '%s\n' "$urec_line" >>"${LAND_RUN_JOURNAL_FILE:-$(dirname "$0")/land-runs.jsonl}" 2>/dev/null
  fi

  # M1 (WhiteHat2 NO-GO 30647): post the SAME "UNGATED LANDING" note land_one posts, per card that
  # actually rode ungated -- only AFTER the push is confirmed (N2's own reasoning: a note posted
  # before the push is confirmed could end up on a card that never actually landed).
  for card in "${survivors[@]}"; do
    [ -n "${surv_ungated_reason[$card]:-}" ] || continue
    _note_ungated_landing "${surv_agent[$card]}" "$card" "${surv_ungated_reason[$card]}"
  done

  _batch_finish green pushed 0
  trap - TERM HUP INT EXIT
  return 0
}

# Self-test hook, card 46194693 F1 (WhiteHat 17020): the EXISTING --selftest block (above, in
# this same file) only ever exercises release_land_lock_fd/acquire_land_lock in isolation -- it
# `exit`s before land_one's own definition is reached, so it structurally CANNOT call the real
# function. WhiteHat measured exactly that gap: 3 mutants of the cleanup() call sites (a
# dead-branch `false &&` guard, and the call moved into a comment) left that block's own
# text-pin checks green. This hook runs AFTER land_one/land_with_retry are defined, so it can call
# land_one FOR REAL, through a real git fixture, and verify the OS-level flock with an
# independent, real `flock -n` afterward -- not a text search.
if [ "${1:-}" = "--selftest-land-lock-release" ]; then
  # $MAIN (and everything derived from it, like $LAND_LOCK_FILE's default) was already fixed at
  # this file's own top (line ~86, from $MARVEEN_MAIN) BEFORE this hook's code runs -- so the
  # fixture's own path has to be known and exported into MARVEEN_MAIN BEFORE this script starts,
  # not set from inside it. Build the fixture first, under a plain, git-only subshell (no `g`
  # helper needed yet), then re-exec THIS SAME script with MARVEEN_MAIN now pointing at it.
  LFTMP="$(mktemp -d)"
  git init -q --bare "$LFTMP/origin.git"
  git init -q "$LFTMP/seed"
  git -C "$LFTMP/seed" checkout -q -b develop
  git -C "$LFTMP/seed" -c user.email=t@t -c user.name=t commit -q --allow-empty -m seed
  git -C "$LFTMP/seed" remote add origin "$LFTMP/origin.git"
  git -C "$LFTMP/seed" push -q origin develop
  git -C "$LFTMP/origin.git" symbolic-ref HEAD refs/heads/develop
  git clone -q "$LFTMP/origin.git" "$LFTMP/main" 2>/dev/null
  git -C "$LFTMP/main" checkout -q develop
  mkdir -p "$LFTMP/main/store"
  # KANBAN_COMMENT_API dead so no real dashboard call can ever happen (the lock-file default
  # below already resolves correctly off MARVEEN_MAIN, no separate override needed for it).
  exec env MARVEEN_MAIN="$LFTMP/main" MARVEEN_LAND_SELFTEST_TMP="$LFTMP" \
    KANBAN_COMMENT_API="http://127.0.0.1:1" \
    bash "$0" --selftest-land-lock-release-inner
fi

if [ "${1:-}" = "--selftest-land-lock-release-inner" ]; then
  fail=0; n=0
  LFTMP="$MARVEEN_LAND_SELFTEST_TMP"
  trap 'rm -rf "$LFTMP"' EXIT
  # This hook calls land_one() directly, bypassing the main dispatch's own arg-parsing (line
  # ~1186) which normally sets these before land_one is ever reachable. Under `set -u` an unset
  # LAND_CARD at line ~608 (downward_check) is a fatal "unbound variable" that kills the whole
  # script with no RETURN-trap cleanup -- a test-fixture gap, not a real land_one bug. ALLOW_ARCHIVE
  # joined this list when card acffb1d6 wired it into the same decisions_tail_append_ok call site
  # that case B's land_one actually reaches (case A returns before that point, which is why it
  # passed while this was still missing).
  LAND_CARD=""
  ALLOW_STACKED=""
  ALLOW_ARCHIVE=0

  flock_is_free() { # 0 = free (lock acquired and released by THIS probe), 1 = still held
    (
      exec 8>>"$LAND_LOCK_FILE"
      flock -n 8
    ) 2>/dev/null
  }

  # --- case A: the CHEAP exit path through the FIRST cleanup() (lock-only, no worktree yet) ----
  # "already fully landed" (land_one:572) returns 0 before any worktree is created.
  git -C "$LFTMP/main" branch -q "agent/fixture-a/work" develop
  land_one fixture-a false > "$LFTMP/out-a" 2>&1
  n=$((n+1))
  if flock_is_free; then echo "  ok   case A (already-landed, first cleanup()): lock is free after land_one returns"
  else echo "  FAIL case A: lock STILL HELD after land_one returned (out: $(cat "$LFTMP/out-a"))"; fail=1; fi

  # --- case B: a REAL failure AFTER the worktree is created, through the SECOND cleanup() (lock
  # + worktree removal) -- MARVEEN_LAND_TEST=false forces fleet-test to "fail" without running it.
  git -C "$LFTMP/main" checkout -q -b "agent/fixture-b/work" develop
  echo change > "$LFTMP/main/fixture-b-file.txt"
  git -C "$LFTMP/main" add fixture-b-file.txt
  git -C "$LFTMP/main" -c user.email=t@t -c user.name=t commit -q -m "fixture-b change"
  git -C "$LFTMP/main" checkout -q develop
  n=$((n+1))
  # TEST_CMD is read ONCE from MARVEEN_LAND_TEST at this script's own top (line ~422, long before
  # this hook runs) -- a per-call env prefix on a shell FUNCTION call does not retroactively change
  # an already-computed global, so it is reassigned directly here instead.
  TEST_CMD=false
  land_one fixture-b false > "$LFTMP/out-b" 2>&1
  if flock_is_free; then echo "  ok   case B (fleet-test failure, second cleanup()): lock is free after land_one returns"
  else echo "  FAIL case B: lock STILL HELD after land_one returned (out: $(cat "$LFTMP/out-b"))"; fail=1; fi
  n=$((n+1))
  # F2 fix (Cybered NO-GO 29382): use the EXACT path -- marveen-land-fixture-b-$$ -- not a glob.
  # A glob matches every concurrent run's fixture worktree: 8-parallel test measured 1/8 false FAILs
  # and rm -rf on the glob deletes another run's live worktree mid-run.
  if ls -d "${MARVEEN_SCRATCH_DIR}/marveen-land-fixture-b-$$" >/dev/null 2>&1; then
    echo "  FAIL case B: the disposable landing worktree was not removed"; fail=1
    rm -rf "${MARVEEN_SCRATCH_DIR}/marveen-land-fixture-b-$$" 2>/dev/null
  else
    echo "  ok   case B: the disposable landing worktree was removed (second cleanup() ran)"
  fi

  echo
  if [ "$fail" -eq 0 ]; then echo "selftest-land-lock-release: $n case(s), PASS"; exit 0
  else echo "selftest-land-lock-release: $n case(s), FAIL"; exit 1
  fi
fi

# Self-test for land_notify_finish (card c4590365). Same reason as --selftest-land-lock-release
# above: the function is defined after the main --selftest block's exit point, so it has to be
# called for real, through a real stub HTTP server, not reasoned about from source text.
if [ "${1:-}" = "--selftest-land-notify" ]; then
  LNTMP="$(mktemp -d)"
  cat >"$LNTMP/stub.py" <<'EOS'
import http.server, os, socketserver, sys
LOG_FILE = os.environ["STUB_POST_LOG"]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(length) if length else b""
        with open(LOG_FILE, "a") as f:
            f.write(self.path + "\t" + body.decode(errors="replace") + "\n")
        self.send_response(200); self.end_headers()
    def log_message(self, *a):
        pass
with socketserver.TCPServer(("127.0.0.1", 0), H) as httpd:
    print(httpd.server_address[1]); sys.stdout.flush()
    httpd.serve_forever()
EOS
  STUB_POST_LOG="$LNTMP/post.log" python3 "$LNTMP/stub.py" >"$LNTMP/port.txt" 2>"$LNTMP/stub-err.txt" &
  stub_pid=$!
  trap 'kill "$stub_pid" 2>/dev/null; rm -rf "$LNTMP"' EXIT
  for _i in $(seq 1 50); do [ -s "$LNTMP/port.txt" ] && break; sleep 0.1; done
  stub_port="$(cat "$LNTMP/port.txt" 2>/dev/null)"
  exec env STUB_POST_LOG="$LNTMP/post.log" \
    KANBAN_COMMENT_API="http://127.0.0.1:$stub_port" \
    KANBAN_COMMENT_TOKEN_FILE="$LNTMP/token" \
    bash "$0" --selftest-land-notify-inner "$LNTMP" "$stub_pid"
fi

if [ "${1:-}" = "--selftest-land-notify-inner" ]; then
  LNTMP="$2"; stub_pid="$3"
  trap 'kill "$stub_pid" 2>/dev/null; rm -rf "$LNTMP"' EXIT
  echo dummy-token >"$KANBAN_COMMENT_TOKEN_FILE"
  fail=0; n=0

  n=$((n+1))
  land_notify_finish "fullstack" 0 "card-abc"
  line="$(grep '^/api/messages' "$STUB_POST_LOG" 2>/dev/null | tail -1)"
  path="${line%%$'\t'*}"; body="${line#*$'\t'}"
  if [ "$path" = "/api/messages" ] \
    && printf '%s' "$body" | grep -q '"to": *"fullstack"' \
    && printf '%s' "$body" | grep -q '"from": *"fullstack"' \
    && printf '%s' "$body" | grep -q 'LANDED (exit 0)' \
    && printf '%s' "$body" | grep -q 'card=card-abc'; then
    echo "  ok   land_notify_finish(rc=0): posts to /api/messages, from=caller, to=caller, LANDED, correct card"
  else
    echo "  FAIL land_notify_finish(rc=0): path=[$path] body=[$body]"; fail=1
  fi

  n=$((n+1))
  : >"$STUB_POST_LOG"
  land_notify_finish "backend" 3 ""
  line="$(grep '^/api/messages' "$STUB_POST_LOG" 2>/dev/null | tail -1)"
  body="${line#*$'\t'}"
  if printf '%s' "$body" | grep -q '"to": *"backend"' \
    && printf '%s' "$body" | grep -q 'REFUSED (exit 3)' \
    && printf '%s' "$body" | grep -q 'card=n/a'; then
    echo "  ok   land_notify_finish(rc=3, no card): REFUSED verdict, card falls back to n/a"
  else
    echo "  FAIL land_notify_finish(rc=3): body=[$body]"; fail=1
  fi

  # WhiteHat F-B MEDIUM (comment 34613): a --dry-run preview returns rc=0, same as a real landing
  # -- without the dry flag this would post "LANDED" for a run that never pushed anything.
  n=$((n+1))
  : >"$STUB_POST_LOG"
  land_notify_finish "fullstack" 0 "card-abc" "1"
  line="$(grep '^/api/messages' "$STUB_POST_LOG" 2>/dev/null | tail -1)"
  body="${line#*$'\t'}"
  if printf '%s' "$body" | grep -q 'DRY-RUN (exit 0)' \
    && ! printf '%s' "$body" | grep -q 'LANDED'; then
    echo "  ok   land_notify_finish(rc=0, dry=1): DRY-RUN verdict, never LANDED"
  else
    echo "  FAIL land_notify_finish(rc=0, dry=1): body=[$body]"; fail=1
  fi

  # card 2d27b27b: rc=6 (nothing to land, no branch existed) must read as NOTHING-TO-LAND, never
  # LANDED -- the exact false-positive fullstack caught live (msg 24147/24150, card 380a5e16).
  n=$((n+1))
  : >"$STUB_POST_LOG"
  land_notify_finish "fullstack" 6 "card-abc"
  line="$(grep '^/api/messages' "$STUB_POST_LOG" 2>/dev/null | tail -1)"
  body="${line#*$'\t'}"
  if printf '%s' "$body" | grep -q 'NOTHING-TO-LAND (exit 6)' \
    && ! printf '%s' "$body" | grep -q 'LANDED (exit'; then
    echo "  ok   land_notify_finish(rc=6): NOTHING-TO-LAND verdict, never LANDED"
  else
    echo "  FAIL land_notify_finish(rc=6): body=[$body]"; fail=1
  fi

  # card 2d27b27b, msg 24478 (MikroB Fix-Direction on MEDIUM-1): rc=7 is a --card GATE REFUSAL (no
  # usable verdict, or the designated gates do not AGREE) -- it must read as its own REFUSED-GATE
  # verdict, never as NOTHING-TO-LAND's benign-looking no-op (rc=6) and never as LANDED. A mutant
  # that collapses rc=7 back into rc=6 (i.e. removes the dedicated `7)` case so it falls through to
  # `6)`) makes this exact assertion fail, since the body would then say NOTHING-TO-LAND instead of
  # REFUSED-GATE -- this is the regression guard for that collapse.
  n=$((n+1))
  : >"$STUB_POST_LOG"
  land_notify_finish "fullstack" 7 "card-abc"
  line="$(grep '^/api/messages' "$STUB_POST_LOG" 2>/dev/null | tail -1)"
  body="${line#*$'\t'}"
  if printf '%s' "$body" | grep -q 'REFUSED-GATE (exit 7)' \
    && ! printf '%s' "$body" | grep -q 'NOTHING-TO-LAND' \
    && ! printf '%s' "$body" | grep -q 'LANDED (exit'; then
    echo "  ok   land_notify_finish(rc=7): REFUSED-GATE verdict, never NOTHING-TO-LAND, never LANDED (card 2d27b27b MEDIUM-1 fix)"
  else
    echo "  FAIL land_notify_finish(rc=7): body=[$body]"; fail=1
  fi

  # Negative control (guards-that-pin-behaviour): with no readable token file, nothing is posted.
  n=$((n+1))
  rm -f "$KANBAN_COMMENT_TOKEN_FILE"
  : >"$STUB_POST_LOG"
  land_notify_finish "fullstack" 0 "card-abc"
  if [ ! -s "$STUB_POST_LOG" ]; then
    echo "  ok   land_notify_finish with no token file: no POST sent (fail-silent, never blocks the land)"
  else
    echo "  FAIL land_notify_finish with no token file: a POST was sent anyway: $(cat "$STUB_POST_LOG")"; fail=1
  fi

  echo
  if [ "$fail" -eq 0 ]; then echo "selftest-land-notify: $n case(s), PASS"; exit 0
  else echo "selftest-land-notify: $n case(s), FAIL"; exit 1
  fi
fi

# Self-test for land_batch (card 6ec8e9d8). Same two-step re-exec pattern as
# --selftest-land-lock-release above: build a fixture, re-exec THIS script with MARVEEN_MAIN
# pointing at it so land_batch's own definition is reachable and real, then run against it.
if [ "${1:-}" = "--selftest-land-batch" ]; then
  # Cybersec2 NO-GO 31317 H2 (blocker): the SELFTEST_BATCH_NESTED skip-guard in case N (below) is
  # the ONLY thing stopping recursion -- a mutant that breaks it (e.g. the match value changed so
  # it never equals "1") lets every nested invocation reach case N again and spawn two more of
  # itself (1 -> 2 -> 4 -> 8 ...), with NOTHING going red: no case fails, there is no summary
  # line, the process only stops because someone kills it by hand (measured: 41+ live processes,
  # 15 leaked LBTMP dirs with full caseA fixtures). This cap is INDEPENDENT of that skip-guard, so
  # it still stops the recursion even if the guard above it is the thing that broke: once a
  # SECOND level of nesting is reached (depth >= 2, i.e. a nested run's own nested run), refuse
  # immediately, before building anything.
  if [ "${SELFTEST_BATCH_DEPTH:-0}" -ge 2 ]; then
    echo "FAIL: --selftest-land-batch recursion depth ${SELFTEST_BATCH_DEPTH} >= 2 -- the case N SELFTEST_BATCH_NESTED skip-guard failed to stop recursion" >&2
    exit 3
  fi
  LBTMP="$(mktemp -d)"
  # MikroB 18453 (2026-11-14): a failure anywhere in this fixture build (git init/clone/push, all
  # under `set -e`) used to exit with NO trap installed yet -- the trap below only existed inside
  # --selftest-land-batch-inner, AFTER the exec that follows this block. Under disk pressure every
  # one of these git calls can fail, and each failure leaked this LBTMP permanently (175 such dirs,
  # ~4000 files each, is what filled /tmp to 100% and took every agent's Bash down with ENOSPC).
  trap 'rm -rf "$LBTMP"' EXIT
  # Cybersec2 NO-GO 31317 H1(b): a bare `rm -rf "$LBTMP"` trap on INT/TERM/HUP runs the cleanup
  # and then the SCRIPT CONTINUES -- a trap handler only runs an action, it does not exit on its
  # own -- so a TERM mid-fixture-build (measured: 0.6s in) removed LBTMP once and the build then
  # recreated it. Exit explicitly, with the conventional 128+signum code, so the signal actually
  # stops the script instead of being silently swallowed.
  _outer_sig_stop() { rm -rf "$LBTMP"; exit "$1"; }
  trap '_outer_sig_stop 143' TERM
  trap '_outer_sig_stop 129' HUP
  trap '_outer_sig_stop 130' INT
  # Cybersec2 NO-GO 31317 H1 (blocker): traps are process-global and get silently cleared by
  # every land_one/land_batch call inside this run (lines ~1862-1891, ~1958-2039), and even where
  # a trap DOES survive, a caught TERM/INT/HUP just runs the trap action and then the script
  # CONTINUES (a trap handler does not exit on its own) -- measured: a TERM 0.6s into the fixture
  # build above removed LBTMP once, then the script carried on and recreated it. Fixed at the
  # source, not by chasing every call site: a detached janitor that watches THIS pid from outside
  # the script's own signal handling and removes LBTMP once that pid is gone, no matter how it
  # died (normal exit, a caught signal that gets cleared later, or a signal that reaches this
  # process despite the ignores below). Ignoring TERM/INT/HUP inside the janitor itself matters
  # because a process-group-wide kill (which the wired vitest's execFileSync timeout, and a human
  # `kill -- -$pgid`, both can send) would otherwise kill the janitor at the same moment it kills
  # the thing it is watching. The EXIT trap above stays as the fast path for a normal exit.
  _land_batch_janitor_watch_pid=$$
  (
    trap '' TERM INT HUP
    while kill -0 "$_land_batch_janitor_watch_pid" 2>/dev/null; do sleep 0.2; done
    rm -rf "$LBTMP"
  ) >/dev/null 2>&1 &
  disown $! 2>/dev/null || true
  git init -q --bare "$LBTMP/origin.git"
  git init -q "$LBTMP/seed"
  git -C "$LBTMP/seed" checkout -q -b develop
  # A real package.json (QA FAIL 30639, Fix-Direction A2): without one, bump_fork_version silently
  # skips (no file to bump), and the version-bump amendment goes completely unexercised.
  printf '{\n  "name": "fixture",\n  "version": "0.0.1+mikrob.1",\n  "private": true\n}\n' >"$LBTMP/seed/package.json"
  # package-lock.json too (QA FAIL 30639 debugging note, not in the original card but needed for a
  # faithful fixture): `git add package.json package-lock.json` is atomic across its own arguments
  # -- a missing package-lock.json makes git refuse to stage EITHER file, so bump_fork_version's own
  # "commit -q" (land_one's pre-existing pattern, line ~1509, copied unchanged into land_batch)
  # silently produces no commit. Real landings never hit this because package-lock.json always
  # exists; the fixture needs it too, or the fixture lies about what production actually does.
  printf '{\n  "name": "fixture",\n  "version": "0.0.1",\n  "lockfileVersion": 3,\n  "packages": {"": {"name": "fixture", "version": "0.0.1"}}\n}\n' >"$LBTMP/seed/package-lock.json"
  git -C "$LBTMP/seed" add package.json package-lock.json
  git -C "$LBTMP/seed" -c user.email=t@t -c user.name=t commit -q -m seed
  git -C "$LBTMP/seed" remote add origin "$LBTMP/origin.git"
  git -C "$LBTMP/seed" push -q origin develop
  git -C "$LBTMP/origin.git" symbolic-ref HEAD refs/heads/develop
  git clone -q "$LBTMP/origin.git" "$LBTMP/main" 2>/dev/null
  git -C "$LBTMP/main" checkout -q develop
  mkdir -p "$LBTMP/main/store"
  # Dead-port overrides for BOTH the kanban-comment and gate-verdict API/token: real-dashboard
  # calls must never happen from a selftest (same reasoning as --selftest-land-lock-release).
  # P7 (card 24a12714): LAND_RUN_JOURNAL_FILE routes every journal write (started/heartbeat/
  # finished triple, the batch line, the batch-landed-unrecorded line) into THIS run's own
  # throwaway LBTMP instead of the real store/land-runs.jsonl -- without it two concurrent
  # --selftest-land-batch runs interleave writes in one shared file, and each run's own
  # "tail -n +offset" baseline (case A/F's _jrnl_before) can read the OTHER run's lines.
  # P6 (card 24a12714): MARVEEN_LAND_BUILD -> "true" so rebuild_live_install's own build step
  # (exercised by case A's src/ change) is instant and never-fails -- $MAIN's fixture package.json
  # has no "build" script, so the real default (npm run build) would fail fast anyway (non-fatal
  # by rebuild_live_install's own design), but a real npm invocation under fleet CPU contention
  # is slow and would make the case flaky for a reason unrelated to what it is pinning. Read ONCE
  # at this script's own top (BUILD_CMD, line ~1107) before --selftest-land-batch-inner runs, so it
  # must be set in THIS exec's env, not later inside the inner block.
  exec env MARVEEN_MAIN="$LBTMP/main" MARVEEN_LAND_BATCH_SELFTEST_TMP="$LBTMP" \
    KANBAN_COMMENT_API="http://127.0.0.1:1" GATE_CHECK_API="http://127.0.0.1:1" \
    GATE_CHECK_TOKEN_FILE="$LBTMP/no-such-token" \
    LAND_RUN_JOURNAL_FILE="$LBTMP/land-runs.jsonl" \
    MARVEEN_LAND_BUILD="true" \
    bash "$0" --selftest-land-batch-inner
fi

if [ "${1:-}" = "--selftest-land-batch-inner" ]; then
  fail=0; n=0
  LBTMP="$MARVEEN_LAND_BATCH_SELFTEST_TMP"
  # MikroB 18453 (2026-11-14): EXIT-only left no guaranteed cleanup when this run is killed (e.g.
  # TaskStop, a process-group signal) while bash itself is blocked on a foreground child -- an
  # untrapped INT/TERM/HUP can bypass the EXIT trap depending on exactly where bash is at the time.
  # Trapping the signals explicitly (same rm -rf, then re-raise so the exit code/signal is honest)
  # removes that gap instead of relying on a bash default-disposition detail.
  trap 'rm -rf "$LBTMP"' EXIT
  trap 'rm -rf "$LBTMP"; trap - INT; kill -INT $$' INT
  trap 'rm -rf "$LBTMP"; trap - TERM; kill -TERM $$' TERM
  trap 'rm -rf "$LBTMP"; trap - HUP; kill -HUP $$' HUP
  LAND_CARD=""; ALLOW_STACKED=""; ALLOW_ARCHIVE=0
  # M2 (WhiteHat2 NO-GO 30647): this used to set CARD_ALLOW_UNGATED=1 BLANKET for every case, which
  # (with GATE_CHECK_TOKEN_FILE below deliberately unreadable) made every per-card refusal path --
  # FAILING verdict, no-AGREE designated gates, the downward/DECISIONS/seam-loss drops -- untestable
  # by construction: measured, 12 of those mutants survived --selftest-land-batch unchanged.
  # CARD_ALLOW_UNGATED stays 0 (its real default); each case below sets ALLOW_UNGATED_CARDS to
  # exactly its own survivors' ids -- the SAME scoped tolerance M1 now requires in production -- so
  # cases A-F keep tolerating their own fixture's unreadable-token "no usable verdict", but ONLY for
  # the cards actually in that call, never as a side effect of some other case's cards. Case G below
  # runs with a REAL gate stub and NO blanket tolerance at all, proving the drops are real.
  CARD_ALLOW_UNGATED=0
  ORIGIN="$LBTMP/origin.git"

  _lb_mkmain() { # $1 = subdir name; returns (echoes) the new $MAIN
    git clone -q "$ORIGIN" "$LBTMP/$1" 2>/dev/null
    git -C "$LBTMP/$1" checkout -q develop
    git -C "$LBTMP/$1" config user.email t@t
    git -C "$LBTMP/$1" config user.name t
    echo "$LBTMP/$1"
  }
  # Card branches are LOCAL refs in $MAIN, same as the real agent-worktree-marveen.sh --card
  # convention land_one itself reads (`g show-ref --verify refs/heads/$branch`) -- NOT something
  # fetched from origin.
  _lb_mkcard() { # $1 = card id, $2 = filename, $3 = content -- branches off $MAIN's current develop
    git -C "$MAIN" checkout -q -b "card/$1" develop
    echo "$3" >"$MAIN/$2"
    git -C "$MAIN" add "$2"
    git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card $1"
    git -C "$MAIN" checkout -q develop
  }

  cat >"$LBTMP/stub-ok.sh" <<'EOS'
#!/usr/bin/env bash
echo "$(( $(cat "$STUB_COUNTER_FILE" 2>/dev/null || echo 0) + 1 ))" >"$STUB_COUNTER_FILE"
exit 0
EOS
  chmod +x "$LBTMP/stub-ok.sh"
  # First invocation (the combined batch run) fails; every later one (land_with_retry's one-by-one
  # fallback) succeeds -- simulates a real cross-card interaction that only shows up combined.
  cat >"$LBTMP/stub-first-red.sh" <<'EOS'
#!/usr/bin/env bash
n=$(( $(cat "$STUB_COUNTER_FILE" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"$STUB_COUNTER_FILE"
if [ "$n" -eq 1 ]; then echo "FAIL in cross-card.test.ts"; exit 1; fi
exit 0
EOS
  chmod +x "$LBTMP/stub-first-red.sh"

  # Always red -- the combined run AND every fallback attempt fail (card I, L1).
  cat >"$LBTMP/stub-always-red.sh" <<'EOS'
#!/usr/bin/env bash
echo "FAIL in always-red.test.ts"
exit 1
EOS
  chmod +x "$LBTMP/stub-always-red.sh"

  # --- case A: green batch, 2 cards -- ONE fleet-test call, ONE push, both land -----------------
  # Also pins A2 (exactly one version-bump commit for the WHOLE batch, not per card) and A3 (the
  # journal's started/heartbeat/finished triple + the batch line, both land in land-runs.jsonl) --
  # QA FAIL 30639: neither was asserted before, and mutating either out stayed green.
  MAIN="$(_lb_mkmain caseA)"
  _lb_mkcard a1 a1.txt hello
  _lb_mkcard a2 a2.txt world
  # P6 (card 24a12714): a2 ALSO touches src/ so the batch's own combined_head..base_sha diff (line
  # ~2287) trips the rebuild_live_install call -- without this, rebuild is never reached by case A
  # at all (a1.txt/a2.txt sit at the repo root), so a mutant removing that call stayed green.
  git -C "$MAIN" checkout -q card/a2
  mkdir -p "$MAIN/src"
  echo dummy >"$MAIN/src/dummy.ts"
  git -C "$MAIN" add src/dummy.ts
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card a2 src change"
  git -C "$MAIN" checkout -q develop
  n=$((n+1))
  export STUB_COUNTER_FILE="$LBTMP/caseA-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  _JRNL="${LAND_RUN_JOURNAL_FILE:-$(dirname "$0")/land-runs.jsonl}"
  _jrnl_before="$({ wc -l <"$_JRNL"; } 2>/dev/null || echo 0)"
  _a_base="$(git -C "$MAIN" rev-parse origin/develop)"
  ALLOW_UNGATED_CARDS="a1,a2"
  # kg-check-landing.sh is behind KG_ENABLED (card a400e65f: effective registry setting, default
  # ON since 70973ca7) -- the explicit env override below still makes the test deterministic
  # regardless of the live registry/override state this selftest doesn't control. Without it,
  # the call at line ~2290 could silently no-op depending on the live setting, making the
  # kg-check-landing: assertion below flaky. Scoped to this one invocation; unset right after so
  # later cases see the real default.
  export KG_ENABLED=on
  land_batch 0 "a1:fixture" "a2:fixture" >"$LBTMP/out-a.txt" 2>&1
  unset KG_ENABLED
  out_a="$(cat "$LBTMP/out-a.txt")"
  calls_a="$(cat "$STUB_COUNTER_FILE" 2>/dev/null || echo 0)"
  bumps_a="$(git -C "$MAIN" log --oneline "${_a_base}..origin/develop" 2>/dev/null | grep -c 'chore(version): bump')"
  _jrnl_new="$(tail -n "+$((_jrnl_before + 1))" "$_JRNL" 2>/dev/null)"
  a3_ok=0
  if printf '%s\n' "$_jrnl_new" | python3 -c '
import sys, json
lines = [l for l in sys.stdin if l.strip()]
events = []
run_ids = set()
batch_line = None
for l in lines:
    try:
        o = json.loads(l)
    except Exception:
        continue
    if o.get("mode") == "batch":
        batch_line = o
        continue
    if "event" in o:
        events.append(o["event"])
        if o.get("run_id"):
            run_ids.add(o["run_id"])
ok = ("started" in events and "finished" in events
      and len(run_ids) == 1 and batch_line is not None
      and batch_line.get("result") == "pushed")
sys.exit(0 if ok else 1)
'; then a3_ok=1; fi
  # L2 (WhiteHat2 NO-GO 30647, pins widened P6, card 24a12714): land_one runs
  # sync_live_install/blast-radius/graphify/rebuild/kg-check after every single-card push;
  # land_batch pushed too but never ran them. Each leaves its own line in this fixture's output
  # (no API keys configured, so blast-radius/kg-check degrade to a one-line "skipped" message
  # rather than erroring -- still proof the step was REACHED, not just graphify as before). a2's
  # own src/ change (above) trips the rebuild branch; MARVEEN_LAND_BUILD=true (set at this script's
  # own re-exec) makes that build instant and successful rather than a slow real npm failure.
  l2_ok=0
  printf '%s' "$out_a" | grep -q "fast-forwarded to origin/develop" \
    && printf '%s' "$out_a" | grep -q "graphify:" \
    && printf '%s' "$out_a" | grep -q "blast-radius:" \
    && printf '%s' "$out_a" | grep -q "kg-check-landing:" \
    && printf '%s' "$out_a" | grep -q "dist/ rebuilt from the landed source" \
    && l2_ok=1
  if [ "$calls_a" = "1" ] && [ "$bumps_a" = "1" ] && [ "$a3_ok" = "1" ] && [ "$l2_ok" = "1" ] \
     && git -C "$MAIN" merge-base --is-ancestor "card/a1" "origin/develop" \
     && git -C "$MAIN" merge-base --is-ancestor "card/a2" "origin/develop"; then
    echo "  ok   case A: green batch -- 1 fleet-test call, 1 version-bump commit (A2), journal triple + batch line present under one run_id (A3), both cards landed, post-push sync_live_install+blast-radius+graphify+rebuild+kg-check all ran once (L2)"
  else
    echo "  FAIL case A: fleet-test calls=$calls_a (want 1), bump commits=$bumps_a (want 1), journal-ok=$a3_ok, l2-ok=$l2_ok; output:"; echo "$out_a" | sed 's/^/    /'; fail=1
  fi

  # --- case B: a card with no branch is dropped and named, the other still lands ----------------
  MAIN="$(_lb_mkmain caseB)"
  _lb_mkcard b1 b1.txt hello
  n=$((n+1))
  export STUB_COUNTER_FILE="$LBTMP/caseB-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="b1,doesnotexist"
  land_batch 0 "b1:fixture" "doesnotexist:fixture" >"$LBTMP/out-b.txt" 2>&1
  out_b="$(cat "$LBTMP/out-b.txt")"
  if git -C "$MAIN" merge-base --is-ancestor "card/b1" "origin/develop" \
     && printf '%s' "$out_b" | grep -q "doesnotexist"; then
    echo "  ok   case B: card with no branch dropped and named by id, survivor still landed"
  else
    echo "  FAIL case B: output:"; echo "$out_b" | sed 's/^/    /'; fail=1
  fi

  # --- case C: a RED combined run falls back to landing survivors one at a time ------------------
  # Also pins A5 (first_failing_file in the batch's land-runs.jsonl line names the ACTUAL injected
  # failing test file, not just "a fallback happened" -- QA FAIL 30639).
  MAIN="$(_lb_mkmain caseC)"
  _lb_mkcard c1 c1.txt hello
  _lb_mkcard c2 c2.txt world
  n=$((n+1))
  export STUB_COUNTER_FILE="$LBTMP/caseC-count"
  TEST_CMD="$LBTMP/stub-first-red.sh"
  _jrnl_before="$({ wc -l <"$_JRNL"; } 2>/dev/null || echo 0)"
  ALLOW_UNGATED_CARDS="c1,c2"
  land_batch 0 "c1:fixture" "c2:fixture" >"$LBTMP/out-c.txt" 2>&1
  out_c="$(cat "$LBTMP/out-c.txt")"
  calls_c="$(cat "$STUB_COUNTER_FILE" 2>/dev/null || echo 0)"
  c_fff="$(tail -n "+$((_jrnl_before + 1))" "$_JRNL" 2>/dev/null | python3 -c '
import sys, json
for l in sys.stdin:
    l = l.strip()
    if not l:
        continue
    try:
        o = json.loads(l)
    except Exception:
        continue
    if o.get("mode") == "batch":
        print(o.get("first_failing_file") or "")
' 2>/dev/null | tail -1)"
  # H1 (WhiteHat2 NO-GO 30647): the fallback MUST re-run land_one's own per-card gate-check for
  # EACH card it lands one-by-one, not just merge whatever the branch tip is now. The giveaway is
  # land_one's OWN "gate-check:" line (distinct from land_batch's "batch: cX gate-check:" line
  # above, which only proves the BATCH-level check ran, not the fallback's) -- it is printed ONLY
  # from inside land_one's `if [ -n "$LAND_CARD" ]` block, so it appears once per fallback card iff
  # the four fallback loops actually set LAND_CARD before calling land_with_retry. Mutating that
  # one `LAND_CARD="$card"` prefix back out (verified by hand) drops this count to 0 while every
  # other assertion in this case stays green -- this is the dedicated pin H1's own fix-direction
  # asked for ("it needs a selftest that fails without it").
  h1_gatecheck_lines="$(printf '%s' "$out_c" | grep -c 'skipped (report mode)')"
  if [ "$calls_c" -ge 2 ] && [ "$c_fff" = "cross-card.test.ts" ] \
     && git -C "$MAIN" merge-base --is-ancestor "card/c1" "origin/develop" \
     && git -C "$MAIN" merge-base --is-ancestor "card/c2" "origin/develop" \
     && printf '%s' "$out_c" | grep -q "falling back" \
     && [ "$h1_gatecheck_lines" -ge 2 ]; then
    echo "  ok   case C: RED combined run fell back -- both landed one-by-one ($calls_c fleet-test calls), first_failing_file=$c_fff (A5), land_one's own gate-check ran for both fallback cards, $h1_gatecheck_lines time(s) (H1)"
  else
    echo "  FAIL case C: fleet-test calls=$calls_c, first_failing_file=[$c_fff] (want cross-card.test.ts), H1 gate-check lines=$h1_gatecheck_lines (want >=2); output:"; echo "$out_c" | sed 's/^/    /'; fail=1
  fi

  # --- case D (A1): a card landed directly while the batch was forming is dropped, not re-merged -
  MAIN="$(_lb_mkmain caseD)"
  _lb_mkcard d1 d1.txt hello
  _lb_mkcard d2 d2.txt world
  git -C "$MAIN" fetch -q origin develop
  git -C "$MAIN" checkout -q develop
  git -C "$MAIN" merge --no-ff -q "card/d1" -m "pre-landed d1 (simulates a concurrent --card land)"
  git -C "$MAIN" push -q origin develop
  n=$((n+1))
  export STUB_COUNTER_FILE="$LBTMP/caseD-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="d1,d2"
  # A1 fresh-fetch pin (P6, card 24a12714): the per-card loop's OWN fetch (line ~2069) must
  # actually run, once per card, not just rely on the two upfront fetches (line ~2010/2041) that
  # happen before the loop -- this case's own git history setup (the push above happens BEFORE
  # land_batch is even called) cannot tell those apart on its own, since any of the three fetches
  # would already see it. Count the g() "fetch" calls while this one call runs, restoring the
  # original g() immediately after so no other case is affected.
  _d_fetch_count_file="$LBTMP/caseD-fetch-count"
  : >"$_d_fetch_count_file"
  g() {
    case "${1:-}" in fetch) echo x >>"$_d_fetch_count_file" ;; esac
    git -C "$MAIN" "$@"
  }
  land_batch 0 "d1:fixture" "d2:fixture" >"$LBTMP/out-d.txt" 2>&1
  g() { git -C "$MAIN" "$@"; }
  out_d="$(cat "$LBTMP/out-d.txt")"
  d_fetch_count="$({ wc -l <"$_d_fetch_count_file"; } 2>/dev/null || echo 0)"
  if printf '%s' "$out_d" | grep -qi "already landed" \
     && git -C "$MAIN" merge-base --is-ancestor "card/d2" "origin/develop" \
     && [ "$d_fetch_count" -ge 4 ]; then
    echo "  ok   case D (A1): a card landed concurrently is dropped as already-landed, never merged twice -- the per-card loop fetched fresh $d_fetch_count time(s) (>=4: 2 upfront + 1 per card x 2 cards), not just relying on an earlier fetch"
  else
    echo "  FAIL case D: fetch_count=$d_fetch_count (want >=4); output:"; echo "$out_d" | sed 's/^/    /'; fail=1
  fi

  # --- case F (A4): push succeeds, but the LANDOLVA comment/card-landings POST for the SECOND
  # survivor comes back non-2xx -- the push must NOT be retried, and the card must be named in a
  # "batch-landed-unrecorded" journal line. QA FAIL 30639: this amendment had no dedicated case at
  # all before. A tiny real HTTP stub (not a mock of record_card_landing/kanban_comment_on --
  # those functions run FOR REAL and make a real HTTP call, just to this stub) distinguishes the
  # two cards by id, so only f2's calls fail.
  #
  # Card 595c8f7c F-2: the stub also captures each /api/card-landings POST body (same
  # landing-<card_id>.ndjson shape marveen-land-card-branch.selftest.sh already uses for --card),
  # so this case doubles as the --batch pin for card_mode: true that was missing entirely before
  # (mutant Q1 -- a hardcoded "card_mode": false on the batch payload survived every prior run of
  # this selftest, including the full store-selftests-all-run suite, because nothing here read the
  # posted body back).
  cat >"$LBTMP/stub-dashboard.py" <<'EOS'
import http.server, json, os, re, socketserver, sys
FAIL_CARD = os.environ.get("STUB_FAIL_CARD", "")
CAPTURE_DIR = os.environ.get("STUB_CAPTURE_DIR", "")
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(length) if length else b""
        if CAPTURE_DIR and self.path.startswith("/api/card-landings"):
            try:
                data = json.loads(body or b"{}")
                cid = data.get("card_id", "unknown")
                with open(f"{CAPTURE_DIR}/landing-{cid}.ndjson", "a") as f:
                    f.write(body.decode("utf-8", "replace") + "\n")
            except Exception:
                pass
        bad = bool(FAIL_CARD) and (FAIL_CARD in self.path)
        if FAIL_CARD and not bad:
            try:
                data = json.loads(body or b"{}")
                bad = data.get("card_id") == FAIL_CARD
            except Exception:
                pass
        self.send_response(500 if bad else 200)
        self.end_headers()
    def log_message(self, *a):
        pass
with socketserver.TCPServer(("127.0.0.1", 0), H) as httpd:
    print(httpd.server_address[1])
    sys.stdout.flush()
    httpd.serve_forever()
EOS
  n=$((n+1))
  MAIN="$(_lb_mkmain caseF)"
  _lb_mkcard f1 f1.txt hello
  _lb_mkcard f2 f2.txt world
  : >"$LBTMP/stub-dash-port"
  CAPTURE_DIR_F="$LBTMP/captured-f"; mkdir -p "$CAPTURE_DIR_F"
  STUB_FAIL_CARD=f2 STUB_CAPTURE_DIR="$CAPTURE_DIR_F" python3 "$LBTMP/stub-dashboard.py" >"$LBTMP/stub-dash-port" 2>/dev/null &
  stub_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$LBTMP/stub-dash-port" ] && break
    sleep 0.2
  done
  stub_port="$(cat "$LBTMP/stub-dash-port" 2>/dev/null)"
  echo dummy >"$LBTMP/dummy-token"
  export STUB_COUNTER_FILE="$LBTMP/caseF-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  _jrnl_before="$({ wc -l <"$_JRNL"; } 2>/dev/null || echo 0)"
  _f_base="$(git -C "$MAIN" rev-parse origin/develop)"
  ALLOW_UNGATED_CARDS="f1,f2"
  KANBAN_COMMENT_API="http://127.0.0.1:${stub_port}" KANBAN_COMMENT_TOKEN_FILE="$LBTMP/dummy-token" \
    land_batch 0 "f1:fixture" "f2:fixture" >"$LBTMP/out-f.txt" 2>&1
  out_f="$(cat "$LBTMP/out-f.txt")"
  kill "$stub_pid" 2>/dev/null; wait "$stub_pid" 2>/dev/null
  bumps_f="$(git -C "$MAIN" log --oneline "${_f_base}..origin/develop" 2>/dev/null | grep -c 'chore(version): bump')"
  f_unrec="$(tail -n "+$((_jrnl_before + 1))" "$_JRNL" 2>/dev/null | python3 -c '
import sys, json
for l in sys.stdin:
    l = l.strip()
    if not l:
        continue
    try:
        o = json.loads(l)
    except Exception:
        continue
    if o.get("mode") == "batch-landed-unrecorded":
        print(",".join(o.get("cards", [])))
' 2>/dev/null | tail -1)"
  if [ "$f_unrec" = "f2" ] && [ "$bumps_f" = "1" ] \
     && git -C "$MAIN" merge-base --is-ancestor "card/f1" "origin/develop" \
     && git -C "$MAIN" merge-base --is-ancestor "card/f2" "origin/develop"; then
    echo "  ok   case F (A4): both cards landed (1 push, bump commits=$bumps_f), f2's record/comment failure named in a batch-landed-unrecorded line, push not retried"
  else
    echo "  FAIL case F: unrecorded=[$f_unrec] (want f2), bump commits=$bumps_f (want 1); output:"; echo "$out_f" | sed 's/^/    /'; fail=1
  fi

  # --- case F2 (595c8f7c, F-2): the /api/card-landings POST land_batch actually sent for EACH
  # survivor (captured above, both f1's 200 and f2's 500) must carry "card_mode": true -- a batch
  # item is a card:agent pair by definition, so this is never optional. Before the CARD_BRANCH_MODE=1
  # fix at the top of land_batch(), this call site inherited the function's (unset-by-caller) global
  # default of 0 and silently posted "card_mode": false for every batch landing this selftest ever
  # ran, with nothing here to catch it.
  n=$((n+1))
  if [ -f "$CAPTURE_DIR_F/landing-f1.ndjson" ] && [ -f "$CAPTURE_DIR_F/landing-f2.ndjson" ] \
     && grep -q '"card_mode": true' "$CAPTURE_DIR_F/landing-f1.ndjson" \
     && grep -q '"card_mode": true' "$CAPTURE_DIR_F/landing-f2.ndjson"; then
    echo "  ok   case F2 (595c8f7c F-2): both batch survivors' /api/card-landings POST carried card_mode: true"
  else
    echo "  FAIL case F2: f1 capture:"; cat "$CAPTURE_DIR_F/landing-f1.ndjson" 2>/dev/null | sed 's/^/    /'
    echo "               f2 capture:"; cat "$CAPTURE_DIR_F/landing-f2.ndjson" 2>/dev/null | sed 's/^/    /'
    fail=1
  fi

  # --- case I (L1, WhiteHat2 NO-GO 30647): the combined run is red AND every fallback attempt is
  # ALSO refused (TEST_CMD always fails) -- land_batch used to `return 0` unconditionally from the
  # fallback sites, so a caller could not tell this apart from "fell back and everything landed".
  n=$((n+1))
  MAIN="$(_lb_mkmain caseI)"
  _lb_mkcard i1 i1.txt hello
  _lb_mkcard i2 i2.txt world
  export STUB_COUNTER_FILE="$LBTMP/caseI-count"
  TEST_CMD="$LBTMP/stub-always-red.sh"
  ALLOW_UNGATED_CARDS="i1,i2"
  _i_base="$(git -C "$MAIN" rev-parse origin/develop)"
  land_batch 0 "i1:fixture" "i2:fixture" >"$LBTMP/out-i.txt" 2>&1
  rc_i=$?
  out_i="$(cat "$LBTMP/out-i.txt")"
  if [ "$rc_i" -ne 0 ] \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/i1" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/i2" "origin/develop" 2>/dev/null \
     && [ "$(git -C "$MAIN" rev-parse origin/develop)" = "$_i_base" ]; then
    echo "  ok   case I (L1): combined run red + every fallback attempt refused -- land_batch exits non-zero ($rc_i), nothing landed, develop tip unchanged"
  else
    echo "  FAIL case I: rc=$rc_i (want non-zero), develop moved=$([ "$(git -C "$MAIN" rev-parse origin/develop)" = "$_i_base" ] && echo no || echo yes); output:"; echo "$out_i" | sed 's/^/    /'; fail=1
  fi

  # --- case J (M4, WhiteHat2 NO-GO 30647; P3 delta, CYBERED NO-GO 30643): TERM/HUP/INT mid-batch
  # -- the wrapped fleet-test's whole process group must die (no orphan), the disposable worktree
  # must be removed, and the journal must record the run as "aborted", not a plain
  # "finished"/exit 0. Runs land_batch as a genuinely separate process (see the
  # --selftest-land-batch-case-j-run hook above) so the signal lands on the SAME process that set
  # the trap -- backgrounding a function call in THIS shell would not.
  #
  # P3 fix (CYBERED NO-GO 30643): the old pin watched `pgrep -f stub-sleep.sh`, which matches the
  # STUB SHELL's own argv (it contains the string "stub-sleep.sh"), not the `sleep 300` GRANDCHILD
  # it spawns -- a mutant that kills only the single top-level pid (not the whole process group)
  # still kills that shell, so the pin stayed green while the real `sleep 300` was orphaned. The
  # pattern was also host-global, so it could match a leftover process from an unrelated run. The
  # stub now writes the REAL sleep pid to a file of its own, and the test reads that file instead
  # of pattern-matching a process list.
  for _sig_pair in "TERM:143" "HUP:129" "INT:130"; do
    _sig="${_sig_pair%%:*}"; _sig_rc="${_sig_pair#*:}"
    # MikroB 18494 (2026-11-14): case N's two nested --selftest-land-batch runs exist only to test
    # journal isolation (P7); the top-level run already covers the signal-delivery cases. Running
    # J-TERM/J-HUP/J-INT a second AND third time, concurrently with the top-level run's own J cases,
    # contends for CPU and flakes (measured: both nested J-INT sub-cases hit rc=0 instead of the
    # wanted 130 under that contention) -- and since --selftest-land-batch runs inside EVERY
    # fleet-test (landing-downward-check.test.ts, M3), a flaky FAIL here would turn every gate and
    # every land red fleet-wide, not just this selftest. Skip J entirely when nested.
    if [ "${SELFTEST_BATCH_NESTED:-}" = "1" ]; then
      echo "  ok   case J-$_sig (M4/P3): skipped -- nested invocation (SELFTEST_BATCH_NESTED=1), top-level run already covers the signal cases"
      continue
    fi
    n=$((n+1))
    MAIN="$(_lb_mkmain "caseJ${_sig}")"
    _lb_mkcard j1 j1.txt hello
    _sleep_pid_file="$LBTMP/caseJ${_sig}-sleep-pid"
    rm -f "$_sleep_pid_file"
    # A non-interactive bash auto-ignores SIGINT/SIGQUIT for a backgrounded ('&') job when job
    # control is off (measured: a plain \`sleep 300 &\` in this stub survived a process-group
    # SIGINT untouched, while the identical TERM/HUP delivery killed it) -- the group kill below
    # genuinely reaches this child for all three signals, but the kernel drops INT for it before
    # that. \`trap - INT HUP TERM\` inside the subshell resets the disposition to default BEFORE
    # exec, which overrides the shell's auto-ignore; \`exec\` then replaces the subshell with sleep
    # itself (same pid), so \$! after backgrounding is still the real sleep pid.
    cat >"$LBTMP/stub-sleep-${_sig}.sh" <<EOF
#!/usr/bin/env bash
( trap - INT HUP TERM; exec sleep 300 ) &
echo \$! >"$_sleep_pid_file"
wait
EOF
    chmod +x "$LBTMP/stub-sleep-${_sig}.sh"
    : >"$LBTMP/caseJ${_sig}-count"
    _jrnl_before="$({ wc -l <"$_JRNL"; } 2>/dev/null || echo 0)"
    # Same auto-ignore as the stub-sleep fix above, one level up: THIS shell backgrounds the
    # subject process with plain `&` from a non-job-control script, so bash sets that process's
    # OWN SIGINT disposition to SIG_IGN before it ever runs -- and an explicit `trap ... INT`
    # inside it (land_batch's own trap, line ~1900) cannot override an inherited ignore, only an
    # inherited default. Measured with a minimal repro: an identical child script with its own
    # `trap 'echo got INT' INT`, backgrounded by a plain `&` here, never printed and stayed alive
    # after `kill -INT`; wrapping the launch in `( trap - INT HUP TERM; exec ... )` made the same
    # child's trap fire immediately. `exec` keeps `$!` as the real subject process's pid.
    ( trap - INT HUP TERM; exec bash "$0" --selftest-land-batch-case-j-run "$MAIN" "$LBTMP/stub-sleep-${_sig}.sh" "j1" "$LBTMP/caseJ${_sig}-count" ) \
      >"$LBTMP/out-j${_sig}.txt" 2>&1 &
    lb_pid=$!
    worktree_path="${MARVEEN_SCRATCH_DIR}/marveen-land-batch-${lb_pid}"
    for _i in $(seq 1 100); do
      [ -s "$_sleep_pid_file" ] && [ -d "$worktree_path" ] && break
      sleep 0.1
    done
    sleep_pid="$(cat "$_sleep_pid_file" 2>/dev/null)"
    kill "-$_sig" "$lb_pid" 2>/dev/null
    wait "$lb_pid" 2>/dev/null
    rc_j=$?
    sleep 0.3
    out_j="$(cat "$LBTMP/out-j${_sig}.txt" 2>/dev/null)"
    sleep_dead=0
    { [ -n "$sleep_pid" ] && ! kill -0 "$sleep_pid" 2>/dev/null; } && sleep_dead=1
    wt_gone=0
    [ ! -d "$worktree_path" ] && wt_gone=1
    j_aborted="$(tail -n "+$((_jrnl_before + 1))" "$_JRNL" 2>/dev/null | python3 -c '
import sys, json
for l in sys.stdin:
    l = l.strip()
    if not l:
        continue
    try:
        o = json.loads(l)
    except Exception:
        continue
    if o.get("event") == "finished":
        print(o.get("result") or "")
' 2>/dev/null | tail -1)"
    if [ "$rc_j" = "$_sig_rc" ] && [ -n "$sleep_pid" ] && [ "$sleep_dead" = "1" ] && [ "$wt_gone" = "1" ] && [ "$j_aborted" = "aborted" ]; then
      echo "  ok   case J-$_sig (M4/P3): $_sig mid-batch kills the wrapped fleet-test's REAL child ($sleep_pid, process-group kill, not just the stub shell), no orphan, removes the disposable worktree, journal records aborted (rc $rc_j)"
    else
      echo "  FAIL case J-$_sig: rc=$rc_j (want $_sig_rc), sleep_pid=[$sleep_pid], dead=$sleep_dead (want 1), worktree_gone=$wt_gone (want 1), journal_result=[$j_aborted] (want aborted); output:"; echo "$out_j" | sed 's/^/    /'; fail=1
    fi
  done

  # --- case G (M2, WhiteHat2 NO-GO 30647): a REAL gate stub (not a dead port), no blanket
  # tolerance at all -- proves the per-card drops are real, not just "untested because every check
  # was overridden". Five cards in ONE batch call: g1 has a QA PASS + a matching "qa" designated
  # gate -> lands clean; g2 has no verdict at all and is NOT in ALLOW_UNGATED_CARDS -> dropped; g3
  # has a QA FAIL -> dropped (never overridable); g4 has a QA PASS but designates "qa, cybersec"
  # with no cybersec verdict -> dropped (designated gates do not AGREE); g5 has no verdict either,
  # but IS named in ALLOW_UNGATED_CARDS -> lands, and (M1) gets its OWN "UNGATED LANDING" comment,
  # naming only g5, never g2/g3/g4/g1.
  cat >"$LBTMP/stub-dashboard-gates.py" <<'EOS'
import http.server, json, os, re, socketserver, sys
KANBAN_LIST = json.load(open(os.environ["STUB_KANBAN_LIST_FILE"]))
COMMENTS = json.load(open(os.environ["STUB_COMMENTS_FILE"]))
LOG_FILE = os.environ.get("STUB_POST_LOG", "")
class H(http.server.BaseHTTPRequestHandler):
    def _json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        if self.path == "/api/kanban":
            self._json(KANBAN_LIST); return
        m = re.match(r"^/api/kanban/([^/]+)/comments$", self.path)
        if m:
            self._json(COMMENTS.get(m.group(1), [])); return
        self._json([], 404)
    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(length) if length else b""
        if LOG_FILE:
            with open(LOG_FILE, "a") as f:
                f.write(self.path + "\t" + body.decode(errors="replace") + "\n")
        self.send_response(200); self.end_headers()
    def log_message(self, *a):
        pass
with socketserver.TCPServer(("127.0.0.1", 0), H) as httpd:
    print(httpd.server_address[1]); sys.stdout.flush()
    httpd.serve_forever()
EOS
  n=$((n+1))
  MAIN="$(_lb_mkmain caseG)"
  _lb_mkcard g1 g1.txt g1
  _lb_mkcard g2 g2.txt g2
  _lb_mkcard g3 g3.txt g3
  _lb_mkcard g4 g4.txt g4
  _lb_mkcard g5 g5.txt g5
  g_sha1="$(git -C "$MAIN" rev-parse card/g1)"
  g_sha3="$(git -C "$MAIN" rev-parse card/g3)"
  g_sha4="$(git -C "$MAIN" rev-parse card/g4)"
  python3 -c '
import json, sys
print(json.dumps([
  {"id": "g1", "description": "Gate: qa"},
  {"id": "g2", "description": "Gate: qa"},
  {"id": "g3", "description": "Gate: qa"},
  {"id": "g4", "description": "Gate: qa, cybersec"},
  {"id": "g5", "description": "Gate: qa"},
]))' >"$LBTMP/caseG-kanban.json"
  python3 -c '
import json, sys
sha1, sha3, sha4 = sys.argv[1], sys.argv[2], sys.argv[3]
print(json.dumps({
  "g1": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha1}"}],
  "g2": [],
  "g3": [{"author": "qa", "content": f"QA FAIL\nGate-SHA: {sha3}"}],
  "g4": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha4}"}],
  "g5": [],
}))' "$g_sha1" "$g_sha3" "$g_sha4" >"$LBTMP/caseG-comments.json"
  : >"$LBTMP/caseG-post-log"
  : >"$LBTMP/caseG-gate-port"
  STUB_KANBAN_LIST_FILE="$LBTMP/caseG-kanban.json" STUB_COMMENTS_FILE="$LBTMP/caseG-comments.json" \
    STUB_POST_LOG="$LBTMP/caseG-post-log" python3 "$LBTMP/stub-dashboard-gates.py" \
    >"$LBTMP/caseG-gate-port" 2>/dev/null &
  gate_stub_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$LBTMP/caseG-gate-port" ] && break
    sleep 0.2
  done
  gate_stub_port="$(cat "$LBTMP/caseG-gate-port" 2>/dev/null)"
  echo dummy >"$LBTMP/caseG-token"
  export STUB_COUNTER_FILE="$LBTMP/caseG-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="g5"
  GATE_CHECK_API="http://127.0.0.1:${gate_stub_port}" GATE_CHECK_TOKEN_FILE="$LBTMP/caseG-token" \
    KANBAN_COMMENT_API="http://127.0.0.1:${gate_stub_port}" KANBAN_COMMENT_TOKEN_FILE="$LBTMP/caseG-token" \
    land_batch 0 "g1:fixture" "g2:fixture" "g3:fixture" "g4:fixture" "g5:fixture" \
    >"$LBTMP/out-g.txt" 2>&1
  out_g="$(cat "$LBTMP/out-g.txt")"
  kill "$gate_stub_pid" 2>/dev/null; wait "$gate_stub_pid" 2>/dev/null
  g_ungated_log="$(grep -c 'UNGATED LANDING' "$LBTMP/caseG-post-log" 2>/dev/null || echo 0)"
  g_ungated_for_g5="$(grep -c '^/api/kanban/g5/comments.*UNGATED LANDING' "$LBTMP/caseG-post-log" 2>/dev/null || echo 0)"
  if git -C "$MAIN" merge-base --is-ancestor "card/g1" "origin/develop" \
     && git -C "$MAIN" merge-base --is-ancestor "card/g5" "origin/develop" \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/g2" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/g3" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/g4" "origin/develop" 2>/dev/null \
     && printf '%s' "$out_g" | grep -q "dropping g2 -- no passing gate verdict" \
     && printf '%s' "$out_g" | grep -q "dropping g3 -- FAILING gate verdict" \
     && printf '%s' "$out_g" | grep -q "dropping g4 -- designated gates do not AGREE" \
     && [ "$g_ungated_log" = "1" ] && [ "$g_ungated_for_g5" = "1" ]; then
    echo "  ok   case G (M2): real gate stub, no blanket tolerance -- g1 (AGREE) and g5 (scoped --allow-ungated-cards) land, g2 (no verdict)/g3 (FAILING)/g4 (designated gates disagree) are genuinely dropped, exactly one UNGATED LANDING note posted and it names g5"
  else
    echo "  FAIL case G: g_ungated_log=$g_ungated_log g_ungated_for_g5=$g_ungated_for_g5; output:"; echo "$out_g" | sed 's/^/    /'; fail=1
  fi

  # --- case K (P1, CYBERED NO-GO 30643): the exact scenario cybersec2 reproduced live through the
  # real CLI -- card f1 gated PASS at an OLD sha, the combined run goes RED, the builder commits
  # MORE WORK on card/f1 DURING that window (new tip, no verdict for it), the batch falls back.
  # land_one's own gate-check must REFUSE f1 at the new tip, not just log that a check ran.
  #
  # Case C's H1 pin only counts "skipped (report mode)" lines -- that string is land_one's
  # board-unreadable fallback, printed because CARD_BRANCH_MODE is never 1 when a selftest case
  # calls land_batch() directly (only the real `--batch` CLI dispatch block sets it). In report
  # mode a MISSING verdict never refuses (only a FAILING one does, unconditionally) -- so case C's
  # pin proves the gate-check function was ENTERED, not that it can actually stop a bad landing.
  # Entering through `bash "$0" --batch ...` (not a direct land_batch() call, unlike every other
  # case here) sets CARD_BRANCH_MODE=1 exactly as production does, so this case also closes the
  # "selftest never exercises the --batch dispatch block itself" gap (the CARD_BRANCH_MODE=1 line
  # at that dispatch site had zero coverage before this).
  n=$((n+1))
  MAIN="$(_lb_mkmain caseK)"
  mkdir -p "$MAIN/store"
  _lb_mkcard k1 k1.txt hello
  _lb_mkcard k2 k2.txt world
  k1_sha_old="$(git -C "$MAIN" rev-parse card/k1)"
  k2_sha="$(git -C "$MAIN" rev-parse card/k2)"
  python3 -c '
import json
print(json.dumps([{"id": "k1", "description": "Gate: qa"}, {"id": "k2", "description": "Gate: qa"}]))' \
    >"$LBTMP/caseK-kanban.json"
  python3 -c '
import json, sys
sha1, sha2 = sys.argv[1], sys.argv[2]
print(json.dumps({
  "k1": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha1}"}],
  "k2": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha2}"}],
}))' "$k1_sha_old" "$k2_sha" >"$LBTMP/caseK-comments.json"
  : >"$LBTMP/caseK-post-log"
  : >"$LBTMP/caseK-gate-port"
  STUB_KANBAN_LIST_FILE="$LBTMP/caseK-kanban.json" STUB_COMMENTS_FILE="$LBTMP/caseK-comments.json" \
    STUB_POST_LOG="$LBTMP/caseK-post-log" python3 "$LBTMP/stub-dashboard-gates.py" \
    >"$LBTMP/caseK-gate-port" 2>/dev/null &
  k_gate_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$LBTMP/caseK-gate-port" ] && break
    sleep 0.2
  done
  k_gate_port="$(cat "$LBTMP/caseK-gate-port" 2>/dev/null)"
  echo dummy >"$LBTMP/caseK-token"
  # The late commit: on the FIRST (red) fleet-test call only, add a new commit to card/k1 in a
  # throwaway worktree, simulating a builder pushing more work during the red window -- card/k2
  # gets no such commit, so its gated sha never moves.
  cat >"$LBTMP/stub-first-red-k.sh" <<EOF
#!/usr/bin/env bash
n=\$(( \$(cat "\$STUB_COUNTER_FILE" 2>/dev/null || echo 0) + 1 ))
echo "\$n" >"\$STUB_COUNTER_FILE"
if [ "\$n" -eq 1 ]; then
  git -C "$MAIN" worktree add -q "$LBTMP/caseK-late-wt" card/k1 2>/dev/null
  echo late >"$LBTMP/caseK-late-wt/k1-late.txt"
  git -C "$LBTMP/caseK-late-wt" add k1-late.txt
  git -C "$LBTMP/caseK-late-wt" -c user.email=t@t -c user.name=t commit -q -m "k1 late commit (simulated race)"
  git -C "$MAIN" worktree remove -q --force "$LBTMP/caseK-late-wt" 2>/dev/null
  echo "FAIL in cross-card.test.ts"
  exit 1
fi
exit 0
EOF
  chmod +x "$LBTMP/stub-first-red-k.sh"
  export STUB_COUNTER_FILE="$LBTMP/caseK-count"
  MARVEEN_LAND_TEST="$LBTMP/stub-first-red-k.sh" MARVEEN_MAIN="$MAIN" \
    GATE_CHECK_API="http://127.0.0.1:${k_gate_port}" GATE_CHECK_TOKEN_FILE="$LBTMP/caseK-token" \
    KANBAN_COMMENT_API="http://127.0.0.1:${k_gate_port}" KANBAN_COMMENT_TOKEN_FILE="$LBTMP/caseK-token" \
    bash "$0" --batch "k1:fixture,k2:fixture" >"$LBTMP/out-k.txt" 2>&1
  out_k="$(cat "$LBTMP/out-k.txt")"
  kill "$k_gate_pid" 2>/dev/null; wait "$k_gate_pid" 2>/dev/null
  git -C "$MAIN" fetch -q origin develop 2>/dev/null
  if git -C "$MAIN" merge-base --is-ancestor "card/k2" "origin/develop" \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/k1" "origin/develop" 2>/dev/null \
     && printf '%s' "$out_k" | grep -q "REFUSED -- card k1 has no passing gate verdict"; then
    echo "  ok   case K (P1): bash \"\$0\" --batch (real CLI dispatch, not a direct land_batch() call) + a real gate stub -- a late commit landing on card/k1 DURING the red combined run is REFUSED by the fallback at its new tip, not just report-mode-logged; k2 (no late commit) lands"
  else
    echo "  FAIL case K: k1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/k1" "origin/develop" 2>/dev/null && echo yes || echo no), k2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/k2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_k" | sed 's/^/    /'; fail=1
  fi

  # --- case L (P5, CYBERED NO-GO 30643): ALLOW_UNGATED_CARDS is comma-fenced
  # (`,$ALLOW_UNGATED_CARDS,` against `*",$card,"*`, line ~2034) so a listed id can never tolerate
  # an UNLISTED card merely because one string contains the other -- l1 is NOT named, only l10 is,
  # and a naive substring match (`*"$card"*` with no comma fencing) would wrongly match "l1" inside
  # "l10" and tolerate it. l1 carries no gate verdict at all, so this is the only thing standing
  # between it and an ungated landing.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseL)"
  _lb_mkcard l1 l1.txt hello
  export STUB_COUNTER_FILE="$LBTMP/caseL-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="l10"
  land_batch 0 "l1:fixture" >"$LBTMP/out-l1.txt" 2>&1
  out_l1="$(cat "$LBTMP/out-l1.txt")"
  if ! git -C "$MAIN" merge-base --is-ancestor "card/l1" "origin/develop" 2>/dev/null \
     && printf '%s' "$out_l1" | grep -q "no passing gate verdict"; then
    l5a_ok=1
  else
    l5a_ok=0
  fi

  # Mirror of l5a (P4/P6 rescope, MikroB comment 30862 off cybersec2's GO on 6ec8e9d8): the SAME
  # comma-fencing must also refuse the LEFT side, not just the right -- l1 is a literal SUFFIX of
  # the listed "al1", and a fence that only checked the right boundary (what follows the match)
  # would wrongly tolerate it. l1 is still unlanded from l5a above, so the same branch is reused.
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="al1"
  land_batch 0 "l1:fixture" >"$LBTMP/out-l1b.txt" 2>&1
  out_l1b="$(cat "$LBTMP/out-l1b.txt")"
  if ! git -C "$MAIN" merge-base --is-ancestor "card/l1" "origin/develop" 2>/dev/null \
     && printf '%s' "$out_l1b" | grep -q "no passing gate verdict"; then
    l5c_ok=1
  else
    l5c_ok=0
  fi

  # Second half of P5: a bare `--allow-ungated` on the real `--batch` CLI dispatch must `die 2`
  # before land_batch ever runs, not just be silently ignored -- entered through `bash "$0"
  # --batch ...` (not a direct land_batch() call) so the die site itself (line ~3078) is exercised.
  MAIN2="$(_lb_mkmain caseL2)"
  mkdir -p "$MAIN2/store"
  _lb_mkcard l2 l2.txt hello
  out_l2="$(MARVEEN_MAIN="$MAIN2" bash "$0" --batch "l2:fixture" --allow-ungated 2>&1)"
  rc_l2=$?
  if [ "$rc_l2" = "2" ] && printf '%s' "$out_l2" | grep -q "does not accept --allow-ungated"; then
    l5b_ok=1
  else
    l5b_ok=0
  fi

  if [ "$l5a_ok" = "1" ] && [ "$l5c_ok" = "1" ] && [ "$l5b_ok" = "1" ]; then
    echo "  ok   case L (P5): ALLOW_UNGATED_CARDS is comma-fenced on BOTH sides -- l1 (unlisted) is refused even though it is a literal substring of the listed \"l10\" (right fence) and a literal suffix of the listed \"al1\" (left fence); and bash \"\$0\" --batch ... --allow-ungated dies (rc 2) before land_batch runs, not just a silently-ignored flag"
  else
    echo "  FAIL case L: l5a_ok=$l5a_ok, l5c_ok=$l5c_ok (l1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/l1" "origin/develop" 2>/dev/null && echo yes || echo no)), l5b_ok=$l5b_ok (rc_l2=$rc_l2); out_l1:"; echo "$out_l1" | sed 's/^/    /'; echo "  out_l1b:"; echo "$out_l1b" | sed 's/^/    /'; echo "  out_l2:"; echo "$out_l2" | sed 's/^/    /'; fail=1
  fi

  # --- case M (P2, CYBERED NO-GO 30643): the batch's own `git push origin HEAD:$DEFAULT_BRANCH`
  # loses the race -- another agent's landing reaches origin/develop during THIS batch's merge+test
  # window, after the combined merge was built but before the push, so the push is a genuine
  # non-fast-forward rejection (not a pre-existing already-landed card, which case D covers). The
  # TEST_CMD stub stands in for fleet-test and, on its way to a green result, pushes a concurrent
  # commit straight to origin/develop from a side worktree -- exactly where a real fleet-test's
  # multi-minute runtime leaves the race window open. land_batch must detect the rejected push,
  # abandon the batch push (not retry blindly), and fall back to land_with_retry one card at a
  # time, which re-merges onto the NEW tip itself -- both m1 and m2 must still land, and the
  # concurrent commit must still be the tip's ancestor, not overwritten.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseM)"
  _lb_mkcard m1 m1.txt hello
  _lb_mkcard m2 m2.txt world
  export STUB_COUNTER_FILE="$LBTMP/caseM-count"
  cat >"$LBTMP/stub-race-m.sh" <<EOF
#!/usr/bin/env bash
[ -d "$LBTMP/caseM-race-wt" ] || git -C "$MAIN" worktree add -q "$LBTMP/caseM-race-wt" origin/develop
git -C "$LBTMP/caseM-race-wt" fetch -q origin develop
git -C "$LBTMP/caseM-race-wt" checkout -q origin/develop
echo race >"$LBTMP/caseM-race-wt/race.txt"
git -C "$LBTMP/caseM-race-wt" add race.txt
git -C "$LBTMP/caseM-race-wt" -c user.email=t@t -c user.name=t commit -q -m "concurrent landing during batch window (simulated lost race)"
git -C "$LBTMP/caseM-race-wt" push -q origin HEAD:develop
exit 0
EOF
  chmod +x "$LBTMP/stub-race-m.sh"
  TEST_CMD="$LBTMP/stub-race-m.sh"
  ALLOW_UNGATED_CARDS="m1,m2"
  land_batch 0 "m1:fixture" "m2:fixture" >"$LBTMP/out-m.txt" 2>&1
  out_m="$(cat "$LBTMP/out-m.txt")"
  git -C "$MAIN" fetch -q origin develop 2>/dev/null
  m_race_log="$(git -C "$MAIN" log --oneline origin/develop 2>/dev/null)"
  if printf '%s' "$out_m" | grep -qi "lost a race\|lost the push race\|lost push race" \
     && git -C "$MAIN" merge-base --is-ancestor "card/m1" "origin/develop" 2>/dev/null \
     && git -C "$MAIN" merge-base --is-ancestor "card/m2" "origin/develop" 2>/dev/null \
     && printf '%s' "$m_race_log" | grep -q "concurrent landing during batch window"; then
    echo "  ok   case M (P2): batch push lost the race (non-fast-forward against a concurrent landing) -- abandoned, not retried blind, fell back to land_with_retry one card at a time, which re-merged onto the new tip; both m1 and m2 landed, concurrent commit still an ancestor"
  else
    echo "  FAIL case M: m1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/m1" "origin/develop" 2>/dev/null && echo yes || echo no), m2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/m2" "origin/develop" 2>/dev/null && echo yes || echo no); origin/develop log:"; echo "$m_race_log" | sed 's/^/    /'; echo "  output:"; echo "$out_m" | sed 's/^/    /'; fail=1
  fi

  # --- case O (P4, card 24a12714): the DOWNWARD-CHECK drop in the batch loop (line ~2085) -- o1's
  # branch carries a SECOND commit naming a foreign card ("deadbeef") that is neither o1 itself nor
  # named in --allow-stacked, so downward_check refuses it. o1 is dropped, o2 (clean) still lands.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseO)"
  _lb_mkcard o1 o1.txt hello
  git -C "$MAIN" checkout -q card/o1
  echo extra >"$MAIN/o1-extra.txt"
  git -C "$MAIN" add o1-extra.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "fix(deadbeef): someone else's unrelated fix"
  git -C "$MAIN" checkout -q develop
  _lb_mkcard o2 o2.txt world
  export STUB_COUNTER_FILE="$LBTMP/caseO-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="o1,o2"
  land_batch 0 "o1:fixture" "o2:fixture" >"$LBTMP/out-o.txt" 2>&1
  out_o="$(cat "$LBTMP/out-o.txt")"
  if printf '%s' "$out_o" | grep -qi "downward check" \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/o1" "origin/develop" 2>/dev/null \
     && git -C "$MAIN" merge-base --is-ancestor "card/o2" "origin/develop" 2>/dev/null; then
    echo "  ok   case O (P4): downward-check drop -- o1 (foreign commit naming card deadbeef, not allow-stacked) dropped, o2 (clean) still lands"
  else
    echo "  FAIL case O: o1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/o1" "origin/develop" 2>/dev/null && echo yes || echo no), o2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/o2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_o" | sed 's/^/    /'; fail=1
  fi

  # --- case P (P4, card 24a12714): the DECISIONS.md tail-append drop in the batch loop (line
  # ~2080) -- p1's branch INSERTS a new entry BEFORE the existing content instead of appending
  # after it, breaking decisions_tail_append_ok's byte-exact-prefix invariant. p1 is dropped, p2
  # (clean) still lands.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseP)"
  printf '## Decision 1\nfoo\n' >"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "seed DECISIONS.md"
  git -C "$MAIN" push -q origin develop
  _lb_mkcard p1 p1.txt hello
  git -C "$MAIN" checkout -q card/p1
  printf '## Decision 0 (inserted before)\nbar\n## Decision 1\nfoo\n' >"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card p1 decisions (non-tail insert)"
  git -C "$MAIN" checkout -q develop
  _lb_mkcard p2 p2.txt world
  export STUB_COUNTER_FILE="$LBTMP/caseP-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="p1,p2"
  land_batch 0 "p1:fixture" "p2:fixture" >"$LBTMP/out-p.txt" 2>&1
  out_p="$(cat "$LBTMP/out-p.txt")"
  if printf '%s' "$out_p" | grep -qi "not a pure tail append" \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/p1" "origin/develop" 2>/dev/null \
     && git -C "$MAIN" merge-base --is-ancestor "card/p2" "origin/develop" 2>/dev/null; then
    echo "  ok   case P (P4): DECISIONS.md tail-append drop -- p1 (non-tail insert) dropped, p2 (clean) still lands"
  else
    echo "  FAIL case P: p1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/p1" "origin/develop" 2>/dev/null && echo yes || echo no), p2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/p2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_p" | sed 's/^/    /'; fail=1
  fi

  # --- case Q (P4, card 24a12714): the MERGE-CONFLICT drop in the batch loop (line ~2133) -- q1
  # and q2 both modify the SAME line of the SAME pre-existing file from the same base; q1 merges
  # first (nothing to conflict with yet), q2's merge onto the batch-so-far genuinely conflicts.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseQ)"
  printf 'line1\nline2\nline3\n' >"$MAIN/shared-q.txt"
  git -C "$MAIN" add shared-q.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "seed shared-q.txt"
  git -C "$MAIN" push -q origin develop
  _lb_mkcard q1 q1.txt hello
  git -C "$MAIN" checkout -q card/q1
  printf 'line1\nline2-q1\nline3\n' >"$MAIN/shared-q.txt"
  git -C "$MAIN" add shared-q.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card q1 shared-q.txt"
  git -C "$MAIN" checkout -q develop
  _lb_mkcard q2 q2.txt world
  git -C "$MAIN" checkout -q card/q2
  printf 'line1\nline2-q2\nline3\n' >"$MAIN/shared-q.txt"
  git -C "$MAIN" add shared-q.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card q2 shared-q.txt"
  git -C "$MAIN" checkout -q develop
  export STUB_COUNTER_FILE="$LBTMP/caseQ-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="q1,q2"
  land_batch 0 "q1:fixture" "q2:fixture" >"$LBTMP/out-q.txt" 2>&1
  out_q="$(cat "$LBTMP/out-q.txt")"
  if printf '%s' "$out_q" | grep -qi "merge conflict in" \
     && git -C "$MAIN" merge-base --is-ancestor "card/q1" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/q2" "origin/develop" 2>/dev/null; then
    echo "  ok   case Q (P4): merge-conflict drop -- q1 (first in) lands, q2 (same line, conflicts against the batch-so-far) dropped"
  else
    echo "  FAIL case Q: q1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/q1" "origin/develop" 2>/dev/null && echo yes || echo no), q2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/q2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_q" | sed 's/^/    /'; fail=1
  fi

  # --- case R (P4, card 24a12714): the SEAM-CHECK drop (line ~2167) -- "no conflict" is not proof
  # both sides' content survived. shared-r.txt carries a `merge=ours` .gitattributes entry (a real
  # misconfiguration risk on a generated/vendored file, not a contrived git-internals edge case):
  # r1 merges first cleanly; r2's merge onto the batch-so-far is auto-resolved by the "ours" driver
  # (keeps r1's content wholesale, NO conflict reported) and r2's own addition is silently gone --
  # exactly what the seam-check exists to catch after a clean, non-conflicting merge.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseR)"
  printf 'shared-r.txt merge=ours\n' >"$MAIN/.gitattributes"
  printf 'base\n' >"$MAIN/shared-r.txt"
  git -C "$MAIN" add .gitattributes shared-r.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "seed shared-r.txt + .gitattributes"
  git -C "$MAIN" push -q origin develop
  git -C "$MAIN" config merge.ours.driver true
  _lb_mkcard r1 r1.txt hello
  git -C "$MAIN" checkout -q card/r1
  printf 'base\nr1-add\n' >"$MAIN/shared-r.txt"
  git -C "$MAIN" add shared-r.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card r1 shared-r.txt"
  git -C "$MAIN" checkout -q develop
  _lb_mkcard r2 r2.txt world
  git -C "$MAIN" checkout -q card/r2
  printf 'base\nr2-add\n' >"$MAIN/shared-r.txt"
  git -C "$MAIN" add shared-r.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card r2 shared-r.txt"
  git -C "$MAIN" checkout -q develop
  export STUB_COUNTER_FILE="$LBTMP/caseR-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="r1,r2"
  land_batch 0 "r1:fixture" "r2:fixture" >"$LBTMP/out-r.txt" 2>&1
  out_r="$(cat "$LBTMP/out-r.txt")"
  if printf '%s' "$out_r" | grep -qi "seam loss" \
     && git -C "$MAIN" merge-base --is-ancestor "card/r1" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/r2" "origin/develop" 2>/dev/null; then
    echo "  ok   case R (P4): seam-check drop -- r1 (first in) lands, r2's addition silently discarded by shared-r.txt's merge=ours driver (no conflict) is caught by the seam-check and dropped"
  else
    echo "  FAIL case R: r1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/r1" "origin/develop" 2>/dev/null && echo yes || echo no), r2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/r2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_r" | sed 's/^/    /'; fail=1
  fi

  # --- case S (P4, card 24a12714): the FAILING DESIGNATED-GATE drop (line ~2111, desig_rc=2) --
  # distinct from case G's g4 (a designated gate with NO verdict at all, desig_rc=1, overridable).
  # s2 designates "qa, cybersec", has a QA PASS, but cybersec posted an explicit NO-GO for this
  # EXACT sha -- never overridable, even though s2 is ALSO named in --allow-ungated-cards here
  # (proving the override cannot reach this path).
  #
  # MEASURED (not the originally-intended target): this lands on the GENERAL gate_verdict_check's
  # own FAILING path (line ~2100, "FAILING gate verdict"), not card_designated_gates_agree's
  # desig_rc=2 branch (line ~2111, "FAILING designated-gate verdict") -- landing-gate-verdict-
  # parse.py's FAIL regex matches ANY of QA/CYBERSEC/WHITEHAT/CYBERED/REDHAT NO-GO/FAIL for the
  # landing sha, security-gate or not, so a designated gate's NO-GO on THIS sha always trips the
  # general check first; card_designated_gates_agree's own FAILED branch is only reached once
  # gate_rc is 0 or tolerated, and I could not construct a comments fixture where the general
  # parser calls it anything other than FAILED while gate-closure-check.py (card_designated_gates_
  # agree's own reader) calls it FAILED too. Verified directly against both parsers (not guessed):
  # same QA-PASS+CYBERSEC-NO-GO comments on the same sha gave landing-gate-verdict-parse.py
  # FAILED|cybersec and gate-closure-check.py FAILED|CYBERSEC=NO-GO. A real divergence would need
  # the two parsers' sha-matching to disagree (gate-closure-check.py's content-equivalence vs the
  # general parser's plain prefix match) -- a sha_content_equivalence.py scenario (card ec34c025)
  # this fixture does not attempt to construct. Still a genuine, previously-untested case: QA PASS
  # alongside a DIFFERENT designated gate's NO-GO correctly blocks landing, never-overridable.
  # Reuses case G's stub-dashboard-gates.py (already written to $LBTMP) with its own fixtures.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseS)"
  _lb_mkcard s1 s1.txt s1
  _lb_mkcard s2 s2.txt s2
  s_sha1="$(git -C "$MAIN" rev-parse card/s1)"
  s_sha2="$(git -C "$MAIN" rev-parse card/s2)"
  python3 -c '
import json, sys
print(json.dumps([
  {"id": "s1", "description": "Gate: qa"},
  {"id": "s2", "description": "Gate: qa, cybersec"},
]))' >"$LBTMP/caseS-kanban.json"
  python3 -c '
import json, sys
sha1, sha2 = sys.argv[1], sys.argv[2]
print(json.dumps({
  "s1": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha1}"}],
  "s2": [{"author": "qa", "content": f"QA PASS\nGate-SHA: {sha2}"},
         {"author": "cybersec", "content": f"CYBERSEC NO-GO\nGate-SHA: {sha2}"}],
}))' "$s_sha1" "$s_sha2" >"$LBTMP/caseS-comments.json"
  : >"$LBTMP/caseS-post-log"
  : >"$LBTMP/caseS-gate-port"
  STUB_KANBAN_LIST_FILE="$LBTMP/caseS-kanban.json" STUB_COMMENTS_FILE="$LBTMP/caseS-comments.json" \
    STUB_POST_LOG="$LBTMP/caseS-post-log" python3 "$LBTMP/stub-dashboard-gates.py" \
    >"$LBTMP/caseS-gate-port" 2>/dev/null &
  s_gate_stub_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$LBTMP/caseS-gate-port" ] && break
    sleep 0.2
  done
  s_gate_stub_port="$(cat "$LBTMP/caseS-gate-port" 2>/dev/null)"
  echo dummy >"$LBTMP/caseS-token"
  export STUB_COUNTER_FILE="$LBTMP/caseS-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS="s1,s2"
  GATE_CHECK_API="http://127.0.0.1:${s_gate_stub_port}" GATE_CHECK_TOKEN_FILE="$LBTMP/caseS-token" \
    KANBAN_COMMENT_API="http://127.0.0.1:${s_gate_stub_port}" KANBAN_COMMENT_TOKEN_FILE="$LBTMP/caseS-token" \
    land_batch 0 "s1:fixture" "s2:fixture" >"$LBTMP/out-s.txt" 2>&1
  out_s="$(cat "$LBTMP/out-s.txt")"
  kill "$s_gate_stub_pid" 2>/dev/null; wait "$s_gate_stub_pid" 2>/dev/null
  if printf '%s' "$out_s" | grep -qi "FAILING gate verdict" \
     && git -C "$MAIN" merge-base --is-ancestor "card/s1" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/s2" "origin/develop" 2>/dev/null; then
    echo "  ok   case S: s1 (clean) lands, s2 (QA PASS but its designated cybersec gate posted NO-GO for this sha) dropped, never overridable even though s2 is also in --allow-ungated-cards"
  else
    echo "  FAIL case S: s1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/s1" "origin/develop" 2>/dev/null && echo yes || echo no), s2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/s2" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_s" | sed 's/^/    /'; fail=1
  fi

  # --- case T (card 9d9d5ab2, reusing the e9e1e771/35f67e7d Gate-SHA tip check in batch mode): a
  # card whose branch tip is BEHIND its latest REVIEW's Gate-SHA (t1) and a card AHEAD of it with a
  # non-churn commit (t2) must both be DROPPED by the batch -- same rule land_one's single-card path
  # already enforces (e9e1e771), reused here via gate_sha_tip_check (card 9d9d5ab2) rather than
  # re-implemented. A clean, ordinary card (t3) in the SAME batch call must still land: one card's
  # mismatch refusal must not silently stop the others.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseT)"
  _lb_mkcard t1 t1.txt hello
  T1_OLD="$(git -C "$MAIN" rev-parse card/t1)"
  git -C "$MAIN" checkout -q -b t1-newer card/t1
  echo "t1 fix" >"$MAIN/t1-fix.txt"
  git -C "$MAIN" add t1-fix.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card t1: the fix a later REVIEW claims"
  T1_NEW="$(git -C "$MAIN" rev-parse t1-newer)"
  git -C "$MAIN" checkout -q develop

  _lb_mkcard t2 t2.txt hello
  T2_GATED="$(git -C "$MAIN" rev-parse card/t2)"
  git -C "$MAIN" checkout -q card/t2
  echo "t2 extra, never reviewed" >"$MAIN/t2-extra.txt"
  git -C "$MAIN" add t2-extra.txt
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card t2: unreviewed extra change"
  T2_TIP="$(git -C "$MAIN" rev-parse card/t2)"
  git -C "$MAIN" checkout -q develop

  _lb_mkcard t3 t3.txt hello
  T3_TIP="$(git -C "$MAIN" rev-parse card/t3)"

  python3 -c '
import json
print(json.dumps([
  {"id": "t1", "description": "Gate: qa"},
  {"id": "t2", "description": "Gate: qa"},
  {"id": "t3", "description": "Gate: qa"},
]))' >"$LBTMP/caseT-kanban.json"
  python3 -c '
import json, sys
t1_new, t1_old, t2_gated, t2_tip, t3_tip = sys.argv[1:6]
print(json.dumps({
  "t1": [{"author": "backend", "content": f"REVIEW: ready\nGate-SHA: {t1_new}"},
         {"author": "qa", "content": f"QA PASS\nGate-SHA: {t1_old}"}],
  "t2": [{"author": "backend", "content": f"REVIEW: ready\nGate-SHA: {t2_gated}"},
         {"author": "qa", "content": f"QA PASS\nGate-SHA: {t2_tip}"}],
  "t3": [{"author": "backend", "content": f"REVIEW: ready\nGate-SHA: {t3_tip}"},
         {"author": "qa", "content": f"QA PASS\nGate-SHA: {t3_tip}"}],
}))' "$T1_NEW" "$T1_OLD" "$T2_GATED" "$T2_TIP" "$T3_TIP" >"$LBTMP/caseT-comments.json"
  : >"$LBTMP/caseT-post-log"
  : >"$LBTMP/caseT-gate-port"
  STUB_KANBAN_LIST_FILE="$LBTMP/caseT-kanban.json" STUB_COMMENTS_FILE="$LBTMP/caseT-comments.json" \
    STUB_POST_LOG="$LBTMP/caseT-post-log" python3 "$LBTMP/stub-dashboard-gates.py" \
    >"$LBTMP/caseT-gate-port" 2>/dev/null &
  t_gate_stub_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$LBTMP/caseT-gate-port" ] && break
    sleep 0.2
  done
  t_gate_stub_port="$(cat "$LBTMP/caseT-gate-port" 2>/dev/null)"
  echo dummy >"$LBTMP/caseT-token"
  export STUB_COUNTER_FILE="$LBTMP/caseT-count"
  TEST_CMD="$LBTMP/stub-ok.sh"
  ALLOW_UNGATED_CARDS=""
  GATE_CHECK_API="http://127.0.0.1:${t_gate_stub_port}" GATE_CHECK_TOKEN_FILE="$LBTMP/caseT-token" \
    KANBAN_COMMENT_API="http://127.0.0.1:${t_gate_stub_port}" KANBAN_COMMENT_TOKEN_FILE="$LBTMP/caseT-token" \
    land_batch 0 "t1:fixture" "t2:fixture" "t3:fixture" >"$LBTMP/out-t.txt" 2>&1
  out_t="$(cat "$LBTMP/out-t.txt")"
  kill "$t_gate_stub_pid" 2>/dev/null; wait "$t_gate_stub_pid" 2>/dev/null
  git -C "$MAIN" fetch -q origin develop 2>/dev/null
  if printf '%s' "$out_t" | grep -q "dropping t1 -- Gate-SHA mismatch" \
     && printf '%s' "$out_t" | grep -q "dropping t2 -- Gate-SHA mismatch" \
     && printf '%s' "$out_t" | grep -q "BEHIND" \
     && printf '%s' "$out_t" | grep -q "t2-extra.txt" \
     && git -C "$MAIN" merge-base --is-ancestor "card/t3" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/t1" "origin/develop" 2>/dev/null \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/t2" "origin/develop" 2>/dev/null; then
    echo "  ok   case T (card 9d9d5ab2): t1 (BEHIND its latest REVIEW Gate-SHA) and t2 (AHEAD with a non-churn commit) are both dropped by the SAME check land_one uses (e9e1e771/35f67e7d, reused via gate_sha_tip_check), t3 (clean) still lands -- one card's mismatch does not silently stop the batch"
  else
    echo "  FAIL case T: t1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/t1" "origin/develop" 2>/dev/null && echo yes || echo no), t2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/t2" "origin/develop" 2>/dev/null && echo yes || echo no), t3 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/t3" "origin/develop" 2>/dev/null && echo yes || echo no); output:"; echo "$out_t" | sed 's/^/    /'; fail=1
  fi

  # --- case E: --batch is the ONLY entry point -- its absence leaves land_one/land_with_retry's
  # own code path untouched (flag off = byte-identical to today, per the design). Proven by the
  # EXISTING --selftest-land-lock-release cases above still passing unmodified -- restated here as
  # an explicit assertion so this file's own grep-pin does not silently rot if that changes.
  n=$((n+1))
  if declare -F land_one >/dev/null 2>&1 && declare -F land_with_retry >/dev/null 2>&1 && declare -F land_batch >/dev/null 2>&1; then
    echo "  ok   case E: land_one, land_with_retry and land_batch are all distinct, separately-callable functions"
  else
    echo "  FAIL case E: expected land_one, land_with_retry and land_batch to all be defined"; fail=1
  fi

  # --- case N (P7, card 24a12714): two concurrent --selftest-land-batch runs each use their OWN
  # journal (LAND_RUN_JOURNAL_FILE under their own LBTMP), not the shared store/land-runs.jsonl --
  # before that fix every batch/batch-landed-unrecorded line from every selftest run landed in the
  # REAL file, so two overlapping runs would interleave writes there and each run's own
  # "tail -n +offset" baseline (case A/F above) could read the OTHER run's lines. Genuinely
  # overlapping: both launched in the background before either is waited on, same top-level
  # `bash "$0" --selftest-land-batch` entry point a real invocation uses (not a direct land_batch()
  # call), so each gets its own fresh LBTMP/bare-origin/seed from the outer block.
  # SELFTEST_BATCH_NESTED guards against unbounded recursion: the two sub-invocations below are
  # themselves full `--selftest-land-batch` runs that would otherwise reach this same case N and
  # spawn two more, each spawning two more (1 -> 2 -> 4 -> 8 ...). Measured: an un-guarded run hit
  # 17 live processes building full git fixtures before being killed by hand (MikroB 18453/18480,
  # 2026-11-14 /tmp inode exhaustion). A nested run exports the flag so it skips case N entirely.
  if [ "${SELFTEST_BATCH_NESTED:-}" = "1" ]; then
    echo "  ok   case N (P7): skipped -- already running as a nested --selftest-land-batch invocation"
  else
    n=$((n+1))
    # Cybersec2 NO-GO 31317 H2: SELFTEST_BATCH_DEPTH travels with SELFTEST_BATCH_NESTED on both
    # spawn lines so the hard depth cap at the top of this block (independent of this skip-guard)
    # can tell a legitimate depth-1 nested run from a depth-2+ recursion if this guard ever breaks.
    SELFTEST_BATCH_NESTED=1 SELFTEST_BATCH_DEPTH=$(( ${SELFTEST_BATCH_DEPTH:-0} + 1 )) bash "$0" --selftest-land-batch >"$LBTMP/out-n1.txt" 2>&1 &
    n1_pid=$!
    SELFTEST_BATCH_NESTED=1 SELFTEST_BATCH_DEPTH=$(( ${SELFTEST_BATCH_DEPTH:-0} + 1 )) bash "$0" --selftest-land-batch >"$LBTMP/out-n2.txt" 2>&1 &
    n2_pid=$!
    wait "$n1_pid"; n1_rc=$?
    wait "$n2_pid"; n2_rc=$?
    if [ "$n1_rc" -eq 0 ] && [ "$n2_rc" -eq 0 ]; then
      echo "  ok   case N (P7): two concurrent --selftest-land-batch runs both PASS (rc=$n1_rc, rc=$n2_rc) -- each used its own journal path, no interleaving"
    else
      echo "  FAIL case N: rc1=$n1_rc rc2=$n2_rc"; fail=1
      echo "  --- run1 tail ---"; tail -15 "$LBTMP/out-n1.txt" | sed 's/^/    /'
      echo "  --- run2 tail ---"; tail -15 "$LBTMP/out-n2.txt" | sed 's/^/    /'
    fi
  fi

  # --- case U (card f6a62b70): land_one's own DECISIONS.md auto-union path, end-to-end through
  # a REAL --card land (not land_batch) -- the shape every real serial --card landing hits (the
  # same one 595c8f7c/a9417631/55c40908/0c9727f0/5c44d8cf measured live: card f6a62b70's Kész-ha
  # item 1, "a scripted two-card race (both append) lands without manual re-merge"). land_batch's
  # own cases above all call land_batch; nothing anywhere exercised land_one's identical wiring
  # (line ~2055) against a REAL conflicting merge -- the main --selftest block's fixturecard runs
  # are all --dry-run, which never reach an actual git merge. Reuses THIS block's fixture/env
  # (dead-port API overrides, throwaway journal) instead of building a second harness for the same
  # shape land_batch's cases already set up.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseU)"
  printf '# DECISIONS\n\n## 2026-01-01 -- old entry\n\nBase decision.\n' >"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "seed DECISIONS.md"
  git -C "$MAIN" push -q origin develop
  # s1 and s2 both branch off the SAME develop tip, before either lands -- the real race shape.
  git -C "$MAIN" checkout -q -b card/u1 develop
  printf '\n## 2026-02-01 -- s1 entry\n\nFirst card appended.\n' >>"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card s1 decisions"
  git -C "$MAIN" checkout -q develop
  git -C "$MAIN" checkout -q -b card/u2 develop
  printf '\n## 2026-02-02 -- s2 entry\n\nSecond card appended.\n' >>"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card s2 decisions"
  git -C "$MAIN" checkout -q develop
  export STUB_COUNTER_FILE="$LBTMP/caseU-count"
  LAND_CARD="u1" ALLOW_STACKED="" ALLOW_ARCHIVE=0 CARD_ALLOW_UNGATED=0 TEST_CMD="$LBTMP/stub-ok.sh" \
    land_one "fixture" 0 "card/u1" >"$LBTMP/out-u1.txt" 2>&1
  u1_rc=$?
  LAND_CARD="u2" ALLOW_STACKED="" ALLOW_ARCHIVE=0 CARD_ALLOW_UNGATED=0 TEST_CMD="$LBTMP/stub-ok.sh" \
    land_one "fixture" 0 "card/u2" >"$LBTMP/out-u2.txt" 2>&1
  u2_rc=$?
  out_u2="$(cat "$LBTMP/out-u2.txt")"
  final_decisions="$(git -C "$MAIN" show origin/develop:DECISIONS.md 2>/dev/null)"
  if [ "$u1_rc" -eq 0 ] && [ "$u2_rc" -eq 0 ] \
     && printf '%s' "$out_u2" | grep -q "both sides purely appended -- auto-unioned" \
     && printf '%s' "$final_decisions" | grep -q "s1 entry" \
     && printf '%s' "$final_decisions" | grep -q "s2 entry" \
     && git -C "$MAIN" merge-base --is-ancestor "card/u1" "origin/develop" \
     && git -C "$MAIN" merge-base --is-ancestor "card/u2" "origin/develop"; then
    echo "  ok   case U (f6a62b70): land_one auto-unions a real two-card DECISIONS.md append race end-to-end, no manual re-merge"
  else
    echo "  FAIL case U: u1_rc=$u1_rc u2_rc=$u2_rc; s1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/u1" "origin/develop" 2>/dev/null && echo yes || echo no), s2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/u2" "origin/develop" 2>/dev/null && echo yes || echo no); decisions=[$final_decisions]; out-s2:"; echo "$out_u2" | sed 's/^/    /'; fail=1
  fi

  # --- case V (card f6a62b70): a card that EDITS an existing DECISIONS.md entry (not a pure
  # append) still REFUSES through land_one end-to-end -- card f6a62b70's Kész-ha item 2 pin.
  # t1 appends cleanly and lands first (develop moves forward); t2, branched off the SAME original
  # develop tip, rewrites the pre-existing entry's own body instead of appending. This actually
  # exercises the EARLIER pre-check (decisions_tail_append_ok on t2's branch alone, line ~1923),
  # not the two-sided try_append_union merge path case S exercises -- t2's tip is not a tail
  # append of its own merge-base at all, so land_one refuses before ever attempting the merge.
  # Both are real "edit still refuses" paths a landing can take; this pins the one case S's
  # append-only shape does not reach.
  n=$((n+1))
  MAIN="$(_lb_mkmain caseV)"
  printf '# DECISIONS\n\n## 2026-01-01 -- old entry\n\nBase decision.\n' >"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "seed DECISIONS.md"
  git -C "$MAIN" push -q origin develop
  git -C "$MAIN" checkout -q -b card/v1 develop
  printf '\n## 2026-02-01 -- t1 entry\n\nAppended cleanly.\n' >>"$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card t1 decisions"
  git -C "$MAIN" checkout -q develop
  git -C "$MAIN" checkout -q -b card/v2 develop
  sed -i 's/Base decision\./Base decision, REWRITTEN by t2./' "$MAIN/DECISIONS.md"
  git -C "$MAIN" add DECISIONS.md
  git -C "$MAIN" -c user.email=t@t -c user.name=t commit -q -m "card t2 decisions (edit, not append)"
  git -C "$MAIN" checkout -q develop
  export STUB_COUNTER_FILE="$LBTMP/caseV-count"
  LAND_CARD="v1" ALLOW_STACKED="" ALLOW_ARCHIVE=0 CARD_ALLOW_UNGATED=0 TEST_CMD="$LBTMP/stub-ok.sh" \
    land_one "fixture" 0 "card/v1" >"$LBTMP/out-v1.txt" 2>&1
  v1_rc=$?
  LAND_CARD="v2" ALLOW_STACKED="" ALLOW_ARCHIVE=0 CARD_ALLOW_UNGATED=0 TEST_CMD="$LBTMP/stub-ok.sh" \
    land_one "fixture" 0 "card/v2" >"$LBTMP/out-v2.txt" 2>&1
  v2_rc=$?
  out_v2="$(cat "$LBTMP/out-v2.txt")"
  if [ "$v1_rc" -eq 0 ] && [ "$v2_rc" -eq 4 ] \
     && printf '%s' "$out_v2" | grep -qi "not a pure tail append" \
     && git -C "$MAIN" merge-base --is-ancestor "card/v1" "origin/develop" \
     && ! git -C "$MAIN" merge-base --is-ancestor "card/v2" "origin/develop"; then
    echo "  ok   case V (f6a62b70): an edit (not append) to an existing DECISIONS.md entry still REFUSES through land_one, no silent bad merge"
  else
    echo "  FAIL case V: v1_rc=$v1_rc v2_rc=$v2_rc; t1 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/v1" "origin/develop" 2>/dev/null && echo yes || echo no), t2 landed=$(git -C "$MAIN" merge-base --is-ancestor "card/v2" "origin/develop" 2>/dev/null && echo yes || echo no); out-t2:"; echo "$out_v2" | sed 's/^/    /'; fail=1
  fi

  # Re-assert the LBTMP cleanup trap (MikroB 18453/18480, 2026-11-14 follow-up): land_one/
  # land_batch install their OWN 'trap ... EXIT' (lines ~1874/1940) and clear it with a bare
  # 'trap - TERM HUP INT EXIT' on return (lines ~2184 onward) -- traps are process-global, not
  # function-scoped, so every case above that calls land_one/land_batch wipes the trap set at
  # the top of this block. Measured: all three LBTMP dirs of a real run (1 outer + case N's 2
  # nested) survived a clean exit with zero trap firing, because the last land_batch/land_one
  # call before this point left NO EXIT trap installed at all.
  trap 'rm -rf "$LBTMP"' EXIT
  echo
  if [ "$fail" -eq 0 ]; then echo "selftest-land-batch: $n case(s), PASS"; exit 0
  else echo "selftest-land-batch: $n case(s), FAIL"; exit 1
  fi
fi

# M4 (WhiteHat2 NO-GO 30647) test harness only: case J (inside --selftest-land-batch-inner) needs
# to send a real signal to a land_batch run and see that IT, not some subshell layer, catches it.
# Backgrounding `land_batch ... &` from inside the inner test would run it in a forked SUBSHELL of
# that process -- the exact "$$ preserved, caller's real PPID is the subshell's own pid" mismatch
# QA FAIL 30639 already found for this file's OWN selftest capture (fixed there by not using
# command substitution at all). Backgrounding cannot avoid the fork, so this hook makes land_batch
# the TOP of a genuinely separate `bash "$0" ...` process instead -- same shape as a real
# `marveen-land.sh --batch` invocation, where $$ really is that process's own pid throughout.
if [ "${1:-}" = "--selftest-land-batch-case-j-run" ]; then
  MAIN="$2"
  TEST_CMD="$3"
  ALLOW_UNGATED_CARDS="$4"
  export STUB_COUNTER_FILE="$5"
  LAND_CARD=""; ALLOW_STACKED=""; ALLOW_ARCHIVE=0; CARD_ALLOW_UNGATED=0
  land_batch 0 "j1:fixture"
  exit $?
fi

DRY=0; LAND_CARD=""; ALLOW_STACKED=""; ALLOW_ARCHIVE=0; ALLOW_UNGATED_CARDS=""
TARGET="${1:-}"; [ $# -gt 0 ] && shift

# Card d5638d28: --actor was already consumed by the degraded-orchestrator guard check at the top
# of this script (before any infra/lock checks). Strip it here too, before any of the three
# mode-specific parsers (--card, --batch, the plain-agent/--all loop) see argv -- they do not know
# the flag and would otherwise die with "unknown option: --actor".
_land_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --actor) shift ;;
    --actor=*) ;;
    *) _land_args+=("$1") ;;
  esac
  shift
done
set -- "${_land_args[@]}"

# card cd3e577b (F1): `marveen-land.sh --card <id> --agent <agent> [--dry-run]` lands the card's OWN
# card/<id> worktree branch (created by `agent-worktree-marveen.sh <agent> --card <id>`) instead of
# the agent's shared agent/<agent>/work branch. Parsed separately from the existing per-agent
# `--card <id>` OPTION below (which names a card for the downward-check/gate-verdict report on an
# agent/*/work landing but never changes which branch is merged) -- that grammar already treats
# `--card` as an option of an agent target, so a `--card` TARGET needs its own branch here rather
# than overloading the same flag two ways in one loop. --agent is required (not inferred from the
# board) so this script keeps making zero API calls of its own -- the caller, which already knows
# the card's assignee because it just created the worktree, passes it.
if [ "$TARGET" = "--card" ]; then
  CARD_BRANCH_ID="${1:-}"
  [ -n "$CARD_BRANCH_ID" ] || die 2 "--card needs a card id"
  shift
  case "$CARD_BRANCH_ID" in *[!0-9a-f]*|'') die 2 "card id must be hex (got: $CARD_BRANCH_ID)" ;; esac
  [ "${#CARD_BRANCH_ID}" -ge 6 ] || die 2 "card id too short (got: $CARD_BRANCH_ID)"
  CARD_AGENT=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY=1 ;;
      --agent) shift; [ $# -gt 0 ] || die 2 "--agent needs a name"; CARD_AGENT="$1" ;;
      --agent=*) CARD_AGENT="${1#--agent=}" ;;
      --allow-ungated) CARD_ALLOW_UNGATED=1 ;;
      --allow-ungated-reason) shift; [ $# -gt 0 ] || die 2 "--allow-ungated-reason needs text"; CARD_ALLOW_UNGATED_REASON="$1" ;;
      --allow-ungated-reason=*) CARD_ALLOW_UNGATED_REASON="${1#--allow-ungated-reason=}" ;;
      # card b20d2062: distinct from --allow-ungated. Ungated TOLERATES a gap in the evidence;
      # this one PROVES (via git, never trusted from a flag alone) that the gap does not exist --
      # see _carry_forward_ok. Off by default, same as every other --allow-* flag here.
      --allow-carry-forward) CARD_ALLOW_CARRY_FORWARD=1 ;;
      # card 78339a8a: wired into --card mode too, same meaning as the agent-target mode's
      # --allow-stacked -- the operator names the foreign card(s) they are knowingly taking on.
      # Before this, the only way through a stacked-commit refusal here was the kill switch
      # LANDING_DOWNWARD_CHECK=off, which disables the ENTIRE downward check, not just the
      # named card (backend3 msg 17594).
      --allow-stacked) shift; [ $# -gt 0 ] || die 2 "--allow-stacked needs a card id list"; ALLOW_STACKED="$1" ;;
      --allow-stacked=*) ALLOW_STACKED="${1#--allow-stacked=}" ;;
      *) die 2 "unknown option: $1" ;;
    esac
    shift
  done
  [ -n "$CARD_AGENT" ] || die 2 "--card requires --agent <name> for attribution (locking, fleet-test queue, version-bump commit message)"
  LAND_CARD="$CARD_BRANCH_ID"
  CARD_BRANCH_MODE=1
  land_with_retry "$CARD_AGENT" "$DRY" "card/$CARD_BRANCH_ID"; _land_rc=$?
  land_notify_finish "$CARD_AGENT" "$_land_rc" "$CARD_BRANCH_ID" "$DRY"
  exit "$_land_rc"
fi

# Card 6ec8e9d8 (MikroB GO, msg 18291/comment 30593): `marveen-land.sh --batch <id1>:<agent1>,<id2>:<agent2>,...`
# -- behind this explicit flag ONLY (no env-var auto-trigger, per the design comment: a batch never
# silently forms). Absence of --batch is byte-identical to today: land_one/land_with_retry are
# untouched, every other TARGET takes the exact same code path it always has.
if [ "$TARGET" = "--batch" ]; then
  BATCH_SPEC="${1:-}"
  [ -n "$BATCH_SPEC" ] || die 2 "--batch needs a <card>:<agent>[,<card>:<agent>...] list"
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY=1 ;;
      # M1 (WhiteHat2 NO-GO 30647): a bare --allow-ungated used to set the SAME global land_one's
      # single-card path reads, tolerating EVERY card in the batch silently. --batch refuses it
      # outright rather than keep a flag that lies about its own scope -- the caller names the
      # specific survivor(s) instead.
      --allow-ungated) die 2 "--batch does not accept --allow-ungated (that would tolerate every card in the batch silently) -- use --allow-ungated-cards <id>[,<id>...] to name the specific survivor(s)" ;;
      --allow-ungated-cards) shift; [ $# -gt 0 ] || die 2 "--allow-ungated-cards needs a card id list"; ALLOW_UNGATED_CARDS="$1" ;;
      --allow-ungated-cards=*) ALLOW_UNGATED_CARDS="${1#--allow-ungated-cards=}" ;;
      --allow-ungated-reason) shift; [ $# -gt 0 ] || die 2 "--allow-ungated-reason needs text"; CARD_ALLOW_UNGATED_REASON="$1" ;;
      --allow-ungated-reason=*) CARD_ALLOW_UNGATED_REASON="${1#--allow-ungated-reason=}" ;;
      --allow-stacked) shift; [ $# -gt 0 ] || die 2 "--allow-stacked needs a card id list"; ALLOW_STACKED="$1" ;;
      --allow-stacked=*) ALLOW_STACKED="${1#--allow-stacked=}" ;;
      *) die 2 "unknown option: $1" ;;
    esac
    shift
  done
  CARD_BRANCH_MODE=1
  IFS=',' read -r -a BATCH_ITEMS <<<"$BATCH_SPEC"
  [ "${#BATCH_ITEMS[@]}" -ge 1 ] || die 2 "--batch item list is empty"
  land_batch "$DRY" "${BATCH_ITEMS[@]}"
  exit $?
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    # Naming the card turns the downward report into a refusal (card dfff9b37). Without it marveen
    # only reports: a whole-branch landing legitimately carries several cards, see the shared lib.
    --card) shift; [ $# -gt 0 ] || die 2 "--card needs a card id"; LAND_CARD="$1" ;;
    --card=*) LAND_CARD="${1#--card=}" ;;
    # Not a --force: the operator NAMES the foreign cards they are taking on purpose.
    --allow-stacked) shift; [ $# -gt 0 ] || die 2 "--allow-stacked needs a card id list"; ALLOW_STACKED="$1" ;;
    --allow-stacked=*) ALLOW_STACKED="${1#--allow-stacked=}" ;;
    # 90-day distillation commits move entries from DECISIONS.md's beginning into an archive file,
    # breaking the byte-exact-prefix invariant.  Only MikroB passes this explicitly (card acffb1d6).
    --allow-archive) ALLOW_ARCHIVE=1 ;;
    *) die 2 "unknown option: $1" ;;
  esac
  shift
done
# --card names ONE card, so it cannot mean anything across a sweep of every agent's branch.
if [ "$TARGET" = "--all" ] && [ -n "$LAND_CARD" ]; then
  die 2 "--card cannot be combined with --all -- a sweep lands many agents' branches, not one card"
fi

case "$TARGET" in
  --all)
    # card cd3e577b, MikroB decision 16324 (overriding RedHat's "leave it" suggestion in 16322):
    # --all no longer LANDS agent/*/work branches -- it only lists/notifies, exactly like it
    # already did for card/* branches. RedHat measured the old behaviour directly: a real --all run
    # landed agent/alpha/work's commit with no gate check at all (alpha.txt reaching origin/develop
    # ungated) -- precisely the "code reaches develop without its own required gate" class this
    # whole card exists to close. An agent/<agent>/work branch now lands only via its OWNER calling
    # `marveen-land.sh <agent>` directly (report mode there, unchanged -- see this file's header on
    # gate_verdict_check for why marveen gates AFTER landing); a card/<id> branch only via its owner
    # calling `--card <id> --agent <owner>` (refuse mode, gated as of this same card). This also
    # changes what the repo-sync-deploy scheduled task's --all sweep actually does; MikroB owns
    # updating that task's own prompt separately.
    g fetch -q origin "$DEFAULT_BRANCH" || true
    while IFS= read -r b; do
      [ -n "$b" ] || continue
      agent="${b#agent/}"; agent="${agent%/work}"
      if g merge-base --is-ancestor "$b" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
        continue
      fi
      say "marveen-land.sh --all: $b has unlanded commit(s), not landed automatically (land with: marveen-land.sh $agent)"
    done < <(g for-each-ref --format='%(refname:short)' 'refs/heads/agent/*/work')
    # card cd3e577b (F1), plan-grilling change (3): must NEVER land a card/<id> branch unattended --
    # only a card that is waiting+REVIEW (i.e. has a human/agent-declared Gate-SHA already on it) is
    # safe to land, and resolving "is this card waiting+REVIEW" needs the kanban API, which this
    # script otherwise never calls (see the --agent requirement above) -- so this sweep SKIPS card/*
    # branches by design, same as agent/*/work above. Landing one stays an explicit, one-at-a-time
    # `marveen-land.sh --card <id> --agent <agent>` call (by the owning agent, after REVIEW+waiting).
    # RedHat NO-GO 16276, B2b/B2c: this used to be `echo ... >&2`, and on a repo with any
    # agent/*/work branches the first cleanup reassigned the script's own stderr to /dev/null for
    # the rest of the process (fixed above) -- so this notice never reached anyone even though the
    # code producing it was correct. `say` (stdout) survives that bug's blast radius.
    # RedHat NO-GO 16322, non-blocking R2 + MikroB decision 16324 ("a landolt card/* agakat az
    # --all ne sorolja"): filter out branches already an ancestor of origin/develop, same as the
    # agent/*/work loop above -- card/* branches are never deleted after landing (requirement 5), so
    # an unfiltered list only grows and a human skimming it for "what still needs a --card landing"
    # has to re-check each one by hand.
    while IFS= read -r b; do
      [ -n "$b" ] || continue
      if g merge-base --is-ancestor "$b" "origin/$DEFAULT_BRANCH" 2>/dev/null; then
        continue
      fi
      say "marveen-land.sh --all: $b exists but card/* branches are not swept automatically (land with: marveen-land.sh --card ${b#card/} --agent <owner>)"
    done < <(g for-each-ref --format='%(refname:short)' 'refs/heads/card/*')
    exit 0
    ;;
  '') die 2 "usage: marveen-land.sh <agent> [--dry-run] [--card <id>] [--allow-stacked <id>[,<id>...]] | marveen-land.sh --card <id> --agent <agent> [--dry-run] | marveen-land.sh --all [--dry-run]" ;;
  *)
    land_with_retry "$TARGET" "$DRY"; _land_rc=$?
    land_notify_finish "$TARGET" "$_land_rc" "${LAND_CARD:-}" "$DRY"
    exit "$_land_rc"
    ;;
esac
