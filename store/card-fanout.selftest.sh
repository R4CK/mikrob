#!/usr/bin/env bash
# Self-test for card-fanout.sh (card 13cb4963/4d28f01e/678e7d41).
#
# A FAKE DASHBOARD, never localhost:3420, and a THROWAWAY git repo for worktrees, never the
# shared clone -- same discipline as self-advance-pickup.selftest.sh / agent-worktree-marveen.selftest.sh.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/card-fanout.sh"
TMP="$(mktemp -d)"
PASS=0; FAIL=0
declare -a FAILED=()

# --- fake dashboard: GET /api/kanban (serves $TMP/board.json), POST /api/kanban/<id>/move
# (records to moves.jsonl), POST /api/messages (records to messages.jsonl, returns an id) --------
mkdir -p "$TMP/reqs"
cat > "$TMP/fake-dashboard.py" <<'PYEOF'
import http.server, json, os, re, sys
DIR = sys.argv[2]
MSG_SEQ = [0]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _read_body(self):
        length = int(self.headers.get('Content-Length', 0))
        return self.rfile.read(length) if length else b''
    def do_GET(self):
        if self.path == '/api/kanban':
            board_file = os.path.join(DIR, 'board.json')
            body = open(board_file, 'rb').read() if os.path.exists(board_file) else b'[]'
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404); self.end_headers()
    def do_POST(self):
        body = self._read_body()
        m = re.match(r'^/api/kanban/([0-9a-f]+)/move$', self.path)
        if m:
            with open(os.path.join(DIR, 'moves.jsonl'), 'ab') as f:
                f.write(body.rstrip() + b'\n')
            code = 409 if os.path.exists(os.path.join(DIR, 'FAIL_MOVE_409')) else 200
            self.send_response(code); self.send_header('Content-Type', 'application/json'); self.end_headers()
            if code == 409:
                self.wfile.write(b'{"code":"bulk_attribution_required","error":"bulk"}')
            else:
                self.wfile.write(b'{"ok":true}')
            return
        if self.path == '/api/messages':
            MSG_SEQ[0] += 1
            with open(os.path.join(DIR, 'messages.jsonl'), 'ab') as f:
                f.write(body.rstrip() + b'\n')
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps({"id": MSG_SEQ[0]}).encode())
            return
        self.send_response(404); self.end_headers()
port = int(sys.argv[1])
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
PYEOF

port=$((22000 + RANDOM % 9000))
python3 "$TMP/fake-dashboard.py" "$port" "$TMP" &
server_pid=$!
sleep 0.3

# --- throwaway git repo for worktree creation (agent-worktree-marveen.sh's own fixture shape) ---
MAIN="$TMP/main"
ROOT="$TMP/worktrees"
git init -q -b develop "$MAIN"
git -C "$MAIN" config user.email s@s
git -C "$MAIN" config user.name s
echo base > "$MAIN/notes.txt"
git -C "$MAIN" add "$MAIN/notes.txt"
git -C "$MAIN" commit -qm base
ORIGIN="$TMP/origin.git"
git init -q --bare -b develop "$ORIGIN"
git -C "$MAIN" remote add origin "$ORIGIN"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop

trap 'kill "$server_pid" 2>/dev/null; wait "$server_pid" 2>/dev/null; rm -rf "$TMP"' EXIT

printf 'throwaway-not-real\n' > "$TMP/fake-token"

# --- stubs --------------------------------------------------------------------------------------
cat > "$TMP/predispatch-ok.sh" <<'EOF'
#!/usr/bin/env bash
echo DISPATCH:OK
EOF
cat > "$TMP/predispatch-hold.sh" <<'EOF'
#!/usr/bin/env bash
echo "DISPATCH:HOLD:test-hold"
EOF
# route stub: reads a per-child verdict file ($TMP/route-verdicts/<childId>), default ONLINE/test-reason.
mkdir -p "$TMP/route-verdicts"
cat > "$TMP/route-stub.sh" <<EOF
#!/usr/bin/env bash
cid="\$1"
f="$TMP/route-verdicts/\$cid"
echo "\$cid" >> "$TMP/route-calls.log"
if [ -f "\$f" ]; then
  cat "\$f"
else
  if [ "\${CARD_BUILD_ROUTE_SHOW_REASON:-0}" = 1 ]; then echo "ONLINE test-reason"; else echo ONLINE; fi
fi
EOF
cat > "$TMP/route-hang.sh" <<'EOF'
#!/usr/bin/env bash
sleep 100
EOF
# offload stub: records which child it was called for; posts "local draft" on stdout iff a marker exists.
cat > "$TMP/offload-stub.sh" <<EOF
#!/usr/bin/env bash
cid="\$1"
echo "\$cid" >> "$TMP/offload-calls.log"
if [ -f "$TMP/offload-draft/\$cid" ]; then
  echo "offload-dispatch: \$cid -> posted local draft(s) [1/1 leaf attempt(s)]"
else
  echo "offload-dispatch: \$cid -> no local-eligible parts (routed online)"
fi
EOF
# worktree stub: delegates to the REAL agent-worktree-marveen.sh against the throwaway repo.
cat > "$TMP/worktree-real.sh" <<EOF
#!/usr/bin/env bash
exec env MARVEEN_MAIN="$MAIN" MARVEEN_WORKTREES="$ROOT" bash "$HERE/agent-worktree-marveen.sh" "\$@"
EOF
cat > "$TMP/worktree-always-fail.sh" <<'EOF'
#!/usr/bin/env bash
echo "card-fanout-selftest: forced worktree failure" >&2
exit 3
EOF
chmod +x "$TMP"/*.sh

common_env() {
  CARD_FANOUT_API="http://127.0.0.1:$port" \
  CARD_FANOUT_TOKEN_FILE="$TMP/fake-token" \
  CARD_FANOUT_WORKTREE_SCRIPT="$TMP/worktree-real.sh" \
  CARD_FANOUT_ROUTE_SCRIPT="$TMP/route-stub.sh" \
  CARD_FANOUT_OFFLOAD_SCRIPT="$TMP/offload-stub.sh" \
  CARD_FANOUT_PREDISPATCH_SCRIPT="$TMP/predispatch-ok.sh" \
  CARD_FANOUT_ROUTE_TIMEOUT=5 \
  CARD_FANOUT_ACTOR=selftest-mikrob \
  "$@"
}

write_board() { # writes $1 (json array literal) as the board for this run
  printf '%s' "$1" > "$TMP/board.json"
}

reset_logs() {
  rm -f "$TMP/moves.jsonl" "$TMP/messages.jsonl" "$TMP/route-calls.log" "$TMP/offload-calls.log"
  rm -rf "$TMP/route-verdicts" "$TMP/offload-draft"
  mkdir -p "$TMP/route-verdicts" "$TMP/offload-draft"
  rm -f "$TMP/FAIL_MOVE_409"
}

check() { # $1 = description, rest = condition already evaluated by caller via $?
  if [ "$2" = ok ]; then
    PASS=$((PASS+1)); echo "  ok   $1"
  else
    FAIL=$((FAIL+1)); FAILED+=("$1"); echo "  FAIL $1"
  fi
}

CHILD1="aaaaaa1111"
CHILD2="bbbbbb2222"
CHILD3="cccccc3333"
NONLEAF="dddddd4444"
GRANDCHILD="eeeeee5555"
NOASSIGN="ffffff6666"
NOTPLANNED="111111aaaa"
PARENT="aaaa0000aa"

card() { # id, status, assignee, parent_id, title, extra_desc
  python3 -c '
import json, sys
print(json.dumps({"id": sys.argv[1], "status": sys.argv[2], "assignee": (sys.argv[3] or None),
                   "parent_id": (sys.argv[4] or None), "title": sys.argv[5],
                   "description": sys.argv[6]}))
' "$1" "$2" "$3" "$4" "$5" "$6"
}

PARENT_CARD="$(card "$PARENT" in_progress "" "" "[FELADAT] parent" "Kontextus:
parent context line.

Gate: QA + WhiteHat")"

# === A/B: 3-child parent -> 3 worktrees, 3 messages, no shared branch; parent untouched ==========
reset_logs
C1="$(card "$CHILD1" planned backend "$PARENT" "leaf one" "Kesz, ha:
- thing one works
- thing two works

Gate: QA")"
C2="$(card "$CHILD2" planned backend2 "$PARENT" "leaf two" "Kesz, ha:
- leaf two done")"
C3="$(card "$CHILD3" planned backend3 "$PARENT" "leaf three" "Kesz, ha:
- leaf three done")"
write_board "[$PARENT_CARD,$C1,$C2,$C3]"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
RC=$?
[ "$RC" -eq 0 ] && check "A: full 3-child fanout exits 0" ok || check "A: full 3-child fanout exits 0 (got rc=$RC, out=$OUT)" fail

N_WT=$(git -C "$MAIN" worktree list 2>/dev/null | grep -c "card/$CHILD1\|card/$CHILD2\|card/$CHILD3")
[ "$N_WT" -eq 3 ] && check "A: 3 distinct per-card worktrees created" ok || check "A: expected 3 worktrees, found $N_WT" fail

N_MSG=$([ -f "$TMP/messages.jsonl" ] && wc -l < "$TMP/messages.jsonl" || echo 0)
[ "$N_MSG" -eq 3 ] && check "A: 3 dispatch messages sent" ok || check "A: expected 3 messages, found $N_MSG" fail

SHARED_BRANCH=$(git -C "$MAIN" worktree list 2>/dev/null | grep -c "agent/backend/work\|agent/backend2/work\|agent/backend3/work")
[ "$SHARED_BRANCH" -eq 0 ] && check "A: no shared agent/<name>/work branch used" ok || check "A: found a shared-branch worktree" fail

N_MOVES=$([ -f "$TMP/moves.jsonl" ] && wc -l < "$TMP/moves.jsonl" || echo 0)
[ "$N_MOVES" -eq 3 ] && check "A: 3 move-to-in_progress calls" ok || check "A: expected 3 moves, found $N_MOVES" fail
if [ -f "$TMP/moves.jsonl" ]; then
  BAD_ACTOR=$(python3 -c '
import json, sys
bad = 0
for line in open(sys.argv[1]):
    d = json.loads(line)
    if d.get("status") != "in_progress" or not d.get("actor") or not d.get("reason"):
        bad += 1
print(bad)
' "$TMP/moves.jsonl")
  [ "$BAD_ACTOR" -eq 0 ] && check "A: every move carries actor+reason" ok || check "A: $BAD_ACTOR move(s) missing actor/reason" fail
fi

# === C: non-leaf child + its own grandchild -- the non-leaf is skipped, never worktreed ===========
reset_logs
NLC="$(card "$NONLEAF" planned backend "$PARENT" "non-leaf child" "has its own child")"
GC="$(card "$GRANDCHILD" planned backend "$NONLEAF" "grandchild" "leaf under non-leaf")"
write_board "[$PARENT_CARD,$NLC,$GC]"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
printf '%s' "$OUT" | grep -q "skip $NONLEAF (not-leaf)" && check "C: non-leaf child skipped with reason not-leaf" ok || check "C: expected a not-leaf skip line, got: $OUT" fail
N_MSG=$([ -f "$TMP/messages.jsonl" ] && wc -l < "$TMP/messages.jsonl" || echo 0)
[ "$N_MSG" -eq 0 ] && check "C: nothing dispatched for a parent with only a non-leaf child" ok || check "C: expected 0 messages, found $N_MSG" fail

# === D: child with no assignee is skipped =========================================================
reset_logs
NA="$(card "$NOASSIGN" planned "" "$PARENT" "no assignee" "desc")"
write_board "[$PARENT_CARD,$NA]"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
printf '%s' "$OUT" | grep -q "skip $NOASSIGN (no-assignee)" && check "D: assignee-less child skipped" ok || check "D: expected no-assignee skip, got: $OUT" fail

# === E: non-planned child is skipped (idempotent re-run) ==========================================
reset_logs
NP="$(card "$NOTPLANNED" in_progress backend "$PARENT" "already dispatched" "desc")"
write_board "[$PARENT_CARD,$NP]"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
printf '%s' "$OUT" | grep -q "skip $NOTPLANNED (not-planned)" && check "E: already-dispatched child skipped" ok || check "E: expected not-planned skip, got: $OUT" fail

# === F: --dry-run has no side effects =============================================================
reset_logs
write_board "[$PARENT_CARD,$C1,$C2,$C3]"
OUT="$(common_env bash "$SCRIPT" "$PARENT" --dry-run 2>&1)"
RC=$?
[ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q "\[dry-run\]" && check "F: --dry-run exits 0 and prints a plan" ok || check "F: dry-run output wrong: $OUT" fail
N_WT_DRY=$(git -C "$MAIN" worktree list 2>/dev/null | grep -c "card/$CHILD1" || true)
# CHILD1's worktree already exists from test A -- dry-run must not create NEW ones for anything
# it hadn't already made; the real no-new-side-effect check is messages/moves, which dry-run must
# never touch regardless of any pre-existing worktree.
N_MSG_DRY=$([ -f "$TMP/messages.jsonl" ] && wc -l < "$TMP/messages.jsonl" || echo 0)
N_MOVES_DRY=$([ -f "$TMP/moves.jsonl" ] && wc -l < "$TMP/moves.jsonl" || echo 0)
[ "$N_MSG_DRY" -eq 0 ] && [ "$N_MOVES_DRY" -eq 0 ] && check "F: --dry-run sends no message and moves no card" ok || check "F: dry-run had side effects (msgs=$N_MSG_DRY moves=$N_MOVES_DRY)" fail
N_OFFLOAD_DRY=$([ -f "$TMP/offload-calls.log" ] && wc -l < "$TMP/offload-calls.log" || echo 0)
[ "$N_OFFLOAD_DRY" -eq 0 ] && check "F: --dry-run never calls offload-dispatch.sh" ok || check "F: dry-run called offload $N_OFFLOAD_DRY time(s)" fail

# === G: pre-dispatch HOLD -> exit 2, nothing dispatched ===========================================
reset_logs
write_board "[$PARENT_CARD,$C1,$C2,$C3]"
OUT="$(CARD_FANOUT_API="http://127.0.0.1:$port" CARD_FANOUT_TOKEN_FILE="$TMP/fake-token" \
  CARD_FANOUT_WORKTREE_SCRIPT="$TMP/worktree-real.sh" CARD_FANOUT_ROUTE_SCRIPT="$TMP/route-stub.sh" \
  CARD_FANOUT_OFFLOAD_SCRIPT="$TMP/offload-stub.sh" CARD_FANOUT_PREDISPATCH_SCRIPT="$TMP/predispatch-hold.sh" \
  CARD_FANOUT_ACTOR=selftest-mikrob bash "$SCRIPT" "$PARENT" 2>&1)"
RC=$?
[ "$RC" -eq 2 ] && check "G: pre-dispatch HOLD -> exit 2" ok || check "G: expected rc=2, got $RC ($OUT)" fail
N_MSG=$([ -f "$TMP/messages.jsonl" ] && wc -l < "$TMP/messages.jsonl" || echo 0)
[ "$N_MSG" -eq 0 ] && check "G: HOLD dispatches nothing" ok || check "G: HOLD still sent $N_MSG message(s)" fail

# === H: partial failure (one worktree creation fails) -> exit 3, others still dispatched ==========
reset_logs
write_board "[$PARENT_CARD,$C1,$C2,$C3]"
OUT="$(CARD_FANOUT_API="http://127.0.0.1:$port" CARD_FANOUT_TOKEN_FILE="$TMP/fake-token" \
  CARD_FANOUT_WORKTREE_SCRIPT="$TMP/worktree-always-fail.sh" CARD_FANOUT_ROUTE_SCRIPT="$TMP/route-stub.sh" \
  CARD_FANOUT_OFFLOAD_SCRIPT="$TMP/offload-stub.sh" CARD_FANOUT_PREDISPATCH_SCRIPT="$TMP/predispatch-ok.sh" \
  CARD_FANOUT_ACTOR=selftest-mikrob bash "$SCRIPT" "$PARENT" 2>&1)"
RC=$?
[ "$RC" -eq 3 ] && check "H: all-worktrees-fail is a non-zero, distinct exit (3)" ok || check "H: expected rc=3, got $RC ($OUT)" fail

# === I: route+offload wiring in the rendered message ==============================================
reset_logs
write_board "[$PARENT_CARD,$C1]"
echo "ONLINE model-busy" > "$TMP/route-verdicts/$CHILD1"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
MSG1="$(tail -1 "$TMP/messages.jsonl" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["content"])' 2>/dev/null)"
printf '%s' "$MSG1" | grep -q "full independent online review mandatory" && check "I: ONLINE verdict -> message demands full independent online review" ok || check "I: expected the ONLINE phrasing, message was: $MSG1" fail
CALLED_OFFLOAD=$(grep -c "^$CHILD1\$" "$TMP/offload-calls.log" 2>/dev/null || echo 0)
[ "$CALLED_OFFLOAD" -ge 1 ] && check "I: ONLINE (non-capacity) verdict still calls offload-dispatch.sh (card 2be7e3e5)" ok || check "I: offload-dispatch.sh was not called for an ordinary ONLINE verdict" fail

reset_logs
write_board "[$PARENT_CARD,$C1]"
touch "$TMP/offload-draft/$CHILD1"
OUT="$(common_env bash "$SCRIPT" "$PARENT" 2>&1)"
MSG1="$(tail -1 "$TMP/messages.jsonl" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["content"])' 2>/dev/null)"
printf '%s' "$MSG1" | grep -q "review it FIRST" && check "I: a posted local draft -> message says review it FIRST" ok || check "I: expected the draft phrasing, message was: $MSG1" fail

reset_logs
write_board "[$PARENT_CARD,$C1]"
CARD_FANOUT_ROUTE_SCRIPT_SAVED="$TMP/route-stub.sh"
OUT="$(CARD_FANOUT_API="http://127.0.0.1:$port" CARD_FANOUT_TOKEN_FILE="$TMP/fake-token" \
  CARD_FANOUT_WORKTREE_SCRIPT="$TMP/worktree-real.sh" CARD_FANOUT_ROUTE_SCRIPT="$TMP/route-hang.sh" \
  CARD_FANOUT_OFFLOAD_SCRIPT="$TMP/offload-stub.sh" CARD_FANOUT_PREDISPATCH_SCRIPT="$TMP/predispatch-ok.sh" \
  CARD_FANOUT_ROUTE_TIMEOUT=1 CARD_FANOUT_ACTOR=selftest-mikrob bash "$SCRIPT" "$PARENT" 2>&1)"
MSG1="$(tail -1 "$TMP/messages.jsonl" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["content"])' 2>/dev/null)"
printf '%s' "$MSG1" | grep -q "route-check-failed" && check "I: a route-check timeout is named in the message (capacity reason)" ok || check "I: expected route-check-failed phrasing, message was: $MSG1" fail
N_OFFLOAD=$([ -f "$TMP/offload-calls.log" ] && wc -l < "$TMP/offload-calls.log" || echo 0)
[ "$N_OFFLOAD" -eq 0 ] && check "I: a route-check timeout skips the offload-dispatch.sh call (no point retrying)" ok || check "I: offload-dispatch.sh was called despite a route timeout" fail

# === J: Skills: line always present, falls back to karpathy-guidelines ============================
printf '%s' "$MSG1" | grep -q "Skills: karpathy-guidelines" && check "J: no Skills: hint anywhere -> karpathy-guidelines floor" ok || check "J: expected the karpathy-guidelines floor, message was: $MSG1" fail

echo
echo "card-fanout.selftest: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  - %s\n' "${FAILED[@]}"
  exit 1
fi
exit 0
