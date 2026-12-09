#!/usr/bin/env bash
# Selftest for store/hook-global-copy-drift-check.sh (card 21d81109).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$SCRIPT_DIR/hook-global-copy-drift-check.sh"

WORKDIR="$(mktemp -d)"
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); echo "OK:   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL: $1"; }

FAKE_HOME="$WORKDIR/home-hooks"
FAKE_MAIN="$WORKDIR/repo-main"
mkdir -p "$FAKE_HOME" "$FAKE_MAIN/scripts/hooks"

# --- Case 1: everything matches -- must report DRIFT:no, exit 0 --------------------------------
printf 'same content A' > "$FAKE_HOME/hook-a.sh"
printf 'same content A' > "$FAKE_MAIN/scripts/hooks/hook-a.sh"
printf 'same content B' > "$FAKE_HOME/hook-b.py"
printf 'same content B' > "$FAKE_MAIN/scripts/hooks/hook-b.py"

set +e
OUT=$(MARVEEN_MAIN="$FAKE_MAIN" HOOKS_HOME="$FAKE_HOME" "$TOOL" --quiet 2>&1); RC=$?
set -e
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q '^DRIFT:no'; then
  ok "clean tree (all copies identical) -> DRIFT:no, exit 0"
else
  bad "clean tree: rc=$RC out='$OUT'"
fi

# --- Case 2: one file diverges (the actual incident shape) -- must report DRIFT:yes, exit 1, ---
# -- and NAME the drifted file, not just count it.
printf 'STALE pre-fix content' > "$FAKE_HOME/hook-a.sh"

set +e
OUT=$(MARVEEN_MAIN="$FAKE_MAIN" HOOKS_HOME="$FAKE_HOME" "$TOOL" --quiet 2>&1); RC=$?
set -e
if [ "$RC" -eq 1 ] && printf '%s' "$OUT" | grep -q '^DRIFT:yes' && printf '%s' "$OUT" | grep -q 'hook-a.sh'; then
  ok "one diverged copy -> DRIFT:yes, exit 1, names hook-a.sh"
else
  bad "diverged copy not caught: rc=$RC out='$OUT'"
fi
printf 'same content A' > "$FAKE_HOME/hook-a.sh"   # restore for the next case

# --- Case 3: an orphan global hook (no repo counterpart) must NOT count as drift ----------------
printf 'standalone, not tracked in repo' > "$FAKE_HOME/hook-c.py"
set +e
OUT=$(MARVEEN_MAIN="$FAKE_MAIN" HOOKS_HOME="$FAKE_HOME" "$TOOL" --quiet 2>&1); RC=$?
set -e
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q 'orphans=1'; then
  ok "orphan global hook (no repo counterpart) reported but not treated as drift"
else
  bad "orphan handling wrong: rc=$RC out='$OUT'"
fi
rm -f "$FAKE_HOME/hook-c.py"

# --- Case 4: non-vacuity -- an empty comparison set must be a DISTINCT error, not a clean pass --
EMPTY_HOME="$WORKDIR/empty-home-hooks"
mkdir -p "$EMPTY_HOME"
set +e
OUT=$(MARVEEN_MAIN="$FAKE_MAIN" HOOKS_HOME="$EMPTY_HOME" "$TOOL" --quiet 2>&1); RC=$?
set -e
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'no-counterpart-pairs-found'; then
  ok "empty comparison set -> distinct error (exit 2), not a silent DRIFT:no"
else
  bad "non-vacuity check failed: rc=$RC out='$OUT'"
fi

echo "---"
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
