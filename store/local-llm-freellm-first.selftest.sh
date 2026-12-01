#!/usr/bin/env bash
# Self-test for the freellm-first draft attempt in local-llm.sh for --task morning-brief /
# daily-log (card a8e6362e, part of ec34da99).
#
# WHY THIS EXISTS. offload-dispatch.sh's try_freellm_first_for_leaf (card 6d8ef952) already tries
# freellm BEFORE local for kanban-leaf dispatch, but the daily-log/morning-brief draft call site
# (docs/rules/reggeli-napindito.md's `store/local-llm.sh --task morning-brief ...`) had no freellm
# attempt at all -- straight to Ollama, and if Ollama was down, straight to the calling agent
# drafting it online itself. These cases pin BOTH directions: the attempt actually happens for the
# two named tasks, AND it does NOT happen for any other task (no silent behaviour change to the
# other ~80 --task templates this same script serves).
#
# Hermetic: freellm-call.sh is stubbed via LOCAL_LLM_FREELLM_CALL (the override local-llm.sh
# documents for exactly this), so no real network/switch/token file is touched. Ollama is stubbed
# the same way store/local-llm-model-routing.selftest.sh already does it (tiny stdlib HTTP server
# answering /api/tags with an empty model list), so "model not pulled" reliably proves the script
# reached the Ollama fallback path without needing a live GPU/model.
#
# Run:  bash store/local-llm-freellm-first.selftest.sh
# Exit: 0 = all pass, 1 = at least one case wrong.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/local-llm.sh"
TMPDIR="$(mktemp -d)"
pass=0; fail=0
ok()  { printf '  [ok ] %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  [FAIL] %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# --- 0. parses -----------------------------------------------------------------------------------
if bash -n "$SCRIPT" 2>/dev/null; then ok "local-llm.sh parses (bash -n)"; else bad "parses" ""; fi

# --- hermetic Ollama stub (same technique as local-llm-model-routing.selftest.sh) -----------------
STUB_PY="$TMPDIR/ollama-stub.py"
cat > "$STUB_PY" <<'PYEOF'
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/api/tags':
            body = b'{"models": []}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def do_POST(self):
        self.send_response(404)
        self.end_headers()
    def log_message(self, *a):
        pass

HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PYEOF
STUB_PORT=$((21000 + RANDOM % 10000))
python3 "$STUB_PY" "$STUB_PORT" &
STUB_PID=$!
STUB_OLLAMA_HOST="http://127.0.0.1:$STUB_PORT"
for _ in $(seq 1 30); do
  curl -fsS -m1 "$STUB_OLLAMA_HOST/api/tags" >/dev/null 2>&1 && break
  sleep 0.1
done
cleanup() { kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null; rm -rf "$TMPDIR"; }
trap cleanup EXIT

# An address nothing listens on -- used when a case must prove Ollama was NEVER contacted at all
# (if it were, the script would hit connection-refused / die 2, not the freellm-stub's own exit).
DEAD_OLLAMA_HOST="http://127.0.0.1:1"

VRAM_STUB="$TMPDIR/vram-stub.sh"
printf '#!/bin/sh\nexit 0\n' > "$VRAM_STUB"
chmod +x "$VRAM_STUB"

FAKE_MODEL="nonexistent-freellm-first-selftest-model:latest"

# gen_freellm_stub RC MARKER -> prints path to a freellm-call.sh stand-in that touches MARKER,
# echoes a line naming its own FREELLM_TASK_LABEL/FREELLM_CALLER, consumes stdin, and exits RC.
gen_freellm_stub() {
  local rc="$1" marker="$2" p
  p="$(mktemp -u "$TMPDIR/freellm-stub.XXXXXX")"
  cat > "$p" <<STUBEOF
#!/usr/bin/env bash
cat > /dev/null
touch '$marker'
echo "FREELLM-STUB-DRAFT task=\$FREELLM_TASK_LABEL caller=\$FREELLM_CALLER"
exit $rc
STUBEOF
  chmod +x "$p"
  echo "$p"
}

# --- 1. eligible task, freellm succeeds -> short-circuits, Ollama never needed -------------------
MARK1="$TMPDIR/called-1"
STUB1="$(gen_freellm_stub 0 "$MARK1")"
OUT1="$(OLLAMA_HOST="$DEAD_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" LOCAL_LLM_FREELLM_CALL="$STUB1" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task morning-brief --caller selftest-caller "email: teszt" 2>/dev/null)"
RC1=$?
if [[ "$RC1" -eq 0 && -f "$MARK1" ]] && printf '%s' "$OUT1" | grep -q "FREELLM-STUB-DRAFT task=morning-brief caller=selftest-caller"; then
  ok "morning-brief: freellm success short-circuits, output is the freellm draft, Ollama never contacted"
else
  bad "morning-brief: freellm success short-circuit" "rc=$RC1 marker=$([[ -f "$MARK1" ]] && echo yes || echo no) out=$OUT1"
fi

# --- 2. the other eligible task, same pattern ----------------------------------------------------
MARK2="$TMPDIR/called-2"
STUB2="$(gen_freellm_stub 0 "$MARK2")"
OUT2="$(OLLAMA_HOST="$DEAD_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" LOCAL_LLM_FREELLM_CALL="$STUB2" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task daily-log "ma tortent valami" 2>/dev/null)"
RC2=$?
if [[ "$RC2" -eq 0 && -f "$MARK2" ]] && printf '%s' "$OUT2" | grep -q "FREELLM-STUB-DRAFT task=daily-log"; then
  ok "daily-log: freellm success short-circuits the same way"
else
  bad "daily-log: freellm success short-circuit" "rc=$RC2 marker=$([[ -f "$MARK2" ]] && echo yes || echo no) out=$OUT2"
fi

# --- 3. eligible task, freellm FAILS -> falls through to the existing Ollama path -----------------
MARK3="$TMPDIR/called-3"
STUB3="$(gen_freellm_stub 1 "$MARK3")"
ERR3="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" LOCAL_LLM_FREELLM_CALL="$STUB3" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task morning-brief "email: teszt" 2>&1 1>/dev/null)"
RC3=$?
if [[ -f "$MARK3" && "$RC3" -eq 3 ]] \
  && printf '%s' "$ERR3" | grep -q "falling back to local" \
  && printf '%s' "$ERR3" | grep -q "model '$FAKE_MODEL' not pulled"; then
  ok "morning-brief: freellm failure falls through to the unchanged Ollama path (model-not-pulled)"
else
  bad "morning-brief: freellm failure fallthrough" "rc=$RC3 marker=$([[ -f "$MARK3" ]] && echo yes || echo no) err=$ERR3"
fi

# --- 4. an ineligible --task NEVER attempts freellm, and behaves exactly as before ----------------
MARK4="$TMPDIR/called-4"
STUB4="$(gen_freellm_stub 0 "$MARK4")"
ERR4="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" LOCAL_LLM_FREELLM_CALL="$STUB4" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task summarize "valami szoveg" 2>&1 1>/dev/null)"
RC4=$?
if [[ ! -f "$MARK4" && "$RC4" -eq 3 ]] && printf '%s' "$ERR4" | grep -q "model '$FAKE_MODEL' not pulled"; then
  ok "summarize (not in the freellm-first allowlist): freellm never attempted, unchanged Ollama path"
else
  bad "summarize: must not attempt freellm" "rc=$RC4 marker=$([[ -f "$MARK4" ]] && echo yes || echo no) err=$ERR4"
fi

# --- 5. the allowlist is overridable, not hardcoded-only -------------------------------------------
MARK5="$TMPDIR/called-5"
STUB5="$(gen_freellm_stub 0 "$MARK5")"
ERR5="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" LOCAL_LLM_FREELLM_CALL="$STUB5" \
  LOCAL_LLM_FREELLM_FIRST_TASKS="" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task morning-brief "email: teszt" 2>&1 1>/dev/null)"
RC5=$?
if [[ ! -f "$MARK5" && "$RC5" -eq 3 ]]; then
  ok "LOCAL_LLM_FREELLM_FIRST_TASKS='' disables the freellm-first attempt even for morning-brief"
else
  bad "override to empty allowlist must disable the attempt" "rc=$RC5 marker=$([[ -f "$MARK5" ]] && echo yes || echo no)"
fi

echo
if [[ "$fail" -eq 0 ]]; then
  echo "selftest: $((pass)) case(s), PASS"
  exit 0
fi
echo "selftest: $((pass + fail)) case(s), $fail FAILED"
exit 1
