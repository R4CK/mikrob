#!/usr/bin/env bash
# fleet-test.sh -- the ONE way the fleet runs the vitest suite (card 9070461f).
#
# WHY THIS EXISTS. Running `npm test` in the live install is a HARD failure by design
# (src/__tests__/setup/assert-not-live-install.ts): the suite mutates store/, .env and
# .claude/skills/ under whatever checkout it runs in, and on 2026-07-27 a full-suite run in
# production deleted the live config-overrides.json, rewrote .env 600->644, and fired real
# break-glass Telegram alerts. So a separate checkout is REQUIRED.
#
# But the obvious separate checkout is the wrong one. A worktree under /tmp makes 7 test files
# SKIP -- the hook-registration guard correctly refuses /tmp-rooted script paths, so those suites
# cannot assert what they exist to assert (see src/__tests__/helpers/repo-location.ts; a "14 failing
# tests" baseline was once tracked as a defect when 13 were purely this artifact).
#
# Every agent was rediscovering both facts and hand-rolling a temp worktree. This script encodes the
# answer once: ONE durable, non-/tmp worktree, reused across runs and agents.
#
# Usage:
#   store/fleet-test.sh                     # sync to the live install's HEAD, run the whole suite
#   store/fleet-test.sh src/__tests__/x.ts  # ...run only these paths (any vitest args pass through)
#   store/fleet-test.sh --ref <sha|branch>  # test a specific commit instead of HEAD
#   store/fleet-test.sh --path              # print the worktree path and exit (for scripting)
#   store/fleet-test.sh --lock-path         # print the RESOLVED lock path and exit (for scripting)
#   store/fleet-test.sh --cpu-slot-path     # print the RESOLVED shared CPU-slot prefix and exit
#   store/fleet-test.sh --cache-key         # print the result-cache key for the current ref and exit
#   store/fleet-test.sh --cache-dir         # print the result-cache directory and exit
#   store/fleet-test.sh --cache-lookup      # print HIT/MISS for the result cache and exit
#   FLEET_TEST_NO_CACHE=1 store/fleet-test.sh  # force a fresh full run even if a cached result exists
#
# Exit: the vitest exit code | 2 bad usage | 3 setup failed
set -uo pipefail

# ROOT-INVOCATION MARKER (card 39f52399): FLEET_TEST_CALLER_AGENT is an exported env var, so a
# NESTED invocation of this very script (e.g. a test file that shells out to fleet-test.sh to
# test ITS OWN locking/priority/queueing behavior, as fleet-test-relative-tree-is-root.test.ts and
# several siblings do) inherits it from the real run's shell and would otherwise fire its own
# bogus completion notification. Measured: 48 self-messages backend3->backend3 in one window
# while backend3's one real run was still going (card description); reproduced live 2026-12-11
# during card 40cfee40's own verification run (10+ stray backend->backend PASS/FAIL messages,
# several pointing at empty "(no test run output...)" placeholder logs, one claiming an unrelated
# 814-test full-suite result that cannot belong to the single-file run that produced it).
# FLEET_TEST_ROOT_PID names the ONE process allowed to notify: set to $$ only if not already
# inherited, so the outermost invocation's own $$ matches it, while every nested invocation
# inherits the OUTER pid (never its own) and fails the match at notify time below.
FLEET_TEST_ROOT_PID="${FLEET_TEST_ROOT_PID:-$$}"
export FLEET_TEST_ROOT_PID

# SANDBOX OPT-IN (card fd074adc, F1 of onfejlesztes/2026-11-26.md item 1): FLEET_TEST_SANDBOX=1
# re-execs this entire run inside store/fleet-test-sandbox.sh (bwrap, live clone read-only except
# the handful of paths this script itself writes). Unset/0 = unsandboxed, today's behavior,
# unchanged. The marker env var below prevents the re-exec'd copy from wrapping itself again.
# NOT COVERED (CYBERED NO-GO 43073, N-2): this trigger lives INSIDE this file, so a MODIFIED COPY
# of fleet-test.sh (the exact 15:12-incident shape) can simply delete these lines and run
# unsandboxed -- measured live, confirmed. The sandbox protects a run of the TRUSTED script; it is
# not yet a backstop against a modified copy, and no card/REVIEW/DECISIONS text claims otherwise.
if [ "${FLEET_TEST_SANDBOX:-0}" != "0" ] && [ -z "${_FLEET_TEST_SANDBOXED:-}" ]; then
  exec "$(dirname "${BASH_SOURCE[0]}")/fleet-test-sandbox.sh" "${BASH_SOURCE[0]}" "$@"
fi

# >>> ROOT_GUARD_BLOCK_START (card e6df15da C1 behavior test extracts between these two markers)
ROOT="/home/neon/marveen"
TEST_TREE="${FLEET_TEST_TREE:-/home/neon/marveen-test}"
# Normalize FLEET_TEST_TREE to an absolute path, relative to the CALLER's cwd, before anything below
# compares or uses it (card e6df15da, RedHat C1 on top of WhiteHat's N1 above). Without this, a
# RELATIVE value (".", "./", "sub/..") passes the `-ef` check below because it is not yet $ROOT from
# the caller's cwd -- but every later `git -C "$TEST_TREE"` call, including the destructive
# reset/clean/checkout trio, runs AFTER `cd "$ROOT"` further down, where "." (etc.) now DOES mean
# $ROOT. Measured: FLEET_TEST_TREE=. run from another directory reset --hard + clean -fdq +
# checkout --detach'd the live install, losing an uncommitted edit and an untracked file and
# detaching HEAD -- exactly the damage N1 exists to prevent, reached through a relative path
# instead of an absolute one. Resolving against $PWD here (before any `cd`) is enough: it does not
# need to exist or be canonical (no `..`/symlink resolution) for the `-ef` comparison below or the
# later `git -C` calls to behave correctly.
case "$TEST_TREE" in
  /*) : ;;
  *) TEST_TREE="$PWD/$TEST_TREE" ;;
esac
# How long to queue behind another agent's run before giving up. A full suite with lint-ratchet
# measured ~616s (10.3 min, card b7d8ecc4, QA gate run on ref 3f8918cb0, 2026-11-13) -- the "~40s"
# this comment used to claim was stale; 900s is roughly 1.5 runs deep, not "many". It exists so a
# stuck holder fails loudly instead of hanging.
LOCK_WAIT_SECONDS="${FLEET_TEST_LOCK_WAIT:-900}"
# LAND PRIORITY MUST OUTLAST ONE FULL RUN, NOT JUST OUTRANK IT (card 671a1101). Three lands failed
# today (d9fdc25c 08:36, c4abf913 09:34, f532db2a 10:34) with rc=4: fleet_test_is_head already put
# the land ticket at the front of the queue, but the uniform 900s above still timed it out, because
# 900s is now SHORTER than even one healthy holder's run. A full suite measured 17-28 min
# (1020-1680s) on 2026-12-05, with vitest alone at 1040s (08:03) -- the 616s this file's own
# LOCK_WAIT_SECONDS comment cites is itself stale against that. Being head of the queue only helps
# once the CURRENT holder releases; a verified land ticket just needs to be patient enough to
# outlive the one run it is waiting behind. 2400s (40 min) covers the measured 1680s upper bound
# with ~12 min margin. Overridable like LOCK_WAIT_SECONDS above, for the same reason: this only
# bounds how long THIS run waits, never the ordering relative to other waiters (that is
# fleet_test_is_head's job, not a timeout's).
LOCK_WAIT_SECONDS_LAND="${FLEET_TEST_LOCK_WAIT_LAND:-2400}"
# The serialisation anchor, resolved here so `--lock-path` can print it before anything is locked.
# Deliberately NOT derived from $TEST_TREE -- see the block above the flock call for why. Beside the
# install, never inside a tree: `git clean -fdq` runs in the test tree on every invocation. This is
# the same path the shared tree's lock already used, so a run started before card 2f0c7d24 and a run
# started after it still contend on one file.
LOCK_FILE="${ROOT}-test.lock"

# WAIT/RUN LOGGING (card c5ff36bf). Non-behavioral: this never changes which run goes first or
# how long anything waits, it only records what already happens. The TREE-lock stage below had no
# durable record at all (only a stderr echo, gone the moment the terminal scrolls) -- the CPU-slot
# stage already posts kanban comments, but THIS is the stage callers actually complain about
# (b7d8ecc4, c5ff36bf), so this is the one that needs a log. One line per run, appended once the
# run is over (wait_s + run_s both known by then), plus one line for a run that times out waiting
# and never gets to run at all. Append-only, best-effort (a logging failure must never fail or
# slow down a real test run -- hence `|| true` and redirecting its own errors away).
#
# card 2c49a628: the leading timestamp used to be bare and unlabeled, which a reader (including
# this script's own author, backend3 msg 24448) can misread as the run's START -- it is actually
# the instant this line is WRITTEN, i.e. the run's END (wait_s + run_s are only known then, see
# the comment above). A genuine two-run overlap was "found" purely from that misreading: treating
# an END timestamp as a START made two back-to-back, non-overlapping runs look like they raced.
# Both ends are now named explicitly -- end_ts (when this line was written) and start_ts (derived:
# end_ts - run_s, the instant the flock was actually acquired) -- so a reader computes the true
# window without re-deriving it, and timeout events (which never acquired the lock) report
# start_ts=- rather than a fabricated time.
LOCK_LOG="${FLEET_TEST_LOCK_LOG:-${ROOT}-fleet-test-lock.log}"
fleet_test_log_lock_event() { # $1=event(run|timeout) $2=wait_s $3=run_s(or -) $4=status(or -)
  local scope="full"
  [ "${#ARGS[@]}" -gt 0 ] && scope="scoped:${#ARGS[@]}"
  local end_epoch end_ts start_ts
  end_epoch="$(date -u +%s)"
  end_ts="$(date -u -d "@$end_epoch" +%Y-%m-%dT%H:%M:%SZ)"
  start_ts="-"
  if [ "$1" = run ] && [ "$3" != "-" ]; then
    start_ts="$(date -u -d "@$((end_epoch - $3))" +%Y-%m-%dT%H:%M:%SZ)"
  fi
  printf 'end_ts=%s start_ts=%s pid=%s event=%s rank=%s priority=%s scope=%s ref=%s wait_s=%s run_s=%s status=%s\n' \
    "$end_ts" "$start_ts" "$$" "$1" "${PRIORITY_RANK:--}" "${FLEET_TEST_PRIORITY_AT_LOCK:-${FLEET_TEST_PRIORITY:--}}" \
    "$scope" "${REF:--}" "$2" "${3:--}" "${4:--}" \
    >>"$LOCK_LOG" 2>/dev/null || true
}

# FINISH NOTIFICATION (card c4590365, Peti 13835): replaces a caller having to poll (tail/sleep/
# repeated status checks) a backgrounded run -- measured ~2,400 such Bash calls/day fleet-wide,
# each re-reading a full context just to look at a running fleet-test. Opt-in via
# FLEET_TEST_CALLER_AGENT (the agent that started this run, same idea as the X-Agent-Id header
# used elsewhere for self-identification) -- NOT every one of those 2,400 calls, only the ones a
# caller explicitly asks to be notified about, so this does not itself become a new source of
# constant traffic. Best-effort: a notification failure must never change $status or crash the
# run it is reporting on.
#
# The run's own log ($run_log, set further down) is a `mktemp` file removed on EXIT -- a path to
# it would dangle the instant this script exits. This copies it into a durable, caller-visible
# location FIRST, and only when a notification was actually requested (so the ~2,400 un-notified
# calls/day do not also start writing log files nobody asked for).
# Card 8ab5eef3: defense in depth. If this script is launched from an agent's own tmux pane,
# $TMUX/$TMUX_PANE are set on this process and inherited by every vitest worker. A test that
# means to isolate itself against a private tmux server (its own TMUX_TMPDIR) but forgets to also
# clear $TMUX gets silently redirected to the LIVE server instead -- tmux resolves the target
# server from $TMUX first, TMUX_TMPDIR only when $TMUX is unset. Unsetting here closes that for
# every test file at once; the real fix (clearing/restoring $TMUX around each private-server test)
# still belongs in the test file itself.
unset TMUX TMUX_PANE

FLEET_TEST_LOG_DIR="${FLEET_TEST_LOG_DIR:-${ROOT}-fleet-test-logs}"
# card a5c827ca: exported (not just a local shell var) so a test file running inside the vitest
# child process can read it too and persist its own failure evidence (ps snapshot, state files) the
# moment a full-suite-only flake fires, in the same directory the finish-notification copy uses.
export FLEET_TEST_LOG_DIR
# Builds the posted "summary" line(s) WITHOUT ever relaying raw log text (CYBERSEC NO-GO 34583 /
# QA2 FAIL 34598 F1, card c4590365): the run's log is written by the test files under test, so an
# attacker-controlled test can print anything after a real "Tests ... passed" line and have it
# relayed verbatim into a message that looks self-sent by the gate/caller agent (indirect
# prompt-injection relay -- proven live with a planted "NOTE TO GATE AGENT: ..." tail). The fix is
# NOT a filter (filters miss shapes); it only ever emits digits and a fixed, closed vocabulary of
# words it chose itself -- nothing from the log's own characters ever reaches the output.
# SUMMARY_CHAR_CAP: MikroB Fix-Direction 34623 (correcting 34621's "bounded by construction" --
# CYBERED measured 1.4 MB / 3 MB summaries on 8ceff051a, LOW-1 in GO 34622: a log line like
# "Tests  " followed by hundreds of thousands of repeated digit/word tokens still produces a
# multi-MB string, since the closed-vocabulary fix bounds WHICH characters survive, not HOW MANY).
# A multi-MB self-addressed message would flood the receiving agent's own context. Fail-closed to
# the literal fallback string (never a truncated fragment, which could still carry an exploitably
# long run of the same token) whenever the summary is empty OR over the cap.
SUMMARY_CHAR_CAP=300
fleet_test_safe_summary() { # $1=log_path
  local log="$1"
  python3 -c '
import re, sys
CAP = int(sys.argv[2])
FALLBACK = "summary unavailable, see log"
log = sys.argv[1]
try:
    with open(log, "r", errors="replace") as f:
        text = f.read()
except OSError:
    print(FALLBACK)
    sys.exit(0)
out = []
for label in ("Test Files", "Tests"):
    matches = re.findall(r"^[ \t]*" + re.escape(label) + r"[ \t]+(.*)$", text, re.MULTILINE)
    if not matches:
        continue
    # only the LAST such line (vitest reprints on watch/retry); only digits/known words survive --
    # never the matched text itself, so no injected character can ride along regardless of position.
    tokens = re.findall(r"[0-9]+|passed|failed|skipped|todo", matches[-1])
    if tokens:
        out.append(label + "  " + " ".join(tokens))
summary = "\n".join(out)
print(summary if summary and len(summary) <= CAP else FALLBACK)
' "$log" "$SUMMARY_CHAR_CAP"
}

# Card 2f282a31: persistence to FLEET_TEST_LOG_DIR has ALWAYS been a side effect of
# fleet_test_notify_finish below, which only runs when FLEET_TEST_CALLER_AGENT is set -- an
# explicit, agent-initiated self-check opt-in (see its own call site in fleet_test_on_exit).
# marveen-land.sh's land calls NEVER set that var, so a land run's own FAILURE was never durably
# recoverable: measured live, the newest file in $FLEET_TEST_LOG_DIR was from 07:07 this morning,
# and three subsequent land runs (one red, on mopsion-suite-run.selftest.sh) left nothing behind,
# because land was the ONLY caller running fleet-test.sh in that window (every other agent was
# told to hold off, land-queue priority) and land never opts into the notify path. This closes
# that gap WITHOUT touching the notify/messaging mechanism at all (no HTTP call, no dashboard
# token needed, so it cannot be affected by a missing/unreadable token either): any FAILING run
# persists its log here regardless of FLEET_TEST_CALLER_AGENT, with bounded retention (oldest
# pruned beyond FLEET_TEST_LOG_RETENTION) so an unattended land-only period cannot grow this
# directory without limit. A PASSING, non-opted-in run still persists nothing -- the floor the
# card asked for is failures, and the common case (most land runs are green) should not start
# writing a file nobody asked for on every single one.
FLEET_TEST_LOG_RETENTION="${FLEET_TEST_LOG_RETENTION:-200}"
# NON-INTEGER/ZERO/HUGE GUARD (card 08de93d5, CYBERSEC F-8 on 2f282a31 round-1 comment 39552): this
# value feeds fleet_test_prune_log_dir's `tail -n "+$((keep + 1))"` arithmetic unvalidated -- a
# non-integer value throws a bash syntax error and aborts pruning (and, upstream of it, the
# failing-run persist path) instead of falling back to the documented default; 0 would mean "keep
# nothing", pruning every one of our own logs on the very next run instead of bounding growth; an
# unbounded/huge value defeats the point of a retention cap. Reject anything outside a sane,
# positive, bounded range (1..99999) -- same shape as every other integer env-var guard in this
# fleet (offload-dispatch.sh's OFFLOAD_* guards: bare positive digits only, capped well under
# bash's 64-bit arithmetic range).
if ! [[ "$FLEET_TEST_LOG_RETENTION" =~ ^[1-9][0-9]{0,4}$ ]]; then
  printf -v retention_val_q '%q' "$FLEET_TEST_LOG_RETENTION"
  echo "fleet-test: FLEET_TEST_LOG_RETENTION=$retention_val_q is not a sane positive integer -- falling back to the documented default (200)" >&2
  FLEET_TEST_LOG_RETENTION=200
fi
# Matches ONLY the filenames this script itself writes into FLEET_TEST_LOG_DIR -- the
# fleet_test_persist_failure_log "<ts>-<pid>-failure.log" shape and the fleet_test_notify_finish
# "<ts>-<pid>.log" shape. CYBERSEC F-1 (card 2f282a31, QA PASS 39543 + CYBERSEC GO 39544 delta):
# the pruning used to count over the WHOLE shared directory, so the first red land after this
# card could delete unrelated evidence another test deliberately persisted there (measured:
# channel-poller-reap-failure-...-pane-parent-not-stopped.json, card a5c827ca). Pruning must only
# ever touch files matching this pattern, never anything else a sibling test wrote into the same
# shared directory.
FLEET_TEST_OWN_LOG_RE='^[0-9]{8}T[0-9]{6}Z-[0-9]+(-failure)?\.log$'
fleet_test_prune_log_dir() { # $1=dir $2=keep (newest N of OUR OWN logs survive, by mtime)
  local dir="$1" keep="$2" f
  [ -d "$dir" ] || return 0
  local -a own old
  mapfile -t own < <(ls -1t "$dir" 2>/dev/null | grep -E "$FLEET_TEST_OWN_LOG_RE")
  mapfile -t old < <(printf '%s\n' "${own[@]:-}" | tail -n "+$((keep + 1))")
  for f in "${old[@]:-}"; do
    [ -n "$f" ] && rm -f "${dir:?}/$f" 2>/dev/null
  done
}

# SECRET REDACTION ON PERSISTED LOGS (card 08de93d5, CYBERSEC F-3 on 2f282a31 round-1 comment
# 39544/39552): neither this function nor fleet_test_notify_finish below redacted anything --
# both just cp'd the tee'd run log verbatim, and CYBERSEC's planted-GitHub-token probe landed in
# the persisted file unchanged. Same regex set as offload-dispatch.sh's freellm err_redacted
# (duplicated on purpose, not imported -- no shared bash-module mechanism exists here, same
# reasoning as that function's own header comment about store/secret-shape-scan.py), minus that
# function's line-collapse-and-300-char-truncate step, which is specific to its short stderr
# diagnostic use and would destroy a full multi-line log here.
fleet_test_redact_log() { # $1=src $2=dest -- writes a secret-redacted copy of $1 to $2
  local src="$1" dest="$2" rc
  FLEET_TEST_REDACT_SRC="$src" python3 -I -c '
import os, re
with open(os.environ["FLEET_TEST_REDACT_SRC"], "r", errors="replace") as f:
    text = f.read()
text = re.sub(r"(?i)\bBearer\s+\S+", "Bearer [REDACTED]", text)
text = re.sub(r"(?i)\b([a-z][a-z0-9+.-]*://)[^\s/@]+:[^\s/@]+@", r"\1[REDACTED]@", text)
text = re.sub(r"(?i)\b(api[_-]?key|token|secret|passwd|password|auth)\s*[:=]\s*\S+", r"\1=[REDACTED]", text)
text = re.sub(r"\b[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){2,}\b", "[REDACTED]", text)
text = re.sub(r"\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|AROA|APKA|A3T)[0-9A-Z]{16}\b", "[REDACTED]", text)
text = re.sub(r"\bxox[baprs]-[0-9A-Za-z-]{10,}", "[REDACTED]", text)
text = re.sub(r"[A-Za-z0-9_-]{32,}", "[REDACTED]", text)
print(text, end="")
' > "$dest" 2>/dev/null
  rc=$?
  # python3 -I writing via shell redirection does not inherit the source's restrictive mode the
  # way `cp` did (CYBERSEC OBSERVATION: mode 600 under umask 022) -- set it explicitly so this
  # switch does not loosen permissions on files that may still carry an unredacted secret shape.
  chmod 600 "$dest" 2>/dev/null
  return "$rc"
}

fleet_test_persist_failure_log() { # $1=status $2=run_log_path
  local st="$1" src_log="$2"
  [ "$st" -ne 0 ] || return 0
  [ -n "$src_log" ] && [ -r "$src_log" ] || return 0
  mkdir -p "$FLEET_TEST_LOG_DIR" 2>/dev/null || return 0
  local dest_log="$FLEET_TEST_LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$$-failure.log"
  fleet_test_redact_log "$src_log" "$dest_log" || return 0
  fleet_test_prune_log_dir "$FLEET_TEST_LOG_DIR" "$FLEET_TEST_LOG_RETENTION"
}

fleet_test_notify_finish() { # $1=caller_agent $2=status $3=run_log_path
  local caller="$1" st="$2" src_log="$3" tok="${FLEET_TEST_NOTIFY_TOKEN_FILE:-$ROOT/store/.dashboard-token}"
  [ -r "$tok" ] || return 0
  mkdir -p "$FLEET_TEST_LOG_DIR" 2>/dev/null || return 0
  local dest_log="$FLEET_TEST_LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
  fleet_test_redact_log "$src_log" "$dest_log" || return 0
  local verdict="PASS"; [ "$st" -eq 0 ] || verdict="FAIL"
  local summary
  summary="$(fleet_test_safe_summary "$dest_log")"
  # "from": caller, not "system" -- the dashboard rejects "system" as a sender over this
  # Bearer-token HTTP API with 403 "from is reserved for in-process system senders" (that value
  # is reserved for writers inside the dashboard process itself; curl is never one). A self
  # addressed message (from==to==caller) is accepted and is exactly what the caller needs: a
  # "your run finished" ping to itself. Measured live (card c4590365 smoke test, 2026-11-20):
  # every "from":"system" call this function made silently 403'd, so the feature this exists to
  # provide had never actually fired.
  # BODY_CHAR_CAP: second, defense-in-depth cap on the WHOLE message body (MikroB Fix-Direction
  # 34623 point (a)), independent of the summary's own cap above -- so a future caller/path change
  # that feeds something unbounded into any other field here (verdict, exit code, dest_log path)
  # still cannot produce a multi-MB self-addressed message.
  python3 -c '
import json, sys
BODY_CAP = 2000
content = ("[fleet-test.sh] " + sys.argv[2] + " (exit " + sys.argv[3] + ")\n" +
           sys.argv[4] + "\nLog: " + sys.argv[5])
if len(content) > BODY_CAP:
    content = content[:BODY_CAP] + "... [truncated, see log]"
print(json.dumps({"from": sys.argv[1], "to": sys.argv[1], "content": content}))
' "$caller" "$verdict" "$st" "$summary" "$dest_log" \
    | curl -fsS -m 15 -o /dev/null \
        -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$tok")") -H 'Content-Type: application/json' \
        -X POST "http://127.0.0.1:${WEB_PORT:-3420}/api/messages" --data-binary @- 2>/dev/null
  # Header via process substitution, not a mktemp file (card 0aba66b8): stdin is already the
  # python3|curl pipe carrying the message body (--data-binary @-), so the stdin header pattern
  # used elsewhere for this fix can't apply here -- but <(...) opens its own pipe fd (/dev/fd/N),
  # never a disk path, so there is still nothing a killed script could leave behind on disk.
}

# PRIORITY LANE FOR LANDS (card b7d8ecc4). marveen-land.sh holds its own exclusive develop-push
# lock for the ENTIRE duration of this script's run (merge -> fleet-test -> push), so every minute
# a land's fleet-test call sits in a plain FIFO queue is a minute EVERY OTHER land is blocked too,
# even though they have nothing to do with this call. Measured 2026-11-13: 0 landings in 90 min
# while 7+ land runs queued behind a mix of land and non-land (gate/targeted) fleet-test calls.
# marveen-land.sh sets FLEET_TEST_PRIORITY=land (exported once in land_one, inherited by every
# fleet-test.sh child it runs); every other caller is "normal" by default.
#
# ROUND 2 (Cybersec NO-GO 30007 on round 1, N1): round 1 only ordered the TREE mutex, but with
# CPU_SLOTS=2 almost no run ever reaches the tree stage with more than one other waiter -- real
# multi-way queueing happens at the CPU-SLOT stage (acquire_cpu_slot below), which round 1 left
# unordered. Both stages now go through the same ticket queue (fleet_test_take_ticket/is_head
# below), each with its own ticket_dir, so whichever stage actually has waiters gets ordered. N3
# fix: every caller takes a ticket and waits for fleet_test_is_head, even when the resource looks
# free -- round 1's "try flock -n first, only queue on failure" let a fresh arrival barge past an
# already-queued higher-priority ticket in the race window between release and the queued
# waiter's next poll. N4 fix: FLEET_TEST_AGING_S bounds how long a normal run can be starved by a
# continuous stream of land arrivals (see fleet_test_is_head).
TREE_TICKET_DIR="${LOCK_FILE}.tickets"
# NOT overridable by the caller's env (CYBERSEC NO-GO 39208, F-2): a bare env knob here would let
# any waiter set FLEET_TEST_AGING_S=0 and have its OWN rank-1 ticket promoted to rank 0 on its
# very first poll, jumping the queue ahead of every genuine land ticket without ever having to
# impersonate marveen-land.sh at all. A constant, like LOCK_WAIT_SECONDS is NOT (that one bounds
# how long *this run itself* waits, which is safe to let a caller shorten -- this one decides
# ordering relative to OTHER waiters, which is not).
FLEET_TEST_AGING_S=180
# A function, not an inline case, so the selftest can extract and exercise the REAL mapping
# instead of hand-setting PRIORITY_RANK and skipping it.
fleet_test_resolve_priority_rank() {
  case "$1" in
    land) echo 0 ;;
    *) echo 1 ;;
  esac
}
FLEET_TEST_PRIORITY="${FLEET_TEST_PRIORITY:-normal}"
[ "$FLEET_TEST_PRIORITY" = land ] || FLEET_TEST_PRIORITY=normal

# HARDENING (card e99c3dc1, MikroB msg 25163): FLEET_TEST_PRIORITY=land above is SELF-REPORTED --
# a bare env var any caller can export to jump the land lane. Before honouring a land claim,
# verify it against the actual holder of marveen-land.sh's own develop-push lock. The fd lives on
# marveen-land.sh's own long-lived process, never on fleet-test.sh's immediate parent: that
# parent is run_fg_killable's subshell, which deliberately closes ITS copy of the fd before
# exec'ing this script (card 81c6fbb5 Q3) -- so the walk below has to go past the first ancestor.
# Fails CLOSED on any incomplete check (missing /proc, unreadable file, no match within the
# bounded depth): falls back to normal priority, never land.
#
# NOT overridable by the caller's env (CYBERSEC NO-GO 39208, F-1, 3/3 probes): the first version
# of this line read MARVEEN_LAND_DEVELOP_LOCK_FILE, the SAME env var marveen-land.sh itself reads
# for where IT locks -- but any fleet-test.sh caller can set that var too, point it at a lock file
# of their own choosing, flock it themselves, and put "marveen-land.sh" in their own argv (`exec
# -a`, `bash -c ... "$0"`, or just naming it in a later arg) to satisfy every check below against
# a lock nobody else ever contends on. The canonical path is the ONE thing a caller cannot choose:
# it is always this script's own $ROOT, which is hardcoded above, never derived from the
# environment. fleet_test_verify_land_priority still takes the lock file as a plain argument, so
# a test can call it directly with its own throwaway path -- only THIS call site, the one real
# runs actually go through, is pinned to the canonical constant.
FLEET_TEST_LAND_LOCK_FILE="${ROOT}/store/.marveen-land-develop.lock"
FLEET_TEST_PRIORITY_ANCESTOR_DEPTH="${FLEET_TEST_PRIORITY_ANCESTOR_DEPTH:-10}"

fleet_test_ppid() { # $1 = pid; echoes PPID or returns 1
  local pid="$1" stat_line rest
  stat_line="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
  [ -n "$stat_line" ] || return 1
  rest="${stat_line##*) }"
  set -- $rest
  [ "$#" -ge 2 ] || return 1
  echo "$2"
}

fleet_test_pid_cmdline_is_marveen_land() { # $1 = pid
  local pid="$1" cmdline
  [ -r "/proc/$pid/cmdline" ] || return 1
  cmdline="$(tr '\0' '\n' <"/proc/$pid/cmdline" 2>/dev/null)" || return 1
  printf '%s\n' "$cmdline" | grep -qF 'marveen-land.sh'
}

# (a) an open fd on the lock file's inode AND (b) an ACTUAL flock held on THAT fd -- an open fd
# alone proves nothing, since any process can open a world-readable file (MikroB msg 25163's
# tightening over the original plan). Checked via /proc/<pid>/fdinfo/<fd>'s own "lock:" line, NOT
# the machine-wide /proc/locks listing: measured directly (card e99c3dc1) that /proc/locks does
# not reliably list a live flock() hold on this platform -- a bash `exec {fd}>>f; flock "$fd"`
# that a second process's `flock -n` correctly blocked on, and `fuser -v` correctly reported, was
# simply ABSENT from /proc/locks the whole time. /proc/<pid>/fdinfo/<fd>, which reports the exact
# fd's own lock state straight from the kernel, showed it correctly in the same measurement, with
# no "lock:" line at all when the fd was merely open and unlocked (negative control, also
# measured). Per-fd is also structurally tighter than the global listing would have been: it
# cannot be confused by some OTHER process's unrelated lock on the same inode.
fleet_test_pid_holds_lock_inode() { # $1 = pid, $2 = target inode
  local pid="$1" inode="$2" fd fd_inode fd_num fdinfo lock_line
  [ -d "/proc/$pid/fd" ] || return 1
  for fd in "/proc/$pid/fd"/*; do
    [ -e "$fd" ] || continue
    fd_inode="$(stat -L -c '%i' "$fd" 2>/dev/null)" || continue
    [ "$fd_inode" = "$inode" ] || continue
    fd_num="$(basename "$fd")"
    fdinfo="/proc/$pid/fdinfo/$fd_num"
    [ -r "$fdinfo" ] || continue
    lock_line="$(grep '^lock:' "$fdinfo" 2>/dev/null)" || continue
    case "$lock_line" in
      *FLOCK*WRITE*) return 0 ;;
    esac
  done
  return 1
}

# Card 0589b2d6: a lock-timeout die message used to tell the reader to run `fuser -v` by hand --
# this runs it FOR them and folds the holder's own argv (pid + agent/card/ref, whatever the
# holder's command line names) into the refusal itself, so marveen-land.sh's caller and anyone
# reading the land notice sees who to go look at without a separate manual step. Best-effort: if
# fuser is missing or the holder's /proc entry is already gone by the time this runs, says so
# instead of failing the die path over a diagnostic.
fleet_test_describe_lock_holder() { # $1 = lock file path
  local lock_file="$1" fuser_out pid cmdline lines=""
  command -v fuser >/dev/null 2>&1 || { echo "(fuser not available to identify the holder)"; return 0; }
  fuser_out="$(fuser -v "$lock_file" 2>&1)"
  for pid in $(printf '%s\n' "$fuser_out" | grep -oE '[0-9]+' | sort -u); do
    [ -r "/proc/$pid/cmdline" ] || continue
    cmdline="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null)"
    [ -n "$cmdline" ] || continue
    lines="${lines}pid=$pid cmd=${cmdline}
"
  done
  if [ -n "$lines" ]; then
    printf '%s' "$lines"
  else
    echo "(holder pid(s) from fuser already gone or unreadable: $fuser_out)"
  fi
}

# Walks the ancestor PID chain (bounded) looking for the one that actually holds the develop
# lock AND is marveen-land.sh itself (not merely something that happens to have the file open).
fleet_test_verify_land_priority() { # $1 = lock file path
  local lock_file="$1" inode pid ppid depth=0
  [ -e "$lock_file" ] || return 1
  inode="$(stat -c '%i' "$lock_file" 2>/dev/null)" || return 1
  [ -n "$inode" ] || return 1
  pid=$$
  while [ "$depth" -lt "$FLEET_TEST_PRIORITY_ANCESTOR_DEPTH" ]; do
    ppid="$(fleet_test_ppid "$pid")" || return 1
    case "$ppid" in
      ''|*[!0-9]*) return 1 ;;
    esac
    [ "$ppid" -gt 1 ] || return 1
    pid="$ppid"
    depth=$((depth + 1))
    if fleet_test_pid_holds_lock_inode "$pid" "$inode" && fleet_test_pid_cmdline_is_marveen_land "$pid"; then
      return 0
    fi
  done
  return 1
}

# >>> LOCK_WAIT_RESOLUTION_BLOCK_START
if [ "$FLEET_TEST_PRIORITY" = land ] && ! fleet_test_verify_land_priority "$FLEET_TEST_LAND_LOCK_FILE"; then
  FLEET_TEST_PRIORITY=normal
fi
PRIORITY_RANK="$(fleet_test_resolve_priority_rank "$FLEET_TEST_PRIORITY")"
# Applied only AFTER verification above, never from the self-reported value alone (card 671a1101):
# a longer wait is harmless to grant to a genuine land run, but granting it on the bare env var
# would be the exact same self-reported-priority hole e99c3dc1 closed for ordering, just reopened
# for the timeout instead.
[ "$FLEET_TEST_PRIORITY" = land ] && LOCK_WAIT_SECONDS="$LOCK_WAIT_SECONDS_LAND"
# <<< LOCK_WAIT_RESOLUTION_BLOCK_END

# RUN-SCOPED TMPDIR ON THE MAIN DISK, NOT THE SHARED /tmp TMPFS (card a4a6a5e5). Node's
# os.tmpdir() (what mkdtempSync(tmpdir(), ...) in test files resolves to) is TMPDIR if set, else
# /tmp -- a fixed-size 12G tmpfs shared by the WHOLE fleet, so every concurrent agent's full suite
# run piles its scratch dirs into the same pool. Measured 2026-10-11 ~21:25: /tmp hit 100%, every
# agent's Bash call failed with ENOSPC, backend3's fleet-test run alone left 282 test files
# failing on "mktemp: No space left". $ROOT's disk (/dev/sdd, 889G avail) has no such ceiling.
# Each run gets its OWN subdirectory (mktemp -d) so concurrent runs on different refs cannot
# collide or race each other's cleanup. This is a short-lived run scratch dir, removed on exit
# regardless of outcome -- NOT the marveen-test-llm-state-* kind, which card 4c5c540c's setup file
# deliberately leaves behind as a post-mortem record and is out of scope here.
FLEET_TEST_TMPDIR_ROOT="${FLEET_TEST_TMPDIR_ROOT:-${ROOT}-tmp}"
mkdir -p "$FLEET_TEST_TMPDIR_ROOT" 2>/dev/null || true
TMPDIR="$(mktemp -d "${FLEET_TEST_TMPDIR_ROOT}/run-XXXXXX" 2>/dev/null || mktemp -d)"
export TMPDIR

# Single EXIT trap for the WHOLE script (WhiteHat F-A, card c4590365, comment 34613): every early
# die() exit (lock/CPU-slot timeout, checkout/npm ci/build failure -- 15+ call sites below) used
# to skip the notify call entirely, which previously only ran at the bottom of a completed vitest
# run. A caller told "wait for the message, do not poll" would then hang forever on the single
# most common non-pass outcome (rc=3). One trap, registered once as early as $TMPDIR exists,
# fires on EVERY exit path with the REAL $? -- $run_log does not exist yet on an early die(), so
# this builds a one-line placeholder log for the notifier instead of skipping notification.
fleet_test_on_exit() {
  local st=$?
  # Notify BEFORE any cleanup below (CYBERED NO-GO 34645, card c4590365): $TMPDIR is exported
  # (so mktemp for the placeholder resolves inside it) and $run_log lives inside it too -- doing
  # the rm -rf first meant mktemp for the placeholder failed silently (no dir to create the file
  # in) and a real run_log was deleted before fleet_test_notify_finish ever read it, so NOTHING
  # was ever posted, on every exit path, pass or die().
  # Card 2f282a31: the placeholder-building logic below used to run ONLY inside the
  # FLEET_TEST_CALLER_AGENT branch, so a caller that never opts into notify (every land) could
  # never reach fleet_test_persist_failure_log either -- widened to "notify OR a failing exit",
  # so a land's own die()-before-run_log-existed case still gets a (placeholder) log persisted.
  if [ -n "${FLEET_TEST_CALLER_AGENT:-}" ] || [ "$st" -ne 0 ]; then
    local notify_log="${run_log:-}" made_placeholder=0
    if [ -z "$notify_log" ] || [ ! -r "$notify_log" ]; then
      notify_log="$(mktemp 2>/dev/null)" || notify_log=""
      if [ -n "$notify_log" ]; then
        made_placeholder=1
        printf '(no test run output -- exited before vitest started or printed anything)\n' > "$notify_log"
      fi
    fi
    if [ -n "${FLEET_TEST_CALLER_AGENT:-}" ] && [ "$$" = "$FLEET_TEST_ROOT_PID" ]; then
      [ -n "$notify_log" ] && fleet_test_notify_finish "$FLEET_TEST_CALLER_AGENT" "$st" "$notify_log"
    else
      [ -n "$notify_log" ] && fleet_test_persist_failure_log "$st" "$notify_log"
    fi
    [ "$made_placeholder" -eq 1 ] && rm -f "$notify_log" 2>/dev/null
  fi
  rm -f "${run_log:-}" 2>/dev/null
  rm -rf "$TMPDIR"
  return 0
}
trap fleet_test_on_exit EXIT
# Without these, a SIGTERM/INT/HUP kill is reported as "PASS (exit 0)" with partial counts: bash's
# $? inside an EXIT trap reflects the status of the last command that ran, not 128+signal, and a
# killed vitest can leave a log with a real-looking (but incomplete) summary line (CYBERED
# NO-GO 34648, card c4590365, comment 34648). Exiting explicitly with the conventional 128+signal
# code from a dedicated handler makes fleet_test_on_exit see the real $? and report FAIL.
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# THE SHARED CPU-CAPACITY POOL (card 492a6d5c, backend3's measurement on card 779cd6a7). This is a
# SEPARATE question from LOCK_FILE above: that lock says "is it safe to touch the tree" (correctness,
# capped at 1); this says "is there room to run" (CPU, capped at CLEANCORE_SUITE_SLOTS). A fleet-test
# run and a CleanCore full-suite run (store/cleancore-suite-run.sh) are independently correct but
# both start one vitest worker per core, so left uncoordinated they still starve each other's CPU into
# false reds. This deliberately reads the exact CLEANCORE_SUITE_* variables cleancore-suite-run.sh
# reads (not same-shaped new ones) and defaults to the exact same lock-file prefix, so the two scripts
# are provably contending on the same files rather than two same-looking pools that quietly drift
# apart. See the acquisition block below (right before the tree lock) for the full reasoning.
# shellcheck source=./env-compat-lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/env-compat-lib.sh"
CPU_SLOTS="$(env_compat_get MIKROB_SUITE_SLOTS CLEANCORE_SUITE_SLOTS 3)"
CPU_LOCK_PREFIX="$(env_compat_get MIKROB_SUITE_LOCK_PREFIX CLEANCORE_SUITE_LOCK_PREFIX "${MARVEEN_MAIN:-/home/neon/marveen}/store/.cleancore-suite-slot")"
CPU_WAIT_MAX_S="$(env_compat_get MIKROB_SUITE_WAIT_MAX_S CLEANCORE_SUITE_WAIT_MAX_S 7200)"
CPU_POLL_S="$(env_compat_get MIKROB_SUITE_POLL_S CLEANCORE_SUITE_POLL_S 20)"
# < the 10-minute stuck threshold, with margin -- same value and same reason as
# mopsion-suite-run.sh's KEEPALIVE_S: the point of the refresh is to move `updated_at` before the
# monitor decides the card is dead, so it has to be shorter than that window, not merely periodic.
CPU_KEEPALIVE_S="$(env_compat_get MIKROB_SUITE_KEEPALIVE_S CLEANCORE_SUITE_KEEPALIVE_S 300)"
# This marveen fleet-test caller's OWN priority ticket queue for the slot stage (card b7d8ecc4
# round 2, N1 fix) -- separate from $CPU_LOCK_PREFIX-N.lock, the actual slot files shared with
# cleancore-suite-run.sh. Only fleet-test.sh callers are ticket-aware; a mopsion/cleancore suite
# run can still take a free slot without a ticket, same cross-script fairness as before this card
# (out of scope -- the measured problem is marveen's own land-vs-gate contention).
SLOT_TICKET_DIR="${CPU_LOCK_PREFIX}.tickets"

die() { echo "fleet-test.sh: $2" >&2; exit "$1"; }

# Priority ticket queue (card b7d8ecc4, fix round 2 after Cybersec NO-GO 30007), modeled on
# marveen-land.sh's own land_lock_take_ticket/land_lock_is_head (card 5d9731cd). Generalised to a
# $ticket_dir parameter (N1 fix): round 1 only gated the TREE mutex, but with CPU_SLOTS=2 almost
# no run ever reaches the tree stage with more than one other waiter -- the real multi-way queue
# forms at the CPU-slot stage. Both stages now use the SAME ticket queue, each with its own
# ticket_dir, so whichever stage actually has waiters gets ordered.
#
# Ticket name "<rank>-<012d seq>.<pid>.<start>": lexicographic sort puts rank 0 (land) tickets
# before ALL rank 1 (normal) tickets, orders same-rank tickets by arrival, and <start> (the pid's
# /proc start-time field) lets the reaper tell a live original owner from a pid recycled by an
# unrelated later process (N2 fix -- round 1's reaper only checked `kill -0`, which a recycled pid
# always passes).
fleet_test_pid_starttime() {
  local pid="$1" stat_line rest
  stat_line="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
  [ -n "$stat_line" ] || return 1
  rest="${stat_line##*) }"
  set -- $rest
  [ "$#" -ge 20 ] || return 1
  echo "${20}"
}

fleet_test_take_ticket() { # $1 = ticket_dir
  local ticket_dir="$1" seq_lock="$1.seq.lock" seq_file="$1.seq"
  mkdir -p "$ticket_dir" 2>/dev/null || return 1
  local seq_fd n ticket start
  exec {seq_fd}>>"$seq_lock" || return 1
  flock "$seq_fd" || { exec {seq_fd}>&-; return 1; }
  n="$(cat "$seq_file" 2>/dev/null || echo 0)"
  n=$((n + 1))
  echo "$n" >"$seq_file"
  start="$(fleet_test_pid_starttime "$$")" || start="unknown"
  printf -v ticket '%d-%012d.%d.%s' "$PRIORITY_RANK" "$n" "$$" "$start"
  if : >"$ticket_dir/$ticket"; then
    { exec {seq_fd}>&-; } 2>/dev/null
    echo "$ticket_dir/$ticket"
  else
    { exec {seq_fd}>&-; } 2>/dev/null
    return 1
  fi
}

# Reaps a ticket when: the pid part is not a positive integer or is not alive (kill -0 fails,
# the original crash case), OR the pid IS alive but its recorded start time no longer matches the
# live process's current start time -- the pid was recycled by an unrelated later process and the
# ticket's original owner is long gone (N2 fix; same check marveen-land.sh's own reaper uses).
# True if ANY ticket currently in ticket_dir is rank 0 (land) -- used only to word a timeout
# message (card e99c3dc1, point 2), never to change ordering (fleet_test_is_head owns that).
fleet_test_any_land_ticket_pending() { # $1 = ticket_dir
  local ticket_dir="$1" f base
  for f in "$ticket_dir"/*; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    case "$base" in
      0-*) return 0 ;;
    esac
  done
  return 1
}

fleet_test_reap_stale_tickets() { # $1 = ticket_dir
  local ticket_dir="$1" f base pid recorded_start live_start
  for f in "$ticket_dir"/*; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    pid="${base#*.}"; pid="${pid%%.*}"
    case "$pid" in
      ''|*[!0-9]*) rm -f "$f" 2>/dev/null; continue ;;
    esac
    if [ "$((10#$pid))" -le 0 ]; then rm -f "$f" 2>/dev/null; continue; fi
    if ! kill -0 "$pid" 2>/dev/null; then rm -f "$f" 2>/dev/null; continue; fi
    recorded_start="${base##*.}"
    [ "$recorded_start" = "unknown" ] && continue
    live_start="$(fleet_test_pid_starttime "$pid")" || live_start=""
    if [ -n "$live_start" ] && [ "$live_start" != "$recorded_start" ]; then
      rm -f "$f" 2>/dev/null
    fi
  done
}

# True only if $2 (this waiter's own ticket path, in ticket_dir $1) is the EFFECTIVE head of the
# live queue. The effective key is not just the filename: any rank-1 (normal) ticket older than
# FLEET_TEST_AGING_S is promoted to rank 0 for ordering purposes ONLY (the file itself is never
# renamed, so the caller's own ticket path stays valid across calls) -- N4 fix, bounds how long a
# normal run can be starved by a continuous stream of land arrivals: once it has waited
# FLEET_TEST_AGING_S, it ties with -- and by earlier seq, wins against -- any land that arrives
# after it. Reaps stale tickets first so a crashed head does not block the queue forever.
fleet_test_is_head() { # $1 = ticket_dir, $2 = my ticket path
  local ticket_dir="$1" my_ticket="$2" f base rank rest mtime now eff best best_f
  fleet_test_reap_stale_tickets "$ticket_dir"
  now="$(date +%s)"
  best=""; best_f=""
  for f in "$ticket_dir"/*; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    rank="${base%%-*}"
    rest="${base#*-}"
    mtime="$(stat -c %Y "$f" 2>/dev/null)" || mtime="$now"
    if [ "$rank" = "1" ] && [ $((now - mtime)) -ge "$FLEET_TEST_AGING_S" ]; then
      eff="0-$rest"
    else
      eff="$rank-$rest"
    fi
    if [ -z "$best" ] || [[ "$eff" < "$best" ]]; then
      best="$eff"; best_f="$f"
    fi
  done
  [ -n "$best_f" ] && [ "$best_f" = "$my_ticket" ]
}

# root_node_modules_is_stale (card d1641163, source: e6df15da RedHat N3; extracted into
# store/node-modules-stale-check.py by card 508153a9 so update.sh's npm-ci decision can share the
# EXACT same check -- see that file's docstring for the full reasoning and the F1/F2 fixes it
# carries). The npm-ci-vs-symlink decision below only ever compared $TEST_TREE's package-lock.json
# against $ROOT's -- two lockfiles being byte-identical says nothing about whether $ROOT/node_modules
# itself still matches what $ROOT's OWN lockfile declares. sync_live_install() (store/marveen-land.sh)
# fast-forwards $ROOT's SOURCE on every landing but deliberately never runs npm ci there (same
# unattended-install risk this script itself avoids against $ROOT) -- so after a dependency-bump
# lands, $ROOT/package-lock.json can move while $ROOT/node_modules stays on the old packages until
# someone runs `npm ci` by hand. Measured live: lock declared vitest ^5.0.3, $ROOT/node_modules had
# 2.1.9 installed. True (rc 0) means stale: the symlink branch must not trust $ROOT/node_modules
# as-is, and should fall through to the real-`npm-ci`-in-$TEST_TREE branch instead.
root_node_modules_is_stale() {
  python3 "${NODE_MODULES_STALE_CHECK_PY:-$(dirname "${BASH_SOURCE[0]}")/node-modules-stale-check.py}" "$ROOT"
  local rc=$?
  # Fail-closed (card 6070f801, WhiteHat F1): exit 1 is the ONLY confirmed-fresh signal the checker
  # gives. Any other code -- 0 (confirmed stale), 127 (python3 itself missing), or an uncaught crash
  # the checker did not already fail-close itself -- must be treated as stale here too.
  [ "$rc" -ne 1 ]
}

# INCOMPLETE RUN detection (card 85823628, extracted into a function for card d54d5de6 so it has a
# dedicated automated test -- see store/fleet-test-incomplete-run.selftest.sh, which sources this
# exact function body verbatim out of this file rather than re-implementing the logic). True (rc 0)
# when a run was killed before vitest printed its own verdict: no "Test Files ... passed/failed" or
# "Tests ... passed/failed" line anywhere in the log, regardless of what the exit status says. A
# nonzero status alone is not enough -- see the birpc-flake branch right after the call site, which
# is nonzero WITH a summary and is deliberately NOT incomplete.
is_incomplete_run() { # $1=exit status $2=log file path
  local status="$1" log="$2"
  [ "$status" -ne 0 ] && ! grep -qE '(Test Files|Tests)[[:space:]]+[0-9]+ (passed|failed)' "$log"
}

case "$TEST_TREE" in
  /tmp/*|/var/folders/*|/private/var/folders/*)
    die 2 "FLEET_TEST_TREE points under a temp dir ($TEST_TREE). That is exactly the case this script exists to avoid: 7 suites would silently SKIP there." ;;
esac

# FLEET_TEST_TREE == $ROOT (the live install) must be refused HERE, before the reset/clean/
# checkout block below ever runs (card 5d365589 WhiteHat N1). Measured on a scratch copy: with
# FLEET_TEST_TREE=$ROOT, `git reset --hard` + `git clean -fdq` + `git checkout --detach` all ran
# on the live clone BEFORE the later "$TEST_TREE contains a LIVE marker" belt-and-braces check
# (that one only exists inside the symlink block, far downstream) ever got a chance to refuse --
# uncommitted tracked changes were reverted, an untracked file was deleted, and HEAD went
# detached. `-ef` compares inodes, so it still catches the live install even through a symlink.
[ "$TEST_TREE" -ef "$ROOT" ] \
  && die 2 "FLEET_TEST_TREE ($TEST_TREE) IS the live install ($ROOT) -- refusing before the reset/clean/checkout below would run against it. Point FLEET_TEST_TREE at a disposable worktree instead."
# <<< ROOT_GUARD_BLOCK_END

# RESULT CACHE (card d9fdc25c, parent dd1cd810): QA, CYBERSEC and CYBERED each run the full suite
# on the SAME sha -- fleet-test.sh has no memory, so the full ~10min+lint run happens 3x for a
# single unmodified tree. Pure functions only here, so a selftest can source+call them directly
# (same convention as is_incomplete_run() above, store/fleet-test-incomplete-run.selftest.sh) --
# the stateful lookup/store around the real vitest invocation lives near that call site further
# down, where $TARGET/$run_log/$status already exist.
#
# GATE EVIDENCE NEVER COMES FROM THE CACHE (MikroB decision, Fix-Direction 42247 point 4, on
# CYBERSEC NO-GO 42245). Every gate run -- QA/CYBERSEC/CYBERED seats, gate-worktree runs, and
# marveen-land.sh's own landing path -- sets FLEET_TEST_NO_CACHE=1 and never reads or writes an
# entry (see land_one()/land_batch() in marveen-land.sh, and store/fleet-test-no-cache-on-land.
# selftest.sh which pins this). The cache exists ONLY for an author iterating on their own branch
# between real gate runs; a verdict must always be backed by a fresh run, never a stored one. A
# cache HIT therefore prints a one-line "CACHED RESULT, not gate evidence" banner below, so a
# human or agent reading the console output cannot mistake a replayed log for a fresh measurement.
#
# "lockfile" half of the cache key is $ROOT's OWN package-lock.json, not $TARGET's committed one.
# They are not the same thing: $ROOT/node_modules is shared (symlinked) into every test tree, and
# sync_live_install() fast-forwards $ROOT's source on a land without ever running `npm ci` there
# (root_node_modules_is_stale(), a few lines above, exists for exactly this drift) -- so the SAME
# $TARGET sha tested today vs. after some unrelated land can run against DIFFERENT real
# dependencies even though the code under test did not change. Keying on $ROOT's live lockfile
# content (not $TARGET's) means a dependency drift invalidates the cache even without a new
# commit, which is the actual risk this cache must not paper over.
fleet_test_cache_lockfile_hash() { # $1=root dir; echoes a short hash, or "nolockfile" if absent
  local root="$1" lf="$1/package-lock.json"
  if [ ! -f "$lf" ]; then echo "nolockfile"; return 0; fi
  sha256sum "$lf" 2>/dev/null | cut -c1-12
}

fleet_test_cache_key() { # $1=sha $2=root dir; echoes "<sha>-<lockfile-hash>"
  echo "${1}-$(fleet_test_cache_lockfile_hash "$2")"
}

# CYBERSEC NO-GO 42195 F-1/F-2: the directory NAME already encodes sha+lockfile-hash, but nothing
# used to check an entry's CONTENT against the name it lives under -- a directory copied verbatim
# to a different sha's key name was proven to still HIT (measured). Each stored entry now also
# carries the sha and script identity it was produced for, and the lookup below refuses unless
# ALL THREE (target sha, lockfile hash, script identity) match what the CURRENT run expects --
# a copied-elsewhere or hand-written entry MISSes instead of HITting.
fleet_test_cache_script_identity() { # $1=path to this script; echoes a short hash
  sha256sum "$1" 2>/dev/null | cut -c1-16
}

# CONTENTION PROBE (best-effort, not a guarantee -- see the card's own "Kész, ha" wording and the
# CYBERSEC-dispatch note on this card: this answers "is some OTHER slot busy right now", sampled
# once; a run that was contended only in its middle and alone at the instant this is checked would
# still read uncontended. The one REQUIRED, airtight case per the card is the killed/incomplete
# run, which is_incomplete_run() already covers exactly -- this probe is the extra, stated-limits
# layer for the measured incident at line ~721 above (concurrent CPU pressure from a DIFFERENT
# tree sharing the same CPU_SLOTS pool, not necessarily a tree collision, which the tree flock
# below already makes impossible). Never blocks: every probed slot is released immediately,
# whether free or busy, so this never competes with a real waiter for a slot.
fleet_test_cache_probe_contention() { # $1=cpu_lock_prefix $2=cpu_slots $3=my_slot_index; 0=clear 1=contended
  local prefix="$1" slots="$2" mine="$3" i fd
  for ((i = 1; i <= slots; i++)); do
    [ "$i" -eq "$mine" ] && continue
    : >>"${prefix}-${i}.lock" 2>/dev/null || continue
    exec {fd}>>"${prefix}-${i}.lock" || continue
    if flock -n "$fd"; then
      exec {fd}>&-
    else
      exec {fd}>&-
      return 1
    fi
  done
  return 0
}

# STORE (card d9fdc25c): $4 must be the exit status of a clean-run check the CALLER already made
# (is_incomplete_run negated AND fleet_test_cache_probe_contention), passed in rather than
# recomputed here, so this function stays a plain, sed-extractable file-writer a selftest can
# drive directly with synthetic "clean"/"not clean" inputs -- the SAME is_incomplete_run()-sourcing
# convention this file already uses, extended to this function.
#
# CYBERSEC NO-GO 42195 F-5: a completed-but-RED run used to be stored too (the caller's "clean"
# only meant "not incomplete, no sibling contention", never "the suite actually passed") -- a load
# flake or an environment red that a later `npm ci` would fix got served to every caller until the
# lockfile changed. Fixed here, not at the call site, so nothing can store a red by skipping a
# check elsewhere: status must be exactly "0".
# F-1/F-2: $5/$6 (target sha, script identity) are written into the entry so the lookup can refuse
# a copied-elsewhere or hand-written directory (see fleet_test_cache_script_identity's comment).
# Permissions tightened to 0700/0600 per F-1's suggested fix -- this is tamper-DETECTION against
# accidents and other same-uid agents' mistakes, not a security boundary against the same uid.
fleet_test_cache_store() { # $1=cache_dir $2=status $3=log_path $4=clean(0=store it,nonzero=skip) $5=target_sha $6=lockfile_hash $7=script_id
  local dir="$1" status="$2" log="$3" clean="$4" target_sha="$5" lockfile_hash="$6" script_id="$7"
  [ "$clean" -ne 0 ] && return 1
  [ "$status" = "0" ] || return 1
  local old_umask
  old_umask="$(umask)"
  umask 077
  mkdir -p "$dir" 2>/dev/null || { umask "$old_umask"; return 1; }
  local tmp="$dir.tmp.$$"
  rm -rf "$tmp" 2>/dev/null
  mkdir -p "$tmp" || { umask "$old_umask"; return 1; }
  echo "$status" > "$tmp/status"
  cp "$log" "$tmp/log" 2>/dev/null || { rm -rf "$tmp"; umask "$old_umask"; return 1; }
  date +%s > "$tmp/stored_at"
  echo "$target_sha" > "$tmp/target_sha"
  echo "$lockfile_hash" > "$tmp/lockfile_hash"
  echo "$script_id" > "$tmp/script_id"
  # Short, readable, never a secret -- purely a label the "stored result from run X" marker
  # quotes so two cache hits on the same key are distinguishable in a verdict's free text.
  echo "${RANDOM}${RANDOM}" > "$tmp/run_id"
  chmod 0700 "$tmp" 2>/dev/null
  chmod 0600 "$tmp"/* 2>/dev/null
  rm -rf "$dir" 2>/dev/null
  mv "$tmp" "$dir"
  umask "$old_umask"
}

# Pure gate, extracted so the FLEET_TEST_NO_CACHE bypass (and the full-run-only scope) is
# sed-extractable and directly testable, instead of only reachable by letting a real invocation
# run past it -- this script coordinates a machine-wide lock and a real vitest run the instant it
# proceeds, which a selftest must never risk triggering on a shared host just to prove a bypass.
fleet_test_cache_should_check() { # $1=args_count $2=no_cache_env; 0=consult the cache, 1=skip it
  [ "$1" -eq 0 ] && [ "$2" != "1" ]
}

# CYBERSEC NO-GO 42195 F-1/F-2/F-6: fail CLOSED on anything that is not an exact, well-formed
# match -- a partial entry (F-4(f): only a status file present), a symlinked file (F-1's
# suggested fix), a non-numeric or out-of-range status (F-6: "abc"/"0 1"/"-1" used to fall
# through into the real run path instead of being treated as a plain miss), or an entry whose
# recorded target sha / script identity does not match what THIS run expects (F-1/F-2: a copied
# or hand-written entry) are all MISS, never a special case. Every file checked with `-f` AND
# `! -L` so a symlink pointing at something else never counts as the file being present.
fleet_test_cache_lookup() { # $1=cache_dir $2=expected_target_sha $3=expected_lockfile_hash $4=expected_script_id; prints "HIT <status> <run_id> <stored_at>" or "MISS"
  local dir="$1" expected_sha="$2" expected_lockfile_hash="$3" expected_script_id="$4" f
  for f in status log run_id stored_at target_sha lockfile_hash script_id; do
    [ -f "$dir/$f" ] && [ ! -L "$dir/$f" ] || { echo "MISS"; return 0; }
  done
  local status
  status="$(cat "$dir/status")"
  case "$status" in
    [0-9]|[0-9][0-9]|[12][0-9][0-9])
      [ "$status" -le 255 ] || { echo "MISS"; return 0; } ;;
    *) echo "MISS"; return 0 ;;
  esac
  [ "$(cat "$dir/target_sha")" = "$expected_sha" ] || { echo "MISS"; return 0; }
  [ "$(cat "$dir/lockfile_hash")" = "$expected_lockfile_hash" ] || { echo "MISS"; return 0; }
  [ "$(cat "$dir/script_id")" = "$expected_script_id" ] || { echo "MISS"; return 0; }
  echo "HIT $status $(cat "$dir/run_id") $(cat "$dir/stored_at")"
}

# Helper for the --cache-key/--cache-dir/--cache-lookup diagnostic arms only
# (F-3, see their comment): intentionally worded so it does NOT contain the
# literal "cd \"\$ROOT\" || die 3 \"cannot cd to \$ROOT\"" text that a sibling
# vitest pin greps for to find the one real cd later in this file. Meant to be
# called inside a $(...) subshell, so its own cd never changes this script's
# own cwd -- each of those three arms exits right after anyway.
_fleet_test_cache_flag_resolve_target() {
  builtin cd -- "$ROOT" 2>/dev/null || { echo "fleet-test.sh: cache diagnostic flag could not reach ROOT" >&2; exit 3; }
  git rev-parse "${REF:-HEAD}" 2>/dev/null || { echo "fleet-test.sh: unknown ref '${REF:-HEAD}'" >&2; exit 2; }
}

# Card 0ca2322b (c5f98f82 follow-up, MikroB comment 32226 on RedHat's suggestion, comment 32216):
# the regex-based detector just below (fleet-test-no-test-tree-reassignment-after-guard.test.ts)
# only scans the TEXT of the gap between the guard above and the real `cd "$ROOT"` call -- it is
# blind to any write form that does not spell "TEST_TREE=" literally (mapfile/readarray, a for/
# select loop variable, printf -v, declare -n/local -n indirection, a backslash-newline split
# between the name and "="), and it covers nothing AFTER the `cd` call at all. `readonly` closes
# the whole class in one line, structurally, for the REST of this script's run (not just the gap):
# bash itself refuses every one of those write forms at runtime with "readonly variable", not just
# the ones this file's author thought to enumerate. The static detector stays as a cheap backstop
# that still catches the most common mistake (a plain `TEST_TREE=...`) before the script even runs.
readonly TEST_TREE

REF=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --ref)  REF="${2:-}"; shift 2 ;;
    --path) echo "$TEST_TREE"; exit 0 ;;
    # Prints the value the run would actually lock on, so a guard test can assert the RESOLVED path
    # instead of pattern-matching the source (card 43ecdbe6, Cybersec's measurement: a source-text
    # check was satisfied by a COMMENT carrying the right literal, while the code below it took a
    # per-tree lock). Exits before any lock is taken, so asking is free and never queues.
    --lock-path) echo "$LOCK_FILE"; exit 0 ;;
    --cpu-slot-path) echo "$CPU_LOCK_PREFIX"; exit 0 ;;
    # Card 22835648 B2 (MikroB msg 17042): prints the resolved slot COUNT, same reasoning as
    # --cpu-slot-path above -- a guard test can assert the actual env_compat_get result instead of
    # pattern-matching source text, and exits before any lock is taken.
    --cpu-slots) echo "$CPU_SLOTS"; exit 0 ;;
    # Prints the EFFECTIVE priority (after ancestor-lock verification, card e99c3dc1) -- "land" or
    # "normal" -- so a test can assert the verified outcome instead of the self-reported claim.
    # Exits before any lock is taken, same reasoning as --lock-path above.
    --effective-priority) echo "$FLEET_TEST_PRIORITY"; exit 0 ;;
    # Card d9fdc25c: resolves the EXACT key/dir a real run would look up or store under, without
    # touching any lock or $TEST_TREE -- same "ask is free" reasoning as --lock-path above. Put
    # --ref BEFORE this flag if you want a non-HEAD sha; this mirrors the real run's own
    # ordering (REF must already be set before TARGET is resolved).
    # CYBERSEC NO-GO 42195 F-3: these three diagnostic arms used to repeat the
    # literal "cd \"\$ROOT\" || die 3 \"cannot cd to \$ROOT\"" text that
    # fleet-test-tree-readonly-after-guard.test.ts's own detector greps for to
    # find "the real cd" after ROOT_GUARD_BLOCK_END -- three extra copies of
    # that exact string made the detector latch onto the FIRST one (a diag
    # flag's own cd, not the real one), truncating the extracted window mid-
    # case-statement and turning the pin red on base-unrelated code. A shared
    # helper, worded differently, does the same cd without reintroducing that
    # literal; the one real occurrence later in the file is untouched.
    --cache-key)
      _cache_flag_target="$(_fleet_test_cache_flag_resolve_target)" || exit "$?"
      fleet_test_cache_key "$_cache_flag_target" "$ROOT"
      exit 0 ;;
    --cache-dir)
      _cache_flag_target="$(_fleet_test_cache_flag_resolve_target)" || exit "$?"
      echo "${FLEET_TEST_CACHE_ROOT:-${ROOT}/store/.fleet-test-cache}/$(fleet_test_cache_key "$_cache_flag_target" "$ROOT")"
      exit 0 ;;
    # Runs the exact lookup a real full-suite run performs (HIT/MISS + the stored fields), with no
    # lock taken and no vitest invocation -- lets a selftest verify the actual wiring, not just the
    # pure key function in isolation.
    --cache-lookup)
      _cache_flag_target="$(_fleet_test_cache_flag_resolve_target)" || exit "$?"
      fleet_test_cache_lookup "${FLEET_TEST_CACHE_ROOT:-${ROOT}/store/.fleet-test-cache}/$(fleet_test_cache_key "$_cache_flag_target" "$ROOT")" \
        "$_cache_flag_target" "$(fleet_test_cache_lockfile_hash "$ROOT")" "$(fleet_test_cache_script_identity "$0")"
      exit 0 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

cd "$ROOT" || die 3 "cannot cd to $ROOT"
[ -n "$REF" ] || REF="$(git rev-parse HEAD)"
TARGET="$(git rev-parse "$REF" 2>/dev/null)" || die 2 "unknown ref '$REF'"

# RESULT CACHE LOOKUP (card d9fdc25c). Full-suite runs only (a scoped/single-file ARGS run is
# already cheap, and selecting which tests are "affected" is a separate card, dd1cd810/217ee793).
# Deliberately BEFORE the CPU-slot wait and the tree flock below: a cache hit needs neither, and
# skipping both is the actual point -- a hit becomes near-instant regardless of current load,
# instead of only skipping vitest after still queueing behind it.
FLEET_TEST_CACHE_ROOT="${FLEET_TEST_CACHE_ROOT:-${ROOT}/store/.fleet-test-cache}"
if fleet_test_cache_should_check "${#ARGS[@]}" "${FLEET_TEST_NO_CACHE:-0}"; then
  CACHE_LOCKFILE_HASH="$(fleet_test_cache_lockfile_hash "$ROOT")"
  CACHE_SCRIPT_ID="$(fleet_test_cache_script_identity "$0")"
  CACHE_DIR="${FLEET_TEST_CACHE_ROOT}/$(fleet_test_cache_key "$TARGET" "$ROOT")"
  CACHE_LOOKUP="$(fleet_test_cache_lookup "$CACHE_DIR" "$TARGET" "$CACHE_LOCKFILE_HASH" "$CACHE_SCRIPT_ID")"
  if [ "${CACHE_LOOKUP%% *}" = "HIT" ]; then
    read -r _ cached_status cached_run_id cached_at <<<"$CACHE_LOOKUP"
    cat "$CACHE_DIR/log"
    cached_age=$(( $(date +%s) - cached_at ))
    echo "fleet-test.sh: CACHED RESULT, not gate evidence -- run ${cached_run_id}, sha ${TARGET:0:12}, stored ${cached_age}s ago. FLEET_TEST_NO_CACHE=1 forces a fresh run (every gate/land path already sets it)." >&2
    # fleet_test_on_exit (registered above) unconditionally `rm -f`s $run_log on every exit path --
    # pointing it at the cache file itself would delete the stored entry on the very first hit.
    # Give it a disposable copy instead; the cache dir is untouched.
    run_log="$(mktemp)" && cp "$CACHE_DIR/log" "$run_log" 2>/dev/null
    exit "$cached_status"
  fi
fi

# ONE SUITE RUN AT A TIME ON THIS MACHINE (cards 85faec1b, 2f0c7d24). Everything below -- checkout,
# reset, clean, build, vitest -- mutates the tree, and until this lock existed every agent did that
# to the SAME tree with no coordination. The lock was per tree until 2f0c7d24; see below for why it
# is now one anchor for the whole machine.
#
# MEASURED, not theorised. Two full-suite runs at the same sha reported 13 and 7 failures with
# different failing sets. The tree's reflog named the cause: while one run was in flight, other
# agents checked out fb60b0f at 20:27:54, ccb86e6 at 20:28:19 and fb60b0f again at 20:28:55. Their
# checkouts swapped the source under the running suite and rewrote source mtimes, so the
# dist-loading suites judged a build that no longer matched. The same sha in an uncontended tree
# gave 8073 passed with one unrelated failure.
#
# WHY THIS IS NOT MERELY NOISY: a gate verdict (QA/Cybersec/Cybered PASS or FAIL) could depend on
# another agent's checkout. A false red sends correct work back to in_progress; a false green lets a
# real defect through. That is corrupted evidence, not flakiness -- and it reads like flakiness,
# which invites a re-run instead of an investigation.
#
# WHY A LOCK AND NOT A TREE PER AGENT. A per-agent tree looks like the tidier fix and is not
# sufficient: the same agent can have two runs in flight (its own plus a scheduled task), and they
# would collide in exactly this way. The lock is sufficient on its own, so it is what ships.
#
# THE LOCK IS MACHINE-WIDE, NOT PER TREE (card 2f0c7d24, Peti approved 2026-09-05). It used to be
# keyed on $TEST_TREE, which made FLEET_TEST_TREE=<own path> a SILENT opt-out from the queue: a
# private tree got a private lock and waited for nobody. That was deliberate once -- the point was
# that a private tree cannot corrupt the shared one -- but it defeats the second reason the lock
# exists, which is CPU. A full suite starts one worker per core, so two suites on two trees still
# starve each other, and a starved run fails on timeouts rather than on defects. Contention that
# produces false reds is the expensive kind: on a gate it sends correct work back to in_progress.
# FLEET_TEST_TREE still chooses WHERE you run; it no longer chooses WHETHER you queue.
command -v flock >/dev/null 2>&1 || die 3 "flock is required to serialise suite runs (util-linux)"

# SHARE CLEANCORE'S CPU-CAPACITY POOL, NOT A SEPARATE ONE (card 492a6d5c, full reasoning in the
# CPU_SLOTS block near the top of this file). Measured live: an agent landing here (this script)
# while ALSO running a CleanCore suite in its own correctly-slotted 2/2 (rule 17) starved itself --
# loadavg 10-24, cross-tenant-canary-callers.test.ts timing out with zero assertion failures, while
# the identical diff under identical load (loadavg 10.6) run alone was 9/9 green. Acquired BEFORE the
# tree mutex below, so a run never holds that lock uselessly while still waiting for CPU capacity.
acquire_cpu_slot() { # sets CPU_FD and CPU_SLOT_INDEX on success. Same split-redirection shape as
  # cleancore-suite-run.sh's own acquire(): `exec {FD}>"$f" 2>/dev/null` applies the redirection to
  # the SHELL itself and it persists, silently swallowing every later `echo >&2` in this script --
  # found by that script's own selftest. So: probe/create the file with an ORDINARY command first,
  # and let `exec` run bare.
  # CPU_SLOT_INDEX (card d9fdc25c): the contention probe used by the result cache needs to know
  # WHICH numbered slot this run holds, to exclude it when checking whether any OTHER slot is
  # busy -- re-opening our own already-flocked file via a fresh fd (a different open file
  # description) would read as "busy" under flock's own semantics, a false self-contention signal.
  local i f
  for ((i = 1; i <= CPU_SLOTS; i++)); do
    f="${CPU_LOCK_PREFIX}-${i}.lock"
    : >>"$f" 2>/dev/null || continue
    exec {CPU_FD}>>"$f" || continue
    if flock -n "$CPU_FD"; then CPU_SLOT_INDEX="$i"; return 0; fi
    exec {CPU_FD}>&-
  done
  return 1
}

# A WAITER MUST NOT LOOK STUCK (Cybersec NO-GO on card 492a6d5c, comment 712a8349).
#
# The queueing above was announced to stderr only. cleancore-suite-run.sh -- the other consumer of
# this same slot pool, and the accepted pattern -- also posts PAUSED-SEMAPHORE / RESUMED-SEMAPHORE
# to the waiting agent's card, and it does that for a reason that applies here identically: fleet
# rule 3 calls an in_progress card stuck when `updated_at` stops moving, and rule 3a hands it to a
# sibling agent after 60 minutes. A landing that legitimately queues behind two full suites can wait
# far longer than that. Without these comments the waiting agent's card would be taken away from it
# for waiting correctly -- strictly worse than the CPU contention this pool exists to prevent, and
# the exact asymmetry Cybersec refused: one consumer of the pool announcing itself and the other not.
#
# KANBAN_COMMENT_AGENT is what makes the card findable, and it is set by marveen-land.sh, which is
# the caller that knows which agent it is landing for. Run by hand with no agent, the library is a
# silent no-op -- correct, because a hand run has no card to annotate.
KANBAN_COMMENT_AGENT="${FLEET_TEST_AGENT:-}"
export KANBAN_COMMENT_AGENT
# shellcheck source=./kanban-comment-lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kanban-comment-lib.sh"

# N3 fix: take a ticket BEFORE ever trying acquire_cpu_slot, so a fresh arrival with a free slot
# cannot barge past an already-queued higher-priority (or longer-waiting) ticket in the race
# window between a slot's release and the queued waiter's next poll. Every caller pays this,
# even uncontended ones -- the cost is one ticket file create+delete, not a wait.
SLOT_TICKET="$(fleet_test_take_ticket "$SLOT_TICKET_DIR")" || die 3 "could not create a CPU-slot queue ticket under ${SLOT_TICKET_DIR}"
cpu_started="$(date +%s)"; cpu_announced=0; cpu_last_note="$cpu_started"
while ! { fleet_test_is_head "$SLOT_TICKET_DIR" "$SLOT_TICKET" && acquire_cpu_slot; }; do
  cpu_waited=$(( $(date +%s) - cpu_started ))
  if [ "$cpu_waited" -ge "$CPU_WAIT_MAX_S" ]; then
    rm -f "$SLOT_TICKET" 2>/dev/null
    [ "$cpu_announced" -eq 1 ] && kanban_comment "INFO-ONLY RESUMED-SEMAPHORE (GIVING UP)

Nem kaptam megosztott CPU-slotot ${CPU_WAIT_MAX_S} masodperc alatt (${CPU_SLOTS} egyideju futas a felso korlat, a CleanCore suite-futasok is ide szamitanak). A suite NEM futott le -- ez NEM teszt-eredmeny."
    die 3 "no shared CPU slot after $((cpu_waited / 60)) min (${CPU_SLOTS} in use, CleanCore suite runs count against this too). Another run is stuck, or raise CLEANCORE_SUITE_SLOTS."
  fi
  if [ "$cpu_announced" -eq 0 ]; then
    cpu_announced=1
    echo "fleet-test.sh: all ${CPU_SLOTS} shared CPU slot(s) busy (CleanCore suite runs count against this too) -- queueing as $FLEET_TEST_PRIORITY priority (cap ${CPU_WAIT_MAX_S}s)" >&2
    kanban_comment "INFO-ONLY PAUSED-SEMAPHORE

A marveen fleet-test SORBAN ALL, nem ragadt be: mind a ${CPU_SLOTS} megosztott CPU-slot foglalt (kartya 492a6d5c; a CleanCore suite-futasok ugyanebbe a poolba szamitanak). Amint felszabadul egy, indul, es RESUMED-SEMAPHORE kommentet kap.

Ez a komment azert van itt, hogy az updated_at mozogjon: a 3. szabaly szerint egy nem mozdulo in_progress kartya beragadtnak szamit, a 3a. szerint 60 perc utan testverre szall. Egy nema varakozas pont azt valtana ki, amit a pool elkerulni hivatott."
  elif [ $(( $(date +%s) - cpu_last_note )) -ge "$CPU_KEEPALIVE_S" ]; then
    cpu_last_note="$(date +%s)"
    kanban_comment "INFO-ONLY PAUSED-SEMAPHORE (meg mindig sorban, $((cpu_waited / 60)) perce)"
  fi
  sleep "$CPU_POLL_S"
done
rm -f "$SLOT_TICKET" 2>/dev/null

if [ "$cpu_announced" -eq 1 ]; then
  kanban_comment "INFO-ONLY RESUMED-SEMAPHORE

Kaptam megosztott CPU-slotot $(( ( $(date +%s) - cpu_started ) / 60 )) perc varakozas utan, a marveen fleet-test most indul."
fi

# $LOCK_FILE is set with the other constants at the top, so `--lock-path` can report it without
# reaching this point. Its independence from $TEST_TREE is the whole point of the change above.
# N3 fix: a ticket is taken unconditionally, before ever trying `flock -n` -- same reasoning as
# the slot stage above (round 2).
# >>> TREE_LOCK_WAIT_BLOCK_START (card 671a1101 selftest extracts between these two markers)
exec 9>"$LOCK_FILE" || die 3 "cannot open the lock file $LOCK_FILE"
TREE_TICKET="$(fleet_test_take_ticket "$TREE_TICKET_DIR")" || die 3 "could not create a fleet-test queue ticket under ${TREE_TICKET_DIR}"
TREE_TICKET_START="$(date +%s)"; tree_announced=0
while ! { fleet_test_is_head "$TREE_TICKET_DIR" "$TREE_TICKET" && flock -n 9; }; do
  if [ "$tree_announced" -eq 0 ]; then
    tree_announced=1
    echo "fleet-test.sh: another suite run holds the fleet lock -- queueing as $FLEET_TEST_PRIORITY priority (up to ${LOCK_WAIT_SECONDS}s)" >&2
  fi
  TREE_TICKET_WAITED=$(( $(date +%s) - TREE_TICKET_START ))
  if [ "$TREE_TICKET_WAITED" -ge "$LOCK_WAIT_SECONDS" ]; then
    rm -f "$TREE_TICKET" 2>/dev/null
    fleet_test_log_lock_event timeout "$TREE_TICKET_WAITED" - 3
    # DISTINGUISHABLE SIGNAL (card e99c3dc1, point 2): a gate's own store-selftests run (which
    # spawns child fleet-test.sh calls to test this script) needs to tell "queued behind a land"
    # apart from "a run is actually stuck" on stderr text alone, not just the exit code. Checked
    # AFTER removing my own ticket, so this never names itself.
    if fleet_test_any_land_ticket_pending "$TREE_TICKET_DIR"; then
      die 3 "LOCK-TIMEOUT: timed out after ${LOCK_WAIT_SECONDS}s waiting for the fleet suite lock ($LOCK_FILE), queued behind a LAND ticket. Another run is stuck: find it with 'fuser -v $LOCK_FILE' and deal with THAT run. A private FLEET_TEST_TREE is no longer a way around the queue (card 2f0c7d24). Holder:
$(fleet_test_describe_lock_holder "$LOCK_FILE")"
    fi
    die 3 "LOCK-TIMEOUT: timed out after ${LOCK_WAIT_SECONDS}s waiting for the fleet suite lock ($LOCK_FILE). Another run is stuck: find it with 'fuser -v $LOCK_FILE' and deal with THAT run. A private FLEET_TEST_TREE is no longer a way around the queue (card 2f0c7d24). Holder:
$(fleet_test_describe_lock_holder "$LOCK_FILE")"
  fi
  sleep 1
done
rm -f "$TREE_TICKET" 2>/dev/null
# <<< TREE_LOCK_WAIT_BLOCK_END
TREE_LOCK_WAIT_S=$(( $(date +%s) - TREE_TICKET_START ))
TREE_LOCK_ACQUIRED_AT="$(date +%s)"

# >>> PRIORITY_DOWNGRADE_BLOCK_START (card 671a1101 follow-up selftest extracts between these two markers)
# Card 671a1101 follow-up (MikroB review, msg_id:28906): land priority must bound ONLY this
# process's OWN CPU-slot/tree-lock wait above -- past this point it must not leak into the vitest
# run or anything it spawns. FLEET_TEST_PRIORITY is an exported env var (set once by
# marveen-land.sh's land_one, inherited by every descendant), so leaving it "land" here is
# inherited by every vitest worker and by any nested fleet-test.sh test harness those workers
# launch (fleet-test-shares-cleancore-cpu-pool.test.ts spawns one to behaviorally verify queueing).
# fleet_test_verify_land_priority() then GENUINELY verifies that nested call as a real land
# descendant -- it really is one -- which forces IT to wait up to LOCK_WAIT_SECONDS_LAND for the
# SAME lock THIS process already holds: a self-deadlock the nested call can never win. Same scrub
# pattern as the FLEET_TEST_AGENT/KANBAN_COMMENT_* leak card 7a0aa34d fixed; FLEET_TEST_PRIORITY
# was the one variable that fix missed, harmless until LOCK_WAIT_SECONDS_LAND (card 671a1101's own
# earlier fix) turned a quick wait into a 40-minute one. FLEET_TEST_PRIORITY_AT_LOCK preserves the
# real value for the lock-event log line below (fleet_test_log_lock_event), which would otherwise
# report "-" for every land run from here on.
FLEET_TEST_PRIORITY_AT_LOCK="$FLEET_TEST_PRIORITY"
FLEET_TEST_PRIORITY=normal
export FLEET_TEST_PRIORITY
# <<< PRIORITY_DOWNGRADE_BLOCK_END

# >>> ORPHAN_CLEANUP_BLOCK_START (card fc1bb414, behavior test extracts between these two markers)
# ORPHANED WORKER CLEANUP (card fc1bb414): neither this script's own EXIT trap (line 123/729,
# tmpdir/run_log only) nor a SIGTERM/SIGKILL/SIGSEGV hitting a PAST run's vitest invocation ever
# kills that run's forked vitest workers (vitest/dist/workers/forks.js) -- a sibling process
# dying does not take its siblings down with it, and bash forwards no signal to a foreground
# pipeline's children by default. Measured live, same session: a run killed by a host-level
# segfault (fleet-test.sh's own "INCOMPLETE RUN" branch below fired) was followed minutes later
# by two DIFFERENT selftests (rea-bwrap-sandbox, then post-review) each blamed once for
# "left the shared tracked tree dirty: M CLAUDE.md" in the NEXT run -- the same "different
# selftest each time, both green standalone" shape e5c13c0e's own REVIEW described, which that
# card's fix (claude-md-main-section-writers.test.ts's atomic/skip-if-unchanged restore) does not
# reach: an ORPHANED worker from the prior, already-dead run can still be mid-write while this
# run's own store-selftests-all-run.test.ts takes its before/after snapshot, so the real actor and
# the blamed selftest are two different processes entirely.
#
# Safe to kill unconditionally here, scoped by cwd AND by the real worker's own script path
# (never a bare 'vitest' substring, which a wrapper/snapshot shell's OWN argv can contain
# literally -- measured live: `pgrep -f 'vitest'` matched this very cleanup command's own
# ancestor process, whose argv happened to quote the word "vitest", with nothing to do with any
# actual vitest process): this point is reached only AFTER the exclusive flock above, so by
# construction no OTHER legitimately-running fleet-test.sh can also be past this point for the
# SAME $TEST_TREE right now -- anything still alive with its cwd inside $TEST_TREE AND the real
# vitest worker's own compiled entry point in its argv is leftover from a run that is no longer
# the lock holder, i.e. already dead or abandoned.
if [ -d "$TEST_TREE" ]; then
  for _orphan_pid in $(pgrep -f 'vitest/dist/workers/forks\.js' 2>/dev/null); do
    _orphan_cwd="$(readlink -f "/proc/$_orphan_pid/cwd" 2>/dev/null || true)"
    if [ -n "$_orphan_cwd" ] && [ "$_orphan_cwd" = "$TEST_TREE" ]; then
      echo "fleet-test.sh: killing orphaned vitest process $_orphan_pid (cwd=$_orphan_cwd, left over from a prior killed/crashed run)" >&2
      kill -9 "$_orphan_pid" 2>/dev/null || true
    fi
  done
fi
# <<< ORPHAN_CLEANUP_BLOCK_END

# Create once, reuse forever. `git worktree add --detach` fails if the path exists, so the
# create and the update paths are deliberately separate.
# >>> DESTRUCTIVE_RESET_BLOCK_START (card e6df15da C1 behavior test extracts between these two markers)
if [ ! -d "$TEST_TREE/.git" ] && [ ! -f "$TEST_TREE/.git" ]; then
  echo "fleet-test.sh: creating the fleet test worktree at $TEST_TREE (one-time)" >&2
  git worktree add --detach "$TEST_TREE" "$TARGET" >/dev/null 2>&1 \
    || die 3 "could not create the worktree at $TEST_TREE"
else
  # Reset rather than pull: this tree is a disposable mirror, never a place to author changes.
  # Anything left in it from a previous run is noise we WANT gone before measuring.
  #
  # CLEAN BEFORE THE CHECKOUT TOO, not only after (card 1d2f4bfb). The suite mutates tracked files
  # in this tree while it runs -- store/, .env -- the same paths the live-install guard exists to
  # protect, just sandboxed here instead of refused. A run that gets KILLED mid-suite (an agent's
  # background task cut off, the box restarting) leaves those mutations sitting uncommitted, and
  # `git checkout --detach` REFUSES to switch commits when the target's version of a locally-modified
  # file differs from HEAD's ("local changes would be overwritten"). That produced exactly this:
  # "could not move ... to <sha>" with nothing lost (the mutations were disposable test-run noise,
  # confirmed by hand, card c26a9064) but no clue from the message that this was the cause. Cleaning
  # first means checkout is always switching a tree that is already known-clean, so it stops
  # negotiating with leftover state instead of just failing on it.
  git -C "$TEST_TREE" reset --hard >/dev/null 2>&1
  git -C "$TEST_TREE" clean -fdq -e node_modules >/dev/null 2>&1
  checkout_err="$(git -C "$TEST_TREE" checkout --detach "$TARGET" 2>&1)" || die 3 "could not move $TEST_TREE to $TARGET even after a reset+clean -- this is NOT the ordinary dirty-tree case (that one is handled above now). git says:
$checkout_err
Inspect by hand: git -C $TEST_TREE status"
  git -C "$TEST_TREE" reset --hard "$TARGET" >/dev/null 2>&1
  git -C "$TEST_TREE" clean -fdq -e node_modules >/dev/null 2>&1

  # A LIVE MARKER LEFT BY THE SUITE'S OWN PRIOR RUN IS NOISE, NOT A MISCONFIGURATION (card 5dcde7d3).
  # These three names are all gitignored, so `git clean -fdq` above NEVER removes them -- if some
  # test in a prior run opened one of them for real (its own DB/token) via a path that resolved into
  # THIS tree instead of a temp/override path, it survives forever and permanently trips the
  # belt-and-braces check below on every later run, refusing hundreds of unrelated files with ZERO
  # test failures (measured: 553 of 649 files REFUSED off a single stray store/claudeclaw.db).
  #
  # SAFE ONLY BECAUSE THIS BRANCH PROVES THE TREE IS A LINKED WORKTREE, NEVER THE LIVE INSTALL.
  # `git worktree`'s own on-disk shape guarantees it: a linked worktree's .git is ALWAYS A FILE (a
  # "gitdir: <path>" pointer, line 199's own check above already relies on this); the primary clone's
  # .git is ALWAYS A DIRECTORY. If FLEET_TEST_TREE were ever mispointed at a real install, its .git
  # would be a directory, this wipe would be skipped, and the belt-and-braces check below still
  # refuses loudly exactly as before -- this addition narrows WHEN the check can trip, it does not
  # weaken what it protects.
  if [ -f "$TEST_TREE/.git" ]; then
    rm -f "$TEST_TREE/store/.dashboard-token" "$TEST_TREE/store/claudeclaw.db" "$TEST_TREE/store/.claude-oauth-token"
    # SAME CLASS, ONE DIRECTORY OVER (card e5c13c0e). `agents/` is gitignored wholesale
    # (CLAUDE.md's own fleet agents live there in the LIVE install, but this is the disposable
    # TEST tree -- nothing under here is ever legitimately persistent across runs), so a test
    # that scaffolds a real agent directory as its own fixture (claude-md-main-section-
    # writers.test.ts's MAIN_AGENT_ID pin-test, before it was isolated via vi.mock) leaves a stub
    # that `git clean -fdq` above never touches. Measured live: that stub survived across this
    # agent's own scoped runs and then made a LATER, unrelated full-suite run's
    # listAgentNames()-based agent discovery see a phantom agent -- a schedule-runner test's 'all'
    # fan-out fired the main agent twice because of it. Gitignored content accumulating in a
    # disposable worktree is never a prior run's state worth keeping, so wipe it every time.
    # Kept inside this SAME if-block, not a second one (CYBERSEC NO-GO on an earlier round,
    # comment 34209): fleet-test-self-heals-stray-live-marker.test.ts's mutation-proof check
    # does a plain text search for the safety-guard line's own exact source and asserts it
    # disappears when stripped -- a second, separate occurrence of that literal line (even one
    # quoted verbatim in an explanatory comment like this one almost was) would still match
    # after the strip, silently defeating the test. Describing the guard's shape in prose here
    # instead of quoting it is deliberate, not an accident of wording.
    rm -rf "$TEST_TREE/agents"
  fi
fi
# <<< DESTRUCTIVE_RESET_BLOCK_END

# Share the live install's node_modules by symlink instead of installing a second copy: the deps are
# large, and a per-run `npm ci` would dominate the runtime of a 20-second suite.
#
# BUT the symlink only tells the truth when $TEST_TREE's package-lock.json matches $ROOT's (card
# 466decff). A dependency-bump card (e.g. 2f05b3e3, vitest 2.1.9 -> 5.0.3) changes the lockfile on
# the landing branch while $ROOT -- the live install -- is still on the OLD lockfile until someone
# separately updates it. Symlinking unconditionally in that case makes the suite silently test the
# OLD packages against the NEW source: measured on 2f05b3e3's landing attempt, the run banner read
# "RUN v2.1.9" although the merge result's package.json asked for vitest ^5.0.3 -- a false green (or
# a false red) that has nothing to do with the actual change. $ROOT/node_modules must never be
# written to from here (that is the live install, shared by every concurrent agent's own run) --
# the fix is a REAL `npm ci` inside $TEST_TREE itself, only when the lockfiles disagree.
#
# Every branch below is SAFE ONLY BECAUSE $TEST_TREE IS A LINKED WORKTREE, never the live install
# (same fact, same test as the SAFE-ONLY-BECAUSE comment above): a linked worktree's .git is ALWAYS
# A FILE, the primary clone's .git is ALWAYS A DIRECTORY. If FLEET_TEST_TREE is ever pointed at
# $ROOT itself (WhiteHat F3, card 5d365589), $TEST_TREE/node_modules IS $ROOT/node_modules -- a
# REAL directory, not a symlink -- and without this guard the "lockfiles agree" branch's own
# cleanup (`rm -rf "$TEST_TREE/node_modules"` when it exists and is not a symlink) would delete the
# live install's node_modules outright. Skip the whole block in that case: $TEST_TREE already IS
# $ROOT, so there is nothing to link or install.
# >>> NPM_CI_SYMLINK_BLOCK_START (card 5d365589 behavior test extracts between these two markers)
if [ -f "$TEST_TREE/.git" ]; then
  if ! cmp -s "$TEST_TREE/package-lock.json" "$ROOT/package-lock.json" 2>/dev/null; then
    echo "fleet-test.sh: package-lock.json differs from $ROOT -- running npm ci --include=dev in $TEST_TREE instead of symlinking (card 466decff)" >&2
    NEEDS_REAL_INSTALL=1
  elif root_node_modules_is_stale; then
    echo "fleet-test.sh: $ROOT/node_modules does not match $ROOT/package-lock.json (live install dependency state stale, card d1641163) -- running npm ci --include=dev in $TEST_TREE instead of symlinking" >&2
    NEEDS_REAL_INSTALL=1
  else
    NEEDS_REAL_INSTALL=0
  fi
  if [ "$NEEDS_REAL_INSTALL" = 1 ]; then
    # Remove the SYMLINK ENTRY itself before `npm ci` runs (card 5d365589, WhiteHat F1/F2). A plain
    # `npm ci` run while $TEST_TREE/node_modules is still a symlink to $ROOT/node_modules does NOT
    # just replace the symlink -- measured: it resolves the link and empties $ROOT/node_modules'S
    # OWN CONTENTS in place (npm's own "Removing non-directory" reify step), i.e. it wipes the LIVE
    # install's node_modules that every other concurrently-running agent shares. `rm -f` on a
    # symlink path removes the link entry only, never the target, so this one line is the entire
    # fix -- it must stay a REAL command, not a comment (F2): the behavior test below runs this
    # exact line, not a textual stand-in for it.
    [ -L "$TEST_TREE/node_modules" ] && rm -f "$TEST_TREE/node_modules"
    ci_log="$(mktemp)"
    if ! npm --prefix "$TEST_TREE" ci --include=dev >"$ci_log" 2>&1; then
      cat "$ci_log" >&2
      rm -f "$ci_log"
      die 3 "npm ci failed in $TEST_TREE (package-lock.json differs from $ROOT, card 466decff) -- see output above. $ROOT/node_modules was not touched."
    fi
    rm -f "$ci_log"
  else
    # Lockfiles agree again (e.g. a prior divergent run's branch already landed into $ROOT) -- drop
    # any real install left behind by the branch above and go back to the cheap symlink.
    [ -e "$TEST_TREE/node_modules" ] && [ ! -L "$TEST_TREE/node_modules" ] && rm -rf "$TEST_TREE/node_modules"
    if [ ! -e "$TEST_TREE/node_modules" ]; then
      ln -s "$ROOT/node_modules" "$TEST_TREE/node_modules" 2>/dev/null \
        || die 3 "could not link node_modules into $TEST_TREE"
    fi
  fi
else
  echo "fleet-test.sh: TEST_TREE is not a linked worktree (.git is not a file) -- assuming it IS the live install and skipping the symlink/npm-ci block entirely (card 5d365589)" >&2
fi
# <<< NPM_CI_SYMLINK_BLOCK_END

# Belt and braces: prove the guard will let us run. If a live marker ever appears in the test tree
# (someone pointed FLEET_TEST_TREE at an install), fail HERE with a clear reason rather than letting
# the suite throw its generic refusal.
for m in store/.dashboard-token store/claudeclaw.db store/.claude-oauth-token; do
  [ -e "$TEST_TREE/$m" ] && die 3 "$TEST_TREE contains a LIVE marker ($m) -- it is an install, not a test tree"
done

echo "fleet-test.sh: $TEST_TREE @ $(git -C "$TEST_TREE" rev-parse --short HEAD)" >&2
cd "$TEST_TREE" || die 3 "cannot cd to $TEST_TREE"

# Native-binding health check (card 5b06720f, corrected per Cybered NO-GO komment 6091). A
# foreign package manager (pnpm/yarn) run in the shared checkout can silently move node_modules
# aside and drop better-sqlite3's compiled binding -- measured incident: this failed ALL 786
# files with a "Could not locate the bindings file" error repeated once per file, instead of one
# speaking failure up front.
#
# A bare `require('better-sqlite3')` is BLIND to exactly this failure: better-sqlite3 11.10.0
# loads its native binding LAZILY, inside the Database constructor (lib/database.js), not at
# require time -- so the require succeeds even with the binding missing/broken. The check has to
# actually open a database to exercise that load.
if ! NATIVE_CHECK_ERR="$(node -e "new (require('better-sqlite3'))(':memory:')" 2>&1)"; then
  echo "$NATIVE_CHECK_ERR" >&2
  die 3 "better-sqlite3 native binding missing/broken in $ROOT/node_modules -- run 'npm ci' in the repo root, not pnpm/yarn (see card 5b06720f)"
fi

# BUILD, because syncing the SOURCE says nothing about the ARTIFACT (card c32577e4).
#
# Nine suites load dist/ rather than src/ (process-lock, local-llm-rag-routes-by-default,
# build-freshness, version, fix-landed-check and four more). dist/ is gitignored, so the checkout
# above does not touch it and `git clean -fd` does not remove it -- it is simply whatever some
# earlier run happened to leave behind, at some other commit, with nothing recording which.
#
# MEASURED, not argued: `fleet-test.sh --ref ccb86e6` (the commit BEFORE the router's SEC-tag
# feature) synced a source with zero occurrences of SECURITY_TAGS while dist/local-llm-router.js
# still held two. The suite ran the OLD commit's source against the NEW commit's artifact and
# reported 5 failures that belonged to neither. A run like that is worse than no run: it produces a
# verdict about a commit it never tested.
#
# WHY A MARKER AND NOT AN UNCONDITIONAL BUILD. tsc takes 6.8s here, and the common call is a single
# test file that finishes in 0.5s -- a 13x tax on the cheapest, most frequent use. The marker is
# sound precisely because of the hard reset above: the tree is an exact checkout of TARGET, so the
# sha determines the source completely. Same file and same convention the live install uses
# (update.sh, recovery-prev-version.sh), so a reader meets one idea, not two.
#
# The marker is removed BEFORE building and written only after tsc succeeds: an interrupted or
# failing build must not leave behind a claim that dist matches TARGET. A failed build is fatal --
# running the suite anyway would put us back in exactly the case above, testing a stale artifact.
BUILT_MARKER="dist/.built-commit"
if [ "$(cat "$BUILT_MARKER" 2>/dev/null)" != "$TARGET" ]; then
  echo "fleet-test.sh: building dist (was: $(cat "$BUILT_MARKER" 2>/dev/null || echo 'unrecorded'))" >&2
  rm -f "$BUILT_MARKER"
  npx tsc || die 3 "the build failed -- refusing to run the suite against a stale dist/ (see above)"
  echo "$TARGET" > "$BUILT_MARKER"
fi

# KNOWN BENIGN FLAKE (card 54699bbb). vitest's own worker-pool RPC (birpc) has a HARDCODED 60s
# timeout with no config knob; under load (this suite, this WSL sandbox) that round-trip
# occasionally misses it, and vitest exits 1 with an "Unhandled Error: [vitest-worker]: Timeout
# calling \"onTaskUpdate\"" even though every single test passed. This is not our bug: it is
# upstream and reported non-deterministic (vitest-dev/vitest #6479, #4497, #8164 -- "~1 in 5
# runs locally", CI-only for some). Reproduced identically in an UNRELATED codebase (CleanCore,
# vitest 3.2.6) in the same sandbox, confirming it tracks the environment, not this repo's tests.
#
# CORRECTED 2026-08-14 (backend, card e00c12ad; verified here in the installed source rather than
# taken on trust). This used to say "no config knob BEFORE vitest 3.x", which reads as though 3.x
# has one. It does not: in vitest 3.2.6, `createForksRpcOptions()` returns serialize/deserialize/
# post/on and passes NO timeout at all, so birpc's default applies on this version too. The scope of
# the statement was wrong, not its conclusion -- and a comment that quietly narrows a known
# limitation is how the next person stops looking for it.
#
# The exit code is real and callers must NOT swallow it -- but a reader who sees only "exit 1"
# without reading the whole log can mistake this for a regression (exactly the signal-blindness
# risk this card exists to close: don't just eyeball the green counter, and don't just eyeball
# the exit code either -- read what's ACTUALLY unhandled). So: run once, capture the log, and if
# the ONLY thing wrong is this exact known flake (no "N failed" anywhere in the summary), say so
# explicitly instead of leaving a bare exit 1 for the next reader to re-diagnose from scratch.
# WORKER CAP -- the OTHER half of the CPU control (card 7bb39672). The slot semaphore above bounds
# how many full suites run AT ONCE; it says nothing about how much CPU each one takes. vitest
# defaults maxWorkers to the core count, so one full run already claims every core, and two runs
# under SLOTS=2 contend for the same cores twice over -- nproc*SLOTS workers on nproc cores.
#
# cleancore-suite-run.sh has capped this since it was written (nproc/SLOTS, its own comment spells
# out the same reasoning). THIS script took the slot but never the cap, so a marveen suite spawned
# the full core count beside a politely-capped CleanCore run: measured on this 12-core box, 12 + 6
# workers, load average ~22, and send-honesty-round2.test.ts false-redded three landings in one day
# by shelling out and never getting scheduled. The failure looks exactly like a test regression,
# which is what makes it expensive: it sends correct work back to in_progress.
#
# Same semantics as the CleanCore side, deliberately, so the two cannot drift: a caller-supplied
# --maxWorkers always wins (the caller has already made the CPU-budget decision), and
# MARVEEN_FLEET_MAX_WORKERS overrides the default outright.
CORES="$(nproc 2>/dev/null || echo 1)"
DEFAULT_MAX_WORKERS=$((CORES / CPU_SLOTS))
[ "$DEFAULT_MAX_WORKERS" -lt 1 ] && DEFAULT_MAX_WORKERS=1
MAX_WORKERS="${MARVEEN_FLEET_MAX_WORKERS:-$DEFAULT_MAX_WORKERS}"
caller_set_max_workers=0
for a in ${ARGS[@]+"${ARGS[@]}"}; do
  case "$a" in
    --maxWorkers|--maxWorkers=*) caller_set_max_workers=1 ;;
  esac
done
WORKER_ARGS=()
if [ "$caller_set_max_workers" -eq 0 ]; then
  # DECOUPLED FROM ANY ONE BUMP (card 2f05b3e3's own landing attempt, the chicken-and-egg this
  # introduced). vitest 2.1.9 rejects a bare --maxWorkers here with
  #   RangeError: options.minThreads and options.maxThreads must not conflict
  # which is why --minWorkers used to be paired with it. vitest 5.0.3 does the opposite: a bare
  # --maxWorkers runs fine (matching CleanCore's vitest 3.2.6 behaviour, which never needed the
  # pairing either), while --minWorkers is no longer a recognised CLI flag at all -- `vitest run
  # --minWorkers 1 <file>` fails with `CACError: Unknown option \`--minWorkers\`` and exits 1
  # having run NOTHING. A commit that flips this hardcoded can only ever be right for the vitest
  # version THAT SAME commit also installs -- and the dual-gate (card 88a0a5e1/03cff5c1) runs
  # $MAIN's ALREADY-LANDED copy of this script against the merge result's REAL, possibly just-
  # bumped node_modules (card 466decff made that real, not merely symlinked): a landing that bumps
  # vitest and flips this flag in the SAME commit fails at $MAIN's old copy, because that old copy
  # still carries the PRE-bump hardcoded flag against the POST-bump real vitest. So this reads the
  # version that is ACTUALLY installed in $TEST_TREE right now, on either branch of a dependency
  # bump, rather than assuming one.
  # TEST_TREE goes in via argv, not interpolated into the JS source string (WhiteHat INFO I3,
  # card d4675258, 2f05b3e3 follow-up): a path containing an apostrophe would otherwise break
  # the quoted literal and silently fall onto the pre-bump --minWorkers branch.
  vitest_major="$(node -e "console.log(require(require('path').join(process.argv[1], 'node_modules/vitest/package.json')).version.split('.')[0])" "$TEST_TREE" 2>/dev/null || echo 0)"
  if [ "$vitest_major" -ge 5 ] 2>/dev/null; then
    WORKER_ARGS=(--maxWorkers "$MAX_WORKERS")
  else
    WORKER_ARGS=(--minWorkers 1 --maxWorkers "$MAX_WORKERS")
  fi
  echo "fleet-test.sh: ${WORKER_ARGS[*]} (vitest major ${vitest_major:-unknown}, ${CORES} cores / ${CPU_SLOTS} shared slots)"
else
  echo "fleet-test.sh: --maxWorkers left to the caller"
fi

run_log="$(mktemp)"
# No separate trap here: fleet_test_on_exit (registered once, near the top) already cleans up
# $run_log and $TMPDIR and notifies -- re-registering EXIT here would REPLACE that handler and
# bring back exactly the die()-skips-notify gap this fix closes.
if [ ${#ARGS[@]} -gt 0 ]; then
  npx vitest run ${WORKER_ARGS[@]+"${WORKER_ARGS[@]}"} "${ARGS[@]}" 2>&1 | tee "$run_log"
else
  npx vitest run ${WORKER_ARGS[@]+"${WORKER_ARGS[@]}"} 2>&1 | tee "$run_log"
fi
status="${PIPESTATUS[0]}"

# INCOMPLETE RUN (card 85823628): a run killed outright (OOM/SIGKILL, SIGTERM, or anything else
# that ends the process before vitest prints its own verdict) leaves a log with NO "Test Files ...
# passed/failed" line anywhere -- not the birpc line below, nothing. Checked FIRST: the birpc flake
# always HAS a summary (every test already passed by the time the worker-RPC timeout fires), so a
# log with no summary at all is never that flake, whatever the exit code says. A "0 failed" grep
# against a log like this finds nothing because there was nothing to find, not because it passed.
if is_incomplete_run "$status" "$run_log"
then
  {
    echo
    echo "fleet-test.sh: INCOMPLETE RUN, no summary found (exit $status)."
    echo "  The log has no 'Test Files ... passed/failed' or 'Tests ... passed/failed' line"
    echo "  anywhere -- the run was killed before vitest printed its own verdict. DO NOT read"
    echo "  this as a pass, and it is not the known birpc flake either (that flake always"
    echo "  completes its summary first). Re-run under lighter concurrent load."
  } >&2
elif [ "$status" -ne 0 ] \
  && grep -q 'Timeout calling "onTaskUpdate"' "$run_log" \
  && ! grep -qE '(Test Files|Tests)[[:space:]]+[0-9]+ failed' "$run_log"
then
  {
    echo
    echo "fleet-test.sh: KNOWN BENIGN FLAKE, not a regression (card 54699bbb)."
    echo "  Every test above passed (no 'N failed' in the summary). The nonzero exit ($status)"
    echo "  comes ONLY from vitest's own worker-RPC timeout (birpc's hardcoded 60s bound,"
    echo "  vitest-dev/vitest#6479/#4497/#8164), not from this repo. Re-run for a clean exit"
    echo "  code if you need one; do not treat this run alone as a failed suite."
  } >&2
fi

# LINT RATCHET (card 8fb0aa44). ESLint landed with commit 9783a9d7 and nothing ever called it --
# not this script and not `npm test` (which is `vitest run` and nothing else). 226 errors
# accumulated unnoticed; the weekly audit counted 224 the day before, so the backlog was provably
# still growing while nobody looked.
#
# CORRECTED 2026-09-05 (card 774624c4): this used to add "and there is no .github/workflows", which
# stopped being true on 2026-08-22 -- `.github/workflows/test.yml` landed with 56af7a69, and
# `secret-gate.yml` is older still. THE CONCLUSION IS UNCHANGED, and that is the point of correcting
# the sentence rather than deleting it: CI runs `npm run typecheck` and `npm test`, and NEITHER runs
# ESLint (measured -- no workflow mentions lint or eslint at all, and `npm test` is `vitest run`).
# So this ratchet is still the only thing in the repo that executes the linter. A reader who noticed
# the false clause could reasonably conclude the opposite -- that CI now covers lint and this block
# is redundant -- and delete the one mechanism that actually looks.
#
# It runs ONLY on a full run. The common call is a single test file that finishes in under a
# second, and a 16s lint pass on top of that is a tax on the cheapest, most frequent use -- the
# same reasoning the build marker above uses.
#
# It runs AFTER the suite because the suite is the primary signal: a reader should see the tests
# before a style bound. But its failure is NOT swallowed -- a green suite with a new floating
# promise must not land. See lint-ratchet.sh for why this is a ratchet and not `npm run lint`.
# THE TEST TREE'S COPY, NOT $ROOT'S. $ROOT is the live install, which sits at whatever commit the
# install happens to be on -- linting it would report on code this run is not testing, and would
# pass or fail a gate on the wrong sha. $TEST_TREE is a hard checkout of TARGET, and the script
# derives its own root from its own location, so invoking it there measures exactly what was just
# tested. (Both the script and its baseline are force-added to git despite `store/*` being
# ignored, per the ops-scripts rule -- otherwise neither would exist in this tree.)
if [ ${#ARGS[@]} -eq 0 ] && [ -x "$TEST_TREE/store/lint-ratchet.sh" ]; then
  echo >&2
  "$TEST_TREE/store/lint-ratchet.sh" >&2
  lint_status=$?
  if [ "$lint_status" -ne 0 ] && [ "$status" -eq 0 ]; then
    status="$lint_status"
  fi
fi

TREE_LOCK_RUN_S=$(( $(date +%s) - TREE_LOCK_ACQUIRED_AT ))
fleet_test_log_lock_event run "$TREE_LOCK_WAIT_S" "$TREE_LOCK_RUN_S" "$status"

# RESULT CACHE STORE (card d9fdc25c). Same full-run-only, no-NO-CACHE gate as the lookup above;
# $CACHE_DIR is only set when that gate already passed. Clean = NOT is_incomplete_run (the
# airtight, required case: a killed/incomplete run is never stored) AND no OTHER CPU slot is
# busy right now (best-effort contention proxy, see fleet_test_cache_probe_contention's own
# comment for its stated limits). $status here already includes the lint-ratchet result above.
if [ -n "${CACHE_DIR:-}" ]; then
  _cache_clean=1
  if is_incomplete_run "$status" "$run_log"; then
    _cache_clean=0
  elif ! fleet_test_cache_probe_contention "$CPU_LOCK_PREFIX" "$CPU_SLOTS" "${CPU_SLOT_INDEX:-0}"; then
    _cache_clean=0
  fi
  if [ "$_cache_clean" -eq 1 ]; then
    fleet_test_cache_store "$CACHE_DIR" "$status" "$run_log" 0 "$TARGET" "$CACHE_LOCKFILE_HASH" "$CACHE_SCRIPT_ID" \
      && echo "fleet-test.sh: stored this clean run for reuse at $CACHE_DIR" >&2 \
      || echo "fleet-test.sh: not storing this run for reuse (status $status is not a clean pass)" >&2
  else
    echo "fleet-test.sh: not storing this run for reuse (incomplete or a sibling CPU slot was busy at finish)" >&2
  fi
fi

# Notification itself now happens in the single fleet_test_on_exit EXIT trap (registered once,
# right after $TMPDIR exists), not here -- that is what makes die()'s 15+ early-exit call sites
# notify too, instead of only a run that reaches this line.
exit "$status"
