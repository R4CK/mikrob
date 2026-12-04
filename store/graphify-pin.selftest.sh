#!/usr/bin/env bash
# graphify-pin.selftest.sh -- pins store/graphify.sh's own PINNED_VERSION assignment against the
# registered pin in store/watched-repos.json (card 8ff3616e, QA FAIL 41886 / CYBERSEC GO 41882 F-1:
# the two drifted, so `graphify.sh doctor` told operators to reinstall the version the advisory
# GHSA-g6c9-j4vm-mwq4 flags). Anchors to the ASSIGNMENT line itself
# (guards-that-pin-behaviour: a comment quoting the version would satisfy a naive grep without
# the constant ever changing).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GRAPHIFY_SH="$HERE/graphify.sh"
REGISTRY_JSON="$HERE/watched-repos.json"
fail=0
checks=0

assign_line="$(grep -E '^PINNED_VERSION=' "$GRAPHIFY_SH")"
if [ -z "$assign_line" ]; then
  echo "  FAIL graphify.sh has no PINNED_VERSION= assignment line at all"
  fail=1
else
  script_pin="$(echo "$assign_line" | sed -E 's/^PINNED_VERSION="([^"]*)".*/\1/')"
  registry_pin="$(python3 -c "
import json
d = json.load(open('$REGISTRY_JSON'))
e = next((x for x in d if x.get('name') == 'graphify'), None)
print(e.get('pinned_version', '') if e else '')
")"
  if [ -z "$registry_pin" ]; then
    echo "  FAIL no 'graphify' entry (or no pinned_version) found in watched-repos.json"
    fail=1
  elif [ "$script_pin" = "$registry_pin" ]; then
    echo "  ok   graphify.sh PINNED_VERSION ($script_pin) matches watched-repos.json pinned_version ($registry_pin)"
    checks=$((checks + 1))
  else
    echo "  FAIL graphify.sh PINNED_VERSION ($script_pin) != watched-repos.json pinned_version ($registry_pin)"
    fail=1
  fi
fi

# Control: an honest edit to the assignment line must be caught -- this is the mutant that
# motivated the guard (guards-that-pin-behaviour verification checklist).
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
sed -E 's/^PINNED_VERSION="[^"]*"/PINNED_VERSION="0.0.0-mutant"/' "$GRAPHIFY_SH" > "$TMP"
mutant_pin="$(grep -E '^PINNED_VERSION=' "$TMP" | sed -E 's/^PINNED_VERSION="([^"]*)".*/\1/')"
if [ "$mutant_pin" = "0.0.0-mutant" ] && [ "$mutant_pin" != "$registry_pin" ]; then
  echo "  ok   mutant (wrong pin) would be caught -- guard is not vacuous"
  checks=$((checks + 1))
else
  echo "  FAIL mutant check itself is broken -- guard cannot be trusted"
  fail=1
fi

if [ "$fail" = 0 ]; then
  echo "All $checks checks pass."
  exit 0
else
  echo "FAILURES PRESENT."
  exit 1
fi
