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
for fn in land_one land_batch; do
  if [ "$fn" = "land_one" ]; then src="$LAND_ONE_SRC"; else src="$LAND_BATCH_SRC"; fi
  export_block="$(printf '%s\n' "$src" | awk '/^  export FLEET_TEST_PRIORITY=land$/,/^  export FLEET_TEST_NO_CACHE=1$/')"
  if [ -z "$export_block" ]; then
    echo "  FAIL $fn (behavioral): could not extract the export block to run it for real"
    fail=1
    continue
  fi
  CHILD_OUT="$(bash -c "$export_block"'
echo "NO_CACHE=$FLEET_TEST_NO_CACHE"
' )"
  case "$CHILD_OUT" in
    *"NO_CACHE=1"*) echo "  ok   $fn (behavioral): the real export lines leave FLEET_TEST_NO_CACHE=1 set in a child process" ;;
    *) echo "  FAIL $fn (behavioral): child process did not see FLEET_TEST_NO_CACHE=1 (got '$CHILD_OUT')"; fail=1 ;;
  esac
done

if [ "$fail" -eq 0 ]; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
