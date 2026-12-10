#!/usr/bin/env bash
# pre-dispatch-check.selftest.sh -- card a8022881: a limit banner whose stated reset time has
# already passed must not hold dispatch, and the weekly-threshold recompute (write_hard_stop)
# must run regardless of whether a banner is holding. STORE resolves from this script's own
# dirname (see pre-dispatch-check.sh), so running it from a copy next to session-limit-pattern.sh
# keeps every write (weekly-usage.json, weekly-hard-stop.json, weekly-threshold-config.json)
# sandboxed automatically -- no env-override seam needed, unlike quota-check.sh's hardcoded
# absolute STORE.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0
check() { case "$3" in *"$2"*) echo "  ok   $1" ;; *) echo "  FAIL $1 -> needle '$2' not in '$3'"; fail=1 ;; esac; }
check_absent() { case "$3" in *"$2"*) echo "  FAIL $1 -> needle '$2' unexpectedly present"; fail=1 ;; *) echo "  ok   $1" ;; esac; }

# A SANDBOXED copy of the script under test, next to the real session-limit-pattern.sh/.json it
# sources -- never run the script against the live store/ directly.
cp "$HERE/pre-dispatch-check.sh" "$TMP/pre-dispatch-check.sh"
cp "$HERE/session-limit-pattern.sh" "$TMP/session-limit-pattern.sh"
cp "$HERE/session-limit-pattern.json" "$TMP/session-limit-pattern.json"
cp "$HERE/limit-banner-reset.sh" "$TMP/limit-banner-reset.sh"
chmod +x "$TMP/pre-dispatch-check.sh"
BIN="$TMP/pre-dispatch-check.sh"

mkdir -p "$TMP/fakepath"
cat > "$TMP/fakepath/tmux" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  ls) echo "agent-qa" ;;
  capture-pane) cat "${FAKE_PANE:?}" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMP/fakepath/tmux"
export PATH="$TMP/fakepath:$PATH"

echo "You have reached your weekly limit · resets 3pm" > "$TMP/pane-past.txt"
echo "You have reached your weekly limit · resets 11:59pm" > "$TMP/pane-future.txt"
echo "You have reached your weekly limit · resets soonish" > "$TMP/pane-unparseable.txt"

# Round 2: a fake `date` (bare `+%s` only -- every other call, including `date -d` parsing,
# still hits the real binary) pins "now" so test 1's "past, within the bounded window" and
# test 10's "past, outside the window" cases do not depend on the real wall-clock time the suite
# happens to run at (round 1 did rely on real time implicitly, which the new bounded window would
# otherwise make flaky between roughly 21:00 and 15:00 local).
set_fake_now() { # $1 = "HH:MM" today
  local epoch
  epoch="$(date -d "$(date +%Y-%m-%d) $1" +%s)"
  cat > "$TMP/fakepath/date" <<EOF
#!/usr/bin/env bash
if [ "\$#" -eq 1 ] && [ "\$1" = "+%s" ]; then echo "$epoch"; exit 0; fi
exec /usr/bin/date "\$@"
EOF
  chmod +x "$TMP/fakepath/date"
}
clear_fake_now() { rm -f "$TMP/fakepath/date"; }

# --- 1. past-reset banner -> not a limit (DISPATCH:OK) -----------------------------------------
set_fake_now "17:30"   # 2.5h after the 3pm reset -- within the 6h bounded window
OUT="$(FAKE_PANE="$TMP/pane-past.txt" TZ=Europe/Budapest bash "$BIN")"
check "past-reset banner is not treated as a live limit" "DISPATCH:OK" "$OUT"
check_absent "past-reset banner never prints a HOLD" "HOLD" "$OUT"

# --- 2. future-reset banner -> still HOLD -------------------------------------------------------
rm -f "$TMP/weekly-hard-stop.json"
OUT="$(FAKE_PANE="$TMP/pane-future.txt" TZ=Europe/Budapest bash "$BIN")"
check "future-reset banner still holds dispatch" "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"
clear_fake_now

# --- 3. unparseable reset -> fail-closed HOLD ---------------------------------------------------
OUT="$(FAKE_PANE="$TMP/pane-unparseable.txt" TZ=Europe/Budapest bash "$BIN")"
check "unparseable reset text fails closed (still a HOLD)" "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"

# --- 4. the weekly-threshold recompute (write_hard_stop) runs even while a live banner holds ----
rm -f "$TMP/weekly-hard-stop.json"
echo '{"percent": 92, "reset": "Thu 15:59", "as_of": "manual", "source": "screenshot"}' > "$TMP/weekly-usage.json"
OUT="$(FAKE_PANE="$TMP/pane-future.txt" TZ=Europe/Budapest bash "$BIN")"
check "step 4: the printed verdict is still the banner HOLD (priority order unchanged)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"
if [ -f "$TMP/weekly-hard-stop.json" ] && grep -q '"newDevStopActive": true' "$TMP/weekly-hard-stop.json"; then
  echo "  ok   step 4: weekly-hard-stop.json was recomputed (newDevStopActive=true for 92% >= 90%) even though a banner held"
else
  echo "  FAIL step 4: weekly-hard-stop.json was NOT recomputed while a banner held -- this is the exact regression the card reports"
  fail=1
fi
rm -f "$TMP/weekly-usage.json"

# --- 5. mutation: revert to the pre-fix behaviour (any banner match exits immediately, before
# the weekly recompute) -> step 4's recompute-under-HOLD assertion must then fail -----------------
MUTANT="$TMP/pre-dispatch-check.mutant.sh"
python3 - "$BIN" "$MUTANT" <<'PY'
import sys
bin_path, mutant_path = sys.argv[1], sys.argv[2]
src = open(bin_path).read()
marker_start = src.index('WEEKLY_HOLD_MSG=""')
marker_end = src.index('echo "DISPATCH:OK"')
assert marker_start < marker_end, "markers out of order -- script drifted"
old_banner_block = '''if command -v tmux >/dev/null 2>&1; then
  for s in $(tmux ls -F '#{session_name}' 2>/dev/null | grep -E '^agent-|^mikrob-channels$' || true); do
    pane="$(tmux capture-pane -t "$s" -p -S -20 2>/dev/null || true)"
    if echo "$pane" | grep -qiE "$RX"; then
      echo "DISPATCH:HOLD:limit-banner($s)"; exit 0
    fi
  done
fi

'''
mutated = src[:marker_start] + old_banner_block + src[marker_start:marker_end] + 'echo "DISPATCH:OK"\n'
open(mutant_path, 'w').write(mutated)
PY
chmod +x "$MUTANT"
rm -f "$TMP/weekly-hard-stop.json"
echo '{"percent": 92, "reset": "Thu 15:59", "as_of": "manual", "source": "screenshot"}' > "$TMP/weekly-usage.json"
FAKE_PANE="$TMP/pane-future.txt" TZ=Europe/Budapest bash "$MUTANT" >/dev/null 2>&1
if [ -f "$TMP/weekly-hard-stop.json" ]; then
  echo "  FAIL mutation: expected the pre-fix (banner-exits-first) wiring to SKIP the recompute, but weekly-hard-stop.json was written anyway"
  fail=1
else
  echo "  ok   mutation: the pre-fix wiring (banner check before the recompute) skips write_hard_stop entirely, as the card reported"
fi
rm -f "$TMP/weekly-usage.json" "$TMP/weekly-hard-stop.json"

# --- 6. round 2 (CYBERSEC NO-GO 44387 F-1 / C1): a bare time-of-day read late at night, whose
# real intended reset is actually TOMORROW, must still HOLD -- not be misread as already past --
rm -f "$TMP/weekly-hard-stop.json"
echo "You have reached your weekly limit · resets 2am" > "$TMP/pane-c1.txt"
set_fake_now "23:30"
OUT="$(FAKE_PANE="$TMP/pane-c1.txt" TZ=Europe/Budapest bash "$BIN")"
check "F-1/C1: 'resets 2am' read at 23:30 still HOLDs (real reset is tomorrow, not 21.5h ago)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"
clear_fake_now

# --- 7. round 2 (F-1 / C2b): a yearless month+day reset ("Jan 2 3pm") that resolves (via
# date -d's current-year default) to a date far from now must HOLD, not be read as stale --------
set_fake_now "17:30"
echo "You have reached your weekly limit · resets Jan 2 3pm" > "$TMP/pane-c2b.txt"
OUT="$(FAKE_PANE="$TMP/pane-c2b.txt" TZ=Europe/Budapest bash "$BIN")"
check "F-1/C2b: yearless 'Jan 2 3pm' far from now still HOLDs (fail closed, not stale-by-accident)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"

# --- 8. round 2 (F-2 / C3b, C3c): a junk line ABOVE the real live banner must not supply the
# reset phrase -- the phrase comes from the line that actually matched the limit regex ----------
cat > "$TMP/pane-c3b.txt" <<'EOF'
scheduler resets now
You have reached your weekly limit · resets 11:59pm
EOF
OUT="$(FAKE_PANE="$TMP/pane-c3b.txt" TZ=Europe/Budapest bash "$BIN")"
check "F-2/C3b: junk 'scheduler resets now' above a live banner still HOLDs (own line wins)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"

cat > "$TMP/pane-c3c.txt" <<'EOF'
resets @1
You have reached your weekly limit · resets 11:59pm
EOF
OUT="$(FAKE_PANE="$TMP/pane-c3c.txt" TZ=Europe/Budapest bash "$BIN")"
check "F-2/C3c: junk 'resets @1' above a live banner still HOLDs (epoch literal rejected, own line wins)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"

# --- 9. round 2 (F-2 allow-list): "now"/"today" reset phrases on the banner's OWN line must stay
# fail-closed (HOLD), never parse as a relative word -------------------------------------------
echo "You have reached your weekly limit · resets now" > "$TMP/pane-relnow.txt"
OUT="$(FAKE_PANE="$TMP/pane-relnow.txt" TZ=Europe/Budapest bash "$BIN")"
check "F-2 allow-list: 'resets now' never parses, fails closed (HOLD)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"
clear_fake_now

# --- 10. QA FAIL 44395 (midnight-crossing, documented safe-direction): a long-stale banner that
# survives past local midnight resolves its bare time to the NEW day (future from "now"), so it
# reverts to HOLD rather than staying stale-cleared -- the safe (fail-closed), not fail-open,
# direction; pinned here so a future change cannot silently make this read as OK instead --------
echo "You have reached your weekly limit · resets 3pm" > "$TMP/pane-midnight.txt"
set_fake_now "01:00"
OUT="$(FAKE_PANE="$TMP/pane-midnight.txt" TZ=Europe/Budapest bash "$BIN")"
check "midnight-crossing: a persisted stale banner reverts to HOLD after midnight (safe direction, not fail-open)" \
  "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"
clear_fake_now

# --- 11. mutation: widen the stale window to effectively unbounded (the pre-round-2 bare
# "epoch <= now" rule) -> the F-1/C1 case (test 6) must then WRONGLY clear as DISPATCH:OK --------
MUTANT_WINDOW="$TMP/limit-banner-reset.mutant.sh"
sed -E 's/LIMIT_BANNER_STALE_WINDOW_SEC="\$\{LIMIT_BANNER_STALE_WINDOW_SEC:-21600\}"/LIMIT_BANNER_STALE_WINDOW_SEC=999999999/' \
  "$TMP/limit-banner-reset.sh" > "$MUTANT_WINDOW"
grep -q 'LIMIT_BANNER_STALE_WINDOW_SEC=999999999' "$MUTANT_WINDOW" || { echo "  FAIL mutation setup: window substitution did not apply -- script drifted"; fail=1; }
cp "$TMP/limit-banner-reset.sh" "$TMP/limit-banner-reset.sh.bak"
cp "$MUTANT_WINDOW" "$TMP/limit-banner-reset.sh"
set_fake_now "23:30"
MUT_OUT="$(FAKE_PANE="$TMP/pane-c1.txt" TZ=Europe/Budapest bash "$BIN")"
cp "$TMP/limit-banner-reset.sh.bak" "$TMP/limit-banner-reset.sh"
clear_fake_now
case "$MUT_OUT" in
  *DISPATCH:OK*) echo "  ok   mutation: an unbounded stale window wrongly clears the F-1/C1 case (DISPATCH:OK) -- proves the bounded window is load-bearing" ;;
  *) echo "  FAIL mutation: expected the unbounded-window mutant to wrongly clear C1, it didn't -> $MUT_OUT"; fail=1 ;;
esac

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
