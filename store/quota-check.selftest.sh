#!/usr/bin/env bash
# quota-check.selftest.sh -- F3 pause-gate coverage for quota-check.sh (card fa57aa48). Sandboxes
# STATE/COUNTDOWN/TOKEN_FILE/API via env overrides (added for this card) so this never touches the
# live dashboard or the live quota-monitor-state.json. A fake `tmux` on PATH simulates one suspect
# session; the restart-probe itself is swapped for a recorder (QUOTA_CHECK_RESTART_BIN) so no real
# agent is ever stopped/started by this test. The modal-detection logic itself (have_modal, the
# restart-probe wait loop) is pre-existing and unchanged by this card -- only the pause gate is
# under test here.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/quota-check.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0
check() { case "$3" in *"$2"*) echo "  ok   $1" ;; *) echo "  FAIL $1 -> needle '$2' not in '$3'"; fail=1 ;; esac; }
check_absent() { case "$3" in *"$2"*) echo "  FAIL $1 -> needle '$2' unexpectedly present"; fail=1 ;; *) echo "  ok   $1" ;; esac; }

mkdir -p "$TMP/fakepath"
cat > "$TMP/fakepath/tmux" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  ls) echo "agent-backend" ;;
  capture-pane) echo "You have usage limit reached for your plan." ;;
  send-keys) exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMP/fakepath/tmux"

echo "fake-token" > "$TMP/token"
RESTART_CALLS="$TMP/restart-calls.txt"
printf '#!/usr/bin/env bash\necho "RESTART: $1" >> %q\n' "$RESTART_CALLS" > "$TMP/restart-recorder.sh"
chmod +x "$TMP/restart-recorder.sh"

common_env() { # $1 = case name
  local case_name="${1:?case name required}"
  export PATH="$TMP/fakepath:$PATH"
  export QUOTA_CHECK_STATE_FILE="$TMP/state-$case_name.json"
  export QUOTA_CHECK_COUNTDOWN_FILE="$TMP/countdown-$case_name.json"
  export QUOTA_CHECK_TOKEN_FILE="$TMP/token"
  export QUOTA_CHECK_API="http://127.0.0.1:1"   # unroutable -- any live call here is a test bug
  export QUOTA_CHECK_RESTART_BIN="$TMP/restart-recorder.sh"
  export QUOTA_CHECK_PAUSE_FILE="$TMP/pause-$case_name.json"
  # STORE inside quota-check.sh is the hardcoded LIVE /home/neon/marveen/store -- point the
  # predicate at the copy sitting next to THIS script (the worktree under test), not the live one.
  export QUOTA_CHECK_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"
  : > "$RESTART_CALLS"
}

# --- 1. no pause file -> normal restart-probe path, recorder is called ------------------------
common_env nopause
OUT="$(bash "$BIN" 2>&1)"
check "no-pause: restart-probe called" "RESTART: backend" "$(cat "$RESTART_CALLS")"
check "no-pause: confirmed as limited (modal survives the probe)" "CURRENT:agent-backend" "$OUT"

# --- 2. explicit pause active:true -> restart-probe NEVER called, suspect still confirmed ------
common_env pauseactive
echo '{"active": true}' > "$QUOTA_CHECK_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-active: no restart-probe call" "RESTART" "$(cat "$RESTART_CALLS")"
check "pause-active: suspect still reported as confirmed/limited (fail-closed, not silently dropped)" "CURRENT:agent-backend" "$OUT"

# --- 3. F1 schema-invalid ({}) -> fail-closed, same as explicit active:true --------------------
common_env pauseschemaempty
echo '{}' > "$QUOTA_CHECK_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-schema-empty: no restart-probe call" "RESTART" "$(cat "$RESTART_CALLS")"
check "pause-schema-empty: suspect still confirmed" "CURRENT:agent-backend" "$OUT"

# --- 4. explicit active:false -> restart-probe runs as normal ----------------------------------
common_env pauseinactive
echo '{"active": false}' > "$QUOTA_CHECK_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check "pause-inactive: restart-probe called" "RESTART: backend" "$(cat "$RESTART_CALLS")"

# --- 5. mutation test: strip the PAUSE_ACTIVE branch -> the paused case wrongly probes anyway --
MUTANT="$TMP/quota-check.mutant.sh"
python3 - "$BIN" "$MUTANT" <<'PY'
import sys
bin_path, mutant_path = sys.argv[1], sys.argv[2]
lines = open(bin_path).read().splitlines(keepends=True)
start = next(
    i for i, l in enumerate(lines)
    if l.strip() == 'if [ "$PAUSE_ACTIVE" = "1" ]; then' and 'ep=$(reset_epoch_of' in lines[i + 1]
)
end = next(i for i in range(start, len(lines)) if lines[i].strip() == "fi")
assert lines[end + 1].strip().startswith('T=$(tok)'), "unexpected line after the block -- script drifted"
del lines[start:end + 1]
open(mutant_path, "w").writelines(lines)
PY
chmod +x "$MUTANT"
common_env mutationcheck
echo '{"active": true}' > "$QUOTA_CHECK_PAUSE_FILE"
MUT_OUT="$(bash "$MUTANT" 2>&1)"
if [ -s "$RESTART_CALLS" ]; then
  echo "  ok   mutation: without the pause gate, the restart-probe wrongly fires under an active pause"
else
  echo "  FAIL mutation: expected the mutant to wrongly call the restart-probe, it didn't -> $MUT_OUT"
  fail=1
fi

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
