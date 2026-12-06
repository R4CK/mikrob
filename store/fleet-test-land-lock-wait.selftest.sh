#!/usr/bin/env bash
# fleet-test-land-lock-wait.selftest.sh -- dedicated test for fleet-test.sh's land-priority TREE
# lock wait (card 671a1101). Three lands failed on 2026-12-05 (d9fdc25c 08:36, c4abf913 09:34,
# f532db2a 10:34) with rc=4: fleet_test_is_head already puts a verified land ticket ahead of every
# other waiter, but the OLD uniform 900s timeout had become SHORTER than one healthy holder's run
# (measured 17-28 min / 1020-1680s), so being head of the queue stopped helping once the CURRENT
# holder outlasted the timeout.
#
# WHY A SOURCED EXTRACTION, NOT A REIMPLEMENTATION. Same reasoning as
# fleet-test-priority-lane.selftest.sh: pulls the ACTUAL TREE-lock wait loop (marked
# TREE_LOCK_WAIT_BLOCK_START/END in the source) and its real helper functions out of fleet-test.sh
# with sed, so a future edit to the real wait loop is what this test exercises, not a hand-written
# copy. Time constants below are scaled down (seconds, not minutes) -- the test proves the SHAPE
# of the fix (land's longer wait survives a holder that outlasts the old wait; the old wait alone
# does not), not the literal 2400s default.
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

# --- Setup: extract the real wait loop and its real helper functions, verbatim.
BLOCK="$TMP/block.sh"
sed -n '/^# >>> TREE_LOCK_WAIT_BLOCK_START/,/^# <<< TREE_LOCK_WAIT_BLOCK_END/p' "$SRC" > "$BLOCK"
grep -q '^# >>> TREE_LOCK_WAIT_BLOCK_START' "$BLOCK" || { echo "FAIL: could not extract the TREE_LOCK_WAIT_BLOCK from $SRC -- markers missing or source has drifted"; exit 1; }

FUNCS="$TMP/funcs.sh"
echo 'die() { echo "fleet-test.sh: $2" >&2; exit "$1"; }' > "$FUNCS"
for fn in fleet_test_resolve_priority_rank fleet_test_pid_starttime fleet_test_take_ticket fleet_test_reap_stale_tickets fleet_test_is_head fleet_test_any_land_ticket_pending fleet_test_log_lock_event; do
  sed -n "/^${fn}() {/,/^}/p" "$SRC" >> "$FUNCS"
  grep -q "^${fn}() {" "$FUNCS" || { echo "FAIL: could not extract $fn from $SRC -- source and selftest have drifted"; exit 1; }
done
# shellcheck disable=SC1090
. "$FUNCS"
FLEET_TEST_AGING_S=180

# --- Assert the production default: LOCK_WAIT_SECONDS_LAND must cover the measured upper bound
# (1680s / 28 min) with real margin, not just nominally exceed the old 900s.
default_land_wait="$(sed -n 's/.*FLEET_TEST_LOCK_WAIT_LAND:-\([0-9]*\).*/\1/p' "$SRC" | head -n1)"
check "LOCK_WAIT_SECONDS_LAND default exists and is a number" "yes" "$([ -n "$default_land_wait" ] && echo yes || echo no)"
check "LOCK_WAIT_SECONDS_LAND default covers the measured 1680s upper bound" "yes" "$([ "${default_land_wait:-0}" -ge 1680 ] && echo yes || echo no)"
check "verified land priority actually overrides LOCK_WAIT_SECONDS from the land-specific default" "1" "$(grep -cF 'FLEET_TEST_PRIORITY" = land ] && LOCK_WAIT_SECONDS="$LOCK_WAIT_SECONDS_LAND"' "$SRC")"

run_wait_loop() { # $1=LOCK_FILE $2=TREE_TICKET_DIR $3=LOCK_WAIT_SECONDS $4=FLEET_TEST_PRIORITY
  (
    LOCK_FILE="$1"; TREE_TICKET_DIR="$2"; LOCK_WAIT_SECONDS="$3"; FLEET_TEST_PRIORITY="$4"
    PRIORITY_RANK="$(fleet_test_resolve_priority_rank "$FLEET_TEST_PRIORITY")"
    LOCK_LOG="$TMP/noop.log"; ARGS=(); REF="selftest"
    # shellcheck disable=SC1090
    . "$BLOCK"
    exit 0
  )
}

# --- Test A: a holder that outlasts the OLD (scaled) wait -- a normal-priority waiter (2s wait)
# times out (rc=3, the real die() exit code) against a holder that releases only at 3s.
holder_lock="$TMP/holder.lock"
exec 8>"$holder_lock"
flock 8
run_wait_loop "$holder_lock" "$TMP/a.tickets" 2 normal &
normal_pid=$!
sleep 3
flock -u 8
wait "$normal_pid"
normal_rc=$?
check "normal priority (old-style 2s scaled wait) times out against a 3s holder" "3" "$normal_rc"

# --- Test B: the SAME-shaped holder (releases at 3s) against a land-priority waiter using the
# longer LOCK_WAIT_SECONDS_LAND (6s scaled) -- land must succeed where normal just starved.
flock 8
run_wait_loop "$holder_lock" "$TMP/b.tickets" 6 land &
land_pid=$!
sleep 3
flock -u 8
wait "$land_pid"
land_rc=$?
check "land priority (new-style 6s scaled wait) succeeds against the SAME-shaped holder that starved normal" "0" "$land_rc"

# --- Test C (671a1101 follow-up, MikroB review 28906): once a verified land run has ACQUIRED the
# lock above, FLEET_TEST_PRIORITY must be downgraded before anything it spawns (vitest, and any
# nested fleet-test.sh test harness those workers launch) could inherit "land" -- otherwise that
# nested call gets "land" GENUINELY verified (it really is a descendant) and is forced to wait up
# to LOCK_WAIT_SECONDS_LAND for the SAME lock this process already holds: the self-deadlock
# measured live on 671a1101's own retry land (pid 214716, stuck 25+ min).
BLOCK2="$TMP/downgrade.sh"
sed -n '/^# >>> PRIORITY_DOWNGRADE_BLOCK_START/,/^# <<< PRIORITY_DOWNGRADE_BLOCK_END/p' "$SRC" > "$BLOCK2"
grep -q '^# >>> PRIORITY_DOWNGRADE_BLOCK_START' "$BLOCK2" || { echo "FAIL: could not extract the PRIORITY_DOWNGRADE_BLOCK from $SRC -- markers missing or source has drifted"; exit 1; }

downgrade_child_priority="$(
  export FLEET_TEST_PRIORITY=land
  # shellcheck disable=SC1090
  . "$BLOCK2"
  bash -c 'echo "$FLEET_TEST_PRIORITY"'
)"
check "FLEET_TEST_PRIORITY is downgraded to normal before any child process could inherit \"land\"" "normal" "$downgrade_child_priority"

echo
echo "fleet-test-land-lock-wait.selftest: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
