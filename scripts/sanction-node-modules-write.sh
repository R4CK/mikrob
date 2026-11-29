#!/bin/bash
# Run a deliberate, approved write to the live clone's node_modules bracketed by START/END
# markers, so scripts/node-modules-integrity-guard.sh (card ddea2bb5) stays quiet about it.
#
# Usage: scripts/sanction-node-modules-write.sh <command> [args...]
#   e.g. scripts/sanction-node-modules-write.sh env MARVEEN_ALLOW_NPM_WRITE=1 npm ci
#
# The two guards are independent on purpose: npm-protect-guard.py decides whether to BLOCK the
# command (its own MARVEEN_ALLOW_NPM_WRITE=1 escape hatch still applies, unchanged), this marker
# decides whether the write-detector ALERTS on the result. Touching one is never a silent change
# to the other.
#
# update.sh brackets its own npm ci calls the same way (START after its preflight checks, END in
# every EXIT trap) -- you do not need this script before running update.sh.
#
# The START marker is time-boxed (SANCTION_WINDOW_SEC in node-modules-integrity-guard.sh, default
# 30 min): a tick that sees node_modules change while START is open and fresh, with no END yet,
# records nothing (the install is still running); the guard re-baselines at END, not at the first
# sign of change, so a multi-step install does not trip an "unmarked change" alert partway
# through (CYBERSEC/CYBERED finding on the one-marker version of this script). A START left open
# past the window with no END is treated as STALE and alerts instead of silently sanctioning.
set -u
INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE_DIR="${NMIG_STATE_DIR:-$INSTALL_DIR/store}"
mkdir -p "$STATE_DIR" 2>/dev/null || true

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

touch "$STATE_DIR/.node-modules-sanctioned-write-start"
echo "Sanctioned: window open, running: $*"

rc=0
"$@" || rc=$?

# END is written regardless of the command's exit code -- a failed install still "finishes" in
# the sense that no more writes from THIS invocation are expected, and leaving the window open
# on failure would hide whatever partial state the failed attempt left behind.
touch "$STATE_DIR/.node-modules-sanctioned-write-end" 2>/dev/null || true
echo "Window closed (command exit code: $rc)."
exit "$rc"
