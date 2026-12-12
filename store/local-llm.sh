#!/usr/bin/env bash
# local-llm.sh -- fleet-shared client for the LOCAL offload LLM (Ollama).
#
# PURPOSE: let any fleet agent hand a bounded sub-task to a locally-hosted model
# instead of burning online Anthropic tokens. CROSS-PLATFORM (card b097b578): it talks
# only to the Ollama HTTP API, which is identical on Linux, WSL and macOS -- on Linux/WSL
# the GPU path is CUDA (the fleet host is a GTX 1660 Ti), on macOS Ollama uses Metal
# automatically. Only the "how to start Ollama" HINT is platform-specific; see
# detect_platform() below. Nothing else branches on the OS.
# Use for cheap, well-scoped jobs: MarkdownV2/JSON escaping, text reformat,
# log/email triage, dedup, short summaries, classification, i18n string drafts.
# NOT for high-stakes reasoning, security gates, or anything that ships unreviewed.
#
# The active model is read at call time from store/local-llm-model (one line),
# so the model is swappable/updatable centrally without touching this script or
# any agent. Update the model with:  ollama pull <name>  (then edit that file).
#
# USAGE:
#   local-llm.sh "your prompt"                 # prompt as arg
#   echo "your prompt" | local-llm.sh          # prompt on stdin
#   local-llm.sh --task escape "raw text"      # apply a named task template
#   local-llm.sh --system "You are X" "prompt" # custom system prompt
#   local-llm.sh --model llama3.1:8b "prompt"  # one-off model override
#   local-llm.sh --health                      # check Ollama + active model
#   local-llm.sh --list                        # list locally available models
#
# Exit codes: 0 ok | 2 ollama down | 3 model missing | 4 bad usage | 5 api error |
#             6 gpu lock busy (contention, not a generation failure -- card ea931c14)
# No secrets are embedded; this talks only to a LOOPBACK Ollama -- enforced at startup
# (require_loopback_ollama_host), not merely intended. Deliberate remote use must set
# LOCAL_LLM_ALLOW_REMOTE_HOST=1, which is loud on every call.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# STATE_DIR vs HERE (card b536501e). HERE is where this FILE lives; STATE_DIR is where the RUNNING
# INSTALL's dashboard state lives. They are the same in the install and different in every agent
# worktree, which is the whole point -- see store/local-llm-state-dir.sh for the defect this closes.
# Everything the dashboard WRITES is read from STATE_DIR; everything version-controlled that travels
# with the code stays on HERE.
if [ -r "$HERE/local-llm-state-dir.sh" ]; then
  # shellcheck source=/dev/null
  . "$HERE/local-llm-state-dir.sh"
  # NOT `$(resolve ...)`: command substitution is a subshell, and the origin the resolver sets there
  # would not survive it -- announce() keys on that origin, so it would warn on every call.
  resolve_local_llm_state_dir "$HERE"
  STATE_DIR="$LOCAL_LLM_STATE_RESOLVED"
  announce_local_llm_state_dir "local-llm" "$HERE" "$STATE_DIR"
else
  # Missing helper is not a reason to go quiet: without it the kill switch below reads this copy's
  # own directory, which in a worktree holds nothing.
  STATE_DIR="$HERE"
  echo "local-llm: WARNING -- $HERE/local-llm-state-dir.sh is missing, falling back to $HERE for dashboard state; switches may NOT be in force for this call." >&2
fi

OLLAMA_HOST_DEFAULT="http://127.0.0.1:11434"
OLLAMA_HOST="${OLLAMA_HOST:-$OLLAMA_HOST_DEFAULT}"
# Dashboard-written (routes/local-llm.ts atomically writes it) -> STATE_DIR.
MODEL_FILE="$STATE_DIR/local-llm-model"
SKILL_DIR="$HERE/local-llm-skills"
TIMEOUT="${LOCAL_LLM_TIMEOUT:-120}"
# GPU-concurrency guard (card 2026-08-03, Peti driver-update follow-up): the WSL2 GPU-passthrough
# kernel driver (dxgkrnl) crashed the whole VM under sustained/overlapping Ollama GPU load -- this
# serializes generate calls system-wide so only one runs at a time, regardless of how many cards/
# agents try to offload concurrently. Cheap insurance that holds even if a future driver regresses.
GPU_LOCK="${LOCAL_LLM_GPU_LOCK_PATH:-/tmp/local-llm-gpu.lock}"
GPU_LOCK_WAIT="${LOCAL_LLM_LOCK_WAIT:-600}"

# Active-task registration (card 5dcd9bc8): best-effort, fail-open, never blocks/breaks the actual
# model call if the dashboard is down or on a platform that doesn't run it (see DASH_TOKEN_FILE
# check at the call site). Skipped entirely when QUEUE_MANAGED=1 (local-llm-worker.sh passes
# --queue-managed): a worker-claimed call already has a real running row from claimNext(), so
# self-registering here would double-count the same unit of work.
DASH_API="http://127.0.0.1:${WEB_PORT:-3420}/api/local-llm/queue"
DASH_TOKEN_FILE="${LOCAL_LLM_DASH_TOKEN_FILE:-$STATE_DIR/.dashboard-token}"

# GATEWAY MODE (card f3f4b571, F2): Ollama is registered as a freellmapi custom provider
# (store/local-llm.sh's README/DECISIONS entry has the registration call). This switch lets
# this script route generate calls through that gateway ($GATEWAY_API_BASE's /chat/completions,
# OpenAI-compatible) INSTEAD OF Ollama's native /api/generate directly, below. OFF by default
# (absence of the switch file = OFF, same fail-closed-to-the-old-behaviour direction as
# gemini_route_enabled()'s file-presence switch elsewhere in this fleet) -- F3 is the card that
# will actually flip this on in production routing; this card only has to build it, gated, and
# prove the OFF path stays byte-identical (selftest).
GATEWAY_SWITCH_FILE="${LOCAL_LLM_GATEWAY_SWITCH:-$STATE_DIR/local-llm-gateway-enabled.json}"
GATEWAY_API_BASE="${LOCAL_LLM_GATEWAY_API_BASE:-http://127.0.0.1:3001/v1}"
GATEWAY_AUTH_TOKEN_FILE="${LOCAL_LLM_GATEWAY_AUTH_TOKEN_FILE:-/home/neon/.config/freellmapi/auth-token}"

# --- host-platform detection (card b097b578) -----------------------------------------------------
# The Ollama HTTP API is identical on every platform, so ONLY the operator-facing "how do I start it"
# hint differs. Detection is `uname -s` plus the WSL marker, and it is used for MESSAGES ONLY -- no
# code path branches on it, so a wrong guess can never change what the script actually does.
#   Linux + /proc/version contains microsoft -> WSL   (systemd --user unit)
#   Linux                                    -> Linux (systemd --user unit)
#   Darwin                                   -> macOS (Ollama.app, or `ollama serve` from brew)
detect_platform() {
  case "$(uname -s 2>/dev/null || echo unknown)" in
    Darwin) echo macos ;;
    Linux)
      if grep -qi microsoft /proc/version 2>/dev/null; then echo wsl; else echo linux; fi
      ;;
    *) echo unknown ;;
  esac
}
LOCAL_LLM_PLATFORM="${LOCAL_LLM_PLATFORM:-$(detect_platform)}"

# Per-platform "Ollama is down, start it like this" hint. macOS has no systemd: Ollama runs either as
# the menu-bar app or as a plain `ollama serve` (brew install ollama). Homebrew's services wrapper is
# offered as the background option.
ollama_start_hint() {
  case "$LOCAL_LLM_PLATFORM" in
    macos)
      echo "start it: open -a Ollama   (or: ollama serve &   |   brew services start ollama)"
      ;;
    wsl | linux)
      echo "start it: systemctl --user start ollama"
      ;;
    *)
      echo "start it: run 'ollama serve' (or your platform's Ollama service)"
      ;;
  esac
}

# ONE opinion about which model is active, and it is this file -- no reader carries its own fallback.
# Before this, THREE files carried FOUR different literals and they DISAGREED: this one fell back to
# the general `qwen2.5:7b` while local-llm-bench.sh and quota-bridge.py fell back to the CODER build.
# So a missing config did not degrade to a known state -- it silently started asking a non-coding
# model for code while the bench and the quota bridge still reported on the coder model, and nothing
# errored. A loud failure is the only safe answer: the config is written by first-run, and using the
# local LLM before that step has run is itself the bug.
read_model() {
  if [[ -f "$MODEL_FILE" ]]; then
    local m; m="$(tr -d '[:space:]' < "$MODEL_FILE" | head -c 200)"
    if [[ -n "$m" ]]; then echo "$m"; return 0; fi
  fi
  die 4 "no model configured ($MODEL_FILE missing or empty) -- run store/first-run-llm.sh"
}

die() { echo "local-llm: $2" >&2; exit "$1"; }

ollama_up() { curl -fsS -m 5 "$OLLAMA_HOST/api/tags" >/dev/null 2>&1; }

# model_pulled MODEL: exact-match check against Ollama's OWN /api/tags listing (fed on stdin),
# replacing the `grep -q "${MODEL%%:*}"` substring test (Cybersec GO 29776 F-A / Cybered NO-GO
# 29789 F-B, card cdde2666, MikroB dispatch msg 17674). The old test searched the needle
# (everything before the model's first colon, as an unanchored basic regex) anywhere in the
# RAW /api/tags response body -- matching JSON keys/digests/families/quantization strings, not
# just model names, and matching ANY locally-pulled model whose name happened to start with that
# prefix. Measured exploitable shape: a locally-pulled model literally named
# "starcoder2-autocomplete" makes "auto" and "auto:chain" pass the old check, and freellmapi's
# own router treats exactly those two strings as "route to the cloud" (isAutoModel: "auto" or an
# "auto:" prefix) -- Cybersec's original F1 (comment 29593) reproduced under one ordinary local
# install. An empty or "." needle matched everything unconditionally.
# This instead: rejects any name containing a character outside the safe set first (defense in
# depth, independent of what Ollama happens to have pulled); canonicalises a missing ":latest"
# suffix the exact way model_switch_state() already does above (so "qwen2.5-coder" and
# "qwen2.5-coder:latest" are the same model on both sides of the comparison); and only accepts an
# EXACT set-membership match against the real model names /api/tags returned, never a substring
# or regex search over the response body.
model_pulled() {
  MODEL="$1" python3 -c '
import json, os, re, sys
name = os.environ["MODEL"]
if not name or not re.fullmatch(r"[A-Za-z0-9._/:-]+", name):
    sys.exit(1)
canon = name if ":" in name else name + ":latest"
try:
    doc = json.load(sys.stdin)
    names = set()
    for m in doc.get("models", []):
        n = m.get("name", "")
        if n:
            names.add(n if ":" in n else n + ":latest")
    sys.exit(0 if canon in names else 1)
except Exception:
    sys.exit(1)
'
}

# card 10c3fbeb: an "ollama down" banner alone can't tell a caller (or a human) whether Ollama
# crashed, or gpu-crashloop-guard.sh deliberately stopped+masked it after a real GPU crash-loop.
# Those are different situations -- one needs `systemctl --user start ollama`, the other needs the
# guard's own restore command -- so when the guard's state flag says it is currently holding the
# service down, say so alongside the down banner instead of leaving the caller to guess.
GPU_GUARD_MASKED_FLAG="${STATE_DIR}/.gpu-crashloop-guard-masked.json"
gpu_guard_mask_note() {
  [[ -f "$GPU_GUARD_MASKED_FLAG" ]] || return 0
  # card 10c3fbeb follow-up (Cybered LOW finding, komment 4327): units/reason/restore come from a
  # flag file gpu-crashloop-guard.sh writes, but this banner is read by fleet AGENTS, so an ANSI
  # escape or an embedded newline here could forge a second, fake instruction-looking banner line.
  # Strip control (Cc, covers ESC/CR/LF), format (Cf, covers BIDI overrides) and line/paragraph
  # separator (Zl/Zp, covers U+2028/U+2029 -- card dfb1f873, Cybered F2: not Cc/Cf, but Python's
  # own str.splitlines() treats them as line breaks, so a consumer splitting on that instead of
  # "\n" could still see a forged second banner line) chars, coerce non-string JSON values to
  # their repr first, then cap length -- before any of it is printed.
  python3 -c '
import json, sys, unicodedata

def clean(v, limit=200):
    s = v if isinstance(v, str) else repr(v)
    s = "".join(ch for ch in s if unicodedata.category(ch) not in ("Cc", "Cf", "Zl", "Zp"))
    return s[:limit]

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        d = json.load(fh)
    units = clean(d.get("units", "?"))
    reason = clean(d.get("reason", "?"))
    restore = clean(d.get("restore", ""))
    print(f" [gpu-crashloop-guard has MASKED {units!r} ({reason}) -- restore: {restore}]", end="")
except Exception:
    pass
' "$GPU_GUARD_MASKED_FLAG" 2>/dev/null
}

# --- OLLAMA_HOST is a switch, so it gets checked (card 0d2be5e5, Cybersec on the 8417fa5e gate) --
# The variable was overridable with no validation at all. That mattered little while this path
# carried code fragments, but the specialist routing changed what flows through it: --task
# morning-brief / daily-log / board-reconcile / tg-draft now pass the owner's email and calendar
# content and the whole kanban state. A remote value would have made every morning brief a silent
# outbound transfer, and nothing in the script would have said so.
#
# Enforcing loopback also restores a premise the script ALREADY depends on further down, where the
# generate call's exit status is interpreted: "curl itself (this fixed, well-formed invocation:
# static OLLAMA_HOST ...) never legitimately exits 1". Measured here: with an unknown scheme
# (xyzzy://, notaproto://) curl DOES exit 1 -- CURLE_UNSUPPORTED_PROTOCOL -- and this script then
# reports `die 6 "gpu lock busy ... (not a generation failure)"`, on which local-llm-worker.sh
# abstains and REVERTS the attempt count. A single typo in the scheme would therefore retry for
# ever instead of failing. Constraining the host is what makes that reasoning sound.
#
# Fail-closed on anything not provably loopback, including the shapes that look local but are not
# (userinfo smuggling `http://127.0.0.1@elsewhere/`, a suffix like `127.0.0.1.example.com`).
local_llm_host_is_loopback() {
  local url="$1" hostpart
  case "$url" in
    http://*|https://*) ;;
    *) return 1 ;;                      # a non-http scheme is both an egress and an exit-code risk
  esac
  hostpart="${url#*://}"
  hostpart="${hostpart%%/*}"            # drop path
  hostpart="${hostpart%%\?*}"          # drop query
  # Card ae373c8b (Cybersec on 0d2be5e5): the FRAGMENT has to go too, and BEFORE the userinfo
  # strip. `http://host.invalid#@127.0.0.1/` otherwise leaves `host.invalid#@127.0.0.1`, the
  # strip below takes everything after the last @, and a hostile host is waved through as
  # "loopback". Measured with curl -v: that URL really resolves `host.invalid` -- the fragment
  # never reaches the wire, so the gate's verdict and curl's destination disagreed exactly
  # where it matters. Worse than a plain miss: the log said "(loopback, non-default)", the
  # reassuring line, instead of the loud WARNING the real escape hatch prints.
  hostpart="${hostpart%%#*}"            # drop fragment
  # NOT stripped, deliberately: a BACKSLASH. `http://evil.example.com\@127.0.0.1/` looks like
  # the same trick, but `curl -v` shows it resolving 127.0.0.1 -- curl reads the backslash as
  # part of the USERINFO, not as an authority terminator. Treating it like `/` here would
  # refuse a URL that genuinely reaches loopback. Measured against curl, not assumed from the
  # URL spec, because it is curl that makes the connection.
  hostpart="${hostpart##*@}"            # drop userinfo: the authority is what comes AFTER the last @
  case "$hostpart" in
    \[*\]*) hostpart="${hostpart#\[}"; hostpart="${hostpart%%\]*}" ;;   # [::1]:11434
    *)        hostpart="${hostpart%%:*}" ;;                            # host:port
  esac
  hostpart="$(printf '%s' "$hostpart" | tr '[:upper:]' '[:lower:]')"
  # Exact matches only. A prefix test like 127.* would accept 127.0.0.1.example.com.
  [[ "$hostpart" == "localhost" || "$hostpart" == "::1" ]] && return 0
  [[ "$hostpart" =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] && return 0
  return 1
}

require_loopback_ollama_host() {
  if local_llm_host_is_loopback "$OLLAMA_HOST"; then
    # Named even when allowed, whenever it is not the default: a hijacked-but-still-loopback value
    # (a different port, say) should not be invisible either. This is the card's "log it once".
    [[ "$OLLAMA_HOST" == "$OLLAMA_HOST_DEFAULT" ]] \
      || echo "local-llm: OLLAMA_HOST=$OLLAMA_HOST (loopback, non-default)" >&2
    return 0
  fi
  if [[ "${LOCAL_LLM_ALLOW_REMOTE_HOST:-}" == "1" ]]; then
    echo "local-llm: WARNING -- OLLAMA_HOST=$OLLAMA_HOST is NOT loopback and LOCAL_LLM_ALLOW_REMOTE_HOST=1 is set." >&2
    echo "local-llm: WARNING -- prompt content LEAVES THIS MACHINE, including --task payloads that carry email, calendar and kanban state." >&2
    return 0
  fi
  die 4 "OLLAMA_HOST=$OLLAMA_HOST is not loopback -- refusing to send prompt content off this machine (--task payloads carry email/calendar/kanban state). Use a 127.0.0.0/8, localhost or ::1 URL, or set LOCAL_LLM_ALLOW_REMOTE_HOST=1 deliberately."
}

require_loopback_ollama_host

# Usage metering (fail-open, metadata only -- NEVER the prompt/content).
# One TSV line per real model invocation: epoch \t caller \t task \t model \t ms \t status
# STATE_DIR, not HERE: the dashboard reads this file from the INSTALL store (routes/local-llm.ts
# USAGE_FILE), so a worktree copy writing beside itself would keep its calls out of the usage and
# metering views entirely -- the same install-owned-data-resolved-script-relative class as the
# kill switch above, with a metrics consequence instead of a security one.
# LOCAL_LLM_USAGE_LOG override (card 35ca2aae): a selftest that deliberately drives this script
# with a fake model to test the failure path has no way to keep that synthetic row out of the
# LIVE production ledger otherwise -- measured, this is exactly how board-reconcile/morning-brief/
# summarize/daily-log picked up a 140/152 "fail" rate (store/local-llm-model-routing.selftest.sh
# and the freellm-first selftest both call generate with FAKE_MODEL against this same hardcoded
# path). Defaults to the live path unchanged, same override shape as LOCAL_LLM_MODEL_ROUTING_FILE
# above -- never a new default, only a way for a test to point elsewhere.
USAGE_LOG="${LOCAL_LLM_USAGE_LOG:-$STATE_DIR/local-llm-usage.log}"

# Card 14e32b11: both GEN_CMD and GATEWAY_CMD below call log_usage with a bare "err" for every
# non-busy failure, regardless of WHY curl (or the `timeout` wrapper around it) failed -- a
# connection refused, a DNS failure, a timeout and an HTTP error all landed in the ledger as the
# single string "err", so fail_reason could never answer "which of these happened" (measured:
# 100% of this task's real, non-selftest failures were 'err', the dashboard-audit finding this
# card exists to fix). Maps the curl/flock/timeout exit code actually available at each call site
# to a specific reason string instead. Never returns the bare "err" literal: an exit code this
# map does not name still comes back as "err_<code>", so the exit code itself (not just a bucket)
# survives into fail_reason for any case not enumerated below.
fail_reason_for_rc() { # $1=exit code from the failed curl/timeout invocation (never flock's rc=1, that's "busy" and handled separately by the caller)
  case "$1" in
    6)  echo dns ;;            # curl: couldn't resolve host
    7)  echo conn_refused ;;   # curl: couldn't connect (e.g. ollama down between the health check and this call)
    22) echo http_error ;;     # curl -fsS: HTTP response >=400 (exact status not available with -f, see card note if this needs sharpening further)
    28) echo timeout ;;        # curl: operation timed out (-m "$TIMEOUT")
    124|137) echo timeout ;;   # `timeout -k` escalation (SIGTERM then SIGKILL) killed a hung curl+flock chain
    *) echo "err_$1" ;;
  esac
}

log_usage() { # $1=status(ok|err|busy)  $2=elapsed_ms  $3=eval_count  $4=prompt_eval_count  $5=eval_duration_ms  $6=ledger fail_reason override (optional, defaults to $1; card 14e32b11 -- keeps the USAGE_LOG status column's existing ok/err/busy values unchanged, since src/web/routes/local-llm.ts's buildUsage() counts any non-literal-"err" status as ok)
  # Strip TAB/NEWLINE from free-text fields so a caller/task/source value can never
  # inject extra TSV columns or fake rows (metric-integrity hardening; Cybersec LOW).
  # LOG_TASK is the label ONLY (card ea3e4270). --task also picks a prompt template and is subject to
  # the dashboard's per-category switch, so a caller that just wants the metric to say what this call
  # WAS cannot use it without changing what the model receives. Measured consequence of not having
  # this: the fleet's whole dispatch-offload path logged as `chat` (median 35s, 941 output tokens --
  # real drafting work), so "the share of task=code" measured who typed a flag, not what ran.
  local c="${CALLER:-direct}" t="${LOG_TASK:-${TASK:-chat}}" s="${SOURCE:-bare}" m="$MODEL"
  c="${c//[$'\t\n']/_}"; t="${t//[$'\t\n']/_}"; s="${s//[$'\t\n']/_}"; m="${m//[$'\t\n']/_}"
  # Column 10 (eval_duration_ms, card b21deb9a) is Ollama's OWN measured generation time, separate
  # from column 5 ($2, wall time): $2 also counts GPU-lock queueing (up to GPU_LOCK_WAIT seconds),
  # so deriving tokens/s from it would understate real throughput under contention. A row written
  # before this column existed has no field 10 at all; the reader (parseUsageRows) treats that the
  # same as 0, i.e. "speed unknown", never a guess.
  { printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$(date +%s 2>/dev/null || echo 0)" "$c" "$t" "$m" "${2:-0}" "$1" "$s" "${3:-0}" "${4:-0}" "${5:-0}" \
      >> "$USAGE_LOG"; } 2>/dev/null || true
  # Card e96d56c5 (F4): one llm_ledger row per call, same data already gathered above. eval_count +
  # prompt_eval_count (actual local token counts) stands in for claude_token_equiv -- a documented
  # 1:1 estimate, not a precise conversion (none exists yet, see card context). Fail-open by design
  # (llm-ledger-append.py itself never raises); best-effort, never allowed to affect the real result.
  local ledger_ok_flag=(--ok); [[ "$1" == ok ]] || ledger_ok_flag=(--fail --fail-reason "${6:-$1}")
  local ledger_equiv=$(( ${3:-0} + ${4:-0} ))
  python3 "$HERE/llm-ledger-append.py" --agent "$c" --task-type "$t" --provider local --model "$m" \
    "${ledger_ok_flag[@]}" --latency-ms "${2:-0}" --claude-token-equiv "$ledger_equiv" >/dev/null 2>&1 || true
}

MODEL=""; SYSTEM=""; TASK=""; MODE="generate"; CALLER=""; SOURCE="bare"; LOG_TASK=""; QUEUE_MANAGED=0
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)  MODEL="$2"; shift 2 ;;
    --system) SYSTEM="$2"; shift 2 ;;
    --task)   TASK="$2"; shift 2 ;;
    --log-task) LOG_TASK="$2"; shift 2 ;;   # label the usage log only; no template, no gating
    --caller) CALLER="$2"; shift 2 ;;
    --source) SOURCE="$2"; shift 2 ;;
    --queue-managed) QUEUE_MANAGED=1; shift ;;   # worker: skip self-registration, see DASH_API above
    --health) MODE="health"; shift ;;
    --list)   MODE="list"; shift ;;
    -h|--help) MODE="help"; shift ;;
    --) shift; while [[ $# -gt 0 ]]; do ARGS+=("$1"); shift; done ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

# MASTER LOCAL-FIRST-DRAFT SWITCH (card d57d8a01, Peti Telegram 10951) -- the card's own acceptance
# criterion is that every local-first entry point reads this flag AS ITS FIRST STEP. Checked here,
# before ANY model resolution (route_model_for_task/read_model below), not just before the VRAM
# guard: read_model() dies loudly on a missing model config (by design, see its own comment), and on
# a host where no model has ever been configured yet that die would fire BEFORE the switch was ever
# consulted -- the caller would see "no model configured" instead of "this call belongs online",
# which is the wrong answer when the switch is simply off. Only gates `generate` (the mode that
# actually dispatches to the local model); --health/--list are diagnostics, not drafts, and stay
# unaffected. Missing helper -> skipped, same direction as every other "missing guard" case in this
# file.
if [[ "$MODE" == "generate" ]] && [[ -f "$HERE/local-first-draft-check.sh" ]]; then
  . "$HERE/local-first-draft-check.sh"
  if ! local_first_draft_enabled; then
    echo "local-llm: local-first-draft is OFF (dashboard switch) -- this call belongs online" >&2
    exit 9
  fi
fi

# PER-TASK MODEL ROUTING (card baf1b1b0, Peti kerese 2026-09-02): explicit --model always wins
# (checked first, below); otherwise, if --task names a template with an entry in
# local-llm-model-routing.json's "overrides", that model is used INSTEAD of the plain default --
# today this exists so the ~4 templates that require actual Hungarian output (grep -l -i
# 'hungarian\|magyar' store/local-llm-skills/*.txt) can route to a different local model than the
# fast default. Fails OPEN to read_model()'s default on ANY problem (missing file, bad JSON, no
# --task, no matching entry) -- same philosophy as the disabledCategories check below: a routing
# config is an opt-in override, never a new way for the primary call path to break.
# The config path is overridable so a test can point at its own file (card 89f4c28d). Before this,
# the only way to exercise routing was to SWAP THE LIVE CONFIG out and back -- and its selftest said
# so: "this IS the file the running fleet uses". A cleanup trap restored it on a normal exit but not
# on SIGKILL, and the suite that would run it executes during landings, which do get killed. That
# left a path where 18 agents' routing config stays replaced by a file naming a nonexistent model.
# Unset, the behaviour is byte-identical to before -- this adds a way to point elsewhere, never a
# new default.
route_model_for_task() {
  local task="$1" cfg="${LOCAL_LLM_MODEL_ROUTING_FILE:-$HERE/local-llm-model-routing.json}"
  [[ -z "$task" || ! -f "$cfg" ]] && return 0
  TASK="$task" CFG="$cfg" python3 -c '
import json, os
try:
    with open(os.environ["CFG"]) as f:
        cfg = json.load(f)
    m = (cfg.get("overrides") or {}).get(os.environ["TASK"])
    if m: print(m)
except Exception:
    pass
' 2>/dev/null
}
if [[ -z "$MODEL" ]]; then
  ROUTED="$(route_model_for_task "$TASK")"
  if [[ -n "$ROUTED" ]]; then MODEL="$ROUTED"; else MODEL="$(read_model)"; fi
fi

# PER-MODEL KILL SWITCH (card 5d151091, pair-FE 5dd4a211). Peti switches a model off from the
# dashboard (Lokális LLM -> modell sor kapcsolója), which writes store/local-llm-model-disabled.json;
# this is where that becomes enforcement. Deliberately the LAST step of model selection -- after an
# explicit --model, after the per-task routing override, after the default -- so no path can reach
# the model around it.
#
# It STOPS, it does not substitute. A silent fallback to another model is exactly the fail-open this
# card exists to prevent: the caller would get a draft from a model the operator switched off and
# have no way to know. Exit 9 is the fleet's established "this task belongs online" code (the same
# one a disabled --task category returns), so local-llm-rag.sh and the queue worker already route the
# caller back to online Claude without a new convention.
#
# Fail direction: NO file means nothing was ever disabled (the normal state) and the call proceeds. A
# file that exists but cannot be parsed is state we cannot determine, so it also routes online, loudly
# -- naming the file, because the only way to produce one is to hand-edit it (the API writes atomically).
model_switch_state() {
  MODEL="$1" CFG="$STATE_DIR/local-llm-model-disabled.json" python3 -c '
import json, os
name = os.environ["MODEL"]
canon = name if ":" in name else name + ":latest"
cfg = os.environ["CFG"]
if not os.path.exists(cfg):
    print("OK")
else:
    try:
        with open(cfg) as f:
            doc = json.load(f)
        models = doc["disabledModels"]
        if not isinstance(models, dict):
            raise ValueError("disabledModels is not an object")
        keys = {(k if ":" in k else k + ":latest") for k in models}
        print("DISABLED" if canon in keys else "OK")
    except Exception:
        print("UNREADABLE")
' 2>/dev/null || echo "UNREADABLE"
}

if [[ "$MODE" == "generate" ]]; then
  # VRAM choke-point (card 234306ca, plan-grilling GO-WITH-CHANGES, MikroB decision comment 6511).
  # Defense-in-depth ALONGSIDE each dispatcher's own direct vram-guard-check.sh call (card f9bad591's
  # option A, kept as-is this round) -- this is what protects a FUTURE dispatcher that forgets its
  # own pre-check, since every caller of `generate` passes through here regardless. Reuses the
  # EXISTING exit-6 "gpu busy" convention (see the flock-timeout `die 6` below) rather than inventing
  # a new signal: to a caller, "not enough VRAM right now" and "the lock is contended right now" are
  # both "the GPU is not available for this call right now", and none of the 6 dispatchers check a
  # SPECIFIC exit code from their own vram-guard-check.sh call (measured: all six test `-ne 0`), so
  # reusing 6 costs nothing and teaches nothing new.
  VRAM_GUARD="${LOCAL_LLM_VRAM_GUARD:-$HERE/vram-guard-check.sh}"
  if [[ -f "$VRAM_GUARD" ]]; then
    vram_rc=0
    vram_line="$(bash "$VRAM_GUARD" 2>/dev/null)" || vram_rc=$?
    if [[ "$vram_rc" -ne 0 ]]; then
      # The guard's OWN descriptive line, VERBATIM (MikroB's explicit requirement, comment 6511): the
      # text must not be lost just because this check now also runs inside local-llm.sh. A dispatcher
      # that already has its own direct call (option A) still gets the same line from that call; a
      # future one that does not gets it here instead, on stderr, same as every other die() message.
      echo "local-llm: ${vram_line:-no output from the vram guard} (rc=$vram_rc) -- this call belongs online" >&2
      exit 6
    fi
  else
    # Card 234306ca Cybersec F1 (Gate-SHA 9b7c73ae): a MISSING guard at the default path (e.g. after
    # a rename/rebrand of vram-guard-check.sh or its directory) used to fall straight through here
    # with no trace at all -- every test still went green (4/4, 19/19) because they all pass their
    # own LOCAL_LLM_VRAM_GUARD override, so none of them ever exercised the real default path.
    # DECISION (recorded in DECISIONS.md, this card): warn-and-continue, not fail-closed. Flipping
    # this to fail-closed would contradict local-llm-vram-choke-point.test.ts's own, deliberately
    # pinned "a MISSING guard binary does not block generate (fail-open on absence, matching every
    # dispatcher)" case -- the choke point's whole purpose is a defense-in-depth BACKSTOP behind each
    # dispatcher's own direct vram-guard-check.sh call, not a second, stricter gate with its own
    # failure mode. The fix is making the silence visible, not changing what it decides.
    echo "local-llm: vram guard not found at '$VRAM_GUARD' -- VRAM choke-point skipped, call proceeds unchecked (set LOCAL_LLM_VRAM_GUARD if it moved)" >&2
  fi
  case "$(model_switch_state "$MODEL")" in
    DISABLED)
      echo "local-llm: model '$MODEL' is DISABLED from the dashboard (Lokális LLM -> a modell sorának kapcsolója) -- this call belongs online. Enable it there, or pass --model with an enabled model." >&2
      exit 9 ;;
    UNREADABLE)
      echo "local-llm: cannot read $STATE_DIR/local-llm-model-disabled.json, so it is unknown whether '$MODEL' is disabled -- routing this call online. Fix or delete that file." >&2
      exit 9 ;;
  esac
fi

if [[ "$MODE" == "help" ]]; then
  sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
fi

if [[ "$MODE" == "health" ]]; then
  if ollama_up; then
    have=$(curl -fsS -m 5 "$OLLAMA_HOST/api/tags" | python3 -c "import json,sys; print('yes' if any(m.get('name','').split(':')[0]==sys.argv[1].split(':')[0] for m in json.load(sys.stdin).get('models',[])) else 'no')" "$MODEL" 2>/dev/null || echo "?")
    echo "ollama: UP ($OLLAMA_HOST)"
    echo "platform: $LOCAL_LLM_PLATFORM  (override with LOCAL_LLM_PLATFORM=macos|linux|wsl)"
    echo "active model: $MODEL  (present locally: $have)"
    exit 0
  else
    echo "ollama: DOWN ($OLLAMA_HOST) [$LOCAL_LLM_PLATFORM] -- $(ollama_start_hint)$(gpu_guard_mask_note)"
    exit 2
  fi
fi

if [[ "$MODE" == "list" ]]; then
  ollama_up || die 2 "ollama down at $OLLAMA_HOST$(gpu_guard_mask_note)"
  curl -fsS -m 10 "$OLLAMA_HOST/api/tags" | python3 -c "import json,sys; [print(m['name'], f\"({round(m.get('size',0)/1e9,1)}GB)\") for m in json.load(sys.stdin).get('models',[])]"
  exit 0
fi

# ---- generate mode ----
# Gather prompt: args joined, or stdin if no args
if [[ ${#ARGS[@]} -gt 0 ]]; then
  PROMPT="${ARGS[*]}"
else
  if [[ -t 0 ]]; then die 4 "no prompt (pass as arg or pipe via stdin); see --help"; fi
  PROMPT="$(cat)"
fi
[[ -z "${PROMPT// }" ]] && die 4 "empty prompt"

# Optional named task template (store/local-llm-skills/<task>.txt); {{INPUT}} is replaced.
if [[ -n "$LOG_TASK" ]]; then
  [[ "$LOG_TASK" =~ ^[a-z0-9_-]{1,64}$ ]] || die 4 "invalid --log-task name '$LOG_TASK' (allowed: a-z 0-9 _ -, max 64)"
fi

if [[ -n "$TASK" ]]; then
  # Charset allowlist BEFORE the path join (card 2de47a4e; mirrors isValidCategoryName in
  # src/web/routes/local-llm.ts from 18a0acb9): every real category name is kebab/snake-case, so a
  # strict allowlist stops a '../'-bearing --task value from escaping SKILL_DIR before it is joined
  # into a path. Fail-closed -- no filesystem probe on a malformed name; keeps this shell entry point
  # consistent with the API route (two entry points, one policy).
  [[ "$TASK" =~ ^[a-z0-9_-]{1,64}$ ]] || die 4 "invalid --task name '$TASK' (allowed: a-z 0-9 _ -, max 64)"
  TPL="$SKILL_DIR/$TASK.txt"
  [[ -f "$TPL" ]] || die 4 "unknown --task '$TASK' (no $TPL)"
  # Card 0c054ebf: per-category on/off toggle from the dashboard. Enforced HERE (the one place
  # every --task caller funnels through, direct or via local-llm-rag.sh) so the toggle is not
  # decorative. Same config file the offload-config/categories endpoints read+write; a bad/missing
  # config fails OPEN (treat as enabled) so a config hiccup never silently blocks all offload --
  # the toggle is an opt-out, not a fail-closed gate. Exit 9 matches local-llm-rag.sh's --auto
  # "ROUTE=online" code: to a caller, a disabled category is the same signal as "do this online".
  DISABLED_CHECK="$(TASK="$TASK" CFG="$STATE_DIR/local-llm-offload-active.json" python3 -c '
import json, os
task = os.environ["TASK"]
try:
    with open(os.environ["CFG"]) as f:
        cfg = json.load(f)
    disabled = cfg.get("disabledCategories") or []
    print("DISABLED" if task in disabled else "OK")
except Exception:
    print("OK")
' 2>/dev/null)"
  if [[ "$DISABLED_CHECK" == "DISABLED" ]]; then
    echo "local-llm: category '$TASK' is disabled from the dashboard (Lokális LLM -> Kategóriák) -- this call belongs online" >&2
    exit 9
  fi
  # split template: first a system line block until a line '---', then user template
  SYS_FROM_TPL="$(awk '/^---$/{exit} {print}' "$TPL")"
  USER_TPL="$(awk 'f{print} /^---$/{f=1}' "$TPL")"
  [[ -z "$SYSTEM" ]] && SYSTEM="$SYS_FROM_TPL"
  # `&` IS SPECIAL IN THE REPLACEMENT HALF OF ${var//pat/rep} (card a3b4e0f4). Bash expands a bare
  # `&` there to the text the pattern matched, so an input containing `cd X && grep foo` reached the
  # model as `cd X {{INPUT}}{{INPUT}} grep foo` -- the caller's own command mangled into the
  # placeholder's name, silently, with no error anywhere. Measured on bash 5.3.9 while testing this
  # card's new template; it hits EVERY --task template, not one, because this is the single
  # substitution site for all of them.
  #
  # BOTH escapes are needed, in this order. The replacement half also honours `\` as an escape, so
  # escaping only the ampersands corrupts an input that already contains `\&` (printf '%s' '\&' is a
  # real shape in a command corpus): `\&` would become `\\&`, i.e. a literal backslash followed by a
  # still-special `&`. Backslashes first, ampersands second, and both round-trip. The test file
  # local-llm-template-input-ampersand.test.ts runs THIS line, so it fails if either is dropped --
  # it is what caught the `\&` case above.
  ESCAPED_INPUT="${PROMPT//\\/\\\\}"
  PROMPT="${USER_TPL//\{\{INPUT\}\}/${ESCAPED_INPUT//&/\\&}}"
fi

# FREELLM-FIRST CAPTURE (card a8e6362e, part of ec34da99): snapshot the task-templated prompt
# BEFORE the Ollama-specific skill-pack prepend just below touches $PROMPT. freellm-call.sh
# prepends its OWN pack for the same --task name (its own F8 block, same mechanism), so handing
# it the already-packed $PROMPT would double the pack text. SYSTEM has no separate field in
# freellm-call.sh's single-message request, so it is folded into the text here, same as this
# fleet's other single-message callers.
FREELLM_FIRST_PROMPT="$PROMPT"
[[ -n "$SYSTEM" ]] && FREELLM_FIRST_PROMPT="$SYSTEM"$'\n\n'"$FREELLM_FIRST_PROMPT"

# F8 skill pack (card 2746165b, phase 82a113ba): prepend the compiled rule+pitfall pack for
# this task type (store/llm-skill-packs/<task>.txt, built by llm-skill-pack-build.py from the
# F3 route-table task types). TASK is already charset-validated above when non-empty; an empty
# TASK (bare chat/no --task) falls back to the generic "default" pack. Best-effort: a missing
# pack directory or file just skips the prepend, same fail-open philosophy as log_usage below --
# this never blocks the actual model call.
PACK_TASK="${TASK:-default}"
PACK_DIR="$HERE/llm-skill-packs"
PACK_FILE="$PACK_DIR/$PACK_TASK.txt"
[[ -f "$PACK_FILE" ]] || { PACK_TASK="default"; PACK_FILE="$PACK_DIR/default.txt"; }
if [[ -f "$PACK_FILE" ]]; then
  PACK_SHA="$(sha256sum "$PACK_FILE" 2>/dev/null | cut -c1-12)"
  PROMPT="$(cat "$PACK_FILE")"$'\n\n---\n\n'"$PROMPT"
  printf '%s\t%s\t%s\tlocal\tpack=%s@%s\n' "$(date +%s)" "${CALLER:-direct}" "$PACK_TASK" "$PACK_TASK" "$PACK_SHA" \
    >> "$HERE/llm-skill-pack-usage.log" 2>/dev/null || true
fi

# FREELLM-FIRST FOR FLEET-TECHNICAL SUMMARIES ONLY (card a8e6362e, part of ec34da99; RESCOPED by
# CYBERSEC NO-GO 41231 + MikroB decision 41232 after the original morning-brief/daily-log version
# landed owner personal data on a stubbed third-party gateway -- see F-1/F-2 in that NO-GO).
#
# morning-brief and daily-log are PERMANENTLY OFF this route: they carry the owner's calendar/
# email/personal text by nature, and freellm-call.sh's own content gate only matches STRUCTURED
# identifiers (email/phone/secret shapes), not names/addresses/health/legal/family text -- measured
# live by cybersec2 against the real scripts. The default allowlist below is therefore scoped to
# --task templates whose INPUT IS, by construction, fleet-technical: kanban board/card/verdict
# state (board-reconcile) and build/test log lines (log-summary). Overridable, same as before, but
# the override is an operator's explicit choice, not this script's default.
#
# THREE independent fail-closed gates, all required, in this order (cheapest/least-network first):
#   1. the platform setting FREELLM_FIRST_SUMMARIES_ENABLED (src/config-registry.ts) is "1" --
#      checked over the dashboard API (freellm_first_summaries_enabled below), default OFF, and
#      ANY failure to reach/parse it (dashboard down, no token, bad JSON) is treated as OFF. This
#      is the F-4 requirement: a registered, ownable platform setting, not a bare file flag.
#   2. --task is in the (now fleet-technical-only) allowlist.
#   3. store/owner-pii-gate.py (F-1/F-2: a SEPARATE detector for names/address/health/legal/
#      family/calendar text that freellm-call.sh's own structured-identifier gate does not cover)
#      finds nothing in the task-templated prompt. ANY nonzero exit (hit, or the script itself
#      missing/broken) fails closed -- skip freellm-first, same as a content-gate refusal.
# Only after all three pass does freellm-call.sh run (it still runs its OWN switch + secret/PII
# gate unconditionally, same as every other caller -- this is additive, not a replacement).
# Deliberately NOT a call into offload-dispatch.sh's is_freellm_blocked/cooldown machinery: that
# gate is a kanban-PROJECT allowlist keyed off a card's title/tags/labels, and there is no project
# behind a plain board-reconcile/log-summary prompt.
#
# F-5 (provenance): a successful freellm-first draft is prefixed with a one-line provenance marker
# naming the provider/model and the caller who must verify it, so it travels with the text even if
# the caller discards stderr.
SETTINGS_API="${LOCAL_LLM_SETTINGS_API:-http://127.0.0.1:${WEB_PORT:-3420}/api/settings}"
OWNER_PII_GATE="${LOCAL_LLM_OWNER_PII_GATE:-$HERE/owner-pii-gate.py}"

# CYBERSEC NO-GO 41558 F-3: LOCAL_LLM_SETTINGS_API let a caller point the settings lookup (and
# the dashboard Bearer token sent with it) at an arbitrary URL. Only a loopback host may receive
# the token; anything else fails closed (same as every other check in this function) and the
# token file is never even opened for a non-loopback target.
freellm_first_settings_api_is_loopback() {
  SETTINGS_API="$SETTINGS_API" python3 -I -c '
import os, sys
from urllib.parse import urlparse
u = urlparse(os.environ["SETTINGS_API"])
host = (u.hostname or "").lower()
sys.exit(0 if host in ("127.0.0.1", "localhost", "::1") else 1)
' 2>/dev/null
}

# Fail-closed: no readable dashboard token, a non-loopback settings URL, an unreachable dashboard,
# or a response that does not parse as "the FREELLM_FIRST_SUMMARIES_ENABLED entry's value is
# exactly '1'" all mean OFF. Same header-file-not-argv pattern as the existing QUEUE_HDR_FILE block
# above (the token must never be visible via /proc/<pid>/cmdline).
freellm_first_summaries_enabled() {
  freellm_first_settings_api_is_loopback || return 1
  [[ -r "$DASH_TOKEN_FILE" ]] || return 1
  local hdr
  hdr="$(mktemp)" && chmod 600 "$hdr" || return 1
  printf 'Authorization: Bearer %s\n' "$(cat "$DASH_TOKEN_FILE" 2>/dev/null)" > "$hdr"
  local body
  body="$(curl -fsS -m 5 "$SETTINGS_API" -H "@$hdr" 2>/dev/null)"
  local curl_rc=$?
  rm -f "$hdr"
  [[ "$curl_rc" -eq 0 ]] || return 1
  SETTINGS_BODY="$body" python3 -I -c '
import json, os, sys
try:
    doc = json.loads(os.environ["SETTINGS_BODY"])
    for row in doc.get("settings", []):
        if row.get("key") == "FREELLM_FIRST_SUMMARIES_ENABLED":
            sys.exit(0 if str(row.get("value")) == "1" else 1)
except Exception:
    pass
sys.exit(1)
' 2>/dev/null
}

# `${VAR-default}`, no colon: an explicitly-set EMPTY value must disable the attempt entirely
# (the opt-out an operator would reach for), not fall back to the default like `${VAR:-default}`
# would -- only a genuinely UNSET var gets the default.
FREELLM_FIRST_TASKS="${LOCAL_LLM_FREELLM_FIRST_TASKS-board-reconcile log-summary}"
FREELLM_CALL_SCRIPT="${LOCAL_LLM_FREELLM_CALL:-$HERE/freellm-call.sh}"
# CYBERSEC NO-GO 41558 F-1: LOCAL_LLM_FREELLM_FIRST_TASKS fully REPLACES the allowlist above, so
# an operator (or anyone who can set the agent's env) could re-add morning-brief/daily-log through
# it -- MikroB's decision 41559 requires the exclusion to hold with NO env var or config able to
# lift it. This deny check is hardcoded, reads no env var, and runs before the (overridable) allow
# check, so no value of FREELLM_FIRST_TASKS can route either task through freellm.
FREELLM_FIRST_HARD_DENY="morning-brief daily-log"
freellm_first_eligible() {
  local t="$1" x
  [[ -z "$t" ]] && return 1
  for x in $FREELLM_FIRST_HARD_DENY; do [[ "$x" == "$t" ]] && return 1; done
  for x in $FREELLM_FIRST_TASKS; do [[ "$x" == "$t" ]] && return 0; done
  return 1
}
if freellm_first_eligible "$TASK" && [[ -x "$FREELLM_CALL_SCRIPT" ]] && freellm_first_summaries_enabled; then
  OWNER_PII_RC=0
  if [[ -x "$OWNER_PII_GATE" ]]; then
    printf '%s' "$FREELLM_FIRST_PROMPT" | python3 -I "$OWNER_PII_GATE" >/dev/null 2>&1 || OWNER_PII_RC=$?
  else
    OWNER_PII_RC=1
    echo "local-llm: freellm-first: owner-pii-gate not found/executable at $OWNER_PII_GATE -- failing closed, skipping" >&2
  fi
  if [[ "$OWNER_PII_RC" -eq 0 ]]; then
    # `|| FREELLM_FIRST_RC=$?`, not a bare `FREELLM_FIRST_RC=$?` after the assignment: this script
    # runs under `set -e`, and a plain `var=$(failing_cmd)` is a simple command whose own nonzero
    # status trips -e immediately, before the next line ever runs -- same reasoning as GEN_CMD's
    # `|| { gen_rc=$?; ... }` further down in this file. Measured: without this, any
    # freellm-call.sh failure (the expected, common case once real PII-bearing prompts hit its
    # content gate) killed the whole script instead of falling through to Ollama.
    FREELLM_FIRST_RC=0
    FREELLM_FIRST_OUT=$(printf '%s' "$FREELLM_FIRST_PROMPT" \
      | FREELLM_CALLER="${CALLER:-direct}" FREELLM_TASK_LABEL="$TASK" "$FREELLM_CALL_SCRIPT" 2>/dev/null) || FREELLM_FIRST_RC=$?
    if [[ "$FREELLM_FIRST_RC" -eq 0 && -n "${FREELLM_FIRST_OUT// }" ]]; then
      # ${FREELLM_MODEL:-auto}: this script never sets FREELLM_MODEL itself (that env var belongs
      # to freellm-call.sh, which defaults it to "auto" -- card af8ddbf0); naming the literal
      # default here, rather than inventing a second one, keeps the provenance line honest about
      # what freellm-call.sh actually used unless a caller overrode it.
      echo "[PROVENANCE: provider=freellm model=${FREELLM_MODEL:-auto} draft, verified by ${CALLER:-direct}]"
      echo "$FREELLM_FIRST_OUT"
      exit 0
    fi
    echo "local-llm: freellm-first attempt for --task $TASK skipped/failed (rc=$FREELLM_FIRST_RC) -- falling back to local" >&2
  else
    echo "local-llm: freellm-first attempt for --task $TASK REFUSED by owner-pii-gate (rc=$OWNER_PII_RC) -- falling back to local" >&2
  fi
fi

# GATEWAY MODE (card f3f4b571, F2): a pure switch-file read, no dependency on anything defined
# later in the script -- safe to resolve this early. The actual branch (which DOES depend on
# _elapsed/_queue_finish/log_usage, all defined below) sits right before GEN_CMD further down.
# `|| true` is NOT decoration: this script runs under `set -e`, and when the switch file is
# absent (the default, every call until F3) the `[[ -f ]] &&` chain short-circuits with exit 1 --
# that status is what a plain `VAR="$(...)"` assignment propagates, which would abort the WHOLE
# script right here on every single call. Measured: without `|| true`, the existing (unrelated)
# normal-call-path vitest regressed from pass to fail the moment this line was added.
GATEWAY_ENABLED="$([[ -f "$GATEWAY_SWITCH_FILE" ]] && GATEWAY_SWITCH_PATH="$GATEWAY_SWITCH_FILE" python3 -I << 'PYEOF' 2>/dev/null
import json, os, sys
try:
    with open(os.environ["GATEWAY_SWITCH_PATH"]) as f:
        data = f.read(4097)
    if len(data) > 4096:
        raise ValueError("switch file exceeds the 4096-byte cap")
    d = json.loads(data)
except Exception:
    print("false")
    sys.exit(0)
print("true" if isinstance(d, dict) and d.get("enabled") is True else "false")
PYEOF
)" || true
GATEWAY_ENABLED="${GATEWAY_ENABLED:-false}"

if [[ "$GATEWAY_ENABLED" != "true" ]]; then
  ollama_up || die 2 "ollama down at $OLLAMA_HOST [$LOCAL_LLM_PLATFORM] -- $(ollama_start_hint)$(gpu_guard_mask_note)"
fi

# Build request JSON safely via python (handles all escaping)
#
# SAMPLING PARAMETERS (card 05f8d99c, Cybersec F1). Ollama's defaults sample, and nothing here used
# to override them -- fine for drafting prose, WRONG for a caller that uses the model as a
# classifier inside a control path: the same input returned MECHANICAL/SECURITY/SECURITY/SECURITY/
# MECHANICAL/MECHANICAL over six runs, which makes every score measured through this script one
# draw rather than a measurement. Callers that need a reproducible answer set
# LOCAL_LLM_TEMPERATURE=0 (and a seed); everything else keeps ollama's defaults untouched, so this
# changes no existing behaviour.
REQ=$(SYSTEM="$SYSTEM" MODEL="$MODEL" PROMPT="$PROMPT" python3 -c '
import json,os
# think:false (card baf1b1b0): unconditional, every call. Verified harmless on a non-reasoning
# model (qwen2.5-coder ignores the field, plain curl test 2026-09-02) -- Ollama accepts "think" as
# a generic top-level generate param regardless of whether the loaded model supports reasoning, so
# this needs no per-model list and stays correct automatically if a future model IS a reasoner. A
# reasoning model left at its default emits an unbounded <think>...</think> block before the real
# answer, which breaks every one of the ~80 skill templates that promise "output ONLY X" (measured
# on bigatuna/Qwen3.5-9b-Sushi-Coder-RL, card 4dee0c4a) -- this is the fix for that class of bug.
d={"model":os.environ["MODEL"],"prompt":os.environ["PROMPT"],"stream":False,"think":False}
s=os.environ.get("SYSTEM","")
if s: d["system"]=s
opts={}
t=os.environ.get("LOCAL_LLM_TEMPERATURE","").strip()
sd=os.environ.get("LOCAL_LLM_SEED","").strip()
# Junk is ignored rather than fatal: a bad env value must not take down every local call. The
# caller that cares about determinism verifies it by measuring, not by trusting this line.
if t:
    try: opts["temperature"]=float(t)
    except ValueError: pass
if sd:
    try: opts["seed"]=int(sd)
    except ValueError: pass
if opts: d["options"]=opts
print(json.dumps(d))')

# Millisecond clock -- PORTABLE (card b097b578). GNU date supports %N (nanoseconds); BSD/macOS date
# does NOT and silently emits a literal "N" (e.g. "1785441395N") with exit status 0, so the old
# `|| echo 0` guard never fired and the later arithmetic hit a non-numeric operand -- under
# `set -euo pipefail` that is a hard failure, i.e. the metering broke the whole call on a Mac.
# We therefore VALIDATE that the output is all digits and fall back to python3 (already a hard
# dependency of this script for JSON) when it is not.
_now_ms() {
  local ns
  ns=$(date +%s%N 2>/dev/null || true)
  if [[ "$ns" =~ ^[0-9]+$ ]]; then
    echo $(( ns / 1000000 ))
  else
    python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || echo 0
  fi
}
START_MS=$(_now_ms)
_elapsed() { # -> elapsed milliseconds since START_MS
  local e; e=$(_now_ms)
  if [[ "$START_MS" == 0 || "$e" == 0 ]]; then echo 0; else echo $(( e - START_MS )); fi
}

# Register as `running` BEFORE the flock attempt, not after acquiring it (card 5dcd9bc8 decision,
# documented on the card): with a single GPU only one call ever actually generates at a time, so
# gating registration on lock acquisition would leave the dashboard's active-task count stuck at
# 0/1 under real concurrent load -- exactly the bug Peti reported. A call queued behind the lock is
# still active work from the caller's point of view. Best-effort and silent: no token file, no
# reachable dashboard, or any curl/parse failure just means QUEUE_ID stays empty and the call
# proceeds exactly as before this card.
QUEUE_ID=""
QUEUE_HDR_FILE=""
if [[ "$QUEUE_MANAGED" != "1" && -r "$DASH_TOKEN_FILE" ]]; then
  # 0600 temp header file, never the token on the curl command line: a Bearer header built with a
  # direct command-substitution expansion is visible via /proc/<pid>/cmdline (world-readable, no
  # hidepid here) the moment the shell expands it, before exec -- same pattern as
  # local-llm-worker.sh and weekly-usage-panel-read.sh.
  QUEUE_HDR_FILE="$(mktemp)" && chmod 600 "$QUEUE_HDR_FILE" \
    && printf 'Authorization: Bearer %s\n' "$(cat "$DASH_TOKEN_FILE" 2>/dev/null)" > "$QUEUE_HDR_FILE" \
    || QUEUE_HDR_FILE=""
  trap '[[ -n "$QUEUE_HDR_FILE" ]] && rm -f "$QUEUE_HDR_FILE"' EXIT
fi
if [[ -n "$QUEUE_HDR_FILE" ]]; then
  QUEUE_ID="$(CALLER="${CALLER:-direct}" TASK_LABEL="${LOG_TASK:-$TASK}" python3 -c '
import json, os
print(json.dumps({"agent": os.environ["CALLER"], "task_type": os.environ.get("TASK_LABEL") or None, "source": "direct-sync"}))
' 2>/dev/null | curl -fsS -m 5 -X POST "$DASH_API/start" \
      -H "@$QUEUE_HDR_FILE" \
      -H "Content-Type: application/json" --data-binary @- 2>/dev/null \
      | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("id") or "")
except Exception: pass' 2>/dev/null || true)"
fi
_queue_finish() { # $1=complete|fail
  [[ -z "$QUEUE_ID" ]] && return 0
  local body
  if [[ "$1" == complete ]]; then body='{"result":""}'; else body='{"error":"local-llm.sh call failed"}'; fi
  curl -fsS -m 5 -X POST "$DASH_API/$QUEUE_ID/$1" \
    -H "@$QUEUE_HDR_FILE" \
    -H "Content-Type: application/json" -d "$body" >/dev/null 2>&1 || true
}

if [[ "$GATEWAY_ENABLED" == "true" ]]; then
  # GATEWAY MODE (card f3f4b571, F2): route through the freellmapi custom provider (OpenAI-
  # compatible /chat/completions) instead of Ollama's native /api/generate. The registered
  # custom-provider model id IS the raw Ollama model string (verified live: freellmapi forwards
  # it unchanged to the custom endpoint), so $MODEL needs no translation here. Produces $RESP in
  # the SAME shape the direct path below produces it (response/eval_count/prompt_eval_count/
  # eval_duration) -- a single seam, so the shared success tail after this if/else (token
  # accounting, log_usage, final echo) needs no knowledge of which path ran.
  [[ -r "$GATEWAY_AUTH_TOKEN_FILE" ]] || die 2 "gateway mode is ON but $GATEWAY_AUTH_TOKEN_FILE is not readable -- no auth token available"
  GATEWAY_AUTH_TOKEN="$(tr -d '\n' < "$GATEWAY_AUTH_TOKEN_FILE")"
  [[ -n "$GATEWAY_AUTH_TOKEN" ]] || die 2 "gateway mode is ON but $GATEWAY_AUTH_TOKEN_FILE is empty"

  # F1 FIX (Cybersec MEDIUM, comment 29593 on Gate-SHA b0b99ec77, card cdde2666 precondition
  # 29595/17584): the direct path below refuses any $MODEL Ollama has not pulled (the
  # "model not pulled" check further down), but that check only runs on a FAILED direct call --
  # this gateway branch never ran it at all, so $MODEL went to freellmapi's /chat/completions
  # VERBATIM. Live-measured: `--model auto` with gateway ON reached openrouter (freellmapi
  # req 34, platform=openrouter), while the direct path refuses "auto" outright (exit 3, zero
  # request). Fixed by requiring $MODEL to be present in Ollama's OWN /api/tags listing before
  # any gateway request is built -- the SAME source of truth the direct path's pull-check uses,
  # not a second, maybe-stale hardcoded allowlist. Ollama unreachable -> fail closed (die 2):
  # an unverifiable model is never treated as safe.
  ollama_up || die 2 "ollama down at $OLLAMA_HOST [$LOCAL_LLM_PLATFORM] -- $(ollama_start_hint)$(gpu_guard_mask_note)"
  curl -fsS -m 5 "$OLLAMA_HOST/api/tags" | model_pulled "$MODEL" \
    || die 3 "model '$MODEL' not pulled -- run: ollama pull $MODEL (gateway mode only forwards models Ollama has actually pulled, same as the direct path)"

  GATEWAY_AUTH_HDR="$(mktemp)"; chmod 0600 "$GATEWAY_AUTH_HDR"
  printf 'Authorization: Bearer %s\n' "$GATEWAY_AUTH_TOKEN" > "$GATEWAY_AUTH_HDR"

  # CUSTOM-PREFIX FIX (card 29ceef23, RedHat standing condition on Cybered GO 30273 / card
  # 9b25cc84): the pulled-check above proves Ollama has $MODEL, but freellmapi's OWN router
  # decides what a bare model STRING means independent of that -- isAutoModel/isFusionModel match
  # on the string itself ("auto", "auto:*", "fusion", "fusion:*"), and an unmatched string can fall
  # through to a catalog platform's model id (measured collisions: qwen3-coder, command-r,
  # command-a, mistral-nemo, codestral, and the platform:model_id form groq:openai/gpt-oss-120b --
  # none of these can ever be enumerated completely, the catalog changes). A static or
  # dynamically-fetched denylist only ever covers names someone thought to check.
  #
  # Prefixing the wire model id with "custom:" (freellmapi's own endpoint-qualified-id syntax,
  # server/src/lib/endpoint-scope.ts qualifiedModelMemberId/ENDPOINT_ID_SEPARATOR -- our single
  # registered custom endpoint needs no "#<handle>" suffix, per that module's own comment: "a
  # single-endpoint install never sees a qualified id anywhere") makes the string structurally
  # incapable of matching isAutoModel/isFusionModel (neither check's pattern can match something
  # starting with "custom:") or any catalog platform's id (no catalog platform is named "custom").
  # LIVE-VERIFIED against the running freellmapi (loopback, read-only observation of the
  # X-Routed-Via response header, no code path other than this already-shipped gateway mode was
  # exercised): "custom:<the real pulled model>" resolves to custom/<that model> exactly like the
  # unprefixed name already did; "custom:auto", "custom:fusion" and "custom:qwen3-coder" (none of
  # which exist on our own endpoint) all come back 404 "not in the catalog" -- never routed
  # anywhere else, confirming the virtual-model and catalog checks cannot see past the "custom:"
  # prefix. This closes the WHOLE class, not a named subset: a future catalog addition needs no
  # change here.
  GATEWAY_WIRE_MODEL="custom:$MODEL"

  # Same sampling-parameter contract as the direct path, minus "think" (an Ollama
  # /api/generate-specific field with no OpenAI chat-completions equivalent) and minus "seed"
  # (not guaranteed to round-trip through every OpenAI-compatible backend) -- a known, narrower
  # parity gap versus the direct path, acceptable because this branch is OFF by default; F3 (the
  # card that turns it on) owns deciding whether that gap matters for its callers.
  GATEWAY_REQ=$(SYSTEM="$SYSTEM" MODEL="$GATEWAY_WIRE_MODEL" PROMPT="$PROMPT" python3 -c '
import json, os
messages = []
s = os.environ.get("SYSTEM", "")
if s: messages.append({"role": "system", "content": s})
messages.append({"role": "user", "content": os.environ["PROMPT"]})
d = {"model": os.environ["MODEL"], "messages": messages}
t = os.environ.get("LOCAL_LLM_TEMPERATURE", "").strip()
if t:
    try: d["temperature"] = float(t)
    except ValueError: pass
print(json.dumps(d))')

  GATEWAY_CMD=(flock -w "$GPU_LOCK_WAIT" "$GPU_LOCK" curl -fsS -m "$TIMEOUT" -X POST "$GATEWAY_API_BASE/chat/completions" \
    -H "Content-Type: application/json" -H "@$GATEWAY_AUTH_HDR" --noproxy '*' -d "$GATEWAY_REQ")
  if command -v timeout >/dev/null 2>&1; then
    GATEWAY_CMD=(timeout -k 5 "$(( GPU_LOCK_WAIT + TIMEOUT + 10 ))" "${GATEWAY_CMD[@]}")
  fi
  GATEWAY_RESP=$("${GATEWAY_CMD[@]}" 2>/dev/null) || {
    gen_rc=$?
    rm -f "$GATEWAY_AUTH_HDR"
    if [[ "$gen_rc" -eq 1 ]]; then
      log_usage busy "$(_elapsed)"
    else
      log_usage err "$(_elapsed)" "" "" "" "$(fail_reason_for_rc "$gen_rc")"
    fi
    _queue_finish fail
    if [[ "$gen_rc" -eq 1 ]]; then
      die 6 "gpu lock busy -- could not acquire within ${GPU_LOCK_WAIT}s (not a generation failure)"
    fi
    die 5 "gateway api error (timeout ${TIMEOUT}s or server error) at $GATEWAY_API_BASE"
  }
  rm -f "$GATEWAY_AUTH_HDR"

  # eval_duration has no gateway equivalent (the gateway does not report generation-only time
  # separately from total request time); approximated here as the full elapsed wall time, which
  # is a safe over-estimate (never understates generation time, never divides by zero downstream).
  RESP="$(ELAPSED_MS="$(_elapsed)" python3 -c '
import json, os, sys
try:
    d = json.load(sys.stdin)
    content = d["choices"][0]["message"]["content"]
    usage = d.get("usage", {})
    out = {
        "response": content,
        "eval_count": usage.get("completion_tokens", 0),
        "prompt_eval_count": usage.get("prompt_tokens", 0),
        "eval_duration": int(os.environ.get("ELAPSED_MS", "0")) * 1_000_000,
    }
except Exception as e:
    out = {"error": f"gateway response parse failed: {e}"}
print(json.dumps(out))
' <<< "$GATEWAY_RESP")"
else
# INTERNAL SAFETY-NET TIMEOUT (card cea524b1): a CALLER wrapping this whole script in its own
# `timeout N` is not reliable enforcement on its own. Measured directly: a bash process with an
# EXIT trap installed (the header-file cleanup trap above) that is blocked in a foreground command
# substitution can fail to act on the caller's SIGTERM until the blocked child finishes on its own --
# reproduced with a hung curl behind flock, where an external `timeout 3` did not stop it and it ran
# to curl's own -m budget instead. That left the ONLY real ceiling as GPU_LOCK_WAIT (600s) + TIMEOUT
# (120s) = up to 720s, versus the 45s a caller like route-classify.sh actually expects -- the gap the
# reported incident (20+ minute lock hold) fell into.
#
# `timeout -k` from a FRESH (non-bash) process is immune to that trap/wait interaction -- verified:
# it killed a hung curl+flock chain at its deadline with zero stragglers, repeatedly. `-k 5` escalates
# to SIGKILL 5s after the initial TERM, which cannot be deferred or ignored by anything downstream.
# This bounds the worst case to a known, guaranteed number instead of leaving it fully open; it does
# NOT replace a caller doing its own tighter budgeting (see route-classify.sh's env overrides).
#
# Guarded by `command -v`: `timeout` is not guaranteed on macOS (no hard new cross-platform
# dependency, matching this file's own "nothing branches on OS" invariant) -- absent, it falls back
# to the pre-existing behavior, no worse than before this fix.
GEN_CMD=(flock -w "$GPU_LOCK_WAIT" "$GPU_LOCK" curl -fsS -m "$TIMEOUT" -X POST "$OLLAMA_HOST/api/generate" \
  -H "Content-Type: application/json" -d "$REQ")
if command -v timeout >/dev/null 2>&1; then
  GEN_CMD=(timeout -k 5 "$(( GPU_LOCK_WAIT + TIMEOUT + 10 ))" "${GEN_CMD[@]}")
fi
RESP=$("${GEN_CMD[@]}" 2>/dev/null) || {
  gen_rc=$?
  # 'busy', not 'err' (card b8fff0fe, Cybersec finding on 71188a2a): gen_rc=1 means the GPU lock was
  # contended, not that generation failed -- see the flock-exit-code note just below, which this
  # reuses the SAME condition from rather than re-deriving it. Before this, every busy-vs-real-error
  # row logged identically, so the log itself could never answer "how often does contention happen",
  # the exact question 71188a2a asked and could not.
  if [[ "$gen_rc" -eq 1 ]]; then
    log_usage busy "$(_elapsed)"
  else
    log_usage err "$(_elapsed)" "" "" "" "$(fail_reason_for_rc "$gen_rc")"
  fi
  _queue_finish fail
  # `flock -w N` exits 1, and ONLY 1, when it fails to acquire the lock within the wait -- it never
  # execs the wrapped curl in that case, so this is reliably flock's own status, not curl's. curl
  # itself (this fixed, well-formed invocation: static OLLAMA_HOST, fixed method/headers) never
  # legitimately exits 1 -- that code is CURLE_UNSUPPORTED_PROTOCOL, which cannot occur here. So
  # gen_rc=1 means "GPU busy with someone else's call", not "the model call failed" -- the local
  # model never even started on this task (card ea931c14, plan-grilling requirement 2, MikroB
  # komment 14138). The caller (local-llm-worker.sh) must not count this as a used attempt.
  if [[ "$gen_rc" -eq 1 ]]; then
    die 6 "gpu lock busy -- could not acquire within ${GPU_LOCK_WAIT}s (not a generation failure)"
  fi
  # distinguish model-missing from generic error
  if ollama_up && ! curl -fsS -m 5 "$OLLAMA_HOST/api/tags" | model_pulled "$MODEL"; then
    die 3 "model '$MODEL' not pulled -- run: ollama pull $MODEL"
  fi
  die 5 "ollama api error (timeout ${TIMEOUT}s or server error)"
}
fi
# Exact local token accounting (Ollama returns eval_count=out, prompt_eval_count=in) plus
# eval_duration (ns, generation-only time -- excludes prompt processing and GPU-lock wait), the
# same figure LM Studio/llama.cpp's own "[generation: ... speed=N tokens/s]" log line is computed
# from (card b21deb9a). Converted to whole ms here so the ledger stays integer-only like every
# other numeric column; the dashboard divides eval_count by this to get tokens/s.
_TOKS=$(echo "$RESP" | python3 -c "import json,sys
try:
    d=json.load(sys.stdin)
    print(int(d.get('eval_count',0)), int(d.get('prompt_eval_count',0)), round(d.get('eval_duration',0)/1e6))
except Exception:
    print('0 0 0')" 2>/dev/null || echo "0 0 0")
log_usage ok "$(_elapsed)" $_TOKS
_queue_finish complete

echo "$RESP" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('response','').rstrip()) if 'response' in d else sys.exit('local-llm: '+d.get('error','unknown error'))"
