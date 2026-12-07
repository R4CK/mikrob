#!/usr/bin/env bash
# freellm-call.sh -- call the free LLM API (OpenAI-compatible) for an offload draft.
#
# Used by offload-dispatch.sh when route=freellm.
#
# USAGE:
#   echo "task prompt" | freellm-call.sh          # prompt from stdin
#   freellm-call.sh "task prompt"                 # prompt as arg
#   freellm-call.sh --dry-run "prompt"            # no API call, prints placeholder
#   freellm-call.sh --validate-key                # check config, exit 0=valid
#
# FREELLM_MAX_TOKENS: optional caller override for the request's max_tokens (card 7b200ed4
# req 2). Unset = per-model default (store/freellm-max-tokens-overrides.json, falls back to
# 2000 on no match) -- see the FREELLM_MAX_TOKENS_OVERRIDES comment near its definition below.
#
# EXIT CODES: 0 ok  |  2 disabled/invalid config  |  3 API auth (401/403)  |  5 API quota (429)  |
#             1 other API failure  |  4 content gate refused
# (card 555419a8, Cybersec M1 on af8ddbf0: 401/403 and 429 used to share exit 3 -- a caller could
# not tell "wrong token" from "rate limited" without reading stderr text.)
#
# SECURITY: no secret in argv, log, stdout. Content gate: real category check
# (gemini-agy-category-check.py on a card-shaped wrapper of the prompt) plus secret/PII
# detection (same SECRET_PATTERNS/PII_PATTERNS fold+scan as gemini-offload-call.sh's
# redactor). Config missing or invalid = OFF (fail-closed). Auth token is read from a 0600
# file and sent via a header file (-H @file), never as an argv value. Service reached on
# 127.0.0.1 only.
#
# F1 (QA FAIL 25363 / WhiteHat2 NO-GO 25366, CRITICAL): an earlier version built the request
# body with an UNQUOTED heredoc (python3 << PYEOF ... """$PROMPT"""), so bash spliced the
# prompt into Python SOURCE TEXT before python3 ever ran -- a prompt that closed the triple
# quote early executed as Python. Every value that reaches a python3 invocation below travels
# via an environment variable (read with os.environ) or stdin (read with sys.stdin, via a
# herestring, never via a heredoc at the same time -- a heredoc IS stdin, so the two cannot
# combine), and every heredoc that supplies PYTHON SOURCE uses a QUOTED delimiter ('PYEOF') so
# bash performs no substitution inside it.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

FREELLM_SWITCH="${FREELLM_SWITCH:-$ROOT/store/freellm-enabled.json}"
FREELLM_API_BASE="${FREELLM_API_BASE:-http://127.0.0.1:3001/v1}"
# Card af8ddbf0 (MikroB live measurement, 2026-11-12): "gpt-3.5-turbo" is not in the real
# freellmapi catalog (284 models) -> every call 404'd by default, since offload-dispatch.sh
# never sets FREELLM_MODEL. "auto" IS in the catalog (the provider's own router) and was
# confirmed live to return 200. Callers that need a specific model still set FREELLM_MODEL.
FREELLM_MODEL="${FREELLM_MODEL:-auto}"
FREELLM_AUTH_TOKEN_FILE="${FREELLM_AUTH_TOKEN_FILE:-/home/neon/.config/freellmapi/auth-token}"
# Card 7b200ed4 req 2 (ec34da99 failure: kilo-auto burned its hardcoded 2000-token cap on
# hidden reasoning before producing a visible answer). Caller override wins outright; absent
# that, a literal per-model-id default table (grounded in the 2026.12.06 catalog's own
# reasoning/thinking-token-room quirk tags: kilo-auto/free, cloudflare/ovh gpt-oss, ovh
# Qwen3.6/3.8-27B, cohere command-a-reasoning). This table only engages when FREELLM_MODEL is
# set to a specific id -- the "auto" default every real caller uses today has the SERVER pick
# the underlying model, which this script never learns, so no per-model default can apply to
# that common case; FREELLM_MAX_TOKENS is the lever for it instead.
FREELLM_MAX_TOKENS_OVERRIDES="${FREELLM_MAX_TOKENS_OVERRIDES_OVERRIDE:-$ROOT/store/freellm-max-tokens-overrides.json}"
CATEGORY_CHECK="${FREELLM_CATEGORY_CHECK_OVERRIDE:-$ROOT/store/gemini-agy-category-check.py}"
TIMEOUT="${FREELLM_TIMEOUT:-60}"
# F1 (WhiteHat2 MEDIUM-LOW, comment 31204, card 4cd2a0fc delta): FREELLM_TIMEOUT,
# FREELLM_MAX_ATTEMPTS and FREELLM_ATTEMPT_TIMEOUT are each evaluated ARITHMETICALLY
# below ($(( TIMEOUT / ... )) and the `-le "$FREELLM_MAX_ATTEMPTS"` test), and bash
# arithmetic evaluates a command substitution reached through an unvalidated value
# (e.g. FREELLM_TIMEOUT='x[$(cmd)]'). Validated here, before any arithmetic touches
# them -- fail-closed (exit 2) like every other config check in this script. The
# length cap (not just the regex) avoids a 64-bit arithmetic overflow on an oversized
# digit string, same convention as store/skill-coverage-report.sh's RedHat N2 fix.
# L1 (card 6f9426d6, CYBERSEC GO 56c9a507 follow-up): a rejected value used to exit 2 with
# empty stderr -- indistinguishable from any other silent exit-2 config problem, and the
# caller never learns WHICH variable was bad. Name the variable and the value in every
# rejection, same convention as freellm-call.sh's other config-check failure messages.
_validate_positive_int() {
  local value="$1" maxlen="$2" varname="$3"
  if ! [[ "$value" =~ ^[1-9][0-9]*$ ]]; then
    echo "FREELLM: invalid $varname='$value' (must be a positive integer) -- refusing" >&2
    exit 2
  fi
  if (( ${#value} > maxlen )); then
    echo "FREELLM: invalid $varname='$value' (more than $maxlen digits) -- refusing" >&2
    exit 2
  fi
}
_validate_positive_int "$TIMEOUT" 4 FREELLM_TIMEOUT

# Card 4cd2a0fc (MikroB live probe comment 30552, 2026-11-14): a single slow
# upstream (observed: google/gemini-3.7-flash) used to get the WHOLE $TIMEOUT
# budget on one attempt -- when it hung, curl's own --max-time fired at
# exactly $TIMEOUT, the proxy logged "client disconnected mid-attempt ...
# stopping without benching", and no second attempt ever ran. Splitting the
# same overall budget into several SHORTER attempts means one stalled
# upstream only burns its own slice; freellmapi re-routes fresh on every
# call (FREELLM_MODEL=auto), so a retry has a real chance of landing on a
# different, responsive provider instead of the one that just hung.
FREELLM_MAX_ATTEMPTS="${FREELLM_MAX_ATTEMPTS:-2}"
_validate_positive_int "$FREELLM_MAX_ATTEMPTS" 2 FREELLM_MAX_ATTEMPTS

# Default: TIMEOUT split three ways, not two -- so even FREELLM_MAX_ATTEMPTS
# attempts in a row leave headroom under $TIMEOUT for connect time and our
# own request-building overhead, instead of exactly summing to it.
FREELLM_ATTEMPT_TIMEOUT="${FREELLM_ATTEMPT_TIMEOUT:-$(( TIMEOUT / 3 > 0 ? TIMEOUT / 3 : 1 ))}"
_validate_positive_int "$FREELLM_ATTEMPT_TIMEOUT" 4 FREELLM_ATTEMPT_TIMEOUT
# F2 (WhiteHat2 LOW, same comment): this rejects FREELLM_ATTEMPT_TIMEOUT=0 (unlimited
# curl -- MikroB 18482) via the regex above, but an explicit FREELLM_ATTEMPT_TIMEOUT
# combined with a high FREELLM_MAX_ATTEMPTS can still sum past FREELLM_TIMEOUT (e.g. 5
# attempts x 2s at a 6s budget = 10s). Clamp to TIMEOUT/attempts so the total across all
# attempts never exceeds the advertised budget, for every attempts/attempt-timeout
# combination, not only the defaults.
_SAFE_ATTEMPT_TIMEOUT=$(( TIMEOUT / FREELLM_MAX_ATTEMPTS > 0 ? TIMEOUT / FREELLM_MAX_ATTEMPTS : 1 ))
if (( FREELLM_ATTEMPT_TIMEOUT > _SAFE_ATTEMPT_TIMEOUT )); then
  FREELLM_ATTEMPT_TIMEOUT="$_SAFE_ATTEMPT_TIMEOUT"
fi

# Resolve the effective max_tokens (see FREELLM_MAX_TOKENS_OVERRIDES comment above): an
# explicit caller value wins outright and is validated like every other numeric config here;
# otherwise look up FREELLM_MODEL in the override table, falling back to 2000 (the original
# hardcoded value, preserved exactly) on no match or an unreadable/malformed table -- a
# missing override file is a UX nicety lost, not a config error, so it fails OPEN to the
# unchanged default rather than closed like the security-relevant checks below.
if [[ -n "${FREELLM_MAX_TOKENS:-}" ]]; then
  _validate_positive_int "$FREELLM_MAX_TOKENS" 7 FREELLM_MAX_TOKENS
  EFFECTIVE_MAX_TOKENS="$FREELLM_MAX_TOKENS"
else
  EFFECTIVE_MAX_TOKENS="$(FREELLM_MODEL_LOOKUP="$FREELLM_MODEL" FREELLM_OVERRIDES_PATH="$FREELLM_MAX_TOKENS_OVERRIDES" python3 -I -c '
import json, os
try:
    with open(os.environ["FREELLM_OVERRIDES_PATH"]) as f:
        d = json.load(f)
except Exception:
    d = {}
model = os.environ["FREELLM_MODEL_LOOKUP"]
v = d.get(model) if isinstance(d, dict) else None
print(v if isinstance(v, int) and v > 0 else 2000)
' 2>/dev/null)"
  [[ "$EFFECTIVE_MAX_TOKENS" =~ ^[1-9][0-9]*$ ]] || EFFECTIVE_MAX_TOKENS=2000
fi

DRY_RUN=0

# Card e96d56c5 (F4): caller/task identity travels via env var, not a new positional flag
# (keeps the existing "prompt as arg or stdin" usage unchanged). Same fail-open philosophy
# as local-llm.sh's log_usage -- a logging failure never blocks the actual API call.
FREELLM_CALLER="${FREELLM_CALLER:-unknown}"
FREELLM_TASK_LABEL="${FREELLM_TASK_LABEL:-offload}"
FREELLM_CARD_ID="${FREELLM_CARD_ID:-}"
_FREELLM_START_MS=$(date +%s%3N 2>/dev/null || echo 0)
_freellm_ledger_log() { # $1=ok|fail  $2=fail_reason (optional)
  local now_ms elapsed
  now_ms=$(date +%s%3N 2>/dev/null || echo 0)
  elapsed=$(( now_ms - _FREELLM_START_MS ))
  (( elapsed < 0 )) && elapsed=0  # clock jitter guard, never a negative latency
  local ok_flag=(--ok); [[ "$1" == ok ]] || ok_flag=(--fail --fail-reason "${2:-unknown}")
  local card_flag=(); [[ -n "$FREELLM_CARD_ID" ]] && card_flag=(--card "$FREELLM_CARD_ID")
  python3 "$ROOT/store/llm-ledger-append.py" --agent "$FREELLM_CALLER" --task-type "$FREELLM_TASK_LABEL" \
    --provider freellm --model "$FREELLM_MODEL" "${ok_flag[@]}" --latency-ms "$elapsed" "${card_flag[@]}" \
    >/dev/null 2>&1 || true
}

# ---- arg parsing ---------------------------------------------------------------
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
  shift
fi

VALIDATE_ONLY=0
if [[ "${1:-}" == "--validate-key" ]]; then
  VALIDATE_ONLY=1
fi

# dry-run: no network, no config needed
if [[ "$DRY_RUN" -eq 1 ]]; then
  PROMPT="${*:-$(cat)}"
  echo "[FREELLM DRY-RUN] Would call model=$FREELLM_MODEL with prompt (${#PROMPT} chars)"
  echo "DRAFT PLACEHOLDER: this would contain the generated text."
  exit 0
fi

# ---- temp files + trap ---------------------------------------------------------------
_WRAP_PY="" _GATE_PY="" _REQ_PY="" TMPOUT="" TMPERR="" REQ_FILE="" AUTH_HDR=""
trap 'rm -f "$_WRAP_PY" "$_GATE_PY" "$_REQ_PY" "$TMPOUT" "$TMPERR" "$REQ_FILE" "$AUTH_HDR"' EXIT

# ---- check freellm switch ---------------------------------------------------------------
# Missing or invalid file = OFF (fail-closed, exit 2)
if [[ ! -f "$FREELLM_SWITCH" ]] || [[ ! -r "$FREELLM_SWITCH" ]]; then
  exit 2  # config missing
fi

# F4 (WhiteHat2 LOW): strict boolean check (`d.get('enabled') is True`), not a string/truthy
# comparison -- {"enabled":"True"} (a JSON string) or {"enabled":1} must NOT turn the client on.
ENABLED="$(FREELLM_SWITCH_PATH="$FREELLM_SWITCH" python3 -I << 'PYEOF' 2>/dev/null
import json, os, sys
try:
    with open(os.environ["FREELLM_SWITCH_PATH"]) as f:
        d = json.load(f)
except Exception:
    print("false")
    sys.exit(0)
print("true" if isinstance(d, dict) and d.get("enabled") is True else "false")
PYEOF
)" || exit 2
if [[ "$ENABLED" != "true" ]]; then
  exit 2  # disabled or malformed
fi

# L1 LOW (WhiteHat NO-GO 28484, card 4eb3743e delta): "service reached on 127.0.0.1 only" used
# to be a comment, not a check -- FREELLM_API_BASE was read from the environment with no host
# validation. Fail-closed like the switch/token checks above: a non-loopback host is treated as
# unconfigured (exit 2), no network attempt.
FREELLM_API_HOST="$(FREELLM_API_BASE_VALUE="$FREELLM_API_BASE" python3 -I -c '
import os, sys
from urllib.parse import urlsplit
print(urlsplit(os.environ["FREELLM_API_BASE_VALUE"]).hostname or "")
' 2>/dev/null)" || exit 2
case "$FREELLM_API_HOST" in
  127.0.0.1|localhost|::1) : ;;
  *) exit 2 ;;  # non-loopback host: fail-closed, same as missing switch/token
esac

# ---- auth token: read EARLY (card 555419a8, Cybersec M2 on af8ddbf0) -----------------------
# Moved up from right before the real call so (a) the mode/owner check below runs before any
# content gate or network attempt, same fail-closed-first-and-cheapest ordering as the switch/
# host checks above, and (b) the startup preflight just below can use the same AUTH_HDR --
# "verified at startup", not just reactively on the real call's own 401.
if [[ ! -r "$FREELLM_AUTH_TOKEN_FILE" ]]; then
  exit 2  # no auth token available: fail-closed as unconfigured, no network attempt
fi
# L3 (Cybersec LOW on af8ddbf0): the token file's mode/owner were never checked -- a
# group/world-readable file, or one owned by someone else, defeats the "0600, caller-owned"
# convention documented at the top of this file without anyone noticing. Fail closed, same as
# every other config check here.
FREELLM_TOKEN_FILE_OK="$(FREELLM_TOKEN_PATH="$FREELLM_AUTH_TOKEN_FILE" python3 -I -c '
import os, sys
path = os.environ["FREELLM_TOKEN_PATH"]
try:
    st = os.stat(path)
except Exception:
    print("false")
    sys.exit(0)
mode_ok = (st.st_mode & 0o777) == 0o600
owner_ok = st.st_uid == os.getuid()
print("true" if mode_ok and owner_ok else "false")
' 2>/dev/null)" || exit 2
if [[ "$FREELLM_TOKEN_FILE_OK" != "true" ]]; then
  echo "FREELLM: $FREELLM_AUTH_TOKEN_FILE is not 0600 and owned by the current user -- refusing to use it until permissions/ownership are fixed." >&2
  exit 2
fi
AUTH_TOKEN="$(tr -d '\n' < "$FREELLM_AUTH_TOKEN_FILE")"
if [[ -z "$AUTH_TOKEN" ]]; then
  exit 2
fi
AUTH_HDR="$(mktemp)"
chmod 0600 "$AUTH_HDR"
printf 'Authorization: Bearer %s\n' "$AUTH_TOKEN" > "$AUTH_HDR"

# freellm_startup_preflight: does the token actually work against the provider, cheaply, via a
# GET (not a chat completion)? (card 555419a8, Cybersec M2.) The af8ddbf0 incident (token file
# drifted from the server's configured key) was only ever caught REACTIVELY, by the real call's
# own 401 handling, after building a request and running the content gates for nothing. Echoes
# a named message and returns the SAME exit code the real call's response handling already uses
# for the same HTTP codes (3 for 401/403, 5 for 429) so a caller cannot tell the two apart by
# code alone; returns 0 on anything else (200/healthy, or unreachable/other) -- a flaky or
# unreachable preflight endpoint must not block an otherwise-working chat-completions call,
# which has its own, already-fixed, response handling for every other failure mode.
#
# CALLED FROM TWO PLACES, DELIBERATELY NOT RIGHT HERE: --validate-key has no prompt and no
# content gate to run first, so it calls this immediately below. The real-call path calls it
# AFTER the content gates (further down, right before the actual POST) -- a sensitive prompt
# must be refused by the content gate regardless of whether the token/network happen to be
# healthy, the same invariant the switch/host checks already preserve by running before this.
freellm_startup_preflight() {
  local preflight_out preflight_code
  preflight_out="$(mktemp)"
  preflight_code="$(curl -s -w "%{http_code}" -o "$preflight_out" -X GET "$FREELLM_API_BASE/providers" \
    -H @"$AUTH_HDR" --noproxy '*' --connect-timeout 5 --max-time 10 2>/dev/null)"
  rm -f "$preflight_out"
  case "$preflight_code" in
    401|403)
      echo "FREELLM: startup check -- auth token in $FREELLM_AUTH_TOKEN_FILE was rejected by the provider (HTTP $preflight_code) -- the token file does not match the server's configured key." >&2
      return 3
      ;;
    429)
      echo "FREELLM: startup check -- the provider reports quota exhaustion (HTTP 429)." >&2
      return 5
      ;;
    *) return 0 ;;
  esac
}

if [[ "$VALIDATE_ONLY" -eq 1 ]]; then
  freellm_startup_preflight || exit $?
  exit 0  # config valid, token file well-formed, startup preflight did not report auth/quota
fi

# ---- read prompt ---------------------------------------------------------------
PROMPT="${*:-$(cat)}"

# F8 skill pack (card 2746165b, phase 82a113ba): prepend the compiled rule+pitfall pack for
# this task type (store/llm-skill-packs/<task>.txt, built by llm-skill-pack-build.py from the
# F3 route-table task types) before anything else touches PROMPT, so the content gate below
# also scans the pack text. FREELLM_TASK_LABEL is caller-supplied and untrusted as a path
# component -- charset-validated here (mirrors local-llm.sh's --task allowlist) before any
# join, falling back to "default" on a bad name, a missing pack, or a missing pack dir.
# Best-effort: never blocks the actual API call.
PACK_TASK="$FREELLM_TASK_LABEL"
[[ "$PACK_TASK" =~ ^[a-z0-9_-]{1,64}$ ]] || PACK_TASK="default"
PACK_DIR="$ROOT/store/llm-skill-packs"
PACK_FILE="$PACK_DIR/$PACK_TASK.txt"
[[ -f "$PACK_FILE" ]] || { PACK_TASK="default"; PACK_FILE="$PACK_DIR/default.txt"; }
if [[ -f "$PACK_FILE" ]]; then
  PACK_SHA="$(sha256sum "$PACK_FILE" 2>/dev/null | cut -c1-12)"
  PROMPT="$(cat "$PACK_FILE")"$'\n\n---\n\n'"$PROMPT"
  printf '%s\t%s\t%s\tfreellm\tpack=%s@%s\n' "$(date +%s)" "$FREELLM_CALLER" "$PACK_TASK" "$PACK_TASK" "$PACK_SHA" \
    >> "$ROOT/store/llm-skill-pack-usage.log" 2>/dev/null || true
fi

# ---- content gate: real category check (F2, WhiteHat2 NO-GO 25366) -------------------
# The card's Korlatok name gemini-agy-category-check.py as the content gate that must run
# caller-side; the removed inline regex was a weaker, English-only, word-list copy, trivially
# bypassed. The real checker expects a kanban-card-shaped JSON on stdin (title/description/
# labels) -- there is no single card behind a free-text prompt, so the prompt is wrapped as
# the "description" field (no --kartya id argv, so the checker's id/title-match branch does
# not engage; it still runs its stem-category scan over description). Checker exit != 0 means
# "cannot verify" (malformed input) -- fail-closed here too, same as a detected category.
if [[ ! -f "$CATEGORY_CHECK" ]]; then
  exit 2  # cannot verify: fail-closed as unconfigured
fi
_WRAP_PY="$(mktemp)"
chmod 0600 "$_WRAP_PY"
cat > "$_WRAP_PY" << 'PYEOF'
import json, sys
print(json.dumps({"description": sys.stdin.read()}))
PYEOF
CAT_JSON="$(python3 -I "$_WRAP_PY" <<< "$PROMPT")"
DETECTED_CAT="$(printf '%s' "$CAT_JSON" | python3 -I "$CATEGORY_CHECK" 2>/dev/null)"
CHECK_RC=$?
if [[ "$CHECK_RC" -ne 0 ]]; then
  exit 4  # cannot verify (malformed) -- refuse like a detected category
fi
if [[ -n "$DETECTED_CAT" ]]; then
  exit 4  # category detected (security/auth/finance/mopsion)
fi

# ---- content gate: secret/PII detection (F2, reuses gemini-offload-call.sh's redactor) ----
# Same fold (NFKD + homoglyph-map + strip invisible/combining/control/default-ignorable) and
# the same SECRET_PATTERNS + PII_PATTERNS alternations as store/gemini-offload-call.sh's
# redact_prompt(), kept as a second copy rather than a shared import (same tradeoff that
# script's own header documents for one small function). Detection only here (no redacted
# text is emitted) -- exit 1 on a hit, 0 clean; the caller below maps a hit to exit 4.
_GATE_PY="$(mktemp)"
chmod 0600 "$_GATE_PY"
cat > "$_GATE_PY" << 'PYEOF'
import re, sys, unicodedata

text = sys.stdin.read()

_HOMOGLYPH_MAP = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x",
    "і": "i", "ѕ": "s", "һ": "h", "ԃ": "d", "ɡ": "g", "ⅰ": "i",
})
_INVISIBLE_CODEPOINTS = {"⠀"}
_DEFAULT_IGNORABLE_RANGES = (
    (0x180B, 0x180D),
    (0x180F, 0x180F),
    (0x2065, 0x2065),
    (0xFE00, 0xFE0F),
    (0xFFF0, 0xFFF8),
    (0xE0000, 0xE0000),
    (0xE0002, 0xE001F),
    (0xE0080, 0xE00FF),
    (0xE0100, 0xE0FFF),
)

def _is_default_ignorable(ch):
    cp = ord(ch)
    return any(lo <= cp <= hi for lo, hi in _DEFAULT_IGNORABLE_RANGES)

def _fold(s):
    s = s.translate(_HOMOGLYPH_MAP)
    s = unicodedata.normalize("NFKD", s)
    return "".join(
        ch for ch in s
        if unicodedata.category(ch) not in ("Mn", "Cf", "Cc", "Zl", "Zp")
        and ch not in _INVISIBLE_CODEPOINTS
        and not _is_default_ignorable(ch)
    )

# CYBERED NO-GO (comment 25494, Gate-SHA 39284c8a): _fold() above was ported from
# gemini-offload-call.sh without its matching fail-closed backstop -- a homoglyph letter
# outside the 12-entry map (e.g. Greek omicron) survives folding untouched, defeating the
# keyword-based SECRET_PATTERNS/PII_PATTERNS alternations below while reaching the provider
# verbatim. Mirrors _has_unmapped_letter() in gemini-offload-call.sh: fail closed on any
# non-ASCII letter the table does not map away.
def _has_unmapped_letter(s):
    decomposed = unicodedata.normalize("NFKD", s.translate(_HOMOGLYPH_MAP))
    return any(ord(ch) > 127 and unicodedata.category(ch).startswith("L") for ch in decomposed)

if _has_unmapped_letter(text):
    sys.exit(1)

scan_text = _fold(text)

SECRET_PATTERNS = [
    (r'-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|OPENSSH PRIVATE KEY)-----', 'privkey'),
    (r'\bssh-(rsa|ed25519|dss) [A-Za-z0-9+/]{40,}={0,2}', 'ssh_pubkey'),
    (r'\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}', 'sk_live'),
    (r'\bsk[-_][A-Za-z0-9_-]{24,}', 'sk_generic'),
    (r'\bsk-proj-[A-Za-z0-9_-]{20,}', 'sk_proj'),
    (r'\bsk-ant-[A-Za-z0-9_-]{20,}', 'anthropic'),
    (r'(?i)xi-api-key["\'\s:=]+[A-Za-z0-9_-]{16,}', 'elevenlabs'),
    (r'(?i)\bBearer\s+[A-Za-z0-9_\-.=+/]{4,}', 'bearer'),
    (r'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}', 'jwt'),
    (r'\bgh[pousr]_[A-Za-z0-9]{30,}', 'github'),
    (r'\bxox[baprs]-[A-Za-z0-9-]{10,}', 'slack'),
    (r'\bAKIA[0-9A-Z]{16}\b', 'aws'),
    (r'(?i)aws_secret_access_key["\'\s:=]+[A-Za-z0-9/+=]{30,}', 'aws_secret'),
    (r'\bsbp_[0-9a-f]{40}\b', 'supabase'),
    (r'\bAIza[0-9A-Za-z_-]{20,}', 'google'),
    (r'\b[0-9]+-[0-9A-Za-z_-]{32}\.apps\.googleusercontent\.com\b', 'google_oauth'),
    (r'\b\d{8,12}:[A-Za-z0-9_-]{35,}\b', 'telegram'),
    (r'\bSK[0-9a-f]{32}\b', 'twilio'),
    (r'\bAC[0-9a-f]{32}\b', 'twilio_sid'),
    (r'\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}', 'sendgrid'),
    (r'\bnpm_[A-Za-z0-9]{36}\b', 'npm'),
    (r'\bdckr_pat_[A-Za-z0-9_-]{20,}\b', 'dockerhub'),
    (r'\bdop_v1_[a-f0-9]{64}\b', 'digitalocean'),
    (r'\b[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b', 'discord'),
    (r'(?i)cloudflare[_-]?(api[_-]?)?token["\'\s:=]+[A-Za-z0-9_-]{30,}', 'cloudflare'),
    (r'(?i)AccountKey=[A-Za-z0-9+/]{40,}={0,2}', 'azure'),
    (r'(?m)^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_]+=\S{8,}', 'env'),
    (r'((?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))(?i:password|passwd|secret|token|api[_-]?key|auth[_-]?key|access[_-]?key)["\']?[=:\s]+'
     r'(?:"[^"\n]{8,}"|\'[^\'\n]{8,}\'|[A-Za-z0-9_\-.=+/]{8,})', 'cred'),
    (r'(?i)(postgres|mysql|mongodb|redis)://[^:]+:[^@]{4,}@', 'dburl'),
    (r'(?i)\bBasic\s+[A-Za-z0-9+/=]{8,}', 'basic'),
    (r'(?<![0-9a-fA-F])[0-9a-fA-F]{32,}(?![0-9a-fA-F])', 'hex32'),
    (r'(?<![A-Za-z0-9+/=])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])', 'opaque_token'),
    (r'\bASIA[0-9A-Z]{16}\b', 'aws_asia'),
    (r'\b1//0[A-Za-z0-9_-]{20,}\b', 'google_refresh'),
    (r'(?i)\bcookie:\s*[^\n]*?session[A-Za-z0-9_]*=[A-Za-z0-9%_.\-]{8,}', 'cookie_session'),
    (r'\bwhsec_[A-Za-z0-9]{16,}\b', 'stripe_whsec'),
    (r'(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])', 'opaque_b64url'),
    (r'(?i)\bthe\s+token\s+is\s+[A-Za-z0-9_\-./+=]{8,}\b', 'prose_token'),
    (r'(?i)\bthe\s+password\s+for\s+the\s+\S+\s+is\s+\S{4,}\b', 'prose_password'),
]

for pattern, label in SECRET_PATTERNS:
    if re.search(pattern, scan_text, re.DOTALL):
        sys.exit(1)

PII_PATTERNS = [
    (r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', 'email'),
    (r'(?<!\d)(\+36|06)[ -]?\(?\d{1,2}\)?[ -]?\d{3}[ -]?\d{4}\b', 'hu_phone'),
    (r'\b\d{3}[ -]?\d{3}[ -]?\d{3}\b(?=.{0,20}(?i:taj))|(?i:taj)[^\n]{0,20}?\b\d{3}[ -]?\d{3}[ -]?\d{3}\b', 'hu_taj'),
    (r'\b\d{8}-\d-\d{2}\b', 'hu_adoszam'),
    (r'\b(?:\d[ -]?){13,19}\b', 'cc_number'),
    (r'\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b', 'iban'),
]

for pattern, label in PII_PATTERNS:
    if re.search(pattern, scan_text, re.DOTALL):
        sys.exit(1)

sys.exit(0)
PYEOF
python3 -I "$_GATE_PY" <<< "$PROMPT" >/dev/null 2>&1 || exit 4

# ---- call freellm API ---------------------------------------------------------------
TMPOUT="$(mktemp)"
TMPERR="$(mktemp)"
REQ_FILE="$(mktemp)"
chmod 0600 "$REQ_FILE"

# F1 fix: model name travels via env var, prompt via stdin (herestring, not a heredoc --
# a heredoc at this call site would override stdin, same reason gemini-offload-call.sh's
# redactor cannot be a heredoc either). Neither value is ever spliced into Python source text.
_REQ_PY="$(mktemp)"
chmod 0600 "$_REQ_PY"
cat > "$_REQ_PY" << 'PYEOF'
import json, os, sys
prompt = sys.stdin.read()
request = {
    "model": os.environ["FREELLM_MODEL_VALUE"],
    "messages": [{"role": "user", "content": prompt}],
    "temperature": 0,
    "max_tokens": int(os.environ["FREELLM_MAX_TOKENS_VALUE"])
}
print(json.dumps(request))
PYEOF
FREELLM_MODEL_VALUE="$FREELLM_MODEL" FREELLM_MAX_TOKENS_VALUE="$EFFECTIVE_MAX_TOKENS" python3 -I "$_REQ_PY" <<< "$PROMPT" > "$REQ_FILE"
if [[ ! -s "$REQ_FILE" ]]; then
  exit 1  # request body build failed
fi

# F5 (WhiteHat2 MEDIUM): Authorization header from the key source, never argv. Same
# session-token-file convention as store/freellm-catalog-sync.sh (card 08d1aa90 owns the
# login/refresh flow for that token; this script only reads the cached value). Header goes
# in a 0600 file passed to curl via -H @file, so it never appears in /proc/<pid>/cmdline.
# AUTH_TOKEN/AUTH_HDR are already built above (card 555419a8 moved this earlier, next to the
# startup preflight function) -- nothing left to do here.

# STARTUP PREFLIGHT, RUN HERE (card 555419a8, M2) -- after the content gates above, not before:
# a sensitive prompt must be refused by the content gate regardless of token/network health
# (the --validate-key path, which has no prompt, already ran this immediately after building
# AUTH_HDR). Catches a drifted/rejected token before building and sending the real request.
freellm_startup_preflight || exit $?

# Call API (localhost, 127.0.0.1 only -- enforced above; --noproxy '*' so a proxy env var
# cannot redirect this request off-host, per the L1 fix, WhiteHat NO-GO 28484).
# Each attempt gets only a SLICE of $TIMEOUT (see FREELLM_ATTEMPT_TIMEOUT above);
# curl exit 28 is "operation timeout" -- no response at all arrived -- and is
# the ONLY case retried: every other failure (bad response, refused
# connection, TLS error) is deterministic and a retry would just repeat it.
#
# L2 (card 6f9426d6, CYBERSEC GO 56c9a507 follow-up): the per-attempt clamp above bounds
# EACH slice but not the SUM -- when FREELLM_MAX_ATTEMPTS exceeds TIMEOUT, integer division
# floors FREELLM_ATTEMPT_TIMEOUT to its 1-second minimum, and FREELLM_MAX_ATTEMPTS stalled
# attempts at 1s each can still total far more than TIMEOUT (measured: TIMEOUT=3,
# MAX_ATTEMPTS=9 ran 9348ms). An overall wall-clock deadline, checked before every attempt
# (including the first), is the only way to bound the SUM regardless of how the per-attempt
# slice was computed: once the remaining budget is exhausted, no further attempt is made, and
# the last attempt's own --max-time is clamped to whatever remains so it cannot overrun on
# its own either.
_FREELLM_DEADLINE_S=$(( $(date +%s) + TIMEOUT ))
attempt=1
HTTP_CODE=""
while [[ "$attempt" -le "$FREELLM_MAX_ATTEMPTS" ]]; do
  _freellm_remaining_s=$(( _FREELLM_DEADLINE_S - $(date +%s) ))
  if (( _freellm_remaining_s <= 0 )); then
    echo "FREELLM: overall timeout budget (${TIMEOUT}s) exhausted before attempt $attempt/$FREELLM_MAX_ATTEMPTS -- giving up" >&2
    curl_rc=28
    break
  fi
  _freellm_this_attempt_timeout="$FREELLM_ATTEMPT_TIMEOUT"
  (( _freellm_this_attempt_timeout > _freellm_remaining_s )) && _freellm_this_attempt_timeout="$_freellm_remaining_s"
  HTTP_CODE=$(curl -s -w "%{http_code}" -o "$TMPOUT" -X POST \
    "$FREELLM_API_BASE/chat/completions" \
    -H "Content-Type: application/json" \
    -H @"$AUTH_HDR" \
    --data @"$REQ_FILE" \
    --noproxy '*' \
    --connect-timeout 5 \
    --max-time "$_freellm_this_attempt_timeout" 2>"$TMPERR")
  curl_rc=$?
  if [[ "$curl_rc" -eq 28 && "$attempt" -lt "$FREELLM_MAX_ATTEMPTS" ]]; then
    echo "FREELLM: attempt $attempt/$FREELLM_MAX_ATTEMPTS stalled (no response within ${_freellm_this_attempt_timeout}s) -- retrying" >&2
    attempt=$((attempt + 1))
    continue
  fi
  if [[ "$curl_rc" -eq 28 ]]; then
    echo "FREELLM: all $FREELLM_MAX_ATTEMPTS attempts stalled (no response within ${FREELLM_ATTEMPT_TIMEOUT}s each) -- giving up" >&2
  fi
  break
done

# ---- handle API response ---------------------------------------------------------------
case "$HTTP_CODE" in
  200)
    # Extract the generated text from OpenAI-compatible response. The file path travels via
    # env var (F1 fix), not spliced into source text; no prompt data is read here so a
    # quoted heredoc (no stdin needed) is safe.
    FREELLM_RESPONSE_FILE_PATH="$TMPOUT" python3 -I << 'PYEOF'
import json, os
try:
    with open(os.environ["FREELLM_RESPONSE_FILE_PATH"], 'r') as f:
        response = json.load(f)
    print(response['choices'][0]['message']['content'])
except (json.JSONDecodeError, KeyError, IndexError):
    exit(1)
PYEOF
    _freellm_ledger_log ok
    exit 0
    ;;
  401|403)
    # Card af8ddbf0 (MikroB live incident): the auth token file silently drifted from the
    # server's configured key (64 chars on disk vs 59 in server/data/freeapi.db) and nobody
    # noticed until a live call was manually diagnosed -- this used to be a bare `exit 3`,
    # indistinguishable from any other auth problem. Name the mismatch and where to look.
    echo "FREELLM: auth token in $FREELLM_AUTH_TOKEN_FILE was rejected by the provider (HTTP $HTTP_CODE) -- the token file does not match the server's configured key." >&2
    _freellm_ledger_log fail "auth_${HTTP_CODE}"
    exit 3
    ;;
  404)
    # Card af8ddbf0: a model id the provider's catalog does not have (the old gpt-3.5-turbo
    # default's own failure mode) used to fall into the generic `*` branch below and exit 1
    # with no message at all -- silent, despite 404 being specific. Named separately so a
    # bad FREELLM_MODEL is reported as what it is, not folded into "other API failure".
    echo "FREELLM: model '$FREELLM_MODEL' was rejected by the provider (HTTP 404) -- check it against ${FREELLM_API_BASE}/models." >&2
    _freellm_ledger_log fail "http_${HTTP_CODE}"
    exit 1
    ;;
  429)
    # Card 555419a8 (Cybersec M1 on af8ddbf0): quota used to share exit 3 with auth -- a caller
    # could not tell "wrong token" from "rate limited" without reading stderr text. Own code (5).
    echo "FREELLM: the provider reports quota exhaustion (HTTP 429)." >&2
    _freellm_ledger_log fail quota_429
    exit 5
    ;;
  *)
    # Other API failure
    _freellm_ledger_log fail "http_${HTTP_CODE}"
    exit 1
    ;;
esac
