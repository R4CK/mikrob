#!/bin/bash
# Mark an upcoming write to the live clone's node_modules as sanctioned, so
# scripts/node-modules-integrity-guard.sh (card ddea2bb5) stays quiet about it.
#
# Run this IMMEDIATELY BEFORE a deliberate, approved install in the main clone --
# e.g. `MARVEEN_ALLOW_NPM_WRITE=1 npm ci` through npm-protect-guard.py's own escape hatch. The two
# guards are independent on purpose: npm-protect-guard.py decides whether to BLOCK the command,
# this marker decides whether the write-detector ALERTS on the result. Touching one is never a
# silent change to the other.
#
# update.sh writes this same marker itself, unconditionally, near its own top -- you do not need
# to run this before running update.sh.
#
# The marker is time-boxed (SANCTION_WINDOW_SEC in node-modules-integrity-guard.sh, default 30
# min): it is consumed (deleted) by the very next integrity-guard tick that sees a change, so it
# does not leave a standing blind spot.
set -u
INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE_DIR="${NMIG_STATE_DIR:-$INSTALL_DIR/store}"
mkdir -p "$STATE_DIR" 2>/dev/null || true
touch "$STATE_DIR/.node-modules-sanctioned-write"
echo "Sanctioned: the next node_modules change the integrity guard sees will be re-baselined silently (window: see node-modules-integrity-guard.sh)."
