#!/bin/bash
# Quota/usage-limit monitor -- REWRITTEN 2026-07-11 (Peti: stale-modal false
# positives).
#
# ROOT CAUSE of the old false positive: Claude Code's client-side usage-limit
# MODAL ("What do you want to do? 1. Stop and wait for limit to reset ...") stays
# stuck in an agent's tmux pane after a PRIOR limit hit, and does NOT self-clear
# when the plan's 5h window resets -- only a session restart clears it. The old
# banner-regex scan read that stale modal as a live limit, so backend/qa/cybersec/
# cybered read as "limited" for hours while jogasz/fron-ted/mikrob kept working on
# the same shared plan (proof the plan was NOT limited).
#
# NEW PRINCIPLE: a detected limit-modal is only SUSPECT, not proof. We confirm via
# a RESTART-PROBE: restart the modal-showing agent (dashboard stop+start -> fresh
# session that re-checks the limit on boot). If the FRESH pane shows the modal
# again -> REAL limit. If the fresh pane boots clean -> the modal was STALE
# (recovered, not a real limit). Esc does NOT clear the modal, so restart is the
# only reliable recovery. Ground-truth = "can a fresh session work?", per CLAUDE.md.
set -u
STORE="/home/neon/marveen/store"
# fa57aa48: env-overridable (default unchanged) so a selftest can sandbox state instead of
# writing into the live dashboard's quota-monitor-state.json / quota-reset-countdown.json.
STATE="${QUOTA_CHECK_STATE_FILE:-$STORE/quota-monitor-state.json}"
COUNTDOWN="${QUOTA_CHECK_COUNTDOWN_FILE:-$STORE/quota-reset-countdown.json}"
TOKEN_FILE="${QUOTA_CHECK_TOKEN_FILE:-$STORE/.dashboard-token}"
API="${QUOTA_CHECK_API:-http://localhost:3420}"
# CYBERED NO-GO 42618 B-2: this was hardcoded to the live path below (card 7f112c2f's backoff
# state) with no seam, so every selftest run deleted/rewrote the LIVE quota-resume-backoff.json.
BACKOFF="${QUOTA_CHECK_BACKOFF_FILE:-$STORE/quota-resume-backoff.json}"
# Canonical phrase source, shared with src/model-fallback.ts and 5 other scripts (card 115c21e7).
# (The "/upgrade to increase your usage limit" STARTUP HINT is intentionally NOT
# here -- it appears in every fresh idle session and caused a different false
# positive in 2026-06-30.)
. "$STORE/session-limit-pattern.sh"
RX="$SESSION_LIMIT_RX"
# Card a8022881 round 2: shared reset-phrase extraction + bounded-staleness decision (same
# helper pre-dispatch-check.sh uses), see limit-banner-reset.sh for why a bare "epoch <= now"
# check is unsafe. Sourced relative to THIS script's own location, not the hardcoded $STORE
# above -- a gate/selftest worktree copy of quota-check.sh must load the worktree's own copy of
# the new helper, not a live install that may not have it yet (unlanded).
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/limit-banner-reset.sh"

# SECURITY (Cybersec/gate-ops-scripts-token-in-argv, card edb7559f): the token must never be a curl
# argv (/proc/<pid>/cmdline is world-readable). write_auth_header refreshes a private 0600 header file
# (curl -H @"$hdr_file" reads it) instead of interpolating "Authorization: Bearer $T" on the command
# line. Called once per suspect (T is re-read from disk each time, unchanged from the original
# defensive per-iteration check); the ONE temp file is removed on EXIT.
tok() { cat "$TOKEN_FILE" 2>/dev/null; }
hdr_file="$(mktemp)"; chmod 600 "$hdr_file"
trap 'rm -f "$hdr_file"' EXIT
write_auth_header() { printf 'Authorization: Bearer %s\n' "$1" > "$hdr_file"; }

# fa57aa48 F3 (WhiteHat CYBERSEC GO comment 22347 on a4689243, Gate-SHA bba55036): the
# restart-probe below also starts an agent, and used to never check manual-dispatch-pause --
# only agent-boot-reconcile.sh did. Same shared predicate/fail-closed direction as there (see
# store/manual-dispatch-pause-check.py). While a pause is active, this script never restarts a
# suspect session to probe it; the suspect is treated the same as the existing no-token case
# below -- can't safely verify, so it counts as a confirmed (still limited) suspect, never
# silently dropped.
# QA FAIL 42615 / CYBERED NO-GO 42618 B-1: fail closed on any non-"inactive" answer (missing/
# unreadable predicate script, interpreter crash, non-zero exit, empty stdout), not just on the
# literal "active" -- a silent predicate failure must never read as "no pause".
PAUSE_FILE="${QUOTA_CHECK_PAUSE_FILE:-$STORE/manual-dispatch-pause.json}"
PAUSE_PREDICATE_BIN="${QUOTA_CHECK_PAUSE_PREDICATE_BIN:-$STORE/manual-dispatch-pause-check.py}"
PAUSE_STATE="$(python3 "$PAUSE_PREDICATE_BIN" "$PAUSE_FILE" 2>/dev/null)"
PAUSE_ACTIVE=1
[ "$PAUSE_STATE" = "inactive" ] && PAUSE_ACTIVE=0
_restart_probe() { # $1 = agent name
  if [ -n "${QUOTA_CHECK_RESTART_BIN:-}" ]; then
    bash "$QUOTA_CHECK_RESTART_BIN" "$1"
    return
  fi
  curl -s -o /dev/null -X POST "$API/api/agents/$1/stop"  -H @"$hdr_file" -d '{}'
  curl -s -o /dev/null -X POST "$API/api/agents/$1/start" -H @"$hdr_file" -d '{}'
}
have_modal() { tmux capture-pane -t "$1" -p -S -25 2>/dev/null | grep -qiE "$RX"; }
# Parse the banner's stated reset time (e.g. "resets 11:50am") -> epoch, or "". Extracted from
# the LAST line that matched $RX (card a8022881 F-2), not from anywhere in the pane window.
reset_epoch_of() {
  local pane rt
  pane="$(tmux capture-pane -t "$1" -p -S -25 2>/dev/null)"
  rt="$(limit_banner_reset_phrase "$pane" "$RX")"
  limit_banner_reset_epoch "$rt"
}
# Card a8022881: a modal whose STATED reset time has already passed, RECENTLY (within
# limit-banner-reset.sh's bounded window), is a stale client-side modal, not a live limit --
# Claude Code does not self-clear it when the plan's window actually resets, only a session
# restart does (measured 2026-12-10: qa/qa2 restarted 47 minutes AFTER the weekly reset and still
# showed it). Echoes "1" (live -- count it) or "0" (stale -- do not). Round 2 (CYBERSEC NO-GO
# 44387): an UNPARSEABLE reset, an out-of-allowlist phrase, or a resolved epoch outside the
# bounded trailing window all stay "1" -- fail-closed, same direction as before this card.
is_live_limit() {
  local ep now
  ep="$(reset_epoch_of "$1")"
  [ -z "$ep" ] && { echo 1; return; }
  now="$(date +%s)"
  if [ "$(limit_banner_is_stale_epoch "$ep" "$now")" = "1" ]; then echo 0; else echo 1; fi
}
# Shared by every confirmation site below: appends $1 to confirmed[] (live) or recovered[]
# (stale, reset already passed) and tracks the earliest known reset_epoch -- same bookkeeping
# that used to be copy-pasted at each of the four "confirmed+=(...)" call sites.
confirm_or_stale() {
  local s="$1" ep
  if [ "$(is_live_limit "$s")" = "1" ]; then
    confirmed+=("$s")
    ep=$(reset_epoch_of "$s")
    [ -n "$ep" ] && { [ "$reset_epoch" -eq 0 ] || [ "$ep" -lt "$reset_epoch" ]; } && reset_epoch=$ep
  else
    recovered+=("$s")
  fi
}

prev=$(cat "$STATE" 2>/dev/null || echo '[]')
sessions=$(tmux ls -F '#{session_name}' 2>/dev/null | grep -E '^agent-|^mikrob-channels$')

# Pass 1: who currently shows a modal?
suspect=()
for s in $sessions; do have_modal "$s" && suspect+=("$s"); done

confirmed=()        # real limits (modal survived a restart-probe)
recovered=()        # stale modals cleared by restart
reset_epoch=0
for s in "${suspect[@]:-}"; do
  [ -z "$s" ] && continue
  # mikrob-channels is THIS orchestrator; never restart it (it runs this check and
  # receives Telegram). If it shows a modal it is a genuine live limit on the
  # controlling session -> report without probing.
  if [ "$s" = "mikrob-channels" ]; then
    confirm_or_stale "$s"
    continue
  fi
  agent="${s#agent-}"
  if [ "$PAUSE_ACTIVE" = "1" ]; then
    confirm_or_stale "$s"
    continue   # fa57aa48 F3: manual-dispatch-pause active -> can't probe -> treat as limited (unless stale)
  fi
  T=$(tok)
  if [ -z "$T" ]; then confirm_or_stale "$s"; continue; fi   # fail-safe: can't probe -> treat as limited (unless stale)
  write_auth_header "$T"
  # RESTART-PROBE: fresh session re-checks the limit on boot.
  _restart_probe "$agent"
  # wait for boot (no foreground sleep: bounded poll on a cheap endpoint)
  for _ in $(seq 1 40); do curl -s -o /dev/null "$API/api/kanban" -H @"$hdr_file"; done
  if have_modal "$s"; then
    confirm_or_stale "$s"
  else
    recovered+=("$s")
  fi
done

# Countdown + dedup: only CONFIRMED (real) limits count. Recovered stale modals
# are logged, not reported, and never start a countdown.
python3 - "$prev" "$STATE" "$COUNTDOWN" "$reset_epoch" "$(IFS=,; echo "${confirmed[*]:-}")" "$(IFS=,; echo "${recovered[*]:-}")" "$BACKOFF" <<'PY'
import json,sys,time,os
prev=set(json.loads(sys.argv[1] or "[]"))
statepath, countdownpath = sys.argv[2], sys.argv[3]
reset_epoch=float(sys.argv[4] or 0)
confirmed=[x for x in sys.argv[5].split(",") if x]
recovered=[x for x in sys.argv[6].split(",") if x]
backoffpath=sys.argv[7]
new=[s for s in confirmed if s not in prev]
json.dump(confirmed, open(statepath,"w"))
FIVE_H_FIVE_M=5*3600+5*60
if confirmed:
    if not os.path.exists(countdownpath):
        t=time.time(); blind=t+FIVE_H_FIVE_M
        dl=min(blind, reset_epoch+120) if reset_epoch>0 else blind
        src="banner" if (reset_epoch>0 and dl<blind) else "blind-5h05m"
        json.dump({"hit_at":t,"deadline":dl,"deadline_source":src,"limited":confirmed}, open(countdownpath,"w"))
        # Card 7f112c2f point 1: a fresh countdown starts a fresh backoff cycle -- a stale
        # backoff file left over from a PREVIOUS outage must not carry its consecutive-count
        # or nextProbeAt into this one.
        try: os.remove(backoffpath)
        except OSError: pass
    else:
        try:
            cd=json.load(open(countdownpath)); cd["limited"]=confirmed; json.dump(cd,open(countdownpath,"w"))
        except Exception: pass
else:
    # No real limit. Clear any countdown (the restart-probe already recovered any
    # stale-modal agents, so there is nothing to wait for).
    if os.path.exists(countdownpath):
        try: os.remove(countdownpath)
        except Exception: pass
    try: os.remove(backoffpath)
    except OSError: pass
if recovered:
    print("RECOVERED-STALE:"+",".join(recovered))
print("NEW:"+",".join(new) if new else "NEW:")
print("CURRENT:"+",".join(confirmed) if confirmed else "CURRENT:")
PY
