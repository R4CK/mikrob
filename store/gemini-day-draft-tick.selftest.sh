#!/usr/bin/env bash
# Self-test for store/gemini-day-draft-tick.sh (card 5cb861e6). Throwaway MARVEEN_ROOT, stubbed
# vram-guard-check.sh and gemini-ghost-runner.sh -- never touches the real GPU or a real Gemini call.
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUT="$SELF_DIR/gemini-day-draft-tick.sh"

TD="$(mktemp -d)"
trap 'rm -rf "$TD"' EXIT
mkdir -p "$TD/store"

n=0
failures=()
case_() {
  local label="$1" cond="$2"
  n=$((n + 1))
  if [ "$cond" != "0" ]; then
    failures+=("$label")
  fi
}

# args: <path> <exit-code> <stdout-line>
stub() {
  local path="$1" rc="$2" line="$3"
  printf '#!/bin/bash\necho "%s"\nexit %s\n' "$line" "$rc" > "$path"
  chmod +x "$path"
}

run_with_fresh_env() {
  (
    export MARVEEN_ROOT="$TD"
    export GEMINI_DAY_DRAFT_VRAM_GUARD="$TD/store/vram-guard-check.sh"
    export GEMINI_DAY_DRAFT_GHOST_RUNNER="$TD/store/gemini-ghost-runner.sh"
    # 0 for every case below: the real production default (6s) only matters for the real-world
    # cross-call hysteresis timing it exists to satisfy (card 5a12a502), not for this script's own
    # decision logic, which the stub-based cases exercise directly.
    export GEMINI_DAY_DRAFT_CONFIRM_DELAY_S=0
    # shellcheck source=/dev/null
    source "$SUT"
    run_tick
  )
}

# stub_seq <path> <rc1> <line1> <rc2> <line2> -- returns (rc1, line1) on its FIRST invocation and
# (rc2, line2) on every later one, tracked via a per-stub counter file. Used to simulate
# vram-guard-check.sh giving a different verdict on the confirmation read than on the first one
# (card 5a12a502's whole point: a single sparse read can ADMIT on a spike the SECOND read, taken
# after the confirmation window, correctly HOLDs on).
stub_seq() {
  local path="$1" rc1="$2" line1="$3" rc2="$4" line2="$5"
  local counter="${path}.callcount"
  rm -f "$counter"
  cat > "$path" <<STUBEOF
#!/bin/bash
n=0
[ -f "$counter" ] && n="\$(cat "$counter")"
n=\$((n + 1))
echo "\$n" > "$counter"
if [ "\$n" -eq 1 ]; then
  echo "$line1"
  exit $rc1
else
  echo "$line2"
  exit $rc2
fi
STUBEOF
  chmod +x "$path"
}

# --- case 1: GPU HOLD -> logs "skipped: GPU hold", the ghost runner is never invoked, and the ----
#             guard is consulted exactly ONCE (no confirmation read needed when already HOLD) -----
rm -f "$TD/store/gemini-day-draft-tick.log"
stub_seq "$TD/store/vram-guard-check.sh" 1 "HOLD gpu-util-hold 0/6144 MiB (0.0%) util=72%" \
                                         1 "HOLD gpu-util-hold 0/6144 MiB (0.0%) util=72%"
stub "$TD/store/gemini-ghost-runner.sh" 0 "STUB-RAN: gemini-ghost-runner.sh"
run_with_fresh_env
case_ "GPU hold logs the exact 'skipped: GPU hold' line" \
  "$(grep -q 'skipped: GPU hold' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"
case_ "GPU hold never invokes the ghost runner" \
  "$(grep -q 'STUB-RAN: gemini-ghost-runner.sh' "$TD/store/gemini-day-draft-tick.log" && echo 1 || echo 0)"
case_ "GPU hold on the first read never needs a confirmation read" \
  "$([ "$(cat "$TD/store/vram-guard-check.sh.callcount")" = "1" ] && echo 0 || echo 1)"

# --- case 2: GPU ADMIT on both the first AND the confirmation read -> dispatches ----------------
#             gemini-ghost-runner.sh --once, after consulting the guard exactly TWICE ------------
rm -f "$TD/store/gemini-day-draft-tick.log"
stub_seq "$TD/store/vram-guard-check.sh" 0 "ADMIT ok 100/6144 MiB (1.6%) util=12%" \
                                         0 "ADMIT ok 100/6144 MiB (1.6%) util=12%"
stub "$TD/store/gemini-ghost-runner.sh" 0 "STUB-RAN: gemini-ghost-runner.sh"
run_with_fresh_env
case_ "GPU admit does not log a skip" \
  "$(grep -q 'skipped: GPU hold' "$TD/store/gemini-day-draft-tick.log" && echo 1 || echo 0)"
case_ "GPU admit invokes the ghost runner" \
  "$(grep -q 'STUB-RAN: gemini-ghost-runner.sh' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"
case_ "GPU admit logs the ADMIT line with the guard's own reason text" \
  "$(grep -q 'ADMIT (ADMIT ok' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"
case_ "a confirmed admit consults the guard exactly twice (first read + confirmation read)" \
  "$([ "$(cat "$TD/store/vram-guard-check.sh.callcount")" = "2" ] && echo 0 || echo 1)"

# --- case 2b (card 5a12a502, the actual bug): the FIRST read ADMITs on a transient spike the ----
#             entry hysteresis has not confirmed yet, but the SECOND (confirmation) read, taken ---
#             after the confirmation window, now sees it sustained and HOLDs -- the tick must -----
#             skip, not dispatch on the first read's answer alone --------------------------------
rm -f "$TD/store/gemini-day-draft-tick.log"
stub_seq "$TD/store/vram-guard-check.sh" 0 "ADMIT ok 5260/6144 MiB (85.6%) util=99%" \
                                         1 "HOLD gpu-util-hold 5260/6144 MiB (85.6%) util=99%"
stub "$TD/store/gemini-ghost-runner.sh" 0 "STUB-RAN: gemini-ghost-runner.sh"
run_with_fresh_env
case_ "an unconfirmed-then-confirmed GPU hold skips, never dispatches the ghost runner" \
  "$(grep -q 'STUB-RAN: gemini-ghost-runner.sh' "$TD/store/gemini-day-draft-tick.log" && echo 1 || echo 0)"
case_ "an unconfirmed-then-confirmed GPU hold logs the confirmed-hold skip line" \
  "$(grep -q 'skipped: GPU hold confirmed on re-check' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"

# --- case 2c: the FIRST read ADMITs on a momentary spike, and the SECOND (confirmation) read ----
#              ALSO admits (the spike already passed) -- a momentary blip must still dispatch, ---
#              exactly as before this card, not be held hostage to any transient first reading ----
rm -f "$TD/store/gemini-day-draft-tick.log"
stub_seq "$TD/store/vram-guard-check.sh" 0 "ADMIT ok 100/6144 MiB (1.6%) util=99%" \
                                         0 "ADMIT ok 100/6144 MiB (1.6%) util=31%"
stub "$TD/store/gemini-ghost-runner.sh" 0 "STUB-RAN: gemini-ghost-runner.sh"
run_with_fresh_env
case_ "a momentary spike that clears by the confirmation read still dispatches" \
  "$(grep -q 'STUB-RAN: gemini-ghost-runner.sh' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"

# --- case 3: the ghost runner itself failing (e.g. locked by a concurrent tick) is logged, not --
#             swallowed silently, and does not crash this script -----------------------------------
rm -f "$TD/store/gemini-day-draft-tick.log"
stub "$TD/store/vram-guard-check.sh" 0 "ADMIT ok 100/6144 MiB (1.6%) util=12%"
stub "$TD/store/gemini-ghost-runner.sh" 1 "STUB-RAN: gemini-ghost-runner.sh (failing)"
run_with_fresh_env
case_ "a failing ghost-runner invocation is still logged, script does not crash" \
  "$(grep -q 'exited non-zero' "$TD/store/gemini-day-draft-tick.log" && echo 0 || echo 1)"

echo
echo "selftest: $n case(s), $([ ${#failures[@]} -eq 0 ] && echo PASS || echo FAIL)"
for f in "${failures[@]:-}"; do
  [ -n "$f" ] && echo "  - $f"
done
[ ${#failures[@]} -eq 0 ]
