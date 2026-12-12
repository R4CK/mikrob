#!/usr/bin/env bash
# Self-test for the freellm-first draft attempt in local-llm.sh, RESCOPED to fleet-technical
# summaries only (card a8e6362e, part of ec34da99; rescope ordered by CYBERSEC NO-GO 41231 +
# MikroB decision 41232 after the original morning-brief/daily-log version leaked owner personal
# data to a stubbed third-party gateway).
#
# WHY THIS EXISTS. The route now requires THREE independent, fail-closed gates before it ever
# calls freellm-call.sh: (1) the registered platform setting FREELLM_FIRST_SUMMARIES_ENABLED
# (src/config-registry.ts), read over the dashboard /api/settings API, default/fail-closed OFF;
# (2) --task is in the fleet-technical-only allowlist (board-reconcile, log-summary -- NOT
# morning-brief/daily-log, which are permanently off this route); (3) store/owner-pii-gate.py (a
# SEPARATE detector for names/address/health/legal/family/calendar text that freellm-call.sh's own
# structured-identifier gate does not cover) finds nothing in the prompt. These cases pin all
# three directions, plus the provenance line (F-5) a successful draft must carry.
#
# Hermetic: freellm-call.sh is stubbed via LOCAL_LLM_FREELLM_CALL, the dashboard settings API via
# LOCAL_LLM_SETTINGS_API (a tiny stdlib HTTP server), and Ollama the same way
# store/local-llm-model-routing.selftest.sh already does it. owner-pii-gate.py is exercised FOR
# REAL (not stubbed) in the PII-DENY cases -- that is the whole point of F-1/F-2: the real gate
# must actually refuse, not a test double standing in for it.
#
# Run:  bash store/local-llm-freellm-first.selftest.sh
# Exit: 0 = all pass, 1 = at least one case wrong.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/local-llm.sh"
REAL_OWNER_PII_GATE="$HERE/owner-pii-gate.py"
TMPDIR="$(mktemp -d)"
pass=0; fail=0
ok()  { printf '  [ok ] %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  [FAIL] %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# --- 0. parses, and the real gate's own self-test passes --------------------------------------
if bash -n "$SCRIPT" 2>/dev/null; then ok "local-llm.sh parses (bash -n)"; else bad "parses" ""; fi
if python3 -I "$REAL_OWNER_PII_GATE" --self-test >/dev/null 2>&1; then
  ok "owner-pii-gate.py's own self-test (cybersec2-shaped DENY/ALLOW fixtures) passes"
else
  bad "owner-pii-gate.py self-test" "$(python3 -I "$REAL_OWNER_PII_GATE" --self-test 2>&1)"
fi

# --- hermetic Ollama stub (same technique as local-llm-model-routing.selftest.sh) -----------------
OLLAMA_STUB_PY="$TMPDIR/ollama-stub.py"
cat > "$OLLAMA_STUB_PY" <<'PYEOF'
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/api/tags':
            body = b'{"models": []}'
            self.send_response(200); self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
    def do_POST(self):
        self.send_response(404); self.end_headers()
    def log_message(self, *a): pass
HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PYEOF
OLLAMA_PORT=$((21000 + RANDOM % 5000))
python3 "$OLLAMA_STUB_PY" "$OLLAMA_PORT" & OLLAMA_PID=$!
STUB_OLLAMA_HOST="http://127.0.0.1:$OLLAMA_PORT"
for _ in $(seq 1 30); do curl -fsS -m1 "$STUB_OLLAMA_HOST/api/tags" >/dev/null 2>&1 && break; sleep 0.1; done

# --- hermetic settings-API stub: GET /api/settings -> {"settings":[{"key":...,"value":...}]} -----
# $1 = "1"|"0"|"missing-key" -> what FREELLM_FIRST_SUMMARIES_ENABLED's value in the body is.
SETTINGS_STUB_PY="$TMPDIR/settings-stub.py"
cat > "$SETTINGS_STUB_PY" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
mode = sys.argv[2]
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/api/settings':
            if mode == 'missing-key':
                doc = {"settings": [{"key": "SOMETHING_ELSE", "value": "1"}]}
            else:
                doc = {"settings": [{"key": "FREELLM_FIRST_SUMMARIES_ENABLED", "value": mode}]}
            body = json.dumps(doc).encode()
            self.send_response(200); self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, *a): pass
HTTPServer((sys.argv[3] if len(sys.argv) > 3 else '127.0.0.1', int(sys.argv[1])), H).serve_forever()
PYEOF
start_settings_stub() { # $1 = mode -> prints "host port pid"
  local port=$((26000 + RANDOM % 5000))
  python3 "$SETTINGS_STUB_PY" "$port" "$1" & local pid=$!
  for _ in $(seq 1 30); do curl -fsS -m1 "http://127.0.0.1:$port/api/settings" >/dev/null 2>&1 && break; sleep 0.1; done
  echo "http://127.0.0.1:$port/api/settings $pid"
}
start_settings_stub_on() { # $1 = mode, $2 = bind host -> prints "url pid"
  local port=$((26000 + RANDOM % 5000))
  python3 "$SETTINGS_STUB_PY" "$port" "$1" "$2" & local pid=$!
  for _ in $(seq 1 30); do curl -fsS -m1 "http://$2:$port/api/settings" >/dev/null 2>&1 && break; sleep 0.1; done
  echo "http://$2:$port/api/settings $pid"
}

# PID FILE, not a bash array: every settings-stub is started inside run_llm(), which several
# call sites invoke through `$( )` command substitution -- a subshell. An array append there
# would mutate only that subshell's copy and vanish the instant it exits, leaking every stub
# server this test starts (measured: 9 orphaned settings-stub.py processes after one run with an
# array). A file persists across the subshell boundary the same way TMPDIR's other files do.
PIDFILE="$TMPDIR/stub.pids"
echo "$OLLAMA_PID" >> "$PIDFILE"
cleanup() {
  [[ -f "$PIDFILE" ]] && while read -r p; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done < "$PIDFILE"
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

DASH_TOKEN="$TMPDIR/.dashboard-token"
echo "selftest-token" > "$DASH_TOKEN"

VRAM_STUB="$TMPDIR/vram-stub.sh"
printf '#!/bin/sh\nexit 0\n' > "$VRAM_STUB"; chmod +x "$VRAM_STUB"

# LOCAL_LLM_USAGE_LOG override (card ee528495, same bug class as card 35ca2aae): every
# bash "$SCRIPT" call below runs with FAKE_MODEL and deliberately hits the err path, and
# local-llm.sh writes a usage row on every call. Without this, those rows went straight into
# the LIVE production ledger under the real board-reconcile/morning-brief/daily-log task
# labels, indistinguishable from real traffic (measured: 405 leaked rows). Exported once here
# so every call site -- run_llm() and the standalone bash "$SCRIPT" invocations alike --
# inherits it without having to be touched individually.
# Honors a pre-set LOCAL_LLM_USAGE_LOG (card 2c38b64e, CYBERSEC F-2): a caller (a test) can point
# this at a known path instead of this script's own mktemp one, to inspect it afterward by name.
# Falls back to the original mktemp path when unset -- no change for every existing caller.
FAKE_USAGE_LOG="${LOCAL_LLM_USAGE_LOG:-$TMPDIR/usage.log}"
export LOCAL_LLM_USAGE_LOG="$FAKE_USAGE_LOG"

# LLM_LEDGER_DB override (card 14e32b11, same bug class as the LOCAL_LLM_USAGE_LOG fix just above):
# local-llm.sh's log_usage() ALSO calls llm-ledger-append.py on every call, unconditionally, and that
# script defaults to the LIVE store/claudeclaw.db whenever LLM_LEDGER_DB is unset -- the usage-log
# override above never reached it. Measured directly (sqlite3 -readonly store/claudeclaw.db): every
# run_llm() and standalone bash "$SCRIPT" call below using FAKE_MODEL against board-reconcile/
# daily-log landed an `ok=0, fail_reason='err'` row in the real llm_ledger table, which is what made
# card 14e32b11's dashboard-audit numbers (7663/7664 board-reconcile, 560/561 daily-log, all-time)
# read as a 100%-failing feature instead of selftest noise. Same throwaway-sqlite-file pattern as
# offload-dispatch.selftest.sh's GC_LEDGER_DB.
# Honors a pre-set LLM_LEDGER_DB (card 2c38b64e, CYBERSEC F-2), same reasoning as
# LOCAL_LLM_USAGE_LOG just above -- falls back to the original mktemp path when unset.
FAKE_LEDGER_DB="${LLM_LEDGER_DB:-$TMPDIR/ledger.db}"
python3 -c "
import sqlite3
con = sqlite3.connect('$FAKE_LEDGER_DB')
con.execute('''CREATE TABLE IF NOT EXISTS llm_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, agent_id TEXT NOT NULL,
  card_id TEXT, task_type TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN (\"local\",\"gemini\",\"freellm\")), model TEXT,
  ok INTEGER NOT NULL, fail_reason TEXT, latency_ms INTEGER, prompt_chars INTEGER,
  response_chars INTEGER, draft_accepted INTEGER, claude_token_equiv INTEGER)''')
con.commit()
"
export LLM_LEDGER_DB="$FAKE_LEDGER_DB"

FAKE_MODEL="nonexistent-freellm-first-selftest-model:latest"
CLEAN_KANBAN_TEXT="Card a1b2c3d4 moved to waiting. QA PASS, Gate-SHA abc123. 3 in_progress, 2 planned."
CLEAN_LOG_TEXT="1796152598 ERROR build failed: 12 tests failed, timeout after 30000ms, see CI run 4821."
PII_TEXT="A felesegevel a lakasvasarlasrol beszelt, kozben Anna gyogyszeret is el kell hozni."

gen_freellm_stub() { # RC MARKER -> path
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

run_llm() { # ENABLED_MODE TASK INPUT_TEXT FREELLM_STUB -> stdout+stderr combined
  local enabled_mode="$1" task="$2" input="$3" freellm_stub="$4"
  local settings_info port_pid settings_url
  read -r settings_url settings_pid < <(start_settings_stub "$enabled_mode")
  echo "$settings_pid" >> "$PIDFILE"
  OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
    LOCAL_LLM_FREELLM_CALL="$freellm_stub" LOCAL_LLM_SETTINGS_API="$settings_url" \
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "$input" 2>&1
}

# --- 1/2. enabled + eligible task + clean text + freellm success -> short-circuit + provenance --
for t_pair in "board-reconcile:$CLEAN_KANBAN_TEXT" "log-summary:$CLEAN_LOG_TEXT"; do
  task="${t_pair%%:*}"; text="${t_pair#*:}"
  MARK="$TMPDIR/called-$task"
  STUB="$(gen_freellm_stub 0 "$MARK")"
  OUT="$(run_llm 1 "$task" "$text" "$STUB")"
  RC=$?
  if [[ "$RC" -eq 0 && -f "$MARK" ]] \
    && printf '%s' "$OUT" | grep -q "^\[PROVENANCE: provider=freellm model=.* draft, verified by " \
    && printf '%s' "$OUT" | grep -q "FREELLM-STUB-DRAFT task=$task"; then
    ok "$task: enabled+eligible+clean -> freellm success short-circuits with a provenance line, Ollama never contacted"
  else
    bad "$task: enabled success short-circuit" "rc=$RC marker=$([[ -f "$MARK" ]] && echo yes || echo no) out=$OUT"
  fi
done

# --- 3. freellm FAILS -> falls through to the unchanged Ollama path ------------------------------
MARK3="$TMPDIR/called-3"; STUB3="$(gen_freellm_stub 1 "$MARK3")"
ERR3="$(run_llm 1 board-reconcile "$CLEAN_KANBAN_TEXT" "$STUB3")"
RC3=$?
if [[ -f "$MARK3" && "$RC3" -eq 3 ]] \
  && printf '%s' "$ERR3" | grep -q "falling back to local" \
  && printf '%s' "$ERR3" | grep -q "model '$FAKE_MODEL' not pulled"; then
  ok "board-reconcile: freellm failure falls through to the unchanged Ollama path"
else
  bad "freellm failure fallthrough" "rc=$RC3 marker=$([[ -f "$MARK3" ]] && echo yes || echo no) err=$ERR3"
fi

# --- 4. setting DISABLED ("0") -> freellm never attempted even though task+content are fine ------
MARK4="$TMPDIR/called-4"; STUB4="$(gen_freellm_stub 0 "$MARK4")"
ERR4="$(run_llm 0 board-reconcile "$CLEAN_KANBAN_TEXT" "$STUB4")"
RC4=$?
if [[ ! -f "$MARK4" && "$RC4" -eq 3 ]]; then
  ok "FREELLM_FIRST_SUMMARIES_ENABLED=0 (DB setting OFF): freellm never attempted"
else
  bad "setting OFF must block the attempt" "rc=$RC4 marker=$([[ -f "$MARK4" ]] && echo yes || echo no)"
fi

# --- 5. setting UNREADABLE (key missing from the API response) -> fails CLOSED (treated as OFF) --
MARK5="$TMPDIR/called-5"; STUB5="$(gen_freellm_stub 0 "$MARK5")"
ERR5="$(run_llm missing-key board-reconcile "$CLEAN_KANBAN_TEXT" "$STUB5")"
RC5=$?
if [[ ! -f "$MARK5" && "$RC5" -eq 3 ]]; then
  ok "settings API response missing the key: fails CLOSED (treated as OFF), freellm never attempted"
else
  bad "missing-key response must fail closed" "rc=$RC5 marker=$([[ -f "$MARK5" ]] && echo yes || echo no)"
fi

# --- 5b. settings API completely unreachable -> also fails CLOSED --------------------------------
MARK5B="$TMPDIR/called-5b"; STUB5B="$(gen_freellm_stub 0 "$MARK5B")"
ERR5B="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
  LOCAL_LLM_FREELLM_CALL="$STUB5B" LOCAL_LLM_SETTINGS_API="http://127.0.0.1:1/api/settings" \
  LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task board-reconcile "$CLEAN_KANBAN_TEXT" 2>&1)"
RC5B=$?
if [[ ! -f "$MARK5B" && "$RC5B" -eq 3 ]]; then
  ok "settings API unreachable: fails CLOSED, freellm never attempted"
else
  bad "unreachable settings API must fail closed" "rc=$RC5B marker=$([[ -f "$MARK5B" ]] && echo yes || echo no)"
fi

# --- 6. an ineligible --task NEVER attempts freellm, even with the setting ON --------------------
MARK6="$TMPDIR/called-6"; STUB6="$(gen_freellm_stub 0 "$MARK6")"
ERR6="$(run_llm 1 summarize "valami szoveg" "$STUB6")"
RC6=$?
if [[ ! -f "$MARK6" && "$RC6" -eq 3 ]]; then
  ok "summarize (not in the fleet-technical allowlist): freellm never attempted even with the setting ON"
else
  bad "ineligible task must not attempt freellm" "rc=$RC6 marker=$([[ -f "$MARK6" ]] && echo yes || echo no)"
fi

# --- 7/8. morning-brief / daily-log are PERMANENTLY off the DEFAULT allowlist now -----------------
for task in morning-brief daily-log; do
  MARK="$TMPDIR/called-$task"; STUB="$(gen_freellm_stub 0 "$MARK")"
  ERR="$(run_llm 1 "$task" "email: teszt" "$STUB")"
  RC=$?
  if [[ ! -f "$MARK" ]]; then
    ok "$task: NOT in the default allowlist any more (owner personal data), freellm never attempted"
  else
    bad "$task must stay off the freellm-first route by default" "rc=$RC marker=yes"
  fi
done

# --- 9. REAL owner-pii-gate.py (not stubbed): PII-bearing text REFUSES even though task+setting fine
MARK9="$TMPDIR/called-9"; STUB9="$(gen_freellm_stub 0 "$MARK9")"
ERR9="$(run_llm 1 board-reconcile "$PII_TEXT" "$STUB9")"
RC9=$?
if [[ ! -f "$MARK9" && "$RC9" -eq 3 ]] && printf '%s' "$ERR9" | grep -q "REFUSED by owner-pii-gate"; then
  ok "real owner-pii-gate.py refuses personal (family/health) text even on an eligible task, fails closed to Ollama"
else
  bad "owner-pii-gate must refuse personal text for real" "rc=$RC9 marker=$([[ -f "$MARK9" ]] && echo yes || echo no) err=$ERR9"
fi

# --- 10. missing/non-executable owner-pii-gate -> fails CLOSED (skips freellm), not silently open -
MARK10="$TMPDIR/called-10"; STUB10="$(gen_freellm_stub 0 "$MARK10")"
# `read ... < <(...)`, NOT `$(...)`: start_settings_stub backgrounds a server that never exits
# and never closes the inherited stdout fd, so a plain command substitution here would block
# forever waiting for EOF that never comes -- `read` only needs the one line it already got.
read -r settings_url10 settings_pid10 < <(start_settings_stub 1)
echo "$settings_pid10" >> "$PIDFILE"
ERR10="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
  LOCAL_LLM_FREELLM_CALL="$STUB10" LOCAL_LLM_SETTINGS_API="$settings_url10" \
  LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" LOCAL_LLM_OWNER_PII_GATE="$TMPDIR/does-not-exist.py" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task board-reconcile "$CLEAN_KANBAN_TEXT" 2>&1)"
RC10=$?
if [[ ! -f "$MARK10" && "$RC10" -eq 3 ]] && printf '%s' "$ERR10" | grep -q "owner-pii-gate not found/executable"; then
  ok "missing owner-pii-gate.py fails CLOSED (skips freellm), names the problem"
else
  bad "missing owner-pii-gate must fail closed" "rc=$RC10 marker=$([[ -f "$MARK10" ]] && echo yes || echo no) err=$ERR10"
fi

# --- 11. CYBERSEC NO-GO 41558 F-1: env var CANNOT re-add morning-brief/daily-log ------------------
for task in morning-brief daily-log; do
  MARK="$TMPDIR/called-11-$task"; STUB="$(gen_freellm_stub 0 "$MARK")"
  settings_url11=""; settings_pid11=""
  read -r settings_url11 settings_pid11 < <(start_settings_stub 1)
  echo "$settings_pid11" >> "$PIDFILE"
  ERR="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
    LOCAL_LLM_FREELLM_CALL="$STUB" LOCAL_LLM_SETTINGS_API="$settings_url11" \
    LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \
    LOCAL_LLM_FREELLM_FIRST_TASKS="board-reconcile log-summary $task" \
    bash "$SCRIPT" --model "$FAKE_MODEL" --task "$task" "email: teszt" 2>&1)"
  RC=$?
  if [[ ! -f "$MARK" && "$RC" -eq 3 ]]; then
    ok "$task: LOCAL_LLM_FREELLM_FIRST_TASKS explicitly re-adding it still REFUSED (hardcoded deny)"
  else
    bad "$task must stay excluded even when the env allowlist re-adds it" "rc=$RC marker=$([[ -f "$MARK" ]] && echo yes || echo no) err=$ERR"
  fi
done

# --- 12. CYBERSEC NO-GO 41558 F-3: a non-loopback LOCAL_LLM_SETTINGS_API fails CLOSED, no token sent
# Uses an UNREACHABLE host (example.invalid) so a weak test could pass for the wrong reason (DNS
# failure, not the loopback check) -- the REAL proof is case 12b below, a host that IS reachable
# but is not in the exact allowed set, so only the loopback check -- not connectivity -- blocks it.
MARK12="$TMPDIR/called-12"; STUB12="$(gen_freellm_stub 0 "$MARK12")"
ERR12="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
  LOCAL_LLM_FREELLM_CALL="$STUB12" LOCAL_LLM_SETTINGS_API="http://example.invalid:9999/api/settings" \
  LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task board-reconcile "$CLEAN_KANBAN_TEXT" 2>&1)"
RC12=$?
if [[ ! -f "$MARK12" && "$RC12" -eq 3 ]]; then
  ok "non-loopback LOCAL_LLM_SETTINGS_API fails CLOSED (treated as OFF), freellm never attempted"
else
  bad "non-loopback settings API must fail closed" "rc=$RC12 marker=$([[ -f "$MARK12" ]] && echo yes || echo no) err=$ERR12"
fi

# --- 12b. a REACHABLE loopback-range address that is not exactly 127.0.0.1/localhost/::1 is still
# refused -- proves the block is the hostname check, not a DNS/connect failure (mutation-proof).
MARK12B="$TMPDIR/called-12b"; STUB12B="$(gen_freellm_stub 0 "$MARK12B")"
read -r settings_url12b settings_pid12b < <(start_settings_stub_on 1 127.0.0.2)
echo "$settings_pid12b" >> "$PIDFILE"
ERR12B="$(OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
  LOCAL_LLM_FREELLM_CALL="$STUB12B" LOCAL_LLM_SETTINGS_API="$settings_url12b" \
  LOCAL_LLM_DASH_TOKEN_FILE="$DASH_TOKEN" \
  bash "$SCRIPT" --model "$FAKE_MODEL" --task board-reconcile "$CLEAN_KANBAN_TEXT" 2>&1)"
RC12B=$?
if [[ ! -f "$MARK12B" && "$RC12B" -eq 3 ]]; then
  ok "a reachable but non-allowlisted loopback host (127.0.0.2) is still refused by the hostname check"
else
  bad "127.0.0.2 must be refused even though it is reachable" "rc=$RC12B marker=$([[ -f "$MARK12B" ]] && echo yes || echo no) err=$ERR12B"
fi

# --- 13. LEDGER ISOLATION (card ee528495, same bug class as card 35ca2aae): every case above ran
# with FAKE_MODEL and deliberately hit the err path, which local-llm.sh logs on every call. A
# non-empty FAKE_USAGE_LOG proves LOCAL_LLM_USAGE_LOG was actually honored -- if the export above
# were removed, log_usage would fall back to the live production path and this file would stay
# empty while store/local-llm-usage.log gained board-reconcile/morning-brief/daily-log rows: RED.
if [[ -s "$FAKE_USAGE_LOG" ]]; then
  ok "selftest usage rows landed in the isolated FAKE_USAGE_LOG, not the live production ledger"
else
  bad "LOCAL_LLM_USAGE_LOG override not honored -- rows may have leaked into the live ledger" ""
fi

# --- 14. LEDGER-DB ISOLATION (card 14e32b11): same proof as case 13, for the SQLITE llm_ledger
# table that log_usage() ALSO writes to on every call via llm-ledger-append.py. A non-zero row
# count proves LLM_LEDGER_DB was actually honored -- if the export above were removed,
# llm-ledger-append.py would fall back to its hardcoded DEFAULT_DB (the live store/claudeclaw.db).
LEDGER_ROWS="$(sqlite3 -readonly "$FAKE_LEDGER_DB" "SELECT COUNT(*) FROM llm_ledger" 2>/dev/null)"
if [[ "${LEDGER_ROWS:-0}" -gt 0 ]]; then
  ok "selftest ledger rows landed in the isolated FAKE_LEDGER_DB ($LEDGER_ROWS row(s)), not the live production ledger"
else
  bad "LLM_LEDGER_DB override not honored -- rows may have leaked into the live ledger" "rows=${LEDGER_ROWS:-<query failed>}"
fi

echo
if [[ "$fail" -eq 0 ]]; then
  echo "selftest: $((pass)) case(s), PASS"
  exit 0
fi
echo "selftest: $((pass + fail)) case(s), $fail FAILED"
exit 1
