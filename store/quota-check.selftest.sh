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
    if l.strip() == 'if [ "$PAUSE_ACTIVE" = "1" ]; then' and 'confirm_or_stale' in lines[i + 1]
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

# --- 6. card a8022881: a modal whose stated reset time has already passed is NOT a live limit,
# on the mikrob-channels path (no restart-probe, so is_live_limit's own verdict is the only thing
# deciding confirmed vs recovered here) --------------------------------------------------------
cat > "$TMP/fakepath/tmux-mikrob" <<EOF
#!/usr/bin/env bash
case "\$1" in
  ls) echo "mikrob-channels" ;;
  capture-pane) cat "\$RESET_PANE_FILE" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMP/fakepath/tmux-mikrob"
# common_env hardcodes `tmux` on PATH to the agent-backend fake above -- swap it out per case below
# by pointing PATH at a dir that has ONLY the mikrob variant, so `tmux` resolves to it instead.
mkdir -p "$TMP/fakepath-mikrob"
cp "$TMP/fakepath/tmux-mikrob" "$TMP/fakepath-mikrob/tmux"

# Round 2: a fake `date` (bare `+%s` only -- every other call, including `date -d` parsing,
# still hits the real binary) pins "now" so the bounded-window checks below do not depend on the
# real wall-clock time the suite happens to run at.
set_fake_now() { # $1 = "HH:MM" today
  local epoch
  epoch="$(date -d "$(date +%Y-%m-%d) $1" +%s)"
  cat > "$TMP/fakepath-mikrob/date" <<EOF
#!/usr/bin/env bash
if [ "\$#" -eq 1 ] && [ "\$1" = "+%s" ]; then echo "$epoch"; exit 0; fi
exec /usr/bin/date "\$@"
EOF
  chmod +x "$TMP/fakepath-mikrob/date"
}
clear_fake_now() { rm -f "$TMP/fakepath-mikrob/date"; }

common_env a8022881past
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-past.txt"
echo "You have reached your weekly limit · resets 3pm" > "$RESET_PANE_FILE"
set_fake_now "17:30"
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check_absent "a8022881 past-reset: not confirmed as a live limit" "CURRENT:mikrob-channels" "$OUT"
check "a8022881 past-reset: reported recovered-stale instead" "RECOVERED-STALE:mikrob-channels" "$OUT"

# --- 7. future-reset modal -> still a live limit (HOLD) ----------------------------------------
common_env a8022881future
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-future.txt"
echo "You have reached your weekly limit · resets 11:59pm" > "$RESET_PANE_FILE"
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check "a8022881 future-reset: still confirmed as a live limit" "CURRENT:mikrob-channels" "$OUT"

# --- 8. unparseable reset text -> fail-closed, still a live limit ------------------------------
common_env a8022881unparseable
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-unparseable.txt"
echo "You have reached your weekly limit · resets soonish" > "$RESET_PANE_FILE"
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check "a8022881 unparseable-reset: fail-closed, still confirmed" "CURRENT:mikrob-channels" "$OUT"
clear_fake_now

# --- 9. mutation: revert is_live_limit to always-live -> the past-reset case wrongly confirms --
MUTANT_RESET="$TMP/quota-check.mutant-reset.sh"
python3 - "$BIN" "$MUTANT_RESET" <<'PY'
import sys
bin_path, mutant_path = sys.argv[1], sys.argv[2]
src = open(bin_path).read()
start = src.index('is_live_limit() {')
end = src.index('\n}\n', start) + len('\n}\n')
assert src[start:end], "is_live_limit() not found -- script drifted"
# Always-live stub: the pre-fix behaviour this card changed.
stub = 'is_live_limit() {\n  echo 1\n}\n'
open(mutant_path, 'w').write(src[:start] + stub + src[end:])
PY
chmod +x "$MUTANT_RESET"
common_env a8022881mutation
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-past.txt"
MUT_OUT="$(TZ=Europe/Budapest bash "$MUTANT_RESET" 2>&1)"
case "$MUT_OUT" in
  *CURRENT:mikrob-channels*) echo "  ok   mutation: reverting is_live_limit wrongly confirms the past-reset modal as live" ;;
  *) echo "  FAIL mutation: expected the always-live stub to wrongly confirm, it didn't -> $MUT_OUT"; fail=1 ;;
esac
export PATH="$TMP/fakepath:$PATH"

# --- 10. round 2 (CYBERSEC NO-GO 44387 F-1 / C1, Q2): a bare time-of-day modal read late at
# night, whose real reset is actually tomorrow, must stay CONFIRMED (live), not RECOVERED-STALE --
common_env a8022881c1
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-c1.txt"
echo "You have reached your weekly limit · resets 2am" > "$RESET_PANE_FILE"
set_fake_now "23:30"
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check "F-1/C1/Q2: 'resets 2am' at 23:30 stays confirmed (live), not recovered-stale" "CURRENT:mikrob-channels" "$OUT"
clear_fake_now

# --- 11. round 2 (F-2 / Q4, Q5): a junk "resets @1"/"resets today" line never parses, modal
# stays confirmed (live) -- fail closed, same direction as the pre-existing unparseable case -----
common_env a8022881q4
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-q4.txt"
cat > "$RESET_PANE_FILE" <<'EOF'
resets @1
You have reached your weekly limit · resets 11:59pm
EOF
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check "F-2/Q4: junk 'resets @1' above a live modal stays confirmed (own line wins)" "CURRENT:mikrob-channels" "$OUT"

common_env a8022881q5
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-q5.txt"
echo "You have reached your weekly limit · resets today" > "$RESET_PANE_FILE"
OUT="$(TZ=Europe/Budapest bash "$BIN" 2>&1)"
check "F-2/Q5: 'resets today' never parses, stays confirmed (fail closed)" "CURRENT:mikrob-channels" "$OUT"
export PATH="$TMP/fakepath:$PATH"

# --- 12. mutation: widen the stale window to effectively unbounded (the pre-round-2 bare
# "epoch <= now" rule) -> the F-1/C1 case (test 10) must then WRONGLY recover as stale ------------
# A COPY of quota-check.sh + a mutated limit-banner-reset.sh, in their own dir -- quota-check.sh
# sources the helper relative to its OWN location (BASH_SOURCE), so running the copy picks up
# the mutated helper without ever touching the real worktree file at $HERE.
MUTDIR="$TMP/mutant-window"
mkdir -p "$MUTDIR"
cp "$BIN" "$MUTDIR/quota-check.sh"
sed -E 's/LIMIT_BANNER_STALE_WINDOW_SEC="\$\{LIMIT_BANNER_STALE_WINDOW_SEC:-21600\}"/LIMIT_BANNER_STALE_WINDOW_SEC=999999999/' \
  "$HERE/limit-banner-reset.sh" > "$MUTDIR/limit-banner-reset.sh"
grep -q 'LIMIT_BANNER_STALE_WINDOW_SEC=999999999' "$MUTDIR/limit-banner-reset.sh" || { echo "  FAIL mutation setup: window substitution did not apply -- script drifted"; fail=1; }
chmod +x "$MUTDIR/quota-check.sh"
common_env a8022881mutationwindow
export PATH="$TMP/fakepath-mikrob:$PATH"
export RESET_PANE_FILE="$TMP/pane-c1.txt"
set_fake_now "23:30"
MUT_OUT="$(TZ=Europe/Budapest bash "$MUTDIR/quota-check.sh" 2>&1)"
clear_fake_now
export PATH="$TMP/fakepath:$PATH"
case "$MUT_OUT" in
  *RECOVERED-STALE:mikrob-channels*) echo "  ok   mutation: an unbounded stale window wrongly recovers the F-1/C1 modal as stale -- proves the bounded window is load-bearing" ;;
  *) echo "  FAIL mutation: expected the unbounded-window mutant to wrongly recover C1, it didn't -> $MUT_OUT"; fail=1 ;;
esac

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
