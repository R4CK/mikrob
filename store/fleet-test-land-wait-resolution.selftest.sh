#!/usr/bin/env bash
# fleet-test-land-wait-resolution.selftest.sh -- pins the EFFECTIVE LOCK_WAIT_SECONDS fleet-test.sh
# finally uses for a verified land and for a demoted (verification-failed) run (card 0589b2d6,
# round 2, QA FAIL 43432 / QA2 FAIL 43427 / CYBERSEC NO-GO 43431).
#
# WHY THIS EXISTS. Round 1 of this card raised a marveen-land.sh-side constant
# (LAND_FLEET_LOCK_WAIT_S) and pinned only the value marveen-land.sh EXPORTS -- never the value
# fleet-test.sh actually resolves to. All three gates found the same thing by reading
# fleet-test.sh directly: line 481, unconditionally for a VERIFIED land, overwrites
# LOCK_WAIT_SECONDS with the separate LOCK_WAIT_SECONDS_LAND (card 671a1101, already on develop
# since 2026-12-06 13:29, before this card's own branch existed), so round 1's export only ever
# reached the DEMOTED (verification-failed) path -- the opposite of what the REVIEW claimed to
# fix. Re-measuring store/marveen-fleet-test-lock.log (MikroB Fix-Direction 43434 point 3): all 24
# real land-priority full-scope lock-timeout events in the log predate 671a1101's landing; zero
# occur after it, verified or demoted. Round 1's wait-cap raise is dropped; this file is round 2's
# replacement test, pinning the RESOLUTION ITSELF so a future reorder of these lines cannot repeat
# the same mistake silently.
#
# WHY A SOURCED EXTRACTION, NOT A REIMPLEMENTATION. Same reasoning as the other fleet-test.sh
# selftest files in this directory: pulls the ACTUAL LOCK_WAIT_RESOLUTION_BLOCK (marked
# LOCK_WAIT_RESOLUTION_BLOCK_START/END in the source) and the real fleet_test_resolve_priority_rank
# function out of fleet-test.sh with sed, so a future edit to the real resolution logic is what
# this test exercises. fleet_test_verify_land_priority itself (the ancestor-PID-chain check) is
# already exercised hermetically, with real forked processes, by
# src/__tests__/fleet-test-land-priority-verified.test.ts -- stubbing it here (to force the
# verified/demoted branches deterministically) does not duplicate that coverage, it isolates the
# ONE thing this card's round 1 got wrong: what happens to LOCK_WAIT_SECONDS after verification
# resolves either way.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/fleet-test.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0
check() { # $1=description $2=expected $3=actual
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: $1 (want: $2, got: $3)"
  fi
}

# --- Setup: extract the real resolution block and its real helper function, verbatim.
BLOCK="$TMP/block.sh"
sed -n '/^# >>> LOCK_WAIT_RESOLUTION_BLOCK_START/,/^# <<< LOCK_WAIT_RESOLUTION_BLOCK_END/p' "$SRC" > "$BLOCK"
grep -q '^# >>> LOCK_WAIT_RESOLUTION_BLOCK_START' "$BLOCK" || { echo "FAIL: could not extract the LOCK_WAIT_RESOLUTION_BLOCK from $SRC -- markers missing or source has drifted"; exit 1; }

FUNCS="$TMP/funcs.sh"
sed -n '/^fleet_test_resolve_priority_rank() {/,/^}/p' "$SRC" > "$FUNCS"
grep -q '^fleet_test_resolve_priority_rank() {' "$FUNCS" || { echo "FAIL: could not extract fleet_test_resolve_priority_rank from $SRC -- source and selftest have drifted"; exit 1; }
# shellcheck disable=SC1090
. "$FUNCS"

# --- The resolved production defaults (sed, same technique the sibling land-lock-wait selftest
# uses for LOCK_WAIT_SECONDS_LAND's own default).
base_default="$(sed -n 's/.*FLEET_TEST_LOCK_WAIT:-\([0-9]*\).*/\1/p' "$SRC" | head -n1)"
land_default="$(sed -n 's/.*FLEET_TEST_LOCK_WAIT_LAND:-\([0-9]*\).*/\1/p' "$SRC" | head -n1)"
check "LOCK_WAIT_SECONDS base default exists and is a number" "yes" "$([ -n "$base_default" ] && echo yes || echo no)"
check "LOCK_WAIT_SECONDS_LAND default exists and is a number" "yes" "$([ -n "$land_default" ] && echo yes || echo no)"

resolve() { # $1=starting FLEET_TEST_PRIORITY $2=0/1 -> whether fleet_test_verify_land_priority should succeed
  # -> prints "<final LOCK_WAIT_SECONDS> <final FLEET_TEST_PRIORITY>"
  (
    LOCK_WAIT_SECONDS="$base_default"
    LOCK_WAIT_SECONDS_LAND="$land_default"
    FLEET_TEST_PRIORITY="$1"
    FLEET_TEST_LAND_LOCK_FILE="$TMP/unused.lock"
    if [ "$2" -eq 0 ]; then
      fleet_test_verify_land_priority() { return 0; }
    else
      fleet_test_verify_land_priority() { return 1; }
    fi
    # shellcheck disable=SC1090
    . "$BLOCK"
    echo "$LOCK_WAIT_SECONDS $FLEET_TEST_PRIORITY"
  )
}

# --- Case A: a GENUINELY VERIFIED land. The final wait must be LOCK_WAIT_SECONDS_LAND, not the
# base -- this is the branch round 1's 900->1800 raise never reached, because this line runs
# AFTER it and unconditionally overwrites it for a verified land.
result_a="$(resolve land 0)"
check "verified land: final LOCK_WAIT_SECONDS is LOCK_WAIT_SECONDS_LAND, priority stays land" \
  "$land_default land" "$result_a"

# --- Case B: a land claim whose verification FAILS (demoted). Priority drops to normal and the
# override at the end of the block must NOT apply -- final wait is the plain base default. This
# is the ONLY branch round 1's FLEET_TEST_LOCK_WAIT export actually reached.
result_b="$(resolve land 1)"
check "demoted land (verification failed): final LOCK_WAIT_SECONDS is the base default, priority is normal" \
  "$base_default normal" "$result_b"

# --- Case C (control): a run that never claimed land at all. Verification is never consulted (the
# block's own `&&` short-circuits), and the wait stays at the base default -- same observable
# outcome as case B, but for a different reason, so the mutant that always applies the LAND
# override regardless of FLEET_TEST_PRIORITY would still pass case B/C individually only if it
# also happened to demote; this control plus case A together bound that.
result_c="$(resolve normal 0)"
check "never claimed land: final LOCK_WAIT_SECONDS is the base default, priority stays normal" \
  "$base_default normal" "$result_c"

echo
echo "fleet-test-land-wait-resolution.selftest: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
