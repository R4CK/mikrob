#!/usr/bin/env bash
# install-guard-timers.selftest.sh -- controls for card ddea2bb5, MikroB decision 40229:
# node-modules-integrity-guard.timer must be WRITTEN (dormant) but NEVER auto-enabled by a
# plain install-guard-timers.sh run, until CYBERSEC's HC-1/HC-2 land and Peti opts in via
# NODE_MODULES_INTEGRITY_GUARD_ENABLE=1 -- same shape as the existing gemini-day-draft-tick
# opt-in gate this fix mirrors.
#
# Isolation: HOME is pointed at a scratch dir (the script writes unit files under
# $HOME/.config/systemd/user) and SYSTEMCTL_BIN (card 8ab5eef3 override seam) at a local stub
# that only logs invocations -- this NEVER touches the real host's systemd --user state.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/install-guard-timers.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

check_contains() { # $1 label, $2 needle, $3 haystack
  case "$3" in *"$2"*) echo "  ok   $1" ;; *) echo "  FAIL $1 -> needle '$2' not found"; fail=1 ;; esac
}
check_absent() { # $1 label, $2 needle, $3 haystack
  case "$3" in *"$2"*) echo "  FAIL $1 -> needle '$2' unexpectedly present"; fail=1 ;; *) echo "  ok   $1" ;; esac
}

STUB="$TMP/systemctl-stub.sh"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$SYSTEMCTL_CALL_LOG"
exit 0
EOF
chmod +x "$STUB"

run_case() { # $1 = scratch HOME, $2 = value for NODE_MODULES_INTEGRITY_GUARD_ENABLE (may be empty)
  mkdir -p "$1"
  CALL_LOG="$1/calls.log"
  : > "$CALL_LOG"
  HOME="$1" SYSTEMCTL_BIN="$STUB" SYSTEMCTL_CALL_LOG="$CALL_LOG" MAIN_AGENT_ID="testagent" \
    NODE_MODULES_INTEGRITY_GUARD_ENABLE="$2" bash "$BIN" >"$1/stdout.log" 2>&1
  echo "$CALL_LOG"
}

echo "install-guard-timers.sh opt-in controls (card ddea2bb5)"

# --- Case A: plain run, no opt-in var set -----------------------------------
CALLS_A="$(run_case "$TMP/case-a" "")"
LOG_A="$(cat "$CALLS_A")"
STDOUT_A="$(cat "$TMP/case-a/stdout.log")"

check_absent "A: plain run never enables node-modules-integrity-guard.timer" \
  "enable --now testagent-node-modules-integrity-guard.timer" "$LOG_A"
check_contains "A: plain run DOES enable an ordinary always-on guard (disk-space-guard)" \
  "enable --now testagent-disk-space-guard.timer" "$LOG_A"
check_contains "A: plain run announces the dormant render explicitly" \
  "node-modules-integrity-guard.timer: rendered but NOT enabled" "$STDOUT_A"
UNIT_A="$TMP/case-a/.config/systemd/user/testagent-node-modules-integrity-guard.timer"
[ -f "$UNIT_A" ] && echo "  ok   A: the timer UNIT FILE is still written (dormant, not deleted)" \
  || { echo "  FAIL A: expected unit file not found at $UNIT_A"; fail=1; }

# --- Case B: opt-in var set --------------------------------------------------
CALLS_B="$(run_case "$TMP/case-b" "1")"
LOG_B="$(cat "$CALLS_B")"

check_contains "B: NODE_MODULES_INTEGRITY_GUARD_ENABLE=1 DOES enable the timer" \
  "enable --now testagent-node-modules-integrity-guard.timer" "$LOG_B"

# --- Control: the opt-in var must not accidentally gate an unrelated guard --
check_contains "B: an unrelated guard (boot-reconcile) is still enabled regardless of the opt-in var" \
  "enable --now testagent-boot-reconcile.timer" "$LOG_B"

if [ "$fail" -eq 0 ]; then
  echo "ALL OK"
else
  echo "FAILURES PRESENT"
fi
exit "$fail"
