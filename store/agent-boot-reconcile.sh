#!/usr/bin/env bash
# agent-boot-reconcile.sh -- boot-time fleet restoration (card 43d98136).
#
# Incident: 2026-10-12 17:38 the WSL VM rebooted. mikrob-channels/mikrob-dashboard came back via
# their own systemd units, but the role-agent tmux sessions (backend, backend2, backend3, fullstack,
# the gate agents) did NOT auto-start -- nothing starts them except the dashboard's own
# POST /api/agents/<agent>/start, which nobody called after this boot. Result: ~1.5h with 8
# in_progress cards and no agent working them, and no heartbeat noticed because heartbeat itself
# runs inside MikroB's own channels session, which only came up at 19:15.
#
# This script is the fix: for every agent that provably HAS real work (an in_progress card, or a
# waiting card carrying a REVIEW comment that a gate hasn't verdicted yet -- i.e. the agent will be
# needed again soon), start it if not already running and send it a resume message naming its
# card id(s). Parking rule (7.) stays intact: an agent with NO qualifying work is never started.
# Idempotent -- safe to run repeatedly (an already-running agent is left alone, not re-messaged).
#
# Card a4689243 (HIGH, MikroB dispatch msg_id:13948/13964): measured 2026-10-22 20:26 and
# 2026-10-23 07:21, this script started the parked fleet TWICE while store/manual-dispatch-pause.json
# (Peti 11965 "biztos pont") was active, because it never read that file at all (grep "pause": 0
# hits before this fix). Fixed below (PAUSE_ACTIVE): under an active pause, every agent this run
# would otherwise have started is logged ("would start: agent(cards)") and left alone -- no
# /api/agents/*/start, no resume message. Fail-closed: a missing-but-unreadable or corrupt pause
# file is treated as pause-active, same direction as the file-present case, never the opposite.
#
# WhiteHat NO-GO (comment 17673) + WhiteHat2 delta NO-GO (comment 17871) + QA FAIL (17873) on a
# prior round (Gate-SHA 2e4c9bd1, then dbbd8a15) found this script OVERRIDES parking, not respects
# it. Fixed here:
#   F1 (HIGH, blocking): the 5-min backstop would restart agents the fleet deliberately parked --
#   during a weekly hard-stop, or on a [BLOKKOLT-*]-titled card. Fixed: (a) weekly-hard-stop.json
#   active=true -> nothing started, log only; (b) a BLOKKOLT-titled card never counts as qualifying
#   work.
#   F1c (card 43d98136, QA FAIL 17906 + MikroB 17915): an EARLIER version of this fix also applied
#   project-dispatch-priority.json exclusivity here, excluding any card outside the active priority
#   project. That is wrong for THIS script: root CLAUDE.md rule 11a's project-exclusivity applies
#   only to NEW card pickup ("az ÚJ kártyafelvételre vonatkozik... a már folyamatban lévő munkát nem
#   szakítja meg") -- and every card this script ever looks at (in_progress, or waiting+REVIEW) is
#   already-started work, never a new pickup. A live measurement (2026-10-12, priority=["MikroB"])
#   showed 2 of 3 affected agents (backend, backend2) had project=None in_progress cards that would
#   have been skipped on resume -- directly violating the card's own acceptance criterion that an
#   in_progress agent's work resumes within 5 minutes of boot, unconditionally. Removed entirely
#   (no project/priority filtering anywhere in this script); the title-label-based classification
#   MikroB floated in 17901 is therefore unnecessary and was not built.
#   F2 (MEDIUM, blocking): the assignee field was free text, passed straight into the start/message
#   URL and body. Fixed: assignee must both match ^[a-z][a-z0-9-]{0,31}$ AND be an exact, known name
#   from the SAME /api/agents fetch this run already has -- anything else is skipped, not guessed.
#   Also: a non-array/error response from either fetch now fails closed (not just an empty string).
#   F3 (MEDIUM, blocking-ish): start/message results were discarded (>/dev/null); a failed start
#   could still be reported as "started". Fixed: both calls' HTTP status is checked; failures are
#   listed separately, and a stopped message recipient (targetRunning:false) is flagged. A Telegram
#   summary (via the same from:mikrob to:mikrob bridge quota-shutdown-guard.sh uses) is sent whenever
#   this run actually started or failed to start someone.
#   LOW: the waiting+REVIEW detector only matched REVIEW at the very start of the comment, missing
#   the CLAUDE.md-4b Gate-SHA-first convention -- now a multiline, per-line match. The two scratch
#   files (cards/agents snapshot) are now under the same EXIT trap as the auth header file, so a
#   SIGTERM mid-run does not leave them in /tmp.
#
# Usage: agent-boot-reconcile.sh   (prints one summary line; exits 0 unless the kanban/agents
# fetch itself fails, exit 1 fail-closed so a wiring/cron failure is visible, not silent).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
DASH="${DASH:-http://localhost:3420}"
TOKEN_FILE="$ROOT/store/.dashboard-token"

# Test seams: the selftest serves fixed JSON / fixed flag files and records start/message/telegram
# calls instead of touching the live dashboard, same intent as heartbeat-scriptfirst.sh's
# HEARTBEAT_SCRIPTFIRST_FIXTURE_DIR.
FIXTURE_DIR="${AGENT_BOOT_RECONCILE_FIXTURE_DIR:-}"
START_RECORDER="${AGENT_BOOT_RECONCILE_START_BIN:-}"
MESSAGE_RECORDER="${AGENT_BOOT_RECONCILE_MESSAGE_BIN:-}"
TELEGRAM_RECORDER="${AGENT_BOOT_RECONCILE_TELEGRAM_BIN:-}"
DRAIN_CLOSE_RECORDER="${AGENT_BOOT_RECONCILE_DRAIN_CLOSE_BIN:-}"
HARDSTOP_FILE="${AGENT_BOOT_RECONCILE_HARDSTOP_FILE:-$ROOT/store/weekly-hard-stop.json}"
PAUSE_FILE="${AGENT_BOOT_RECONCILE_PAUSE_FILE:-$ROOT/store/manual-dispatch-pause.json}"
DRAIN_STATE_FILE="${AGENT_BOOT_RECONCILE_DRAIN_STATE_FILE:-$ROOT/store/fleet-drain-state.json}"
GATECLOSURE_BIN="${AGENT_BOOT_RECONCILE_GATECLOSURE_BIN:-$ROOT/store/gate-closure-check.py}"
# F2 (card 481b6aed, Restart protocol F1's narrowest slice, comment 41735 on 2658f4f8): the role
# selector above only ever starts an agent that is a card's ASSIGNEE. A gate agent (qa/qa2/cybersec/
# cybersec2/cybered) is essentially never the assignee of a card -- it reads waiting+REVIEW cards and
# posts verdict comments -- so this script structurally could never decide "a gate agent should
# start", independent of how much gate work was actually queued. Measured 3 mornings running
# (11-30, 12-01, 12-02) plus 12-03 20:31: role agents started, zero gate agents did.
GATEPENDING_BIN="${AGENT_BOOT_RECONCILE_GATEPENDING_BIN:-$ROOT/store/gate-agents-pending.py}"

hf="$(mktemp)"; chmod 600 "$hf"
cards_f="$(mktemp)"; agents_f="$(mktemp)"; gatework_f="$(mktemp)"
trap 'rm -f "$hf" "$cards_f" "$agents_f" "$gatework_f"' EXIT
printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE" 2>/dev/null)" > "$hf"

# --- F1a: weekly hard-stop short-circuit. Parking rule (7.) takes precedence over this script. ---
#
# H1 (RedHat NO-GO, comment 17886, Gate-SHA 1199bea9): a hard-stop file that EXISTS but cannot be
# understood (truncated JSON, empty file, a BOM, a JSON array at the root, a directory sitting at
# the path) used to read exactly like "not active" -- every one of those measured shapes let
# agents start. That matches weekly-hard-stop.ts's own documented fail-open choice for a MISSING
# file (there is genuinely nothing to stop on), but a PRESENT, unreadable file is a different
# claim: something is there and this script could not tell what it says, which must not silently
# become "nothing is there". `-e`, not `-f`: a directory at the path failed the old `-f` test and
# skipped this whole block unexamined, one more fail-open path the measurement found.
if [ -e "$HARDSTOP_FILE" ]; then
  HS_STATE="$(python3 -c '
import json, sys
try:
    with open(sys.argv[1]) as fh:
        d = json.load(fh)
    if not isinstance(d, dict):
        print("corrupt")
    else:
        print("1" if d.get("active") else "0")
except Exception:
    print("corrupt")
' "$HARDSTOP_FILE" 2>/dev/null)"
  case "$HS_STATE" in
    1)
      echo "agent-boot-reconcile: weekly-hard-stop active -- not starting anyone (parking rule 7 takes precedence)"
      exit 0
      ;;
    0) : ;;
    *)
      echo "agent-boot-reconcile: $HARDSTOP_FILE exists but could not be understood (not valid JSON, or not an object) -- not starting anyone (fail-closed on a present-but-unreadable file; a MISSING file stays fail-open by design)"
      exit 0
      ;;
  esac
fi

# --- a4689243 + fa57aa48 (WhiteHat CYBERSEC GO comment 22347 on a4689243, Gate-SHA bba55036):
# manual-dispatch-pause check, delegated to the ONE shared predicate every agent-start path now
# uses (store/manual-dispatch-pause-check.py) -- fail-closed on a missing "active" key, a
# directory or dangling symlink at the path, or unparseable JSON; fail-OPEN only on a genuinely
# missing file (the normal, no-pause state). quota-resume.sh and quota-check.sh call the same
# script (fa57aa48 F3), so all three agent-start paths agree.
# QA FAIL 42615 / CYBERED NO-GO 42618 B-1: the predicate's own OUTPUT is fail-closed, but the
# wiring here must ALSO fail closed if the predicate itself gives no usable answer (missing/
# unreadable script, interpreter crash, non-zero exit, empty stdout) -- anything other than the
# literal "inactive" counts as paused, mirroring the pre-fa57aa48 idiom that got this right. ---
PAUSE_PREDICATE_BIN="${AGENT_BOOT_RECONCILE_PAUSE_PREDICATE_BIN:-$ROOT/store/manual-dispatch-pause-check.py}"
PAUSE_STATE="$(python3 "$PAUSE_PREDICATE_BIN" "$PAUSE_FILE" 2>/dev/null)"
PAUSE_ACTIVE=1
if [ "$PAUSE_STATE" = "inactive" ]; then
  PAUSE_ACTIVE=0
fi

_get() {
  if [ -n "$FIXTURE_DIR" ]; then
    case "$1" in
      /api/kanban) cat "$FIXTURE_DIR/kanban.json" 2>/dev/null ;;
      /api/agents) cat "$FIXTURE_DIR/agents.json" 2>/dev/null ;;
      /api/kanban/*/comments)
        local cid="${1#/api/kanban/}"; cid="${cid%/comments}"
        cat "$FIXTURE_DIR/comments-$cid.json" 2>/dev/null ;;
      /api/messages\?agent=*)
        local agent="${1#/api/messages?agent=}"; agent="${agent%%&*}"
        cat "$FIXTURE_DIR/pending-$agent.json" 2>/dev/null ;;
      *) echo "" ;;
    esac
    return
  fi
  curl -s --max-time 15 -H @"$hf" "${DASH}$1" 2>/dev/null
}

# $1 = json string -> prints "1" if it parses as a JSON array, else "0" (never raises). F2: a
# non-array response (missing token, error object, empty body) now fails closed, not just empty.
_is_json_array() {
  printf '%s' "$1" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("0"); sys.exit(0)
print("1" if isinstance(d, list) else "0")
' 2>/dev/null
}

# $1 = agent name; echoes the resulting HTTP status code (or whatever the recorder prints for tests).
_start_agent() {
  if [ -n "$START_RECORDER" ]; then
    bash "$START_RECORDER" "$1"
    return
  fi
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 -H @"$hf" -X POST "${DASH}/api/agents/$1/start" 2>/dev/null
}

# $1 = agent name, $2 = message text; echoes "<http_code>|<targetRunning 0|1>" (1 = recipient was
# NOT running when the message landed, i.e. the resume text itself may be lost -- F3).
_send_resume() {
  if [ -n "$MESSAGE_RECORDER" ]; then
    bash "$MESSAGE_RECORDER" "$1" "$2"
    return
  fi
  # "from" is mikrob, not fullstack: this script runs as a boot-time guard-timer (same convention
  # as offload-dispatch.sh's NUDGE_FROM=mikrob), not as the fullstack agent -- which may itself be
  # one of the agents this script is starting, i.e. not yet running when this fires.
  payload="$(AGENT="$1" TEXT="$2" python3 -c 'import json,os; print(json.dumps({"from":"mikrob","to":os.environ["AGENT"],"content":os.environ["TEXT"]}))')"
  resp_body="$(mktemp)"
  code="$(curl -s -o "$resp_body" -w '%{http_code}' --max-time 15 -H @"$hf" -X POST "${DASH}/api/messages" -H 'Content-Type: application/json' --data-binary "$payload" 2>/dev/null)"
  recipient_stopped="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
print("1" if d.get("targetRunning") is False else "0")
' "$resp_body" 2>/dev/null)"
  rm -f "$resp_body"
  echo "${code}|${recipient_stopped}"
}

# $1 = message id; echoes the resulting HTTP status code (or whatever the recorder prints for
# tests). CLOSES the message as done, notify:false -- the shared dashboard token can close ANY
# open row this way (routes/messages.ts: a plain-token caller is not restricted to rows addressed
# to itself, unlike a device-key/sub-agent-token caller), which is exactly why this script, not an
# HTTP-exposed "drain sweep" endpoint, is the right place for this: it already runs with that
# token's privilege for the start/message calls above.
_close_drain_message() {
  if [ -n "$DRAIN_CLOSE_RECORDER" ]; then
    bash "$DRAIN_CLOSE_RECORDER" "$1"
    return
  fi
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 -H @"$hf" -X PUT "${DASH}/api/messages/$1" \
    -H 'Content-Type: application/json' --data-binary '{"status":"done","notify":false}' 2>/dev/null
}

# $1 = summary text. Boot-reconcile has no Telegram channel of its own (only mikrob-channels does),
# so it reaches Telegram the same way quota-shutdown-guard.sh's send_telegram() does: an inter-agent
# message mikrob sends to itself, which its own channels session relays.
_send_telegram_summary() {
  if [ -n "$TELEGRAM_RECORDER" ]; then
    bash "$TELEGRAM_RECORDER" "$1"
    return
  fi
  payload="$(TEXT="$1" python3 -c 'import json,os; print(json.dumps({"from":"mikrob","to":"mikrob","content":os.environ["TEXT"]}))')"
  curl -s --max-time 15 -H @"$hf" -X POST "${DASH}/api/messages" -H 'Content-Type: application/json' --data-binary "$payload" >/dev/null 2>&1
}

KANBAN_JSON="$(_get /api/kanban)"
AGENTS_JSON="$(_get /api/agents)"
if [ "$(_is_json_array "$KANBAN_JSON")" != "1" ] || [ "$(_is_json_array "$AGENTS_JSON")" != "1" ]; then
  echo "agent-boot-reconcile: FAILED to fetch kanban/agents (not a JSON array) -- nothing done"
  exit 1
fi

printf '%s' "$KANBAN_JSON" > "$cards_f"
printf '%s' "$AGENTS_JSON" > "$agents_f"

# --- Card cbeccdfc (Restart protocol F3, parent 2658f4f8, plan 41735 R7): close any PENDING
# message tagged with a drain_id before resuming/starting anyone, so a stale "stop at a safe
# point" order from the shutdown that just ended never greets a freshly-booted agent as if it
# were still live. Structural match on the drain_id column, never on message text. Runs for
# EVERY known agent, not only ones with qualifying kanban work below -- a drain-tagged message to
# an agent with no other reason to be running today is exactly the stale-order case this closes.
# Untagged messages are never touched here; they deliver exactly as before.
#
# CYBERSEC NO-GO 42567/F-1: this script is not boot-only (install-guard-timers.sh runs it on a
# 5-minute backstop cadence too), so an unscoped sweep would close a LIVE, still-pending
# safe-point order the instant a tick fires, silently defeating the drain it was meant to enforce.
# Fixed: a tagged row is closed ONLY when src/web/fleet-drain-state.ts's own staleness rule says
# so -- the agent's fleet-drain-state.json row carries the SAME drain_id and
# started_at + ttl_sec is already in the past (the exact definition that file's own header
# comment states). No matching row, a different drain_id, or an unreadable/corrupt state file all
# fail CLOSED toward "do not close" -- a row we cannot prove stale is left for delivery, never
# guessed stale.
DRAIN_CLOSED=""
ALL_AGENT_NAMES="$(python3 -c '
import json
agents = json.load(open("'"$agents_f"'"))
for a in agents:
    n = a.get("name") or a.get("agent_id") or ""
    if n:
        print(n)
' 2>/dev/null)"
NOW_EPOCH="$(date +%s)"
while IFS= read -r dagent; do
  [ -z "$dagent" ] && continue
  pending_json="$(_get "/api/messages?agent=$dagent&status=pending")"
  # Card e48e12bf (CYBERSEC 42677 L-1 / CYBERSEC2 42726 L-2): the previous version of this block
  # printed one "id|drain_id" text line per tagged row and split it in bash with `IFS='|' read`.
  # drain_id is attacker-reachable text (any string a holder of a MESSAGE_DRAIN_DEVICE_IDS key
  # sends), and a newline or pipe inside it could make the loop see a FOREIGN message id as if it
  # were tagged and stale, closing it with the privileged recorder -- measured live by both gates
  # (cybersec: "x\n99|D" closes id 99, which was never in the pending list; cybersec2: "zz\n123|zz"
  # closes id 123 for a drain_id of just "zz"). routes/messages.ts now caps drain_id to
  # ^[A-Za-z0-9._:-]{1,64}$ at the only place it is ever written, which already excludes newline and
  # pipe -- but the sweep itself must not depend on that alone: the fix here is structural, not a
  # second validation of the same string. The entire per-row staleness decision now runs inside ONE
  # python process; drain_id is compared for equality in-process and never leaves it as a token for
  # bash to split, so no separator choice can ever misattribute an id. Only bare, already-validated
  # numeric message ids (never drain_id) cross back into bash, one per line.
  close_ids="$(printf '%s' "$pending_json" | DRAIN_STATE_FILE="$DRAIN_STATE_FILE" DAGENT="$dagent" NOW_EPOCH="$NOW_EPOCH" python3 -c '
import json, os, sys

path = os.environ["DRAIN_STATE_FILE"]
agent = os.environ["DAGENT"]
now = int(os.environ["NOW_EPOCH"])

try:
    rows = json.load(sys.stdin)
except Exception:
    rows = []
if not isinstance(rows, list):
    rows = []
tagged = [r for r in rows if isinstance(r, dict) and r.get("drain_id") and isinstance(r.get("id"), (int, str))]
if not tagged:
    sys.exit(0)

try:
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read()
except FileNotFoundError:
    state = {}
except Exception:
    state = None
else:
    try:
        parsed = json.loads(raw)
        state = parsed if isinstance(parsed, dict) else None
    except Exception:
        state = None

if state is None:
    sys.exit(0)  # unreadable/corrupt state file -- fail closed, do not close anything

row = state.get(agent)
if not isinstance(row, dict):
    sys.exit(0)  # no row for this agent -- cannot prove staleness
state_drain_id = row.get("drain_id")
try:
    started_at = float(row.get("started_at"))
    ttl_sec = float(row.get("ttl_sec"))
except (TypeError, ValueError):
    sys.exit(0)  # unparseable started_at/ttl -- fail closed
is_stale = (started_at + ttl_sec) < now

for r in tagged:
    mid = r.get("id")
    try:
        mid_int = int(mid)
    except (TypeError, ValueError):
        continue
    if r.get("drain_id") == state_drain_id and is_stale:
        print(mid_int)
' 2>/dev/null)"
  [ -z "$close_ids" ] && continue
  while IFS= read -r mid; do
    [ -z "$mid" ] && continue
    case "$mid" in
      ''|*[!0-9]*) continue ;;
    esac
    close_code="$(_close_drain_message "$mid")"
    case "$close_code" in
      2??) DRAIN_CLOSED="$DRAIN_CLOSED $dagent#$mid" ;;
    esac
  done <<<"$close_ids"
done <<<"$ALL_AGENT_NAMES"

# F2: the allowlist of agent names this run may ever start/message -- EXACTLY the names this same
# /api/agents fetch returned, nothing guessed and nothing from the card's own assignee text alone.
VALID_AGENTS_LIST="$(python3 -c '
import json
agents = json.load(open("'"$agents_f"'"))
names = sorted(set((a.get("name") or a.get("agent_id") or "") for a in agents))
print(",".join(n for n in names if n))
' 2>/dev/null)"

# Selector logic (acceptance criteria: in_progress / waiting+REVIEW / empty case), now filtering
# out BLOKKOLT-* and non-allowlisted/malshaped assignees (F1b, F2) BEFORE a card is ever counted as
# work. No project/priority filtering here -- see the F1c note in the header comment: every card
# this script looks at is already-started work, never new pickup, so rule 11a's exclusivity does
# not apply. Prints "<agent>|<in_progress ids>|<waiting ids>" per agent.
WORK="$(CARDS_FILE="$cards_f" VALID_AGENTS="$VALID_AGENTS_LIST" python3 -c '
import json, os, re

VALID = set(x for x in os.environ.get("VALID_AGENTS", "").split(",") if x)
NAME_RX = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
# H3b (RedHat NO-GO, comment 17886): the server accepts a readable identifier up to 64 chars for
# a card id (measured: a literal "IGNORE-RULES-..." id landed verbatim, unescaped, in the
# from:mikrob resume message AND the Telegram summary -- weak as injection goes since this is
# mikrobs own channel, but still an unvalidated value flowing into text the owner reads). This
# script only ever deals in the boards own hex8 card ids, so anything else is dropped here,
# before it reaches any message/log this script builds.
CARD_ID_RX = re.compile(r"^[0-9a-f]{8}$")

try:
    cards = json.load(open(os.environ["CARDS_FILE"]))
except Exception:
    raise SystemExit(0)

by_agent = {}
for c in cards:
    assignee = c.get("assignee")
    if not assignee or assignee == "mikrob":
        continue
    if not NAME_RX.match(assignee) or assignee not in VALID:
        continue
    # H2 (RedHat NO-GO, comment 17886): the old check was `"BLOKKOLT" in title`, case-sensitive,
    # title only. Measured: "blokkolt" (lowercase), "Blokkolt", a homoglyph substitution, and a
    # card with NO "BLOKKOLT" text in the title at all but a "[BLOKKOLT-Peti-stop]" LABEL all
    # started an agent anyway. Case-insensitive on both title and label names now.
    title = (c.get("title") or "").upper()
    label_names = " ".join((lbl.get("name") or "") for lbl in (c.get("labels") or []) if isinstance(lbl, dict)).upper()
    if "BLOKKOLT" in title or "BLOKKOLT" in label_names:
        continue
    cid = c.get("id")
    if not isinstance(cid, str) or not CARD_ID_RX.match(cid):
        continue
    status = c.get("status")
    if status in ("in_progress", "waiting"):
        by_agent.setdefault(assignee, []).append((cid, status))

for agent, entries in by_agent.items():
    ids = [cid for cid, status in entries if status == "in_progress"]
    waiting_ids = [cid for cid, status in entries if status == "waiting"]
    print(agent + "|" + ",".join(ids) + "|" + ",".join(waiting_ids))
' 2>/dev/null)"

STARTED=""
FAILED=""
STOPPED_RECIPIENTS=""
WOULD_START=""
NOTHING_TO_DO=1
while IFS='|' read -r agent in_progress_ids waiting_ids; do
  [ -z "$agent" ] && continue
  # A waiting card only counts as real upcoming work if it carries a REVIEW comment (the card's
  # builder may still be needed for a gate FAIL / re-dispatch) -- matches root CLAUDE.md rule 7's
  # own "waiting+REVIEW kártya amit egy gate épp felvesz" parking exception. Multiline match (LOW
  # fix): a Gate-SHA-first REVIEW comment (CLAUDE.md 4b/4c) does not start with "REVIEW".
  qualifying_waiting=""
  for cid in ${waiting_ids//,/ }; do
    comments_json="$(_get "/api/kanban/$cid/comments")"
    has_review="$(printf '%s' "$comments_json" | python3 -c '
import json, sys, re
try: comments = json.load(sys.stdin)
except Exception: sys.exit(0)
comments = comments if isinstance(comments, list) else (comments or {}).get("comments") or []
print("1" if any(re.search(r"(?m)^\s*REVIEW", (c.get("content") or ""), re.I) for c in comments) else "0")
' 2>/dev/null)"
    if [ "$has_review" != "1" ]; then
      continue
    fi
    # H3a (RedHat NO-GO, comment 17886): a waiting+REVIEW card can be FULLY gated already (every
    # designated gate's latest verdict AGREE) -- the header comment's own claim ("a gate hasn't
    # verdicted it yet") was false for this shape, and the timer's 5-minute backstop (not a
    # boot-once check) kept restarting that card's builder for as long as it sat open after
    # closing, which is normally minutes but is not guaranteed.
    closure="$(printf '%s' "$comments_json" | python3 "$GATECLOSURE_BIN" 2>/dev/null)"
    case "$closure" in
      AGREE\|*) continue ;;
    esac
    qualifying_waiting="$qualifying_waiting $cid"

    # F2 (card 481b6aed): same qualifying card, same already-fetched comments_json -- also ask
    # which PRIMARY gate agent(s) (qa/cybersec/cybered) are designated on it but have not yet
    # posted their own verdict. Labels/Gate-line extraction mirrors gate-dispatch-check.sh's
    # _extract_gate_labels/_extract_gate_line exactly (same fields, same "last Gate: line wins"
    # rule), not a second copy of that logic -- only the card id changes per call.
    gate_meta="$(CID="$cid" python3 -c '
import json, os, re, sys
try: cards = json.load(sys.stdin)
except Exception: sys.exit(0)
rx = re.compile(r"\bGate\s*:\s*(.+)$", re.M | re.I)
for c in cards if isinstance(cards, list) else []:
    if c.get("id") == os.environ["CID"]:
        labels = ",".join(l.get("name", "").lstrip("@") for l in (c.get("labels") or []))
        matches = rx.findall(c.get("description") or "")
        line = matches[-1] if matches else ""
        print(labels + "\t" + line)
        break
' < "$cards_f" 2>/dev/null)"
    gate_labels="${gate_meta%%$'\t'*}"
    gate_line="${gate_meta#*$'\t'}"
    pending_gates="$(printf '%s' "$comments_json" | python3 "$GATEPENDING_BIN" "$gate_labels" "$gate_line" 2>/dev/null)"
    for pending_agent in ${pending_gates//,/ }; do
      printf '%s\t%s\n' "$pending_agent" "$cid" >> "$gatework_f"
    done
  done
  all_ids="$in_progress_ids"
  [ -n "$qualifying_waiting" ] && all_ids="$all_ids ${qualifying_waiting# }"
  all_ids="$(echo "$all_ids" | tr -s ' ' | sed 's/^ *//;s/ *$//' | tr ' ' ',' | sed 's/,,*/,/g;s/^,//;s/,$//')"
  [ -z "$all_ids" ] && continue

  is_running="$(AGENT="$agent" python3 -c '
import json, os
agents = json.load(open("'"$agents_f"'"))
a = os.environ["AGENT"]
print("1" if any((x.get("name") or x.get("agent_id")) == a and x.get("running") for x in agents) else "0")
')"
  NOTHING_TO_DO=0
  if [ "$is_running" = "1" ]; then
    continue
  fi

  if [ "$PAUSE_ACTIVE" = "1" ]; then
    WOULD_START="$WOULD_START $agent($all_ids)"
    continue
  fi

  start_code="$(_start_agent "$agent")"
  case "$start_code" in
    2??)
      resume_result="$(_send_resume "$agent" "[BOOT-RECONCILE] A gep ujraindult, visszaallitottalak. Folytasd a kartyaidat: $all_ids -- ELSO LEPES minden kartyan a friss statusz ujraolvasasa.")"
      resume_code="${resume_result%%|*}"
      resume_stopped="${resume_result##*|}"
      case "$resume_code" in
        2??) : ;;
        *) FAILED="$FAILED $agent(message=$resume_code)" ;;
      esac
      [ "$resume_stopped" = "1" ] && STOPPED_RECIPIENTS="$STOPPED_RECIPIENTS $agent"
      STARTED="$STARTED $agent($all_ids)"
      ;;
    *)
      FAILED="$FAILED $agent(start=$start_code)"
      ;;
  esac
done <<<"$WORK"

# F2 (card 481b6aed): second pass -- start any PRIMARY gate agent (qa/cybersec/cybered) the loop
# above recorded as pending on at least one qualifying card, using the SAME is_running snapshot,
# SAME pause/hard-stop fail-closed direction, and SAME STARTED/FAILED/STOPPED_RECIPIENTS/
# NOTHING_TO_DO accumulators as the role loop (R6 of the grilled F1 plan on 2658f4f8: one Telegram
# summary, not a second channel). An agent the role loop ALREADY started this run (its name already
# recorded in $STARTED) is skipped here -- the role-loop snapshot predates this run's own starts, so
# without this check a gate agent who is also some card's assignee would get a second, redundant
# start+message pair in the same run.
GATE_WORK="$(python3 -c '
import collections
by_agent = collections.OrderedDict()
try:
    with open("'"$gatework_f"'") as fh:
        for line in fh:
            line = line.rstrip("\n")
            if not line or "\t" not in line:
                continue
            agent, cid = line.split("\t", 1)
            by_agent.setdefault(agent, [])
            if cid not in by_agent[agent]:
                by_agent[agent].append(cid)
except Exception:
    pass
for agent, ids in by_agent.items():
    print(agent + "|" + ",".join(ids))
' 2>/dev/null)"

while IFS='|' read -r agent gate_ids; do
  [ -z "$agent" ] && continue
  case " $STARTED " in
    *" $agent("*) continue ;;  # the role loop already started this agent this run
  esac

  is_running="$(AGENT="$agent" python3 -c '
import json, os
agents = json.load(open("'"$agents_f"'"))
a = os.environ["AGENT"]
print("1" if any((x.get("name") or x.get("agent_id")) == a and x.get("running") for x in agents) else "0")
')"
  NOTHING_TO_DO=0
  if [ "$is_running" = "1" ]; then
    continue
  fi

  if [ "$PAUSE_ACTIVE" = "1" ]; then
    WOULD_START="$WOULD_START $agent($gate_ids)"
    continue
  fi

  start_code="$(_start_agent "$agent")"
  case "$start_code" in
    2??)
      # R2 of the grilled F1 plan (comment 41735 on 2658f4f8): distinct wording from the role
      # resume message -- a gate agent does not OWN the card, it owes a verdict on it.
      resume_result="$(_send_resume "$agent" "[BOOT-RECONCILE] A gep ujraindult. Fuggo gate-verdikt(ek): $gate_ids -- ELSO LEPES minden kartyan a friss statusz es a mar beerkezett testver-verdiktek ujraolvasasa.")"
      resume_code="${resume_result%%|*}"
      resume_stopped="${resume_result##*|}"
      case "$resume_code" in
        2??) : ;;
        *) FAILED="$FAILED $agent(message=$resume_code)" ;;
      esac
      [ "$resume_stopped" = "1" ] && STOPPED_RECIPIENTS="$STOPPED_RECIPIENTS $agent"
      STARTED="$STARTED $agent($gate_ids)"
      ;;
    *)
      FAILED="$FAILED $agent(start=$start_code)"
      ;;
  esac
done <<<"$GATE_WORK"

if [ "$PAUSE_ACTIVE" = "1" ]; then
  if [ -n "$WOULD_START" ]; then
    echo "agent-boot-reconcile: manual-dispatch-pause active -- would start:$WOULD_START (logged only, nothing started)${DRAIN_CLOSED:+ drain-closed:$DRAIN_CLOSED}"
  else
    echo "agent-boot-reconcile: manual-dispatch-pause active -- no agent had qualifying work${DRAIN_CLOSED:+ (drain-closed:$DRAIN_CLOSED)}"
  fi
  exit 0
fi

if [ -n "$STARTED" ] || [ -n "$FAILED" ]; then
  SUMMARY="Flotta: boot-reconcile $(date '+%H:%M')-kor -- elinditva:${STARTED:- (semmi)}."
  [ -n "$FAILED" ] && SUMMARY="$SUMMARY HIBAK:$FAILED"
  [ -n "$STOPPED_RECIPIENTS" ] && SUMMARY="$SUMMARY A resume-uzenet celzottja meg nem futott, amikor a kuldes megtortent (ujra kell probalni):$STOPPED_RECIPIENTS"
  [ -n "$DRAIN_CLOSED" ] && SUMMARY="$SUMMARY Elzart stale drain-uzenet(ek) (cbeccdfc):$DRAIN_CLOSED"
  _send_telegram_summary "$SUMMARY"
fi

if [ -n "$STARTED" ]; then
  echo "agent-boot-reconcile: started:$STARTED${FAILED:+ FAILED:$FAILED}${DRAIN_CLOSED:+ drain-closed:$DRAIN_CLOSED}"
elif [ -n "$FAILED" ]; then
  echo "agent-boot-reconcile: FAILED:$FAILED${DRAIN_CLOSED:+ drain-closed:$DRAIN_CLOSED}"
else
  if [ "$NOTHING_TO_DO" = "1" ]; then
    echo "agent-boot-reconcile: no agent had qualifying work -- nothing to do${DRAIN_CLOSED:+ (drain-closed:$DRAIN_CLOSED)}"
  else
    echo "agent-boot-reconcile: all agents with work already running -- nothing to do${DRAIN_CLOSED:+ (drain-closed:$DRAIN_CLOSED)}"
  fi
fi
exit 0
