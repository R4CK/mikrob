#!/usr/bin/env bash
# freellm-handoff.sh -- card 7b200ed4 req 3: system hands a card's context to the best
# available free coder model, running in an AGENT HARNESS WITH TOOLS (not single-shot --
# MikroB's own correction in comment 41196: a single-shot prompt+file-dump call, not the
# models, caused ec34da99's "not yet" verdict). The result lands as a DRAFT comment on the
# card; this script NEVER commits, NEVER pushes, NEVER moves the card. An owner agent reviews
# and integrates by hand.
#
# USAGE:
#   freellm-handoff.sh <card-id>                      # fetch the card from the live dashboard
#   freellm-handoff.sh <card-id> --dry-run             # gate + build the pack, print it, no model call
#   freellm-handoff.sh <card-id> --card-json <file>    # read card JSON from a fixture (tests)
#
# EXIT CODES: 0 ok  |  2 disabled/invalid config  |  4 gate refused (scope/category/secret-PII)  |
#             1 other failure (opencode error/timeout/unparseable output)
#
# SCOPE GATE (checked BEFORE any pack is built, cheapest-first, card 7b200ed4 Nincs benne):
#   1. card.project must be "MikroB" -- mopsion/non-MikroB cards are out of scope outright.
#   2. gemini-agy-category-check.py on the RAW card JSON (same contract freellm-call.sh's own
#      content gate and the fleet's local-offload router already use) -- catches mopsion/
#      security/auth/finance stems in free text AND the exact-token BLOCKED_LABEL_TOKENS set
#      (covers "[SEC]"/"auth"/"tenant" bracket tags and labels). Peti's skip_category removal
#      (card 6d8ef952) is scoped to offload-dispatch.sh's LOCAL-vs-ONLINE routing decision, not
#      to content actually reaching an external free API -- this script sends pack text to a
#      third-party gateway, so the hard gate stays, same as freellm-call.sh's own.
# SECOND GATE (after the pack is assembled, since a touched file can leak something the card
# text alone didn't): the same secret/PII redactor freellm-call.sh uses, over the WHOLE pack.
#
# SECURITY: no secret in argv/log/stdout. The scratch worktree this script creates to run the
# model's tool-use loop in is torn down unconditionally (trap EXIT) regardless of outcome; the
# model's edits inside it are read back as a draft, never git add/commit/push'd from there.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

FREELLM_SWITCH="${FREELLM_SWITCH:-$ROOT/store/freellm-enabled.json}"
FREELLM_API_BASE="${FREELLM_API_BASE:-http://127.0.0.1:3001/v1}"
FREELLM_AUTH_TOKEN_FILE="${FREELLM_AUTH_TOKEN_FILE:-/home/neon/.config/freellmapi/auth-token}"
CATEGORY_CHECK="${FREELLM_CATEGORY_CHECK_OVERRIDE:-$ROOT/store/gemini-agy-category-check.py}"
DASHBOARD_URL="${DASHBOARD_URL:-http://localhost:3420}"
DASHBOARD_TOKEN_FILE="${DASHBOARD_TOKEN_FILE:-$ROOT/store/.dashboard-token}"
FREELLM_HANDOFF_MODEL="${FREELLM_HANDOFF_MODEL:-auto}"
FREELLM_HANDOFF_TIMEOUT="${FREELLM_HANDOFF_TIMEOUT:-300}"
FREELLM_OPENCODE_BIN="${FREELLM_OPENCODE_BIN:-/home/neon/.local/opt/backend2-opencode/node_modules/.bin/opencode}"
FREELLM_HANDOFF_WORKTREE_SOURCE="${FREELLM_HANDOFF_WORKTREE_SOURCE:-$ROOT}"
FREELLM_HANDOFF_SOURCE_REF="${FREELLM_HANDOFF_SOURCE_REF:-origin/develop}"
FREELLM_HANDOFF_MAX_DRAFT_CHARS="${FREELLM_HANDOFF_MAX_DRAFT_CHARS:-8000}"
FREELLM_HANDOFF_MAX_PACK_FILE_CHARS="${FREELLM_HANDOFF_MAX_PACK_FILE_CHARS:-20000}"
FREELLM_HANDOFF_MAX_PACK_FILES="${FREELLM_HANDOFF_MAX_PACK_FILES:-8}"

if [[ $# -lt 1 ]]; then
  echo "usage: freellm-handoff.sh <card-id> [--dry-run] [--card-json <file>]" >&2
  exit 1
fi
CARD_ID="$1"; shift
DRY_RUN=0
CARD_JSON_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --card-json) CARD_JSON_FILE="${2:-}"; shift 2 ;;
    *) echo "freellm-handoff.sh: unknown arg '$1'" >&2; exit 1 ;;
  esac
done

_WRAP_PY="" _GATE_PY="" _PACK_PY="" _OC_CFG_PY="" WORKTREE_DIR="" AUTH_HDR_FILE=""
# token-header-no-tempfile.selftest.sh (card 0aba66b8): AUTH_HDR_FILE holds a real Bearer token
# on disk between mktemp and the explicit rm -f below -- an untrapped SIGTERM mid-run would leave
# it there. The EXIT trap below is the backstop; it fires on signal termination too, not just on
# normal exit.
trap 'rm -f "$_WRAP_PY" "$_GATE_PY" "$_PACK_PY" "$_OC_CFG_PY" "$AUTH_HDR_FILE"; [[ -n "$WORKTREE_DIR" ]] && git -C "$FREELLM_HANDOFF_WORKTREE_SOURCE" worktree remove --force "$WORKTREE_DIR" >/dev/null 2>&1; [[ -n "$WORKTREE_DIR" ]] && rm -rf "$WORKTREE_DIR"' EXIT

# ---- check freellm switch (same fail-closed convention as freellm-call.sh) --------------
if [[ ! -f "$FREELLM_SWITCH" ]] || [[ ! -r "$FREELLM_SWITCH" ]]; then
  exit 2
fi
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
  exit 2
fi

# ---- fetch or load the card -------------------------------------------------------------
if [[ -n "$CARD_JSON_FILE" ]]; then
  [[ -r "$CARD_JSON_FILE" ]] || { echo "freellm-handoff.sh: cannot read --card-json $CARD_JSON_FILE" >&2; exit 1; }
  CARD_JSON="$(cat "$CARD_JSON_FILE")"
else
  [[ -r "$DASHBOARD_TOKEN_FILE" ]] || { echo "freellm-handoff.sh: no dashboard token file at $DASHBOARD_TOKEN_FILE" >&2; exit 1; }
  DASHBOARD_TOKEN="$(tr -d '\n' < "$DASHBOARD_TOKEN_FILE")"
  AUTH_HDR_FILE="$(mktemp)"; chmod 0600 "$AUTH_HDR_FILE"
  printf 'Authorization: Bearer %s\n' "$DASHBOARD_TOKEN" > "$AUTH_HDR_FILE"
  CARD_JSON="$(curl -s -H @"$AUTH_HDR_FILE" "$DASHBOARD_URL/api/kanban/$CARD_ID" --connect-timeout 5 --max-time 15)"
  rm -f "$AUTH_HDR_FILE"
fi
if [[ -z "$CARD_JSON" ]]; then
  echo "freellm-handoff.sh: empty card response for $CARD_ID" >&2
  exit 1
fi

# ---- scope gate 1: project must be MikroB ------------------------------------------------
CARD_PROJECT="$(CARD_JSON_VALUE="$CARD_JSON" python3 -I -c '
import json, os
try:
    d = json.loads(os.environ["CARD_JSON_VALUE"])
    print(d.get("project") or "")
except Exception:
    print("")
' 2>/dev/null)"
if [[ "$CARD_PROJECT" != "MikroB" ]]; then
  exit 4
fi

# ---- scope gate 2: the real category/BLOCKED_LABEL_TOKENS checker, on the RAW card JSON --
if [[ ! -f "$CATEGORY_CHECK" ]]; then
  exit 2
fi
DETECTED_CAT="$(printf '%s' "$CARD_JSON" | python3 -I "$CATEGORY_CHECK" 2>/dev/null)"
CHECK_RC=$?
if [[ "$CHECK_RC" -ne 0 ]]; then
  exit 4
fi
if [[ -n "$DETECTED_CAT" ]]; then
  exit 4
fi

# ---- build the context pack: title + description + full content of touched files --------
# Whole-file protocol (ec34da99: "diffs unparseable") -- files the description names are
# inlined in FULL, not as a diff/patch, capped per-file and in count so a card that happens to
# mention many paths cannot blow the pack past what the model can usefully read.
_PACK_PY="$(mktemp)"; chmod 0600 "$_PACK_PY"
cat > "$_PACK_PY" << 'PYEOF'
import json, os, re, subprocess, sys

card = json.loads(os.environ["CARD_JSON_VALUE"])
title = str(card.get("title") or "")
desc = str(card.get("description") or "")
root = os.environ["PACK_ROOT"]
max_file_chars = int(os.environ["MAX_FILE_CHARS"])
max_files = int(os.environ["MAX_FILES"])

# Conservative path-looking token: a relative path with at least one '/' and a plausible
# extension, so prose words ("src code", "the API") are not mistaken for real paths.
PATH_RE = re.compile(r'\b[\w./-]+/[\w.-]+\.(?:ts|tsx|js|mjs|py|sh|json|md|yml|yaml)\b')
candidates = []
seen = set()
for m in PATH_RE.finditer(title + "\n" + desc):
    p = m.group(0).lstrip('./')
    if p in seen:
        continue
    seen.add(p)
    candidates.append(p)

# CYBERSEC NO-GO 43680 F-2 (card 7b200ed4): PATH_RE accepts a traversal shape like
# "store/../../x/note.md" and the old code joined it onto root with no containment check, so a
# card description chooses what leaves the host. Two independent checks now apply, root first:
# (1) realpath containment -- the resolved path must stay under root (blocks ../, and blocks a
#     symlink inside the repo that points outside it, since realpath follows symlinks);
# (2) git-tracked allowlist -- only files `git ls-files` reports for this root are eligible, so
#     an untracked file placed on disk (secret, local scratch) cannot be inlined even if it
#     happens to sit inside the repo and pass check (1).
root_real = os.path.realpath(root)
try:
    tracked = set(
        subprocess.run(
            ['git', '-C', root, 'ls-files', '-z'],
            capture_output=True, check=True, timeout=10,
        ).stdout.decode('utf-8', errors='replace').split('\0')
    )
except Exception:
    tracked = set()

parts = [f"# Card {os.environ['CARD_ID']}: {title}\n\n{desc}\n"]
included = 0
for p in candidates:
    if included >= max_files:
        parts.append(f"\n(skipped {len(candidates) - included} more referenced path(s) -- file-count cap reached)\n")
        break
    if p not in tracked:
        continue
    full_real = os.path.realpath(os.path.join(root, p))
    if os.path.commonpath([root_real, full_real]) != root_real:
        continue
    full = full_real
    if not os.path.isfile(full):
        continue
    try:
        with open(full, 'r', errors='replace') as f:
            content = f.read(max_file_chars + 1)
    except Exception:
        continue
    truncated = len(content) > max_file_chars
    if truncated:
        content = content[:max_file_chars]
    parts.append(f"\n## File: {p}{' (truncated)' if truncated else ''}\n```\n{content}\n```\n")
    included += 1

sys.stdout.write("".join(parts))
PYEOF
PACK="$(CARD_JSON_VALUE="$CARD_JSON" CARD_ID="$CARD_ID" PACK_ROOT="$FREELLM_HANDOFF_WORKTREE_SOURCE" \
  MAX_FILE_CHARS="$FREELLM_HANDOFF_MAX_PACK_FILE_CHARS" MAX_FILES="$FREELLM_HANDOFF_MAX_PACK_FILES" \
  python3 -I "$_PACK_PY")"
if [[ -z "$PACK" ]]; then
  echo "freellm-handoff.sh: failed to build the context pack" >&2
  exit 1
fi

# ---- second gate: secret/PII redactor over the WHOLE assembled pack (not just the card
# text -- a touched file could leak something the card description never mentioned) --------
_GATE_PY="$(mktemp)"; chmod 0600 "$_GATE_PY"
cat > "$_GATE_PY" << 'PYEOF'
import re, sys, unicodedata

text = sys.stdin.read()

_HOMOGLYPH_MAP = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x",
    "і": "i", "ѕ": "s", "һ": "h", "ԃ": "d", "ɡ": "g", "ⅰ": "i",
})
_INVISIBLE_CODEPOINTS = {"⠀"}
_DEFAULT_IGNORABLE_RANGES = (
    (0x180B, 0x180D), (0x180F, 0x180F), (0x2065, 0x2065), (0xFE00, 0xFE0F),
    (0xFFF0, 0xFFF8), (0xE0000, 0xE0000), (0xE0002, 0xE001F), (0xE0080, 0xE00FF), (0xE0100, 0xE0FFF),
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
python3 -I "$_GATE_PY" <<< "$PACK" >/dev/null 2>&1 || exit 4

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf '%s' "$PACK"
  exit 0
fi

# ---- throwaway scratch worktree, off origin/develop ---------------------------------------
# CYBERSEC NO-GO 43680 F-1 (card 7b200ed4): no node_modules symlink into this worktree any more.
# With bash/task denied below, nothing in here can run npm/tsc anyway, so the symlink was pure
# attack surface (measured: a bash tool call could write through it into the SOURCE repo's real
# node_modules -- a persistent dependency tamper reachable by any free model this script runs).
WORKTREE_DIR="$(mktemp -d -t freellm-handoff-XXXXXX)"
rm -rf "$WORKTREE_DIR"  # mktemp -d creates it; worktree add requires the path to not exist
if ! git -C "$FREELLM_HANDOFF_WORKTREE_SOURCE" worktree add --detach "$WORKTREE_DIR" "$FREELLM_HANDOFF_SOURCE_REF" >/dev/null 2>&1; then
  echo "freellm-handoff.sh: could not create a scratch worktree at $WORKTREE_DIR" >&2
  WORKTREE_DIR=""
  exit 1
fi

# ---- project-local opencode config, scoped to this one scratch worktree ------------------
if [[ ! -r "$FREELLM_AUTH_TOKEN_FILE" ]]; then
  exit 2
fi
FREELLMAPI_API_KEY="$(tr -d '\n' < "$FREELLM_AUTH_TOKEN_FILE")"
[[ -n "$FREELLMAPI_API_KEY" ]] || exit 2

_OC_CFG_PY="$(mktemp)"; chmod 0600 "$_OC_CFG_PY"
cat > "$_OC_CFG_PY" << 'PYEOF'
import json, os
cfg = {
    "$schema": "https://opencode.ai/config.json",
    "model": f"freellmapi/{os.environ['OC_MODEL']}",
    "provider": {
        "freellmapi": {
            "npm": "@ai-sdk/openai-compatible",
            "name": "FreeLLMAPI (local)",
            "options": {"baseURL": os.environ["OC_BASE_URL"], "apiKey": "{env:FREELLMAPI_API_KEY}"},
            "models": {os.environ["OC_MODEL"]: {"name": os.environ["OC_MODEL"], "limit": {"context": 131072, "output": 16384}}},
        },
    },
    # CYBERSEC NO-GO 43680 F-1 (card 7b200ed4): `--auto` alone ("auto-approve permissions that
    # are not explicitly denied") left every tool open -- measured, a stub tool-call probe got a
    # bash call offered and executed, read a file outside the worktree, and the opencode-reported
    # "Available tools" list named bash/webfetch/task alongside edit/read/glob/grep. Denying a
    # category here removes the tool from that list entirely (confirmed: the model then gets
    # "Model tried to call unavailable tool"), not just a per-call refusal.
    #   bash/webfetch/task: denied outright -- this script's own job is "read context, draft an
    #     answer", never "execute code" or "fetch a URL" or "spawn a sub-agent".
    #   external_directory: denied -- confirmed by the same probe that a `read` call for an
    #     absolute path outside the worktree is then refused ("rule which prevents you from
    #     using this specific tool call"), closing the "read the dashboard token file" path.
    #   edit: left "allow" -- the one capability this handoff exists to use, confined to the
    #     scratch worktree by the external_directory deny above.
    "permission": {
        "bash": "deny",
        "webfetch": "deny",
        "task": "deny",
        "external_directory": "deny",
        "edit": "allow",
    },
}
with open(os.path.join(os.environ["OC_WORKTREE"], "opencode.json"), "w") as f:
    json.dump(cfg, f)
PYEOF
OC_MODEL="$FREELLM_HANDOFF_MODEL" OC_BASE_URL="$FREELLM_API_BASE" OC_WORKTREE="$WORKTREE_DIR" python3 -I "$_OC_CFG_PY"

# ---- run opencode, non-interactive, bounded wall-clock --------------------------------
if [[ ! -x "$FREELLM_OPENCODE_BIN" ]]; then
  echo "freellm-handoff.sh: opencode binary not found/executable at $FREELLM_OPENCODE_BIN" >&2
  exit 1
fi
OC_OUT="$(mktemp)"
# CYBERSEC NO-GO 43680 F-1: the child no longer inherits this process's full environment (which
# would include e.g. the dashboard token or CLAUDE_CODE_MESSAGING_TOKEN-shaped vars the model's
# own `env` tool call could read and send to the provider) -- scrubbed to exactly what opencode
# and the provider call need. A scratch HOME keeps it from touching the real agent's opencode
# state/cache.
OC_SCRATCH_HOME="$(mktemp -d)"
timeout "$FREELLM_HANDOFF_TIMEOUT" env -i \
  HOME="$OC_SCRATCH_HOME" PATH="/usr/bin:/bin" FREELLMAPI_API_KEY="$FREELLMAPI_API_KEY" \
  "$FREELLM_OPENCODE_BIN" run "$PACK" \
  --dir "$WORKTREE_DIR" --model "freellmapi/$FREELLM_HANDOFF_MODEL" \
  --format json --auto --pure > "$OC_OUT" 2>&1
OC_RC=$?
rm -rf "$OC_SCRATCH_HOME"
if [[ "$OC_RC" -eq 124 ]]; then
  echo "freellm-handoff.sh: opencode timed out after ${FREELLM_HANDOFF_TIMEOUT}s" >&2
  rm -f "$OC_OUT"
  exit 1
fi
if [[ "$OC_RC" -ne 0 ]]; then
  echo "freellm-handoff.sh: opencode exited $OC_RC" >&2
  cat "$OC_OUT" >&2
  rm -f "$OC_OUT"
  exit 1
fi

# ---- extract a readable draft from opencode's JSON event stream, capped -----------------
DRAFT="$(OC_OUT_FILE="$OC_OUT" MAX_CHARS="$FREELLM_HANDOFF_MAX_DRAFT_CHARS" python3 -I -c '
import json, os, sys
path = os.environ["OC_OUT_FILE"]
max_chars = int(os.environ["MAX_CHARS"])
texts = []
with open(path, "r", errors="replace") as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue
        # opencode --format json emits one JSON object per line/event; a text-part event
        # carries the assistant text we want. Unknown shapes are skipped, not fatal.
        part = evt.get("part") if isinstance(evt, dict) else None
        if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
draft = "\n".join(texts).strip()
if len(draft) > max_chars:
    draft = draft[:max_chars] + f"\n\n(truncated, {len(draft) - max_chars} more chars cut)"
sys.stdout.write(draft)
' 2>/dev/null)"
rm -f "$OC_OUT"
if [[ -z "$DRAFT" ]]; then
  echo "freellm-handoff.sh: opencode produced no readable text output" >&2
  exit 1
fi

# ---- post as a DRAFT comment, never a commit/push, never a status change ----------------
[[ -r "$DASHBOARD_TOKEN_FILE" ]] || { echo "freellm-handoff.sh: no dashboard token file at $DASHBOARD_TOKEN_FILE" >&2; exit 1; }
DASHBOARD_TOKEN="$(tr -d '\n' < "$DASHBOARD_TOKEN_FILE")"
AUTH_HDR_FILE="$(mktemp)"; chmod 0600 "$AUTH_HDR_FILE"
printf 'Authorization: Bearer %s\n' "$DASHBOARD_TOKEN" > "$AUTH_HDR_FILE"
COMMENT_FILE="$(mktemp)"
DRAFT_VALUE="$DRAFT" MODEL_VALUE="$FREELLM_HANDOFF_MODEL" python3 -I -c '
import json, os
model = os.environ["MODEL_VALUE"]
body = (
    f"FREELLM DRAFT (model=freellmapi/{model}, never auto-integrated -- "
    "review before use):\n\n" + os.environ["DRAFT_VALUE"]
)
print(json.dumps({"author": "freellm-handoff", "content": body}))
' > "$COMMENT_FILE"
curl -s -H @"$AUTH_HDR_FILE" -X POST "$DASHBOARD_URL/api/kanban/$CARD_ID/comments" \
  -H "Content-Type: application/json" --data-binary @"$COMMENT_FILE" --connect-timeout 5 --max-time 15 >/dev/null
POST_RC=$?
rm -f "$AUTH_HDR_FILE" "$COMMENT_FILE"
exit "$POST_RC"
