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
# DEDUP (card 0c2e1cb2, consumes F3.2/88b67fb4): a run confirmed DEAD (owner_liveness() == False)
# is stale FOREVER -- nothing about it ever changes on a later sweep, since the process that could
# write a `finished` line is gone. Before this, every 30-min heartbeat-consolidated round reprinted
# the SAME dead run_ids it printed last round (measured on the real journal: rows up to 32460 min
# old, i.e. over 22 days, still being reported as fresh STALE every single time). Each confirmed-
# dead or age-fallback-stale run_id is now recorded in SEEN_FILE on first report; a later sweep
# prints it as `STALE-SEEN` (informational, does not drive ALERT:yes) instead of `STALE`, so a
# NEWLY-dead run still raises ALERT:yes while an already-reported one does not re-page anyone.
# MALFORMED/UNTRUSTED-FINISH counts are NOT deduped: those indicate an ongoing journal-corruption
# condition (something is still writing bad lines), not a one-time dead-run fact.
set -uo pipefail

JOURNAL_FILE="${LAND_RUN_JOURNAL_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-runs.jsonl}"
SEEN_FILE="${LAND_RUN_STALE_SEEN_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-run-stale-seen.json}"
STALE_AFTER_SECONDS="${STALE_AFTER_SECONDS:-600}"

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
  run_check() { LAND_RUN_JOURNAL_FILE="$J" LAND_RUN_STALE_SEEN_FILE="$S" STALE_AFTER_SECONDS="${1:-600}" bash "$SELF"; }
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
  #    sweep must report it STALE and raise ALERT:yes; the SAME sweep must leave a STALE-SEEN entry
  #    for a THIRD sweep to key off.
  ( sleep 0.05 ) & dead_pid=$!
  wait "$dead_pid" 2>/dev/null
  : >"$J"; rm -f "$S"
  dead_run="$(journal_start selftest-script tester cardX "$dead_pid")"
  out="$(run_check)"
  if echo "$out" | grep -q "^STALE run_id=$dead_run " && echo "$out" | tail -1 | grep -qx "ALERT:yes"; then
    ok "dead owner reported STALE + ALERT:yes on first sweep"
  else no "dead owner first sweep: got: $out"; fi

  # 4. SECOND sweep, same journal+seen: the dead run must now print as STALE-SEEN, not STALE, and
  #    must NOT drive ALERT:yes on its own (the actual bug this card fixes: re-reported forever).
  out2="$(run_check)"
  if echo "$out2" | grep -q "^STALE-SEEN run_id=$dead_run " && ! echo "$out2" | grep -q "^STALE run_id=$dead_run " && echo "$out2" | tail -1 | grep -qx "ALERT:no"; then
    ok "dead owner suppressed to STALE-SEEN + ALERT:no on second sweep (no re-page)"
  else no "second sweep: got: $out2"; fi

  # 5. A SECOND, NEW dead run on the THIRD sweep still raises ALERT:yes (the dedup must not become
  #    a permanent silence switch for every future dead run, only for ones already reported).
  ( sleep 0.05 ) & dead_pid2=$!
  wait "$dead_pid2" 2>/dev/null
  dead_run2="$(journal_start selftest-script tester cardY "$dead_pid2")"
  out3="$(run_check)"
  if echo "$out3" | grep -q "^STALE run_id=$dead_run2 " && echo "$out3" | grep -q "^STALE-SEEN run_id=$dead_run " && echo "$out3" | tail -1 | grep -qx "ALERT:yes"; then
    ok "a NEW dead run still raises ALERT:yes while the old one stays suppressed"
  else no "third sweep: got: $out3"; fi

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
    runs = {}  # run_id -> {trusted_finished, last_ts, script, agent, card, started_ts}
    for rec in records:
        if rec.get("event") != "started":
            continue
        rid = str(rec.get("run_id"))
        started_identity[rid] = (rec.get("pid"), rec.get("pid_start"))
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
            stale.append((rid, r, age))  # confirmed dead/replaced -- stale now, not after the threshold
            continue
        # alive is None: liveness undeterminable (no pid recorded) -- fall back to age alone
        if age > threshold:
            stale.append((rid, r, age))

    seen = _load_seen(seen_file)
    now_int = int(now)
    new_stale = []
    for rid, r, age in sorted(stale, key=lambda x: -x[2]):
        script = r["script"]; agent = r["agent"]; card = r["card"]
        if rid in seen:
            reported_min_ago = max(0, (now_int - int(seen[rid])) / 60)
            print(f"STALE-SEEN run_id={rid} script={script} agent={agent} card={card} age_min={age/60:.1f} first_reported_min_ago={reported_min_ago:.1f}")
        else:
            print(f"STALE run_id={rid} script={script} agent={agent} card={card} age_min={age/60:.1f}")
            new_stale.append(rid)

    if new_stale:
        seen.update({rid: now_int for rid in new_stale})
        _save_seen(seen_file, seen)

    if malformed:
        print(f"MALFORMED count={malformed} -- one or more journal lines could not be parsed/validated; treated as a stale-equivalent signal")
    if untrusted_finish:
        print(f"UNTRUSTED-FINISH count={untrusted_finish} -- a finished line did not match the recorded pid/pid_start for its run; not honored as a finish")

    print("ALERT:yes" if (new_stale or malformed or untrusted_finish) else "ALERT:no")
except Exception as e:
    print(f"ERROR: land-run-stale-check crashed: {e}", file=sys.stderr)
    print("ALERT:yes")
' "$JOURNAL_FILE" "$STALE_AFTER_SECONDS" "$SEEN_FILE"
