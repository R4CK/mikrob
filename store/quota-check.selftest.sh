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
  # CYBERED NO-GO 42618 B-2: before this seam existed, the backoff path was hardcoded to the LIVE
  # store/quota-resume-backoff.json -- every run of this selftest deleted/rewrote live state.
  export QUOTA_CHECK_BACKOFF_FILE="$TMP/backoff-$case_name.json"
  : > "$RESTART_CALLS"
}

# --- 1. no pause file -> normal restart-probe path, recorder is called ------------------------
common_env nopause
echo sentinel > "$QUOTA_CHECK_BACKOFF_FILE"
LIVE_BACKOFF="/home/neon/marveen/store/quota-resume-backoff.json"
LIVE_BACKOFF_BEFORE="$(cat "$LIVE_BACKOFF" 2>/dev/null || echo __absent__)"
OUT="$(bash "$BIN" 2>&1)"
check "no-pause: restart-probe called" "RESTART: backend" "$(cat "$RESTART_CALLS")"
check "no-pause: confirmed as limited (modal survives the probe)" "CURRENT:agent-backend" "$OUT"
# B-2: this run's "confirmed, no countdown" branch removes ITS backoff file -- prove that is the
# SANDBOXED one (seam honoured), and the live file is untouched (seam does not leak).
if [ ! -e "$QUOTA_CHECK_BACKOFF_FILE" ]; then
  echo "  ok   B-2: the sandboxed backoff file was removed (seam honoured, not a no-op)"
else
  echo "  FAIL B-2: expected the sandboxed backoff file to be removed by the confirmed/no-countdown branch"
  fail=1
fi
LIVE_BACKOFF_AFTER="$(cat "$LIVE_BACKOFF" 2>/dev/null || echo __absent__)"
if [ "$LIVE_BACKOFF_BEFORE" = "$LIVE_BACKOFF_AFTER" ]; then
  echo "  ok   B-2: the LIVE backoff file is untouched by this run"
else
  echo "  FAIL B-2: the live backoff file changed during this selftest run -- seam leaked to the live path"
  fail=1
fi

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

# --- 4b. QA FAIL 42615 / CYBERED NO-GO 42618 B-1: predicate binary unusable (nonexistent path)
#         while the pause file genuinely says active -- must fail CLOSED (no restart-probe) -----
common_env pausepredicateunusable
echo '{"active": true}' > "$QUOTA_CHECK_PAUSE_FILE"
export QUOTA_CHECK_PAUSE_PREDICATE_BIN="$TMP/does-not-exist-predicate.py"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-predicate-unusable: no restart-probe call" "RESTART" "$(cat "$RESTART_CALLS")"
check "pause-predicate-unusable: suspect still confirmed" "CURRENT:agent-backend" "$OUT"
export QUOTA_CHECK_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"

# --- 4c. mutation: restore the OLD fail-open comparison against the unusable-predicate case 4b --
# proves 4b is load-bearing: the pre-fix wiring wrongly probes when the predicate cannot run at all.
MUTANT_B1="$TMP/quota-check.mutant-b1.sh"
python3 - "$BIN" "$MUTANT_B1" <<'PY'
import sys
bin_path, mutant_path = sys.argv[1], sys.argv[2]
lines = open(bin_path).read().splitlines(keepends=True)
idx = next(i for i, l in enumerate(lines) if l.strip() == 'PAUSE_ACTIVE=1')
assert lines[idx + 1].strip() == '[ "$PAUSE_STATE" = "inactive" ] && PAUSE_ACTIVE=0', 'unexpected next line -- script drifted'
old_wiring = 'PAUSE_ACTIVE=0\n[ "$PAUSE_STATE" = "active" ] && PAUSE_ACTIVE=1\n'
lines[idx:idx + 2] = [old_wiring]
open(mutant_path, 'w').writelines(lines)
PY
chmod +x "$MUTANT_B1"
common_env mutationcheckb1
echo '{"active": true}' > "$QUOTA_CHECK_PAUSE_FILE"
export QUOTA_CHECK_PAUSE_PREDICATE_BIN="$TMP/does-not-exist-predicate-b1.py"
MUT_B1_OUT="$(bash "$MUTANT_B1" 2>&1)"
if [ -s "$RESTART_CALLS" ]; then
  echo "  ok   mutation B-1: with the old fail-open wiring, an unusable predicate wrongly fires the restart-probe"
else
  echo "  FAIL mutation B-1: expected the old wiring to wrongly probe under an unusable predicate, it didn't -> $MUT_B1_OUT"
  fail=1
fi
export QUOTA_CHECK_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"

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
