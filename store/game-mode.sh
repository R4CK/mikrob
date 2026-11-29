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
#   GAME_MODE_NVIDIA_SMI_BIN             path to nvidia-smi (status measurement only)
#   LOCAL_FIRST_DRAFT_FLAG_FILE           override for the master-switch file (tests only)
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
}

write_state() {
  local active="$1" by="$2" reason="$3" prev="$4"
  mkdir -p "$STATE_DIR"
  python3 -c '
import json, sys, time
path, active, by, reason, prev, steps = sys.argv[1:7]
tmp = path + ".tmp"
doc = {
    "active": active == "true",
    "setAt": int(time.time()),
    "by": by,
    "reason": reason,
    "prevFirstDraftEnabled": None if prev == "" else (prev == "true"),
    "errors": [s for s in json.loads(steps) if not s.get("ok")],
    "steps": json.loads(steps),
}
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
import os
os.replace(tmp, path)
' "$STATE_FILE" "$active" "$by" "$reason" "$prev" "$STEPS_JSON"
}

# ---- ON: free the GPU -------------------------------------------------------------------------
game_mode_on() {
  local by="${1:-unknown}" reason="${2:-}"
  local prev
  prev="$(read_first_draft_enabled)"

  STEPS_JSON='[]'

  run_step "master_switch_off" "write_first_draft_enabled false '$(printf '%s' "game mode ON ($by): $reason" | sed "s/'/'\\\\''/g")'"

  local unload_cmd="${GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE:-}"
  if [ -z "$unload_cmd" ]; then
    unload_cmd='for m in $(loaded_models); do curl -fsS -m 10 -X POST "$OLLAMA_HOST/api/generate" -d "{\"model\":\"$m\",\"keep_alive\":0}" >/dev/null 2>&1 || echo "unload failed: $m"; done; true'
  fi
  run_step "unload_models" "$unload_cmd"

  local kill_cmd="${GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE:-}"
  if [ -z "$kill_cmd" ]; then
    kill_cmd='pids=$(pgrep -f "local-llm\.sh" 2>/dev/null | grep -v "^$$\$"); if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null; sleep 2; pids2=$(pgrep -f "local-llm\.sh" 2>/dev/null | grep -v "^$$\$"); [ -n "$pids2" ] && kill -KILL $pids2 2>/dev/null; fi; true'
  fi
  run_step "stop_inflight_calls" "$kill_cmd"

  local ollama_stop_cmd="${GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user stop $OLLAMA_UNIT}"
  run_step "stop_ollama_service" "$ollama_stop_cmd"

  local guard_stop_cmd="${GAME_MODE_GUARD_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user stop $DOWN_GUARD_UNIT}"
  run_step "pause_down_guard" "$guard_stop_cmd"

  write_state true "$by" "$reason" "$prev"
  status_json
  echo "$STEPS_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if all(s["ok"] for s in d) else 1)'
}

# ---- OFF: restore ------------------------------------------------------------------------------
game_mode_off() {
  local by="${1:-unknown}"
  local prev=true
  if [ -f "$STATE_FILE" ]; then
    prev="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    v = d.get("prevFirstDraftEnabled")
    print("true" if v is None or v else "false")
except Exception:
    print("true")
' "$STATE_FILE" 2>/dev/null)"
  fi

  STEPS_JSON='[]'

  local ollama_start_cmd="${GAME_MODE_OLLAMA_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user start $OLLAMA_UNIT}"
  run_step "start_ollama_service" "$ollama_start_cmd"

  local guard_start_cmd="${GAME_MODE_GUARD_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user start $DOWN_GUARD_UNIT}"
  run_step "resume_down_guard" "$guard_start_cmd"

  run_step "restore_master_switch" "write_first_draft_enabled $prev '$(printf '%s' "game mode OFF ($by): restored to pre-game-mode value" | sed "s/'/'\\\\''/g")'"

  write_state false "$by" "" ""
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
  grep -q "systemctl --user stop testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "ON: down-guard timer stop called (MAIN_AGENT_ID-prefixed)" \
    || no "ON: down-guard timer stop not called with the right unit name"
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
  if grep -n "systemctl --user start ollama$" "$CALL_LOG" >/dev/null && grep -n "systemctl --user start testagent-ollama-down-guard.timer" "$CALL_LOG" >/dev/null; then
    ollama_line="$(grep -n "systemctl --user start ollama$" "$CALL_LOG" | head -1 | cut -d: -f1)"
    guard_line="$(grep -n "systemctl --user start testagent-ollama-down-guard.timer" "$CALL_LOG" | head -1 | cut -d: -f1)"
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
  grep -q "systemctl --user stop testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "ON: later steps still run after an earlier step fails (down-guard stop still attempted)" \
    || no "ON: later steps were skipped after an earlier failure"
  state_partial="$(cat "$tmp/game-mode.json")"
  echo "$state_partial" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if len(d["errors"]) == 1 and d["errors"][0]["step"] == "stop_ollama_service" else 1)' \
    && ok "ON: the state file names exactly which step failed (speaking error, rule 12)" \
    || no "ON: expected exactly one named error for stop_ollama_service, got: $state_partial"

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
