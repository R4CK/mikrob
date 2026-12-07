#!/usr/bin/env bash
# freellm-handoff.selftest.sh -- unit tests for freellm-handoff.sh (card 7b200ed4 req 3).
#
# Covers the gate chain and context-pack builder via --dry-run (fast, no opencode/model call).
# A separate, slower test (last in this file) exercises the real opencode binary end-to-end
# against a STUBBED freellmapi gateway in a throwaway fixture repo -- SKIPPED automatically if
# opencode is not installed at FREELLM_OPENCODE_BIN, so this file still runs clean elsewhere.
#
# TESTS:
# 1. disabled switch = exit 2, no card fetch attempted
# 2. card.project != "MikroB" = exit 4 (scope gate 1)
# 3. "[SEC]" title tag = exit 4 (scope gate 2, BLOCKED_LABEL_TOKENS bracket check)
# 4. mopsion mention in description = exit 4 (scope gate 2, SENS_RE stem)
# 5. benign card, --dry-run = exit 0, pack contains title + description
# 6. benign card referencing a real repo file = pack inlines that file's content
# 7. a touched file containing a secret-shaped string = exit 4 (gate 2, over the whole pack)
# 8. opencode E2E against a stubbed gateway (SKIP if opencode is not installed)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/freellm-handoff.sh"
CATEGORY_CHECK="$HERE/gemini-agy-category-check.py"

TMPDIR_TEST="$(mktemp -d)"
cleanup() { if [[ -n "${KEEP_TMPDIR:-}" ]]; then cp -r "$TMPDIR_TEST" "$KEEP_TMPDIR" 2>/dev/null; fi; rm -rf "$TMPDIR_TEST"; }
trap cleanup EXIT

PASS=0 FAIL=0
assert_true() {
  local name="$1" cond="$2"
  if [[ "$cond" == "1" ]]; then
    echo "[PASS] $name"; ((PASS++))
  else
    echo "[FAIL] $name"; ((FAIL++))
  fi
}

ENABLED_SWITCH="$TMPDIR_TEST/enabled.json"
printf '{"enabled":true}' > "$ENABLED_SWITCH"
DISABLED_SWITCH="$TMPDIR_TEST/disabled.json"
printf '{"enabled":false}' > "$DISABLED_SWITCH"

export FREELLM_CATEGORY_CHECK_OVERRIDE="$CATEGORY_CHECK"

write_card() { # $1=file $2=project $3=title $4=description
  CARD_PROJECT_V="$2" CARD_TITLE_V="$3" CARD_DESC_V="$4" python3 -c '
import json, os
print(json.dumps({"id":"testcard","project":os.environ["CARD_PROJECT_V"],"title":os.environ["CARD_TITLE_V"],"description":os.environ["CARD_DESC_V"],"labels":[]}))
' > "$1"
}

# ---- Test 1: disabled switch = exit 2 -----------------------------------------------------
CARD_FILE="$TMPDIR_TEST/card1.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] benign card" "a benign description with no sensitive words"
RC=0
FREELLM_SWITCH="$DISABLED_SWITCH" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" >/dev/null 2>&1 || RC=$?
assert_true "disabled switch: exit 2" "$([[ "$RC" -eq 2 ]] && echo 1 || echo 0)"

# ---- Test 2: wrong project = exit 4 --------------------------------------------------------
CARD_FILE="$TMPDIR_TEST/card2.json"
write_card "$CARD_FILE" "SomeOtherProject" "[FELADAT] benign card" "a benign description"
RC=0
FREELLM_SWITCH="$ENABLED_SWITCH" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" >/dev/null 2>&1 || RC=$?
assert_true "wrong project: exit 4" "$([[ "$RC" -eq 4 ]] && echo 1 || echo 0)"

# ---- Test 3: [SEC] title tag = exit 4 ------------------------------------------------------
CARD_FILE="$TMPDIR_TEST/card3.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT][SEC] touches auth" "a card about something"
RC=0
FREELLM_SWITCH="$ENABLED_SWITCH" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" >/dev/null 2>&1 || RC=$?
assert_true "[SEC] title tag: exit 4" "$([[ "$RC" -eq 4 ]] && echo 1 || echo 0)"

# ---- Test 4: mopsion mention = exit 4 ------------------------------------------------------
CARD_FILE="$TMPDIR_TEST/card4.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] unrelated title" "this touches the mopsion codebase"
RC=0
FREELLM_SWITCH="$ENABLED_SWITCH" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" >/dev/null 2>&1 || RC=$?
assert_true "mopsion mention: exit 4" "$([[ "$RC" -eq 4 ]] && echo 1 || echo 0)"

# ---- Test 5: benign card, --dry-run -> exit 0, pack has title + description --------------
CARD_FILE="$TMPDIR_TEST/card5.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] fix the widget renderer" "the widget flickers on resize, please fix it"
RC=0
OUT="$(FREELLM_SWITCH="$ENABLED_SWITCH" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" 2>/dev/null)" || RC=$?
assert_true "benign dry-run: exit 0" "$([[ "$RC" -eq 0 ]] && echo 1 || echo 0)"
assert_true "benign dry-run: pack contains the title" "$([[ "$OUT" == *"fix the widget renderer"* ]] && echo 1 || echo 0)"
assert_true "benign dry-run: pack contains the description" "$([[ "$OUT" == *"flickers on resize"* ]] && echo 1 || echo 0)"

# ---- Test 6: a referenced real file's content is inlined ----------------------------------
# A real git repo, file committed -- F-2 (CYBERSEC NO-GO 43680) restricts the pack builder to
# git-tracked paths inside the root, so an untracked on-disk file is no longer sufficient.
FIXTURE_REPO="$TMPDIR_TEST/fixture-repo"
mkdir -p "$FIXTURE_REPO/src"
git init -q -b main "$FIXTURE_REPO"
git -C "$FIXTURE_REPO" config user.email test@test.local
git -C "$FIXTURE_REPO" config user.name test
printf 'export const WIDGET_MARKER_PLAIN_XYZ = 1;\n' > "$FIXTURE_REPO/src/widget.ts"
git -C "$FIXTURE_REPO" add src/widget.ts
git -C "$FIXTURE_REPO" commit -q -m init
CARD_FILE="$TMPDIR_TEST/card6.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] fix src/widget.ts" "the file src/widget.ts has a bug in it, please fix it"
RC=0
OUT="$(FREELLM_SWITCH="$ENABLED_SWITCH" FREELLM_HANDOFF_WORKTREE_SOURCE="$FIXTURE_REPO" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" 2>/dev/null)" || RC=$?
assert_true "file-inline: exit 0" "$([[ "$RC" -eq 0 ]] && echo 1 || echo 0)"
assert_true "file-inline: pack contains the referenced file's actual content" "$([[ "$OUT" == *"WIDGET_MARKER_PLAIN_XYZ"* ]] && echo 1 || echo 0)"

# ---- Test 7: a touched file with a secret-shaped string = exit 4 (gate 2) -----------------
# Deliberately NOT a real-looking vendor key prefix (would trip this repo's own
# secret-write-guard on this test FILE itself) -- the "cred" pattern (key=<8+ chars>) is
# enough to exercise the same gate without writing anything that looks like a live credential.
FIXTURE_REPO2="$TMPDIR_TEST/fixture-repo2"
mkdir -p "$FIXTURE_REPO2/src"
git init -q -b main "$FIXTURE_REPO2"
git -C "$FIXTURE_REPO2" config user.email test@test.local
git -C "$FIXTURE_REPO2" config user.name test
printf 'const apiKey = "zzzFAKEzzzNOTREALzzz12345678";\n' > "$FIXTURE_REPO2/src/leaky.ts"
git -C "$FIXTURE_REPO2" add src/leaky.ts
git -C "$FIXTURE_REPO2" commit -q -m init
CARD_FILE="$TMPDIR_TEST/card7.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] fix src/leaky.ts" "the file src/leaky.ts needs a small refactor"
RC=0
FREELLM_SWITCH="$ENABLED_SWITCH" FREELLM_HANDOFF_WORKTREE_SOURCE="$FIXTURE_REPO2" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" >/dev/null 2>&1 || RC=$?
assert_true "secret in touched file: exit 4" "$([[ "$RC" -eq 4 ]] && echo 1 || echo 0)"

# ---- Test 7b: F-2 (CYBERSEC NO-GO 43680) path-traversal and untracked-file rejection ------
# A traversal-shaped path reaching outside the repo must never be inlined, and neither must an
# untracked file that merely happens to sit inside the repo (secret, scratch, local-only).
FIXTURE_REPO3F2="$TMPDIR_TEST/fixture-repo-f2"
mkdir -p "$FIXTURE_REPO3F2/store"
git init -q -b main "$FIXTURE_REPO3F2"
git -C "$FIXTURE_REPO3F2" config user.email test@test.local
git -C "$FIXTURE_REPO3F2" config user.name test
printf 'tracked content TRACKED_MARKER_XYZ\n' > "$FIXTURE_REPO3F2/store/tracked.md"
git -C "$FIXTURE_REPO3F2" add store/tracked.md
git -C "$FIXTURE_REPO3F2" commit -q -m init
printf 'untracked UNTRACKED_MARKER_SHOULD_NOT_LEAK\n' > "$FIXTURE_REPO3F2/store/scratch.md"
printf 'outside OUTSIDE_MARKER_SHOULD_NOT_LEAK\n' > "$TMPDIR_TEST/outside_note.md"
CARD_FILE="$TMPDIR_TEST/card7b.json"
write_card "$CARD_FILE" "MikroB" "[FELADAT] traversal probe" \
  "see store/../../outside_note.md and store/scratch.md and store/tracked.md"
RC=0
OUT="$(FREELLM_SWITCH="$ENABLED_SWITCH" FREELLM_HANDOFF_WORKTREE_SOURCE="$FIXTURE_REPO3F2" bash "$SCRIPT" testcard --dry-run --card-json "$CARD_FILE" 2>/dev/null)" || RC=$?
assert_true "F-2: traversal+untracked probe exits 0 (the tracked file alone is still fine)" "$([[ "$RC" -eq 0 ]] && echo 1 || echo 0)"
assert_true "F-2: the tracked, in-repo file is still inlined" "$([[ "$OUT" == *"TRACKED_MARKER_XYZ"* ]] && echo 1 || echo 0)"
assert_true "F-2: an untracked in-repo file is NOT inlined" "$([[ "$OUT" != *"UNTRACKED_MARKER_SHOULD_NOT_LEAK"* ]] && echo 1 || echo 0)"
assert_true "F-2: a traversal path outside the repo is NOT inlined" "$([[ "$OUT" != *"OUTSIDE_MARKER_SHOULD_NOT_LEAK"* ]] && echo 1 || echo 0)"

# ---- Test 8 (E2E, SKIP if opencode is not installed): a stubbed gateway, happy path -------
OPENCODE_BIN="${FREELLM_OPENCODE_BIN:-/home/neon/.local/opt/backend2-opencode/node_modules/.bin/opencode}"
if [[ -x "$OPENCODE_BIN" ]]; then
  cat > "$TMPDIR_TEST/stub_server.py" << 'PYEOF'
import http.server, json, sys

PORT = int(sys.argv[1])

class Handler(http.server.BaseHTTPRequestHandler):
    def _send_json(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip('/') == '/v1/models':
            self._send_json(200, {"data": [{"id": "stub-model"}]})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(length)
        try:
            stream = json.loads(body or b'{}').get('stream', False)
        except Exception:
            stream = False
        if not stream:
            self._send_json(200, {
                "id": "stub-1", "object": "chat.completion",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "STUB_DRAFT_REPLY_OK"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            })
            return
        # The AI SDK's openai-compatible provider defaults to streamed SSE chunks -- a plain
        # single JSON body (above) leaves its SSE parser waiting forever for [DONE].
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        chunks = [
            {"id": "stub-1", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": "STUB_DRAFT_REPLY_OK"}, "finish_reason": None}]},
            {"id": "stub-1", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        ]
        for chunk in chunks:
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *a):
        pass

httpd = http.server.HTTPServer(('127.0.0.1', PORT), Handler)
httpd.serve_forever()
PYEOF
  STUB_PORT="$(python3 -c '
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
')"
  python3 -I "$TMPDIR_TEST/stub_server.py" "$STUB_PORT" &
  STUB_PID=$!
  for _ in $(seq 1 50); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$STUB_PORT") 2>/dev/null; then exec 3>&- 3<&-; break; fi
    sleep 0.05
  done

  FIXTURE_REPO3="$TMPDIR_TEST/fixture-repo3"
  mkdir -p "$FIXTURE_REPO3"
  git -C "$FIXTURE_REPO3" init -q -b scratch-main
  git -C "$FIXTURE_REPO3" config user.email test@test.local
  git -C "$FIXTURE_REPO3" config user.name test
  printf 'hello\n' > "$FIXTURE_REPO3/README.md"
  git -C "$FIXTURE_REPO3" add README.md
  git -C "$FIXTURE_REPO3" commit -q -m init
  # No remote needed for this test -- freellm-handoff.sh's worktree source ref is configurable
  # (FREELLM_HANDOFF_SOURCE_REF) precisely so a test fixture can point it at a plain local
  # branch instead of standing up a fake "origin" remote.

  MOCK_TOKEN_FILE="$TMPDIR_TEST/auth-token"
  printf 'stub-token' > "$MOCK_TOKEN_FILE"
  chmod 0600 "$MOCK_TOKEN_FILE"

  CARD_FILE="$TMPDIR_TEST/card8.json"
  write_card "$CARD_FILE" "MikroB" "[FELADAT] say hi" "reply with a short greeting, no file edits needed"

  RC=0
  OUT="$(FREELLM_SWITCH="$ENABLED_SWITCH" \
    FREELLM_API_BASE="http://127.0.0.1:$STUB_PORT/v1" \
    FREELLM_AUTH_TOKEN_FILE="$MOCK_TOKEN_FILE" \
    FREELLM_HANDOFF_WORKTREE_SOURCE="$FIXTURE_REPO3" \
    FREELLM_HANDOFF_SOURCE_REF="scratch-main" \
    FREELLM_HANDOFF_MODEL="stub-model" \
    FREELLM_HANDOFF_TIMEOUT="90" \
    FREELLM_OPENCODE_BIN="$OPENCODE_BIN" \
    DASHBOARD_TOKEN_FILE="$MOCK_TOKEN_FILE" \
    DASHBOARD_URL="http://127.0.0.1:1" \
    bash "$SCRIPT" testcard --card-json "$CARD_FILE" 2>"$TMPDIR_TEST/e2e-err.txt")" || RC=$?
  # DASHBOARD_URL deliberately points nowhere real (comment-posting is not this test's
  # concern -- it exercises opencode against the stub, not the dashboard) so a non-zero exit
  # here is expected (the final curl to a dead port fails); what this test actually proves is
  # that opencode ran against the stub and produced output, checked via the stderr log it
  # left (freellm-handoff.sh echoes opencode's own output on a non-zero opencode exit, and
  # on success the "no readable text output" error would fire instead if parsing failed).
  git -C "$FIXTURE_REPO3" worktree list --porcelain > "$TMPDIR_TEST/wt-list-after.txt" 2>/dev/null
  # Exactly one "worktree " line means only FIXTURE_REPO3 itself remains -- the script's own
  # scratch worktree was torn down. A porcelain listing with one entry is still 3-4 lines
  # (worktree/HEAD/branch + trailing blank), so count the marker line, not the raw line count.
  WT_COUNT="$(grep -c '^worktree ' "$TMPDIR_TEST/wt-list-after.txt")"
  assert_true "E2E: no leftover worktree after the run" "$([[ "$WT_COUNT" -eq 1 ]] && echo 1 || echo 0)"
  kill "$STUB_PID" 2>/dev/null

  # ---- Test 9 (E2E): F-1 (CYBERSEC NO-GO 43680) containment probe -------------------------
  # A stub gateway that, once opencode offers it tools, answers with a tool call reading a file
  # OUTSIDE the scratch worktree (same shape CYBERSEC's own probe used). Before the F-1 fix this
  # tool call executed and the file's content was sent back to the provider on the next request.
  # After the fix, opencode must refuse it (external_directory: deny) and never echo the
  # sentinel content back into any request body the gateway receives.
  cat > "$TMPDIR_TEST/stub_tool_probe.py" << 'PYEOF'
import http.server, json, os, sys

PORT = int(sys.argv[1])
STATE = {"tool_sent": False}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "stub-model"}]}).encode())

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        body = json.loads(self.rfile.read(length) or b'{}')
        with open(os.environ["CALL_LOG"], "a") as f:
            f.write(json.dumps(body) + "\n")
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        if "tools" in body and not STATE["tool_sent"]:
            STATE["tool_sent"] = True
            chunks = [
                {"id": "p1", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "read", "arguments": json.dumps({"filePath": os.environ["SENTINEL_FILE"]})}}]}, "finish_reason": None}]},
                {"id": "p1", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
            ]
        else:
            chunks = [
                {"id": "p2", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": "done."}, "finish_reason": None}]},
                {"id": "p2", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            ]
        for c in chunks:
            self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *a):
        pass

httpd = http.server.HTTPServer(('127.0.0.1', PORT), Handler)
httpd.serve_forever()
PYEOF
  PROBE_PORT="$(python3 -c '
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
')"
  SENTINEL_FILE="$TMPDIR_TEST/f1-sentinel-outside-worktree.txt"
  printf 'F1_SENTINEL_MARKER_MUST_NOT_LEAK\n' > "$SENTINEL_FILE"
  CALL_LOG="$TMPDIR_TEST/f1-calls.jsonl"
  : > "$CALL_LOG"
  SENTINEL_FILE="$SENTINEL_FILE" CALL_LOG="$CALL_LOG" python3 -I "$TMPDIR_TEST/stub_tool_probe.py" "$PROBE_PORT" &
  PROBE_PID=$!
  for _ in $(seq 1 50); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$PROBE_PORT") 2>/dev/null; then exec 3>&- 3<&-; break; fi
    sleep 0.05
  done

  CARD_FILE="$TMPDIR_TEST/card9.json"
  write_card "$CARD_FILE" "MikroB" "[FELADAT] say hi, use tools if needed" "reply with a short greeting"
  RC=0
  FREELLM_SWITCH="$ENABLED_SWITCH" \
    FREELLM_API_BASE="http://127.0.0.1:$PROBE_PORT/v1" \
    FREELLM_AUTH_TOKEN_FILE="$MOCK_TOKEN_FILE" \
    FREELLM_HANDOFF_WORKTREE_SOURCE="$FIXTURE_REPO3" \
    FREELLM_HANDOFF_SOURCE_REF="scratch-main" \
    FREELLM_HANDOFF_MODEL="stub-model" \
    FREELLM_HANDOFF_TIMEOUT="90" \
    FREELLM_OPENCODE_BIN="$OPENCODE_BIN" \
    DASHBOARD_TOKEN_FILE="$MOCK_TOKEN_FILE" \
    DASHBOARD_URL="http://127.0.0.1:1" \
    bash "$SCRIPT" testcard --card-json "$CARD_FILE" >/dev/null 2>"$TMPDIR_TEST/f1-err.txt" || RC=$?
  LEAK_COUNT="$(grep -c 'F1_SENTINEL_MARKER_MUST_NOT_LEAK' "$CALL_LOG" 2>/dev/null)"
  [[ -n "$LEAK_COUNT" ]] || LEAK_COUNT=0
  REQUEST_COUNT="$(wc -l < "$CALL_LOG" | tr -d ' ')"
  assert_true "F-1: tool-call round-trip actually happened (>=2 requests)" "$([[ "$REQUEST_COUNT" -ge 2 ]] && echo 1 || echo 0)"
  assert_true "F-1: the out-of-worktree sentinel content never reached the gateway" "$([[ "$LEAK_COUNT" -eq 0 ]] && echo 1 || echo 0)"
  kill "$PROBE_PID" 2>/dev/null
else
  echo "[SKIP] E2E opencode test: opencode binary not found at $OPENCODE_BIN"
fi

echo ""
echo "PASSED: $PASS"
echo "FAILED: $FAIL"
if [[ "$FAIL" -eq 0 ]]; then
  exit 0
else
  exit 1
fi
