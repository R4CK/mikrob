#!/usr/bin/env bash
# i18n-draft.sh -- offload i18n translation DRAFTS to the local LLM (card 4245417b).
#
# PURPOSE: for a target locale, find every key the SOURCE (EN) has but the locale is MISSING,
# and draft each translation on the local GPU model (local-llm.sh --task translate) instead of
# burning online Claude tokens. Output is a SEPARATE <lang>.draft.json for human/gate review --
# it NEVER overwrites the real locale file. Namespaces are derived from the SOURCE file's REAL
# structure (all top-level keys, recursively), NOT a hardcoded allowlist -- so a new namespace
# (e.g. vertical.*) can never slip through as a blind spot.
#
# USAGE:
#   i18n-draft.sh --messages-dir <dir> --lang <de|es|fr|it|pl|...> [--source en] [--limit N] [--out <file>]
# EXAMPLE:
#   i18n-draft.sh --messages-dir /path/to/packages/i18n/messages --lang de --limit 30
#
# Draft-only: the .draft.json is reviewed/merged by a human + the i18n gate before shipping.
# No secrets; no hardcoded project paths (pass --messages-dir). Ollama must be up (local-llm.sh).
#
# FREELLM FALLBACK (card 61873916, part of ec34da99). Before this card, a key whose local-llm.sh
# call failed (down/busy/disabled) was simply SKIPPED -- no draft, no retry, same shape as an
# empty model response. Now: ANY non-zero exit from local-llm.sh for a given key routes that one
# key through freellm-call.sh instead (same idiom as offload-dispatch.sh's try_freellm_for_leaf),
# before giving up on it. Conservative on purpose -- a narrower exit-code allowlist would silently
# skip a key on an exit code this script has not seen yet (local-llm.sh documents 2/3/4/5/6/9, and
# a future code is as plausible as any of those). freellm-call.sh missing/not executable is NOT a
# hard failure (same `[[ -f ]]`-gated-optional pattern as VRAM_GUARD below) -- the key is just
# skipped, as before this card.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LLM_SH="$SCRIPT_DIR/local-llm.sh"
FREELLM_SH="$SCRIPT_DIR/freellm-call.sh"

MSG_DIR=""; LANG_CODE=""; SOURCE="en"; LIMIT="40"; OUT=""
die() { echo "i18n-draft: $2" >&2; exit "$1"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --messages-dir) MSG_DIR="$2"; shift 2 ;;
    --lang)         LANG_CODE="$2"; shift 2 ;;
    --source)       SOURCE="$2"; shift 2 ;;
    --limit)        LIMIT="$2"; shift 2 ;;
    --out)          OUT="$2"; shift 2 ;;
    -h|--help)      awk 'NR==1{next} /^#/{sub(/^# ?/,"");print;next} {exit}' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die 4 "unknown arg '$1'; see --help" ;;
  esac
done
[[ -n "$MSG_DIR" ]] || die 4 "--messages-dir is required"
[[ -n "$LANG_CODE" ]] || die 4 "--lang is required"
[[ -x "$LLM_SH" ]] || die 4 "local-llm.sh not found/executable at $LLM_SH"

# VRAM PRESSURE (card 108c7b10). Checked BEFORE any locale file is read: every step after this one
# exists only to feed the model, so asking the GPU first is the cheap order here (the opposite of
# local-llm-rag.sh, where the content router can decide `online` without spending an nvidia-smi).
#
# KEPT on purpose (card 090ab223, which removed this same call from 4 of the other 5 dispatchers):
# this is a LOAD-BEARING pre-check here, not defense-in-depth. The translation loop below (one
# subprocess per missing key, up to --limit, default 40) has no busy-break logic at all -- unlike
# route-classify.sh/card-build-route.sh, it does not stop at the first local-llm.sh call that comes
# back GPU-busy. Removing this would mean, under a real HOLD, up to 40 doomed subprocess spawns
# (each re-running vram-guard-check.sh itself) instead of one clean early exit, and a different
# OUTPUT shape besides (today: no .draft.json at all; without this: an empty one). See DECISIONS.md.
#
# Exit 3, NOT 4: code 4 in this script means the caller passed something wrong, and a full GPU is not
# a usage error -- it is a capacity condition the caller can retry unchanged. A separate code lets a
# wrapper tell "fix your arguments" from "try again later". Missing guard -> skipped; any non-zero
# exit from it -> no draft, same direction as every other call site.
# MASTER LOCAL-FIRST-DRAFT SWITCH (card d57d8a01, Peti Telegram 10951), checked before the VRAM
# guard below -- cheaper (no nvidia-smi) and more authoritative (an operator-set switch, not a
# capacity reading). Same exit code (3) and same caller contract: "no draft was written, the
# source locale is untouched, go online instead".
# shellcheck source=./local-first-draft-check.sh
. "$SCRIPT_DIR/local-first-draft-check.sh"
local_first_draft_enabled || die 3 "local-first-draft is OFF (dashboard switch) -- NO draft was written; translate online instead"

VRAM_GUARD="${I18N_DRAFT_VRAM_GUARD:-$SCRIPT_DIR/vram-guard-check.sh}"
if [[ -f "$VRAM_GUARD" ]]; then
  # `|| vram_rc=$?` rather than `; vram_rc=$?` -- this script runs under `set -e`, unlike the three
  # call sites card f9bad591 wired, so a HOLD from the guard would kill the script AT THE ASSIGNMENT
  # and never reach the check below. Measured: exit 1 with an empty stderr, i.e. the message that
  # explains what happened never printed. The selftest caught it.
  vram_rc=0
  vram_line="$(bash "$VRAM_GUARD" 2>/dev/null)" || vram_rc=$?
  [[ "$vram_rc" -eq 0 ]] || die 3 "the local model cannot take work now (${vram_line:-no output}, rc=$vram_rc) -- NO draft was written; re-run when the GPU frees up"
fi
EN_PATH="$MSG_DIR/$SOURCE.json"; LANG_PATH="$MSG_DIR/$LANG_CODE.json"
[[ -f "$EN_PATH" ]] || die 4 "source locale not found: $EN_PATH"
[[ -f "$LANG_PATH" ]] || die 4 "target locale not found: $LANG_PATH"
[[ "$LIMIT" =~ ^[0-9]+$ ]] || die 4 "--limit must be a non-negative integer"
[[ -n "$OUT" ]] || OUT="$MSG_DIR/$LANG_CODE.draft.json"

# Human-readable language name for the translation prompt (fallback: the code itself).
case "$LANG_CODE" in
  de) LANGNAME="German" ;; es) LANGNAME="Spanish" ;; fr) LANGNAME="French" ;;
  it) LANGNAME="Italian" ;; pl) LANGNAME="Polish" ;; hu) LANGNAME="Hungarian" ;;
  nl) LANGNAME="Dutch" ;; pt) LANGNAME="Portuguese" ;; *) LANGNAME="$LANG_CODE" ;;
esac

EN_PATH="$EN_PATH" LANG_PATH="$LANG_PATH" OUT_PATH="$OUT" LIMIT="$LIMIT" \
LANG_CODE="$LANG_CODE" LANGNAME="$LANGNAME" LLM_SH="$LLM_SH" FREELLM_SH="$FREELLM_SH" python3 - <<'PY'
import json, os, subprocess

# Same instruction local-llm.sh's --task translate template carries (store/local-llm-skills/
# translate.txt) -- freellm-call.sh has no --task/system-prompt concept of its own (one plain
# user message), so the instruction travels inline in the prompt text instead.
FREELLM_SYSTEM = (
    "You are a professional software-UI translator. Output ONLY the translation of the given "
    "string into the named target language: no quotes, no preamble, no explanation, no "
    "alternatives, no notes. Preserve every ICU / message placeholder EXACTLY as written "
    "({name}, {count}, {rate}, {page}, <b>...</b>, %s). Keep it concise and natural for a SaaS "
    "product UI. If the string is a brand name, an abbreviation, a unit, or already "
    "language-neutral, return it unchanged."
)

en = json.load(open(os.environ['EN_PATH'], 'r', encoding='utf-8'))
cur = json.load(open(os.environ['LANG_PATH'], 'r', encoding='utf-8'))

def flatten(d, prefix=''):
    flat = {}
    for k, v in d.items():
        nk = f'{prefix}.{k}' if prefix else k
        if isinstance(v, dict):
            flat.update(flatten(v, nk))
        else:
            flat[nk] = v
    return flat

flat_en, flat_cur = flatten(en), flatten(cur)
# Missing = present in the EN source (real namespaces), absent in the target locale.
missing = [(k, v) for k, v in flat_en.items() if k not in flat_cur and isinstance(v, str)]

freellm_sh = os.environ.get('FREELLM_SH', '')
freellm_usable = bool(freellm_sh) and os.access(freellm_sh, os.X_OK)

out, drafted, via_freellm = {}, 0, 0
for k, v in missing[:int(os.environ['LIMIT'])]:
    task_prompt = f"Target language: {os.environ['LANGNAME']} ({os.environ['LANG_CODE']}). String: {v}"
    r = subprocess.run(
        [os.environ['LLM_SH'], '--task', 'translate', '--caller', 'i18n-draft', task_prompt],
        capture_output=True, text=True)
    draft = (r.stdout or '').strip()
    # local-llm.sh down/busy/disabled (card 61873916): fall back to freellm-call.sh for this key
    # rather than skipping it outright. See the FREELLM FALLBACK header comment for scope.
    if r.returncode != 0 and freellm_usable:
        fr = subprocess.run(
            [freellm_sh], input=f"{FREELLM_SYSTEM}\n\n{task_prompt}", capture_output=True, text=True,
            env={**os.environ, 'FREELLM_CALLER': 'i18n-draft', 'FREELLM_TASK_LABEL': 'i18n-draft'})
        draft = (fr.stdout or '').strip()
        if draft:
            via_freellm += 1
    if not draft:
        continue
    node = out
    parts = k.split('.')
    for p in parts[:-1]:
        node = node.setdefault(p, {})
    node[parts[-1]] = draft
    drafted += 1

json.dump(out, open(os.environ['OUT_PATH'], 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print(f"candidates={len(missing)} drafted={drafted} via_freellm={via_freellm} out={os.environ['OUT_PATH']}")
PY
