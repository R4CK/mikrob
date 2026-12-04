#!/usr/bin/env bash
# gate-pretriage-card.sh -- run the local mechanical pre-triage for ONE kanban card and post the
# result as a verdict:null INPUT comment, so a gate agent starts from deterministic facts instead of
# spending online Claude tokens re-deriving them (card 83191d8d; wires card 7041c165's gate-pretriage.sh).
#
# The gate-reconciler scheduled task calls this in the "REVIEW present, gate not yet dispatched" branch,
# BEFORE dispatching the gate. It is NOT a verdict: the posted comment carries no PASS/FAIL/GO/NO-GO and
# never moves the card. Idempotent per commit -- it will not re-post for a HEAD it already triaged.
#
# USAGE:
#   gate-pretriage-card.sh <cardId> [--dry-run] [--trunk]        # resolve repo+commit from the API, post
#   gate-pretriage-card.sh --repo <path> --sha <sha> --dry-run [--trunk]  # offline core (tests/manual)
#
# --trunk: OPT-IN ONLY, land-parity measurement (lint-ratchet + DECISIONS append-union + importer
# sweep via fleet-test.sh against the current trunk tip, card a42d27e1). This merges the branch, runs
# the branch's OWN test files and lint config as real code -- NEVER pass this from the automatic
# heartbeat-consolidated scheduled task, which calls this script unattended every ~30 minutes before
# any gate has read the diff (Cybersec NO-GO 33120 on 6a8a7b848, MikroB decision msg 20826: a
# harness-file skip alone does not close this -- the importer sweep still executes unattended,
# branch-controlled module code for the ordinary case of a changed src file an existing test imports).
# Pass --trunk ONLY when a gate agent invokes this script itself, by hand or from its own scripted
# pre-check, inside its own disposable gate worktree -- at that point a human/agent gate seat is
# already attending the result, which is the trust boundary this flag exists to preserve.
#
# EXIT: 0 on success or a benign skip (no card, unresolved commit, already posted); 2 on usage error.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DASH="http://localhost:3420"
TOKEN_FILE="$HERE/.dashboard-token"
PRETRIAGE="$HERE/gate-pretriage.sh"
# ADVISORY LOCAL-MODEL SUMMARY, opt-in (card 7c1182f6, freellmapi routine call-site). This is the
# routine, unattended, ~30-minute caller named in that card's own "revive a routine caller" ask:
# the gate-reconciler scheduled task calls THIS script already, every cycle, before any gate has
# dispatched. OFF by default (missing/malformed switch file = OFF, same fail-closed convention as
# every other switch file in this repo, e.g. freellm-enabled.json) so existing behaviour/tests are
# completely unaffected until the switch file is deliberately created. When ON, this appends
# gate-pretriage.sh's OWN `--explain` advisory text (local-model summary, now with a freellm
# fallback -- see that script's own comment) to the posted comment, clearly labelled, never as a
# check result or a verdict.
EXPLAIN_SWITCH="${GATE_PRETRIAGE_EXPLAIN_SWITCH_OVERRIDE:-$HERE/gate-pretriage-explain-enabled.json}"
explain_enabled() {
  [[ -f "$EXPLAIN_SWITCH" ]] || return 1
  local v
  v="$(python3 -I -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("false"); sys.exit(0)
print("true" if isinstance(d, dict) and d.get("enabled") is True else "false")
' "$EXPLAIN_SWITCH" 2>/dev/null)" || return 1
  [[ "$v" == "true" ]]
}
# The marker is greppable AND states plainly this is not a verdict; idempotency keys on "MARKER @ <sha>".
MARKER="GATE PRE-TRIAGE (mechanikus, verdict:null)"
CLEANCORE_REPO="/mnt/h/LM_Studio_Workdir/mopsion"
MIKROB_REPO="/home/neon/marveen"

CARD=""; REPO=""; SHA=""; DRYRUN=0; TITLE=""; DESC=""; PEER_SHA=""; PRIOR_SHA=""; TRUNK_CHECK=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRYRUN=1; shift ;;
    --trunk) TRUNK_CHECK=1; shift ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --sha) SHA="${2:-}"; shift 2 ;;
    --title) TITLE="${2:-}"; shift 2 ;;
    --desc) DESC="${2:-}"; shift 2 ;;
    --peer-gate-sha) PEER_SHA="${2:-}"; shift 2 ;;
    --prior-gate-sha) PRIOR_SHA="${2:-}"; shift 2 ;;
    --*) echo "gate-pretriage-card: unknown arg '$1'" >&2; exit 2 ;;
    *) CARD="$1"; shift ;;
  esac
done

# SECURITY (Cybersec lesson gate-ops-scripts-token-in-argv): the dashboard bearer token must NEVER be
# passed on a curl command line -- /proc/<pid>/cmdline is world-readable, so `curl -H "Authorization:
# Bearer <token>"` leaks it to any local user/process. Instead we write the header to a private 0600
# temp file ONCE and pass `-H @"$hdr_file"`; the file is unlinked on EXIT. Same pattern as
# weekly-usage-panel-read.sh. The header file is created lazily (only card mode needs it; the offline
# --repo/--sha core never touches the network).
hdr_file=""
cleanup() { [ -n "$hdr_file" ] && rm -f "$hdr_file" 2>/dev/null || true; }
trap cleanup EXIT

ensure_auth_header() {
  [ -n "$hdr_file" ] && return 0
  hdr_file="$(mktemp)" || return 1
  chmod 600 "$hdr_file"
  printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" > "$hdr_file"
}

# For a MERGE commit (2+ parents), diffing against the first parent (this script's own `<sha>~1`
# convention) silently assumes trunk always sits in parent-slot 1. It does for a standard land
# (marveen-land.sh / cleancore-land.sh check out origin/<trunk> and merge the agent branch IN, so
# parent 1 IS trunk-before-the-merge) -- but an agent's own ad-hoc "resolve a conflict by merging
# origin/<trunk> into my OWN branch mid-landing" puts trunk in parent 2 instead. Measured live (card
# 5b4cca21, Cybersec's finding on commit 2c56d300, card 132a6cfb comment 15118): the pre-triage
# reported apps/api backend files that belonged to an ENTIRELY DIFFERENT card, because parent 1 there
# was Fron Ted's own branch tip, not trunk -- whoever trusted that file list was reviewing someone
# else's code.
#
# Card 12a2fcfa, Cybered's finding on a624f539's delta-gate (comment 4805 point 5): a plain `sha~1`
# only ever diffs the LATEST commit, so a card that accumulated MULTIPLE commits since its last
# review (not a merge) loses everything before the last one -- measured live, bd8434d8..bc2e4123
# (3 files, 2 commits) pre-triaged as a 1-file diff because only the second commit's own parent was
# looked at. Priority order, resolved by the caller:
#   1. DELTA-GATE: a prior Gate-SHA is known (the card's own earlier REVIEW) -- diff from THAT commit.
#      It is the exact boundary of what a gate already reviewed, whatever shape the new commits take.
#   2. FIRST GATE (no prior Gate-SHA, or it does not resolve in this repo): diff from
#      `merge-base(sha, origin/<trunk>)` -- the branch's fork point, so the WHOLE branch is seen, not
#      just the tip commit's own parent.
# `git merge-base <sha> origin/<trunk>` finds whichever parent already sits on trunk's history, in
# EITHER parent slot, with no assumption about parent order -- this is the exact method Cybersec used
# by hand to get the correct 5-file list in the 5b4cca21 finding, and it degrades to the old `sha~1`
# behaviour for a single, up-to-date commit (its own parent already IS the fork point), so the common
# case is unchanged by generalizing it beyond merge commits. Two things keep it from making that
# common case worse (the regression [[marveen-gate-shas-are-merges-diff-the-branch-side]] warns about
# -- an older base sweeps in whatever ELSE landed on trunk between the branch's fork point and its own
# merge):
#   1. Trunk here only ever fast-forwards (never rebased), so this merge-base is the SAME answer at
#      merge time and at any later query time -- it is not "whatever trunk happens to be today".
#   2. A standard land's own merge commit becomes trunk's new tip immediately on push, so for that
#      case `merge-base(sha, origin/trunk)` degenerates to `sha` itself (an empty diff) the moment it
#      lands -- caught below and treated as "could not use this method", falling back to the exact
#      `sha~1` this script always used.
# Card a42d27e1: pulled out of resolve_diff_base so the land-parity check below (which needs the
# CURRENT trunk tip, not a merge-base) can name the same trunk without re-deriving the per-repo rule.
trunk_for_repo() {
  case "$1" in
    "$CLEANCORE_REPO") printf '%s\n' "origin/main" ;;
    *) printf '%s\n' "origin/develop" ;;
  esac
}

resolve_diff_base() {
  local repo="$1" sha="$2" prior="${3:-}" trunk mb full
  if [ -n "$prior" ] && git -C "$repo" cat-file -e "${prior}^{commit}" 2>/dev/null; then
    printf '%s\n' "$prior"; return 0
  fi
  trunk="$(trunk_for_repo "$repo")"
  mb="$(git -C "$repo" merge-base "$sha" "$trunk" 2>/dev/null)" || mb=""
  full="$(git -C "$repo" rev-parse "$sha" 2>/dev/null)"
  if [ -n "$mb" ] && [ "$mb" != "$full" ]; then printf '%s\n' "$mb"; else printf '%s~1\n' "$sha"; fi
}

# Build the INPUT comment body for repo+sha. Prints the body; returns 3 (benign skip) if the commit is
# not present or the pre-triage cannot run. The body deliberately contains NO PASS/FAIL/GO/NO-GO word.
# `title` (optional, may be "") drives the SELF-CHECK below -- card ce159d2b, incident 6199f0b: a
# resolved commit belonging to an ENTIRELY DIFFERENT card (dashboard semver display) got mechanically
# triaged and reported as if it were the card's own change, with nothing flagging that the changed-
# files list had no relation to the card at all. This is a NUDGE for the human/gate reading the
# comment, not a second commit-selector -- it runs AFTER selection, on whatever commit was already
# resolved, and only ever adds a warning LINE; it never blocks or changes SHA/exit code.
build_body() {
  local repo="$1" sha="$2" title="${3:-}" desc="${4:-}" peer_sha="${5:-}" prior_sha="${6:-}" trunk_check="${7:-0}" json base
  [[ -d "$repo/.git" ]] || return 3
  git -C "$repo" cat-file -e "${sha}^{commit}" 2>/dev/null || return 3
  base="$(resolve_diff_base "$repo" "$sha" "$prior_sha")"
  # --trunk (card a42d27e1): land parity against the CURRENT trunk tip, fetched fresh so a stale
  # local origin/<trunk> cannot report a clean merge the real land would not actually get. Passed
  # ONLY when the CALLER opted in (trunk_check=1) AND it actually resolves in this repo -- a
  # throwaway fixture repo (no origin remote at all, e.g. this script's own test suite) silently
  # gets no land-parity check either way.
  #
  # Cybersec NO-GO 33120 (card a42d27e1), MikroB decision msg 20826: the land-parity measurement
  # merges the branch and runs its OWN test files/lint config as real code (fleet-test.sh ->
  # vitest import semantics), unattended. Gating this on an explicit opt-in -- never computed at
  # all unless trunk_check=1 -- is the fix: the automatic heartbeat-consolidated call (card mode,
  # no --trunk on its own CLI) never sets trunk_check, so this whole block is skipped entirely for
  # that path, not merely narrowed by a harness-file allowlist (the prior, insufficient fix).
  local trunk_args=()
  if [[ "$trunk_check" = "1" ]]; then
    local trunk; trunk="$(trunk_for_repo "$repo")"
    if git -C "$repo" fetch -q origin "${trunk#origin/}" 2>/dev/null \
       && git -C "$repo" rev-parse --verify "${trunk}^{commit}" >/dev/null 2>&1; then
      trunk_args=(--trunk "$trunk")
    fi
  fi
  json="$(bash "$PRETRIAGE" --repo "$repo" --base "$base" --head "$sha" "${trunk_args[@]}" --json 2>/dev/null)" || return 3
  # ADVISORY LOCAL-MODEL SUMMARY (card 7c1182f6, opt-in -- see explain_enabled() above). A SEPARATE
  # call, not combined with --json above: gate-pretriage.sh's own --explain output is human text,
  # not JSON, so it is captured on its own and only the part after its "ADVISORY local-model
  # summary" marker line is kept. Best-effort: a failure here (local-first-draft OFF, local model
  # down, freellm also unavailable/disabled) just means no advisory block gets appended -- it can
  # never fail this function or change the resolved commit/exit code.
  local explain_text=""
  if explain_enabled; then
    explain_text="$(bash "$PRETRIAGE" --repo "$repo" --base "$base" --head "$sha" --explain 2>/dev/null \
      | awk '/-- ADVISORY local-model summary/{found=1; next} found{print}')" || explain_text=""
  fi
  MARKER="$MARKER" SHA="$sha" BASE="$base" REPO="$repo" PT_JSON="$json" TITLE="$title" DESC="$desc" PEER_GATE_SHA="$peer_sha" PT_EXPLAIN="$explain_text" python3 <<'PY'
import json, os, re
d = json.loads(os.environ["PT_JSON"])
repo = os.path.basename(os.environ["REPO"].rstrip("/"))
changed = d.get("changed_files") or []
out = [
    f'{os.environ["MARKER"]} @ {os.environ["SHA"]}',
    "Ez NEM gate-verdikt -- a gate BEMENETE: helyben futott, determinisztikus mechanikus elso kor,",
    "hogy a QA/Cybersec ne online tokenert deritse ki ugyanezt. A gate a valos reviewt tovabbra is elvegzi.",
    "",
    f'repo: {repo}   tsc: {d.get("tsc")}   valtozott fajlok: {changed}',
    # Card 12a2fcfa: state the actual diff range used, so the gate can see what was looked at
    # instead of trusting a hidden sha~1/merge-base assumption.
    f'tartomany: {os.environ.get("BASE", "?")}..{os.environ["SHA"]}',
]

# SELF-CHECK (card ce159d2b): the title's meaningful words vs. the changed-files paths. Generic
# bracket-tags (MikroB, INFRA, SEC, CleanCore, priority words, ...) and short/numeric tokens are
# dropped on purpose -- they say nothing about WHAT changed and would make every title "match".
STOPWORDS = {
    # "mopsion" (card 1b02ed3a, rebrand step 1): the product repo's OWN path is
    # /mnt/h/LM_Studio_Workdir/mopsion, so it would appear in almost every CleanCore/mopsion-repo
    # changed-file path regardless of what the card actually touched -- without this, a
    # [mopsion]-tagged card's bracket-tag word alone would spuriously "match" nearly any diff.
    "mikrob", "cleancore", "mopsion", "infra", "sec", "bug", "feat", "feature", "deploy", "peti",
    "high", "medium", "low", "urgent", "normal", "card", "the", "and", "for", "with",
}
title = os.environ.get("TITLE", "")
words = [w for w in re.findall(r"[a-zA-Z][a-zA-Z0-9-]{3,}", title.lower()) if w not in STOPWORDS]
if len(words) >= 2 and changed:
    haystack = " ".join(changed).lower()
    if not any(w in haystack for w in words):
        out.append(
            "[FIGYELEM -- ONELLENORZES] a kartya cimenek egyetlen ertelmes szava sem jelenik meg a "
            "valtozott fajlok listajaban -- ELLENORIZD KEZZEL, hogy a fenti commit tenyleg ehhez a "
            f"kartyahoz tartozik-e (cim: {title!r})."
        )

# FE-LABEL VS BACKEND-FILE MECHANICAL WARNING (card c92c2142, Cybersec finding pattern seen TWICE
# in one session -- 65e96a20: static-server.ts's own path-traversal guard; 1f51f050: /api/ingest-log
# -- both were [FE]-labeled cards whose own "Gate:" line said QA-only/no-trust-boundary, but the
# changed files were actually backend/server code, caught only by Cybersec's own source read, not
# by the assigned reviewer. This is a NUDGE, not a verdict: it only fires when the title carries an
# [FE] bracket-tag AND at least one changed file looks server/route/handler/API-shaped -- it never
# blocks or changes the resolved commit/exit code, same contract as the self-check above.
#
# The api-clause matches "/api/" only as its OWN path segment (apps/api/..., src/api/...), not as a
# filename prefix -- "api-client.ts" (an ordinary frontend fetch wrapper, a near-universal SPA
# filename) would otherwise false-positive on every frontend card that talks to an API at all.
BACKEND_FILE_RX = re.compile(
    r"(^|/)[\w.-]*-(server|http)\.[jt]sx?$|(^|/)[\w.-]*(route|handler)[\w.-]*\.[jt]sx?$|(^|/)api/",
    re.IGNORECASE,
)
if re.search(r"\[FE\]", title, re.IGNORECASE) and any(BACKEND_FILE_RX.search(f) for f in changed):
    out.append(
        "[FIGYELEM -- FE-CIMKE VS BACKEND-FAJL] a kartya cime [FE]-cimkes, de a valtozott fajlok "
        "kozott szerver/route/handler/API-mintazatu fajl is szerepel -- ELLENORIZD, hogy a kartya "
        "sajat Gate: sora tenyleg lefedi-e a backend-erintett reszt (ne maradjon QA-only/nincs-"
        "trust-boundary, ha valojaban van)."
    )

# MISSING DECISIONS.md NUDGE (card 78f85eb1): three cards in a row (fed9409f, ced9ce80, 398f351b)
# failed QA SOLELY for a missing DECISIONS.md entry, even though the code itself was pass-ready each
# time -- a missing definition-of-done step, not three independent oversights. Full automatic
# enforcement is not realistic (not every card needs an entry), so this is the cheaper option the
# card itself names: if the card's own title/description reads as an architecture-decision/
# plan-grilling card and the diff does not touch DECISIONS.md, warn the gate BEFORE it reviews,
# instead of the gate discovering it three cards later. A nudge only, same contract as the checks
# above: it never blocks or changes the resolved commit.
def _strip_accents(s: str) -> str:
    return s.translate(str.maketrans("áéíóöőúüű", "aeiooouuu"))

DECISIONS_TRIGGER_RX = re.compile(r"plan-grilling|architektura[\w-]*dontes|architecture decision", re.IGNORECASE)
decisions_haystack = _strip_accents(f"{title}\n{os.environ.get('DESC', '')}".lower())
touches_decisions = any(f.rstrip("/").rsplit("/", 1)[-1] == "DECISIONS.md" for f in changed)
if DECISIONS_TRIGGER_RX.search(decisions_haystack) and not touches_decisions:
    out.append(
        "[FIGYELEM -- HIANYZO DECISIONS.md] a kartya cime/leirasa architektura-dontesre/"
        "plan-grillingre utal, de a valtozott fajlok kozott nincs DECISIONS.md -- ELLENORIZD, hogy "
        "a dontes dokumentalva van-e, mielott QA-n bukna emiatt (kartya 78f85eb1)."
    )

# STALE PAIR-FE/PAIR-BE GATE-SHA NUDGE (card 367c23a9): a Pair-FE/Pair-BE card can embed the OTHER
# side's Gate-SHA in its own description as context ("BE resz landolt <sha> alatt") -- if the paired
# card keeps moving (new commits, a re-land) after that, the embedded value goes stale silently: the
# FE agent builds against an outdated contract with no signal on the board that anything changed.
# PEER_GATE_SHA (resolved live, in card-mode only, by following this card's own Pair-FE:/Pair-BE:
# line to the peer card and reading its LATEST Gate-SHA comment) is the ground truth to compare
# against; this stays a nudge, never a block, same contract as every other check in this file.
embedded_sha_m = re.search(r"Gate-SHA:\s*([0-9a-f]{6,40})", os.environ.get("DESC", ""), re.IGNORECASE)
peer_sha = os.environ.get("PEER_GATE_SHA", "").strip().lower()
if embedded_sha_m and peer_sha:
    embedded_sha = embedded_sha_m.group(1).lower()
    shortest = min(len(embedded_sha), len(peer_sha))
    if embedded_sha[:shortest] != peer_sha[:shortest]:
        out.append(
            "[FIGYELEM -- ELAVULT PAIR GATE-SHA] a kartya leirasaba beegetett Gate-SHA "
            f"({embedded_sha}) nem egyezik a par-kartya JELENLEGI legfrissebb Gate-SHA-javal "
            f"({peer_sha}) -- ELLENORIZD, hogy a hivatkozott kontraktus meg aktualis-e, mielott "
            "erre epitve reviewolsz (kartya 367c23a9)."
        )

fs = d.get("findings") or []
if not fs:
    out.append("Mechanikus lelet: nincs (az olcso csapdak tisztak -- ez NEM jelenti, hogy a kartya jo).")
else:
    out.append(f"Mechanikus leletek ({len(fs)}):")
    for f in fs:
        out.append(f'  [{f.get("severity","?")}] {f.get("check","?")}: {f.get("detail","")}')

# ADVISORY LOCAL-MODEL SUMMARY (card 7c1182f6): opt-in, see gate-pretriage-card.sh's
# explain_enabled(). Empty when the switch is off (today's default) or the call produced nothing
# -- in both cases this appends nothing, byte-identical to the pre-card output.
explain_text = os.environ.get("PT_EXPLAIN", "").strip()
if explain_text:
    out.append("")
    out.append("-- ADVISORY local-model summary (DRAFT, not evidence, not a verdict; card 7c1182f6) --")
    out.append(explain_text)

print("\n".join(out))
PY
}

# ---- Offline core mode (tests / manual): --repo + --sha + --dry-run, no API. ----
if [[ -n "$REPO" && -n "$SHA" ]]; then
  [[ $DRYRUN -eq 1 ]] || { echo "gate-pretriage-card: --repo/--sha is offline mode, requires --dry-run" >&2; exit 2; }
  if body="$(build_body "$REPO" "$SHA" "$TITLE" "$DESC" "$PEER_SHA" "$PRIOR_SHA" "$TRUNK_CHECK")"; then printf '%s\n' "$body"; else echo "SKIP: commit $SHA not in $REPO (or pre-triage failed)"; fi
  exit 0
fi

# ---- Card mode: resolve repo + latest REVIEW commit from the live API. ----
[[ -n "$CARD" ]] || { echo "usage: gate-pretriage-card.sh <cardId> [--dry-run]" >&2; exit 2; }

ensure_auth_header || { echo "SKIP: could not create auth header file"; exit 0; }
comments="$(curl -s -H @"$hdr_file" "$DASH/api/kanban/$CARD/comments" 2>/dev/null || true)"
board="$(curl -s -H @"$hdr_file" "$DASH/api/kanban?limit=500" 2>/dev/null || true)"
[[ -n "$comments" && -n "$board" ]] || { echo "SKIP: dashboard unreachable"; exit 0; }

# Card 514a9fb3 M1: an error response (e.g. the unknown-query-parameter 400) is
# non-empty JSON too, so the check above alone let it through -- project/title/
# description then all came out "" with nothing saying why. Detect the
# {"error": ...} shape explicitly and say so, instead of degrading silently.
board_error="$(printf '%s' "$board" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if isinstance(d, dict) and "error" in d:
    print(d["error"])
' 2>/dev/null || true)"
[[ -z "$board_error" ]] || { echo "SKIP: board lekerdezes hibat adott vissza, nem kartya-listat: $board_error"; exit 0; }

project="$(printf '%s' "$board" | CARD="$CARD" python3 -c '
import json, sys, os
d = json.load(sys.stdin); rows = d if isinstance(d, list) else d.get("cards", d.get("data", []))
print(next((c.get("project") or "" for c in rows if c.get("id") == os.environ["CARD"]), ""))' 2>/dev/null || true)"
title="$(printf '%s' "$board" | CARD="$CARD" python3 -c '
import json, sys, os
d = json.load(sys.stdin); rows = d if isinstance(d, list) else d.get("cards", d.get("data", []))
print(next((c.get("title") or "" for c in rows if c.get("id") == os.environ["CARD"]), ""))' 2>/dev/null || true)"
description="$(printf '%s' "$board" | CARD="$CARD" python3 -c '
import json, sys, os
d = json.load(sys.stdin); rows = d if isinstance(d, list) else d.get("cards", d.get("data", []))
print(next((c.get("description") or "" for c in rows if c.get("id") == os.environ["CARD"]), ""))' 2>/dev/null || true)"

# CANDIDATE commits from the comments, newest first (cards d7ac3470 + 34e7285e). A card id is ALSO
# an 8-hex token, so a regex alone cannot tell a short SHA from a card id -- the disambiguation is
# "does it resolve to a real commit" (below). Selection logic lives in gate-pretriage-candidates.py
# so it is independently testable without a live dashboard -- see that file for the two incident
# classes it fixes (recency-vs-wording across comments, and first-vs-last mention within one REVIEW).
candidates="$(printf '%s' "$comments" | python3 "$HERE/gate-pretriage-candidates.py" "$CARD" "$MARKER" 2>/dev/null || true)"

# Resolve project -> primary repo, then find the FIRST candidate that is a real commit in either repo.
# Card 1b02ed3a (rebrand step 1): 'mopsion' routes to the SAME physical repo as 'CleanCore' -- the
# product's own canonical project name is changing (kanban.ts's CANONICAL_PROJECTS), the on-disk repo
# is not. Both branches must keep working through the transition (32dbac1e's own gate condition).
case "$project" in
  CleanCore|mopsion) primary="$CLEANCORE_REPO"; secondary="$MIKROB_REPO" ;;
  *) primary="$MIKROB_REPO"; secondary="$CLEANCORE_REPO" ;;
esac
# A CANDIDATE THAT NAMES SOMEONE ELSE'S CARD IS NOT THIS CARD'S NEW COMMIT (card 928251b5).
# The predicate and the full incident write-up live in the sourced lib, so it is testable against
# real git repos without a live dashboard -- the same reason decisions-append-union.sh and
# landing-downward-check.sh are their own files.
# shellcheck source=./gate-pretriage-attribution.sh
. "$HERE/gate-pretriage-attribution.sh"

sha=""; repo=""; skipped_foreign=""
while IFS= read -r cand; do
  [[ -n "$cand" ]] || continue
  for r in "$primary" "$secondary"; do
    git -C "$r" cat-file -e "${cand}^{commit}" 2>/dev/null || continue
    if names_another_card "$r" "$cand" "$CARD"; then
      skipped_foreign="${skipped_foreign}${skipped_foreign:+ }${cand}"
      continue
    fi
    sha="$cand"; repo="$r"; break
  done
  [[ -n "$sha" ]] && break
done <<< "$candidates"
[[ -z "$skipped_foreign" ]] || echo "  pretriage: ignored commit(s) belonging to another card: $skipped_foreign"

[[ -n "$sha" ]] || { echo "SKIP: no REVIEW commit resolvable on $CARD"; exit 0; }

# Idempotent: do not re-post for a commit already triaged on this card. AUTHOR-based, not a raw
# content grep over the whole comments blob (Cybersec GO on d7ac3470, measured): a plain grep matches
# the marker text inside ANY comment, including a REVIEW that quotes a prior pre-triage block --
# exactly the same class this script's own header already guards the POST against ("as its own
# author so the comment is unmistakably pre-triage INPUT"), now applied to the read side too.
already_posted="$(MARKER="$MARKER" SHA="$sha" COMMENTS="$comments" python3 <<'PY' 2>/dev/null || true
import json, os
d = json.loads(os.environ["COMMENTS"]); rows = d if isinstance(d, list) else d.get("comments", [])
needle = f'{os.environ["MARKER"]} @ {os.environ["SHA"]}'
print("1" if any(c.get("author") == "gate-pretriage" and needle in (c.get("content") or "") for c in rows) else "")
PY
)"
if [[ -n "$already_posted" ]]; then
  echo "SKIP: pre-triage for $sha already on $CARD"; exit 0
fi

# PAIR-FE/PAIR-BE PEER RESOLUTION (card 367c23a9): only in card-mode, since it needs a live fetch of
# the OTHER card. Follows this card's own Pair-FE:/Pair-BE: line to the peer, reads the peer's LATEST
# Gate-SHA comment (last one wins, same convention as gate verdicts), and hands it to build_body for
# the offline, testable string comparison against whatever Gate-SHA this card's own description embeds.
peer_id="$(printf '%s' "$description" | grep -oE 'Pair-(FE|BE):[[:space:]]*[A-Za-z0-9]+' | head -1 | grep -oE '[A-Za-z0-9]+$' || true)"
peer_sha=""
if [[ -n "$peer_id" ]]; then
  peer_comments="$(curl -s -H @"$hdr_file" "$DASH/api/kanban/$peer_id/comments" 2>/dev/null || true)"
  if [[ -n "$peer_comments" ]]; then
    peer_sha="$(COMMENTS="$peer_comments" python3 -c '
import json, os, re
d = json.loads(os.environ["COMMENTS"]); rows = d if isinstance(d, list) else d.get("comments", [])
rows = sorted(rows, key=lambda c: c.get("created_at") or c.get("id") or 0)
found = ""
for c in rows:
    m = re.search(r"Gate-SHA:\s*([0-9a-f]{6,40})", c.get("content") or "", re.IGNORECASE)
    if m:
        found = m.group(1)
print(found)
' 2>/dev/null || true)"
  fi
fi

# PRIOR GATE-SHA RESOLUTION (card 12a2fcfa, delta-gate base): the SAME extraction method
# gate-closure-check.py's --expect default uses (the latest REVIEW-opening comment's Gate-SHA line),
# but walking ALL REVIEWs in chronological order and taking the last one whose declared sha does NOT
# match the commit `sha` already resolved above -- i.e. the review BEFORE the one that produced $sha.
# Empty if this is the card's first REVIEW (no prior to diff from), which build_body/resolve_diff_base
# both treat as "fall through to the merge-base-with-trunk case" (first gate).
prior_sha="$(COMMENTS="$comments" SHA="$sha" python3 -c '
import json, os, re
d = json.loads(os.environ["COMMENTS"]); rows = d if isinstance(d, list) else d.get("comments", [])
rows = sorted(rows, key=lambda c: c.get("created_at") or c.get("id") or 0)
REVIEW_OPEN = re.compile(r"^(?:\s*Gate-SHA:[^\n]*\n|\s*\n)*\s*REVIEW\b", re.IGNORECASE)
GATE_SHA_LINE = re.compile(r"^\s*Gate-SHA\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE)
sha = os.environ["SHA"].lower()
prior = ""
for c in rows:
    content = c.get("content") or ""
    if not REVIEW_OPEN.match(content):
        continue
    m = GATE_SHA_LINE.search(content)
    if not m:
        continue
    tokens = re.findall(r"[0-9a-f]{6,40}", m.group(1), re.IGNORECASE)
    if not tokens:
        continue
    first = tokens[0].lower()
    shortest = min(len(first), len(sha))
    if first[:shortest] == sha[:shortest]:
        continue  # this IS the review that produced the current sha, not an earlier one
    prior = first
print(prior)
' 2>/dev/null || true)"

body="$(build_body "$repo" "$sha" "$title" "$description" "$peer_sha" "$prior_sha" "$TRUNK_CHECK")" || { echo "SKIP: pre-triage could not run for $sha"; exit 0; }
if [[ $DRYRUN -eq 1 ]]; then printf '%s\n' "$body"; exit 0; fi

# Post as its own author so the comment is unmistakably pre-triage INPUT, not a gate verdict.
tmp="$(mktemp)"
BODY="$body" python3 -c 'import json, os; print(json.dumps({"author": "gate-pretriage", "content": os.environ["BODY"]}))' > "$tmp"
curl -s -X POST "$DASH/api/kanban/$CARD/comments" -H @"$hdr_file" -H 'Content-Type: application/json' --data @"$tmp" >/dev/null || true
rm -f "$tmp"
echo "posted pre-triage for $sha on $CARD"
