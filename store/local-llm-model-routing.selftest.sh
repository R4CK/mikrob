#!/usr/bin/env bash
# Self-test for the per-task model routing added to local-llm.sh (card baf1b1b0).
#
# Run: bash store/local-llm-model-routing.selftest.sh
# Exit: 0 = all pass, 1 = a failure.
#
# Does NOT require a real second model to be pulled: routing correctness is proven by pointing the
# routing config at a deliberately-nonexistent model name and checking that local-llm.sh's own
# "model not pulled" error names THAT model -- proof the override reached MODEL before the generate
# call, without needing a live GPU round-trip on the routed model itself.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/local-llm.sh"
pass=0; fail=0
ok()   { printf '  [ok ] %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  [FAIL] %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# --- HERMETIC OLLAMA STUB (card afdd60f9) --------------------------------------------------------
#
# Cases 1 and 3 below need Ollama to ANSWER: they prove the routing override reached MODEL by
# checking that local-llm.sh's "model not pulled" error names the ROUTED model. This used to require
# the REAL Ollama to be up, or a store/.gpu-crashloop-guard-masked.json flag sanctioning a skip
# (card 970156ce/ca2d7873) when the crashloop guard had stopped it -- both tie a landing-gate
# selftest to an operator decision that has nothing to do with routing. Measured 2026-11-29: Peti
# stopped Ollama by hand for the GPU (Telegram 14912), which wrote no flag, so cases 1/3 tried the
# real OLLAMA_HOST, got connection-refused, and went [FAIL] -- blocking every land in the fleet over
# a routing selftest that was not actually testing routing at that moment.
#
# FIX: a tiny stub Ollama server (same technique store/gemini-local-subtask.selftest.sh already
# uses), answering GET /api/tags with an empty model list and anything else (POST /api/generate)
# with a non-2xx. local-llm.sh's own ollama_up() then sees Ollama as reachable, and its
# model_pulled() check fails for EVERY model name (the list is empty) -- so the "model not pulled"
# error still names whatever model actually reached that check, which is the exact proof cases 1/3
# need. A real routing regression (override not threaded through) still shows up as the WRONG model
# name in that error and still goes [FAIL]; nothing is masked, only the dependency on the real,
# operator-controlled Ollama process is removed. run() below forces OLLAMA_HOST at this stub for
# every case, so a real OLLAMA_HOST the caller set is never reached at all, up or down, flagged or
# not -- there is no more "down" state for a skip to sanction.
STUB_PY="$(mktemp)"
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
STUB_PORT=$((20000 + RANDOM % 10000))
python3 "$STUB_PY" "$STUB_PORT" &
STUB_PID=$!
STUB_OLLAMA_HOST="http://127.0.0.1:$STUB_PORT"
for _ in $(seq 1 30); do
  curl -fsS -m1 "$STUB_OLLAMA_HOST/api/tags" >/dev/null 2>&1 && break
  sleep 0.1
done
cleanup_stub() { kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null; rm -f "$STUB_PY" "$FAKE_USAGE_LOG" "$FAKE_LEDGER_DB"; }
trap cleanup_stub EXIT

TMPCFG="$(mktemp)"
FAKE_MODEL="nonexistent-routing-selftest-model:latest"
cat > "$TMPCFG" <<JSON
{"overrides": {"board-reconcile": "$FAKE_MODEL"}}
JSON

# card 35ca2aae: without this, every run() call below (deliberately driving FAKE_MODEL/
# explicit-override-model against the real board-reconcile task) wrote straight into the LIVE
# production store/local-llm-usage.log -- measured as the direct cause of board-reconcile/
# morning-brief/summarize/daily-log showing a 140/152 "fail" rate in the fleet's weekly usage
# signal. Isolate this selftest's rows in a throwaway file instead.
FAKE_USAGE_LOG="$(mktemp)"

# card 14e32b11: the SAME bug class as card 35ca2aae above, but on the llm_ledger SQLITE table
# instead of the usage-log TSV -- card 35ca2aae's fix isolated LOCAL_LLM_USAGE_LOG but local-llm.sh's
# log_usage() ALSO calls llm-ledger-append.py unconditionally, which defaults to the LIVE
# store/claudeclaw.db (DEFAULT_DB) whenever LLM_LEDGER_DB is unset. Measured directly
# (sqlite3 -readonly store/claudeclaw.db): every one of this selftest's FAKE_MODEL/
# explicit-override-model runs against board-reconcile landed an `ok=0, fail_reason='err'` row in
# the real llm_ledger table -- 7660 of the 7663 all-time board-reconcile failures and all 560
# all-time daily-log failures matched this selftest's or the sibling freellm-first selftest's known
# synthetic model names, which is what made card 14e32b11's dashboard-audit numbers read as a
# 100%-failing feature when the real call path (verified live) works. Same fix shape as the usage
# log: a throwaway sqlite file with the llm_ledger schema (offload-dispatch.selftest.sh's
# GC_LEDGER_DB already establishes this exact pattern for a different caller), never the live DB.
FAKE_LEDGER_DB="$(mktemp)"
rm -f "$FAKE_LEDGER_DB"
python3 -c "
import sqlite3
con = sqlite3.connect('$FAKE_LEDGER_DB')
con.execute('''CREATE TABLE llm_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, agent_id TEXT NOT NULL,
  card_id TEXT, task_type TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN (\"local\",\"gemini\",\"freellm\")), model TEXT,
  ok INTEGER NOT NULL, fail_reason TEXT, latency_ms INTEGER, prompt_chars INTEGER,
  response_chars INTEGER, draft_accepted INTEGER, claude_token_equiv INTEGER)''')
con.commit()
"

# card 368395d4: local-llm.sh's `generate` mode runs vram-guard-check.sh as a choke point BEFORE
# it ever reaches the routing/model-pull-check logic this file is actually testing (see the "this
# call belongs online" exit 6 in local-llm.sh). Under real GPU contention (e.g. two parallel
# fleet-test runs sharing the GPU) that guard correctly HOLDs, and cases 1/3 below then see the
# generic "belongs online" refusal instead of the routed-model error they are checking for --
# wrongly read as a routing defect when nothing about routing is broken. VRAM admission is its own,
# already-covered concern (local-llm-vram-choke-point.test.ts); routing has no business depending
# on live GPU load, so this selftest stubs the choke point via local-llm.sh's own documented
# LOCAL_LLM_VRAM_GUARD override (the same seam each dispatcher already uses) to always ADMIT.
VRAM_STUB="$(mktemp)"
printf '#!/bin/sh\nexit 0\n' > "$VRAM_STUB"
chmod +x "$VRAM_STUB"

# --- 0. parses -------------------------------------------------------------------------------
if bash -n "$SCRIPT" 2>/dev/null; then ok "local-llm.sh parses (bash -n)"; else bad "parses" ""; fi

run() { # $1 = extra env (space-separated VAR=val), rest = args to local-llm.sh
  local envs="$1"; shift
  env $envs OLLAMA_HOST="$STUB_OLLAMA_HOST" LOCAL_LLM_VRAM_GUARD="$VRAM_STUB" \
    LOCAL_LLM_USAGE_LOG="$FAKE_USAGE_LOG" LLM_LEDGER_DB="$FAKE_LEDGER_DB" bash "$SCRIPT" "$@" 2>&1
}

# --- 1. a --task with a routing-config override picks that model, not the plain default -------
# HERMETIC SINCE card 89f4c28d. This used to swap `$HERE/local-llm-model-routing.json` out and back
# -- the file the running fleet actually reads -- with a cleanup trap to restore it. The trap does
# not survive SIGKILL, and the suite that runs this executes during landings, which do get killed:
# one killed run would have left 18 agents routing through a config naming a nonexistent model.
# local-llm.sh now honours LOCAL_LLM_MODEL_ROUTING_FILE, so every case below points at a temp file
# and the live config is never opened, let alone written. That is what made wiring this safe.
ENVCFG="LOCAL_LLM_MODEL_ROUTING_FILE=$TMPCFG"
cleanup() { rm -f "$TMPCFG" "$VRAM_STUB" "$FAKE_LEDGER_DB"; cleanup_stub; }
trap cleanup EXIT

# NEEDS OLLAMA TO ANSWER: the proof is that the "model not pulled" error names the routed model.
# Answered by the hermetic stub above, never the real OLLAMA_HOST.
out="$(run "$ENVCFG" --task board-reconcile "id=x1 status=waiting" --caller selftest)"

# --- 1b. FAIL_REASON MAPPING (card 14e32b11): the call just above hit the hermetic stub's
# POST /api/generate, which answers 404 -> curl -fsS exits 22 -> fail_reason_for_rc(22) must map to
# "http_error", never the bare "err" that made every real failure indistinguishable before this
# card (measured: fail_reason='err' on 100% of this task's non-selftest ledger rows pre-fix).
LEDGER_REASON="$(sqlite3 -readonly "$FAKE_LEDGER_DB" "SELECT fail_reason FROM llm_ledger WHERE task_type='board-reconcile' ORDER BY id DESC LIMIT 1" 2>/dev/null)"
if [[ "$LEDGER_REASON" == "http_error" ]]; then
  ok "ledger fail_reason for a 404 generate response is 'http_error', not the generic 'err'"
else
  bad "ledger fail_reason must be specific, not generic 'err'" "got: ${LEDGER_REASON:-<query failed>}"
fi

if echo "$out" | grep -q "$FAKE_MODEL"; then
  ok "routed --task uses the overridden model (error names '$FAKE_MODEL')"
else
  bad "routed --task uses the overridden model" "$out"
fi

# --- 2. a --task with NO routing entry falls back to the plain default (not the fake model) ----
out="$(run "$ENVCFG" --task code "add two numbers" --caller selftest)"
if echo "$out" | grep -q "$FAKE_MODEL"; then
  bad "un-routed --task stays on the default model" "unexpectedly used $FAKE_MODEL: $out"
else
  ok "un-routed --task stays on the default model (not '$FAKE_MODEL')"
fi

# --- 3. an explicit --model always wins over a routing entry, even for a routed --task ---------
# NEEDS OLLAMA TO ANSWER, for the same reason as case 1 -- answered by the hermetic stub.
out="$(run "$ENVCFG" --model explicit-override-model:latest --task board-reconcile "id=x1" --caller selftest)"
if echo "$out" | grep -q "$FAKE_MODEL"; then
  bad "explicit --model overrides routing" "routing leaked through: $out"
elif echo "$out" | grep -q "explicit-override-model"; then
  ok "explicit --model overrides routing"
else
  bad "explicit --model overrides routing" "$out"
fi

# --- 4. a missing/unreadable routing config fails OPEN to the plain default, not fatally -------
# Point at a path that does not exist rather than deleting anything: the case is "no config", and
# it must be reachable without a delete that could ever name a real file.
out="$(run "LOCAL_LLM_MODEL_ROUTING_FILE=$TMPCFG.absent" --task code "add two numbers" --caller selftest)"
# WHAT "FAILS OPEN" MEANS HERE, narrowed (card 89f4c28d). This used to also treat "no model
# configured" as a failure, which conflates two unrelated conditions: a missing ROUTING config (what
# this case is about) and an empty MODEL STATE DIR (a different thing entirely). Wiring the selftest
# into the suite surfaced it immediately -- src/__tests__/setup/isolate-local-llm-state.ts points
# LOCAL_LLM_STATE_DIR at a fresh temp dir for every vitest run, exactly so tests cannot touch the
# fleet's LLM state, so inside the suite "no model configured" is the CORRECT answer and the case
# failed on it. That is the defect an unrun control hides: it was never wrong until it ran.
#
# So: a crash is a Traceback, and routing must not leak the fake model when its config is absent.
# Both are about routing; neither depends on whether a model happens to be pulled.
if echo "$out" | grep -qi "Traceback"; then
  bad "missing routing config fails open (no crash)" "$out"
elif echo "$out" | grep -q "$FAKE_MODEL"; then
  bad "missing routing config still routed to the override" "$out"
else
  ok "missing routing config fails open (no crash, no stale route)"
fi

# --- 5. LEDGER ISOLATION (card 35ca2aae): the FAKE_MODEL run above must have logged into our own
# throwaway file, never the live production store/local-llm-usage.log. A non-empty FAKE_USAGE_LOG
# proves LOCAL_LLM_USAGE_LOG was actually honored (if the override in local-llm.sh were removed,
# log_usage would fall back to the hardcoded live path and this file would stay empty: RED).
if [[ -s "$FAKE_USAGE_LOG" ]]; then
  ok "selftest usage rows landed in the isolated FAKE_USAGE_LOG, not the live production ledger"
else
  bad "LOCAL_LLM_USAGE_LOG override not honored -- rows may have leaked into the live ledger" ""
fi

# --- 6. LEDGER-DB ISOLATION (card 14e32b11): same proof as case 5, for the SQLITE llm_ledger
# table -- the FAKE_MODEL/explicit-override-model runs above must have logged into our own
# throwaway FAKE_LEDGER_DB, never the live store/claudeclaw.db. A non-zero row count proves
# LLM_LEDGER_DB was actually honored (if the override in local-llm.sh's log_usage() were removed,
# llm-ledger-append.py would fall back to its hardcoded DEFAULT_DB and this file would stay empty
# with no llm_ledger table at all: the SELECT itself would error, also counted as RED here).
LEDGER_ROWS="$(sqlite3 -readonly "$FAKE_LEDGER_DB" "SELECT COUNT(*) FROM llm_ledger WHERE task_type='board-reconcile'" 2>/dev/null)"
if [[ "${LEDGER_ROWS:-0}" -gt 0 ]]; then
  ok "selftest ledger rows landed in the isolated FAKE_LEDGER_DB ($LEDGER_ROWS row(s)), not the live production ledger"
else
  bad "LLM_LEDGER_DB override not honored -- rows may have leaked into the live ledger" "rows=${LEDGER_ROWS:-<query failed>}"
fi

echo
echo "local-llm-model-routing.selftest: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
