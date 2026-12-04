#!/usr/bin/env bash
# quota-resume.selftest.sh -- F3 pause-gate coverage for quota-resume.sh (card fa57aa48).
# Sandboxes CD/BACKOFF/the quota-check.sh re-check call via env overrides (added for this card) so
# this never touches live quota state. A fake `tmux` on PATH simulates one limited session; the
# agent-start call itself is swapped for a recorder (QUOTA_RESUME_START_BIN) so no real agent is
# ever started by this test.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/quota-resume.sh"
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

cat > "$TMP/quota-check-stub.sh" <<'EOF'
#!/usr/bin/env bash
echo "CURRENT:"
EOF
chmod +x "$TMP/quota-check-stub.sh"

START_CALLS="$TMP/start-calls.txt"
printf '#!/usr/bin/env bash\necho "START: $1" >> %q\n' "$START_CALLS" > "$TMP/start-recorder.sh"
chmod +x "$TMP/start-recorder.sh"

common_env() { # $1 = case name
  local case_name="${1:?case name required}"
  export PATH="$TMP/fakepath:$PATH"
  export QUOTA_RESUME_COUNTDOWN_FILE="$TMP/cd-$case_name.json"
  export QUOTA_RESUME_BACKOFF_FILE="$TMP/backoff-$case_name.json"
  export QUOTA_RESUME_QUOTA_CHECK_BIN="$TMP/quota-check-stub.sh"
  export QUOTA_RESUME_START_BIN="$TMP/start-recorder.sh"
  export QUOTA_RESUME_PAUSE_FILE="$TMP/pause-$case_name.json"
  # STORE inside quota-resume.sh is the hardcoded LIVE /home/neon/marveen/store -- point the
  # predicate at the copy sitting next to THIS script (the worktree under test), not the live one.
  export QUOTA_RESUME_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"
  : > "$START_CALLS"
}

due_countdown() { # $1 = path -- a deadline already in the past
  python3 -c "import json,time,sys; json.dump({'hit_at':time.time()-20000,'deadline':time.time()-10,'deadline_source':'blind-5h05m','limited':[]}, open(sys.argv[1],'w'))" "$1"
}

# --- 1. no countdown file -> immediate no-op, no start call --------------------------------------
common_env nocountdown
OUT="$(bash "$BIN" 2>&1)"
check "no-countdown: reported" "STATE:no-countdown" "$OUT"
check_absent "no-countdown: no start call" "START" "$(cat "$START_CALLS")"

# --- 2. countdown due, no pause -> normal resume path, recorder is called ------------------------
common_env nopause
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
OUT="$(bash "$BIN" 2>&1)"
check "no-pause: start-agent called" "START: backend" "$(cat "$START_CALLS")"
check "no-pause: attempted lists backend" "ATTEMPTED:backend" "$OUT"
check_absent "no-pause: no PAUSED marker" "PAUSED" "$OUT"

# --- 3. countdown due, pause active:true -> start-agent NEVER called, PAUSED marker instead ------
common_env pauseactive
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{"active": true}' > "$QUOTA_RESUME_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-active: no start call" "START" "$(cat "$START_CALLS")"
check "pause-active: PAUSED marker names backend" "PAUSED:backend" "$OUT"
check "pause-active: attempted is empty" "ATTEMPTED:none" "$OUT"

# --- 4. F1 schema-invalid ({}) -> fail-closed, same as explicit active:true ----------------------
common_env pauseschemaempty
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{}' > "$QUOTA_RESUME_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-schema-empty: no start call" "START" "$(cat "$START_CALLS")"
check "pause-schema-empty: PAUSED marker names backend" "PAUSED:backend" "$OUT"

# --- 5. explicit active:false -> resume runs as normal -------------------------------------------
common_env pauseinactive
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{"active": false}' > "$QUOTA_RESUME_PAUSE_FILE"
OUT="$(bash "$BIN" 2>&1)"
check "pause-inactive: start-agent called" "START: backend" "$(cat "$START_CALLS")"

# --- 5b. QA FAIL 42615 / CYBERED NO-GO 42618 B-1: predicate binary unusable (nonexistent path)
#         while the pause file genuinely says active -- must fail CLOSED (no start call) --------
common_env pausepredicateunusable
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{"active": true}' > "$QUOTA_RESUME_PAUSE_FILE"
export QUOTA_RESUME_PAUSE_PREDICATE_BIN="$TMP/does-not-exist-predicate.py"
OUT="$(bash "$BIN" 2>&1)"
check_absent "pause-predicate-unusable: no start call" "START" "$(cat "$START_CALLS")"
check "pause-predicate-unusable: PAUSED marker names backend" "PAUSED:backend" "$OUT"
export QUOTA_RESUME_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"

# --- 5c. mutation: restore the OLD fail-open comparison against the unusable-predicate case 5b --
# proves 5b is load-bearing: the pre-fix wiring wrongly starts the agent when the predicate cannot
# run at all.
MUTANT_B1="$TMP/quota-resume.mutant-b1.sh"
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
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{"active": true}' > "$QUOTA_RESUME_PAUSE_FILE"
export QUOTA_RESUME_PAUSE_PREDICATE_BIN="$TMP/does-not-exist-predicate-b1.py"
MUT_B1_OUT="$(bash "$MUTANT_B1" 2>&1)"
if [ -s "$START_CALLS" ]; then
  echo "  ok   mutation B-1: with the old fail-open wiring, an unusable predicate wrongly starts the agent"
else
  echo "  FAIL mutation B-1: expected the old wiring to wrongly start the agent under an unusable predicate, it didn't -> $MUT_B1_OUT"
  fail=1
fi
export QUOTA_RESUME_PAUSE_PREDICATE_BIN="$HERE/manual-dispatch-pause-check.py"

# --- 6. mutation test: strip the first loop's pause-skip branch -> paused case starts anyway -----
MUTANT="$TMP/quota-resume.mutant.sh"
python3 - "$BIN" "$MUTANT" <<'PY'
import sys
bin_path, mutant_path = sys.argv[1], sys.argv[2]
lines = open(bin_path).read().splitlines(keepends=True)
start = next(
    i for i, l in enumerate(lines)
    if l.strip() == 'if [ "$PAUSE_ACTIVE" = "1" ]; then' and 'paused+=("$name")' in lines[i + 1]
)
end = next(i for i in range(start, len(lines)) if lines[i].strip() == "fi")
assert lines[end + 1].strip().startswith("tmux send-keys"), "unexpected line after the block -- script drifted"
del lines[start:end + 1]
open(mutant_path, "w").writelines(lines)
PY
chmod +x "$MUTANT"
common_env mutationcheck
due_countdown "$QUOTA_RESUME_COUNTDOWN_FILE"
echo '{"active": true}' > "$QUOTA_RESUME_PAUSE_FILE"
MUT_OUT="$(bash "$MUTANT" 2>&1)"
if [ -s "$START_CALLS" ]; then
  echo "  ok   mutation: without the pause-skip, the paused session wrongly starts anyway"
else
  echo "  FAIL mutation: expected the mutant to wrongly call start, it didn't -> $MUT_OUT"
  fail=1
fi

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
