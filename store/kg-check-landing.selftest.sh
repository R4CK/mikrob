#!/usr/bin/env bash
# Selftest for kg-check-landing.sh (MT-09, card 9e2c33c2, EK-MT-8). Exercises the real dist/
# build and a real disposable git repo (git show, not an injected fixture) end to end, so the
# wiring the TS unit tests cannot see -- argv parsing, env handoff, the actual `git show` call --
# gets covered too.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MAIN="$(cd "$HERE/.." && pwd)"
SCRIPT="$HERE/kg-check-landing.sh"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; }

TD="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" >/dev/null 2>&1 || true
  rm -rf "$TD"
}
trap cleanup EXIT

# --- fixture: a disposable copy of the script + a fake token, so the new registry-fallback path
# (card a400e65f) never touches the real store/.dashboard-token or the live dashboard. ---
WORKDIR="$TD/work"
mkdir -p "$WORKDIR"
cp "$SCRIPT" "$WORKDIR/kg-check-landing.sh"
printf 'fake-token-%s' "$$" > "$WORKDIR/.dashboard-token"
SCRIPT="$WORKDIR/kg-check-landing.sh"

SETTINGS_FILE="$TD/kg-enabled-setting.txt"
printf '1' > "$SETTINGS_FILE"
HIT_LOG="$TD/hits.log"
: > "$HIT_LOG"
PORT=$(( (RANDOM % 5000) + 24000 ))
python3 - "$PORT" "$HIT_LOG" "$SETTINGS_FILE" > "$TD/server.log" 2>&1 <<'PYEOF' &
import http.server
import json
import sys

port = int(sys.argv[1])
hit_log = sys.argv[2]
settings_file = sys.argv[3]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open(hit_log, "a") as f:
            f.write(self.path + "\n")
        if self.path == "/api/settings":
            try:
                with open(settings_file) as f:
                    value = f.read().strip()
            except Exception:
                value = "1"
            body = json.dumps({"settings": [{"key": "KG_ENABLED", "value": value}]}).encode()
        else:
            body = b"{}"
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


# Bound permissively (not just 127.0.0.1) so a probe aimed at 127.0.0.2 (case 1d, a
# non-allowlisted loopback address) can still reach this same stub if the script's guard lets
# the request through -- the point is to prove a real request never leaves, not merely that it
# misses a narrower bind.
http.server.HTTPServer(("0.0.0.0", port), Handler).serve_forever()
PYEOF
SERVER_PID=$!

for _ in $(seq 1 30); do
  curl -s -o /dev/null "http://127.0.0.1:$PORT/health" 2>/dev/null && break
  sleep 0.1
done
: > "$HIT_LOG"
KG_CHECK_LANDING_API="http://127.0.0.1:$PORT"
export KG_CHECK_LANDING_API

# --- fixture repo ---------------------------------------------------------
REPO="$TD/repo"
mkdir -p "$REPO/src"
git -C "$TD" init -q "$REPO" 2>/dev/null || true
git -C "$REPO" init -q
git -C "$REPO" config user.email test@example.com
git -C "$REPO" config user.name test
printf 'function f() {\n  return 1\n}\n' > "$REPO/src/f.ts"
git -C "$REPO" add src/f.ts
git -C "$REPO" commit -q -m v1
BASE_SHA="$(git -C "$REPO" rev-parse HEAD)"

# --- fixture kg db ---------------------------------------------------------
# dist/ is real ESM ("type":"module" in package.json) -- require() cannot load it, so every
# inline node snippet below uses dynamic import() via `node -`, the same pattern
# kg-check-landing.sh itself and store/local-llm-rag.sh already use.
KG_DIR="$TD/store"
mkdir -p "$KG_DIR"
MAIN_DIST="$MAIN/dist" KG_DIR="$KG_DIR" BASE_SHA="$BASE_SHA" node - <<'NODE'
const { openKgDb, kgDbPath, upsertNode, upsertAnchor } = await import(process.env.MAIN_DIST + '/kg/store.js')
const { sha256Hex } = await import(process.env.MAIN_DIST + '/kg/anchor-staleness.js')
const db = openKgDb(kgDbPath(process.env.KG_DIR))
upsertNode(db, { id: 'sol:1', type: 'solution', project: 'marveen', title: 'fix', source_ref: 'kanban_comments:1', extractor: 'manual' })
upsertAnchor(db, {
  node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', line_start: 1, line_end: 3,
  sha: process.env.BASE_SHA, content_hash: sha256Hex('function f() {\n  return 1\n}'),
})
db.close()
NODE

# --- commit the drift-causing change BEFORE the off-gate check, so the off-case below is run
# against a REAL changed range (base != sha, with an anchor on the changed path) -- a gate that
# is actually bypassed, not a no-op that would print nothing anyway because nothing changed. ---
printf 'function f() {\n  return 2\n}\n' > "$REPO/src/f.ts"
git -C "$REPO" add src/f.ts
git -C "$REPO" commit -q -m v2
NEW_SHA="$(git -C "$REPO" rev-parse HEAD)"

# --- case 1: KG_ENABLED=off (explicit env) is a byte-identical no-op, even though base != sha
# and there IS a real drift to report -- this is what actually exercises the gate, not just the
# vacuous "nothing changed" case. Zero hits on the settings stub (fast local override). ---
OUT1="$(KG_ENABLED=off "$SCRIPT" --repo marveen --repo-dir "$REPO" --base "$BASE_SHA" --sha "$NEW_SHA" --kg-db-dir "$KG_DIR" --main-dist "$MAIN/dist" 2>&1)"
if [ -z "$OUT1" ]; then ok "KG_ENABLED=off prints nothing even with a real drift to report"; else bad "KG_ENABLED=off printed: $OUT1"; fi
if [ ! -s "$HIT_LOG" ]; then ok "KG_ENABLED=off: zero hits on the settings stub (fast local override)"; else bad "KG_ENABLED=off hit the settings stub: $(cat "$HIT_LOG")"; fi

# --- case 1b (card a400e65f fix): KG_ENABLED UNSET, platform setting ON (registry default since
# 70973ca7) -> the gate now ACTUALLY CONSULTS the setting and runs, instead of hardcoding off.
# This is the bug this card fixes: before, unset always meant off, so the anchor re-check went
# permanently stale the moment 70973ca7 flipped the registry default to on. ---
printf '1' > "$SETTINGS_FILE"
OUT1B="$("$SCRIPT" --repo marveen --repo-dir "$REPO" --base "$BASE_SHA" --sha "$NEW_SHA" --kg-db-dir "$KG_DIR" --main-dist "$MAIN/dist" 2>&1)"
case "$OUT1B" in
  *"checked=1"*) ok "KG_ENABLED unset, platform setting ON -> gate consults the registry and actually runs the check" ;;
  *) bad "expected the real anchor check to run with platform setting ON and KG_ENABLED unset, got: $OUT1B" ;;
esac
grep -q '^/api/settings$' "$HIT_LOG" || bad "expected a hit on /api/settings when KG_ENABLED is unset, log: $(cat "$HIT_LOG")"
: > "$HIT_LOG"

# --- case 1c: KG_ENABLED UNSET, platform setting OFF -> still a no-op (explicit 0/off still
# exits 0 with no output, per the card's own Kesz-ha). ---
printf '0' > "$SETTINGS_FILE"
OUT1C="$("$SCRIPT" --repo marveen --repo-dir "$REPO" --base "$BASE_SHA" --sha "$NEW_SHA" --kg-db-dir "$KG_DIR" --main-dist "$MAIN/dist" 2>&1)"
if [ -z "$OUT1C" ]; then ok "KG_ENABLED unset, platform setting OFF -> no output"; else bad "unset KG_ENABLED with platform OFF printed: $OUT1C"; fi
grep -q '^/api/settings$' "$HIT_LOG" || bad "expected a hit on /api/settings (platform OFF case), log: $(cat "$HIT_LOG")"
: > "$HIT_LOG"
printf '1' > "$SETTINGS_FILE"

# --- case 1d (CYBERSEC GO 42582 L-1 / CYBERSEC2 NO-GO 42589 L-1): KG_ENABLED unset, but
# KG_CHECK_LANDING_API points at 127.0.0.2 -- a loopback address, reachable, and served by the
# SAME stub (bound to 0.0.0.0 above) -- yet NOT on the localhost/127.0.0.1 allowlist. The new
# guard must refuse to send the dashboard token there: zero hits on the stub even though the
# stub would gladly answer, proving the refusal is the guard, not an unreachable host. The
# fail-closed KG_ENABLED default still applies -> no output, same as platform OFF. ---
OUT1D="$(KG_CHECK_LANDING_API="http://127.0.0.2:$PORT" "$SCRIPT" --repo marveen --repo-dir "$REPO" --base "$BASE_SHA" --sha "$NEW_SHA" --kg-db-dir "$KG_DIR" --main-dist "$MAIN/dist" 2>&1)"
if [ -z "$OUT1D" ]; then ok "non-allowlisted 127.0.0.2 KG_CHECK_LANDING_API -> no output (fail-closed)"; else bad "non-allowlisted 127.0.0.2 KG_CHECK_LANDING_API printed: $OUT1D"; fi
if [ ! -s "$HIT_LOG" ]; then ok "non-allowlisted 127.0.0.2 KG_CHECK_LANDING_API: zero hits on the reachable stub"; else bad "non-allowlisted 127.0.0.2 KG_CHECK_LANDING_API unexpectedly hit the stub: $(cat "$HIT_LOG")"; fi
: > "$HIT_LOG"

# --- case 2: with the gate open (explicit env), the same landing marks the anchor drifted, and
# the settings stub is never hit at all (explicit env is still the fast, zero-network path). A
# fresh edit is needed here: case 1b already reconciled the anchor against NEW_SHA, so re-running
# the same base..sha range would now report unchanged=1, not a real drift. ---
printf 'function f() {\n  return 3\n}\n' > "$REPO/src/f.ts"
git -C "$REPO" add src/f.ts
git -C "$REPO" commit -q -m v3
NEWER_SHA="$(git -C "$REPO" rev-parse HEAD)"
OUT2="$(KG_ENABLED=on "$SCRIPT" --repo marveen --repo-dir "$REPO" --base "$NEW_SHA" --sha "$NEWER_SHA" --kg-db-dir "$KG_DIR" --main-dist "$MAIN/dist" 2>&1)"
echo "$OUT2"
case "$OUT2" in
  *"drifted=1"*) ok "KG_ENABLED=on reports drifted=1 on a real git repo + real dist" ;;
  *) bad "expected drifted=1 in output, got: $OUT2" ;;
esac
if [ ! -s "$HIT_LOG" ]; then ok "KG_ENABLED=on: zero hits on the settings stub (fast local override)"; else bad "KG_ENABLED=on hit the settings stub: $(cat "$HIT_LOG")"; fi

RESULT="$(MAIN_DIST="$MAIN/dist" KG_DIR="$KG_DIR" node - <<'NODE'
const { openKgDb, kgDbPath, getAnchorsForPath, getNode } = await import(process.env.MAIN_DIST + '/kg/store.js')
const db = openKgDb(kgDbPath(process.env.KG_DIR))
const anchorState = getAnchorsForPath(db, 'marveen', 'src/f.ts')[0].state
const nodeStatus = getNode(db, 'sol:1').status
console.log(JSON.stringify({ anchorState, nodeStatus }))
db.close()
NODE
)"
STATE="$(node -e "console.log(JSON.parse(process.argv[1]).anchorState)" "$RESULT")"
NODE_STATUS="$(node -e "console.log(JSON.parse(process.argv[1]).nodeStatus)" "$RESULT")"
if [ "$STATE" = "drifted" ]; then ok "anchor row state is 'drifted' in the db"; else bad "anchor state is '$STATE', expected 'drifted'"; fi
if [ "$NODE_STATUS" = "stale" ]; then ok "owning node status is 'stale' in the db"; else bad "node status is '$NODE_STATUS', expected 'stale'"; fi

echo
echo "pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
