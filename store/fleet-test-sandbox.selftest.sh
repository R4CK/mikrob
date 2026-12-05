#!/usr/bin/env bash
# Self-test for card fd074adc (fleet-test.sh bwrap sandbox, F1 of onfejlesztes/2026-11-26.md
# item 1). Pins the card's own "Kesz, ha" acceptance criteria as a re-runnable check, not just a
# one-off manual verification (guards-that-pin-behaviour point 9: "passed" is not "accepted" --
# this actually invokes bwrap, it does not just grep for the word).
#
# Does NOT touch the real, shared /home/neon/marveen-test lock/ticket machinery: the canary below
# runs the sandbox wrapper directly against a THROWAWAY driver script, never against the real
# fleet-test.sh setup path (which would queue behind every other agent's run on the shared lock --
# measured live, 2026-12-05 ~20:50-21:10, heavily contended). A SEPARATE, manual, one-time
# end-to-end run against the real fleet-test.sh (documented in the REVIEW on card fd074adc)
# confirmed the CPU-slot/tree-ticket setup phase reaches the real flock wait correctly inside the
# sandbox; that run could not reach a full pass because the shared lock was held by another
# agent's live run for the whole 900s wait, an environmental fact, not a defect in this script.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX="$HERE/fleet-test-sandbox.sh"
fail=0

check() { # $1=description $2=0-means-pass
  if [ "$2" -eq 0 ]; then
    echo "PASS: $1"
  else
    echo "FAIL: $1"
    fail=1
  fi
}

# --- structural: the opt-in line exists in fleet-test.sh, BEFORE the root-guard block (so the
# sandbox decision is made before anything else runs, and the marker check actually matches the
# live install's own invocation of this script, not a text substring elsewhere) ---
FLEET_TEST_SH="$HERE/fleet-test.sh"
sandbox_line="$(grep -n '^if \[ "\${FLEET_TEST_SANDBOX:-0}" != "0" \] && \[ -z "\${_FLEET_TEST_SANDBOXED:-}" \]; then$' "$FLEET_TEST_SH" | head -1 | cut -d: -f1)"
guard_line="$(grep -n '>>> ROOT_GUARD_BLOCK_START' "$FLEET_TEST_SH" | head -1 | cut -d: -f1)"
check "fleet-test.sh has the sandbox opt-in check, before ROOT_GUARD_BLOCK_START" \
  "$([ -n "$sandbox_line" ] && [ -n "$guard_line" ] && [ "$sandbox_line" -lt "$guard_line" ]; echo $?)"

if ! command -v bwrap >/dev/null 2>&1 && [ ! -x /usr/bin/bwrap ] && [ ! -x /bin/bwrap ] && [ ! -x /usr/local/bin/bwrap ]; then
  echo "SKIP: bwrap not installed on this host -- cannot run the behavioral checks below"
  exit "$fail"
fi

# --- behavioral canary: the 15:12 incident class (card e99c3dc1) -- a write INSIDE $ROOT itself
# (not a sibling under $HOME, which a DIFFERENT, incidental bind could satisfy and mask a gap in
# the ROOT-specific protection -- measured while writing this test: a mutant that changed ONLY
# the $ROOT bind from ro to rw still failed a first draft of this canary that targeted a path
# under $HOME, because $HOME's own separate ro-bind still caught it) must fail with a permission
# error when run through the sandbox, and the SAME write must succeed when NOT sandboxed
# (negative control -- proves the canary itself is not vacuously failing for an unrelated reason,
# e.g. a real filesystem permission issue). The target is a harmless, uniquely-named file
# directly under $ROOT, cleaned up unconditionally.
ROOT_FOR_CANARY="/home/neon/marveen"
CANARY_FILE="$ROOT_FOR_CANARY/.fleet-test-sandbox-selftest-canary-$$"
CANARY_DIR="/home/neon/.fleet-test-sandbox-selftest-driver-$$"
mkdir -p "$CANARY_DIR"
trap 'rm -f "$CANARY_FILE"; rm -rf "$CANARY_DIR"' EXIT

cat >"$CANARY_DIR/driver.sh" <<DRIVER_EOF
#!/bin/bash
echo "canary" > "$CANARY_FILE" 2>&1
echo "rc=\$?"
DRIVER_EOF
chmod +x "$CANARY_DIR/driver.sh"

rm -f "$CANARY_FILE"
sandboxed_out="$(bash "$SANDBOX" "$CANARY_DIR/driver.sh" 2>&1)"
check "sandboxed write inside \$ROOT is denied (Read-only file system, rc!=0)" \
  "$(echo "$sandboxed_out" | grep -q 'Read-only file system' && ! [ -f "$CANARY_FILE" ]; echo $?)"

rm -f "$CANARY_FILE"
bash "$CANARY_DIR/driver.sh" >/dev/null 2>&1
check "negative control: the SAME write succeeds when NOT run through the sandbox" \
  "$([ -f "$CANARY_FILE" ]; echo $?)"
rm -f "$CANARY_FILE"

# --- benign real-path smoke test: the actual fleet-test.sh, through the actual sandbox, for a
# flag that only prints and exits (no lock, no git mutation) -- proves the wrapper's own path
# resolution (ROOT/TEST_TREE/LOCK_FILE mirroring) does not crash before the script even starts.
path_out="$(bash "$SANDBOX" "$FLEET_TEST_SH" --path 2>&1)"
check "fleet-test.sh --path resolves through the sandbox (no crash, non-empty path)" \
  "$([ -n "$path_out" ] && [[ "$path_out" != *"Traceback"* ]] && [[ "$path_out" != *"fleet-test-sandbox:"* ]]; echo $?)"

exit "$fail"
