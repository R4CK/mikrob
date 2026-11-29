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
#   2  pre-dispatch usage gate said HOLD (or gave anything other than the exact literal
#      "DISPATCH:OK" with exit 0, card 678e7d41 fix round INFO-1) -- nothing dispatched
#   3  at least one selected child failed (partial or total) -- see the printed summary
#   4  another card-fanout.sh run already holds the per-parent lock (card 678e7d41 fix round,
#      CYBERED NO-GO 40011 F5) -- nothing dispatched, re-run once the other one finishes
#
# RESULT CHECKING (card 678e7d41 fix round, CYBERSEC NO-GO 40002 F-1 / CYBERED NO-GO 40011 F2+F3):
# a move is only a success when the HTTP status is 2xx AND the body's "ok" key is literally true --
# any other status/body (a 409 for ANY reason, a 500, a malformed body) counts as a FAILED child:
# no dispatch message is sent for it, and it is not counted dispatched. The move body also carries
# expected_status:"planned" (F5) so the server itself can refuse a second concurrent mover. A
# message POST is checked the same way (2xx AND a usable id); a failed message POST after a
# successful move still counts the child as failed, it does not silently claim success.
#
# STDIN (card 678e7d41 fix round, CYBERED NO-GO 40011 F4): the per-child loop reads $TMP/children.jsonl
# on its own fd (3), never fd 0, so a stage that happens to read stdin cannot swallow the remaining
# queued children; every external stage is additionally run with its stdin explicitly redirected
# from /dev/null as a second layer.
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
OFFLOAD_TIMEOUT="${CARD_FANOUT_OFFLOAD_TIMEOUT:-60}"
ACTOR="${CARD_FANOUT_ACTOR:-mikrob}"
LOCK_DIR="${CARD_FANOUT_LOCK_DIR:-/tmp/marveen-card-fanout-locks}"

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

# --- per-parent lock (card 678e7d41 fix round, CYBERED NO-GO 40011 F5): two concurrent fan-out
# runs for the SAME parent must not both select+dispatch the same children ------------------------
mkdir -p "$LOCK_DIR" 2>/dev/null || true
LOCK_FILE="$LOCK_DIR/$PARENT_ID.lock"
exec 9>"$LOCK_FILE" || die 1 "could not open lock file $LOCK_FILE"
flock -n 9
FLOCK_RC=$?
if [ "$FLOCK_RC" -ne 0 ]; then
  # CYBERED NO-GO 40044 (c): distinguish a clean "lock busy" refusal (flock's own documented
  # non-zero exit for -n when it could not acquire the lock) from flock ITSELF crashing or being
  # killed (rc >= 128 -- terminated by a signal) -- the two are different facts, and the old
  # message claimed "another run holds the lock" even when that was not what happened.
  if [ "$FLOCK_RC" -ge 128 ]; then
    echo "card-fanout: flock crashed or was killed (rc=$FLOCK_RC) while acquiring the lock for parent $PARENT_ID -- treating as lock-busy, not dispatching" >&2
  else
    echo "card-fanout: another card-fanout.sh run already holds the lock for parent $PARENT_ID -- not dispatching" >&2
  fi
  exit 4
fi

# --- pre-dispatch usage gate, ONCE for the whole batch, never per child --------------------------
# Exact match to the literal "DISPATCH:OK" AND exit 0 required (card 678e7d41 fix round, CYBERSEC
# NO-GO 40002 INFO-1) -- a glob like "DISPATCH:OK*" would also accept "DISPATCH:OKAY-whatever" or
# an OK answer paired with a nonzero exit code from the gate script itself. `9>&-` here and on
# every external stage below (CYBERED NO-GO 40044 INFO-B): fd 9 holds the lock for THIS process,
# and bash does not close it for spawned children by default -- an external stage that outlives
# this script (backgrounds itself, or hangs) would otherwise keep the lock held after this script
# exits, blocking the next run for no reason visible on this process's own exit.
GATE_OUT="$(bash "$PREDISPATCH_SCRIPT" </dev/null 2>/dev/null 9>&-)"
GATE_RC=$?
if [ "$GATE_RC" -eq 0 ] && [ "$GATE_OUT" = "DISPATCH:OK" ]; then
  :
elif [[ "$GATE_OUT" == DISPATCH:HOLD:* ]]; then
  echo "card-fanout: ${GATE_OUT#DISPATCH:} -- dispatching nothing" >&2
  exit 2
else
  echo "card-fanout: pre-dispatch-check.sh gave an unrecognised answer (rc=$GATE_RC, out='$GATE_OUT'), treating as HOLD" >&2
  exit 2
fi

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

while IFS= read -r CHILD_JSON <&3; do
  CHILD_ID="$(printf '%s' "$CHILD_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
  ASSIGNEE="$(printf '%s' "$CHILD_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["assignee"])')"

  # --- F4: per-card worktree -----------------------------------------------------------------
  WT_OUT="$(bash "$WORKTREE_SCRIPT" "$ASSIGNEE" --card "$CHILD_ID" </dev/null 2>&1 9>&-)"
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
  ROUTE_OUT="$(CARD_BUILD_ROUTE_DISPATCHER=card-fanout CARD_BUILD_ROUTE_SHOW_REASON=1 timeout "$ROUTE_TIMEOUT" bash "$ROUTE_SCRIPT" "$CHILD_ID" </dev/null 2>/dev/null 9>&-)"
  ROUTE_RC=$?
  read -r ROUTE_VERDICT ROUTE_REASON <<< "$ROUTE_OUT"
  case "$ROUTE_VERDICT" in
    LOCAL|ONLINE) : ;;
    *) ROUTE_VERDICT="route-check-failed"; ROUTE_REASON="" ;;
  esac
  [ "$ROUTE_RC" -eq 0 ] || { ROUTE_VERDICT="route-check-failed"; ROUTE_REASON=""; }

  DRAFT_POSTED=false
  if [ "$ROUTE_VERDICT" != "route-check-failed" ]; then
    # Offload timeout (CYBERED NO-GO 40011 F6 Q1): a hung offload-dispatch.sh must not hang the
    # whole fan-out. Q3 (same finding): only trust the "posted local draft" marker if the offload
    # script itself exited 0 -- a stub/script that prints the marker and then crashes must not be
    # believed.
    OFFLOAD_OUT="$(timeout "$OFFLOAD_TIMEOUT" bash "$OFFLOAD_SCRIPT" "$CHILD_ID" "$ASSIGNEE" </dev/null 2>/dev/null 9>&-)"
    OFFLOAD_RC=$?
    if [ "$OFFLOAD_RC" -eq 0 ]; then
      case "$OFFLOAD_OUT" in
        *"posted local draft"*) DRAFT_POSTED=true ;;
      esac
    fi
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
  # expected_status:"planned" (CYBERED NO-GO 40011 F5) lets the server itself refuse a second
  # concurrent mover; the per-parent flock above is the primary defense, this is a second layer.
  MOVE_BODY="$TMP/move-$CHILD_ID.json"
  python3 -c '
import json, sys
json.dump({"status": "in_progress", "actor": sys.argv[1], "expected_status": "planned",
           "reason": f"fan-out from parent {sys.argv[2]} (card-fanout.sh)"}, open(sys.argv[3], "w"))
' "$ACTOR" "$PARENT_ID" "$MOVE_BODY"
  MOVE_RESP_FILE="$TMP/move-resp-$CHILD_ID.json"
  MOVE_HTTP_CODE="$(curl -s -o "$MOVE_RESP_FILE" -w '%{http_code}' -H @"$HDR" -X POST "$API/api/kanban/$CHILD_ID/move" -H "Content-Type: application/json" --data-binary @"$MOVE_BODY" 9>&-)"
  # Success requires BOTH a 2xx status AND body.ok === true (CYBERSEC NO-GO 40002 F-1 / CYBERED
  # NO-GO 40011 F2): ANY other combination -- any 4xx/5xx for any reason (bulk_attribution_required,
  # plan_grilling_required, dependency_blocked, status_conflict, ...), or a 2xx with no ok:true --
  # is a failed child: no message is sent for it, and it is not counted dispatched.
  MOVE_OK=1
  case "$MOVE_HTTP_CODE" in
    2??) python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(d, dict) and d.get("ok") is True else 1)
' "$MOVE_RESP_FILE" </dev/null || MOVE_OK=0 ;;
    *) MOVE_OK=0 ;;
  esac
  if [ "$MOVE_OK" -ne 1 ]; then
    MOVE_RESP="$(cat "$MOVE_RESP_FILE" 2>/dev/null)"
    echo "card-fanout: $CHILD_ID -> move REFUSED (http=$MOVE_HTTP_CODE): $MOVE_RESP" >&2
    FAILURES+=("$CHILD_ID: move refused (http=$MOVE_HTTP_CODE)")
    failed=$((failed + 1))
    continue
  fi

  # --- dispatch the message --------------------------------------------------------------------
  MSG_BODY="$TMP/msg-$CHILD_ID.json"
  python3 -c '
import json, sys
json.dump({"from": sys.argv[1], "to": sys.argv[2], "content": sys.argv[3]}, open(sys.argv[4], "w"))
' "$ACTOR" "$ASSIGNEE" "$MESSAGE" "$MSG_BODY"
  MSG_RESP_FILE="$TMP/msg-resp-$CHILD_ID.json"
  MSG_HTTP_CODE="$(curl -s -o "$MSG_RESP_FILE" -w '%{http_code}' -H @"$HDR" -X POST "$API/api/messages" -H "Content-Type: application/json" --data-binary @"$MSG_BODY" 9>&-)"
  # A failed message POST counts the child as failed EVEN THOUGH the move already succeeded
  # (CYBERED NO-GO 40011 F3): the card stays in_progress with no delivered dispatch, which is a
  # known residual gap this fix does not roll back -- it only stops the script from CLAIMING
  # success over it.
  MSG_ID=""
  case "$MSG_HTTP_CODE" in
    2??) MSG_ID="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    print("")
    sys.exit(0)
v = d.get("id") if isinstance(d, dict) else None
print(v if v is not None else "")
' "$MSG_RESP_FILE" </dev/null)" ;;
  esac
  if [ -z "$MSG_ID" ]; then
    MSG_RESP="$(cat "$MSG_RESP_FILE" 2>/dev/null)"
    echo "card-fanout: $CHILD_ID -> message POST FAILED (http=$MSG_HTTP_CODE): $MSG_RESP" >&2
    FAILURES+=("$CHILD_ID: message post failed (http=$MSG_HTTP_CODE)")
    failed=$((failed + 1))
    continue
  fi

  echo "card-fanout: $CHILD_ID -> dispatched to $ASSIGNEE (worktree=$WT_PATH, route=$ROUTE_VERDICT, draft=$DRAFT_POSTED, msg=$MSG_ID)"
  dispatched=$((dispatched + 1))
done 3< "$TMP/children.jsonl"

# Sanity net (Cybered's suggestion 4): every selected child must land in exactly one bucket. If a
# stage somehow swallowed a child without either dispatching or counting it failed, that is itself
# a bug -- surface it loudly as a failure rather than silently under-reporting.
TOTAL_HANDLED=$((dispatched + failed))
if [ "$TOTAL_HANDLED" -ne "$N_SELECTED" ]; then
  echo "card-fanout: INTERNAL: handled $TOTAL_HANDLED of $N_SELECTED selected (dispatched=$dispatched failed=$failed) -- a child was neither dispatched nor counted failed" >&2
  failed=$((failed + (N_SELECTED - TOTAL_HANDLED)))
fi

echo "card-fanout: $PARENT_ID -> $dispatched dispatched, $failed failed (of $N_SELECTED selected)"
if [ "$failed" -gt 0 ]; then
  for f in "${FAILURES[@]}"; do echo "  FAILED: $f" >&2; done
  exit 3
fi
exit 0
