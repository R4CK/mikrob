#!/usr/bin/env bash
# Self-test for CYBERSEC NO-GO 42195 F-1 (HIGH): marveen-land.sh must NEVER let a fleet-test.sh
# call it runs consume the author-iteration result cache (card d9fdc25c) -- a merge sha is
# predictable enough that another agent, or a stale/accidental entry, could pre-plant a green
# entry and make a real landing's verdict skip the suite entirely. Fix-Direction 42196 point 1
# requires "a test that goes red if the export is removed from any path."
#
# Two things are checked, not just one, because a text pin alone proves the LINE exists, not
# that it actually reaches the environment a fleet-test.sh call runs in (guards-that-pin-
# behaviour point 1: ask the tool for the resolved value, not just the source text):
#   A. STRUCTURAL: `export FLEET_TEST_NO_CACHE=1` is a whole-line match (not a substring that a
#      comment could also satisfy) inside land_one()/land_batch(), and it appears BEFORE every
#      run_fg_killable call that names fleet-test.sh in that same function body.
#   B. BEHAVIORAL: the real `export FLEET_TEST_PRIORITY=land` / `export FLEET_TEST_NO_CACHE=1`
#      lines, extracted verbatim and run in a real subshell, actually leave the variable set to
#      "1" in a child process -- not reimplemented, the real source lines.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAND_SCRIPT="$HERE/marveen-land.sh"
fail=0

# Returns 0 (ordered correctly) or 1 (not ordered / missing) -- pure predicate, no printing, so
# it can be reused for both the real check and the mutant check without a global side effect.
is_export_ordered_before_call() { # $1=function body text
  local body="$1" export_ln call_ln
  export_ln="$(printf '%s\n' "$body" | grep -n '^  export FLEET_TEST_NO_CACHE=1$' | head -1 | cut -d: -f1)"
  [ -n "$export_ln" ] || return 1
  call_ln="$(printf '%s\n' "$body" | grep -n 'run_fg_killable .*fleet-test\.sh' | head -1 | cut -d: -f1)"
  [ -n "$call_ln" ] || return 1
  [ "$export_ln" -lt "$call_ln" ]
}

LAND_ONE_SRC="$(awk '/^land_one\(\) \{$/{p=1} p{print} p&&/^}$/{exit}' "$LAND_SCRIPT")"
[ -n "$LAND_ONE_SRC" ] || { echo "FATAL: could not extract land_one from $LAND_SCRIPT -- anchor moved" >&2; exit 1; }
LAND_BATCH_SRC="$(awk '/^land_batch\(\) \{$/{p=1} p{print} p&&/^}$/{exit}' "$LAND_SCRIPT")"
[ -n "$LAND_BATCH_SRC" ] || { echo "FATAL: could not extract land_batch from $LAND_SCRIPT -- anchor moved" >&2; exit 1; }
LAND_ONE_CALL_COUNT="$(printf '%s\n' "$LAND_ONE_SRC" | grep -c 'run_fg_killable .*fleet-test\.sh')"
LAND_BATCH_CALL_COUNT="$(printf '%s\n' "$LAND_BATCH_SRC" | grep -c 'run_fg_killable .*fleet-test\.sh')"
[ "$LAND_ONE_CALL_COUNT" -ge 1 ] || { echo "FATAL: land_one has 0 fleet-test.sh calls -- anchor moved" >&2; exit 1; }
[ "$LAND_BATCH_CALL_COUNT" -ge 1 ] || { echo "FATAL: land_batch has 0 fleet-test.sh calls -- anchor moved" >&2; exit 1; }

if is_export_ordered_before_call "$LAND_ONE_SRC"; then
  echo "  ok   land_one: FLEET_TEST_NO_CACHE=1 is exported before the first fleet-test.sh call ($LAND_ONE_CALL_COUNT call(s) covered)"
else
  echo "  FAIL land_one: FLEET_TEST_NO_CACHE=1 missing, or not before the first fleet-test.sh call"
  fail=1
fi
if is_export_ordered_before_call "$LAND_BATCH_SRC"; then
  echo "  ok   land_batch: FLEET_TEST_NO_CACHE=1 is exported before the first fleet-test.sh call ($LAND_BATCH_CALL_COUNT call(s) covered)"
else
  echo "  FAIL land_batch: FLEET_TEST_NO_CACHE=1 missing, or not before the first fleet-test.sh call"
  fail=1
fi

# Mutant: strip the export line from each extracted body -- the predicate above must flip to
# false, proving it is load-bearing (not satisfied by a comment or by any export elsewhere).
LAND_ONE_MUTANT="$(printf '%s\n' "$LAND_ONE_SRC" | grep -v '^  export FLEET_TEST_NO_CACHE=1$')"
LAND_BATCH_MUTANT="$(printf '%s\n' "$LAND_BATCH_SRC" | grep -v '^  export FLEET_TEST_NO_CACHE=1$')"
if is_export_ordered_before_call "$LAND_ONE_MUTANT"; then
  echo "  FAIL land_one mutant: removing the export line did NOT flip the check -- it is vacuous"
  fail=1
else
  echo "  ok   land_one mutant: removing the export line flips the check to false, proving it load-bearing"
fi
if is_export_ordered_before_call "$LAND_BATCH_MUTANT"; then
  echo "  FAIL land_batch mutant: removing the export line did NOT flip the check -- it is vacuous"
  fail=1
else
  echo "  ok   land_batch mutant: removing the export line flips the check to false, proving it load-bearing"
fi

# B. BEHAVIORAL: run the real export lines (extracted verbatim, not retyped) in a subshell and
# confirm a child process actually inherits FLEET_TEST_NO_CACHE=1 -- proves the export reaches
# the environment a run_fg_killable-spawned fleet-test.sh would see, not just that the text exists.
#
# CYBERSEC NO-GO 42245 N-2: the ORIGINAL version of this extraction used an awk RANGE
# (/start/,/end/) with the NO_CACHE export line as the end anchor. When that line is missing
# (exactly the regression this test exists to catch), the range never closes and awk prints
# EVERYTHING FROM the start pattern to the end of the function body -- for land_one, that is the
# merge, `git reset --hard`, `git push origin HEAD:$DEFAULT_BRANCH` and worktree removal, which
# `bash -c` then ran for real (cybersec's measured incident: a minute-long hang executing
# production landing code on a mutant run of this very selftest). Fixed by extracting the two
# EXACT lines with `grep -x` instead of a range: a missing line yields empty output, nothing to
# run, never a hang.
extract_and_run_exports() { # $1=function body text; sets CHILD_OUT; returns 1 if a line is missing
  local body="$1" priority_line nocache_line
  priority_line="$(printf '%s\n' "$body" | grep -x '  export FLEET_TEST_PRIORITY=land')"
  nocache_line="$(printf '%s\n' "$body" | grep -x '  export FLEET_TEST_NO_CACHE=1')"
  if [ -z "$priority_line" ] || [ -z "$nocache_line" ]; then
    CHILD_OUT=""
    return 1
  fi
  CHILD_OUT="$(timeout 2 bash -c "$priority_line
$nocache_line
echo \"NO_CACHE=\$FLEET_TEST_NO_CACHE\"")"
  return 0
}

for fn in land_one land_batch; do
  if [ "$fn" = "land_one" ]; then src="$LAND_ONE_SRC"; else src="$LAND_BATCH_SRC"; fi
  if extract_and_run_exports "$src"; then
    case "$CHILD_OUT" in
      *"NO_CACHE=1"*) echo "  ok   $fn (behavioral): the real export lines leave FLEET_TEST_NO_CACHE=1 set in a child process" ;;
      *) echo "  FAIL $fn (behavioral): child process did not see FLEET_TEST_NO_CACHE=1 (got '$CHILD_OUT')"; fail=1 ;;
    esac
  else
    echo "  FAIL $fn (behavioral): could not extract both exact export lines to run them for real"
    fail=1
  fi
done

# Mutant (N-2): with the NO_CACHE export line stripped (the exact regression this test exists
# for), the exact-line extraction above must find nothing to run, reject FAST, and never execute
# anything beyond the two lines it was handed -- never a hang, never the rest of the function.
# A hard `timeout` inside extract_and_run_exports is belt-and-suspenders against a future
# regression of the extraction itself; this asserts the real wall-clock behaviour, not just that
# the function returns the right code.
MUTANT_N2_START="$(date +%s)"
if extract_and_run_exports "$LAND_ONE_MUTANT"; then
  echo "  FAIL land_one mutant (behavioral, N-2): extraction succeeded even with the export line stripped -- the function above is vacuous"
  fail=1
else
  MUTANT_N2_ELAPSED=$(( $(date +%s) - MUTANT_N2_START ))
  if [ "$MUTANT_N2_ELAPSED" -gt 1 ]; then
    echo "  FAIL land_one mutant (behavioral, N-2): rejecting the mutant source took ${MUTANT_N2_ELAPSED}s -- too slow for a two-line extraction, suspect more than intended ran"
    fail=1
  else
    echo "  ok   land_one mutant (behavioral, N-2): with the export line removed, extraction finds nothing to run and rejects in ${MUTANT_N2_ELAPSED}s -- no hang, no production code executed (closes cybersec's measured incident)"
  fi
fi

# N-5 fix (cybersec NO-GO 42245): the structural check above only proves the export precedes the
# FIRST fleet-test.sh call -- cybersec's own mutant ("unset FLEET_TEST_NO_CACHE right before the
# dual-copy call") survived, because land_one/land_batch each call fleet-test.sh more than once
# and nothing checked what happens between the export and a LATER call.
no_unset_between_export_and_last_call() { # $1=function body text
  local body="$1" export_ln last_call_ln between
  export_ln="$(printf '%s\n' "$body" | grep -n '^  export FLEET_TEST_NO_CACHE=1$' | head -1 | cut -d: -f1)"
  [ -n "$export_ln" ] || return 1
  last_call_ln="$(printf '%s\n' "$body" | grep -n 'run_fg_killable .*fleet-test\.sh' | tail -1 | cut -d: -f1)"
  [ -n "$last_call_ln" ] || return 1
  between="$(printf '%s\n' "$body" | sed -n "${export_ln},${last_call_ln}p")"
  ! printf '%s\n' "$between" | grep -qE '(^|[^A-Za-z0-9_])unset[[:space:]]+FLEET_TEST_NO_CACHE([^A-Za-z0-9_]|$)|FLEET_TEST_NO_CACHE=(0|"")'
}

if no_unset_between_export_and_last_call "$LAND_ONE_SRC"; then
  echo "  ok   land_one: nothing between the export and the last fleet-test.sh call unsets or clears FLEET_TEST_NO_CACHE ($LAND_ONE_CALL_COUNT call(s) covered)"
else
  echo "  FAIL land_one: something between the export and the last fleet-test.sh call unsets/clears FLEET_TEST_NO_CACHE"
  fail=1
fi
if no_unset_between_export_and_last_call "$LAND_BATCH_SRC"; then
  echo "  ok   land_batch: nothing between the export and the last fleet-test.sh call unsets or clears FLEET_TEST_NO_CACHE ($LAND_BATCH_CALL_COUNT call(s) covered)"
else
  echo "  FAIL land_batch: something between the export and the last fleet-test.sh call unsets/clears FLEET_TEST_NO_CACHE"
  fail=1
fi

# Mutant (N-5): insert `unset FLEET_TEST_NO_CACHE` right before the LAST fleet-test.sh call --
# cybersec's own named mutant ("right before the dual-copy call") -- must now be caught.
LAST_CALL_LINE="$(printf '%s\n' "$LAND_ONE_SRC" | grep -n 'run_fg_killable .*fleet-test\.sh' | tail -1 | cut -d: -f1)"
LAND_ONE_N5_MUTANT="$(printf '%s\n' "$LAND_ONE_SRC" | sed "${LAST_CALL_LINE}i\\  unset FLEET_TEST_NO_CACHE")"
if no_unset_between_export_and_last_call "$LAND_ONE_N5_MUTANT"; then
  echo "  FAIL land_one mutant (N-5): inserting 'unset FLEET_TEST_NO_CACHE' before the last call did NOT flip the check -- it is vacuous"
  fail=1
else
  echo "  ok   land_one mutant (N-5): inserting 'unset FLEET_TEST_NO_CACHE' before the last call flips the check to false, proving it load-bearing"
fi

# d9fdc25c round (store-selftests-all-run.test.ts > store-selftests-all-run.test.ts, cards
# 711a7e57/2003e04b): discovered pre-existing -- this file's bare "PASS"/"FAIL" tail matched none
# of that test's OK_SHAPES, so a full fleet-test.sh run never actually verified this selftest ran
# (the harness read exit 0 and moved on, same "green but never checked" class the OK_SHAPES
# mechanism exists to close). Matching the established "ok ...\nselftest: PASS" shape (several
# other selftests already use it) instead of inventing a new one-off regex for the checker.
if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
