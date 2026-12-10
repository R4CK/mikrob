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

# --- 1. past-reset banner -> not a limit (DISPATCH:OK) -----------------------------------------
FAKE_PANE="$TMP/pane-past.txt" OUT="$(FAKE_PANE="$TMP/pane-past.txt" TZ=Europe/Budapest bash "$BIN")"
check "past-reset banner is not treated as a live limit" "DISPATCH:OK" "$OUT"
check_absent "past-reset banner never prints a HOLD" "HOLD" "$OUT"

# --- 2. future-reset banner -> still HOLD -------------------------------------------------------
rm -f "$TMP/weekly-hard-stop.json"
OUT="$(FAKE_PANE="$TMP/pane-future.txt" TZ=Europe/Budapest bash "$BIN")"
check "future-reset banner still holds dispatch" "DISPATCH:HOLD:limit-banner(agent-qa)" "$OUT"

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

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
