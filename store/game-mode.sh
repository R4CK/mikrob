#!/usr/bin/env bash
# game-mode.sh -- "Jatek mod" one-click GPU free / restore (card 77f70f8f, Peti Telegram 14912/14914).
#
# Reproduces by SCRIPT what MikroB did by hand at 12:34 on 2026-11-29:
#   ON  (free the GPU): local-first-draft master switch OFF, every loaded Ollama model unloaded
#       (keep_alive 0), in-flight local-llm.sh calls stopped (SIGTERM then SIGKILL), ollama.service
#       stopped, the ollama-down-guard timer stopped too (so it never alerts on a REQUESTED stop).
#   OFF (restore): reverse order -- ollama.service started, the down-guard timer started, the
#       master switch restored to whatever it was BEFORE game mode turned it off (not always
#       "enabled:true" -- Peti may have switched local-first off independently beforehand).
#
# State survives a restart for free: ON writes local-first-draft.json {"enabled": false}, and
# scripts/ollama-boot-restore.sh ALREADY refuses to restart Ollama while that switch is off (its
# own Guard 5, card f67ce51e) -- no new boot-prevention mechanism needed here. This script's own
# job is just the ON/OFF transition + a measured status, not a second boot guard.
#
# CLI:
#   game-mode.sh status            -- JSON: {active, setAt, by, reason, measured:{...}}
#   game-mode.sh on [--by X] [--reason Y]
#   game-mode.sh off [--by X]
#   game-mode.sh --selftest
#
# Env overrides (tests only -- production uses the real install):
#   GAME_MODE_STATE_DIR                default: <install>/store
#   MAIN_AGENT_ID                      default: marveen (same resolution as install-guard-timers.sh)
#   SYSTEMCTL_BIN                      default: systemctl (shared seam, card 8ab5eef3)
#   OLLAMA_HOST                        default: http://127.0.0.1:11434
#   GAME_MODE_OLLAMA_UNIT               default: ollama          (bare, matches ollama-boot-restore.sh)
#   GAME_MODE_DOWN_GUARD_UNIT           default: ${MAIN_AGENT_ID}-ollama-down-guard.timer
#   GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE  full shell command standing in for the real pgrep/kill step
#   GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE  full shell command standing in for the real unload step
#   GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE  absolute path local-llm.sh must appear as an EXACT
#                                              argv entry of, for the real kill step (default:
#                                              <install>/store/local-llm.sh; tests only)
#   GAME_MODE_NVIDIA_SMI_BIN             path to nvidia-smi (status measurement only)
#   LOCAL_FIRST_DRAFT_FLAG_FILE           override for the master-switch file (tests only)
#
# CYBERSEC NO-GO 40290 fix round (card 77f70f8f):
#   F-1 unscoped kill: the default kill step used to be a bare `pgrep -f "local-llm\.sh"`, which
#       matches ANY process whose command line merely CONTAINS that substring (cybersec killed an
#       unrelated shell and a planted decoy with it). Fixed by requiring an EXACT argv entry equal
#       to the absolute path of local-llm.sh, read from /proc/<pid>/cmdline (NUL-separated) --
#       substring match is never enough, and argv[0] alone is not either (it is just the
#       interpreter name, e.g. "bash"). local-llm.sh itself is left untouched (out of this card's
#       territory) -- the full fix lives in this script only (real_local_llm_pids/
#       stop_inflight_calls_real below).
#   F-2 double-ON/double-OFF: ON used to unconditionally re-read and overwrite the saved
#       prevFirstDraftEnabled even when ALREADY active, losing the real pre-game-mode value on a
#       second ON; OFF used to always re-run every restore step even when already inactive. Fixed:
#       ON only captures prev on the FIRST activation (checked via the state file's own "active"
#       flag); OFF is a true no-op (no systemctl calls, no step array) when state already shows
#       active=false.
#   F-3 partial-run visibility: state used to be written ONCE, after every step already finished --
#       a killed-mid-run process (e.g. the route's 60s execFile timeout) left NOTHING on disk.
#       Fixed: an intent record is written before the first step, and run_step() persists the
#       growing step list after EVERY step (not only at the end), so a kill mid-run still leaves
#       evidence of whichever steps completed.
#   F-4 unwritable state dir: write_state()'s own exit code used to be ignored by its callers, so a
#       state dir that cannot be written (mkdir/open fails) silently fell through to "ok" if the
#       systemctl/kill/unload stubs all happened to succeed. Fixed: the final write_state call's
#       exit status is now checked, and a failure is recorded as its own failing step
#       ("persist_state"), making the overall exit code non-zero.
#   F-5 reboot-while-ON: ON used to only `systemctl --user stop` the down-guard timer, which does
#       not survive a reboot the way `disable` does -- if the timer unit is enabled, a reboot could
#       re-arm it while still "in game mode". Fixed: ON now does `disable --now`, OFF does
#       `enable --now`, for the down-guard timer specifically (game-mode.sh already owns this
#       unit's lifecycle end to end, so this is the smaller, more surgical fix vs. teaching the
#       down-guard script itself to read game-mode's state file). ollama.service itself needs no
#       equivalent change: scripts/ollama-boot-restore.sh's own Guard 5 already refuses to restart
#       Ollama while local-first-draft.json says disabled, and nothing else in this install
#       auto-starts ollama.service on boot/login (it is never `enable`d, only started/stopped by
#       this script and by ollama-boot-restore.sh) -- see DECISIONS.md for the full justification.
#
# Exit: 0 ok | 2 bad usage | 1 one or more steps failed (state still written, see JSON "errors")
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$(cd "$HERE/.." && pwd)"
STATE_DIR="${GAME_MODE_STATE_DIR:-$INSTALL_DIR/store}"
STATE_FILE="$STATE_DIR/game-mode.json"
FIRST_DRAFT_FLAG_FILE="${LOCAL_FIRST_DRAFT_FLAG_FILE:-$STATE_DIR/local-first-draft.json}"
OLLAMA_HOST="${OLLAMA_HOST:-http://127.0.0.1:11434}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"

MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)}"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"

OLLAMA_UNIT="${GAME_MODE_OLLAMA_UNIT:-ollama}"
DOWN_GUARD_UNIT="${GAME_MODE_DOWN_GUARD_UNIT:-${MAIN_AGENT_ID}-ollama-down-guard.timer}"

die() { echo "game-mode.sh: $2" >&2; exit "$1"; }

# ---- small JSON helpers (no jq dependency anywhere else in this fleet's store/ scripts) ----
json_str() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"; }

read_first_draft_enabled() {
  # Returns "true"/"false" via python so a missing/unparseable file reads as the SAME fail-open
  # default local-first-draft-check.sh's shell readers use (absence/unparseable = enabled).
  python3 -c '
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        d = json.load(fh)
    print("false" if d.get("enabled") is False else "true")
except Exception:
    print("true")
' "$FIRST_DRAFT_FLAG_FILE" 2>/dev/null
}

write_first_draft_enabled() {
  local enabled="$1" note="$2"
  mkdir -p "$STATE_DIR"
  python3 -c '
import json, sys
path, enabled, note = sys.argv[1], sys.argv[2] == "true", sys.argv[3]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump({"enabled": enabled, "note": note}, fh, indent=2)
    fh.write("\n")
import os
os.replace(tmp, path)
' "$FIRST_DRAFT_FLAG_FILE" "$enabled" "$note"
}

ollama_up() { curl -fsS -m 5 "$OLLAMA_HOST/api/tags" >/dev/null 2>&1; }

# Loaded-model names via Ollama's own /api/ps (same curl-the-HTTP-API style ollama-boot-restore.sh's
# ollama_up() already uses, rather than depending on the `ollama` CLI being on PATH for a
# non-interactive systemd/API caller).
loaded_models() {
  curl -fsS -m 5 "$OLLAMA_HOST/api/ps" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    for m in d.get("models", []):
        name = m.get("name") or m.get("model")
        if name:
            print(name)
except Exception:
    pass
' 2>/dev/null
}

# ---- status / measurement -------------------------------------------------------------------
measure_vram() {
  local smi
  smi="${GAME_MODE_NVIDIA_SMI_BIN:-}"
  if [ -z "$smi" ]; then
    if command -v nvidia-smi >/dev/null 2>&1; then
      smi="$(command -v nvidia-smi)"
    elif [ -x /usr/lib/wsl/lib/nvidia-smi ]; then
      smi=/usr/lib/wsl/lib/nvidia-smi
    fi
  fi
  if [ -z "$smi" ]; then
    echo '{"present":false}'
    return 0
  fi
  "$smi" --query-gpu=memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | head -1 | python3 -c '
import sys
line = sys.stdin.readline().strip()
import json
try:
    used, total = [int(x.strip()) for x in line.split(",")]
    print(json.dumps({"present": True, "usedMiB": used, "totalMiB": total}))
except Exception:
    print(json.dumps({"present": True, "error": "unparseable nvidia-smi output"}))
'
}

status_json() {
  local vram ollama_state models_json
  vram="$(measure_vram)"
  if ollama_up; then ollama_state=true; else ollama_state=false; fi
  models_json="$(loaded_models | python3 -c '
import json, sys
print(json.dumps([l.strip() for l in sys.stdin if l.strip()]))
')"
  python3 -c '
import json, sys
state_file, vram, ollama_up, models = sys.argv[1:5]
try:
    with open(state_file, encoding="utf-8") as fh:
        state = json.load(fh)
except Exception:
    state = {}
print(json.dumps({
    "active": state.get("active") is True,
    "setAt": state.get("setAt"),
    "by": state.get("by"),
    "reason": state.get("reason"),
    "errors": state.get("errors", []),
    # F-3: surface whether the last recorded transition finished or was left mid-run, so a status
    # read after a killed on/off reports what is actually known instead of staying silent on it.
    "inProgress": state.get("inProgress", False) is True,
    "action": state.get("action"),
    "measured": {
        "vram": json.loads(vram),
        "ollamaUp": ollama_up == "true",
        "loadedModels": json.loads(models),
    },
}))
' "$STATE_FILE" "$vram" "$ollama_state" "$models_json"
}

# ---- step runner: each step records {step, ok, detail}, failures never abort the remaining steps
STEPS_JSON='[]'
# F-3: set by game_mode_on/off before running steps, so run_step can persist incremental progress.
# Unset (the selftest's direct function-level calls, before game_mode_on/off ever runs) means "no
# incremental persistence" -- same as the old behavior.
GAME_MODE_RUN_CTX_ACTIVE=""
GAME_MODE_RUN_CTX_BY=""
GAME_MODE_RUN_CTX_REASON=""
GAME_MODE_RUN_CTX_PREV=""
GAME_MODE_RUN_CTX_ACTION=""
run_step() {
  local name="$1" cmd="$2" out rc
  out="$(eval "$cmd" 2>&1)"; rc=$?
  local ok; [ "$rc" -eq 0 ] && ok=true || ok=false
  STEPS_JSON="$(python3 -c '
import json, sys
steps = json.loads(sys.argv[1])
steps.append({"step": sys.argv[2], "ok": sys.argv[3] == "true", "detail": sys.argv[4][:500]})
print(json.dumps(steps))
' "$STEPS_JSON" "$name" "$ok" "$out")"
  if [ -n "$GAME_MODE_RUN_CTX_ACTION" ]; then
    write_state "$GAME_MODE_RUN_CTX_ACTIVE" "$GAME_MODE_RUN_CTX_BY" "$GAME_MODE_RUN_CTX_REASON" \
      "$GAME_MODE_RUN_CTX_PREV" true "$GAME_MODE_RUN_CTX_ACTION" >/dev/null
  fi
}

# ---- F-1: scoped kill of real local-llm.sh runs only (not a bare pgrep -f substring match) -------
LOCAL_LLM_SCRIPT_PATH="${GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE:-$INSTALL_DIR/store/local-llm.sh}"

# One pid per line: pgrep's substring candidates, narrowed to those whose /proc/<pid>/cmdline
# contains an argv entry that is EXACTLY $LOCAL_LLM_SCRIPT_PATH (NUL-separated, so "contains the
# substring local-llm.sh somewhere in a longer argument" never matches, and neither does matching
# only on argv[0], which is just the interpreter's own name). A pid whose /proc entry cannot be
# read (gone already, or no procfs) is treated as NOT a match -- fail closed, never kill blind.
real_local_llm_pids() {
  local candidates pid
  candidates="$(pgrep -f "local-llm\.sh" 2>/dev/null | grep -v "^$$\$")"
  for pid in $candidates; do
    if [ -r "/proc/$pid/cmdline" ] \
      && tr '\0' '\n' < "/proc/$pid/cmdline" 2>/dev/null | grep -qxF "$LOCAL_LLM_SCRIPT_PATH"; then
      echo "$pid"
    fi
  done
}

stop_inflight_calls_real() {
  local pids pid pids2=""
  pids="$(real_local_llm_pids)"
  if [ -n "$pids" ]; then
    kill -TERM $pids 2>/dev/null
    sleep 2
    for pid in $pids; do
      kill -0 "$pid" 2>/dev/null && pids2="$pids2 $pid"
    done
    [ -n "$pids2" ] && kill -KILL $pids2 2>/dev/null
  fi
  true
}

write_state() {
  # F-3: in_progress/action let a caller persist an intent BEFORE steps start and incremental
  # progress as each one completes, not only a single end-of-run snapshot.
  # F-4: this function's own exit status (mkdir/open/json failure) is the function's return value
  # (it is the status of the last command run) -- callers MUST check it, see game_mode_on/off.
  local active="$1" by="$2" reason="$3" prev="$4" in_progress="${5:-false}" action="${6:-}"
  mkdir -p "$STATE_DIR" || return 1
  python3 -c '
import json, sys, time
path, active, by, reason, prev, steps, in_progress, action = sys.argv[1:9]
tmp = path + ".tmp"
doc = {
    "active": active == "true",
    "setAt": int(time.time()),
    "by": by,
    "reason": reason,
    "action": action if action else None,
    "inProgress": in_progress == "true",
    "prevFirstDraftEnabled": None if prev == "" else (prev == "true"),
    "errors": [s for s in json.loads(steps) if not s.get("ok")],
    "steps": json.loads(steps),
}
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
import os
os.replace(tmp, path)
' "$STATE_FILE" "$active" "$by" "$reason" "$prev" "$STEPS_JSON" "$in_progress" "$action"
}

state_is_active() {
  # Reads the CURRENT on-disk state's "active" flag (not the live first-draft switch, which game
  # mode itself may have already flipped) -- used by F-2's double-ON/double-OFF guards.
  if [ ! -f "$STATE_FILE" ]; then
    echo "false"
    return 0
  fi
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    print("true" if d.get("active") is True else "false")
except Exception:
    print("false")
' "$STATE_FILE" 2>/dev/null
}

state_prev_first_draft() {
  # F-2: read back whatever prevFirstDraftEnabled is ALREADY stored (used when a second ON must
  # not recompute/overwrite it from the current, already-flipped switch value).
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    v = d.get("prevFirstDraftEnabled")
    print("true" if v is None or v else "false")
except Exception:
    print("true")
' "$STATE_FILE" 2>/dev/null
}

# ---- ON: free the GPU -------------------------------------------------------------------------
game_mode_on() {
  local by="${1:-unknown}" reason="${2:-}"
  local prev already_active
  already_active="$(state_is_active)"

  if [ "$already_active" = "true" ]; then
    # F-2: already ON -- keep whatever prevFirstDraftEnabled the FIRST activation stored. The live
    # switch file now holds game mode's OWN flip (false), not the real pre-game-mode value; reading
    # it again here would stomp the saved original with that flipped value.
    prev="$(state_prev_first_draft)"
  else
    prev="$(read_first_draft_enabled)"
  fi

  STEPS_JSON='[]'
  GAME_MODE_RUN_CTX_ACTIVE=true GAME_MODE_RUN_CTX_BY="$by" GAME_MODE_RUN_CTX_REASON="$reason" \
    GAME_MODE_RUN_CTX_PREV="$prev" GAME_MODE_RUN_CTX_ACTION=on
  # F-3: intent-first write, before any step runs, so a kill before step 1 still leaves a record.
  write_state true "$by" "$reason" "$prev" true on >/dev/null

  run_step "master_switch_off" "write_first_draft_enabled false '$(printf '%s' "game mode ON ($by): $reason" | sed "s/'/'\\\\''/g")'"

  local unload_cmd="${GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE:-}"
  if [ -z "$unload_cmd" ]; then
    unload_cmd='for m in $(loaded_models); do curl -fsS -m 10 -X POST "$OLLAMA_HOST/api/generate" -d "{\"model\":\"$m\",\"keep_alive\":0}" >/dev/null 2>&1 || echo "unload failed: $m"; done; true'
  fi
  run_step "unload_models" "$unload_cmd"

  local kill_cmd="${GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE:-stop_inflight_calls_real}"
  run_step "stop_inflight_calls" "$kill_cmd"

  local ollama_stop_cmd="${GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user stop $OLLAMA_UNIT}"
  run_step "stop_ollama_service" "$ollama_stop_cmd"

  # F-5: disable, not just stop -- a mere stop does not survive a reboot if the timer unit is
  # enabled, which could re-arm the down-guard (and its alert) while still "in game mode".
  local guard_stop_cmd="${GAME_MODE_GUARD_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user disable --now $DOWN_GUARD_UNIT}"
  run_step "pause_down_guard" "$guard_stop_cmd"

  GAME_MODE_RUN_CTX_ACTION=""
  write_state true "$by" "$reason" "$prev" false on
  local write_rc=$?
  if [ "$write_rc" -ne 0 ]; then
    # F-4: write_state's own failure (unwritable state dir) must not be invisible just because the
    # systemctl/kill/unload stubs above all happened to succeed.
    STEPS_JSON="$(python3 -c '
import json, sys
steps = json.loads(sys.argv[1])
steps.append({"step": "persist_state", "ok": False, "detail": "write_state exited " + sys.argv[2] + " (state dir unwritable?)"})
print(json.dumps(steps))
' "$STEPS_JSON" "$write_rc")"
  fi
  status_json
  echo "$STEPS_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if all(s["ok"] for s in d) else 1)'
}

# ---- OFF: restore ------------------------------------------------------------------------------
game_mode_off() {
  local by="${1:-unknown}"
  local was_active
  was_active="$(state_is_active)"

  if [ "$was_active" = "false" ]; then
    # F-2: OFF while already inactive is a true no-op -- no systemctl calls, no steps, no state
    # rewrite, exit 0. Re-running the restore steps here would be a lie (nothing was ON to
    # restore) and risks re-touching a switch a human changed independently after the last OFF.
    STEPS_JSON='[]'
    status_json
    return 0
  fi

  local prev
  prev="$(state_prev_first_draft)"

  STEPS_JSON='[]'
  GAME_MODE_RUN_CTX_ACTIVE=false GAME_MODE_RUN_CTX_BY="$by" GAME_MODE_RUN_CTX_REASON="" \
    GAME_MODE_RUN_CTX_PREV="" GAME_MODE_RUN_CTX_ACTION=off
  write_state false "$by" "" "" true off >/dev/null

  local ollama_start_cmd="${GAME_MODE_OLLAMA_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user start $OLLAMA_UNIT}"
  run_step "start_ollama_service" "$ollama_start_cmd"

  # F-5: mirror ON's disable --now with enable --now, so the timer is actually re-armed to survive
  # future reboots, not merely started for the current session.
  local guard_start_cmd="${GAME_MODE_GUARD_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user enable --now $DOWN_GUARD_UNIT}"
  run_step "resume_down_guard" "$guard_start_cmd"

  run_step "restore_master_switch" "write_first_draft_enabled $prev '$(printf '%s' "game mode OFF ($by): restored to pre-game-mode value" | sed "s/'/'\\\\''/g")'"

  GAME_MODE_RUN_CTX_ACTION=""
  write_state false "$by" "" "" false off
  local write_rc=$?
  if [ "$write_rc" -ne 0 ]; then
    STEPS_JSON="$(python3 -c '
import json, sys
steps = json.loads(sys.argv[1])
steps.append({"step": "persist_state", "ok": False, "detail": "write_state exited " + sys.argv[2] + " (state dir unwritable?)"})
print(json.dumps(steps))
' "$STEPS_JSON" "$write_rc")"
  fi
  status_json
  echo "$STEPS_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if all(s["ok"] for s in d) else 1)'
}

# ================================================================================================
if [ "${1:-}" = "--selftest" ]; then
  fail=0
  ok() { echo "  ok   $1"; }
  no() { echo "  FAIL $1"; fail=1; }

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  export GAME_MODE_STATE_DIR="$tmp"
  export LOCAL_FIRST_DRAFT_FLAG_FILE="$tmp/local-first-draft.json"
  export MAIN_AGENT_ID="testagent"
  CALL_LOG="$tmp/calls.log"
  export SYSTEMCTL_BIN="$tmp/fake-systemctl.sh"
  cat > "$SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
exit 0
EOF
  chmod +x "$SYSTEMCTL_BIN"
  export GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE='echo "unload_models called" >> "'"$CALL_LOG"'"'
  export GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE='echo "kill_inflight called" >> "'"$CALL_LOG"'"'

  # 1. Pre-state: local-first-draft starts enabled (true).
  echo '{"enabled": true, "note": "pre-existing"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"

  : > "$CALL_LOG"
  out_on="$(bash "$0" on --by tester --reason "unit test" 2>&1)"; rc_on=$?
  [ "$rc_on" -eq 0 ] && ok "ON: all steps succeed, exit 0" || no "ON: expected exit 0, got $rc_on: $out_on"

  switch_after_on="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_after_on" | grep -q '"enabled": false' \
    && ok "ON: master switch flipped to false" \
    || no "ON: master switch not false: $switch_after_on"

  grep -q "systemctl --user stop ollama" "$CALL_LOG" && ok "ON: ollama.service stop called" \
    || no "ON: ollama.service stop not called"
  grep -q "systemctl --user disable --now testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "ON: down-guard timer DISABLED (not just stopped, F-5 reboot-safety), MAIN_AGENT_ID-prefixed" \
    || no "ON: down-guard timer disable --now not called with the right unit name"
  grep -q "unload_models called" "$CALL_LOG" && ok "ON: unload-models step ran" \
    || no "ON: unload-models step did not run"
  grep -q "kill_inflight called" "$CALL_LOG" && ok "ON: stop-inflight step ran" \
    || no "ON: stop-inflight step did not run"

  state_after_on="$(cat "$tmp/game-mode.json")"
  echo "$state_after_on" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["active"] is True and d["prevFirstDraftEnabled"] is True else 1)' \
    && ok "ON: state file active=true, prevFirstDraftEnabled=true (captured BEFORE the flip)" \
    || no "ON: state file wrong: $state_after_on"

  echo "$state_after_on" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["errors"] == [] else 1)' \
    && ok "ON: no errors recorded when every step succeeds" \
    || no "ON: unexpected errors: $state_after_on"

  # 2. status reflects active=true.
  status_out="$(bash "$0" status)"
  echo "$status_out" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["active"] is True else 1)' \
    && ok "status: reports active=true while ON" \
    || no "status: expected active=true, got: $status_out"

  # 3. OFF restores the switch to its PRE-game-mode value (true), in the right order.
  : > "$CALL_LOG"
  out_off="$(bash "$0" off --by tester 2>&1)"; rc_off=$?
  [ "$rc_off" -eq 0 ] && ok "OFF: all steps succeed, exit 0" || no "OFF: expected exit 0, got $rc_off: $out_off"

  switch_after_off="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_after_off" | grep -q '"enabled": true' \
    && ok "OFF: master switch restored to true (its pre-game-mode value)" \
    || no "OFF: master switch not restored to true: $switch_after_off"

  order_ok=0
  if grep -n "systemctl --user start ollama$" "$CALL_LOG" >/dev/null && grep -n "systemctl --user enable --now testagent-ollama-down-guard.timer" "$CALL_LOG" >/dev/null; then
    ollama_line="$(grep -n "systemctl --user start ollama$" "$CALL_LOG" | head -1 | cut -d: -f1)"
    guard_line="$(grep -n "systemctl --user enable --now testagent-ollama-down-guard.timer" "$CALL_LOG" | head -1 | cut -d: -f1)"
    [ "$ollama_line" -lt "$guard_line" ] && order_ok=1
  fi
  [ "$order_ok" -eq 1 ] && ok "OFF: ollama.service started BEFORE the down-guard timer (card's own stated order)" \
    || no "OFF: expected ollama start before guard-timer start: $(cat "$CALL_LOG")"

  state_after_off="$(cat "$tmp/game-mode.json")"
  echo "$state_after_off" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d["active"] is False else 1)' \
    && ok "OFF: state file active=false" \
    || no "OFF: state file still active: $state_after_off"

  # 4. Regression pin: OFF must restore to whatever the switch was BEFORE game mode, not always
  #    true -- test with local-first-draft already OFF for an unrelated reason before game mode.
  echo '{"enabled": false, "note": "Peti turned this off separately, unrelated to gaming"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "round2" >/dev/null 2>&1
  bash "$0" off --by tester >/dev/null 2>&1
  switch_final="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_final" | grep -q '"enabled": false' \
    && ok "OFF restores to false when that was the PRE-game-mode value (not hardcoded true)" \
    || no "OFF should have restored to false (the real pre-game-mode value), got: $switch_final"

  # 5. A failing step is recorded but does not prevent the other steps from running, and the
  #    overall exit code reflects the failure (rule 12: a speaking error, not a silent partial).
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  cat > "$SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
if [ "\$2" = "stop" ] && [ "\$3" = "ollama" ]; then exit 1; fi
exit 0
EOF
  : > "$CALL_LOG"
  out_partial="$(bash "$0" on --by tester --reason "forced failure" 2>&1)"; rc_partial=$?
  [ "$rc_partial" -ne 0 ] && ok "ON: a failing step makes the overall exit code non-zero" \
    || no "ON: expected non-zero exit when a step fails, got 0"
  grep -q "systemctl --user disable --now testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "ON: later steps still run after an earlier step fails (down-guard disable still attempted)" \
    || no "ON: later steps were skipped after an earlier failure"
  state_partial="$(cat "$tmp/game-mode.json")"
  echo "$state_partial" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if len(d["errors"]) == 1 and d["errors"][0]["step"] == "stop_ollama_service" else 1)' \
    && ok "ON: the state file names exactly which step failed (speaking error, rule 12)" \
    || no "ON: expected exactly one named error for stop_ollama_service, got: $state_partial"

  # restore the always-ok systemctl stub for the remaining tests below.
  cat > "$SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
exit 0
EOF

  # 6. F-1: the real kill selector targets only a process whose /proc/<pid>/cmdline has an argv
  #    entry EXACTLY equal to local-llm.sh's absolute path -- a decoy that merely mentions the
  #    string in an unrelated argument (the old pgrep -f substring bug) must survive.
  # Note: `bash -c 'sleep 300' "$path"` does NOT keep "$path" in /proc/<pid>/cmdline -- bash
  # execs the lone simple command directly, replacing its own argv, so the injected $0 is lost.
  # A FIFO + `cat <path>` keeps the path as a REAL, literal argv entry (cat blocks on read with
  # nothing written, near-zero CPU) while still being a genuine, independently-killable process.
  real_llm_path="$tmp/local-llm.sh"
  mkfifo "$real_llm_path"
  cat "$real_llm_path" >/dev/null 2>&1 &
  real_pid=$!
  decoy_path="$tmp/decoy-mentions-local-llm.sh-in-an-unrelated-arg"
  mkfifo "$decoy_path"
  cat "$decoy_path" >/dev/null 2>&1 &
  decoy_pid=$!
  sleep 0.3
  export GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE="$real_llm_path"
  LOCAL_LLM_SCRIPT_PATH="$real_llm_path"
  unset GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "f1 test" >/dev/null 2>&1
  if kill -0 "$real_pid" 2>/dev/null; then
    no "F-1: the real local-llm.sh process should have been signaled/killed"
    kill -KILL "$real_pid" 2>/dev/null
  else
    ok "F-1: the real local-llm.sh process was signaled and is gone"
  fi
  if kill -0 "$decoy_pid" 2>/dev/null; then
    ok "F-1: a decoy process (substring-only match) was left alone, not killed"
    kill -KILL "$decoy_pid" 2>/dev/null
  else
    no "F-1: the decoy process was killed -- unscoped substring-match regression"
  fi
  unset GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE
  export GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE='echo "kill_inflight called" >> "'"$CALL_LOG"'"'

  # 7. F-2: a second ON while already active must not stomp the prevFirstDraftEnabled saved by the
  #    FIRST activation (it would otherwise save the CURRENT, already-flipped value instead).
  echo '{"enabled": true, "note": "pre-existing f2"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  bash "$0" on --by tester --reason "f2 first on" >/dev/null 2>&1
  bash "$0" on --by tester --reason "f2 second on (already active)" >/dev/null 2>&1
  bash "$0" off --by tester >/dev/null 2>&1
  switch_f2="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_f2" | grep -q '"enabled": true' \
    && ok "F-2: double-ON then OFF restores the value from BEFORE the FIRST on (true), not the second" \
    || no "F-2: double-ON corrupted the saved pre-game-mode value, got: $switch_f2"

  # 8. F-2: OFF while already inactive is a true no-op -- no systemctl calls, no state/switch touch.
  : > "$CALL_LOG"
  out_noop="$(bash "$0" off --by tester 2>&1)"; rc_noop=$?
  [ "$rc_noop" -eq 0 ] && ok "F-2: OFF while already inactive exits 0" \
    || no "F-2: OFF while already inactive should exit 0, got $rc_noop"
  [ -s "$CALL_LOG" ] \
    && no "F-2: OFF while already inactive should not call systemctl at all, log: $(cat "$CALL_LOG")" \
    || ok "F-2: OFF while already inactive made no systemctl calls"
  switch_after_noop="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_after_noop" | grep -q '"enabled": true' \
    && ok "F-2: OFF while already inactive did not touch the master switch" \
    || no "F-2: OFF while already inactive touched the switch: $switch_after_noop"

  # 9. F-3: state is persisted incrementally (after EVERY step), not only once at the end -- proven
  #    by snapshotting the state file from INSIDE a later step and checking it already lists the
  #    earlier, already-completed steps with inProgress=true.
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  export GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE="cp '$tmp/game-mode.json' '$tmp/f3-mid-run-snapshot.json' 2>/dev/null; true"
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "f3 test" >/dev/null 2>&1
  unset GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE
  if [ -f "$tmp/f3-mid-run-snapshot.json" ]; then
    python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
names = [s["step"] for s in d["steps"]]
ok = names == ["master_switch_off", "unload_models", "stop_inflight_calls"] and d.get("inProgress") is True and d.get("active") is True
sys.exit(0 if ok else 1)
' "$tmp/f3-mid-run-snapshot.json" \
      && ok "F-3: mid-run snapshot already shows the steps completed so far, inProgress=true" \
      || no "F-3: mid-run snapshot wrong: $(cat "$tmp/f3-mid-run-snapshot.json" 2>/dev/null)"
  else
    no "F-3: mid-run snapshot file was not created -- the overridden step did not run or incremental persistence is missing"
  fi

  # 10. F-4: an unwritable state dir makes the WHOLE run fail (non-zero exit), never a false
  #     success just because the systemctl/kill/unload stubs all happened to succeed.
  f4_dir="$tmp/f4-unwritable"
  mkdir -p "$f4_dir"
  chmod 555 "$f4_dir"
  (
    export GAME_MODE_STATE_DIR="$f4_dir"
    export LOCAL_FIRST_DRAFT_FLAG_FILE="$tmp/f4-switch.json"
    echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
    bash "$0" on --by tester --reason "f4 test" >/dev/null 2>&1
    echo "rc=$?"
  ) > "$tmp/f4-result.txt"
  chmod 755 "$f4_dir" 2>/dev/null
  grep -q "^rc=0$" "$tmp/f4-result.txt" \
    && no "F-4: expected a non-zero exit with an unwritable state dir, got: $(cat "$tmp/f4-result.txt")" \
    || ok "F-4: unwritable STATE_DIR makes the overall run fail (non-zero exit), not a false success"

  # 11. LOW: unload-models targets the ACTUAL loaded models by name (not merely "some command
  #     ran") -- served by a tiny local HTTP stand-in for Ollama's /api/ps and /api/generate.
  unload_test_dir="$tmp/unload-test"
  mkdir -p "$unload_test_dir"
  cat > "$unload_test_dir/fake_ollama.py" <<'PYEOF'
import http.server, json, sys

log_path, port = sys.argv[1], int(sys.argv[2])

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/api/tags":
            self._json(200, {})
        elif self.path == "/api/ps":
            self._json(200, {"models": [{"name": "llama3:8b"}, {"name": "qwen2:7b"}]})
        else:
            self._json(404, {})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length).decode("utf-8", "replace")
        with open(log_path, "a") as fh:
            fh.write(self.path + " " + body + "\n")
        self._json(200, {})

http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PYEOF
  unload_log="$unload_test_dir/generate-calls.log"
  : > "$unload_log"
  unload_port=18734
  python3 "$unload_test_dir/fake_ollama.py" "$unload_log" "$unload_port" &
  fake_ollama_pid=$!
  sleep 0.3
  (
    export OLLAMA_HOST="http://127.0.0.1:$unload_port"
    unset GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE
    bash "$0" on --by tester --reason "unload target test" >/dev/null 2>&1
  )
  kill "$fake_ollama_pid" 2>/dev/null
  if grep -q '"model":"llama3:8b"' "$unload_log" 2>/dev/null && grep -q '"model":"qwen2:7b"' "$unload_log" 2>/dev/null; then
    ok "LOW: unload-models step targets the actual loaded models by name"
  else
    no "LOW: unload-models step did not target the real loaded model names: $(cat "$unload_log" 2>/dev/null)"
  fi

  if [ "$fail" -eq 0 ]; then echo "selftest: PASS"; else echo "selftest: FAIL"; fi
  exit "$fail"
fi

case "${1:-}" in
  status)
    status_json
    ;;
  on)
    shift
    by="" reason=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --by) by="${2:-}"; shift 2 ;;
        --reason) reason="${2:-}"; shift 2 ;;
        *) die 2 "usage: game-mode.sh on [--by X] [--reason Y]" ;;
      esac
    done
    game_mode_on "$by" "$reason"
    ;;
  off)
    shift
    by=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --by) by="${2:-}"; shift 2 ;;
        *) die 2 "usage: game-mode.sh off [--by X]" ;;
      esac
    done
    game_mode_off "$by"
    ;;
  *)
    die 2 "usage: game-mode.sh status | on [--by X] [--reason Y] | off [--by X] | --selftest"
    ;;
esac
