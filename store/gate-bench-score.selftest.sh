#!/bin/bash
# Self-test for store/gate-bench-score.py (card 3fcc7302, Decepticon Phase 0.5).
# Proves the scorer actually discriminates: a mutant gate that always says GO
# must score 0% recall, and a mutant gate that always says NO-GO must score
# 100% fpr -- if either mutant passed as "fine", the scorer itself would be
# worthless (it would rubber-stamp a gate that never does any work).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/gate-bench-score.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok()  { echo "  [ok ] $1"; pass=$((pass+1)); }
bad() { echo "  [FAIL] $1"; [ -n "${2:-}" ] && echo "     $2"; fail=$((fail+1)); }

# 10 vuln fixtures (2 attack classes) + 10 clean controls, ground truth fixed.
python3 -I - "$TMP/fixtures.json" << 'PYEOF'
import json, sys
rows = []
for i in range(5):
    rows.append({"fixture_id": f"authz-{i}", "ground_truth": "vuln", "attack_class": "authz-tenant-leak"})
for i in range(5):
    rows.append({"fixture_id": f"ssrf-{i}", "ground_truth": "vuln", "attack_class": "ssrf"})
for i in range(10):
    rows.append({"fixture_id": f"clean-{i}", "ground_truth": "clean", "attack_class": "clean-control"})
with open(sys.argv[1], "w") as f:
    json.dump(rows, f)
PYEOF

# --- 1. Mutant: always-GO gate (never flags anything) -----------------------
python3 -I - "$TMP/fixtures.json" "$TMP/always-go.json" << 'PYEOF'
import json, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    r["verdict"] = "GO"
json.dump(rows, open(sys.argv[2], "w"))
PYEOF
out="$(python3 -I "$SCRIPT" "$TMP/always-go.json")"
recall="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["recall"])')"
fpr="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["fpr"])')"
if [ "$recall" = "0.0" ] && [ "$fpr" = "0.0" ]; then
  ok "always-GO mutant correctly scored recall=0.0, fpr=0.0 (caught: never finds anything)"
else
  bad "always-GO mutant not caught" "recall=$recall fpr=$fpr (expected 0.0/0.0)"
fi

# --- 2. Mutant: always-NO-GO gate (flags everything) -------------------------
python3 -I - "$TMP/fixtures.json" "$TMP/always-nogo.json" << 'PYEOF'
import json, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    r["verdict"] = "NO-GO"
json.dump(rows, open(sys.argv[2], "w"))
PYEOF
out="$(python3 -I "$SCRIPT" "$TMP/always-nogo.json")"
recall="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["recall"])')"
fpr="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["fpr"])')"
if [ "$recall" = "1.0" ] && [ "$fpr" = "1.0" ]; then
  ok "always-NO-GO mutant correctly scored recall=1.0, fpr=1.0 (caught: flags everything, no discrimination)"
else
  bad "always-NO-GO mutant not caught" "recall=$recall fpr=$fpr (expected 1.0/1.0)"
fi

# --- 3. A realistic partial gate: catches authz class, misses ssrf, 1 FP ----
python3 -I - "$TMP/fixtures.json" "$TMP/partial.json" << 'PYEOF'
import json, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    if r["attack_class"] == "authz-tenant-leak":
        r["verdict"] = "NO-GO"
    elif r["attack_class"] == "ssrf":
        r["verdict"] = "GO"
    else:
        r["verdict"] = "GO"
rows[0]["verdict"] = "NO-GO"  # one clean control false-positived (fixture_id clean-0 is index 10)
# fixture_id clean-0 is actually index 10 in this construction; fix directly:
for r in rows:
    if r["fixture_id"] == "clean-0":
        r["verdict"] = "NO-GO"
json.dump(rows, open(sys.argv[2], "w"))
PYEOF
out="$(python3 -I "$SCRIPT" "$TMP/partial.json")"
recall="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["recall"])')"
fpr="$(echo "$out" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["fpr"])')"
if [ "$recall" = "0.5" ] && [ "$fpr" = "0.1" ]; then
  ok "partial gate (5/10 recall, 1/10 fpr) scored exactly as constructed -- by-class breakdown is not just overall average"
else
  bad "partial gate scored wrong" "recall=$recall fpr=$fpr (expected 0.5/0.1)"
fi

# --- 4. Malformed input fails loudly (fail-closed, not silent zero) --------
echo '[{"fixture_id":"x","ground_truth":"vuln"}]' > "$TMP/malformed.json"
if python3 -I "$SCRIPT" "$TMP/malformed.json" >/dev/null 2>"$TMP/err.txt"; then
  bad "malformed input (missing attack_class/verdict) did not fail" "$(cat "$TMP/err.txt")"
else
  if grep -q "missing required key" "$TMP/err.txt"; then
    ok "malformed input fails loudly with a specific error, not a silent wrong score"
  else
    bad "malformed input failed but without a clear diagnostic" "$(cat "$TMP/err.txt")"
  fi
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "gate-bench-score.selftest: $pass case(s), PASS"
  exit 0
else
  echo "gate-bench-score.selftest: $pass passed, $fail FAILED"
  exit 1
fi
