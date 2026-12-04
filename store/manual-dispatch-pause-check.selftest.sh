#!/usr/bin/env bash
# manual-dispatch-pause-check.selftest.sh -- direct unit coverage for the shared predicate
# (card fa57aa48). agent-boot-reconcile.selftest.sh exercises the same cases end-to-end through
# the caller; this file pins the predicate itself, fast and without any dashboard/kanban fixture.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/manual-dispatch-pause-check.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

check() { # $1 = label, $2 = path, $3 = expected ("active"|"inactive")
  local got
  got="$(python3 "$BIN" "$2" 2>/dev/null)"
  if [ "$got" = "$3" ]; then
    echo "  ok   $1 -> $got"
  else
    echo "  FAIL $1 -> expected '$3', got '$got'"
    fail=1
  fi
}

# --- the normal, no-pause state ---
check "missing file" "$TMP/does-not-exist.json" "inactive"
check "empty path argument" "" "inactive"

# --- explicit, schema-valid states ---
echo '{"active": true}' > "$TMP/active-true.json"
check "explicit active:true" "$TMP/active-true.json" "active"
echo '{"active": false}' > "$TMP/active-false.json"
check "explicit active:false" "$TMP/active-false.json" "inactive"
echo '{"active": false, "reason": "lifted"}' > "$TMP/active-false-extra.json"
check "control: active:false survives extra keys (not vacuously active)" "$TMP/active-false-extra.json" "inactive"

# --- F1: schema-invalid (missing "active" key) -- NOT the same claim as active:false ---
echo '{}' > "$TMP/empty-object.json"
check "F1: {} (missing key)" "$TMP/empty-object.json" "active"
echo '{"reason": "Peti 11965"}' > "$TMP/no-active-key.json"
check "F1: object with other keys, no active key" "$TMP/no-active-key.json" "active"

# --- unparseable / wrong shape ---
printf '{not valid json' > "$TMP/corrupt.json"
check "corrupt JSON" "$TMP/corrupt.json" "active"
echo '[1,2,3]' > "$TMP/array.json"
check "valid JSON, wrong shape (array)" "$TMP/array.json" "active"
echo '"just a string"' > "$TMP/string.json"
check "valid JSON, wrong shape (string)" "$TMP/string.json" "active"

# --- F2: directory / dangling symlink at the path ---
mkdir -p "$TMP/is-a-dir.json"
check "F2: directory at the path" "$TMP/is-a-dir.json" "active"
ln -sfn "$TMP/nonexistent-target.json" "$TMP/dangling.json"
check "F2: dangling symlink" "$TMP/dangling.json" "active"
echo '{"active": true}' > "$TMP/real-target.json"
ln -sfn "$TMP/real-target.json" "$TMP/live-symlink.json"
check "control: symlink to a REAL, valid file resolves normally" "$TMP/live-symlink.json" "active"

# --- mutation test: strip the "active" in data / return "active" guard (F1) and prove the two
#     empty/no-key cases above would flip to "inactive" without it -- load-bearing, not vacuous ---
MUTANT="$TMP/manual-dispatch-pause-check.mutant.py"
python3 -c "
lines = open('$BIN').read().splitlines(keepends=True)
idx = next((i for i, l in enumerate(lines) if l.strip() == 'if \"active\" not in data:'), None)
assert idx is not None, 'mutation marker not found -- selftest and script drifted apart'
assert lines[idx + 1].strip().startswith('return \"active\"'), 'line after the marker is not the expected return -- script drifted'
del lines[idx:idx + 2]
open('$MUTANT', 'w').writelines(lines)
"
if [ -f "$MUTANT" ]; then
  echo "  ok   mutation: F1 guard clause found and stripped from the mutant"
else
  echo "  FAIL mutation: could not build the mutant (marker text drifted from the script)"
  fail=1
fi
MUT_OUT="$(python3 "$MUTANT" "$TMP/empty-object.json" 2>&1)"
if [ "$MUT_OUT" = "inactive" ]; then
  echo "  ok   mutation: without the F1 guard, {} wrongly resolves inactive -- the F1 test above would catch this"
else
  echo "  FAIL mutation: expected the mutant to wrongly report 'inactive' for {}, got '$MUT_OUT'"
  fail=1
fi

if [ "$fail" -eq 0 ]; then
  echo "selftest: PASS"
  exit 0
else
  echo "selftest: FAIL"
  exit 1
fi
