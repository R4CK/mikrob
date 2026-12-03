#!/usr/bin/env bash
# Self-test for store/mopsion-suite-run.sh (card 5af57bd7).
#
# Run: bash store/mopsion-suite-run.selftest.sh
# Exit: 0 = all pass, 1 = a failure.
#
# HERMETIC: never runs the real suite (60-90 minutes) and never posts to the real board. Slots are
# held by plain `flock` holders under a temp prefix, and the API is pointed at a closed port so the
# best-effort comment path takes its failure branch -- which is itself worth exercising, since a
# comment must never be able to fail a test run.
#
# The probe for "did it get a slot" is an agent name with no worktree: the script acquires FIRST and
# only then resolves the worktree, so exit 3 with the worktree message proves acquisition, without
# starting vitest. The two exit-3 reasons are told apart by their stderr text, deliberately -- an
# exit code alone would make "queued out" and "acquired but nowhere to run" the same observation.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$HERE/mopsion-suite-run.sh"
pass=0; fail=0
ok()  { printf '  [ok ] %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  [FAIL] %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

TMP="$(mktemp -d)"
PREFIX="$TMP/slot"
HOLDERS=()
cleanup() { for p in "${HOLDERS[@]:-}"; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done; rm -rf "$TMP"; }
trap cleanup EXIT

# D1 (card c0408a1c): mopsion-suite-run.sh now refuses outright when the caller's cwd is a marveen
# checkout (this selftest script itself lives in one). None of the cases below are testing D1
# specifically -- those get their own cases further down, using explicit subshell `cd`s -- so the
# WHOLE file runs from $TMP (never under marveen) to keep every existing case's cwd legitimate.
cd "$TMP" || exit 1

# Common env: temp slots, a closed port for the API, no waiting to speak of.
#
# Card 18cd7193: MIN_AVAIL_MB is NOT mocked here, and mopsion-suite-run.sh defaults it to 4096 and
# reads the REAL /proc/meminfo unless both CLEANCORE_SUITE_MEMINFO and CLEANCORE_SUITE_MIN_AVAIL_MB
# are overridden. 39 of the 45 real-script invocations in this file rely on env_common alone, so
# every one of them silently depended on this box's ACTUAL free memory staying above 4096MB for the
# whole run -- despite the file's own header calling itself HERMETIC. Measured: forcing
# MIN_AVAIL_MB above the real MemAvailable flips ANY of those cases from their expected slot/
# worktree/card outcome to "not enough memory -- queueing" instead (confirmed live: rc=3, "not
# enough free memory... 15278MB available, 999999MB needed"). Under a full-suite land (three
# concurrent fleet-test runs, each a real vitest process) the real MemAvailable can plausibly dip
# below 4096MB for a moment, which would non-deterministically fail whichever of these 39 cases
# happened to run during that dip -- exactly the symptom in 2f282a31/18cd7193 (red only under
# full-suite load, 80/80 green standalone, no single case name reproducible). Disabling the
# precondition by default makes every ordinary (non-memory) case immune to the real box's memory
# state; the handful of cases that deliberately test the memory precondition (below) already set
# their OWN CLEANCORE_SUITE_MIN_AVAIL_MB after this array, which wins (later env assignment).
env_common=(
  "CLEANCORE_SUITE_LOCK_PREFIX=$PREFIX"
  "CLEANCORE_SUITE_API=http://127.0.0.1:9"      # discard port: always refused, never hangs
  "CLEANCORE_SUITE_POLL_S=1"
  "CLEANCORE_SUITE_MIN_AVAIL_MB=0"
)

fake_meminfo() { # $1 = MemAvailable in kB
  local f="$TMP/meminfo-$1"
  printf 'MemTotal:       24609416 kB
MemFree:         1850872 kB
MemAvailable:   %s kB
' "$1" > "$f"
  echo "$f"
}

hold_slot() { # $1 = slot number -- takes it and sleeps until killed
  ( exec 9>"${PREFIX}-${1}.lock"; flock 9; sleep 300 ) &
  HOLDERS+=("$!")
  sleep 0.5
}

# --- 1. usage --------------------------------------------------------------------------------
bash "$RUN" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && ok "no agent -> exit 2 (usage)" || bad "no-agent exit $rc, want 2"

# --- 1b. card 22835648 (Rename 1/3): MIKROB_SUITE_* wins over CLEANCORE_SUITE_*, and the retired
# name still works with a warning. The shared precedence logic itself is exhaustively unit-tested
# in env-compat-lib.selftest.sh; this just proves THIS caller actually wired it in, using SLOTS as
# the representative (all 12 SUITE_* vars go through the exact same env_compat_get call shape).
out="$(env "${env_common[@]}" MIKROB_SUITE_SLOTS=1 CLEANCORE_SUITE_SLOTS=99 MIKROB_SUITE_WAIT_MAX_S=5 \
  bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "MIKROB_SUITE_SLOTS (new name) is actually read, not ignored in favour of the old one"
else
  bad "new name MIKROB_SUITE_SLOTS did not take effect" "rc=$rc out=$out"
fi

out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if echo "$out" | grep -q 'CLEANCORE_SUITE_LOCK_PREFIX is deprecated, use \$MIKROB_SUITE_LOCK_PREFIX'; then
  ok "the retired CLEANCORE_SUITE_* name still works and warns which new name to use"
else
  bad "retired name did not warn as expected" "out=$out"
fi

# --- 2. a FREE slot is taken, and taken SILENTLY ----------------------------------------------
# The routine case must not comment: a notice that fires on healthy traffic is one people learn to
# skip. Proven by the absence of the queueing line, with acquisition proven by the worktree error.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "a free slot is acquired (reached the worktree step)"
else
  bad "did not acquire a free slot" "rc=$rc out=$out"
fi
echo "$out" | grep -q 'queueing' \
  && bad "it announced queueing while a slot was FREE" "$out" \
  || ok "the routine case is silent -- no queueing notice when a slot is free"

# --- 2b. card 18cd7193: an ordinary (non-memory) case is immune to the REAL box's memory state ---
# Points CLEANCORE_SUITE_MEMINFO at a fixture reporting a critically low MemAvailable -- with NO
# per-case MIN_AVAIL_MB override, so this exercises exactly what env_common's own default must
# supply. Before the fix, this box's real memory being ample was the only reason case 2 above
# passed; this fixture proves the result no longer depends on that at all.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 1)" \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && ! echo "$out" | grep -q 'not enough'; then
  ok "card 18cd7193: a critically-low MemAvailable does not block an ordinary case (env_common disables the precondition by default)"
else
  bad "card 18cd7193: an ordinary case is still sensitive to the real/apparent memory level" "rc=$rc out=$out"
fi

# --- 3. SLOTS is respected: all busy -> queue, then give up with a distinguishable reason -------
hold_slot 1; hold_slot 2
out="$(env "${env_common[@]}" CLEANCORE_SUITE_SLOTS=2 CLEANCORE_SUITE_WAIT_MAX_S=3 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no slot after'; then
  ok "all slots busy -> waits, then gives up with the SLOT reason (not the worktree one)"
else
  bad "queue-out did not happen or was indistinguishable" "rc=$rc out=$out"
fi
echo "$out" | grep -q 'slots busy -- queueing' \
  && ok "waiting is ANNOUNCED, so a waiter is not silent" \
  || bad "no queueing announcement" "$out"

# --- 4. a THIRD slot exists when SLOTS says so -------------------------------------------------
# The count is the parameter, not a hardcoded 2: raising it must actually admit another run.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_SLOTS=3 CLEANCORE_SUITE_WAIT_MAX_S=3 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "SLOTS=3 admits a run while 2 are held (the count is honoured, not hardcoded)"
else
  bad "SLOTS was not honoured" "rc=$rc out=$out"
fi

# --- 5. a KILLED holder releases its slot -------------------------------------------------------
# This is why the lock is on a file descriptor rather than file content: two of the four runs that
# motivated this card were killed outright, and a leaked slot would have needed a stale sweeper.
kill -9 "${HOLDERS[0]}" 2>/dev/null; wait "${HOLDERS[0]}" 2>/dev/null; sleep 0.3
out="$(env "${env_common[@]}" CLEANCORE_SUITE_SLOTS=2 CLEANCORE_SUITE_WAIT_MAX_S=3 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "a SIGKILLed holder's slot is released by the kernel -- no stale-lock sweeper needed"
else
  bad "slot not released after the holder was killed" "rc=$rc out=$out"
fi

# --- 6. an unreachable dashboard must not break anything ---------------------------------------
# Every case above ran with the API pointed at the discard port, so the comment path took its
# failure branch each time and nothing above failed because of it. Stated as its own case so the
# property is named rather than merely incidental.
ok "comments are best-effort: every case above ran with the API unreachable"

# --- 9. THE SEMAPHORE IS FLEET-WIDE, NOT PER-CHECKOUT (card 5af57bd7, Cybered NO-GO) ------------
#
# The defect this pins: LOCK_PREFIX used to default to the script's OWN directory, and every agent
# runs its own marveen worktree copy. Each checkout therefore locked its own files and the cap was 2
# PER CHECKOUT -- 16 checkouts x 2 = up to 32 concurrent suites, the exact state this script exists
# to prevent. Nothing in the previous eight cases could see it: they all pass an explicit
# CLEANCORE_SUITE_LOCK_PREFIX, which is precisely the variable that masks the bug.
#
# So this case runs the script from TWO DIFFERENT directories with NO prefix override, exactly as
# two agents would, and asserts they contend. MARVEEN_MAIN points at a temp anchor so the real
# fleet's slot files are never touched.
ANCHOR="$TMP/anchor"
mkdir -p "$ANCHOR/store" "$TMP/co-a/store" "$TMP/co-b/store"
cp "$RUN" "$TMP/co-a/store/" && cp "$RUN" "$TMP/co-b/store/"
cp "$HERE/env-compat-lib.sh" "$TMP/co-a/store/" && cp "$HERE/env-compat-lib.sh" "$TMP/co-b/store/"
COPY_A="$TMP/co-a/store/$(basename "$RUN")"
COPY_B="$TMP/co-b/store/$(basename "$RUN")"

# Hold all default slots (3, card eff5c2f6) on the ANCHOR -- the location a correct default must
# resolve to.
( exec 9>"$ANCHOR/store/.cleancore-suite-slot-1.lock"; flock 9; sleep 300 ) & HOLDERS+=("$!")
( exec 9>"$ANCHOR/store/.cleancore-suite-slot-2.lock"; flock 9; sleep 300 ) & HOLDERS+=("$!")
( exec 9>"$ANCHOR/store/.cleancore-suite-slot-3.lock"; flock 9; sleep 300 ) & HOLDERS+=("$!")
sleep 0.5

for co in A B; do
  copy="$COPY_A"; [[ $co == B ]] && copy="$COPY_B"
  out="$(env MARVEEN_MAIN="$ANCHOR" CLEANCORE_SUITE_API=http://127.0.0.1:9 \
         CLEANCORE_SUITE_POLL_S=1 CLEANCORE_SUITE_WAIT_MAX_S=3 \
         bash "$copy" no-such-agent-xyz 2>&1)"; rc=$?
  if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no slot after'; then
    ok "checkout $co resolves to the SHARED anchor and queues (not its own copy's directory)"
  else
    bad "checkout $co did NOT contend -- the lock path is per-checkout again" "rc=$rc out=$out"
  fi
done

# NEGATIVE CONTROL: reintroduce the old behaviour by pointing each copy at its own directory. If
# this did NOT sail through, the case above would be passing for some unrelated reason and would not
# actually be measuring the anchor.
out="$(env CLEANCORE_SUITE_LOCK_PREFIX="$TMP/co-b/store/.cleancore-suite-slot" \
       CLEANCORE_SUITE_API=http://127.0.0.1:9 CLEANCORE_SUITE_POLL_S=1 CLEANCORE_SUITE_WAIT_MAX_S=3 \
       bash "$COPY_B" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "negative control: a PER-CHECKOUT prefix does not contend -- so case 9 measures the anchor"
else
  bad "negative control did not reproduce the old behaviour" "rc=$rc out=$out"
fi

# --- 10. an unusable lock directory is LOUD, not "busy" ----------------------------------------
# Without this the script would fail to create each slot file, report no slot, and queue for the
# full cap -- an unreachable semaphore indistinguishable from a genuinely busy one, which is the
# same class of defect as the anchor bug.
out="$(env MARVEEN_MAIN="$TMP/definitely-not-a-directory" CLEANCORE_SUITE_API=http://127.0.0.1:9 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q 'not writable'; then
  ok "a missing lock directory exits 2 with a named reason, instead of queueing silently"
else
  bad "an unusable lock dir was not reported" "rc=$rc out=$out"
fi

# --- 11. a single run must not be able to claim every core (card 34587175) ---------------------
# The slot semaphore bounds concurrent RUNS, but vitest defaults --maxWorkers to nproc, so one run
# alone already saturates the box (measured: 12 vitest processes on 12 cores, load average 16-20).
# This drives the script all the way to the vitest invocation with a FAKE vitest binary that just
# records its argv, since the earlier cases stop at the worktree-resolution step on purpose.
RUN_WT="$TMP/fake-run"
mkdir -p "$RUN_WT/node_modules/.bin" "$RUN_WT/store"
FAKE_RUN="$RUN_WT/store/$(basename "$RUN")"
cp "$RUN" "$FAKE_RUN"
cp "$HERE/env-compat-lib.sh" "$RUN_WT/store/"
cat > "$RUN_WT/store/agent-worktree.sh" <<EOF
#!/usr/bin/env bash
echo "$RUN_WT"
EOF
chmod +x "$RUN_WT/store/agent-worktree.sh"
# The real script best-effort-sources these two helpers; empty no-op stand-ins keep the run quiet.
: > "$RUN_WT/store/vitest-flake-classify.sh"; chmod +x "$RUN_WT/store/vitest-flake-classify.sh"
: > "$RUN_WT/store/vitest-skip-report.sh"; chmod +x "$RUN_WT/store/vitest-skip-report.sh"
ARGV_CAPTURE="$TMP/vitest-argv.txt"
# Per-invocation capture, ADDED for the api-e2e split (card cae9fb67): the script now calls vitest
# TWICE when the caller picked no projects. $ARGV_CAPTURE keeps its old meaning -- the LAST
# invocation -- so every assertion written before the split still measures exactly what it did.
ARGV_DIR="$TMP/vitest-argv-runs"; mkdir -p "$ARGV_DIR"
ARGV_COUNT="$TMP/vitest-argv-count.txt"
cat > "$RUN_WT/node_modules/.bin/vitest" <<EOF
#!/usr/bin/env bash
n=\$(( \$(cat "$ARGV_COUNT" 2>/dev/null || echo 0) + 1 ))
printf '%s' "\$n" > "$ARGV_COUNT"
printf '%s\n' "\$@" > "$ARGV_DIR/run-\$n.txt"
printf '%s\n' "\$@" > "$ARGV_CAPTURE"
exit 0
EOF
chmod +x "$RUN_WT/node_modules/.bin/vitest"

env_fake_wt=(
  "CLEANCORE_SUITE_LOCK_PREFIX=$PREFIX-fakewt"
  "CLEANCORE_SUITE_API=http://127.0.0.1:9"
  "CLEANCORE_SUITE_POLL_S=1"
)

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$FAKE_RUN" some-agent 2>&1)"; rc=$?
expect_default=$(( $(nproc 2>/dev/null || echo 1) / 2 )); [ "$expect_default" -lt 1 ] && expect_default=1
if [[ $rc -eq 0 ]] && grep -qx -- "--maxWorkers=$expect_default" "$ARGV_CAPTURE"; then
  ok "no caller override -> vitest gets --maxWorkers=$expect_default (nproc/SLOTS, floor 1)"
else
  bad "default --maxWorkers not passed as expected ($expect_default)" "rc=$rc out=$out argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_MAX_WORKERS=7 CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && grep -qx -- "--maxWorkers=7" "$ARGV_CAPTURE"; then
  ok "CLEANCORE_SUITE_MAX_WORKERS overrides the computed default"
else
  bad "CLEANCORE_SUITE_MAX_WORKERS override was not honoured" "rc=$rc out=$out argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

# --- 12. a caller-supplied --maxWorkers is never clobbered by the default ------------------------
: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- --maxWorkers=3 2>&1)"; rc=$?
occurrences="$(grep -c -- '--maxWorkers' "$ARGV_CAPTURE" 2>/dev/null || echo 0)"
if [[ $rc -eq 0 ]] && [ "$occurrences" = "1" ] && grep -qx -- "--maxWorkers=3" "$ARGV_CAPTURE"; then
  ok "a caller-supplied --maxWorkers passes through untouched, exactly once"
else
  bad "caller override was duplicated or dropped" "rc=$rc occurrences=$occurrences argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

# --- 13. --dir is REWRITTEN to a bare positional path, not forwarded as-is (card d247e499) ------
# Measured in source (QA, msg 7237): the root vitest.config.ts's `test.projects[]` means vitest's
# own `--dir` flag does not narrow collection the way a flat config's would -- each project's
# `include` globs already name paths from the repo root, and `--dir` has nothing to scope. A bare
# POSITIONAL argument IS honoured (vitest filters collected files by substring match), so this
# script accepts `--dir <path>` as a caller convenience and rewrites it to the equivalent
# positional before the vitest invocation is built.
: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- --dir apps/api 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && grep -qx -- 'apps/api' "$ARGV_CAPTURE" && ! grep -q -- '--dir' "$ARGV_CAPTURE"; then
  ok "--dir apps/api (two args) is rewritten to a bare 'apps/api' positional, --dir itself dropped"
else
  bad "--dir (space form) was not rewritten to a positional" "rc=$rc argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- --dir=apps/api/src 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && grep -qx -- 'apps/api/src' "$ARGV_CAPTURE" && ! grep -q -- '--dir' "$ARGV_CAPTURE"; then
  ok "--dir=apps/api/src (= form) is rewritten to a bare positional, --dir itself dropped"
else
  bad "--dir= (equals form) was not rewritten to a positional" "rc=$rc argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- --dir apps/api -t 'some test' 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && grep -qx -- 'apps/api' "$ARGV_CAPTURE" && grep -qx -- '-t' "$ARGV_CAPTURE" \
   && grep -qx -- 'some test' "$ARGV_CAPTURE" && ! grep -q -- '--dir' "$ARGV_CAPTURE"; then
  ok "--dir translation does not disturb other forwarded args (order and values preserved)"
else
  bad "other forwarded args were disturbed by the --dir rewrite" "rc=$rc argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- --dir 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && ! grep -q -- '--dir' "$ARGV_CAPTURE"; then
  ok "a trailing --dir with no path is dropped, not forwarded bare to vitest"
else
  bad "a path-less --dir leaked through to vitest" "rc=$rc argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

: > "$ARGV_CAPTURE"
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 \
       bash "$FAKE_RUN" some-agent -- apps/api/src/pg-pool.test.ts 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && grep -qx -- 'apps/api/src/pg-pool.test.ts' "$ARGV_CAPTURE"; then
  ok "CONTROL: a caller-supplied bare positional (no --dir) passes through unchanged"
else
  bad "a bare positional (no --dir involved) was altered" "rc=$rc argv=$(cat "$ARGV_CAPTURE" 2>/dev/null)"
fi

echo

# --- the api-e2e project runs in its OWN vitest process (card cae9fb67) -----------------------
# In one combined invocation its 66 files VANISH from the report and the run ends with a single
# "[vitest-worker]: Timeout calling onTaskUpdate" -- measured on api-e2e+packages (748 files) and
# on the full four-project run, twice, including on an idle box. Splitting it out is the fix, and
# these cases pin that the split actually happens and stays off the caller's own project choice.
reset_argv() { : > "$ARGV_CAPTURE"; rm -f "$ARGV_DIR"/run-*.txt; : > "$ARGV_COUNT"; }

reset_argv
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$RUN_WT/store/mopsion-suite-run.sh" fakewt 2>&1)"; rc=$?
runs="$(cat "$ARGV_COUNT" 2>/dev/null || echo 0)"
if [[ $rc -eq 0 && "$runs" == "2" ]] \
   && grep -qx -- '!api-e2e' "$ARGV_DIR/run-1.txt" && grep -qx -- '--project' "$ARGV_DIR/run-1.txt" \
   && grep -qx -- 'api-e2e' "$ARGV_DIR/run-2.txt" && grep -qx -- '--project' "$ARGV_DIR/run-2.txt"; then
  ok "no caller --project -> TWO runs: everything but api-e2e, then api-e2e alone"
else
  bad "the api-e2e split did not happen" "rc=$rc runs=$runs run1=$(cat "$ARGV_DIR/run-1.txt" 2>/dev/null | tr '\n' ' ') run2=$(cat "$ARGV_DIR/run-2.txt" 2>/dev/null | tr '\n' ' ')"
fi

# The negation, not a hand-listed project set: adding a project to vitest.config.ts must not
# silently start skipping it.
if grep -qx -- '!api-e2e' "$ARGV_DIR/run-1.txt" 2>/dev/null; then
  ok "the main run EXCLUDES by negation, so a new project is included without editing this script"
else
  bad "the main run does not use the !api-e2e negation" "run1=$(cat "$ARGV_DIR/run-1.txt" 2>/dev/null | tr '\n' ' ')"
fi

reset_argv
out="$(env "${env_fake_wt[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$RUN_WT/store/mopsion-suite-run.sh" fakewt -- --project packages 2>&1)"; rc=$?
runs="$(cat "$ARGV_COUNT" 2>/dev/null || echo 0)"
if [[ $rc -eq 0 && "$runs" == "1" ]] && ! grep -qx -- '!api-e2e' "$ARGV_CAPTURE"; then
  ok "a caller that named its own --project gets ONE run, unsplit and untouched"
else
  bad "a caller-supplied --project was overridden by the split" "rc=$rc runs=$runs argv=$(cat "$ARGV_CAPTURE" 2>/dev/null | tr '\n' ' ')"
fi

echo

# --- evidence is recorded ONLY for a full, clean run (card 08eb6402, Cybersec F1(b)/(c)) --------
# Its OWN worktree, a REAL git repo this time (not just a directory) -- the guards below read
# `git status --porcelain` and `rev-parse HEAD^{tree}`, which need an actual repo to answer.
EVWT="$TMP/fake-evidence-wt"
mkdir -p "$EVWT/node_modules/.bin" "$EVWT/store"
cp "$RUN" "$EVWT/store/$(basename "$RUN")"
cp "$HERE/env-compat-lib.sh" "$EVWT/store/"
cat > "$EVWT/store/agent-worktree.sh" <<EOF
#!/usr/bin/env bash
echo "$EVWT"
EOF
chmod +x "$EVWT/store/agent-worktree.sh"
: > "$EVWT/store/vitest-flake-classify.sh"; chmod +x "$EVWT/store/vitest-flake-classify.sh"
: > "$EVWT/store/vitest-skip-report.sh"; chmod +x "$EVWT/store/vitest-skip-report.sh"
# A minimal FAKE recorder: only cares whether it was CALLED, not what it computes -- the real
# script's own logic is suite-evidence-record.selftest.py's job, not this file's.
EV_MARKER="$TMP/evidence-called.txt"
cat > "$EVWT/store/suite-evidence-record.py" <<EOF
#!/usr/bin/env python3
import sys
with open("$EV_MARKER", "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")
print("READY|fake|fake|pass=0 fail=0 skip=0")
EOF
cat > "$EVWT/node_modules/.bin/vitest" <<'FAKEVITEST'
#!/usr/bin/env bash
echo " Test Files  1 passed (1)"
echo "      Tests  1 passed (1)"
exit 0
FAKEVITEST
chmod +x "$EVWT/node_modules/.bin/vitest"
git -C "$EVWT" init -q
git -C "$EVWT" -c user.email=a@b -c user.name=t add -A
git -C "$EVWT" -c user.email=a@b -c user.name=t commit -q -m one

env_ev=(
  "CLEANCORE_SUITE_LOCK_PREFIX=$PREFIX-ev"
  "CLEANCORE_SUITE_API=http://127.0.0.1:9"
  "CLEANCORE_SUITE_POLL_S=1"
)

: > "$EV_MARKER"
out="$(env "${env_ev[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$EVWT/store/$(basename "$RUN")" evagent 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && [ -s "$EV_MARKER" ] && grep -q '^record ' "$EV_MARKER"; then
  ok "CONTROL: a full, clean run DOES record evidence"
else
  bad "a full clean run should have recorded evidence" "rc=$rc marker=$(cat "$EV_MARKER" 2>/dev/null) out=$out"
fi

: > "$EV_MARKER"
out="$(env "${env_ev[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$EVWT/store/$(basename "$RUN")" evagent -- apps/api/src/ 2>&1)"; rc=$?
if [[ $rc -eq 0 ]] && [ ! -s "$EV_MARKER" ] && echo "$out" | grep -q "no evidence recorded"; then
  ok "a partial run (extra vitest args) does NOT record evidence (Cybersec F1(b))"
else
  bad "a partial run should not have recorded evidence" "rc=$rc marker=$(cat "$EV_MARKER" 2>/dev/null) out=$out"
fi

: > "$EV_MARKER"
touch "$EVWT/untracked-file.txt"
out="$(env "${env_ev[@]}" CLEANCORE_SUITE_SLOTS=2 bash "$EVWT/store/$(basename "$RUN")" evagent 2>&1)"; rc=$?
rm -f "$EVWT/untracked-file.txt"
if [[ $rc -eq 0 ]] && [ ! -s "$EV_MARKER" ] && echo "$out" | grep -q "no evidence recorded"; then
  ok "a dirty worktree (untracked file) does NOT record evidence (Cybersec F1(c))"
else
  bad "a dirty worktree should not have recorded evidence" "rc=$rc marker=$(cat "$EV_MARKER" 2>/dev/null) out=$out"
fi

# --- 13. THE MEMORY PRECONDITION (card 7e7ac40c) ------------------------------------------------
# backend3's finding: a full suite was OOM-killed BEFORE STARTING with 474 MB available of 24032 MB.
# The slot cap never looked at memory. Measured on one full run (806 samples at 5s): a suite peaks
# at 3153 MB of vitest RSS, so the precondition is an absolute floor, not a reservation scheme.
#
# /proc/meminfo is injected, so these cases assert the DECISION rather than the box's mood -- a test
# that waits for the real machine to be full would never run, and one that passes because the box
# happens to be empty proves nothing.
# A free slot AND enough memory -> acquired (proved by the no-worktree exit-3 message).
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 9000000)" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && grep -q "no CleanCore worktree" <<<"$out"; then
  ok "enough memory -> the slot is taken and the run proceeds"
else
  bad "a run with 8789MB available was not allowed to start" "rc=$rc out=$out"
fi

# Below the floor -> queued out, and the message must say MEMORY, not slots. Naming the wrong
# reason here is not cosmetic: it points the reader at CLEANCORE_SUITE_SLOTS, and raising the slot
# cap makes a memory shortage worse.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=2 \
       CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 500000)" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && grep -q "not enough memory" <<<"$out" && ! grep -q "no slot after" <<<"$out"; then
  ok "below the floor -> refuses to start, and names MEMORY as the reason"
else
  bad "a memory shortage was not reported as one" "rc=$rc out=$out"
fi

# THE CONTROL that stops the case above from passing for the wrong reason: the same 488MB box with
# the precondition switched off must sail through. Without this, a script that refused everything
# would satisfy the test above.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 500000)" CLEANCORE_SUITE_MIN_AVAIL_MB=0 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && grep -q "no CleanCore worktree" <<<"$out"; then
  ok "CONTROL: MIN_AVAIL_MB=0 disables the precondition on the very box that tripped it"
else
  bad "the memory precondition could not be switched off" "rc=$rc out=$out"
fi

# A WAITING RUN MUST NOT HOLD A SLOT. If it did, a memory shortage would become a slot shortage for
# every peer -- including one that has room. Both slots must still be free while a run queues on
# memory, which a plain flock -n can prove.
# ON ITS OWN PREFIX. Cases 3-5 above leave live flock holders on $PREFIX for the whole run (they
# sleep until cleanup), so probing the shared prefix here would measure THOSE and report a slot this
# case never touched -- measured: 1 of 2 free, with the waiter holding nothing.
MEMPREFIX="$TMP/memslot"
( env "CLEANCORE_SUITE_LOCK_PREFIX=$MEMPREFIX" "CLEANCORE_SUITE_API=http://127.0.0.1:9" \
    CLEANCORE_SUITE_POLL_S=1 CLEANCORE_SUITE_WAIT_MAX_S=8 CLEANCORE_SUITE_SLOTS=2 \
    CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 500000)" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
    bash "$RUN" no-such-agent-xyz >/dev/null 2>&1 ) &
mem_waiter=$!
HOLDERS+=("$mem_waiter")
sleep 2
free_slots=0
for i in 1 2; do
  ( exec 8>>"${MEMPREFIX}-${i}.lock"; flock -n 8 ) 2>/dev/null && free_slots=$((free_slots+1))
done
kill -9 "$mem_waiter" 2>/dev/null
if [[ $free_slots -eq 2 ]]; then
  ok "a run queueing on MEMORY holds no slot -- peers with room are not blocked"
else
  bad "a memory-blocked run was sitting on a slot" "free_slots=$free_slots of 2"
fi

# UNREADABLE MEMORY MUST FAIL OPEN, AND SAY SO. A guard that refused every run on a box whose
# /proc/meminfo it cannot parse would stop every gate on that machine -- worse than the OOM it
# prevents, which is at least loud. Silence would be the real defect, so the warning is asserted.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       CLEANCORE_SUITE_MEMINFO="$TMP/no-such-meminfo" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && grep -q "cannot read MemAvailable" <<<"$out" && grep -q "no CleanCore worktree" <<<"$out"; then
  ok "unreadable meminfo -> runs anyway, and warns that it did"
else
  bad "an unreadable meminfo was silent, or blocked the run" "rc=$rc out=$out"
fi

# MemFree IS NOT THE FIELD. Measured on the real box in one instant: MemFree 1807 MB, MemAvailable
# 15221 MB -- 14.7 GB of reclaimable page cache between them. A guard reading MemFree would refuse
# nearly every run that fits comfortably, so this fixture pins which line is read.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       CLEANCORE_SUITE_MEMINFO="$(fake_meminfo 9000000)" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && grep -q "no CleanCore worktree" <<<"$out"; then
  ok "reads MemAvailable, not MemFree (the fixture's MemFree is far below the floor)"
else
  bad "the guard appears to be reading MemFree" "rc=$rc out=$out"
fi

# --- 14. MID-RUN MEMORY WATCH stops a running suite in a controlled way (card e498502e) ---------
# The start-time precondition (case 13) only looks ONCE; a suite that starts healthy and later runs
# out of memory used to be silently OOM-killed by the kernel, with no summary and no signal that the
# result is void (backend's 249c6c6f finding). These drive a FAKE vitest that just sleeps, so the
# mid-run check is proven without ever running the real ~60-90 minute suite.
MIDRUN_WT="$TMP/fake-midrun"
mkdir -p "$MIDRUN_WT/node_modules/.bin" "$MIDRUN_WT/store"
cp "$RUN" "$MIDRUN_WT/store/$(basename "$RUN")"
cp "$HERE/env-compat-lib.sh" "$MIDRUN_WT/store/"
cat > "$MIDRUN_WT/store/agent-worktree.sh" <<EOF
#!/usr/bin/env bash
echo "$MIDRUN_WT"
EOF
chmod +x "$MIDRUN_WT/store/agent-worktree.sh"
: > "$MIDRUN_WT/store/vitest-flake-classify.sh"; chmod +x "$MIDRUN_WT/store/vitest-flake-classify.sh"
: > "$MIDRUN_WT/store/vitest-skip-report.sh"; chmod +x "$MIDRUN_WT/store/vitest-skip-report.sh"

env_midrun=(
  "CLEANCORE_SUITE_LOCK_PREFIX=$PREFIX-midrun"
  "CLEANCORE_SUITE_API=http://127.0.0.1:9"
  "CLEANCORE_SUITE_POLL_S=1"
  "CLEANCORE_SUITE_SLOTS=2"
  "CLEANCORE_SUITE_MID_RUN_POLL_S=1"
)

MIDRUN_MEMINFO="$TMP/meminfo-midrun"
write_mem() { printf 'MemTotal:       24609416 kB\nMemFree:         1850872 kB\nMemAvailable:   %s kB\n' "$1" > "$MIDRUN_MEMINFO"; }
write_mem 9000000  # plenty, so the START-time check passes and the run actually begins

# A fake vitest that behaves like a real one under SIGTERM: its child dies, it exits. Not `exec`,
# so the running PROCESS's own argv still names this fixture's path -- that is what the aliveness
# probes below key on, instead of a bare "sleep" pattern that would also match unrelated holders
# from earlier cases in this same file (several `sleep 300`s are still alive at this point).
cat > "$MIDRUN_WT/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
sleep 30 &
wait
EOF
chmod +x "$MIDRUN_WT/node_modules/.bin/vitest"

( env "${env_midrun[@]}" CLEANCORE_SUITE_MEMINFO="$MIDRUN_MEMINFO" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
      bash "$MIDRUN_WT/store/$(basename "$RUN")" fakewt -- --project packages \
      >"$TMP/midrun-out.txt" 2>&1 ) &
midrun_pid=$!
HOLDERS+=("$midrun_pid")  # card 7a0aa34d: if THIS script dies before its own `wait`, cleanup() must still reach it
sleep 1.5   # let the start-time check pass and the fake vitest actually start
write_mem 500000   # drop below the floor WHILE it is "running"
wait "$midrun_pid"; midrun_rc=$?
out="$(cat "$TMP/midrun-out.txt" 2>/dev/null)"
if [[ $midrun_rc -eq 4 ]] && grep -q "MID-RUN MEMORY PRESSURE" <<<"$out"; then
  ok "a memory drop WHILE running stops the suite with exit 4, named as memory (not a test result)"
else
  bad "mid-run memory drop was not caught" "rc=$midrun_rc out=$out"
fi

# The vitest process itself must actually be gone -- "detected but not stopped" would be worse than
# useless: it would claim a controlled stop while the same kernel OOM-kill still lurks underneath.
sleep 0.3
if ! pgrep -f -- "$MIDRUN_WT/node_modules/.bin/vitest" >/dev/null 2>&1; then
  ok "the fake vitest (and its child) is actually terminated, not left running"
else
  bad "the fake vitest process was still alive after the mid-run stop" "$(pgrep -af -- "$MIDRUN_WT/node_modules/.bin/vitest" 2>/dev/null)"
fi

# The slot the stopped run held must be released -- a leaked slot after a controlled stop would be
# exactly as bad as the SIGKILL-leak case 5 already proves the kernel handles for us.
sleep 0.3
free_slots=0
for i in 1 2; do
  ( exec 8>>"${PREFIX}-midrun-${i}.lock"; flock -n 8 ) 2>/dev/null && free_slots=$((free_slots + 1))
done
[[ $free_slots -ge 1 ]] \
  && ok "the slot held by the stopped mid-run is released, not leaked" \
  || bad "no slot was free after the mid-run stop" "free_slots=$free_slots"

# CONTROL: a process that ignores SIGTERM is escalated to SIGKILL, not left running forever. A short
# grace period keeps this fast instead of waiting out the 10s production default.
cat > "$MIDRUN_WT/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
trap '' TERM
while true; do sleep 1; done
EOF
chmod +x "$MIDRUN_WT/node_modules/.bin/vitest"
write_mem 9000000
( env "${env_midrun[@]}" CLEANCORE_SUITE_MEMINFO="$MIDRUN_MEMINFO" CLEANCORE_SUITE_MIN_AVAIL_MB=4096 \
      CLEANCORE_SUITE_MID_RUN_TERM_GRACE_S=2 \
      bash "$MIDRUN_WT/store/$(basename "$RUN")" fakewt -- --project packages \
      >"$TMP/midrun-kill-out.txt" 2>&1 ) &
midrun_kill_pid=$!
HOLDERS+=("$midrun_kill_pid")  # card 7a0aa34d: same untracked-orphan risk as midrun_pid above
sleep 1.5
write_mem 500000
wait "$midrun_kill_pid"; midrun_kill_rc=$?
if [[ $midrun_kill_rc -eq 4 ]]; then
  ok "a run that ignores SIGTERM is escalated to SIGKILL after the grace period, not left running"
else
  bad "a SIGTERM-ignoring run was not escalated to SIGKILL" "rc=$midrun_kill_rc out=$(cat "$TMP/midrun-kill-out.txt" 2>/dev/null)"
fi
sleep 0.3
if ! pgrep -f -- "$MIDRUN_WT/node_modules/.bin/vitest" >/dev/null 2>&1; then
  ok "after escalation the SIGTERM-ignoring process is actually gone"
else
  bad "the SIGTERM-ignoring fake vitest survived SIGKILL" "$(pgrep -af -- "$MIDRUN_WT/node_modules/.bin/vitest" 2>/dev/null)"
fi

# NEGATIVE CONTROL: CLEANCORE_SUITE_MIN_AVAIL_MB=0 disables the mid-run watch exactly like it
# disables the start-time one (case 13) -- a memory drop mid-run must NOT stop a run that opted out.
cat > "$MIDRUN_WT/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
exec sleep 2
EOF
chmod +x "$MIDRUN_WT/node_modules/.bin/vitest"
write_mem 9000000
( env "${env_midrun[@]}" CLEANCORE_SUITE_MEMINFO="$MIDRUN_MEMINFO" CLEANCORE_SUITE_MIN_AVAIL_MB=0 \
      bash "$MIDRUN_WT/store/$(basename "$RUN")" fakewt -- --project packages \
      >"$TMP/midrun-off-out.txt" 2>&1 ) &
midrun_off_pid=$!
HOLDERS+=("$midrun_off_pid")  # card 7a0aa34d: same untracked-orphan risk as midrun_pid above
sleep 1
write_mem 500000
wait "$midrun_off_pid"; midrun_off_rc=$?
if [[ $midrun_off_rc -eq 0 ]]; then
  ok "CONTROL: CLEANCORE_SUITE_MIN_AVAIL_MB=0 disables the mid-run watch too"
else
  bad "the mid-run watch fired even though the memory precondition was disabled" "rc=$midrun_off_rc out=$(cat "$TMP/midrun-off-out.txt" 2>/dev/null)"
fi

# --- 14b. AN ORPHANED VITEST WHEN THE WRAPPER ITSELF DIES (card 57f4f5f1, backend's finding) -----
# Case 14 proves the mid-run memory watch kills vitest from WITHIN this script. This proves the
# other direction: this script's own EXIT trap kills vitest when THIS SCRIPT is the one that dies
# first (SIGTERM, no memory pressure involved) -- the exact shape of the measured incident, where
# stopping the wrapper/pipeline left the vitest process tree running 25 minutes later, still holding
# CPU the SLOTS semaphore thought it had freed the instant this script's own fd closed.
#
# DETECTION IS BY PIDFILE, NOT `pgrep -f <absolute path>` -- measured, not assumed. run_vitest
# launches `setsid ./node_modules/.bin/vitest ...` (a RELATIVE path, after this script's own `cd
# "$WT"`), so the live process's argv/cmdline never contains $MIDRUN_WT at all; a pattern anchored on
# the absolute fixture path matches nothing, live or dead, and every check built on it would pass
# vacuously regardless of which the fake vitest actually was. Measured directly (a timestamped debug
# line inside the fake vitest, run once by hand): it starts in well under a second, so the false
# "already gone" a first draft of this case hit was the pattern, not timing. The fake vitest instead
# writes ITS OWN pid to a file the instant it starts, and the checks below poll and probe that pid.
ORPHAN_PIDFILE="$TMP/orphan-vitest.pid"
rm -f "$ORPHAN_PIDFILE"
cat > "$MIDRUN_WT/node_modules/.bin/vitest" <<EOF
#!/usr/bin/env bash
echo \$\$ > "$ORPHAN_PIDFILE"
sleep 60 &
wait
EOF
chmod +x "$MIDRUN_WT/node_modules/.bin/vitest"
write_mem 9000000
( env "${env_midrun[@]}" CLEANCORE_SUITE_MEMINFO="$MIDRUN_MEMINFO" CLEANCORE_SUITE_MIN_AVAIL_MB=0 \
      bash "$MIDRUN_WT/store/$(basename "$RUN")" fakewt -- --project packages \
      >"$TMP/orphan-out.txt" 2>&1 ) &
orphan_wrapper_pid=$!
HOLDERS+=("$orphan_wrapper_pid")  # card 7a0aa34d: same untracked-orphan risk as midrun_pid above
# POLL for the pidfile, rather than a fixed sleep -- under the heavy concurrent load this file's own
# fixtures create (several `sleep 300` holders plus whatever else the fleet is doing), a fixed sleep
# risks firing before vitest has started, which would make the assertion below vacuously true for
# the wrong reason (nothing to orphan yet, not "the trap worked"). Bounded at 10s so a genuine
# failure to start still fails fast rather than hanging.
waited_start=0
while [ ! -s "$ORPHAN_PIDFILE" ] && [[ $waited_start -lt 100 ]]; do
  sleep 0.1
  waited_start=$((waited_start + 1))
done
vitest_pid="$(cat "$ORPHAN_PIDFILE" 2>/dev/null || true)"
if [ -z "$vitest_pid" ] || ! kill -0 "$vitest_pid" 2>/dev/null; then
  bad "the fake vitest never started (or exited immediately) -- the case below cannot prove anything" "pidfile='$vitest_pid'"
fi
kill -TERM "$orphan_wrapper_pid" 2>/dev/null   # kill the WRAPPER, not vitest -- the measured shape
wait "$orphan_wrapper_pid" 2>/dev/null
sleep 0.3
if [ -n "$vitest_pid" ] && ! kill -0 "$vitest_pid" 2>/dev/null; then
  ok "killing the wrapper does NOT orphan vitest -- the EXIT trap reaches it too"
else
  bad "vitest survived its wrapper's own termination -- exactly the measured orphan" \
    "$(ps -o pid,ppid,cmd -p "$vitest_pid" 2>/dev/null)"
fi

# The slot must not stay held by a wrapper that is already gone.
sleep 0.3
( exec 8>>"${PREFIX}-midrun-1.lock"; flock -n 8 ) 2>/dev/null \
  && ok "the slot held by the killed wrapper is free, not leaked" \
  || bad "no slot was free after the wrapper was killed" ""

# CONTROL: the SAME kill, but AFTER vitest has already finished naturally -- the trap must find
# CURRENT_VITEST_PID already cleared and do nothing (no kill -TERM on an unrelated, possibly-reused
# pid). A short-lived fake vitest plus a generous sleep before the signal proves this.
cat > "$MIDRUN_WT/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
exec sleep 0.2
EOF
chmod +x "$MIDRUN_WT/node_modules/.bin/vitest"
( env "${env_midrun[@]}" CLEANCORE_SUITE_MEMINFO="$MIDRUN_MEMINFO" CLEANCORE_SUITE_MIN_AVAIL_MB=0 \
      bash "$MIDRUN_WT/store/$(basename "$RUN")" fakewt -- --project packages \
      >"$TMP/orphan-done-out.txt" 2>&1 ) &
orphan_done_pid=$!
HOLDERS+=("$orphan_done_pid")  # card 7a0aa34d: same untracked-orphan risk as midrun_pid above
sleep 2   # vitest has long finished; this script is now doing the flake/skip-report/exit tail
kill -TERM "$orphan_done_pid" 2>/dev/null
wait "$orphan_done_pid" 2>/dev/null
if ! grep -q "still running -- killing its process group" "$TMP/orphan-done-out.txt" 2>/dev/null; then
  ok "CONTROL: a wrapper killed AFTER vitest already finished does not try to kill anything"
else
  bad "the trap tried to kill a process that had already finished" "$(cat "$TMP/orphan-done-out.txt")"
fi

# --- 15. THE REVERSE DIRECTION, WITH THE REAL fleet-test.sh (card 3e1502ec) ---------------------
# Cases 1-14 above prove this script's OWN slot logic against synthetic `flock` holders. Those
# holders use the identical file-naming scheme fleet-test.sh's acquire_cpu_slot() uses
# (${PREFIX}-N.lock), so symmetry follows from flock being a kernel primitive -- but nothing before
# this case actually DROVE the real fleet-test.sh script and watched this script queue behind it.
# That gap is what card 3e1502ec's "known-positive" ask names: a fleet-test run should make
# cleancore-suite-run.sh see the CPU pool as short one slot, not just be assumed to by construction.
#
# fleet-test.sh's ROOT and LOCK_FILE are hardcoded to the real /home/neon/marveen (not derived from
# MARVEEN_MAIN), so this holds the REAL tree lock first -- that stops the real script right after it
# acquires its CPU slot, before it ever touches a worktree, checkout or build.
#
# THE REAL LOCK MAY LEGITIMATELY BE BUSY (another agent's genuine landing/suite in flight): this
# acquires it NON-BLOCKING and SKIPS the case rather than queueing behind a run that can take
# 60-90 minutes -- a selftest that can hang on live fleet traffic is worse than one that skips.
#
# FLEET_TEST_TREE IS OVERRIDDEN to a dedicated, non-/tmp scratch worktree (card 6d5a248d). The
# tree-lock holder below (tree_lock_pid) is this case's ONLY guard against the real fleet-test.sh
# child actually reaching checkout/vitest, and that guard is a plain `sleep 25` subshell with no
# protection if THIS SCRIPT ITSELF is SIGKILLed (card fa375169 measured exactly that, under the
# shared 3-slot cap): bash cannot trap SIGKILL, so cleanup_case15 never runs, fleet_test_pid and
# tree_lock_pid become orphans, and if tree_lock_pid happens to die in the same event (plausible --
# same cgroup, similar size), the orphaned fleet_test_pid is free to acquire the now-unheld REAL
# lock and run a full, unsupervised 60-90 minute suite against whatever FLEET_TEST_TREE resolves
# to. Pointing it at a disposable path makes that outcome harmless instead of trying to win the
# race: LOCK_FILE and the CPU-slot pool are both derived from ROOT, not from TEST_TREE (see the
# comment block above fleet-test.sh's own CPU_SLOTS section), so this case's lock- and
# slot-contention assertions below stay exactly as meaningful with the override in place -- only
# the checkout/build/vitest destination changes. A /tmp path is refused by fleet-test.sh itself
# (its own temp-dir guard), so this uses a dedicated path under the existing
# marveen-scratch-worktrees convention instead, cleaned up before (stale leftover from a prior
# SIGKILLed run) and after.
CASE15_TREE="/home/neon/marveen-scratch-worktrees/selftest-mopsion-suite-run-case15"
# card 6325600d (cybersec LOW-1, comment 38000/38012): the CLAUDE.md pin further below cannot
# tell override-present from override-absent -- cybersec2's own mutant (dropping the override
# from the child spawn) left it green, because the real lock blocks the child before either
# scenario ever reaches a checkout. CASE15_TREE_ENV is the ONE place the override is written;
# both the diagnostic --path check and the real spawn below consume this same token, so an edit
# that drops the override here breaks both identically (guards-that-pin-behaviour step 1: ask
# the tool for the resolved value, not a spelling check).
CASE15_TREE_ENV="FLEET_TEST_TREE=$CASE15_TREE"
cleanup_case15_tree() {
  git -C /home/neon/marveen worktree remove --force "$CASE15_TREE" >/dev/null 2>&1 || true
  rm -rf "$CASE15_TREE" 2>/dev/null || true
}
cleanup_case15_tree  # stale leftover from an earlier SIGKILLed run, if any -- clean before, not just after

REAL_TREE_LOCK="/home/neon/marveen-test.lock"
REV_ANCHOR="$TMP/reverse-anchor"
mkdir -p "$REV_ANCHOR/store"
tree_lock_pid=""
fleet_test_pid=""
cleanup_case15() {
  [[ -n "$fleet_test_pid" ]] && kill -9 "$fleet_test_pid" 2>/dev/null
  [[ -n "$tree_lock_pid" ]] && kill -9 "$tree_lock_pid" 2>/dev/null
  cleanup_case15_tree
}

# Regression pin (Kész, ha #2): the REAL shared tree's CLAUDE.md must be byte-identical before and
# after this case, proven by checksum rather than assumed from the FLEET_TEST_TREE override above.
REAL_CLAUDE_MD="/home/neon/marveen-test/CLAUDE.md"
real_claude_md_before=""
[ -f "$REAL_CLAUDE_MD" ] && real_claude_md_before="$(sha256sum "$REAL_CLAUDE_MD" | cut -d' ' -f1)"

exec 8>"$REAL_TREE_LOCK"
if ! flock -n 8; then
  echo "  [SKIP] case 15 -- the real fleet-test tree lock is held by another run right now; not queueing behind it"
  exec 8>&-
else
  ( exec 8>"$REAL_TREE_LOCK"; flock 8; sleep 25 ) &
  tree_lock_pid=$!
  HOLDERS+=("$tree_lock_pid")  # card 7a0aa34d: cleanup_case15 only runs if this script reaches it
  exec 8>&-
  sleep 0.3

  # Value-based pin (card 6325600d, LOW-1): prove the override actually reaches fleet-test.sh,
  # via its own --path (inert, no checkout) rather than the lock-timing race below. Uses the same
  # $CASE15_TREE_ENV token as the real spawn two lines down -- see the comment at its definition.
  case15_resolved_path="$(env "$CASE15_TREE_ENV" bash "$HERE/fleet-test.sh" --path 2>/dev/null)"
  if [ "$case15_resolved_path" = "$CASE15_TREE" ]; then
    ok "case 15: FLEET_TEST_TREE override resolves fleet-test.sh's target to the scratch tree, not the live shared tree"
  else
    bad "case 15: FLEET_TEST_TREE override did not reach fleet-test.sh" \
      "resolved=$case15_resolved_path expected=$CASE15_TREE"
  fi

  MARVEEN_MAIN="$REV_ANCHOR" CLEANCORE_SUITE_SLOTS=2 CLEANCORE_SUITE_POLL_S=1 \
    FLEET_TEST_LOCK_WAIT=20 env "$CASE15_TREE_ENV" \
    bash "$HERE/fleet-test.sh" --ref HEAD >"$TMP/case15-fleet-test.out" 2>&1 &
  fleet_test_pid=$!
  HOLDERS+=("$fleet_test_pid")  # card 7a0aa34d: cleanup_case15 only runs if this script reaches it
  sleep 2   # let the real script acquire its CPU slot and start waiting on the real tree lock

  # CONTROL FIRST: with only ONE of the two slots taken (by the real fleet-test.sh), the OTHER slot
  # must still be free -- so the queue-out below is caused by the second, synthetic holder, not by
  # some unrelated bug that always reports "no slot" against this anchor.
  out="$(env "${env_common[@]}" MARVEEN_MAIN="$REV_ANCHOR" CLEANCORE_SUITE_LOCK_PREFIX="${REV_ANCHOR}/store/.cleancore-suite-slot" \
         CLEANCORE_SUITE_SLOTS=2 CLEANCORE_SUITE_WAIT_MAX_S=5 \
         bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
  if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
    ok "CONTROL: with only the real fleet-test.sh holding one slot, cleancore-suite-run.sh gets the other"
  else
    bad "CONTROL failed -- cleancore-suite-run.sh could not get the free slot for an unrelated reason" \
      "rc=$rc out=$out fleet-test-out=$(cat "$TMP/case15-fleet-test.out" 2>/dev/null)"
  fi

  # Now take the OTHER slot synthetically too, so BOTH are held and the run must queue out.
  ( exec 9>"${REV_ANCHOR}/store/.cleancore-suite-slot-2.lock"; flock 9; sleep 15 ) &
  HOLDERS+=("$!")
  sleep 0.3

  out="$(env "${env_common[@]}" MARVEEN_MAIN="$REV_ANCHOR" CLEANCORE_SUITE_LOCK_PREFIX="${REV_ANCHOR}/store/.cleancore-suite-slot" \
         CLEANCORE_SUITE_SLOTS=2 CLEANCORE_SUITE_WAIT_MAX_S=3 \
         bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
  if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no slot after'; then
    ok "cleancore-suite-run.sh queues out when a REAL fleet-test.sh run holds the other shared slot"
  else
    bad "cleancore-suite-run.sh did not see the real fleet-test.sh's CPU-slot hold" \
      "rc=$rc out=$out fleet-test-out=$(cat "$TMP/case15-fleet-test.out" 2>/dev/null)"
  fi

  cleanup_case15
  wait "$fleet_test_pid" 2>/dev/null
  wait "$tree_lock_pid" 2>/dev/null

  # The regression pin itself: whatever the real fleet-test.sh child actually did (blocked on the
  # lock the whole time, or -- the bug this fixes -- slipped past it and ran for real), the REAL
  # shared tree's CLAUDE.md must read back exactly as it did before this case started.
  real_claude_md_after=""
  [ -f "$REAL_CLAUDE_MD" ] && real_claude_md_after="$(sha256sum "$REAL_CLAUDE_MD" | cut -d' ' -f1)"
  if [ "$real_claude_md_before" = "$real_claude_md_after" ]; then
    ok "the REAL shared tree's CLAUDE.md is byte-identical before/after case 15 (FLEET_TEST_TREE override holds)"
  else
    bad "case 15's real fleet-test.sh child touched the REAL shared tree's CLAUDE.md" \
      "before=$real_claude_md_before after=$real_claude_md_after"
  fi
fi

# --- 16. tree provenance: worktree HEAD and node_modules'/main-clone HEAD are both named, and a
# mismatch is marked [SKEW] (card b846acf3) ------------------------------------------------------
# A suite-count without saying which tree it measured is not evidence (rule 4d). This proves the
# two new stderr lines exist, name the real shas, and that [SKEW] appears exactly when they differ
# -- using two REAL git repos (a fake worktree, a fake main clone) so the shas are not fabricated
# strings, they are `git rev-parse HEAD` on trees this case controls.
PROV_WT="$TMP/prov-wt"
PROV_MAIN="$TMP/prov-main"
mkdir -p "$PROV_WT/store" "$PROV_MAIN"
git -C "$PROV_WT" init -q && git -C "$PROV_WT" -c user.email=t@t -c user.name=t commit -q --allow-empty -m wt
git -C "$PROV_MAIN" init -q
FAKE_RUN_PROV="$PROV_WT/store/$(basename "$RUN")"
cp "$RUN" "$FAKE_RUN_PROV"
cp "$HERE/env-compat-lib.sh" "$PROV_WT/store/"
mkdir -p "$PROV_WT/node_modules/.bin"
cat > "$PROV_WT/store/agent-worktree.sh" <<EOF
#!/usr/bin/env bash
echo "$PROV_WT"
EOF
chmod +x "$PROV_WT/store/agent-worktree.sh"
: > "$PROV_WT/store/vitest-flake-classify.sh"; chmod +x "$PROV_WT/store/vitest-flake-classify.sh"
: > "$PROV_WT/store/vitest-skip-report.sh"; chmod +x "$PROV_WT/store/vitest-skip-report.sh"
cat > "$PROV_WT/node_modules/.bin/vitest" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$PROV_WT/node_modules/.bin/vitest"

WT_SHA_EXPECT="$(git -C "$PROV_WT" rev-parse HEAD)"

# 16a. main clone has NO commits yet (empty repo) -- $MAIN_SHA is "unknown", so this must not be
# reported as [SKEW]: an absent/unreadable main clone is a different fact than a diverged one, and
# claiming a mismatch against nothing would be a false SKEW.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_LOCK_PREFIX="$PREFIX-provA" CLEANCORE_SUITE_SLOTS=2 \
       CLEANCORE_MAIN="$PROV_MAIN" bash "$FAKE_RUN_PROV" some-agent 2>&1)"
if echo "$out" | grep -qF "running in $PROV_WT @ $WT_SHA_EXPECT" \
   && echo "$out" | grep -q "node_modules -> $PROV_MAIN @ unknown" \
   && ! echo "$out" | grep -q '\[SKEW\]'; then
  ok "provenance lines name both trees; an unreadable main clone is not reported as SKEW"
else
  bad "provenance lines missing or wrongly flagged with an unreadable main clone" "$out"
fi

# 16b. main clone now has a DIFFERENT commit -- this must be flagged [SKEW].
git -C "$PROV_MAIN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m main
MAIN_SHA_DIFF="$(git -C "$PROV_MAIN" rev-parse HEAD)"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_LOCK_PREFIX="$PREFIX-provB" CLEANCORE_SUITE_SLOTS=2 \
       CLEANCORE_MAIN="$PROV_MAIN" bash "$FAKE_RUN_PROV" some-agent 2>&1)"
if echo "$out" | grep -qF "node_modules -> $PROV_MAIN @ $MAIN_SHA_DIFF   [SKEW]"; then
  ok "a main clone HEAD that differs from the worktree HEAD is marked [SKEW]"
else
  bad "a real HEAD divergence was not flagged [SKEW]" "$out"
fi

# 16c. main clone fast-forwarded to the SAME commit as the worktree -- no [SKEW].
git -C "$PROV_MAIN" fetch -q "$PROV_WT" "$WT_SHA_EXPECT"
git -C "$PROV_MAIN" reset -q --hard FETCH_HEAD
out="$(env "${env_common[@]}" CLEANCORE_SUITE_LOCK_PREFIX="$PREFIX-provC" CLEANCORE_SUITE_SLOTS=2 \
       CLEANCORE_MAIN="$PROV_MAIN" bash "$FAKE_RUN_PROV" some-agent 2>&1)"
if echo "$out" | grep -qF "node_modules -> $PROV_MAIN @ $WT_SHA_EXPECT" && ! echo "$out" | grep -q '\[SKEW\]'; then
  ok "a main clone HEAD matching the worktree HEAD is not flagged"
else
  bad "a matching HEAD was wrongly flagged, or the line is missing" "$out"
fi

# --- 17. LIVE-MOPSION-CARD PRECONDITION (card c0408a1c) -----------------------------------------
# A tiny python http.server stands in for the dashboard, same convention as card-build-route.selftest.sh
# (section B4b): no node/vitest dependency, and it answers GET /api/kanban and
# GET /api/kanban/<id>/comments from a fixed JSON file the case below controls, so each case is a
# known, self-contained board rather than a guess about the real one.
cat > "$TMP/card-fake-dashboard.py" <<'PYEOF'
import http.server, json, sys
cards_path, comments_path = sys.argv[2], sys.argv[3]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == '/api/kanban':
            body = open(cards_path, 'rb').read()
        elif self.path.startswith('/api/kanban/') and self.path.endswith('/comments'):
            cid = self.path[len('/api/kanban/'):-len('/comments')]
            try:
                allc = json.load(open(comments_path))
            except Exception:
                allc = {}
            body = json.dumps(allc.get(cid, [])).encode()
        else:
            body = b'[]'
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(body)
port = int(sys.argv[1])
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
PYEOF

card_fake_dashboard_start() { # $1 = cards JSON (file content), $2 = comments JSON ({cardId: [...]})
  local cards_f="$TMP/card-fake-cards.json" comments_f="$TMP/card-fake-comments.json"
  printf '%s' "$1" > "$cards_f"
  printf '%s' "$2" > "$comments_f"
  local port=$((20000 + RANDOM % 20000))
  # stdout/stderr MUST NOT inherit this function's own stdout: this is invoked via $(...), and a
  # backgrounded child that keeps that pipe's write end open (even after the function returns)
  # blocks the capture forever waiting for EOF that never comes (measured hang, case 17a).
  python3 "$TMP/card-fake-dashboard.py" "$port" "$cards_f" "$comments_f" >/dev/null 2>&1 &
  # $! inside a $(...) subshell doesn't survive into the caller's shell, so the PID goes to a
  # file (a side-channel), not a variable -- card_fake_dashboard_stop reads it back from there.
  echo $! > "$TMP/card-fake-pid"
  sleep 0.3
  echo "http://127.0.0.1:$port"
}
card_fake_dashboard_stop() {
  local pid; pid="$(cat "$TMP/card-fake-pid" 2>/dev/null)"
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  [ -n "$pid" ] && wait "$pid" 2>/dev/null
  true
}

# 17a. NO live mopsion card anywhere -- refused BEFORE the worktree step (proven the same way case
# 2's acquisition is proven: "no CleanCore worktree" would appear if it got that far, and must NOT
# here since no-such-agent-xyz has none).
fake_api="$(card_fake_dashboard_start '[
  {"id":"other1","project":"mopsion","status":"in_progress","assignee":"someone-else","title":"x"},
  {"id":"other2","project":"marveen","status":"in_progress","assignee":"no-such-agent-xyz","title":"x"}
]' '{}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED' && ! echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "no live mopsion card -> refused before a slot/worktree is ever touched"
else
  bad "expected an early NO-CARD-REFUSED refusal" "rc=$rc out=$out"
fi

# 17b. a live in_progress mopsion card assigned to the caller -> the precondition passes, and the
# run proceeds exactly as before (reaches the worktree step, same proof case 2 uses).
fake_api="$(card_fake_dashboard_start '[
  {"id":"mine1","project":"mopsion","status":"in_progress","assignee":"no-such-agent-xyz","title":"x"}
]' '{}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && ! echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "a live in_progress mopsion card lets the run proceed unchanged"
else
  bad "a live in_progress mopsion card should not have been refused" "rc=$rc out=$out"
fi

# 17c. no in_progress card, but a WAITING mopsion card the caller has commented on (gating it) ->
# also passes, per the requirement's "altala gate-elt waiting" half.
fake_api="$(card_fake_dashboard_start '[
  {"id":"gate1","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"gate1":[{"author":"no-such-agent-xyz","content":"QA reviewing"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && ! echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "a waiting mopsion card the caller is gating (commented on it) also lets the run proceed"
else
  bad "a gated-waiting mopsion card should not have been refused" "rc=$rc out=$out"
fi

# 17d. a mopsion card tagged BLOKKOLT-Peti-stop does not count, even if assigned/in_progress --
# that tag IS the stop this precondition exists to respect.
fake_api="$(card_fake_dashboard_start '[
  {"id":"stopped1","project":"mopsion","status":"in_progress","assignee":"no-such-agent-xyz","title":"[BLOKKOLT-Peti-stop] x"}
]' '{}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "a BLOKKOLT-Peti-stop-tagged card does not count as a live card"
else
  bad "a stop-tagged card should not have justified the run" "rc=$rc out=$out"
fi

# 17e. the explicit override bypasses the check, and the usage is logged (not silent).
fake_api="$(card_fake_dashboard_start '[]' '{}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       CLEANCORE_SUITE_ALLOW_NO_CARD=1 bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && echo "$out" | grep -q 'NO-CARD-OVERRIDE-USED'; then
  ok "CLEANCORE_SUITE_ALLOW_NO_CARD=1 bypasses the check, and logs that it did"
else
  bad "the override should have proceeded and logged its own use" "rc=$rc out=$out"
fi

# 17f. CONTROL: dashboard unreachable (the house default, 127.0.0.1:9) fails OPEN, same stance as
# the memory precondition -- a transient dashboard outage must not block every suite run fleet-wide.
# This is exactly what cases 1-16 above already exercised throughout (API unreachable in all of
# them); this case only additionally asserts the specific NO-CARD-CHECK-UNKNOWN marker appears.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && echo "$out" | grep -q 'NO-CARD-CHECK-UNKNOWN'; then
  ok "an unreachable dashboard fails OPEN on the card check, same as the memory precondition"
else
  bad "an unreachable dashboard should fail open, not block the run" "rc=$rc out=$out"
fi

# --- 18. M1 TOKEN-TMP LEAK FIX (card c0408a1c, RedHat NO-GO 18680) ------------------------------
# _hdr() used to leak a fresh 0600 Authorization-bearing mktemp file on every call: `h="$(_hdr)"`
# ran it in a forked subshell, whose own EXIT trap cleaned up a copy the parent script's _hdr_file
# never saw. Point TMPDIR at a private, empty directory and count what is left in it after several
# runs that each exercise _hdr at least once (the live-card check always calls it, REFUSED or not).
HDRLEAK="$TMP/hdr-leak"
mkdir -p "$HDRLEAK"
for _ in 1 2 3 4 5; do
  env "${env_common[@]}" TMPDIR="$HDRLEAK" CLEANCORE_SUITE_WAIT_MAX_S=2 \
      bash "$RUN" no-such-agent-xyz >/dev/null 2>&1
done
leftover="$(find "$HDRLEAK" -type f | wc -l)"
if [[ "$leftover" -eq 0 ]]; then
  ok "M1: 5 runs through the live-card precondition leave 0 leftover header files in TMPDIR"
else
  bad "M1: header-file leak still present" "leftover=$leftover files: $(find "$HDRLEAK" -type f)"
fi

# --- 19. D1: REFUSE A MARVEEN TEST RUN OUTRIGHT (card c0408a1c, MikroB 18681; reworked dffbb55f) -
# Measured 2026-10-12/13: qa2 and backend2 ran a marveen file through this script while sitting in
# a marveen checkout. The check is MARKER-based now (git toplevel + store/fleet-test.sh), not two
# hardcoded prefixes, so every fixture below is a REAL git repo -- a bare directory is simply not a
# marveen tree under this logic, by construction, which is exactly the point.
mk_fake_marveen() { # $1 = dir to create and git-init with a store/fleet-test.sh marker
  mkdir -p "$1/store" "$1/src/__tests__"
  git -C "$1" init -q
  : > "$1/store/fleet-test.sh"
  git -C "$1" -c user.email=a@b -c user.name=t add -A
  git -C "$1" -c user.email=a@b -c user.name=t commit -q -m one
}
FAKE_MARVEEN_MAIN="$TMP/fake-marveen-main"
mk_fake_marveen "$FAKE_MARVEEN_MAIN"
touch "$FAKE_MARVEEN_MAIN/src/__tests__/gemini-offload-dispatch.test.ts"
git -C "$FAKE_MARVEEN_MAIN" add -A
git -C "$FAKE_MARVEEN_MAIN" -c user.email=a@b -c user.name=t commit -q -m two

# A SECOND, unrelated marveen-shaped tree at an ARBITRARY path (neither a "main clone" nor under
# any "agent-worktrees" directory) -- this is the exact gap RedHat measured live (comment 18896,
# bypass c): a gate agent's own throwaway worktree, e.g. /home/neon/cc-gate-<card>-qa2-<sha> or
# /home/neon/marveen-gate-worktrees/..., is neither. The marker check must refuse this one too,
# with no override naming it specially.
FAKE_MARVEEN_GATE_WT="$TMP/cc-gate-dffbb55f-someagent-abc123"
mk_fake_marveen "$FAKE_MARVEEN_GATE_WT"
touch "$FAKE_MARVEEN_GATE_WT/src/__tests__/some-gate-test.test.ts"
git -C "$FAKE_MARVEEN_GATE_WT" add -A
git -C "$FAKE_MARVEEN_GATE_WT" -c user.email=a@b -c user.name=t commit -q -m two

# A real (non-marveen) mopsion-shaped tree, for the negative control cases below: a git repo that
# does NOT carry store/fleet-test.sh must never be mistaken for a marveen one.
FAKE_MOPSION_WT="$TMP/fake-mopsion-worktree"
mkdir -p "$FAKE_MOPSION_WT"
git -C "$FAKE_MOPSION_WT" init -q
: > "$FAKE_MOPSION_WT/README.md"
git -C "$FAKE_MOPSION_WT" add -A
git -C "$FAKE_MOPSION_WT" -c user.email=a@b -c user.name=t commit -q -m one

# 19a. cwd is the (fake) marveen main checkout -> REFUSED, names fleet-test.sh.
out="$(cd "$FAKE_MARVEEN_MAIN" && env "${env_common[@]}" bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- the caller's cwd" && echo "$out" | grep -q 'fleet-test.sh'; then
  ok "D1: cwd under the marveen main checkout is refused, naming fleet-test.sh"
else
  bad "D1: a marveen-main cwd should have been refused" "rc=$rc out=$out"
fi

# 19b (K7b, card dffbb55f): cwd is an ARBITRARY marveen checkout -- the gate-worktree shape --
# refused by the MARKER, with no prefix naming it. This is the case the old prefix-based D1
# missed (RedHat 18896, bypass c): neither "main clone" nor "marveen-agent-worktrees".
out="$(cd "$FAKE_MARVEEN_GATE_WT" && env "${env_common[@]}" bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- the caller's cwd"; then
  ok "D1 (K7b): cwd under an arbitrary marveen gate-worktree (no fixed prefix) is refused"
else
  bad "D1 (K7b): an arbitrary marveen gate-worktree cwd should have been refused" "rc=$rc out=$out"
fi

# 19b-control. CONTROL: a real mopsion-shaped git repo (no store/fleet-test.sh) is NOT refused by
# the cwd check -- proves the marker check is not blanket-failing on "any git repo".
out="$(cd "$FAKE_MOPSION_WT" && env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "D1 CONTROL: a real mopsion git repo (no fleet-test.sh marker) is not refused"
else
  bad "D1 CONTROL: a mopsion repo without the marker should not trip D1" "rc=$rc out=$out"
fi

# 19c. cwd is clean (this selftest's own $TMP, not a git repo), but a vitest argument names an
# existing marveen file by absolute path -> REFUSED, and the suggested fix quotes that argument.
out="$(env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- "$FAKE_MARVEEN_MAIN/src/__tests__/gemini-offload-dispatch.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument" && echo "$out" | grep -q 'gemini-offload-dispatch.test.ts'; then
  ok "D1: a vitest argument naming a marveen file is refused, quoting the argument"
else
  bad "D1: a marveen-file vitest argument should have been refused" "rc=$rc out=$out"
fi

# 19c2 (K7b for arguments): a vitest argument naming a file under the ARBITRARY gate-worktree (not
# under any fixed prefix) is refused too -- the old code's argument half had the SAME two-prefix
# gap as the cwd half.
out="$(env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- "$FAKE_MARVEEN_GATE_WT/src/__tests__/some-gate-test.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument"; then
  ok "D1 (K7b): a vitest argument under an arbitrary marveen gate-worktree is refused"
else
  bad "D1 (K7b): an arbitrary-gate-worktree vitest argument should have been refused" "rc=$rc out=$out"
fi

# 19d. CONTROL: a non-existent path that merely LOOKS like a marveen path is not refused by the
# argument check (only a file that actually exists there counts) -- proven by reaching past D1 into
# the ordinary "no CleanCore worktree" failure.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz -- "$FAKE_MARVEEN_MAIN/src/__tests__/no-such-file.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree'; then
  ok "D1 CONTROL: a non-existent marveen-shaped path is not refused -- only real files are"
else
  bad "D1 CONTROL: a non-existent path should not trip the argument check" "rc=$rc out=$out"
fi

# 19e. --worktree exempts the cwd check (card 08eb6402's prepare/suite/land callers, e.g.
# mopsion-preland.sh, pin an explicit worktree and never cd out of their own process first).
FAKE_WT="$TMP/fake-pinned-worktree"
mkdir -p "$FAKE_WT"
out="$(cd "$FAKE_MARVEEN_MAIN" && env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=2 \
       bash "$RUN" --worktree "$FAKE_WT" no-such-agent-xyz 2>&1)"; rc=$?
if ! echo "$out" | grep -q "REFUSED -- the caller's cwd"; then
  ok "D1: --worktree exempts the cwd check (an explicitly pinned worktree, cwd is irrelevant)"
else
  bad "D1: --worktree should have exempted the cwd check" "rc=$rc out=$out"
fi

# 19f (K10b, card dffbb55f): --worktree exempts the CWD check, but NOT the ARGUMENT check -- a
# --worktree caller passing a RELATIVE marveen-file argument (resolved against its own, non-
# marveen cwd) must still be refused. Nothing in the --worktree branch above skips the argument
# loop; this pins that it stays that way.
out="$(cd "$FAKE_MARVEEN_MAIN" && env "${env_common[@]}" CLEANCORE_SUITE_WAIT_MAX_S=2 \
       bash "$RUN" --worktree "$FAKE_WT" no-such-agent-xyz -- src/__tests__/gemini-offload-dispatch.test.ts 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument"; then
  ok "D1 (K10b): --worktree does not exempt a relative marveen-file ARGUMENT, only the cwd"
else
  bad "D1 (K10b): a --worktree caller's marveen-file argument should still be refused" "rc=$rc out=$out"
fi

# 19g (K9, card dffbb55f): CLEANCORE_SUITE_ALLOW_NO_CARD=1 does not exempt the cwd check either --
# D1 runs before the no-card override is even read, and must stay that way regardless of it.
out="$(cd "$FAKE_MARVEEN_MAIN" && env "${env_common[@]}" CLEANCORE_SUITE_ALLOW_NO_CARD=1 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- the caller's cwd"; then
  ok "D1 (K9): CLEANCORE_SUITE_ALLOW_NO_CARD=1 does not exempt a marveen cwd"
else
  bad "D1 (K9): the no-card override should not have exempted a marveen cwd" "rc=$rc out=$out"
fi

# 19h (K9b, card dffbb55f): the same override does not exempt the ARGUMENT check either.
out="$(env "${env_common[@]}" CLEANCORE_SUITE_ALLOW_NO_CARD=1 \
       bash "$RUN" no-such-agent-xyz -- "$FAKE_MARVEEN_MAIN/src/__tests__/gemini-offload-dispatch.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument"; then
  ok "D1 (K9b): CLEANCORE_SUITE_ALLOW_NO_CARD=1 does not exempt a marveen-file argument"
else
  bad "D1 (K9b): the no-card override should not have exempted a marveen-file argument" "rc=$rc out=$out"
fi

# 19i (K12, card dffbb55f): a RELATIVE marveen-file argument, resolved against the caller's cwd
# (no --worktree this time), is refused exactly like the absolute form in 19c -- the realpath -m
# resolution must actually be applied, not just the absolute-path branch.
out="$(cd "$FAKE_MARVEEN_MAIN" && env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- src/__tests__/gemini-offload-dispatch.test.ts 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED"; then
  ok "D1 (K12): a relative marveen-file argument resolved against cwd is refused"
else
  bad "D1 (K12): a relative marveen-file argument should have been refused" "rc=$rc out=$out"
fi

# --- 19j-l. THE THREE MEASURED BYPASSES (card dffbb55f, RedHat 18896 "a/b/c") -------------------

# 19j (bypass a): a literal ".." segment in a relative argument, from a non-marveen cwd, must not
# sail through unnormalized. realpath -m collapses it before the marker check runs.
NONMARVEEN_CWD="$TMP/plain-cwd-for-dotdot"
mkdir -p "$NONMARVEEN_CWD"
out="$(cd "$NONMARVEEN_CWD" && env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- "../$(basename "$FAKE_MARVEEN_MAIN")/src/__tests__/gemini-offload-dispatch.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument"; then
  ok "D1 bypass (a): a literal '..' segment in the argument is normalized, still refused"
else
  bad "D1 bypass (a): a '..'-relative marveen argument should have been refused" "rc=$rc out=$out"
fi

# 19k (bypass b): a symlink living in a non-marveen directory, pointing AT a marveen file, is
# followed to its real target -- refused by what it resolves to, not by its own (clean) path.
SYMLINK_DIR="$TMP/plain-cwd-for-symlink"
mkdir -p "$SYMLINK_DIR"
ln -s "$FAKE_MARVEEN_MAIN/src/__tests__/gemini-offload-dispatch.test.ts" "$SYMLINK_DIR/innocent-looking.test.ts"
out="$(env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- "$SYMLINK_DIR/innocent-looking.test.ts" 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED -- vitest argument"; then
  ok "D1 bypass (b): a symlink pointing at a marveen file is followed and refused"
else
  bad "D1 bypass (b): a symlink to a marveen file should have been refused" "rc=$rc out=$out"
fi

# 19l (bypass c): the cwd is an ARBITRARY marveen gate-worktree (neither prefix) AND the argument
# is relative -- both halves of the gap RedHat measured live, together. Already covered discretely
# by 19b/19i; this is the combined shape actually measured on the real fleet (QA2's gate-worktree).
out="$(cd "$FAKE_MARVEEN_GATE_WT" && env "${env_common[@]}" \
       bash "$RUN" no-such-agent-xyz -- src/__tests__/some-gate-test.test.ts 2>&1)"; rc=$?
if [[ $rc -eq 2 ]] && echo "$out" | grep -q "REFUSED"; then
  ok "D1 bypass (c): an arbitrary gate-worktree cwd + relative argument together are refused"
else
  bad "D1 bypass (c): the combined gate-worktree shape should have been refused" "rc=$rc out=$out"
fi

# --- 20. D2: A GATE AGENT'S FIRST RUN ON A WAITING CARD (card c0408a1c, MikroB 18681) -----------
# A gate agent (qa/qa2/cybersec/cybersec2/cybered) tests the suite BEFORE posting its own verdict,
# so it never has a comment of its own yet on its first run -- accepted instead on a non-stop-tagged
# waiting mopsion card that already carries a builder's REVIEW comment. A BUILDER keeps the old
# rule: its own comment is still required.
# NOTE: the caller here MUST be a real gate-list name ("qa") to exercise the is_gate branch, but
# calling mopsion-suite-run.sh with a bare agent name (no --worktree) resolves agent-worktree.sh
# qa --path -- qa's REAL, live worktree -- and would run the REAL full suite under qa's identity
# (measured: a first attempt without --worktree ran a genuine 1038-file vitest suite for 25+
# minutes before being killed). --worktree with a path that does NOT exist makes the worktree
# step fail in milliseconds, deterministically, without ever touching agent-worktree.sh.
FAKE_WT_NOEXIST="$TMP/fake-worktree-does-not-exist"
fake_api="$(card_fake_dashboard_start '[
  {"id":"gate2","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"gate2":[{"author":"the-builder","content":"REVIEW: kesz, ime az eredmeny..."}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" --worktree "$FAKE_WT_NOEXIST" qa 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q -- "--worktree '$FAKE_WT_NOEXIST' does not exist" && ! echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "D2: a gate agent's first run is accepted on a waiting card with a builder REVIEW comment"
else
  bad "D2: a gate agent's first run should have been accepted" "rc=$rc out=$out"
fi

# 20b. CONTROL: the same card/comments, but the caller is a BUILDER (not in the gate list) -- the
# old rule still applies, and with no comment of its own it is refused.
fake_api="$(card_fake_dashboard_start '[
  {"id":"gate2","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"gate2":[{"author":"the-builder","content":"REVIEW: kesz, ime az eredmeny..."}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "D2 CONTROL: a non-gate caller with no comment of its own is still refused"
else
  bad "D2 CONTROL: a non-gate, non-commenting caller should still be refused" "rc=$rc out=$out"
fi

# --- 21. M2: NEGATIVE CASES FOR THE WAITING/GATE BRANCH (card c0408a1c, RedHat NO-GO 18680) -----
# RedHat's mutation testing found these three conditions unpinned: removing any of them left the
# selftest at 50/50 green. Each case below is the one a removed check would wrongly accept.

# 21a. a waiting card tagged BLOKKOLT-Peti-stop, even with the caller's OWN comment on it, must
# still be REFUSED -- the stop tag wins over a real gating comment.
fake_api="$(card_fake_dashboard_start '[
  {"id":"stopped-waiting","project":"mopsion","status":"waiting","assignee":"the-builder","title":"[BLOKKOLT-Peti-stop] x"}
]' '{"stopped-waiting":[{"author":"no-such-agent-xyz","content":"QA reviewing"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "M2: a stop-tagged waiting card is refused even with the caller's own comment on it"
else
  bad "M2: a stop-tagged waiting card should not have justified the run" "rc=$rc out=$out"
fi

# 21b. a waiting card tagged project=marveen (not mopsion), with the caller's own comment, must
# still be REFUSED -- the project filter applies to the waiting branch too.
fake_api="$(card_fake_dashboard_start '[
  {"id":"wrong-project-waiting","project":"marveen","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"wrong-project-waiting":[{"author":"no-such-agent-xyz","content":"QA reviewing"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "M2: a non-mopsion-project waiting card is refused even with the caller's own comment"
else
  bad "M2: a marveen-project waiting card should not have justified the run" "rc=$rc out=$out"
fi

# 21c. a waiting mopsion card with a REVIEW comment from someone else, where the caller is neither
# its author NOR a gate agent, must be REFUSED -- a non-gate caller may not ride a stranger's REVIEW.
fake_api="$(card_fake_dashboard_start '[
  {"id":"strangers-review","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"strangers-review":[{"author":"the-builder","content":"REVIEW: kesz"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "M2: a non-gate, non-author caller is refused even when a REVIEW comment exists from someone else"
else
  bad "M2: a non-gate, non-author caller should not ride a stranger's REVIEW comment" "rc=$rc out=$out"
fi

# 21d. the project casefold ("Mopsion") is honoured in the waiting/gate branch too, not only the
# in_progress branch (case 17's positive cases only ever used the lowercase spelling).
fake_api="$(card_fake_dashboard_start '[
  {"id":"casefold-waiting","project":"Mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"casefold-waiting":[{"author":"no-such-agent-xyz","content":"QA reviewing"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" no-such-agent-xyz 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'no CleanCore worktree' && ! echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "M2: project casefold ('Mopsion') is honoured in the waiting/gate branch"
else
  bad "M2: a casefold-variant project spelling should not have been refused" "rc=$rc out=$out"
fi

# 21e (K5, card dffbb55f): a waiting mopsion card whose ONLY comment is INFO-ONLY (not a REVIEW)
# must be REFUSED for a gate agent too -- the gate branch accepts a builder's REVIEW, not just any
# comment. RedHat's mutation sweep (18896) found this filter unpinned: removing the "starts with
# REVIEW" check left the selftest fully green because nothing exercised a waiting card with a
# non-REVIEW comment and a gate caller together.
fake_api="$(card_fake_dashboard_start '[
  {"id":"info-only-waiting","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
]' '{"info-only-waiting":[{"author":"the-builder","content":"INFO-ONLY PAUSED-SEMAPHORE\n\nqueueing, not a verdict"}]}')"
out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
       bash "$RUN" --worktree "$TMP/fake-worktree-does-not-exist-k5" qa 2>&1)"; rc=$?
card_fake_dashboard_stop
if [[ $rc -eq 3 ]] && echo "$out" | grep -q 'NO-CARD-REFUSED'; then
  ok "M2 (K5): a gate agent is refused on a waiting card whose only comment is INFO-ONLY, not REVIEW"
else
  bad "M2 (K5): an INFO-ONLY-only waiting card should not have justified a gate agent's run" "rc=$rc out=$out"
fi

# 21f (K13, card dffbb55f): the gate-agent list covers more than just "qa" -- the selftest's D2
# case (20) only ever exercised one name, so a mutant narrowing the list to a single gate name
# stayed green. Pin at least cybered and cybersec2 too.
for gate_name in cybered cybersec2; do
  fake_api="$(card_fake_dashboard_start '[
    {"id":"gate-list-check","project":"mopsion","status":"waiting","assignee":"the-builder","title":"x"}
  ]' '{"gate-list-check":[{"author":"the-builder","content":"REVIEW: kesz, ime az eredmeny..."}]}')"
  out="$(env "${env_common[@]}" CLEANCORE_SUITE_API="$fake_api" CLEANCORE_SUITE_WAIT_MAX_S=5 \
         bash "$RUN" --worktree "$TMP/fake-worktree-does-not-exist-k13-$gate_name" "$gate_name" 2>&1)"; rc=$?
  card_fake_dashboard_stop
  if [[ $rc -eq 3 ]] && echo "$out" | grep -q -- "--worktree '$TMP/fake-worktree-does-not-exist-k13-$gate_name' does not exist" \
     && ! echo "$out" | grep -q 'NO-CARD-REFUSED'; then
    ok "M2 (K13): gate agent '$gate_name' is accepted on a waiting card with a builder REVIEW comment"
  else
    bad "M2 (K13): gate agent '$gate_name' should have been accepted via the gate-list branch" "rc=$rc out=$out"
  fi
done

# --- _token_file resolves to its OWN repo's token file, not the caller's cwd (card 56b14f14
# round 2, qa2 comment 26511) -------------------------------------------------------------------
# `--path-format=absolute` is already in place at the git-common-dir call, but gate-worktree-
# pattern/fleet-test.sh always run this script from inside a LINKED WORKTREE, where
# --git-common-dir is already absolute with or without that flag (a worktree's .git is a FILE
# pointing at an absolute gitdir) -- so running this selftest from the worktree alone cannot tell
# the fix apart from the pre-fix line. Build a REAL (non-worktree) repo via `git init`, with $HERE
# pointed at a directory WITHOUT a local .dashboard-token beside it (so the fallback branch, the
# one this card's fix touches, actually runs instead of taking the short-circuit at line ~249),
# and call from an UNRELATED repo's cwd so a caller-cwd dependency cannot coincidentally resolve
# right anyway. _token_file is pure (no side effects beyond the lookup), so it is sourced directly
# out of the live script rather than duplicated here.
token_file_cwd_pin="$(
  MAIN_REPO="$(mktemp -d)"; MAIN_REPO="$(cd "$MAIN_REPO" && pwd -P)"
  CALLER_REPO="$(mktemp -d)"
  trap 'rm -rf "$MAIN_REPO" "$CALLER_REPO"' EXIT
  git init -q "$MAIN_REPO"
  mkdir -p "$MAIN_REPO/other-dir" "$MAIN_REPO/store"
  printf 'main-repo-token' > "$MAIN_REPO/store/.dashboard-token"
  git init -q "$CALLER_REPO"
  cd "$CALLER_REPO" || exit 1
  HERE="$MAIN_REPO/other-dir"
  source <(sed -n '/^_token_file() {/,/^}/p' "$RUN")
  tf="$(_token_file)"
  [ "$tf" = "$MAIN_REPO/store/.dashboard-token" ] && echo "OK" || echo "BROKEN:$tf"
)"
if [[ "$token_file_cwd_pin" == "OK" ]]; then
  ok "_token_file resolves to its own repo's token file from a real (non-worktree) checkout, called from an unrelated repo's cwd"
else
  bad "_token_file resolves to its own repo's token file from a real (non-worktree) checkout, called from an unrelated repo's cwd" "$token_file_cwd_pin"
fi

echo "mopsion-suite-run.selftest: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
