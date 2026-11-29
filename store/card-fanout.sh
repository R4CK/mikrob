#!/usr/bin/env bash
# card-fanout.sh -- F5 sub-task fan-out (card 13cb4963, design 4d28f01e, impl 678e7d41).
#
# For each PLANNED LEAF child of <parentId> that has an assignee: create its per-card worktree
# (F4, agent-worktree-marveen.sh --card), move it to in_progress, and dispatch a 4-block
# Goal/Context/Tools/Constraints message (rule 12). LEAF = no other card in the board has this
# child's id as its own parent_id -- a non-leaf child still needs its own breakdown/fanout call;
# this script never recurses into one (that would be model-driven task splitting, explicitly out
# of scope per 13cb4963's own "Nincs benne").
#
# Usage:
#   card-fanout.sh <parentId> [--dry-run]
# --dry-run: select + render only, no worktree/move/message/pre-dispatch-check side effects.
#
# Exit codes:
#   0  every selected child was dispatched, or there was nothing to select (not an error)
#   1  usage error (bad/missing argument)
#   2  pre-dispatch usage gate said HOLD -- nothing dispatched
#   3  at least one selected child failed (partial or total) -- see the printed summary
#
# ROUTE+OFFLOAD PER CHILD (MikroB review on 4d28f01e, comment 39984, binding addition 1), and how
# it reconciles with self-advance-pickup.sh's own "call offload-dispatch.sh REGARDLESS OF VERDICT"
# fix (card 2be7e3e5): those are not in tension. 2be7e3e5's fix is about never skipping the OFFLOAD
# call just because the route verdict came back ONLINE for some ordinary reason (security/
# complexity/multi-decision) -- offload-dispatch.sh re-classifies per LEAF internally and may still
# find something worth drafting even when the whole-card verdict is ONLINE. "Unless the path is a
# capacity reason" (this card's own instruction) is narrower: it fires only when the ROUTE CHECK
# ITSELF could not produce a verdict at all within its timeout (model busy/hung/down) -- calling
# offload-dispatch.sh right after that would almost certainly hit the exact same capacity wall and
# just burn the timeout a second time for nothing. So: route-check-failed -> skip the offload call
# (this is the capacity-reason skip); any OTHER verdict, LOCAL or ONLINE -> still call
# offload-dispatch.sh, unchanged from 2be7e3e5.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

API="${CARD_FANOUT_API:-http://localhost:3420}"
TOKEN_FILE="${CARD_FANOUT_TOKEN_FILE:-$HERE/.dashboard-token}"
WORKTREE_SCRIPT="${CARD_FANOUT_WORKTREE_SCRIPT:-$HERE/agent-worktree-marveen.sh}"
ROUTE_SCRIPT="${CARD_FANOUT_ROUTE_SCRIPT:-$HERE/card-build-route.sh}"
OFFLOAD_SCRIPT="${CARD_FANOUT_OFFLOAD_SCRIPT:-$HERE/offload-dispatch.sh}"
PREDISPATCH_SCRIPT="${CARD_FANOUT_PREDISPATCH_SCRIPT:-$HERE/pre-dispatch-check.sh}"
SELECT_PY="${CARD_FANOUT_SELECT_PY:-$HERE/card-fanout-select.py}"
RENDER_PY="${CARD_FANOUT_RENDER_PY:-$HERE/card-fanout-render.py}"
ROUTE_TIMEOUT="${CARD_FANOUT_ROUTE_TIMEOUT:-45}"
ACTOR="${CARD_FANOUT_ACTOR:-mikrob}"

die() { echo "card-fanout.sh: $2" >&2; exit "$1"; }

PARENT_ID=""
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    -*) die 1 "unknown option: $1" ;;
    *) [ -n "$PARENT_ID" ] && die 1 "unexpected extra argument: $1"; PARENT_ID="$1" ;;
  esac
  shift
done
[ -n "$PARENT_ID" ] || die 1 "usage: card-fanout.sh <parentId> [--dry-run]"
case "$PARENT_ID" in *[!0-9a-f]*|'') die 1 "parent id must be hex (got: $PARENT_ID)" ;; esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
HDR="$TMP/hdr"

TOK="$(cat "$TOKEN_FILE" 2>/dev/null || true)"
[ -n "$TOK" ] || die 1 "no dashboard token at $TOKEN_FILE"
printf 'Authorization: Bearer %s\n' "$TOK" > "$HDR"
chmod 600 "$HDR"

curl -s -H @"$HDR" "$API/api/kanban" -o "$TMP/board.json" || die 1 "could not fetch $API/api/kanban"
[ -s "$TMP/board.json" ] || die 1 "empty response from $API/api/kanban"

SELECTION_JSON="$(python3 "$SELECT_PY" "$TMP/board.json" "$PARENT_ID")" \
  || die 1 "card-fanout-select.py failed"
echo "$SELECTION_JSON" > "$TMP/selection.json"

PARENT_FOUND="$(python3 -c 'import json,sys; print("yes" if json.load(sys.stdin).get("parent") else "no")' < "$TMP/selection.json")"
[ "$PARENT_FOUND" = "yes" ] || die 1 "parent card $PARENT_ID not found on the board"

N_SELECTED="$(python3 -c 'import json,sys; print(len(json.load(sys.stdin)["selected"]))' < "$TMP/selection.json")"

# --- skipped summary, always printed (even when 0 skipped, for a quiet "nothing to skip") -------
python3 -c '
import json, sys
d = json.load(sys.stdin)
for s in d["skipped"]:
    sid = s["id"]; reason = s["reason"]; title = s["title"][:80]
    print("card-fanout: skip %s (%s) -- %s" % (sid, reason, title), file=sys.stderr)
' < "$TMP/selection.json"

if [ "$N_SELECTED" -eq 0 ]; then
  echo "card-fanout: no planned leaf child with an assignee under $PARENT_ID"
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "card-fanout: [dry-run] $N_SELECTED candidate(s) under $PARENT_ID:"
  python3 -c '
import json, sys
d = json.load(sys.stdin)
for c in d["selected"]:
    print("  %s  assignee=%s  %s" % (c["id"], c["assignee"], c["title"][:80]))
' < "$TMP/selection.json"
  exit 0
fi

# --- pre-dispatch usage gate, ONCE for the whole batch, never per child --------------------------
GATE_OUT="$(bash "$PREDISPATCH_SCRIPT" 2>/dev/null)"
case "$GATE_OUT" in
  DISPATCH:OK*) : ;;
  DISPATCH:HOLD:*)
    echo "card-fanout: ${GATE_OUT#DISPATCH:} -- dispatching nothing" >&2
    exit 2 ;;
  *)
    echo "card-fanout: pre-dispatch-check.sh gave an unrecognised answer ('$GATE_OUT'), treating as HOLD" >&2
    exit 2 ;;
esac

dispatched=0
failed=0
declare -a FAILURES=()

# one JSONL line per selected child, so bash can loop without re-parsing the whole selection each time
python3 -c '
import json, sys
d = json.load(sys.stdin)
for c in d["selected"]:
    print(json.dumps(c))
' < "$TMP/selection.json" > "$TMP/children.jsonl"

while IFS= read -r CHILD_JSON; do
  CHILD_ID="$(printf '%s' "$CHILD_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
  ASSIGNEE="$(printf '%s' "$CHILD_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["assignee"])')"

  # --- F4: per-card worktree -----------------------------------------------------------------
  WT_OUT="$(bash "$WORKTREE_SCRIPT" "$ASSIGNEE" --card "$CHILD_ID" 2>&1)"
  WT_RC=$?
  if [ "$WT_RC" -ne 0 ]; then
    echo "card-fanout: $CHILD_ID -> worktree creation FAILED (rc=$WT_RC): $WT_OUT" >&2
    FAILURES+=("$CHILD_ID: worktree creation failed")
    failed=$((failed + 1))
    continue
  fi
  WT_PATH="$(printf '%s\n' "$WT_OUT" | sed -n 's/^path:[[:space:]]*//p' | tail -1)"
  if [ -z "$WT_PATH" ]; then
    echo "card-fanout: $CHILD_ID -> worktree script gave no path line: $WT_OUT" >&2
    FAILURES+=("$CHILD_ID: no worktree path")
    failed=$((failed + 1))
    continue
  fi

  # --- route + offload (binding addition 1) --------------------------------------------------
  ROUTE_OUT="$(CARD_BUILD_ROUTE_DISPATCHER=card-fanout CARD_BUILD_ROUTE_SHOW_REASON=1 timeout "$ROUTE_TIMEOUT" bash "$ROUTE_SCRIPT" "$CHILD_ID" 2>/dev/null)"
  ROUTE_RC=$?
  read -r ROUTE_VERDICT ROUTE_REASON <<< "$ROUTE_OUT"
  case "$ROUTE_VERDICT" in
    LOCAL|ONLINE) : ;;
    *) ROUTE_VERDICT="route-check-failed"; ROUTE_REASON="" ;;
  esac
  [ "$ROUTE_RC" -eq 0 ] || { ROUTE_VERDICT="route-check-failed"; ROUTE_REASON=""; }

  DRAFT_POSTED=false
  if [ "$ROUTE_VERDICT" != "route-check-failed" ]; then
    OFFLOAD_OUT="$(bash "$OFFLOAD_SCRIPT" "$CHILD_ID" "$ASSIGNEE" 2>/dev/null)"
    case "$OFFLOAD_OUT" in
      *"posted local draft"*) DRAFT_POSTED=true ;;
    esac
  fi

  # --- render the 4-block message -------------------------------------------------------------
  python3 -c '
import json, sys
child = json.loads(sys.argv[1])
parent = json.loads(sys.argv[2])
json.dump({
    "child": child,
    "parent": parent,
    "worktree_path": sys.argv[3],
    "route_verdict": sys.argv[4],
    "route_reason": sys.argv[5],
    "draft_posted": sys.argv[6] == "true",
}, open(sys.argv[7], "w"))
' "$CHILD_JSON" "$(python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["parent"]))' < "$TMP/selection.json")" \
    "$WT_PATH" "$ROUTE_VERDICT" "$ROUTE_REASON" "$DRAFT_POSTED" "$TMP/render-input-$CHILD_ID.json"

  MESSAGE="$(python3 "$RENDER_PY" "$TMP/render-input-$CHILD_ID.json")" || {
    echo "card-fanout: $CHILD_ID -> render FAILED" >&2
    FAILURES+=("$CHILD_ID: render failed")
    failed=$((failed + 1))
    continue
  }

  # --- move to in_progress (actor+reason mandatory, card 1bd7debf) ---------------------------
  MOVE_BODY="$TMP/move-$CHILD_ID.json"
  python3 -c '
import json, sys
json.dump({"status": "in_progress", "actor": sys.argv[1],
           "reason": f"fan-out from parent {sys.argv[2]} (card-fanout.sh)"}, open(sys.argv[3], "w"))
' "$ACTOR" "$PARENT_ID" "$MOVE_BODY"
  MOVE_RESP="$(curl -s -H @"$HDR" -X POST "$API/api/kanban/$CHILD_ID/move" -H "Content-Type: application/json" --data-binary @"$MOVE_BODY")"
  if printf '%s' "$MOVE_RESP" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("code")=="bulk_attribution_required" else 1)' 2>/dev/null; then
    echo "card-fanout: $CHILD_ID -> move REFUSED (bulk_attribution_required): $MOVE_RESP" >&2
    FAILURES+=("$CHILD_ID: move refused (bulk_attribution_required)")
    failed=$((failed + 1))
    continue
  fi

  # --- dispatch the message --------------------------------------------------------------------
  MSG_BODY="$TMP/msg-$CHILD_ID.json"
  python3 -c '
import json, sys
json.dump({"from": sys.argv[1], "to": sys.argv[2], "content": sys.argv[3]}, open(sys.argv[4], "w"))
' "$ACTOR" "$ASSIGNEE" "$MESSAGE" "$MSG_BODY"
  MSG_RESP="$(curl -s -H @"$HDR" -X POST "$API/api/messages" -H "Content-Type: application/json" --data-binary @"$MSG_BODY")"
  MSG_ID="$(printf '%s' "$MSG_RESP" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id","?"))' 2>/dev/null || echo '?')"

  echo "card-fanout: $CHILD_ID -> dispatched to $ASSIGNEE (worktree=$WT_PATH, route=$ROUTE_VERDICT, draft=$DRAFT_POSTED, msg=$MSG_ID)"
  dispatched=$((dispatched + 1))
done < "$TMP/children.jsonl"

echo "card-fanout: $PARENT_ID -> $dispatched dispatched, $failed failed (of $N_SELECTED selected)"
if [ "$failed" -gt 0 ]; then
  for f in "${FAILURES[@]}"; do echo "  FAILED: $f" >&2; done
  exit 3
fi
exit 0
