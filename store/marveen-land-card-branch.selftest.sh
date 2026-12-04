#!/usr/bin/env bash
# Self-test for marveen-land.sh's `--card <id> --agent <agent>` mode (card cd3e577b, F1 of the
# b8ac0ef1 "software factory" phase). Runs the REAL marveen-land.sh end to end against a throwaway
# repo -- same fixture shape as mopsion-land-designation-recheck.selftest.sh.
#
# Exercises the card's own acceptance criterion (6): "two cards in parallel, the landing only
# carries its own card's files" -- by giving TWO card branches real, distinct content and checking
# that landing ONE never lands the OTHER's file. Also checks the automated Gate-SHA post (via a
# stub dashboard capturing the real HTTP request) names the card that was actually landed, not
# whichever card happens to be the agent's current in_progress one (kanban_comment_on, not
# kanban_comment -- see the comment in land_one).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAND="$HERE/marveen-land.sh"
fail=0
n=0

WORK="$(mktemp -d)"
MAIN="$WORK/main"
git init -q -b develop "$MAIN"
git -C "$MAIN" config user.email s@s
git -C "$MAIN" config user.name s
mkdir -p "$MAIN/store"
echo base > "$MAIN/notes.txt"
git -C "$MAIN" add .
git -C "$MAIN" commit -qm base

ORIGIN="$WORK/origin.git"
git init -q --bare -b develop "$ORIGIN"
git -C "$MAIN" remote add origin "$ORIGIN"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop

# Two independent card branches, each adding a FILE OF ITS OWN -- the simplest observable proxy for
# "carries only its own card's work".
git -C "$MAIN" checkout -q -b card/aaa111 develop
echo "aaa111 content" > "$MAIN/aaa111.txt"
git -C "$MAIN" add aaa111.txt
git -C "$MAIN" commit -qm "card aaa111: add aaa111.txt"
git -C "$MAIN" checkout -q develop

git -C "$MAIN" checkout -q -b card/bbb222 develop
echo "bbb222 content" > "$MAIN/bbb222.txt"
git -C "$MAIN" add bbb222.txt
git -C "$MAIN" commit -qm "card bbb222: add bbb222.txt"
git -C "$MAIN" checkout -q develop

# card cd3e577b R1: gate_verdict_check reads the sha being landed BEFORE the merge (the card
# branch's own tip), so it is knowable up front -- not the merge commit the lander produces.
SHA_AAA111="$(git -C "$MAIN" rev-parse card/aaa111)"
SHA_BBB222="$(git -C "$MAIN" rev-parse card/bbb222)"

LOCK_DIR="$WORK/store"; mkdir -p "$LOCK_DIR"
TOKEN_TMP="$WORK/token"; echo tok > "$TOKEN_TMP"

# Stub dashboard: /api/kanban/<card>/comments captures every POST body into a file named after the
# card id, so the test can tell exactly which card a Gate-SHA comment landed on. GET on the same
# path serves a fixture file ($GET_DIR/<card>.json), or an empty list if none was placed -- this is
# what gate_verdict_check (card cd3e577b R1) reads to decide whether a --card landing may proceed.
CAPTURE_DIR="$WORK/captured"; mkdir -p "$CAPTURE_DIR"
GET_DIR="$WORK/get-fixtures"; mkdir -p "$GET_DIR"
# card cd3e577b, MikroB decisions 16324/16402: card_designated_gates_agree reads the card's
# description "Gate:" line(s) off the BULK /api/kanban listing (same shape mopsion-land.sh's
# _gate_designation_snapshot already reads in production, minus the labels source -- N1 (16402)
# dropped that one), not the per-card endpoint above. Defaults to "[]"; set_gate_line() below
# registers each test card with a real (possibly empty) description before it lands, since N1
# made BOTH "card absent from the board" and "no interpretable Gate: line" refuse (rc 1,
# overridable) rather than pass through as "nothing extra to require".
BULK_FILE="$WORK/kanban-bulk.json"; echo '[]' > "$BULK_FILE"
set_gate_line() { # $1 = card id, $2 = the text after "Gate:" in the card's description
  python3 -c "
import json
cid, line = '$1', '''$2'''
with open('$BULK_FILE') as f:
    cards = json.load(f)
cards = [c for c in cards if c.get('id') != cid]
cards.append({'id': cid, 'description': 'Gate: ' + line, 'labels': []})
with open('$BULK_FILE', 'w') as f:
    json.dump(cards, f)
"
}
stub_pid=""
stub_up() {
  local portfile="$WORK/stub.port"
  rm -f "$portfile"
  python3 - "$CAPTURE_DIR" "$portfile" "$GET_DIR" "$BULK_FILE" <<'PYSTUB' &
import http.server, json, sys, re, os
CAPTURE_DIR, PORTFILE, GET_DIR, BULK_FILE = sys.argv[1:5]

class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(length)
        m = re.search(r'/api/kanban/([^/]+)/comments', self.path)
        if m:
            with open(f"{CAPTURE_DIR}/{m.group(1)}.ndjson", "a") as f:
                f.write(body.decode() + "\n")
        # Card a8a83d48: capture every POST /api/card-landings body too, keyed by card_id from the
        # JSON payload itself (the path carries no card id for this endpoint).
        if self.path.rstrip('/') == '/api/card-landings':
            try:
                cid = json.loads(body.decode()).get('card_id', 'unknown')
            except Exception:
                cid = 'unknown'
            with open(f"{CAPTURE_DIR}/landing-{cid}.ndjson", "a") as f:
                f.write(body.decode() + "\n")
        # card 2d27b27b: land_notify_finish posts here (same KANBAN_COMMENT_API base) -- capture it
        # so a case can assert the real --card path never claims LANDED for a branch that was
        # never pushed.
        if self.path.rstrip('/') == '/api/messages':
            with open(f"{CAPTURE_DIR}/messages.ndjson", "a") as f:
                f.write(body.decode() + "\n")
        resp = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(resp)))
        self.end_headers(); self.wfile.write(resp)
    def do_GET(self):
        resp = b"[]"
        if self.path.rstrip('/') == '/api/kanban':
            if os.path.isfile(BULK_FILE):
                with open(BULK_FILE, "rb") as f:
                    resp = f.read()
        else:
            m = re.search(r'/api/kanban/([^/]+)/comments', self.path)
            if m:
                fp = os.path.join(GET_DIR, f"{m.group(1)}.json")
                if os.path.isfile(fp):
                    with open(fp, "rb") as f:
                        resp = f.read()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(resp)))
        self.end_headers(); self.wfile.write(resp)
    def log_message(self, *a): pass

srv = http.server.HTTPServer(('127.0.0.1', 0), H)
with open(PORTFILE, 'w') as f:
    f.write(str(srv.server_address[1]))
srv.serve_forever()
PYSTUB
  stub_pid=$!
  local portfile="$WORK/stub.port" i
  for i in $(seq 1 200); do
    if [ -s "$portfile" ]; then stub_port="$(cat "$portfile")"; break; fi
    sleep 0.05
  done
  [ -n "${stub_port:-}" ] || { echo "  FAIL stub server never reported a port"; fail=1; }
}
stub_down() { [ -n "$stub_pid" ] && kill "$stub_pid" 2>/dev/null; wait "$stub_pid" 2>/dev/null; stub_pid=""; }

stub_up
trap stub_down EXIT

# Register the pre-existing test cards up front, so card_designated_gates_agree's new check (card
# cd3e577b, MikroB decisions 16324/16402) finds them on the board instead of "card not found" --
# a fail-closed refusal that would otherwise sink every test below that never cared about a
# designated-gate set at all. aaa111/bbb222 land WITHOUT --allow-ungated further down, so (N1,
# 16402: an empty/uninterpretable "Gate:" line now REFUSES rather than passing through) they get a
# real, satisfiable "Gate: QA" designation matching their existing QA PASS fixture. ccc333/ddd444
# are only ever landed via gate_verdict_check's OWN missing/failing-verdict paths (which refuse
# before card_designated_gates_agree is even reached, or via --allow-ungated), so an empty clause
# is still fine for them and keeps those two cases about what they were built to test.
set_gate_line aaa111 "QA"
set_gate_line bbb222 "QA"
for c in ccc333 ddd444; do set_gate_line "$c" ""; done

OUT_FILE="$WORK/out.txt"
# Card 1634bf55 (backend report msg 23386 + MikroB comment 37609): every call below runs the REAL
# --card land path end to end, including its real land-run-journal.sh started/heartbeat/finished
# writes -- $LAND's own dirname is THIS file's real store/ directory, so without an explicit
# override those writes default straight onto the LIVE store/land-runs.jsonl. Confirmed live: a
# +3-byte write to that file during a concurrent fleet-test with no other land running. Routed to
# this fixture's own throwaway $WORK, same as every other land selftest already does.
LAND_RUN_JOURNAL_TMP="$WORK/land-runs.jsonl"
land_card() { # $1 = card id, $2 = agent, extra args passed through
  local card="$1" agent="$2"; shift 2
  MARVEEN_MAIN="$MAIN" \
    MARVEEN_LAND_TEST="true" MARVEEN_LAND_BUILD="true" \
    MARVEEN_LAND_DEVELOP_LOCK_FILE="$LOCK_DIR/.marveen-land-develop.lock" \
    KANBAN_COMMENT_API="http://127.0.0.1:$stub_port" KANBAN_COMMENT_TOKEN_FILE="$TOKEN_TMP" \
    GATE_CHECK_API="http://127.0.0.1:$stub_port" GATE_CHECK_TOKEN_FILE="$TOKEN_TMP" \
    LAND_RUN_JOURNAL_FILE="$LAND_RUN_JOURNAL_TMP" \
    timeout 30 bash "$LAND" --card "$card" --agent "$agent" "$@" >"$OUT_FILE" 2>&1
  rc=$?
}

# card cd3e577b R1 (MikroB decision 16277): writes a GET fixture for card <id>'s /comments so
# gate_verdict_check (refuse mode, now the --card default) sees a verdict. $2 = QA PASS author, or
# omit for no fixture at all (NONE).
set_verdict() { # $1 = card id, $2 = "pass"|"fail"|none (default: remove fixture)
  local card="$1" kind="${2:-}"
  case "$kind" in
    pass) printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' "$3" > "$GET_DIR/$card.json" ;;
    fail) printf '[{"author":"qa","content":"QA FAIL\\nGate-SHA: %s"}]' "$3" > "$GET_DIR/$card.json" ;;
    *) rm -f "$GET_DIR/$card.json" ;;
  esac
}

# card b20d2062: gate_sha_tip_check's own REVIEW-Gate-SHA reader (card_review_gate_sha) only sees a
# comment that OPENS with "REVIEW" -- set_verdict above never writes one, so every existing test in
# this file leaves that check a no-op. This helper writes BOTH the REVIEW-opening comment (so
# gate_sha_tip_check has something to compare the branch tip against) and the QA PASS/FAIL comment
# (so gate_verdict_check/card_designated_gates_agree still see a verdict), both naming the SAME sha.
set_review_and_verdict() { # $1 = card id, $2 = sha, $3 = "pass"|"fail"
  python3 -c '
import json, sys
cid, sha, kind = sys.argv[1:4]
verdict = "QA PASS" if kind == "pass" else "QA FAIL"
data = [
    {"author": "backend", "content": "REVIEW: ready\nGate-SHA: " + sha},
    {"author": "qa", "content": verdict + "\nGate-SHA: " + sha},
]
with open(sys.argv[4], "w") as f:
    json.dump(data, f)
' "$1" "$2" "$3" "$GET_DIR/$1.json"
}

echo "marveen-land.sh --card <id> --agent <agent> selftest (card cd3e577b)"

# card cd3e577b R1: --card mode defaults to refuse-mode gate_verdict_check, so these mechanics
# tests need a passing QA verdict on the sha being landed, same as a real gated card would carry.
set_verdict aaa111 pass "$SHA_AAA111"

n=$((n + 1))
land_card aaa111 backend --dry-run
if [ "$rc" = 0 ] && grep -q "DRY-RUN -- not pushing" "$OUT_FILE"; then
  echo "  ok   --card --dry-run merges+tests but does not push"
else
  echo "  FAIL --card --dry-run should succeed without pushing -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/aaa111 origin/develop 2>/dev/null; then
  echo "  ok   a --dry-run landing left card/aaa111 unmerged into origin/develop"
else
  echo "  FAIL --dry-run should not have pushed anything"; fail=1
fi

n=$((n + 1))
land_card aaa111 backend
if [ "$rc" = 0 ] && grep -q "LANDED card/aaa111 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   a real --card landing pushes to origin/develop"
else
  echo "  FAIL --card landing should succeed -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

# Card a8a83d48 (success -> row with both shas), tightened after Cybersec2 NO-GO F3-M2 (card
# a8a83d48, Gate-SHA 6cc529f3d): the old version only grepped for work_sha and repo, never for
# merge_sha's VALUE -- a mutant sending merge_sha="WH2-NOT-A-SHA" still passed 41/41. This pins
# merge_sha to the ACTUAL pushed origin/develop tip (full 40-hex), and requires it to differ from
# work_sha (a mutant that reuses work_sha as merge_sha, never computing the real pushed sha, must
# also go red here).
n=$((n + 1))
PUSHED_TIP_AAA111="$(git -C "$MAIN" fetch -q origin develop && git -C "$MAIN" rev-parse origin/develop)"
if [ -f "$CAPTURE_DIR/landing-aaa111.ndjson" ] \
  && grep -q "\"work_sha\": \"$SHA_AAA111\"" "$CAPTURE_DIR/landing-aaa111.ndjson" \
  && grep -qE "\"merge_sha\": \"[0-9a-f]{40}\"" "$CAPTURE_DIR/landing-aaa111.ndjson" \
  && grep -q "\"merge_sha\": \"$PUSHED_TIP_AAA111\"" "$CAPTURE_DIR/landing-aaa111.ndjson" \
  && grep -q '"repo": "marveen"' "$CAPTURE_DIR/landing-aaa111.ndjson"; then
  echo "  ok   a real --card landing recorded a card_landings row with work_sha=$SHA_AAA111, merge_sha=$PUSHED_TIP_AAA111"
else
  echo "  FAIL --card landing should have called POST /api/card-landings with both shas (merge_sha = the actual pushed tip $PUSHED_TIP_AAA111):"
  cat "$CAPTURE_DIR/landing-aaa111.ndjson" 2>/dev/null | sed 's/^/       /'
  fail=1
fi

# Card da11fbb3 (F8 prep): a --card landing is a card-mode landing by construction (CARD_BRANCH_MODE=1
# is set before land_one runs) -- the recorded row must carry card_mode: true, not the pre-fix
# omission (which the server-side column/recordCardLanding() would then default to false,
# indistinguishable from an agent-mode landing).
n=$((n + 1))
if grep -q '"card_mode": true' "$CAPTURE_DIR/landing-aaa111.ndjson"; then
  echo "  ok   a real --card landing recorded card_mode: true (F8 prep, card da11fbb3)"
else
  echo "  FAIL --card landing should have posted card_mode: true:"
  cat "$CAPTURE_DIR/landing-aaa111.ndjson" 2>/dev/null | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
git -C "$MAIN" fetch -q origin develop
if git -C "$MAIN" cat-file -e "origin/develop:aaa111.txt" 2>/dev/null \
   && ! git -C "$MAIN" cat-file -e "origin/develop:bbb222.txt" 2>/dev/null; then
  echo "  ok   landing card/aaa111 carried its OWN file onto develop, and NOT card/bbb222's file (acceptance criterion 6)"
else
  echo "  FAIL expected aaa111.txt present, bbb222.txt absent on origin/develop after landing only aaa111"
  fail=1
fi

n=$((n + 1))
if git -C "$MAIN" show-ref --verify --quiet refs/heads/card/aaa111; then
  echo "  ok   the landed card branch itself still exists (cleanup is a separate, later step -- req. 5)"
else
  echo "  FAIL card/aaa111 branch should still exist after landing"; fail=1
fi

n=$((n + 1))
gate_sha_lines="$(grep -c '^Gate-SHA:' "$OUT_FILE" || true)"
if [ "$gate_sha_lines" -ge 1 ]; then
  echo "  ok   the landing printed a Gate-SHA line"
else
  echo "  FAIL expected a printed Gate-SHA line"; fail=1
fi

n=$((n + 1))
# B1 (RedHat NO-GO 16276): the auto-posted comment must NOT use a "Gate-SHA:" line -- that is the
# keyword gate-closure-check.py reads as a freshly-declared, unverdicted sha, which drops a
# successful --card landing's own card to STALE. "Merge-SHA:" is not that keyword.
if [ -f "$CAPTURE_DIR/aaa111.ndjson" ] && grep -q "Merge-SHA:" "$CAPTURE_DIR/aaa111.ndjson" \
   && ! grep -q "^Gate-SHA:" "$CAPTURE_DIR/aaa111.ndjson"; then
  echo "  ok   the automated post-landing comment names the merge sha as Merge-SHA:, not Gate-SHA: (B1)"
else
  echo "  FAIL expected a Merge-SHA: (not Gate-SHA:) comment captured for card aaa111"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/bbb222.ndjson" ]; then
  echo "  ok   NO Gate-SHA comment was posted to the other, still-unlanded card (bbb222)"
else
  echo "  FAIL card bbb222 should not have received any comment from landing aaa111"; fail=1
fi

set_verdict bbb222 pass "$SHA_BBB222"

n=$((n + 1))
land_card bbb222 backend2
if [ "$rc" = 0 ] && grep -q "LANDED card/bbb222 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   a second, independent card lands cleanly after the first (no cross-contamination)"
else
  echo "  FAIL landing the second card should also succeed -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
git -C "$MAIN" fetch -q origin develop
if git -C "$MAIN" cat-file -e "origin/develop:aaa111.txt" 2>/dev/null \
   && git -C "$MAIN" cat-file -e "origin/develop:bbb222.txt" 2>/dev/null; then
  echo "  ok   after landing both cards, develop carries both files"
else
  echo "  FAIL expected both aaa111.txt and bbb222.txt on origin/develop after both cards landed"
  fail=1
fi

n=$((n + 1))
if [ -f "$CAPTURE_DIR/bbb222.ndjson" ] && grep -q "Merge-SHA:" "$CAPTURE_DIR/bbb222.ndjson" \
   && ! grep -q "^Gate-SHA:" "$CAPTURE_DIR/bbb222.ndjson"; then
  echo "  ok   the second landing posted ITS Merge-SHA to bbb222, not to aaa111 (B1)"
else
  echo "  FAIL expected an automated Merge-SHA comment captured for card bbb222"; fail=1
fi

n=$((n + 1))
out="$(MARVEEN_MAIN="$MAIN" bash "$LAND" --card 2>&1)"; rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q "needs a card id"; then
  echo "  ok   --card with no id is refused (exit 2)"
else
  echo "  FAIL --card with no id should be refused -> rc=$rc: $out"; fail=1
fi

n=$((n + 1))
out="$(MARVEEN_MAIN="$MAIN" bash "$LAND" --card aaa111 2>&1)"; rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q "requires --agent"; then
  echo "  ok   --card without --agent is refused (exit 2)"
else
  echo "  FAIL --card without --agent should be refused -> rc=$rc: $out"; fail=1
fi

n=$((n + 1))
out="$(MARVEEN_MAIN="$MAIN" bash "$LAND" --card BADID --agent backend 2>&1)"; rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q "card id must be hex"; then
  echo "  ok   --card with a non-hex id is refused (exit 2)"
else
  echo "  FAIL --card BADID should be refused -> rc=$rc: $out"; fail=1
fi

# R1 (MikroB decision 16277): a --card landing with NO gate verdict at all must be REFUSED by
# default, and tolerated only with --allow-ungated.
git -C "$MAIN" checkout -q -b card/ccc333 develop
echo "ccc333 content" > "$MAIN/ccc333.txt"
git -C "$MAIN" add ccc333.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ccc333: add ccc333.txt"
git -C "$MAIN" checkout -q develop
set_verdict ccc333 none

rm -f "$CAPTURE_DIR/messages.ndjson"
n=$((n + 1))
land_card ccc333 backend3
msgs_ccc333="$(cat "$CAPTURE_DIR/messages.ndjson" 2>/dev/null || true)"
if [ "$rc" = 7 ] && grep -q "no passing gate verdict" "$OUT_FILE" \
  && printf '%s' "$msgs_ccc333" | grep -q 'REFUSED-GATE (exit 7)' \
  && ! printf '%s' "$msgs_ccc333" | grep -qE 'LANDED \(exit|NOTHING-TO-LAND'; then
  echo "  ok   --card REFUSES to land with no gate verdict at all: rc=7, notice says REFUSED-GATE, never LANDED or NOTHING-TO-LAND (R1, card 2d27b27b MEDIUM-1)"
else
  echo "  FAIL expected a rc=7 REFUSED-GATE refusal for an ungated card -> rc=$rc msgs=[$msgs_ccc333]:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/ccc333 origin/develop 2>/dev/null; then
  echo "  ok   the refused ungated landing pushed nothing"
else
  echo "  FAIL an R1-refused landing should not have pushed anything"; fail=1
fi

# Card a8a83d48, Cybersec2 NO-GO F3-M1: a mutant that calls record_card_landing unconditionally
# right after the work_sha capture (before any merge/push) left the OLD selftest green, because
# nothing asserted the ABSENCE of a capture on a refused landing. This closes that gap.
n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-ccc333.ndjson" ]; then
  echo "  ok   the refused ungated landing recorded NO card_landings row (F3-M1)"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-ccc333.ndjson" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
land_card ccc333 backend3 --allow-ungated
if [ "$rc" = 0 ] && grep -q "LANDED card/ccc333 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   --allow-ungated tolerates the missing verdict and lands anyway (R1 override)"
else
  echo "  FAIL --allow-ungated should have let ccc333 land -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# A FAILING verdict is never overridden by --allow-ungated, same as cleancore-land.sh.
git -C "$MAIN" checkout -q -b card/ddd444 develop
echo "ddd444 content" > "$MAIN/ddd444.txt"
git -C "$MAIN" add ddd444.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ddd444: add ddd444.txt"
git -C "$MAIN" checkout -q develop
SHA_DDD444="$(git -C "$MAIN" rev-parse card/ddd444)"
set_verdict ddd444 fail "$SHA_DDD444"

n=$((n + 1))
land_card ddd444 backend3 --allow-ungated
if [ "$rc" != 0 ] && grep -q "FAILING gate verdict" "$OUT_FILE"; then
  echo "  ok   a FAILING verdict refuses even with --allow-ungated (never overridden)"
else
  echo "  FAIL a FAILING verdict should refuse regardless of --allow-ungated -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# B1, confirmed against the REAL gate-closure-check.py: a REVIEW + QA PASS + the auto-posted
# post-landing comment must still read AGREE for the gated sha, not STALE.
n=$((n + 1))
closure_comments="$(python3 -c "
import json
base = [
    {'author': 'fullstack', 'content': 'REVIEW: ready\nGate-SHA: $SHA_AAA111'},
    {'author': 'qa', 'content': 'QA PASS\nGate-SHA: $SHA_AAA111'},
]
with open('$CAPTURE_DIR/aaa111.ndjson') as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        c = json.loads(line)
        base.append({'author': c.get('author', 'fullstack'), 'content': c.get('content', '')})
print(json.dumps(base))
")"
# --no-landed: this is a scratch repo the real tool's hardcoded MARVEEN_MAIN clone knows nothing
# about, and landedness is not what B1 is about -- RedHat's own measurement used the same flag.
closure_verdict="$(printf '%s' "$closure_comments" | python3 "$HERE/gate-closure-check.py" qa --expect "$SHA_AAA111" --no-landed)"
if printf '%s' "$closure_verdict" | grep -q "^AGREE"; then
  echo "  ok   gate-closure-check.py still gives AGREE after the auto-posted comment (B1): $closure_verdict"
else
  echo "  FAIL expected AGREE from gate-closure-check.py, got: $closure_verdict"; fail=1
fi

# card cd3e577b, MikroB decision 16324 (RedHat NO-GO 16322, finding B1): QA-mandatory alone must
# not be enough -- a card designating "QA + RedHat" with a FRESH QA PASS but only an OLD RedHat
# NO-GO (naming a sha that is not the one being landed) must still REFUSE.
git -C "$MAIN" checkout -q -b card/eee555 develop
echo "eee555 content" > "$MAIN/eee555.txt"
git -C "$MAIN" add eee555.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card eee555: add eee555.txt"
git -C "$MAIN" checkout -q develop
SHA_EEE555="$(git -C "$MAIN" rev-parse card/eee555)"
set_gate_line eee555 "QA + RedHat (trust boundary)"
printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"},{"author":"cybered","content":"CYBERED NO-GO\\nGate-SHA: 0000000deadbeef"}]' \
  "$SHA_EEE555" > "$GET_DIR/eee555.json"

n=$((n + 1))
land_card eee555 backend3
if [ "$rc" != 0 ] && grep -q "card eee555's designated gates" "$OUT_FILE"; then
  echo "  ok   a fresh QA PASS does not land a card whose designated RedHat gate only NO-GO'd an OLDER sha (B1)"
else
  echo "  FAIL expected a designated-gate refusal -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/eee555 origin/develop 2>/dev/null; then
  echo "  ok   the B1-refused landing pushed nothing"
else
  echo "  FAIL a B1-refused landing should not have pushed anything"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-eee555.ndjson" ]; then
  echo "  ok   the B1-refused landing recorded NO card_landings row (F3-M1)"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-eee555.ndjson" | sed 's/^/       /'
  fail=1
fi

# Now RedHat re-gates the ACTUAL sha with a GO: both designated gates agree, so the same card lands.
printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"},{"author":"cybered","content":"CYBERED GO\\nGate-SHA: %s"}]' \
  "$SHA_EEE555" "$SHA_EEE555" > "$GET_DIR/eee555.json"

n=$((n + 1))
land_card eee555 backend3
if [ "$rc" = 0 ] && grep -q "LANDED card/eee555 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   a fresh QA PASS + a fresh RedHat GO on the SAME sha lands cleanly (B1 fixed)"
else
  echo "  FAIL expected eee555 to land once both designated gates agree -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# card cd3e577b, MikroB decision 16402 (RedHat NO-GO 16401, finding N1): the designated-gate set
# is now the UNION of EVERY "Gate:" line in the description, labels no longer count at all, and a
# card with no interpretable "Gate:" line refuses instead of passing through.
set_card_desc() { # $1 = card id, $2 = full description text, $3 = CSV of @-prefixed label names (optional)
  python3 -c "
import json
cid, desc, labels_csv = '$1', '''$2''', '''${3:-}'''
with open('$BULK_FILE') as f:
    cards = json.load(f)
cards = [c for c in cards if c.get('id') != cid]
labels = [{'name': n} for n in labels_csv.split(',') if n]
cards.append({'id': cid, 'description': desc, 'labels': labels})
with open('$BULK_FILE', 'w') as f:
    json.dump(cards, f)
"
}

# N1a: no interpretable "Gate:" line at all -- refuses without --allow-ungated, lands with it.
git -C "$MAIN" checkout -q -b card/fff666 develop
echo "fff666 content" > "$MAIN/fff666.txt"
git -C "$MAIN" add fff666.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card fff666: add fff666.txt"
git -C "$MAIN" checkout -q develop
SHA_FFF666="$(git -C "$MAIN" rev-parse card/fff666)"
set_card_desc fff666 "no Gate line here at all"
set_verdict fff666 pass "$SHA_FFF666"

n=$((n + 1))
land_card fff666 backend3
if [ "$rc" != 0 ] && grep -q "no interpretable 'Gate:' line" "$OUT_FILE"; then
  echo "  ok   a QA PASS alone does not land a card with no interpretable Gate: line (N1)"
else
  echo "  FAIL expected a no-interpretable-Gate-line refusal -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
land_card fff666 backend3 --allow-ungated
if [ "$rc" = 0 ] && grep -q "LANDED card/fff666 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   --allow-ungated tolerates the no-interpretable-Gate-line case and lands anyway (N1)"
else
  echo "  FAIL --allow-ungated should have let fff666 land -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if [ -f "$CAPTURE_DIR/fff666.ndjson" ] && grep -q "UNGATED LANDING" "$CAPTURE_DIR/fff666.ndjson" \
   && grep -q "Designated: nincs kijelolve" "$CAPTURE_DIR/fff666.ndjson"; then
  echo "  ok   the landing comment names the actual (empty) designation it checked, and the ungated note landed too (N1+N2)"
else
  echo "  FAIL expected an UNGATED LANDING comment + Designated: line for fff666"; fail=1
fi

# N1b: the designated set is the UNION of every "Gate:" line, not just the last one -- a card that
# grew a second Gate: line in a later delta round still requires BOTH.
git -C "$MAIN" checkout -q -b card/bad777 develop
echo "bad777 content" > "$MAIN/bad777.txt"
git -C "$MAIN" add bad777.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card bad777: add bad777.txt"
git -C "$MAIN" checkout -q develop
SHA_GGG777="$(git -C "$MAIN" rev-parse card/bad777)"
set_card_desc bad777 "First delta round.
Gate: QA

Second delta round, a new finding needs a security gate too.
Gate: RedHat (trust boundary)"
printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' "$SHA_GGG777" > "$GET_DIR/bad777.json"

n=$((n + 1))
land_card bad777 backend3
if [ "$rc" != 0 ] && grep -q "card bad777's designated gates" "$OUT_FILE"; then
  echo "  ok   a QA PASS alone does not land a card whose SECOND Gate: line also designates RedHat (N1, union)"
else
  echo "  FAIL expected a designated-gate refusal (union includes the second Gate: line) -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"},{"author":"cybered","content":"CYBERED GO\\nGate-SHA: %s"}]' \
  "$SHA_GGG777" "$SHA_GGG777" > "$GET_DIR/bad777.json"

n=$((n + 1))
land_card bad777 backend3
if [ "$rc" = 0 ] && grep -q "LANDED card/bad777 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   QA PASS + RedHat GO (the union of both Gate: lines) lands cleanly (N1, union)"
else
  echo "  FAIL expected bad777 to land once both unioned gates agree -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# N1c: a label alone, with no "Gate:" line in the description, no longer counts as designation --
# "A @qa cimke nem kijeloles" (MikroB 16402). A QA PASS verdict exists, but with no interpretable
# Gate: line the landing must still refuse without --allow-ungated.
git -C "$MAIN" checkout -q -b card/dead88 develop
echo "dead88 content" > "$MAIN/dead88.txt"
git -C "$MAIN" add dead88.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card dead88: add dead88.txt"
git -C "$MAIN" checkout -q develop
SHA_HHH888="$(git -C "$MAIN" rev-parse card/dead88)"
set_card_desc dead88 "no Gate line, only a label" "@qa"
set_verdict dead88 pass "$SHA_HHH888"

n=$((n + 1))
land_card dead88 backend3
if [ "$rc" != 0 ] && grep -q "no interpretable 'Gate:' line" "$OUT_FILE"; then
  echo "  ok   a @qa LABEL alone (no Gate: line) does not designate -- still refuses (N1c)"
else
  echo "  FAIL expected the label-only card to refuse as no-interpretable-Gate-line -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# N-a (RedHat NO-GO 16486, measured tool gap): the union must be read from EVERY "Gate:" line, not
# just the LAST one -- bad777/N1b above only grows the designation (QA, then QA+RedHat), so a
# last-line-only mutant happens to refuse there too and the gap goes uncaught. Here the order is
# REVERSED: the first round designates "QA + RedHat", a later round's line narrows the TEXT to just
# "Gate: QA" -- the union must still require RedHat (a card cannot un-designate a gate by writing a
# weaker line later), while a last-line-only reader would wrongly settle for QA alone.
git -C "$MAIN" checkout -q -b card/cafe66 develop
echo "cafe66 content" > "$MAIN/cafe66.txt"
git -C "$MAIN" add cafe66.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card cafe66: add cafe66.txt"
git -C "$MAIN" checkout -q develop
SHA_CAFE66="$(git -C "$MAIN" rev-parse card/cafe66)"
set_card_desc cafe66 "First round, high risk.
Gate: QA + RedHat

Second round, text narrowed by mistake -- the union must not shrink.
Gate: QA"
printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' "$SHA_CAFE66" > "$GET_DIR/cafe66.json"

n=$((n + 1))
land_card cafe66 backend3
if [ "$rc" != 0 ] && grep -q "card cafe66's designated gates" "$OUT_FILE"; then
  echo "  ok   a QA PASS alone does not land cafe66 even though its LAST Gate: line only says QA (N-a, union over last-line)"
else
  echo "  FAIL expected cafe66 to refuse on the union (RedHat still required from the first Gate: line) -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"},{"author":"cybered","content":"CYBERED GO\\nGate-SHA: %s"}]' \
  "$SHA_CAFE66" "$SHA_CAFE66" > "$GET_DIR/cafe66.json"

n=$((n + 1))
land_card cafe66 backend3
if [ "$rc" = 0 ] && grep -q "LANDED card/cafe66 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   QA PASS + RedHat GO (the union of both Gate: lines) lands cafe66 cleanly (N-a)"
else
  echo "  FAIL expected cafe66 to land once both unioned gates agree -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Card 3731c807 (U4, RedHat 16520): fff666 above already pins the EMPTY "Designated: nincs
# kijelolve" case, but nothing pinned the NON-EMPTY case -- a bug that dropped the real CSV before
# it reached the comment (e.g. always printing the fallback) would still read "Designated:
# <something>" and every existing grep for "Designated:" alone would stay green. cafe66 just landed
# with a real union (QA + RedHat), so its own LANDED comment must carry that exact, non-empty CSV
# (gate_designation.py sorts it: cybered,qa,qa2), not the "nincs kijelolve" fallback.
n=$((n + 1))
if [ -f "$CAPTURE_DIR/cafe66.ndjson" ] && grep -q "Designated: cybered,qa,qa2" "$CAPTURE_DIR/cafe66.ndjson"; then
  echo "  ok   the landing comment names the actual NON-EMPTY designation it checked (U4): Designated: cybered,qa,qa2"
else
  echo "  FAIL expected 'Designated: cybered,qa,qa2' in cafe66's landing comment"; fail=1
fi

# Card 3731c807 (W2, RedHat 16520): a FAILING verdict on a card's own DESIGNATED security gate
# must never be overridden by --allow-ungated. Measured here rather than assumed: a CYBERED NO-GO
# on the sha being landed is ALSO caught by the earlier, broader gate_verdict_check step (it scans
# every gate's PASS/FAIL on the sha, not only QA's) -- so this scenario refuses there first, before
# card_designated_gates_agree's OWN designation_rc==2 branch is ever reached. That branch's message
# ("card ...'s designated gates (...) carry a FAILING verdict") is therefore currently UNREACHABLE
# through land_one's public interface whenever the failing gate is one gate_verdict_check already
# recognises (QA/cybersec/cybered) -- a non-blocking observation for MikroB, not a bug: the net
# effect (refuse, never overridden by --allow-ungated) is correct either way, just via the first
# of the two checks rather than the second. This case pins that net effect with the ACTUAL message
# the broader check prints, so a future change that weakens EITHER check's --allow-ungated handling
# still gets caught by at least one of them.
git -C "$MAIN" checkout -q -b card/beeffa develop
echo "beeffa content" > "$MAIN/beeffa.txt"
git -C "$MAIN" add beeffa.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card beeffa: add beeffa.txt"
git -C "$MAIN" checkout -q develop
SHA_BEEFFA="$(git -C "$MAIN" rev-parse card/beeffa)"
set_card_desc beeffa "Gate: RedHat (trust boundary)"
printf '[{"author":"qa","content":"QA PASS\\nGate-SHA: %s"},{"author":"cybered","content":"CYBERED NO-GO\\nGate-SHA: %s"}]' \
  "$SHA_BEEFFA" "$SHA_BEEFFA" > "$GET_DIR/beeffa.json"

n=$((n + 1))
land_card beeffa backend3 --allow-ungated
if [ "$rc" != 0 ] && grep -q "carries a FAILING gate verdict" "$OUT_FILE"; then
  echo "  ok   a FAILING verdict on a card's own designated security gate refuses even with --allow-ungated (W2, via gate_verdict_check's broader FAIL scan)"
else
  echo "  FAIL expected a FAILING-verdict refusal regardless of --allow-ungated -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/beeffa origin/develop 2>/dev/null; then
  echo "  ok   the W2-refused landing pushed nothing"
else
  echo "  FAIL a W2-refused landing should not have pushed anything"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-beeffa.ndjson" ]; then
  echo "  ok   the W2-refused landing recorded NO card_landings row (F3-M1)"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-beeffa.ndjson" | sed 's/^/       /'
  fail=1
fi

# Card 2ba5fa66 (CYBERSEC LOW-1 follow-up on 2d27b27b): card_designated_gates_agree's
# non-AGREE/non-FAILED branch (designation_rc==1, "do not all AGREE") was never driven through
# land_one's real code path -- beeffa above (W2) only reaches designation_rc==2 (a FAILING
# verdict), and even that is caught earlier by gate_verdict_check's own broader scan before
# card_designated_gates_agree ever runs. Here CYBERSEC posts NOTHING at all (not a FAIL) while QA
# PASSes, so gate_verdict_check's QA-mandatory check succeeds and execution reaches
# card_designated_gates_agree, which returns 1 (MISSING, neither AGREE nor FAILED) -- the only
# path that exercises the designation_rc!=0 site's own `return 7`. A mutant reverting that one
# line back to `return 6` (NOTHING-TO-LAND) survived every existing case before this one.
git -C "$MAIN" checkout -q -b card/babe12 develop
echo "babe12 content" > "$MAIN/babe12.txt"
git -C "$MAIN" add babe12.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card babe12: add babe12.txt"
git -C "$MAIN" checkout -q develop
SHA_BABE12="$(git -C "$MAIN" rev-parse card/babe12)"
set_card_desc babe12 "Gate: QA + CYBERSEC"
set_verdict babe12 pass "$SHA_BABE12"

rm -f "$CAPTURE_DIR/messages.ndjson"
n=$((n + 1))
land_card babe12 backend3
msgs_babe12="$(cat "$CAPTURE_DIR/messages.ndjson" 2>/dev/null || true)"
if [ "$rc" = 7 ] && grep -q "designated gates .*do not all AGREE" "$OUT_FILE" \
  && printf '%s' "$msgs_babe12" | grep -q 'REFUSED-GATE (exit 7)' \
  && ! printf '%s' "$msgs_babe12" | grep -qE 'LANDED \(exit|NOTHING-TO-LAND'; then
  echo "  ok   --card REFUSES when a designated gate (CYBERSEC) posted no verdict at all: rc=7 via the AGREE-refusal site, REFUSED-GATE, never LANDED or NOTHING-TO-LAND (card 2ba5fa66)"
else
  echo "  FAIL expected a rc=7 REFUSED-GATE refusal for a not-all-AGREE card -> rc=$rc msgs=[$msgs_babe12]:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/babe12 origin/develop 2>/dev/null; then
  echo "  ok   the AGREE-refused landing pushed nothing"
else
  echo "  FAIL an AGREE-refused landing should not have pushed anything"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-babe12.ndjson" ]; then
  echo "  ok   the AGREE-refused landing recorded NO card_landings row"
else
  echo "  FAIL an AGREE-refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-babe12.ndjson" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
land_card babe12 backend3 --allow-ungated
if [ "$rc" = 0 ] && grep -q "LANDED card/babe12 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   --allow-ungated tolerates the not-all-AGREE designation and lands anyway"
else
  echo "  FAIL --allow-ungated should have let babe12 land -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# N2: the "UNGATED LANDING" note must be posted ONLY after a successful merge+push -- not when the
# gate-check tolerance was granted but the landing failed for an UNRELATED reason afterwards (here:
# a forced fleet-test failure). Bypasses land_card() to override MARVEEN_LAND_TEST per-call.
git -C "$MAIN" checkout -q -b card/face99 develop
echo "face99 content" > "$MAIN/face99.txt"
git -C "$MAIN" add face99.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card face99: add face99.txt"
git -C "$MAIN" checkout -q develop
set_card_desc face99 "no Gate line here either"

n=$((n + 1))
MARVEEN_MAIN="$MAIN" MARVEEN_LAND_TEST="false" MARVEEN_LAND_BUILD="true" \
  MARVEEN_LAND_DEVELOP_LOCK_FILE="$LOCK_DIR/.marveen-land-develop.lock" \
  KANBAN_COMMENT_API="http://127.0.0.1:$stub_port" KANBAN_COMMENT_TOKEN_FILE="$TOKEN_TMP" \
  GATE_CHECK_API="http://127.0.0.1:$stub_port" GATE_CHECK_TOKEN_FILE="$TOKEN_TMP" \
  timeout 30 bash "$LAND" --card face99 --agent backend3 --allow-ungated >"$OUT_FILE" 2>&1; rc=$?
if [ "$rc" != 0 ] && grep -q "fleet-test failed" "$OUT_FILE"; then
  echo "  ok   a forced fleet-test failure still refuses even though the gate-check was tolerated (N2 setup)"
else
  echo "  FAIL expected a fleet-test refusal for face99 -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor card/face99 origin/develop 2>/dev/null; then
  echo "  ok   the fleet-test-refused landing pushed nothing"
else
  echo "  FAIL a fleet-test-refused landing should not have pushed anything"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-face99.ndjson" ]; then
  echo "  ok   the fleet-test-refused landing recorded NO card_landings row (F3-M1)"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-face99.ndjson" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/face99.ndjson" ] || ! grep -q "UNGATED LANDING" "$CAPTURE_DIR/face99.ndjson"; then
  echo "  ok   NO 'UNGATED LANDING' comment was posted for a tolerated-but-never-landed card (N2 fix)"
else
  echo "  FAIL an UNGATED LANDING comment should not have been posted before the landing actually succeeded"; fail=1
fi

# card cd3e577b, MikroB decision 16324 (RedHat NO-GO 16322, finding B2): the --all sweep must list,
# never land, agent/*/work AND card/* branches -- and must not keep re-listing an already-landed
# card/* branch. Same repro shape as the RedHat/QA reports: 2 agent branches + 1 card branch.
git -C "$MAIN" branch -q agent/zalpha/work develop
git -C "$MAIN" worktree add -q "$WORK/zalpha-wt" agent/zalpha/work >/dev/null
echo alpha > "$WORK/zalpha-wt/zalpha.txt"
git -C "$WORK/zalpha-wt" add zalpha.txt
git -C "$WORK/zalpha-wt" -c user.email=s@s -c user.name=s commit -qm "agent zalpha: add zalpha.txt"
git -C "$MAIN" worktree remove --force "$WORK/zalpha-wt" >/dev/null

git -C "$MAIN" checkout -q -b card/zzz999 develop
echo "zzz999 content" > "$MAIN/zzz999.txt"
git -C "$MAIN" add zzz999.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card zzz999: add zzz999.txt"
git -C "$MAIN" checkout -q develop

all_out="$(MARVEEN_MAIN="$MAIN" MARVEEN_LAND_DEVELOP_LOCK_FILE="$LOCK_DIR/.marveen-land-develop.lock" \
  timeout 30 bash "$LAND" --all --dry-run 2>&1)"; all_rc=$?

n=$((n + 1))
if printf '%s' "$all_out" | grep -q "agent/zalpha/work has unlanded commit"; then
  echo "  ok   --all lists an unlanded agent/*/work branch instead of landing it (B2/R4)"
else
  echo "  FAIL expected --all to list agent/zalpha/work -> rc=$all_rc: $all_out"; fail=1
fi

n=$((n + 1))
if ! git -C "$MAIN" merge-base --is-ancestor agent/zalpha/work origin/develop 2>/dev/null; then
  echo "  ok   --all did not land agent/zalpha/work (R4: the owner lands it themselves)"
else
  echo "  FAIL --all should not have landed agent/zalpha/work"; fail=1
fi

n=$((n + 1))
if printf '%s' "$all_out" | grep -q "card/zzz999 exists but card/\* branches are not swept"; then
  echo "  ok   --all lists the unlanded card/zzz999 branch (B2)"
else
  echo "  FAIL expected --all to list card/zzz999 -> rc=$all_rc: $all_out"; fail=1
fi

# The already-landed card/aaa111 (landed earlier in this file) must NOT keep showing up in --all's
# card/* notice (MikroB 16324, "a landolt card/* agakat az --all ne sorolja").
n=$((n + 1))
if ! printf '%s' "$all_out" | grep -q "card/aaa111 exists but"; then
  echo "  ok   --all does not re-list the already-landed card/aaa111 (MikroB 16324)"
else
  echo "  FAIL --all should not list an already-landed card/* branch -> $all_out"; fail=1
fi

# Cybersec2 NO-GO 28230 F6 (card a8a83d48): the shipped marveen-land.sh used to pass $merge_sha to
# record_card_landing, but $merge_sha gets REASSIGNED to the +mikrob version-bump CHILD commit
# once bump_fork_version succeeds (a one-parent commit) -- so the server's "work_sha == merge_sha's
# second parent" check had no second parent to find, and every real landing's row silently 422'd.
# None of the cases above caught this because $MAIN never had a package.json, so bump_fork_version
# always failed closed (non-fatally) and merge_sha was never reassigned. Giving $MAIN one now, for
# the FIRST time in this file, reproduces the real production shape for exactly this one case.
echo '{"name":"marveen","version":"1.0.0+mikrob.1"}' > "$MAIN/package.json"
cat > "$MAIN/package-lock.json" <<'LOCKEOF'
{
  "name": "marveen",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "name": "marveen",
      "version": "1.0.0"
    }
  }
}
LOCKEOF
git -C "$MAIN" checkout -q develop
git -C "$MAIN" add package.json package-lock.json
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "chore: add package.json for the bump fixture"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q -b card/fed00001 develop
echo "fed00001 content" > "$MAIN/fed00001.txt"
git -C "$MAIN" add fed00001.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card fed00001: add fed00001.txt"
git -C "$MAIN" checkout -q develop
SHA_FED00001="$(git -C "$MAIN" rev-parse card/fed00001)"
set_gate_line fed00001 "QA"
set_verdict fed00001 pass "$SHA_FED00001"

n=$((n + 1))
land_card fed00001 backend
if [ "$rc" = 0 ] && grep -q "LANDED card/fed00001 -> origin/develop" "$OUT_FILE" && grep -q "version bumped to" "$OUT_FILE"; then
  echo "  ok   a --card landing with a real version bump still lands and reports the bump (F6 fixture sanity)"
else
  echo "  FAIL fed00001 landing (with a real version bump) should succeed -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
git -C "$MAIN" fetch -q origin develop
TIP_FED00001="$(git -C "$MAIN" rev-parse origin/develop)"
TIP_FED00001_PARENTS="$(git -C "$MAIN" log -1 --format=%P "$TIP_FED00001" | tr ' ' '\n' | grep -c .)"
MERGE_FED00001="$(git -C "$MAIN" rev-parse "${TIP_FED00001}^1")"
MERGE_FED00001_PARENTS="$(git -C "$MAIN" log -1 --format=%P "$MERGE_FED00001" | tr ' ' '\n' | grep -c .)"
if [ "$TIP_FED00001_PARENTS" = "1" ] && [ "$MERGE_FED00001_PARENTS" = "2" ]; then
  echo "  ok   the landed tip is a one-parent bump child on top of a real two-parent merge (F6 fixture sanity)"
else
  echo "  FAIL expected tip parents=1 (bump) and tip^1 parents=2 (merge), got $TIP_FED00001_PARENTS / $MERGE_FED00001_PARENTS"
  fail=1
fi

n=$((n + 1))
if [ -f "$CAPTURE_DIR/landing-fed00001.ndjson" ] \
  && grep -q "\"merge_sha\": \"$MERGE_FED00001\"" "$CAPTURE_DIR/landing-fed00001.ndjson" \
  && ! grep -q "\"merge_sha\": \"$TIP_FED00001\"" "$CAPTURE_DIR/landing-fed00001.ndjson"; then
  echo "  ok   record_card_landing got the MERGE sha, not the version-bump child sha (F6)"
else
  echo "  FAIL record_card_landing should have been called with merge_sha=$MERGE_FED00001 (not the bump child $TIP_FED00001):"
  cat "$CAPTURE_DIR/landing-fed00001.ndjson" 2>/dev/null | sed 's/^/       /'
  fail=1
fi

# The brace-group mutation test (reverting the bare `exec {FD}>&- 2>/dev/null`, card cd3e577b B2)
# does NOT belong here any more: R4 (MikroB decision 16324) made --all never call land_one/cleanup
# at all, so the stderr-muting bug is structurally unreachable from --all now -- there is nothing
# left for that mutation to silence in THIS fixture. The mechanism itself (a bare `exec` permanently
# reassigning the whole script's stderr vs. the brace-group scoping it to one close) is tested
# directly, isolated from git/network, in marveen-land.sh's own --selftest block.

# Card 507e8167 (backend3 msg 17459): a STALE card/<id> ref -- one that happens to already be an
# ancestor of origin/develop for a completely UNRELATED reason (e.g. left over from an old card
# that reused the id, or never advanced after a re-push) -- used to satisfy the plain ancestor
# check below and get reported as "already fully landed", even though the card's own latest
# REVIEW names a sha the ref never contained. ddd444's commit (defined above, never landed because
# its verdict was FAILED) stands in for "the card's real gated commit, sitting elsewhere".
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" branch -f card/aaa999 origin/develop
printf '[{"author":"backend3","content":"REVIEW: ready\\nGate-SHA: %s"}]' "$SHA_DDD444" > "$GET_DIR/aaa999.json"
set_gate_line aaa999 "QA"

n=$((n + 1))
land_card aaa999 backend3
if [ "$rc" != 0 ] && grep -q "looks stale" "$OUT_FILE" && grep -q "$SHA_DDD444" "$OUT_FILE"; then
  echo "  ok   a stale card/aaa999 ref already-ancestor-of-develop for an unrelated reason is refused, not declared landed (507e8167)"
else
  echo "  FAIL expected a stale-ref refusal naming the REVIEW's Gate-SHA $SHA_DDD444 -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! grep -q "already fully landed" "$OUT_FILE"; then
  echo "  ok   the refusal did not fall through to the old 'already fully landed' message (507e8167)"
else
  echo "  FAIL should not have reported 'already fully landed' on a stale ref"; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-aaa999.ndjson" ]; then
  echo "  ok   the stale-ref refusal recorded NO card_landings row"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings:"
  cat "$CAPTURE_DIR/landing-aaa999.ndjson" | sed 's/^/       /'
  fail=1
fi

# CYBERSEC NO-GO 29485, round 2: three more cases, cut from the exact comment shapes measured live
# on the board (fixtures below are copied byte-for-byte in structure from comments 29254/29461 on
# 0120d19a/4f3c0287), not one hand-written shape -- the NO-GO's own point.

# V1: the REAL REVIEW shape (Gate-SHA line first, then Skills, THEN the REVIEW text -- no literal
# "REVIEW" word before the Gate-SHA line at all). The first version of this fix's own parser only
# recognised a comment whose FIRST line started with the word REVIEW and missed this shape
# entirely (NONE), which fell through to the old "already fully landed" bug unchanged.
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" branch -f card/bbb998 origin/develop
printf '[{"author":"backend","content":"Gate-SHA: %s\\nSkills: karpathy-guidelines\\n\\nREVIEW for bbb998 (stale-ref V1 fixture)."}]' \
  "$SHA_DDD444" > "$GET_DIR/bbb998.json"
set_gate_line bbb998 "QA"

n=$((n + 1))
land_card bbb998 backend3
if [ "$rc" != 0 ] && grep -q "looks stale" "$OUT_FILE" && grep -q "$SHA_DDD444" "$OUT_FILE"; then
  echo "  ok   V1: Gate-SHA-first/Skills-second REVIEW shape (no REVIEW word) is still read, stale ref refused (507e8167 round 2)"
else
  echo "  FAIL V1 expected a stale-ref refusal naming $SHA_DDD444 -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! grep -q "already fully landed" "$OUT_FILE"; then
  echo "  ok   V1: did not fall through to 'already fully landed'"
else
  echo "  FAIL V1 should not have reported 'already fully landed' on a stale ref"; fail=1
fi

# V2: a multi-commit Gate-SHA line (rule 4b: "<sha>, <sha>") where the FIRST listed sha
# (SHA_FED00001) is already an ancestor of develop for an unrelated reason, and the SECOND
# (SHA_DDD444, the card's real work) is not. The old "ANY sha is an ancestor" loop broke on the
# first token and never looked at the second -- this must now require ALL of them.
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" branch -f card/ccc996 origin/develop
printf '[{"author":"backend","content":"Gate-SHA: %s, %s\\nSkills: karpathy-guidelines\\n\\nREVIEW for ccc996 (stale-ref V2 multi-sha fixture)."}]' \
  "$SHA_FED00001" "$SHA_DDD444" > "$GET_DIR/ccc996.json"
set_gate_line ccc996 "QA"

n=$((n + 1))
land_card ccc996 backend3
if [ "$rc" != 0 ] && grep -q "looks stale" "$OUT_FILE" && grep -q "$SHA_DDD444" "$OUT_FILE"; then
  echo "  ok   V2: a multi-sha Gate-SHA line with one already-landed sha and one real unreachable sha is refused, not OR-satisfied (507e8167 round 2)"
else
  echo "  FAIL V2 expected a stale-ref refusal naming $SHA_DDD444 -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if ! grep -q "already fully landed" "$OUT_FILE"; then
  echo "  ok   V2: did not fall through to 'already fully landed'"
else
  echo "  FAIL V2 should not have reported 'already fully landed' on a stale ref"; fail=1
fi

# V3: the board is unreadable for this card (no REVIEW fixture at all -> NONE). The old code only
# acted inside the `if OK` branch, so NONE fell straight through to the plain ancestor check below
# and reported "already fully landed" with no refusal at all -- the fail-open the NO-GO measured.
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" branch -f card/eee995 origin/develop
rm -f "$GET_DIR/eee995.json"
set_gate_line eee995 "QA"

n=$((n + 1))
land_card eee995 backend3
if [ "$rc" != 0 ] && ! grep -q "already fully landed" "$OUT_FILE"; then
  echo "  ok   V3: an unreadable/no-REVIEW card refuses rather than silently reporting 'already fully landed' (507e8167 round 2)"
else
  echo "  FAIL V3 expected a refusal, not a silent pass-through -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
land_card eee995 backend3 --allow-ungated
if [ "$rc" = 0 ] && grep -q "already fully landed" "$OUT_FILE" && grep -q "TOLERATED by --allow-ungated" "$OUT_FILE"; then
  echo "  ok   V3: --allow-ungated tolerates the unreadable REVIEW and proceeds to the ordinary ancestor check"
else
  echo "  FAIL V3 with --allow-ungated should have proceeded and said so -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
# eee995's --allow-ungated run is EXPECTED to no-op ("already fully landed" never calls
# record_card_landing), same as bbb998/ccc996's refusals -- none of the three should ever post here.
if [ ! -f "$CAPTURE_DIR/landing-bbb998.ndjson" ] && [ ! -f "$CAPTURE_DIR/landing-ccc996.ndjson" ] && [ ! -f "$CAPTURE_DIR/landing-eee995.ndjson" ]; then
  echo "  ok   V1/V2/V3: no refused or tolerated-no-op landing recorded a card_landings row"
else
  echo "  FAIL a refused or no-op landing must never call POST /api/card-landings"
  fail=1
fi

# card 78339a8a R2 (Cybersec GO 30203): --allow-stacked was wired into the --card parse branch, but
# nothing above actually drives a stacked-foreign-commit scenario through --card mode end to end --
# every case above either carries no foreign commit at all, or never passes --allow-stacked. Deleting
# the two --allow-stacked parse lines in that branch left every case above green, which is exactly
# the gap. Card ids need to be real 8-hex (landing-downward-check.sh's cards_in_subject only matches
# `[0-9a-f]{8}`, unlike --card's own >=6 floor) so the stacked commit is actually RECOGNISED as
# foreign, not merely unattributed.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/ab120099 develop
echo "ab120099 content" > "$MAIN/ab120099.txt"
git -C "$MAIN" add ab120099.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ab120099: add ab120099.txt"
# A STACKED foreign commit on top -- the self-advance-onto-the-next-card shape this whole downward
# check exists for (store/landing-cherry-pick-vs-branch-merge.md), named via the conventional-commit
# scope form so cards_in_subject actually catches it.
echo "cd340077 content" > "$MAIN/cd340077.txt"
git -C "$MAIN" add cd340077.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "fix(cd340077): unrelated stacked work"
SHA_AB120099="$(git -C "$MAIN" rev-parse card/ab120099)"
set_gate_line ab120099 "QA"
set_verdict ab120099 pass "$SHA_AB120099"

n=$((n + 1))
land_card ab120099 backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- commits belonging to OTHER cards" "$OUT_FILE"; then
  echo "  ok   --card mode refuses a stacked foreign commit (cd340077) with no --allow-stacked"
else
  echo "  FAIL expected a downward-check refusal for the stacked cd340077 commit -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
land_card ab120099 backend --allow-stacked ff000099
if [ "$rc" != 0 ] && grep -q "REFUSED -- commits belonging to OTHER cards" "$OUT_FILE"; then
  echo "  ok   --card mode --allow-stacked with the WRONG id still refuses (ff000099 != cd340077)"
else
  echo "  FAIL expected a refusal when --allow-stacked names the wrong card -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

n=$((n + 1))
land_card ab120099 backend --allow-stacked cd340077
if [ "$rc" = 0 ] && grep -q "LANDED card/ab120099 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   --card mode --allow-stacked cd340077 lands past the named foreign commit (card 78339a8a R2)"
else
  echo "  FAIL expected --allow-stacked cd340077 to let ab120099 land -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'
  fail=1
fi

# Card e9e1e771: the 507e8167 stale-ref check above only runs on the "already an ancestor of
# develop" shortcut. On a genuinely NEW landing (branch not yet landed at all) nothing compares the
# branch tip against the card's latest REVIEW Gate-SHA -- a ref one commit BEHIND that Gate-SHA (the
# 0ae1166e shape: an old, still-verdicted sha that a later REVIEW superseded with a fix) lands a
# commit that was never gated as final, and a ref AHEAD of it with an un-reviewed commit lands
# ungated work. gate_verdict_check alone cannot catch the "behind" case: it only asks "is there a
# verdict for the EXACT sha about to land", and an old, still-valid-looking verdict on the superseded
# sha satisfies it.

# Scenario 1: ref BEHIND the latest REVIEW Gate-SHA.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/aaa994 develop
echo "aaa994 content" > "$MAIN/aaa994.txt"
git -C "$MAIN" add aaa994.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card aaa994: add aaa994.txt"
SHA_GGG994_OLD="$(git -C "$MAIN" rev-parse card/aaa994)"
# The "newer" commit a later REVIEW claims -- kept on its own branch so the object stays reachable,
# but never merged into card/aaa994 itself (the ref stays stale/behind).
git -C "$MAIN" checkout -q -b aaa994-newer card/aaa994
echo "aaa994 fix" > "$MAIN/aaa994-fix.txt"
git -C "$MAIN" add aaa994-fix.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card aaa994: the fix a later REVIEW claims"
SHA_GGG994_NEW="$(git -C "$MAIN" rev-parse aaa994-newer)"
git -C "$MAIN" checkout -q develop
# A QA PASS on the CURRENT (stale) tip, so gate_verdict_check alone is satisfied and cannot explain
# the refusal below -- isolating that the NEW check (card e9e1e771), not the old verdict-sha check,
# is what catches this case.
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: %s"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_GGG994_NEW" "$SHA_GGG994_OLD" > "$GET_DIR/aaa994.json"
set_gate_line aaa994 "QA"

n=$((n + 1))
land_card aaa994 backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "BEHIND" "$OUT_FILE" && grep -q "$SHA_GGG994_NEW" "$OUT_FILE"; then
  echo "  ok   a ref one commit BEHIND the latest REVIEW Gate-SHA is refused (card e9e1e771, the 0ae1166e shape)"
else
  echo "  FAIL expected a Gate-SHA-mismatch/BEHIND refusal naming $SHA_GGG994_NEW -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-aaa994.ndjson" ]; then
  echo "  ok   the behind-Gate-SHA refusal recorded NO card_landings row"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings"; fail=1
fi

# Scenario 2: ref AHEAD of the latest REVIEW Gate-SHA with a non-churn (real code) commit.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/bbb993 develop
echo "bbb993 content" > "$MAIN/bbb993.txt"
git -C "$MAIN" add bbb993.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card bbb993: add bbb993.txt"
SHA_HHH993_GATED="$(git -C "$MAIN" rev-parse card/bbb993)"
set_gate_line bbb993 "QA"
# An un-reviewed real-code commit added AFTER the REVIEW was posted -- the branch moved on, the
# REVIEW/Gate-SHA did not.
echo "bbb993 extra, never reviewed" > "$MAIN/bbb993-extra.txt"
git -C "$MAIN" add bbb993-extra.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card bbb993: unreviewed extra change"
SHA_HHH993_TIP="$(git -C "$MAIN" rev-parse card/bbb993)"
git -C "$MAIN" checkout -q develop
# A QA PASS on the CURRENT (ahead, unreviewed) tip, so gate_verdict_check alone is satisfied and
# cannot explain the refusal below -- isolating that the NEW check (card e9e1e771), not the old
# verdict-sha check, is what catches this case.
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: %s"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_HHH993_GATED" "$SHA_HHH993_TIP" > "$GET_DIR/bbb993.json"

n=$((n + 1))
land_card bbb993 backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE" && grep -q "bbb993-extra.txt" "$OUT_FILE"; then
  echo "  ok   a ref AHEAD of the latest REVIEW Gate-SHA with a non-churn commit is refused (card e9e1e771)"
else
  echo "  FAIL expected a Gate-SHA-mismatch/AHEAD refusal naming bbb993-extra.txt -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-bbb993.ndjson" ]; then
  echo "  ok   the ahead-non-churn refusal recorded NO card_landings row"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings"; fail=1
fi

# Scenario 2b (card e4f493c2 round 3, CYBERSEC NO-GO 40763 F-3 / CYBERSEC NO-GO 40774 F-1): a
# genuinely NEW landing (branch ahead of develop, not yet landed at all -- the 507e8167 stale-ref
# check above does not even run here) whose LATEST REVIEW has a Gate-SHA line that is present but
# unreadable. Before this fix, landing-review-gate-sha-parse.py printed NONE for this the same as
# "no REVIEW at all", and gate_sha_tip_check's `[ = OK ] || return 0` skipped the tip-vs-REVIEW
# comparison entirely -- a card whose newest REVIEW botched its own sha landed with no check at
# all. A QA PASS on the current tip (so gate_verdict_check alone is satisfied and cannot explain
# the refusal below) isolates that this NEW check, not the old verdict-sha check, is what fires.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/ccc991 develop
echo "ccc991 content" > "$MAIN/ccc991.txt"
git -C "$MAIN" add ccc991.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ccc991: add ccc991.txt"
SHA_CCC991_TIP="$(git -C "$MAIN" rev-parse card/ccc991)"
git -C "$MAIN" checkout -q develop
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: see the branch, nothing to paste here"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_CCC991_TIP" > "$GET_DIR/ccc991.json"
set_gate_line ccc991 "QA"

n=$((n + 1))
land_card ccc991 backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- card ccc991's latest REVIEW has a Gate-SHA line" "$OUT_FILE"; then
  echo "  ok   a new landing whose latest REVIEW has an unreadable Gate-SHA line refuses, not a silent skip (card e4f493c2 round 3)"
else
  echo "  FAIL expected an unreadable-Gate-SHA refusal -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

n=$((n + 1))
if [ ! -f "$CAPTURE_DIR/landing-ccc991.ndjson" ]; then
  echo "  ok   the unreadable-Gate-SHA refusal recorded NO card_landings row"
else
  echo "  FAIL a refused landing must never call POST /api/card-landings"; fail=1
fi

n=$((n + 1))
land_card ccc991 backend --allow-ungated
if [ "$rc" = 0 ] && grep -q "LANDED card/ccc991 -> origin/develop" "$OUT_FILE" && grep -q "TOLERATED by --allow-ungated" "$OUT_FILE"; then
  echo "  ok   --allow-ungated tolerates the unreadable Gate-SHA line and lands anyway (card e4f493c2 round 3)"
else
  echo "  FAIL --allow-ungated should have let ccc991 land -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 3: tip == Gate-SHA (the ordinary case), and tip == Gate-SHA + a DECISIONS.md-only commit
# (per-landing churn gate-closure-check.py already accepts) -- both must PROCEED, not refuse.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/ccc992 develop
echo "ccc992 content" > "$MAIN/ccc992.txt"
git -C "$MAIN" add ccc992.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ccc992: add ccc992.txt"
SHA_III992_GATED="$(git -C "$MAIN" rev-parse card/ccc992)"
echo "## 2026-11-22 -- ccc992 decision" >> "$MAIN/DECISIONS.md"
git -C "$MAIN" add DECISIONS.md
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "docs(DECISIONS): record ccc992 decision"
SHA_III992_TIP="$(git -C "$MAIN" rev-parse card/ccc992)"
git -C "$MAIN" checkout -q develop
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: %s"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_III992_GATED" "$SHA_III992_TIP" > "$GET_DIR/ccc992.json"
set_gate_line ccc992 "QA"

n=$((n + 1))
land_card ccc992 backend
if [ "$rc" = 0 ] && grep -q "LANDED card/ccc992 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   a ref AHEAD of the latest REVIEW Gate-SHA by a DECISIONS.md-only commit still lands (card e9e1e771)"
else
  echo "  FAIL expected ccc992 to land past the churn-only commit -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Card 35f67e7d: the e9e1e771 check above compared work_sha against the REVIEW's Gate-SHA by raw
# string equality -- a SHORT sha naming the exact same commit as the tip failed that compare and
# was misread by the ancestry fallback as "tip BEHIND", a false REFUSED (hit live landing both
# cf678d23 and 7c2f9564 in production). Scenarios 4-6 pin the fix: both sides are resolved to full
# commit shas before comparing, and an unresolvable prefix refuses explicitly instead of silently
# passing the compare (empty string != empty string would never trigger, so an unresolvable Gate-
# SHA needs its own check, not just "happens to differ").

# Scenario 4: REVIEW cites a SHORT, unique prefix of the tip -- must land (same commit, not BEHIND).
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/ddd990 develop
echo "ddd990 content" > "$MAIN/ddd990.txt"
git -C "$MAIN" add ddd990.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card ddd990: add ddd990.txt"
SHA_DDD990_FULL="$(git -C "$MAIN" rev-parse card/ddd990)"
SHA_DDD990_SHORT="$(git -C "$MAIN" rev-parse --short=10 card/ddd990)"
git -C "$MAIN" checkout -q develop
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: %s"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_DDD990_SHORT" "$SHA_DDD990_FULL" > "$GET_DIR/ddd990.json"
set_gate_line ddd990 "QA"

n=$((n + 1))
land_card ddd990 backend
if [ "$rc" = 0 ] && grep -q "LANDED card/ddd990 -> origin/develop" "$OUT_FILE"; then
  echo "  ok   a REVIEW citing a short, unique prefix of the tip lands (card 35f67e7d)"
else
  echo "  FAIL expected ddd990 to land despite a short Gate-SHA -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 5: REVIEW cites a short prefix that resolves to a REAL but UNRELATED commit (develop's
# own base, not an ancestor either way of this card's branch) -- must refuse as a mismatch, same
# as the full-sha "unrelated" case already covered by gate_verdict_check's sibling checks above.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/eee989 develop
echo "eee989 content" > "$MAIN/eee989.txt"
git -C "$MAIN" add eee989.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card eee989: add eee989.txt"
SHA_EEE989_FULL="$(git -C "$MAIN" rev-parse card/eee989)"
SHA_BASE_SHORT="$(git -C "$MAIN" rev-parse --short=10 develop)"
git -C "$MAIN" checkout -q develop
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: %s"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_BASE_SHORT" "$SHA_EEE989_FULL" > "$GET_DIR/eee989.json"
set_gate_line eee989 "QA"

n=$((n + 1))
land_card eee989 backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE"; then
  echo "  ok   a short prefix resolving to an unrelated real commit is refused, not silently landed (card 35f67e7d)"
else
  echo "  FAIL expected eee989 to refuse on an unrelated short Gate-SHA -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 6: REVIEW cites a Gate-SHA that does not resolve to ANY commit (unknown prefix; the same
# code path also covers a genuinely ambiguous prefix, since git rev-parse --verify's stdout is
# empty on either failure) -- must refuse explicitly, naming the problem, never silently treated as
# "no mismatch found".
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/fff988 develop
echo "fff988 content" > "$MAIN/fff988.txt"
git -C "$MAIN" add fff988.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card fff988: add fff988.txt"
SHA_FFF988_FULL="$(git -C "$MAIN" rev-parse card/fff988)"
git -C "$MAIN" checkout -q develop
printf '[{"author":"backend","content":"REVIEW: ready\\nGate-SHA: deadbeef00"},{"author":"qa","content":"QA PASS\\nGate-SHA: %s"}]' \
  "$SHA_FFF988_FULL" > "$GET_DIR/fff988.json"
set_gate_line fff988 "QA"

n=$((n + 1))
land_card fff988 backend
if [ "$rc" != 0 ] && grep -q "REFUSED" "$OUT_FILE" && grep -q "does not resolve to a commit" "$OUT_FILE" && grep -q "deadbeef00" "$OUT_FILE"; then
  echo "  ok   an unresolvable Gate-SHA prefix is refused with its own named message (card 35f67e7d)"
else
  echo "  FAIL expected fff988 to refuse naming the unresolvable prefix -> rc=$rc:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 7 (card 2d27b27b, F-N1 pin): --card <id> with a card id whose branch was NEVER
# created at all must return a distinct rc (6, not 0) and the inter-agent notice must say
# NOTHING-TO-LAND, never LANDED -- the real false-positive fullstack hit live twice (msg
# 24070/24150). card_landings must stay empty for it (nothing was ever pushed).
rm -f "$CAPTURE_DIR/messages.ndjson"
n=$((n + 1))
land_card deadbeef01 backend
msgs="$(cat "$CAPTURE_DIR/messages.ndjson" 2>/dev/null || true)"
if [ "$rc" = 6 ] \
  && printf '%s' "$msgs" | grep -q 'NOTHING-TO-LAND (exit 6)' \
  && ! printf '%s' "$msgs" | grep -q 'LANDED (exit' \
  && [ ! -f "$CAPTURE_DIR/landing-deadbeef01.ndjson" ]; then
  echo "  ok   --card with no such branch: rc=6, notice says NOTHING-TO-LAND, never LANDED, no card_landings row (card 2d27b27b)"
else
  echo "  FAIL expected --card deadbeef01 to report NOTHING-TO-LAND, rc=6, no card_landings row -> rc=$rc msgs=[$msgs]:"; tail -15 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# --- card b20d2062: --allow-carry-forward ------------------------------------------------------
# Scenario 7 (criterion 2): a conflict-free develop-drift merge that never touches the card's own
# file -- the exact shape of 5 real incidents (e2425f05, 11c6cab4, 1c8f6d25, 0c03aa06, f3343af0).
# With --allow-carry-forward, this must land WITHOUT a fresh re-gate, and post a CARRY-FORWARD
# comment authored "marveen-land".
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2001d develop
echo "b2001d content" > "$MAIN/b2001d.txt"
git -C "$MAIN" add b2001d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2001d: add b2001d.txt"
SHA_B2001D_OLD="$(git -C "$MAIN" rev-parse card/b2001d)"
git -C "$MAIN" checkout -q develop
echo "other work landed" > "$MAIN/drift-b2001d.txt"
git -C "$MAIN" add drift-b2001d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2001d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2001d "$SHA_B2001D_OLD" pass
set_gate_line b2001d "QA"

n=$((n + 1))
land_card b2001d backend --allow-carry-forward
if [ "$rc" = 0 ] && grep -q "LANDED card/b2001d" "$OUT_FILE" \
  && [ -f "$CAPTURE_DIR/b2001d.ndjson" ] \
  && grep -q '"author": "marveen-land"' "$CAPTURE_DIR/b2001d.ndjson" \
  && grep -q "CARRY-FORWARD" "$CAPTURE_DIR/b2001d.ndjson"; then
  echo "  ok   --allow-carry-forward lands a conflict-free develop-drift merge without a fresh re-gate, posts a marveen-land CARRY-FORWARD comment (card b20d2062)"
else
  echo "  FAIL expected b2001d to carry-forward and land -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'
  echo "       capture: $(cat "$CAPTURE_DIR/b2001d.ndjson" 2>/dev/null)"; fail=1
fi

# Scenario 8 (criterion 1): the IDENTICAL drift-merge shape, but WITHOUT the flag -- must refuse
# exactly as it always has. Pins "flag off = today's behavior, unchanged".
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2002d develop
echo "b2002d content" > "$MAIN/b2002d.txt"
git -C "$MAIN" add b2002d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2002d: add b2002d.txt"
SHA_B2002D_OLD="$(git -C "$MAIN" rev-parse card/b2002d)"
git -C "$MAIN" checkout -q develop
echo "even more unrelated work" > "$MAIN/drift-b2002d.txt"
git -C "$MAIN" add drift-b2002d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: more unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2002d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2002d "$SHA_B2002D_OLD" pass
set_gate_line b2002d "QA"

n=$((n + 1))
land_card b2002d backend
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE"; then
  echo "  ok   flag OFF: the SAME conflict-free drift merge is still refused exactly as before this card (criterion 1)"
else
  echo "  FAIL expected b2002d to refuse without --allow-carry-forward -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 9 (criterion 3a): an AUTHORED (non-merge) commit hides in the range after the drift
# merge -- must still refuse even WITH the flag.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2003d develop
echo "b2003d content" > "$MAIN/b2003d.txt"
git -C "$MAIN" add b2003d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2003d: add b2003d.txt"
SHA_B2003D_OLD="$(git -C "$MAIN" rev-parse card/b2003d)"
git -C "$MAIN" checkout -q develop
echo "yet more unrelated work" > "$MAIN/drift-b2003d.txt"
git -C "$MAIN" add drift-b2003d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: yet more unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2003d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
echo "sneaky, never-reviewed change" > "$MAIN/b2003d-extra.txt"
git -C "$MAIN" add b2003d-extra.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2003d: unreviewed extra change (authored, not a merge)"
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2003d "$SHA_B2003D_OLD" pass
set_gate_line b2003d "QA"

n=$((n + 1))
land_card b2003d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE"; then
  echo "  ok   an authored (non-merge) commit in range is NOT carried forward even with the flag (criterion 3)"
else
  echo "  FAIL expected b2003d to refuse despite --allow-carry-forward -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 10 (criterion 3b): a REAL merge conflict (both sides touch the same line), forcing a
# hand resolution -- non-empty --remerge-diff. Must still refuse even WITH the flag.
git -C "$MAIN" checkout -q develop
echo "shared line original" > "$MAIN/shared-b2004d.txt"
git -C "$MAIN" add shared-b2004d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "seed shared-b2004d.txt"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q -b card/b2004d develop
echo "b2004d content" > "$MAIN/b2004d.txt"
git -C "$MAIN" add b2004d.txt
echo "shared line CARD version" > "$MAIN/shared-b2004d.txt"
git -C "$MAIN" add shared-b2004d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2004d: add own file + touch the shared line"
SHA_B2004D_OLD="$(git -C "$MAIN" rev-parse card/b2004d)"

git -C "$MAIN" checkout -q develop
echo "shared line DEVELOP version" > "$MAIN/shared-b2004d.txt"
git -C "$MAIN" add shared-b2004d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "develop: touch the same shared line differently"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q card/b2004d
git -C "$MAIN" fetch -q origin develop
if git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop; then
  echo "  FAIL setup error: expected a real conflict on shared-b2004d.txt, merge succeeded cleanly"; fail=1
else
  echo "resolved by hand" > "$MAIN/shared-b2004d.txt"
  git -C "$MAIN" add shared-b2004d.txt
  git -C "$MAIN" -c user.email=s@s -c user.name=s commit -q --no-edit
fi
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2004d "$SHA_B2004D_OLD" pass
set_gate_line b2004d "QA"

n=$((n + 1))
land_card b2004d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE"; then
  echo "  ok   a hand-resolved conflict (non-empty --remerge-diff) is NOT carried forward even with the flag (criterion 3)"
else
  echo "  FAIL expected b2004d to refuse despite --allow-carry-forward -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 11 (criterion 3c): a CLEAN auto-merge (no conflict, empty --remerge-diff) that still
# changes the card's own file -- develop independently edits a DIFFERENT line of the SAME file the
# card owns, so git auto-merges without a hitch, but the owned file is no longer byte-identical.
# Must still refuse: checks 1+2 passing is not enough on its own.
git -C "$MAIN" checkout -q develop
printf 'line1\nline2\nline3\n' > "$MAIN/b2005d-owned.txt"
git -C "$MAIN" add b2005d-owned.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "seed b2005d-owned.txt"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q -b card/b2005d develop
sed -i 's/line1/line1-CARD/' "$MAIN/b2005d-owned.txt"
git -C "$MAIN" add b2005d-owned.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2005d: edit line1 of its own file"
SHA_B2005D_OLD="$(git -C "$MAIN" rev-parse card/b2005d)"

git -C "$MAIN" checkout -q develop
sed -i 's/line3/line3-DEVELOP/' "$MAIN/b2005d-owned.txt"
git -C "$MAIN" add b2005d-owned.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "develop: edit line3 of the same file (non-overlapping)"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q card/b2005d
git -C "$MAIN" fetch -q origin develop
if ! git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop; then
  echo "  FAIL setup error: expected a CLEAN auto-merge on b2005d-owned.txt (non-overlapping lines)"; fail=1
  git -C "$MAIN" merge --abort 2>/dev/null
fi
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2005d "$SHA_B2005D_OLD" pass
set_gate_line b2005d "QA"

n=$((n + 1))
land_card b2005d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE"; then
  echo "  ok   a clean auto-merge that still changes the card's OWN file is NOT carried forward (merge-only + empty remerge-diff alone is not enough, card b20d2062)"
else
  echo "  FAIL expected b2005d to refuse despite --allow-carry-forward -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 9 (Cybered NO-GO 38261 F-1 / Cybersec NO-GO 38262 HIGH-1, same finding, both blocking):
# a CLEAN merge of a side branch that was NEVER on origin/develop must NOT carry forward, even
# though its remerge-diff is empty (a clean merge of ANYTHING has an empty remerge-diff) and it
# never touches the card's own file. This is the exact backdoor shape both gates demonstrated
# landing before the fix (second parent not reachable from origin/develop).
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2006d develop
echo "b2006d content" > "$MAIN/b2006d.txt"
git -C "$MAIN" add b2006d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2006d: add b2006d.txt"
SHA_B2006D_OLD="$(git -C "$MAIN" rev-parse card/b2006d)"
git -C "$MAIN" checkout -q develop

git -C "$MAIN" checkout -q -b evil-b2006d develop
echo "BACKDOOR" >> "$MAIN/notes-b2006d.txt"
git -C "$MAIN" add notes-b2006d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "unreviewed side branch, never pushed to origin"
git -C "$MAIN" checkout -q card/b2006d
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit evil-b2006d
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2006d "$SHA_B2006D_OLD" pass
set_gate_line b2006d "QA"

n=$((n + 1))
land_card b2006d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" \
  && ! git --git-dir="$ORIGIN" cat-file -e develop:notes-b2006d.txt 2>/dev/null; then
  echo "  ok   a clean merge of a side branch never on origin/develop is NOT carried forward, even though its remerge-diff is empty and it never touches the card's own file (Cybered 38261 F-1 / Cybersec 38262 HIGH-1)"
else
  echo "  FAIL expected b2006d to refuse (unreviewed second parent) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 10 (Cybersec NO-GO 38262 MEDIUM-2 pin): the b2005d shape (clean auto-merge that still
# changes the card's OWN file) with a NON-ASCII owned filename. Without core.quotepath=false, git
# prints the owned path as a quoted C-string literal, which then matches nothing as a pathspec --
# a silent fail-open on exactly the files this function exists to compare. Must still refuse.
git -C "$MAIN" checkout -q develop
printf 'line1\nline2\nline3\n' > "$MAIN/café-b2007d.sh"
git -C "$MAIN" add café-b2007d.sh
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "seed café-b2007d.sh"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q -b card/b2007d develop
sed -i 's/line1/line1-CARD/' "$MAIN/café-b2007d.sh"
git -C "$MAIN" add café-b2007d.sh
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2007d: edit line1 of its own non-ASCII-named file"
SHA_B2007D_OLD="$(git -C "$MAIN" rev-parse card/b2007d)"

git -C "$MAIN" checkout -q develop
sed -i 's/line3/line3-DEVELOP/' "$MAIN/café-b2007d.sh"
git -C "$MAIN" add café-b2007d.sh
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "develop: edit line3 of café-b2007d.sh"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q card/b2007d
git -C "$MAIN" fetch -q origin develop
if ! git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop; then
  echo "  FAIL setup error: expected a CLEAN auto-merge on café-b2007d.sh (non-overlapping lines)"; fail=1
fi
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2007d "$SHA_B2007D_OLD" pass
set_gate_line b2007d "QA"

n=$((n + 1))
land_card b2007d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE" && grep -q "AHEAD" "$OUT_FILE"; then
  echo "  ok   a clean auto-merge that changes a NON-ASCII-named owned file is still refused, not silently waved through by a quoted-pathspec mismatch (Cybersec 38262 MEDIUM-2 pin, card b20d2062)"
else
  echo "  FAIL expected b2007d to refuse (non-ASCII owned file changed) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 11 (LOW-3 M1 pin, Cybersec 38262): an AUTHORED (non-merge) commit on the card's own
# first-parent line, touching ONLY a file the card does not own. remerge-diff on a non-merge
# commit is empty (measured by Cybersec), and byte-identity never looks at this file at all -- only
# the parent-count check catches it. Must still refuse.
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2008d develop
echo "b2008d content" > "$MAIN/b2008d.txt"
git -C "$MAIN" add b2008d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2008d: add b2008d.txt"
SHA_B2008D_OLD="$(git -C "$MAIN" rev-parse card/b2008d)"
echo "sneaky" > "$MAIN/unrelated-b2008d.txt"
git -C "$MAIN" add unrelated-b2008d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2008d: unreviewed non-merge commit on an unowned file"
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2008d "$SHA_B2008D_OLD" pass
set_gate_line b2008d "QA"

n=$((n + 1))
land_card b2008d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE"; then
  echo "  ok   an authored (non-merge) commit on the card's own line, touching only a NON-owned file, is still refused (LOW-3 M1 pin, card b20d2062)"
else
  echo "  FAIL expected b2008d to refuse (authored commit on unowned file) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 12 (LOW-3 M2 pin, Cybersec 38262): a hand-resolved-conflict MERGE touching ONLY a
# NON-owned (shared) file. byte-identity never looks at this file (the card's own file is
# untouched by the merge), so only the remerge-diff check catches the hand-resolved edit. Must
# still refuse.
git -C "$MAIN" checkout -q develop
echo "shared original" > "$MAIN/shared-b2009d.txt"
git -C "$MAIN" add shared-b2009d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "seed shared-b2009d.txt"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q -b card/b2009d develop
echo "b2009d content" > "$MAIN/b2009d.txt"
git -C "$MAIN" add b2009d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2009d: add own file, never touches shared-b2009d.txt"
SHA_B2009D_OLD="$(git -C "$MAIN" rev-parse card/b2009d)"

git -C "$MAIN" checkout -q develop
echo "shared line DEVELOP version" > "$MAIN/shared-b2009d.txt"
git -C "$MAIN" add shared-b2009d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "develop: edit shared-b2009d.txt"
git -C "$MAIN" push -q origin develop

git -C "$MAIN" checkout -q card/b2009d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-commit --no-ff origin/develop
echo "shared line HAND-RESOLVED" > "$MAIN/shared-b2009d.txt"
git -C "$MAIN" add shared-b2009d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -q -m "card b2009d: merge develop (hand-edited shared-b2009d.txt, never card's own file)"
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2009d "$SHA_B2009D_OLD" pass
set_gate_line b2009d "QA"

n=$((n + 1))
land_card b2009d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE"; then
  echo "  ok   a hand-resolved-conflict merge touching only a NON-owned shared file is still refused (LOW-3 M2 pin, card b20d2062)"
else
  echo "  FAIL expected b2009d to refuse (hand-resolved merge on unowned file) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 13 (LOW-3 M5 pin, Cybersec 38262): gate_sha itself introduces NO changes relative to
# develop (an empty commit) -- "the card's own file set" is then empty, nothing to compare for
# byte-identity. Must refuse ("nothing to compare"), never silently treated as "nothing changed,
# so carry forward".
git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2010d develop
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -q --allow-empty -m "card b2010d: no-op gate commit (identical tree to develop)"
SHA_B2010D_OLD="$(git -C "$MAIN" rev-parse card/b2010d)"
git -C "$MAIN" checkout -q develop
echo "other work landed" > "$MAIN/drift-b2010d.txt"
git -C "$MAIN" add drift-b2010d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2010d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2010d "$SHA_B2010D_OLD" pass
set_gate_line b2010d "QA"

n=$((n + 1))
land_card b2010d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE"; then
  echo "  ok   a gate_sha with an empty file set (no diff from develop) is not silently carried forward (LOW-3 M5 pin, card b20d2062)"
else
  echo "  FAIL expected b2010d to refuse (empty owned-file set) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 14 (Cybered NO-GO 38261 F-2 / Cybersec NO-GO 38262 MEDIUM-2, same finding): git FAILING
# on --remerge-diff (old git, missing object, a crash) must never read the same as "git proved it
# clean". A genuinely CONFLICT-FREE develop-drift merge, landed through a PATH-shadowed `git` that
# errors specifically on --remerge-diff (simulating git < 2.36 or an object-store error) -- must
# still refuse, not silently carry forward on the strength of an empty string nobody actually
# produced by comparison.
SH_B2011D="$WORK/shadow-b2011d"; mkdir -p "$SH_B2011D"
cat > "$SH_B2011D/git" <<'EOG'
#!/usr/bin/env bash
for a in "$@"; do if [ "$a" = "--remerge-diff" ]; then echo "error: unknown option \`remerge-diff'" >&2; exit 129; fi; done
exec /usr/bin/git "$@"
EOG
chmod +x "$SH_B2011D/git"

git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2011d develop
echo "b2011d content" > "$MAIN/b2011d.txt"
git -C "$MAIN" add b2011d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2011d: add b2011d.txt"
SHA_B2011D_OLD="$(git -C "$MAIN" rev-parse card/b2011d)"
git -C "$MAIN" checkout -q develop
echo "other work landed" > "$MAIN/drift-b2011d.txt"
git -C "$MAIN" add drift-b2011d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2011d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2011d "$SHA_B2011D_OLD" pass
set_gate_line b2011d "QA"

n=$((n + 1))
PATH="$SH_B2011D:$PATH" land_card b2011d backend --allow-carry-forward
if [ "$rc" != 0 ] && grep -q "REFUSED -- Gate-SHA mismatch" "$OUT_FILE"; then
  echo "  ok   a git failure on --remerge-diff refuses (fail-closed), even for an otherwise-clean drift merge (Cybered 38261 F-2 / Cybersec 38262 MEDIUM-2 pin, card b20d2062)"
else
  echo "  FAIL expected b2011d to refuse (git errored on --remerge-diff) -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'; fail=1
fi

# Scenario 15 (Cybered NO-GO 38261 F-3 pin): check-to-merge race. work_sha is resolved once, before
# the carry-forward proof; a hook fires right after `git worktree add` (between the proof and the
# merge) and advances the LOCAL card/b2012d ref with an unreviewed authored commit. The merge must
# land exactly the sha that was proven, never whatever the ref points to by the time the merge
# actually runs.
RS_B2012D="$WORK/race-b2012d"; mkdir -p "$RS_B2012D"
cat > "$RS_B2012D/git" <<'EOG'
#!/usr/bin/env bash
/usr/bin/git "$@"; rc=$?
if [ -n "${RACE_BRANCH:-}" ] && [ ! -e "$RACE_FLAG" ]; then
  for a in "$@"; do if [ "$a" = "worktree" ]; then
    case " $* " in *" add "*)
      touch "$RACE_FLAG"
      tip=$(/usr/bin/git -C "$RACE_MAIN" rev-parse "$RACE_BRANCH")
      idx=$(mktemp); GIT_INDEX_FILE=$idx /usr/bin/git -C "$RACE_MAIN" read-tree "$tip"
      blob=$(echo RACE-EVIL | /usr/bin/git -C "$RACE_MAIN" hash-object -w --stdin)
      GIT_INDEX_FILE=$idx /usr/bin/git -C "$RACE_MAIN" update-index --add --cacheinfo 100644,$blob,race-evil-b2012d.txt
      tree=$(GIT_INDEX_FILE=$idx /usr/bin/git -C "$RACE_MAIN" write-tree)
      new=$(GIT_AUTHOR_NAME=s GIT_AUTHOR_EMAIL=s@s GIT_COMMITTER_NAME=s GIT_COMMITTER_EMAIL=s@s /usr/bin/git -C "$RACE_MAIN" commit-tree "$tree" -p "$tip" -m "card: unreviewed late commit")
      /usr/bin/git -C "$RACE_MAIN" update-ref "refs/heads/$RACE_BRANCH" "$new" "$tip"
    ;; esac
  fi; done
fi
exit $rc
EOG
chmod +x "$RS_B2012D/git"

git -C "$MAIN" checkout -q develop
git -C "$MAIN" checkout -q -b card/b2012d develop
echo "b2012d content" > "$MAIN/b2012d.txt"
git -C "$MAIN" add b2012d.txt
git -C "$MAIN" -c user.email=s@s -c user.name=s commit -qm "card b2012d: add b2012d.txt"
SHA_B2012D_OLD="$(git -C "$MAIN" rev-parse card/b2012d)"
git -C "$MAIN" checkout -q develop
echo "other work landed" > "$MAIN/drift-b2012d.txt"
git -C "$MAIN" add drift-b2012d.txt
git -C "$MAIN" -c user.email=o@o -c user.name=o commit -qm "another card: unrelated develop work"
git -C "$MAIN" push -q origin develop
git -C "$MAIN" checkout -q card/b2012d
git -C "$MAIN" fetch -q origin develop
git -C "$MAIN" -c user.email=s@s -c user.name=s merge -q --no-edit origin/develop
git -C "$MAIN" checkout -q develop

set_review_and_verdict b2012d "$SHA_B2012D_OLD" pass
set_gate_line b2012d "QA"

n=$((n + 1))
RACE_BRANCH=card/b2012d RACE_MAIN="$MAIN" RACE_FLAG="$WORK/race-b2012d.flag" PATH="$RS_B2012D:$PATH" \
  land_card b2012d backend --allow-carry-forward
if [ "$rc" = 0 ] && grep -q "LANDED card/b2012d" "$OUT_FILE" \
  && ! git --git-dir="$ORIGIN" cat-file -e develop:race-evil-b2012d.txt 2>/dev/null; then
  echo "  ok   a ref advanced between the carry-forward proof and the merge never reaches origin/develop -- the merge lands the pinned work_sha, not a re-read ref (Cybered 38261 F-3 pin, card b20d2062)"
else
  echo "  FAIL expected b2012d to land cleanly WITHOUT the race payload -> rc=$rc:"; tail -20 "$OUT_FILE" | sed 's/^/       /'
  echo "       race-evil-b2012d.txt on origin/develop: $(git --git-dir="$ORIGIN" cat-file -e develop:race-evil-b2012d.txt 2>/dev/null && echo YES || echo no)"; fail=1
fi

rm -rf "$WORK"

echo ""
echo "selftest: $n case(s), $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
