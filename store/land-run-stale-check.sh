#!/usr/bin/env bash
# land-run-stale-check.sh -- find land-run-journal.sh runs that started and never finished, and
# whose last sign of life is older than the threshold (card 88b67fb4, requirement 3).
#
# A run counts as STALE when: it has a `started` event, it has NO `finished` event, and its most
# recent event (the last `heartbeat`, or `started` itself if no heartbeat ever arrived) is more
# than STALE_AFTER_SECONDS old. That last clause is what a `kill -9` produces: the process is
# simply gone, so no `finished` line is ever written -- the gap IS the signal, not an error path
# that logs anything. heartbeat-consolidated calls this on a schedule and tells the owner + MikroB.
#
# Usage: land-run-stale-check.sh
#        land-run-stale-check.sh --selftest
# Output: one line per stale run, then a summary line `ALERT:yes` / `ALERT:no` (same convention as
#         store/fleet-concurrency-checks.sh, so a caller can branch on the last line alone).
# Exit:   always 0 -- this is a report, not a gate (except --selftest: 0 pass / 1 fail).
#
# DEDUP (card 0c2e1cb2, consumes F3.2/88b67fb4; fix round CYBERSEC NO-GO 40023 + 40025): a run
# CONFIRMED DEAD (owner_liveness() == False) is stale FOREVER -- nothing about it ever changes on
# a later sweep, since the process that could write a `finished` line is gone. Before this, every
# 30-min heartbeat-consolidated round reprinted the SAME dead run_ids it printed last round
# (measured on the real journal: rows up to 32460 min old, i.e. over 22 days, still being reported
# as fresh STALE every single time). A confirmed-dead run_id is now recorded in SEEN_FILE; a later
# sweep prints it as `STALE-SEEN` (informational, does not drive ALERT:yes) instead of `STALE`, so
# a NEWLY-dead run still raises ALERT:yes while an already-reported one does not re-page anyone.
# MALFORMED/UNTRUSTED-FINISH counts are NOT deduped: those indicate an ongoing journal-corruption
# condition (something is still writing bad lines), not a one-time dead-run fact.
#
# Two properties NO-GO 40023/40025 found missing from the first cut, both fixed here:
#
# 1. ONLY A CONFIRMED-DEAD RUN MAY EVER BE SUPPRESSED (CYBERSEC NO-GO 40025 F-2c, "P5"). The
#    age-only fallback path (liveness undeterminable -- no pid recorded, e.g. a line written
#    directly, not through land-run-journal.sh) is NOT proof the run is actually finished or dead,
#    only that it has been quiet past the threshold; it could be a HUNG-but-alive land holding the
#    lock. Before this fix such a run was mixed into the same seen-state bucket as a confirmed-dead
#    one and went silent after a single report, forever. An age-fallback run is now NEVER looked up
#    in or written to SEEN_FILE: it prints STALE and drives ALERT:yes on every single sweep for as
#    long as it stays in that state, exactly like before the dedup existed.
#
# 2. WRITING TO SEEN_FILE IS OPT-IN, GATED BEHIND LAND_RUN_STALE_MARK_SEEN (CYBERSEC NO-GO 40023
#    F-1 / CYBERSEC NO-GO 40025 F-2a, the restart-recovery-note.sh regression): the one-time alert
#    belongs to the ONE caller actually responsible for delivering it (heartbeat-consolidated's
#    D/5 round), not to whichever process happens to run this script first. A plain diagnostic run,
#    or store/restart-recovery-note.sh's own boot-time sweep, must never be able to consume an
#    alert meant for the heartbeat round. By default (LAND_RUN_STALE_MARK_SEEN unset or not "1")
#    this script is READ-ONLY toward SEEN_FILE: it still reads existing entries (so it correctly
#    shows STALE-SEEN once the designated caller HAS marked a run, and does not re-alert on that),
#    but it never adds a NEW entry itself, so an unmarked dead run keeps printing STALE + ALERT:yes
#    on every sweep by every caller until the designated caller (which passes
#    LAND_RUN_STALE_MARK_SEEN=1) actually sees and marks it. The designated caller is
#    heartbeat-consolidated's D/5 invocation (MikroB wires the flag in when applying the D/5 text).
#
# This does NOT close CYBERSEC NO-GO 40025 F-2b ("P3", pre-seeding SEEN_FILE for a run_id ahead of
# its death): that remains a WRITTEN, ACCEPTED DECISION, not a fix -- see the REVIEW on card
# 0c2e1cb2. SEEN_FILE is same-uid-writable store/ state with no cryptographic protection, same
# trust level as the journal itself (land-run-journal.sh's own header makes the identical call for
# forging a `finished` line: "this is NOT tamper-evidence against a forger ... that residual gap
# needs an other-uid writer or a per-run secret never written to disk"). What this fix DOES narrow
# versus before: pre-seeding a run_id has NO effect at all while that run is alive or unconfirmed
# (it is never looked up until the run is independently confirmed dead by THIS script's own
# liveness check), so the attack only works against a run_id the attacker can already observe
# die -- not against an arbitrary future or currently-alive run.
set -uo pipefail

JOURNAL_FILE="${LAND_RUN_JOURNAL_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-runs.jsonl}"
SEEN_FILE="${LAND_RUN_STALE_SEEN_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-run-stale-seen.json}"
STALE_AFTER_SECONDS="${STALE_AFTER_SECONDS:-600}"
MARK_SEEN="${LAND_RUN_STALE_MARK_SEEN:-0}"

if [ "${BASH_SOURCE[0]}" = "${0}" ] && [ "${1:-}" = "--selftest" ]; then
  SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-run-stale-check.sh"
  LRJ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-run-journal.sh"
  fail=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  ok() { echo "  ok   $1"; }
  no() { echo "  FAIL $1"; fail=1; }

  J="$tmp/land-runs.jsonl"
  S="$tmp/seen.json"
  run_check() { LAND_RUN_JOURNAL_FILE="$J" LAND_RUN_STALE_SEEN_FILE="$S" STALE_AFTER_SECONDS="${1:-600}" LAND_RUN_STALE_MARK_SEEN="${2:-0}" bash "$SELF"; }
  journal_start() { LAND_RUN_JOURNAL_FILE="$J" bash "$LRJ" start "$@"; }

  # 1. NO-JOURNAL: unset journal path still reports the distinct no-journal fact, not a bare ALERT:no.
  out="$(LAND_RUN_JOURNAL_FILE="$tmp/does-not-exist.jsonl" LAND_RUN_STALE_SEEN_FILE="$S" bash "$SELF")"
  if echo "$out" | grep -q "^NO-JOURNAL" && echo "$out" | tail -1 | grep -qx "ALERT:no"; then
    ok "missing journal reports NO-JOURNAL + ALERT:no"
  else no "missing journal: got: $out"; fi

  # 2. Confirmed-ALIVE owner (this selftest's own $$, with a real pid_start) is NEVER stale, even
  #    with the threshold forced to 0 -- proves liveness short-circuits age, not merely "happens to
  #    be under threshold" (guards-that-pin-behaviour: vary the input until right/wrong diverge).
  : >"$J"; rm -f "$S"
  alive_run="$(journal_start selftest-script tester - "$$")"
  out="$(run_check 0)"
  if ! echo "$out" | grep -q "^STALE run_id=$alive_run "; then
    ok "alive owner never reported STALE (threshold=0)"
  else no "alive owner was reported stale: $out"; fi

  # 3. Confirmed-DEAD owner: spawn and reap a real child, then record it as the run's owner. First
  #    sweep (the designated caller, MARK_SEEN=1) must report it STALE and raise ALERT:yes; the
  #    SAME sweep must leave a STALE-SEEN entry for a THIRD sweep to key off.
  ( sleep 0.05 ) & dead_pid=$!
  wait "$dead_pid" 2>/dev/null
  : >"$J"; rm -f "$S"
  dead_run="$(journal_start selftest-script tester cardX "$dead_pid")"
  out="$(run_check 600 1)"
  if echo "$out" | grep -q "^STALE run_id=$dead_run " && echo "$out" | tail -1 | grep -qx "ALERT:yes"; then
    ok "dead owner reported STALE + ALERT:yes on first sweep"
  else no "dead owner first sweep: got: $out"; fi

  # 4. SECOND sweep (still the designated caller, MARK_SEEN=1), same journal+seen: the dead run
  #    must now print as STALE-SEEN, not STALE, and must NOT drive ALERT:yes on its own (the
  #    actual bug this card fixes: re-reported forever).
  out2="$(run_check 600 1)"
  if echo "$out2" | grep -q "^STALE-SEEN run_id=$dead_run " && ! echo "$out2" | grep -q "^STALE run_id=$dead_run " && echo "$out2" | tail -1 | grep -qx "ALERT:no"; then
    ok "dead owner suppressed to STALE-SEEN + ALERT:no on second sweep (no re-page)"
  else no "second sweep: got: $out2"; fi

  # 5. A SECOND, NEW dead run on the THIRD sweep still raises ALERT:yes (the dedup must not become
  #    a permanent silence switch for every future dead run, only for ones already reported).
  ( sleep 0.05 ) & dead_pid2=$!
  wait "$dead_pid2" 2>/dev/null
  dead_run2="$(journal_start selftest-script tester cardY "$dead_pid2")"
  out3="$(run_check 600 1)"
  if echo "$out3" | grep -q "^STALE run_id=$dead_run2 " && echo "$out3" | grep -q "^STALE-SEEN run_id=$dead_run " && echo "$out3" | tail -1 | grep -qx "ALERT:yes"; then
    ok "a NEW dead run still raises ALERT:yes while the old one stays suppressed"
  else no "third sweep: got: $out3"; fi

  # 8. F-1/F-2a fix (CYBERSEC NO-GO 40023 / 40025): a READ-ONLY sweep (no MARK_SEEN, exactly what
  #    store/restart-recovery-note.sh or a manual diagnostic run does) must NOT consume the
  #    one-time alert -- the dispatch's own acceptance scenario, verbatim: "restart-note run first,
  #    then the heartbeat sweep still alerts once".
  ( sleep 0.05 ) & dead_pid4=$!
  wait "$dead_pid4" 2>/dev/null
  : >"$J"; rm -f "$S"
  dead_run4="$(journal_start selftest-script tester cardZ "$dead_pid4")"
  restart_out1="$(run_check)"  # read-only (MARK_SEEN defaults to 0) -- simulates restart-recovery-note.sh
  if echo "$restart_out1" | grep -q "^STALE run_id=$dead_run4 " && echo "$restart_out1" | tail -1 | grep -qx "ALERT:yes"; then
    ok "a read-only (no MARK_SEEN) sweep still sees a fresh dead run as STALE + ALERT:yes"
  else no "read-only sweep #1: got: $restart_out1"; fi
  heartbeat_out="$(run_check 600 1)"  # the designated caller marks it
  if echo "$heartbeat_out" | grep -q "^STALE run_id=$dead_run4 " && echo "$heartbeat_out" | tail -1 | grep -qx "ALERT:yes"; then
    ok "the designated heartbeat sweep still alerts once -- the earlier read-only run did NOT consume it"
  else no "heartbeat sweep: got: $heartbeat_out"; fi
  restart_out2="$(run_check)"  # read-only again, after the heartbeat marked it
  if echo "$restart_out2" | grep -q "^STALE-SEEN run_id=$dead_run4 " && echo "$restart_out2" | tail -1 | grep -qx "ALERT:no"; then
    ok "a later read-only sweep sees STALE-SEEN once the designated caller has marked it (visibility preserved, no re-page)"
  else no "read-only sweep #2: got: $restart_out2"; fi

  # 9. P5 fix (CYBERSEC NO-GO 40025 F-2c): an UNCONFIRMED-liveness run (no pid recorded -- liveness
  #    cannot be proven, only quiet past the threshold) is NEVER suppressed, even across repeated
  #    sweeps BY THE DESIGNATED CALLER (MARK_SEEN=1). Only a CONFIRMED-dead owner may ever be
  #    deduped. Written directly (not via land-run-journal.sh start), since the CLI's own pid
  #    validation refuses an empty/non-numeric caller-pid rather than recording an unconfirmable one.
  : >"$J"; rm -f "$S"
  unconfirmed_rid="unconfirmed-test-$RANDOM"
  old_ts=$(( $(date -u +%s) - 700 ))
  printf '{"run_id":"%s","event":"started","script":"selftest-script","agent":"tester","card":"-","ts":%s,"pid":null,"pid_start":"0"}\n' "$unconfirmed_rid" "$old_ts" >>"$J"
  u1="$(run_check 600 1)"
  if echo "$u1" | grep -q "^STALE run_id=$unconfirmed_rid " && echo "$u1" | tail -1 | grep -qx "ALERT:yes"; then
    ok "unconfirmed-liveness aged run reported STALE on first sweep"
  else no "unconfirmed-liveness sweep #1: got: $u1"; fi
  u2="$(run_check 600 1)"
  if echo "$u2" | grep -q "^STALE run_id=$unconfirmed_rid " && ! echo "$u2" | grep -q "^STALE-SEEN run_id=$unconfirmed_rid " && echo "$u2" | tail -1 | grep -qx "ALERT:yes"; then
    ok "unconfirmed-liveness run is NEVER suppressed, even with MARK_SEEN=1 on every sweep"
  else no "unconfirmed-liveness sweep #2 wrongly suppressed: got: $u2"; fi

  # 10. card 40cfee40 (legacy stale dedup): a `started` line with NO "pid" KEY at all (the shape a
  #     pre-pid-tracking land-run-journal.sh wrote, as opposed to #9's explicit "pid":null, which
  #     keeps re-alerting forever by design) is a DIFFERENT case from #9: it CAN be deduped, under
  #     its own LEGACY/LEGACY-SEEN label, not the plain STALE/STALE-SEEN one -- the two must never
  #     be printed under the same word, so a reader can tell "no pid ever existed for this format"
  #     apart from "proven dead".
  : >"$J"; rm -f "$S"
  legacy_rid="legacy-test-$RANDOM"
  legacy_ts=$(( $(date -u +%s) - 700 ))
  printf '{"run_id":"%s","event":"started","script":"selftest-script","agent":"tester","card":"-","ts":%s}\n' "$legacy_rid" "$legacy_ts" >>"$J"
  l1="$(run_check 600 1)"
  if echo "$l1" | grep -q "^LEGACY run_id=$legacy_rid " && ! echo "$l1" | grep -q "^STALE run_id=$legacy_rid " && echo "$l1" | tail -1 | grep -qx "ALERT:yes"; then
    ok "legacy (no-pid-key) started line reported LEGACY, not STALE, + ALERT:yes on first sweep"
  else no "legacy sweep #1: got: $l1"; fi
  l2="$(run_check 600 1)"
  if echo "$l2" | grep -q "^LEGACY-SEEN run_id=$legacy_rid " && ! echo "$l2" | grep -q "^LEGACY run_id=$legacy_rid " && echo "$l2" | tail -1 | grep -qx "ALERT:no"; then
    ok "legacy run suppressed to LEGACY-SEEN + ALERT:no on second sweep (the actual bug this card fixes: re-reported forever)"
  else no "legacy sweep #2: got: $l2"; fi

  # 11. card 40cfee40 (legacy finish, UNTRUSTED-FINISH count=5 symptom): a `finished` line paired
  #     with a legacy (no-pid-key) `started` line for the SAME run_id is not forgery evidence --
  #     there was never a pid to check against -- so it must NOT add to UNTRUSTED-FINISH, and the
  #     run must not be reported STALE/LEGACY either (it did, textually, finish). Mutation control
  #     folded into test 7 below proves a CURRENT (pid-bearing) run's forged finish still counts.
  : >"$J"; rm -f "$S"
  legacy_fin_rid="legacy-finish-test-$RANDOM"
  printf '{"run_id":"%s","event":"started","script":"selftest-script","agent":"tester","card":"-","ts":%s}\n' "$legacy_fin_rid" "$(( $(date -u +%s) - 700 ))" >>"$J"
  printf '{"run_id":"%s","event":"finished","ts":%s}\n' "$legacy_fin_rid" "$(date -u +%s)" >>"$J"
  lf="$(run_check 600 1)"
  if ! echo "$lf" | grep -q "run_id=$legacy_fin_rid " && ! echo "$lf" | grep -q "^UNTRUSTED-FINISH" && echo "$lf" | tail -1 | grep -qx "ALERT:no"; then
    ok "a legacy started+finished pair is treated as closed, not counted as UNTRUSTED-FINISH, not reported STALE/LEGACY"
  else no "legacy finish pair: got: $lf"; fi

  # 12. CYBERSEC NO-GO 44692 B-1: a duplicate `started` line for the SAME run_id -- one pid-bearing
  #     (real identity), one legacy-shaped (no pid key) -- must NEVER flip the run to legacy. If it
  #     did, the legacy branch would trust any finish line without checking its pid, silently
  #     honoring a forged finish against a run that DOES have a real pid to check. This must stay
  #     UNTRUSTED-FINISH + ALERT:yes, same as a single pid-bearing started line would, and must go
  #     RED if the "exactly one started record" requirement is reverted to a per-record flag.
  ( sleep 0.05 ) & dup_pid=$!
  wait "$dup_pid" 2>/dev/null
  : >"$J"; rm -f "$S"
  dup_rid="$(journal_start selftest-script tester - "$dup_pid")"
  printf '{"run_id":"%s","event":"started","script":"selftest-script","agent":"tester","card":"-","ts":%s}\n' "$dup_rid" "$(date -u +%s)" >>"$J"
  printf '{"run_id":"%s","event":"finished","ts":%s,"pid":1,"pid_start":"1"}\n' "$dup_rid" "$(date -u +%s)" >>"$J"
  dup_out="$(run_check)"
  if echo "$dup_out" | grep -q "^UNTRUSTED-FINISH count=1 " && echo "$dup_out" | tail -1 | grep -qx "ALERT:yes" \
     && ! echo "$dup_out" | grep -q "^LEGACY"; then
    ok "duplicate started line (one pid-bearing, one legacy-shaped) never flips the run to legacy -- forged finish still caught"
  else no "duplicate-started/forged-finish: got: $dup_out"; fi

  # 6. MALFORMED detection still fires (unaffected by the dedup change) and is NOT itself deduped --
  #    it must re-raise ALERT:yes on every sweep while the bad line is still there.
  : >"$J"; rm -f "$S"
  echo 'not json at all' >"$J"
  out="$(run_check)"
  out_again="$(run_check)"
  if echo "$out" | grep -q "^MALFORMED count=1 " && echo "$out" | tail -1 | grep -qx "ALERT:yes" \
     && echo "$out_again" | grep -q "^MALFORMED count=1 " && echo "$out_again" | tail -1 | grep -qx "ALERT:yes"; then
    ok "MALFORMED fires on every sweep, not deduped"
  else no "malformed: first=$out second=$out_again"; fi

  # 7. UNTRUSTED-FINISH: a forged finished line (wrong pid) still detected.
  ( sleep 0.05 ) & dead_pid3=$!
  wait "$dead_pid3" 2>/dev/null
  : >"$J"; rm -f "$S"
  forged_run="$(journal_start selftest-script tester - "$dead_pid3")"
  printf '{"run_id":"%s","event":"finished","ts":%s,"pid":1,"pid_start":"1"}\n' "$forged_run" "$(date -u +%s)" >>"$J"
  out="$(run_check)"
  if echo "$out" | grep -q "^UNTRUSTED-FINISH count=1 "; then
    ok "forged finished line detected as UNTRUSTED-FINISH"
  else no "untrusted-finish: got: $out"; fi

  if [ "$fail" -eq 0 ]; then echo "selftest: PASS"; else echo "selftest: FAIL"; fi
  exit "$fail"
fi

# WhiteHat NO-GO 28731, L2: a missing journal (or a directory in its place, which `-f` also
# excludes) used to print a bare "ALERT:no" -- indistinguishable from "checked, genuinely zero
# runs". A deleted journal is a DIFFERENT fact (nothing to check at all, possibly covering up an
# incident) and must say so, even though the verdict itself stays ALERT:no (there is nothing to
# be stale).
if [ ! -f "$JOURNAL_FILE" ]; then
  echo "NO-JOURNAL path=$JOURNAL_FILE -- no journal file found, nothing to check (not the same as a checked, zero-runs journal)"
  echo "ALERT:no"
  exit 0
fi

# WhiteHat M2 (card 88b67fb4 delta): one malformed journal line used to kill this whole script
# with an uncaught traceback and NO "ALERT:" line at all -- D/5's caller branches on ALERT:yes /
# ALERT:no, so a crash with neither reads as silent-quiet, not as "something is wrong". Every line
# is now type-checked on its own (never trusted past json.loads succeeding); a bad line is SKIPPED
# for run-state purposes but COUNTED, and any count > 0 forces ALERT:yes on its own -- a journal an
# agent can corrupt one line of is itself something to flag, not something to quietly tolerate. The
# whole body also runs under one more try/except so a bug here can never again come back as a
# missing final line.
python3 -c '
import json, os, sys, time

journal_file = sys.argv[1]
seen_file = sys.argv[3]
mark_seen = sys.argv[4] in ("1", "true", "yes")

def _load_seen(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return {str(k): v for k, v in data.items()}
    except Exception:
        pass
    return {}

def _save_seen(path, seen):
    try:
        tmp = f"{path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(seen, f)
        os.replace(tmp, path)
    except Exception:
        pass  # best-effort, same as the journal writes this script only reads

# WhiteHat NO-GO 28823 (card 88b67fb4, re-gate of 28731), B-new BLOCKING: the age-only threshold
# flags most HEALTHY landings as STALE, because the land scripts write no periodic heartbeat (a
# heartbeat only happens on a lost-push-race retry) and a real landing commonly runs 13-23 minutes,
# well past the 600s default -- paging the owner + Peti for ordinary, still-running work. Fix: a
# run with a recorded owner pid/pid_start is "alive" when `kill -0 <pid>` succeeds AND the current
# /proc/<pid> creation stamp still matches the one recorded at start time (rules out a reused pid
# taken over by an unrelated later process) -- an alive, matching owner is NEVER stale regardless
# of age. A confirmed-DEAD owner is stale IMMEDIATELY, not after waiting out the threshold (this
# also catches a killed lander at the next sweep instead of up to 10 minutes later). Only when
# liveness cannot be determined at all (no pid recorded -- e.g. a line written directly, not
# through land-run-journal.sh) does this fall back to the original age-based check.
# Card 9d1ee327 (CYBERSEC NO-GO 28823 LOW item 3): the inode mtime of /proc/<pid> (what
# `stat -c %Y` reads, the previous implementation here) is NOT the real process start time --
# measured: 36 of 217 live pids differed from the real starttime while each individual reading
# stayed STABLE over a 90s window, so this was not transient noise, just the wrong signal.
# /proc/<pid>/stat field 22 (starttime, clock ticks since boot) is the kernel own, unambiguous
# answer, and land-run-journal.sh `start`/`finish` now record THAT value, so this read must use
# the identical derivation or every recorded pid_start would mismatch the current one on its very
# first comparison. The comm field (2nd, in parens) can itself contain spaces or parentheses, so
# this splits on the LAST closing paren rather than counting raw whitespace-separated fields from
# the start of the line -- same reasoning as land-run-journal.sh _lrj_proc_starttime.
def _pid_start_now(pid):
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as f:
            data = f.read()
        rest = data.rsplit(")", 1)[1].split()
        return rest[19]
    except Exception:
        return None

def _pid_alive(pid):
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_int <= 0:
        return False  # pid 0/negative is never a real owner; signalling 0 hits our own process group
    try:
        os.kill(pid_int, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # process exists (we just cannot signal it -- different uid), still alive
    except Exception:
        return False
    return True

def owner_liveness(pid, pid_start):
    # Returns True (confirmed alive, same process), False (confirmed dead/replaced), or None
    # (cannot determine -- caller falls back to the age-based check).
    if pid is None:
        return None
    if not _pid_alive(pid):
        return False
    if not pid_start or pid_start in ("0", 0, ""):
        return None  # no trustworthy start-stamp recorded -- cannot confirm identity, not liveness
    cur = _pid_start_now(pid)
    if cur is None:
        return None
    return str(cur) == str(pid_start)

def is_valid(rec):
    if not isinstance(rec, dict):
        return False
    rid = rec.get("run_id")
    if not isinstance(rid, (str, int)) or str(rid) == "":
        return False
    event = rec.get("event")
    if event not in ("started", "heartbeat", "finished"):
        return False
    ts = rec.get("ts", 0)
    if ts is not None and not isinstance(ts, (int, float)):
        return False
    return True

try:
    # WhiteHat NO-GO 28731, L2: STALE_AFTER_SECONDS=<non-numeric> used to crash here with an
    # unhandled ValueError, OUTSIDE this try block -- no ALERT line at all, the exact "crashed
    # silently" failure mode M2 already fixed for malformed journal LINES, just reachable through
    # a different input. Parsing it inside the try makes a bad threshold land in the same
    # guaranteed-final-ALERT-line path as every other internal failure.
    threshold = int(sys.argv[2])
    records = []
    malformed = 0

    with open(journal_file, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                malformed += 1
                continue
            if not is_valid(rec):
                malformed += 1
                continue
            records.append(rec)

    # First pass: collect the `started` pid/pid_start recorded for each run_id -- this is the only event the
    # ORIGINATING land script itself ever writes with a verified identity (land-run-journal.sh
    # binds it to the caller process group at write time). A `finished` line is only trustworthy
    # if it carries the SAME pid/pid_start back (QA FAIL 28614, card 88b67fb4 delta): a raw
    # a raw append of a fabricated finished line bypasses land-run-journal.sh entirely, so it
    # never gets those fields filled in correctly, and is caught here instead.
    started_identity = {}  # run_id -> (pid, pid_start)
    started_count = {}  # run_id -> number of `started` records seen for it
    legacy_started = {}  # run_id -> True when the `started` line predates pid tracking entirely
    runs = {}  # run_id -> {trusted_finished, last_ts, script, agent, card, started_ts}
    for rec in records:
        if rec.get("event") != "started":
            continue
        rid = str(rec.get("run_id"))
        started_identity[rid] = (rec.get("pid"), rec.get("pid_start"))
        started_count[rid] = started_count.get(rid, 0) + 1
        # card 40cfee40: a run started by a pre-pid-tracking version of land-run-journal.sh has no
        # "pid" KEY at all in its `started` line -- distinct from a current-format line that has the
        # key but recorded null (e.g. an unconfirmable caller-pid), which must keep re-alerting
        # forever (CYBERSEC NO-GO 40025 F-2c) because it COULD still be a hung-but-alive land. A
        # legacy line can never produce a future trustworthy finish either way (the land script that
        # wrote it predates the pid fields), so it is eligible for its own one-time dedup instead.
        # CYBERSEC NO-GO 44692 B-1: this must NOT be decided per-record (the last `started` line for
        # a run_id would otherwise win), because a second, duplicate `started` line for the SAME
        # run_id -- with or without a pid key -- would then flip a pid-bearing run to legacy and let
        # the legacy branch below trust any finish line without checking its pid. A run is legacy
        # only when there is EXACTLY ONE `started` record for it, and that one record lacks the pid
        # key; a duplicate started line always disqualifies legacy status, regardless of its own
        # shape, so the pid/pid_start check keeps judging the finish.
        legacy_started[rid] = started_count[rid] == 1 and "pid" not in rec
        r = runs.setdefault(rid, {"last_ts": 0})
        ts = rec.get("ts", 0) or 0
        r["last_ts"] = max(r["last_ts"], ts)
        r["script"] = rec.get("script", "?")
        r["agent"] = rec.get("agent", "?")
        r["card"] = rec.get("card", "-")
        r["started_ts"] = ts

    untrusted_finish = 0
    for rec in records:
        event = rec.get("event")
        if event == "started":
            continue
        rid = str(rec.get("run_id"))
        r = runs.setdefault(rid, {"last_ts": 0})
        ts = rec.get("ts", 0) or 0
        if event == "heartbeat":
            r["last_ts"] = max(r["last_ts"], ts)
        elif event == "finished":
            want = started_identity.get(rid)
            got = (rec.get("pid"), rec.get("pid_start"))
            if want is not None and want == got and want[0] is not None:
                r["trusted_finished"] = True
                r["last_ts"] = max(r["last_ts"], ts)
            elif legacy_started.get(rid):
                # card 40cfee40: this run OWN started line predates pid tracking, so there is no
                # pid to match against in the first place -- this is not evidence of a forged finish,
                # just an old-format pair that happens to have a (textually matching run_id) finish.
                # Only a run whose started line DOES carry a pid falls through to the untrusted-finish
                # branch below, so a forged finish against a current, pid-bearing run is still caught
                # (no regression on the "wrong pid is still UNTRUSTED" requirement).
                r["trusted_finished"] = True
                r["last_ts"] = max(r["last_ts"], ts)
            else:
                # Does NOT extend last_ts and does NOT count as finished -- an untrusted finished
                # line must never make a genuinely stale/killed run look fresh or done.
                untrusted_finish += 1

    now = time.time()
    stale = []
    for rid, r in runs.items():
        if r.get("trusted_finished"):
            continue
        if "started_ts" not in r:
            continue  # a heartbeat/finished line with no matching started line -- nothing to flag
        age = now - r["last_ts"]
        pid, pid_start = started_identity.get(rid, (None, None))
        alive = owner_liveness(pid, pid_start)
        if alive is True:
            continue  # confirmed alive, same process as started it -- never stale, regardless of age
        if alive is False:
            stale.append((rid, r, age, "dead"))  # confirmed dead/replaced -- stale now, not after
            continue                             # the threshold; eligible for dedup
        # card 40cfee40: a legacy (pre-pid-tracking) started line with no finish of any kind can
        # never gain a trustworthy liveness signal -- the land script that wrote it predates the
        # pid fields entirely, so `alive` is permanently None for it, for a reason unrelated to the
        # F-2c "might still be a hung-but-alive land" concern below. Eligible for the SAME one-time
        # dedup as a confirmed-dead run (reported once, then ignored), just under its own label so
        # the two evidentiary strengths ("proven dead" vs "format predates proof") are never
        # conflated in the output.
        if legacy_started.get(rid):
            stale.append((rid, r, age, "legacy"))
            continue
        # alive is None and not legacy: liveness undeterminable (no pid recorded) -- fall back to
        # age alone. NOT eligible for dedup (CYBERSEC NO-GO 40025 F-2c): we have no proof this run
        # is actually dead, only that it has been quiet -- it could be a hung-but-alive land. It
        # must keep alerting every sweep for as long as it stays in this state.
        if age > threshold:
            stale.append((rid, r, age, None))

    seen = _load_seen(seen_file)
    now_int = int(now)
    newly_marked = []
    any_fresh_stale = False
    for rid, r, age, category in sorted(stale, key=lambda x: -x[2]):
        script = r["script"]; agent = r["agent"]; card = r["card"]
        dedupable = category in ("dead", "legacy")
        label = "STALE" if category != "legacy" else "LEGACY"
        if dedupable and rid in seen:
            reported_min_ago = max(0, (now_int - int(seen[rid])) / 60)
            print(f"{label}-SEEN run_id={rid} script={script} agent={agent} card={card} age_min={age/60:.1f} first_reported_min_ago={reported_min_ago:.1f}")
        else:
            print(f"{label} run_id={rid} script={script} agent={agent} card={card} age_min={age/60:.1f}")
            any_fresh_stale = True
            # Only the designated caller (LAND_RUN_STALE_MARK_SEEN=1) may consume a dedupable
            # (confirmed-dead or legacy) run one-time alert; a read-only caller sees it as fresh
            # every time until that designated caller marks it (CYBERSEC NO-GO 40023 F-1 / 40025
            # F-2a; the same opt-in gating now also covers the legacy category).
            if dedupable and mark_seen:
                newly_marked.append(rid)

    if newly_marked:
        seen.update({rid: now_int for rid in newly_marked})
        _save_seen(seen_file, seen)

    if malformed:
        print(f"MALFORMED count={malformed} -- one or more journal lines could not be parsed/validated; treated as a stale-equivalent signal")
    if untrusted_finish:
        print(f"UNTRUSTED-FINISH count={untrusted_finish} -- a finished line did not match the recorded pid/pid_start for its run; not honored as a finish")

    print("ALERT:yes" if (any_fresh_stale or malformed or untrusted_finish) else "ALERT:no")
except Exception as e:
    print(f"ERROR: land-run-stale-check crashed: {e}", file=sys.stderr)
    print("ALERT:yes")
' "$JOURNAL_FILE" "$STALE_AFTER_SECONDS" "$SEEN_FILE" "$MARK_SEEN"
