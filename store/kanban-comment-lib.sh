#!/usr/bin/env bash
# Post an INFO-ONLY comment to the running agent's current in_progress card. Sourced, never run.
# (card 492a6d5c; extracted from cleancore-suite-run.sh, which introduced this machinery for the
# CleanCore suite semaphore under card 5af57bd7.)
#
# WHY IT EXISTS AT ALL. Fleet rule 3 calls an in_progress card stuck when its `updated_at` has not
# moved, and rule 3a hands it to a sibling agent after 60 minutes. A script that legitimately makes
# an agent WAIT -- a semaphore, a CPU-slot queue -- therefore has to say so on the card, or the
# waiting is indistinguishable from being dead and the monitor takes the work away. That is strictly
# worse than the contention the waiting exists to avoid.
#
# WHY A LIBRARY. store/fleet-test.sh needs exactly this and had none, which is what Cybersec's NO-GO
# on card 492a6d5c is about. The alternative was a second copy of the token handling below, and that
# part is not boilerplate: it exists because a Cybersec finding (card edb7559f) showed the token
# lands in /proc/<pid>/cmdline when it is passed as `-H "Authorization: ... $(cat ...)"`. One copy of
# that is the number I want.
#
# NOTE ON THE CURRENT STATE, said out loud rather than left to be discovered: cleancore-suite-run.sh
# still carries its own copy of these functions. It is at gate under two other cards right now, and
# editing it a third time would leave three shas claiming the same file. De-duplicating it is a
# follow-up, not part of this NO-GO fix.
#
# Usage:
#   KANBAN_COMMENT_AGENT=backend
#   . "$(dirname "$0")/kanban-comment-lib.sh"
#   kanban_comment "INFO-ONLY ... "
#
# Every function here is BEST-EFFORT and can never fail the caller: a suite must not depend on the
# dashboard being up. With no agent name, no token or no reachable API it simply does nothing.
set -u

KANBAN_COMMENT_API="${KANBAN_COMMENT_API:-http://localhost:3420}"

_kc_token_file() {
  # An explicit override exists so a test can exercise this path WITHOUT handing the live dashboard
  # token to whatever stands in for the API. The token is only as safe as the endpoint it is sent
  # to, and a test endpoint is not one -- so the test supplies its own throwaway file.
  [ -n "${KANBAN_COMMENT_TOKEN_FILE:-}" ] && { echo "$KANBAN_COMMENT_TOKEN_FILE"; return; }
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  [ -f "$here/.dashboard-token" ] && { echo "$here/.dashboard-token"; return; }
  # --path-format=absolute (card 56b14f14): the plain form answers relative to "$here", and
  # resolving that with a bare `cd` runs against the CALLER's cwd, not "$here" -- a caller outside
  # this directory can silently resolve to the wrong repo or fail.
  local common; common="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  echo "$(dirname "$common")/store/.dashboard-token"
}

# SECURITY (card edb7559f): the token never goes in argv. `-H "Authorization: Bearer $(cat ...)"` is
# readable from /proc/<pid>/cmdline by any local process for as long as the curl runs. The header
# travels via stdin (`-H @-`), the same house pattern as the root/backend CLAUDE.md curl examples --
# no header file is written, so there is nothing to leave behind or clean up (card d28888cd: the
# previous mktemp-based version ran `_kc_hdr` in a `h="$(_kc_hdr)"` command-substitution subshell,
# so `_KC_HDR` was only ever set in that subshell and the parent's EXIT trap always removed an empty
# path -- every call leaked a 0600 token file in /tmp).

kanban_comment_card_id() { # the agent's current in_progress card, or empty
  local agent="${KANBAN_COMMENT_AGENT:-}"
  [ -n "$agent" ] || return 0
  local tf; tf="$(_kc_token_file)" || return 0
  [ -f "$tf" ] || return 0
  printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
    | curl -s --max-time 10 -H @- "$KANBAN_COMMENT_API/api/kanban" 2>/dev/null \
    | python3 -c '
import json,sys
try: rows = json.load(sys.stdin)
except Exception: sys.exit(0)
for r in rows if isinstance(rows, list) else []:
    if r.get("status") == "in_progress" and r.get("assignee") == sys.argv[1]:
        print(r.get("id","")); break
' "$agent" 2>/dev/null
}

# Post to an EXPLICIT card id -- for a decision ABOUT that card (e.g. "this card was routed
# online, not this agent's current one"), where kanban_comment's "the agent's own in_progress card"
# lookup would name the wrong card entirely (card a1c4dc51). Never fails the caller.
kanban_comment_on() { # $1 = card id, $2 = body, $3 = author override (default: $KANBAN_COMMENT_AGENT, else "unknown")
  local card="$1" tf payload author="${3:-${KANBAN_COMMENT_AGENT:-unknown}}"
  [ -n "$card" ] || return 0
  tf="$(_kc_token_file)" || return 0
  [ -f "$tf" ] || return 0
  # The body travels as JSON built by python, never by string-splicing into a printf template: a
  # comment carrying a quote or a newline would otherwise produce an invalid body, or worse, inject
  # a field (the shape Cybered flagged for raw printf JSON elsewhere in this repo).
  payload="$(python3 -c '
import json,sys; print(json.dumps({"card_id":sys.argv[1],"author":sys.argv[2],"content":sys.argv[3]}))' \
    "$card" "$author" "$2")" || return 0
  printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
    | curl -s --max-time 10 -o /dev/null -H @- \
      -X POST "$KANBAN_COMMENT_API/api/kanban/$card/comments" -H 'Content-Type: application/json' \
      --data-binary "$payload" 2>/dev/null || true
}

kanban_comment() { # $1 = body. Silent no-op when there is no agent, card, token or API.
  kanban_comment_on "$(kanban_comment_card_id)" "$1"
}

# Card a8a83d48 (F2.1.2): record a VERIFIED landing after a land script has already confirmed the
# push actually reached origin/<default branch> (the caller's job, not this function's -- the
# server independently re-verifies merge_sha's ancestry before writing, see
# src/card-landing-ancestry.ts). BEST-EFFORT, same as kanban_comment_on above: a landing that
# already pushed successfully must never be treated as failed just because this HTTP call is slow,
# refused, or the dashboard is down. card 3b82961f's `--record-landing` repair flag is the backstop
# for exactly that gap.
#
# $1 = card id, $2 = work_sha (the pre-merge branch tip, what the gate verdicted on), $3 = merge_sha
# (the sha confirmed landed on origin), $4 = repo ("marveen" or "mopsion"), $5 = landed_by (agent),
# $6 = card_mode (optional, "1"/"0" -- card da11fbb3, F8 prep: distinguishes a marveen-land.sh
# --card/--batch landing from a plain agent/<agent>/work landing; omitted/anything-but-"1" is
# false, same default the server-side column and recordCardLanding() use).
record_card_landing() {
  local card="$1" work_sha="$2" merge_sha="$3" repo="$4" landed_by="$5" card_mode="${6:-0}" tf payload
  [ -n "$card" ] || return 0
  tf="$(_kc_token_file)" || return 0
  [ -f "$tf" ] || return 0
  payload="$(python3 -c '
import json,sys
print(json.dumps({"card_id":sys.argv[1],"work_sha":sys.argv[2],"merge_sha":sys.argv[3],"repo":sys.argv[4],"landed_by":sys.argv[5],"card_mode":sys.argv[6] == "1"}))' \
    "$card" "$work_sha" "$merge_sha" "$repo" "$landed_by" "$card_mode")" || return 0
  printf 'Authorization: Bearer %s\n' "$(cat "$tf")" \
    | curl -s --max-time 10 -o /dev/null -H @- \
      -X POST "$KANBAN_COMMENT_API/api/card-landings" -H 'Content-Type: application/json' \
      --data-binary "$payload" 2>/dev/null || true
}
