#!/usr/bin/env bash
# game-mode.sh -- "Jatek mod" one-click GPU free / restore (card 77f70f8f, Peti Telegram 14912/14914).
#
# Reproduces by SCRIPT what MikroB did by hand at 12:34 on 2026-11-29:
#   ON  (free the GPU): local-first-draft master switch OFF, every loaded Ollama model unloaded
#       (keep_alive 0), in-flight local-llm.sh calls stopped (SIGTERM then SIGKILL), ollama.service
#       DISABLED and stopped (not just stopped -- round 3, CYBERSEC NO-GO 40342 F-2: the shipped
#       unit is enabled by default and systemd restarts it on its own at the next user-manager
#       start otherwise), the ollama-down-guard timer DISABLED too (so it never alerts on a
#       REQUESTED stop, and does not get re-armed by a reboot either).
#   OFF (restore): reverse order -- ollama.service started and re-ENABLED (only if it was enabled
#       before game mode touched it), the down-guard timer re-enabled, the master switch restored
#       to whatever it was BEFORE game mode turned it off (not always "enabled:true" -- Peti may
#       have switched local-first off independently beforehand). An OFF killed mid-run is
#       RESUMABLE: a retry picks up the saved pre-game-mode values and finishes the restore
#       instead of being treated as already done (round 3, CYBERSEC NO-GO 40342 F-1).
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
#   GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE  absolute path local-llm.sh must appear as the
#                                              INTERPRETER'S SCRIPT ARGUMENT of, for the real kill
#                                              step (default: <install>/store/local-llm.sh; tests only)
#   GAME_MODE_NVIDIA_SMI_BIN             path to nvidia-smi (status measurement only)
#   LOCAL_FIRST_DRAFT_FLAG_FILE           override for the master-switch file (tests only)
#   GAME_MODE_OLLAMA_IS_ENABLED_CMD_OVERRIDE  stands in for `systemctl --user is-enabled $OLLAMA_UNIT`
#   GAME_MODE_LOCK_FILE                  override for the on/off mutual-exclusion lock (tests only)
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
#   F-5 reboot-while-ON (down-guard timer half): ON used to only `systemctl --user stop` the
#       down-guard timer, which does not survive a reboot the way `disable` does -- if the timer
#       unit is enabled, a reboot could re-arm it while still "in game mode". Fixed: ON now does
#       `disable --now`, OFF does `enable --now`, for the down-guard timer specifically
#       (game-mode.sh already owns this unit's lifecycle end to end, so this is the smaller, more
#       surgical fix vs. teaching the down-guard script itself to read game-mode's state file).
#       round 1's claim that "ollama.service itself needs no equivalent change ... it is never
#       `enable`d" was WRONG (CYBERSEC NO-GO 40342 F-2, see below) -- corrected in round 3.
#
# CYBERSEC NO-GO 40342 fix round 3 (card 77f70f8f, after QA PASS 40335 + CYBERSEC NO-GO 40342 on
# the round-2 sha db30fa72 -- F-1/F-2/F-4 and the down-guard-timer half of F-5 from round 2 held):
#   F-1 interrupted OFF unrecoverable (REGRESSION introduced by round 2's F-2 fix): OFF's intent
#       write set active=false AND prevFirstDraftEnabled=null BEFORE the restore steps ran, so a
#       killed OFF (the route's 60s timeout, a dashboard restart) left the state looking like a
#       CLEAN, completed off -- round 2's new no-op guard ("already inactive -> nothing to do")
#       then swallowed every retry, leaving the local-first-draft switch stuck at false forever
#       (recoverable only by a hand edit). Fixed: the intent write now carries the ALREADY
#       read-back prev/ollamaWasEnabled values, never "", so they survive a kill anywhere during
#       the run; the no-op guard now also checks `inProgress` (state_in_progress()) -- only a
#       CLEAN finish (active=false AND NOT inProgress) is a no-op, an interrupted OFF (active=
#       false but inProgress=true) is RESUMED instead, re-running the (idempotent) restore steps.
#   F-2 "ollama.service never needs disabling" was false: the shipped unit ships `enable`d
#       (WantedBy=default.target), so systemd restarts it on its own at the next user-manager
#       start regardless of what this script does -- and scripts/install-guard-timers.sh (run by
#       scripts/startup.sh and install-linux.sh on every boot/update pass) unconditionally
#       `enable --now`d the down-guard timer too, undoing ON's disable the moment an update ran
#       while still "in game mode". Fixed in TWO places: (a) here, ON now captures whether
#       ollama.service was enabled BEFORE touching it (ollama_is_enabled(), same
#       captured-once-on-first-activation pattern as prevFirstDraftEnabled) and does
#       `disable --now` instead of a bare `stop`; OFF re-`enable`s it ONLY if it was enabled
#       before (never force an enabled bit nobody asked for). (b) scripts/install-guard-timers.sh
#       now reads this script's own state file and skips re-enabling the down-guard timer while
#       active=true, so a boot/update pass during game mode does not undo ON's disable.
#   LOW-1 kill-selector scope: the round-2 "exact argv entry" match still matched the real path as
#       ANY argv entry (e.g. `tail -f <path>`, `python3 -c ... <path>`) -- narrowed to argv[0]
#       being the path itself, OR argv[0] a shell (bash/sh) with argv[1] the path (the two
#       realistic "this IS local-llm.sh running" shapes).
#   LOW-2/3: Telegram/dashboard replies now say so (not the clean-success text) when the script's
#       own exit code disagrees with an empty errors[] (the F-4 persist-failure shape) or when
#       inProgress is still true (src/game-mode.ts speakingMessage(), both callers share it); a
#       flock (GAME_MODE_LOCK_FILE) now serializes ON and OFF against EACH OTHER, not only against
#       themselves, closing an interleaving window a close-together ON+OFF pair could hit.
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
# L-3 (CYBERSEC NO-GO 40342): a flock around the whole on/off transition -- an ON and an OFF fired
# a second apart used to interleave their systemctl/kill/unload steps, so the state and the real
# service state could disagree on which one "won". Same lock file for on AND off (they must never
# run concurrently with each other either, not just with themselves).
LOCK_FILE="${GAME_MODE_LOCK_FILE:-$STATE_DIR/.game-mode.lock}"

die() { echo "game-mode.sh: $2" >&2; exit "$1"; }

# ---- F-2 (CYBERSEC NO-GO 40342): was ollama.service enabled (auto-starts at boot) before game
# mode touched it? Mirrors the existing read_first_draft_enabled()/write_first_draft_enabled()
# pair: captured once on the FIRST activation, consulted on OFF to decide whether to restore the
# enabled bit, never just assumed to be "always enabled" or "always disabled".
ollama_is_enabled() {
  local cmd="${GAME_MODE_OLLAMA_IS_ENABLED_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user is-enabled $OLLAMA_UNIT}"
  local out
  out="$(eval "$cmd" 2>/dev/null)"
  [ "$out" = "enabled" ] && echo true || echo false
}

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
GAME_MODE_RUN_CTX_OLLAMA_ENABLED=""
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
      "$GAME_MODE_RUN_CTX_PREV" true "$GAME_MODE_RUN_CTX_ACTION" "$GAME_MODE_RUN_CTX_OLLAMA_ENABLED" >/dev/null
  fi
}

# ---- F-1: scoped kill of real local-llm.sh runs only (not a bare pgrep -f substring match) -------
LOCAL_LLM_SCRIPT_PATH="${GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE:-$INSTALL_DIR/store/local-llm.sh}"

# One pid per line: pgrep's substring candidates, narrowed to those whose /proc/<pid>/cmdline
# NUL-separated argv is EITHER [script-path] alone (argv[0] IS the path -- an execve of the
# script directly, kernel reads the #! line) OR [shell, script-path, ...] (a shell invoked with
# the path as ITS script argument, e.g. `bash /path/local-llm.sh`). L-1 (CYBERSEC NO-GO 40342):
# matching the path as ANY argv entry (the GO 40028/round-2 shape) also hit `tail -f <path>` and
# `python3 -c ... <path>` -- a pager or editor sitting on the file, or an unrelated script that
# merely takes the path as a positional argument, both got SIGTERMed/SIGKILLed for no reason. The
# narrower match misses a run from inside an agent worktree (whose $HERE differs, so its own
# resolved path differs too) -- accepted: that process dies anyway once Ollama stops under it,
# same boundary cybersec measured and accepted (NO-GO 40342 L-1). A pid whose /proc entry cannot
# be read (gone already, or no procfs) is treated as NOT a match -- fail closed, never kill blind.
real_local_llm_pids() {
  local candidates pid argv0 argv1 argv0_base is_match
  candidates="$(pgrep -f "local-llm\.sh" 2>/dev/null | grep -v "^$$\$")"
  for pid in $candidates; do
    [ -r "/proc/$pid/cmdline" ] || continue
    argv0="$(tr '\0' '\n' < "/proc/$pid/cmdline" 2>/dev/null | sed -n '1p')"
    argv1="$(tr '\0' '\n' < "/proc/$pid/cmdline" 2>/dev/null | sed -n '2p')"
    argv0_base="$(_basename_sh "$argv0")"
    is_match=false
    if [ "$argv0" = "$LOCAL_LLM_SCRIPT_PATH" ]; then
      is_match=true
    elif { [ "$argv0_base" = "bash" ] || [ "$argv0_base" = "sh" ]; } && [ "$argv1" = "$LOCAL_LLM_SCRIPT_PATH" ]; then
      is_match=true
    fi
    [ "$is_match" = true ] && echo "$pid"
  done
}

_basename_sh() { printf '%s\n' "${1##*/}"; }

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
  # F-2 (CYBERSEC NO-GO 40342): ollama_enabled mirrors prev -- the ollama.service enabled-bit
  # captured BEFORE game mode touched it, so OFF can restore it instead of guessing.
  local active="$1" by="$2" reason="$3" prev="$4" in_progress="${5:-false}" action="${6:-}" ollama_enabled="${7:-}"
  mkdir -p "$STATE_DIR" || return 1
  python3 -c '
import json, sys, time
path, active, by, reason, prev, steps, in_progress, action, ollama_enabled = sys.argv[1:10]
tmp = path + ".tmp"
doc = {
    "active": active == "true",
    "setAt": int(time.time()),
    "by": by,
    "reason": reason,
    "action": action if action else None,
    "inProgress": in_progress == "true",
    "prevFirstDraftEnabled": None if prev == "" else (prev == "true"),
    "ollamaWasEnabled": None if ollama_enabled == "" else (ollama_enabled == "true"),
    "errors": [s for s in json.loads(steps) if not s.get("ok")],
    "steps": json.loads(steps),
}
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
import os
os.replace(tmp, path)
' "$STATE_FILE" "$active" "$by" "$reason" "$prev" "$STEPS_JSON" "$in_progress" "$action" "$ollama_enabled"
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

state_in_progress() {
  # F-1 (CYBERSEC NO-GO 40342): true only when the LAST recorded transition was left mid-run (a
  # kill, not a clean finish) -- used so a retried OFF can tell "already off, nothing to do"
  # apart from "OFF died partway through, resume it".
  if [ ! -f "$STATE_FILE" ]; then
    echo "false"
    return 0
  fi
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    print("true" if d.get("inProgress") is True else "false")
except Exception:
    print("false")
' "$STATE_FILE" 2>/dev/null
}

state_ollama_was_enabled() {
  # F-2: read back whatever ollamaWasEnabled is ALREADY stored (used on a second ON, and by OFF
  # to decide whether to re-enable ollama.service). Missing/unreadable defaults to true (the
  # shipped unit IS enabled by default -- see DECISIONS.md), matching read_first_draft_enabled()'s
  # own fail-open-to-the-common-case default.
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    v = d.get("ollamaWasEnabled")
    print("true" if v is None or v else "false")
except Exception:
    print("true")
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
game_mode_on_locked() {
  local by="${1:-unknown}" reason="${2:-}"
  local prev ollama_enabled already_active in_progress
  already_active="$(state_is_active)"
  in_progress="$(state_in_progress)"

  if [ "$already_active" = "true" ] || [ "$in_progress" = "true" ]; then
    # F-2/F-1 round 3 (CYBERSEC NO-GO 40413): keep whatever prevFirstDraftEnabled/ollamaWasEnabled
    # is ALREADY stored whenever the state isn't a clean "inactive, nothing in flight" -- that
    # covers a second ON while already ON (F-2) AND an ON issued after an OFF was killed mid-run
    # (inProgress=true, active=false): the live switch/unit at that point is OFF's own half-applied
    # restore, not the real pre-game-mode value, so re-reading it here would stomp the saved
    # original with that half-restored state and leave it unrecoverable after the next OFF.
    prev="$(state_prev_first_draft)"
    ollama_enabled="$(state_ollama_was_enabled)"
  else
    prev="$(read_first_draft_enabled)"
    ollama_enabled="$(ollama_is_enabled)"
  fi

  STEPS_JSON='[]'
  GAME_MODE_RUN_CTX_ACTIVE=true GAME_MODE_RUN_CTX_BY="$by" GAME_MODE_RUN_CTX_REASON="$reason" \
    GAME_MODE_RUN_CTX_PREV="$prev" GAME_MODE_RUN_CTX_ACTION=on \
    GAME_MODE_RUN_CTX_OLLAMA_ENABLED="$ollama_enabled"
  # F-3: intent-first write, before any step runs, so a kill before step 1 still leaves a record.
  write_state true "$by" "$reason" "$prev" true on "$ollama_enabled" >/dev/null

  run_step "master_switch_off" "write_first_draft_enabled false '$(printf '%s' "game mode ON ($by): $reason" | sed "s/'/'\\\\''/g")'"

  local unload_cmd="${GAME_MODE_UNLOAD_MODELS_CMD_OVERRIDE:-}"
  if [ -z "$unload_cmd" ]; then
    unload_cmd='for m in $(loaded_models); do curl -fsS -m 10 -X POST "$OLLAMA_HOST/api/generate" -d "{\"model\":\"$m\",\"keep_alive\":0}" >/dev/null 2>&1 || echo "unload failed: $m"; done; true'
  fi
  run_step "unload_models" "$unload_cmd"

  local kill_cmd="${GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE:-stop_inflight_calls_real}"
  run_step "stop_inflight_calls" "$kill_cmd"

  # F-2 (CYBERSEC NO-GO 40342): `stop` alone is not enough -- ollama.service ships `enable`d
  # (WantedBy=default.target), so systemd restarts it at the next user-manager start regardless
  # of this script. `disable --now` is the same surgical "combine stop+disable into the unit's
  # own lifecycle call" shape F-5 already used for the down-guard timer below. Disabling an
  # already-disabled unit is a systemd no-op, so this is safe even if ollama_enabled is false.
  local ollama_stop_cmd="${GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user disable --now $OLLAMA_UNIT}"
  run_step "disable_ollama_service" "$ollama_stop_cmd"

  # F-5: disable, not just stop -- a mere stop does not survive a reboot if the timer unit is
  # enabled, which could re-arm the down-guard (and its alert) while still "in game mode".
  local guard_stop_cmd="${GAME_MODE_GUARD_STOP_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user disable --now $DOWN_GUARD_UNIT}"
  run_step "pause_down_guard" "$guard_stop_cmd"

  GAME_MODE_RUN_CTX_ACTION=""
  write_state true "$by" "$reason" "$prev" false on "$ollama_enabled"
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

# L-3 (CYBERSEC NO-GO 40342): flock serializes ON/OFF against EACH OTHER too, not just against
# themselves -- an ON and an OFF fired a second apart used to interleave their systemctl/kill/
# unload steps (measured: final state said active=true while Ollama had been started then the
# guard timer disabled last, in an order neither "on" nor "off" alone would produce). `flock`'s
# own fd (200) is opened by the CALLER (status/on/off dispatch at the bottom of this file), not
# here, so the status read inside the locked function sees a state nothing else is mid-write on.
game_mode_on() {
  (
    flock -w 30 200 || die 1 "could not acquire the on/off lock within 30s (another on/off stuck?)"
    game_mode_on_locked "$@"
  ) 200>"$LOCK_FILE"
}

# ---- OFF: restore ------------------------------------------------------------------------------
game_mode_off_locked() {
  local by="${1:-unknown}"
  local was_active in_progress
  was_active="$(state_is_active)"
  in_progress="$(state_in_progress)"

  if [ "$was_active" = "false" ] && [ "$in_progress" != "true" ]; then
    # OFF while already inactive AND the last transition actually FINISHED is a true no-op -- no
    # systemctl calls, no steps, no state rewrite, exit 0. Re-running the restore steps here would
    # be a lie (nothing was ON to restore) and risks re-touching a switch a human changed
    # independently after the last OFF.
    # F-1 (CYBERSEC NO-GO 40342, regression vs the GO 40028 sha): "active=false" alone used to be
    # enough to call this a no-op, but the OFF intent write below sets active=false BEFORE the
    # restore steps run -- a KILLED off leaves exactly that shape, with the restore never having
    # happened, and the old no-op guard swallowed every retry silently (switch stuck at false
    # forever, recoverable only by hand-editing local-first-draft.json). inProgress=true is how a
    # killed-mid-run off is told apart from a clean, completed one; only the clean case no-ops.
    STEPS_JSON='[]'
    status_json
    return 0
  fi

  # Either currently ON (was_active=true, a fresh OFF request), or an INTERRUPTED off is being
  # RESUMED (was_active=false, in_progress=true) -- both cases read back whatever the FIRST on/off
  # attempt already stored, and re-running the restore steps is idempotent either way (systemctl
  # start/enable on an already-started/enabled unit is a no-op; write_first_draft_enabled just
  # rewrites the same value).
  local prev ollama_enabled
  prev="$(state_prev_first_draft)"
  ollama_enabled="$(state_ollama_was_enabled)"

  STEPS_JSON='[]'
  GAME_MODE_RUN_CTX_ACTIVE=false GAME_MODE_RUN_CTX_BY="$by" GAME_MODE_RUN_CTX_REASON="" \
    GAME_MODE_RUN_CTX_PREV="$prev" GAME_MODE_RUN_CTX_ACTION=off \
    GAME_MODE_RUN_CTX_OLLAMA_ENABLED="$ollama_enabled"
  # F-1 fix (the actual root cause): this intent write used to hardcode prev="" (and the
  # incremental per-step writes via GAME_MODE_RUN_CTX_PREV did too), wiping the real stored value
  # to null the MOMENT off started -- only the final, end-of-run write ever restored it, so
  # anything killed before the function's last line lost it for good. Both now carry the ALREADY
  # read-back "$prev"/"$ollama_enabled", so a kill anywhere during this run still leaves the
  # original values recoverable on disk for the resume path above.
  write_state false "$by" "" "$prev" true off "$ollama_enabled" >/dev/null

  local ollama_start_cmd="${GAME_MODE_OLLAMA_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user start $OLLAMA_UNIT}"
  run_step "start_ollama_service" "$ollama_start_cmd"

  # F-2 (CYBERSEC NO-GO 40342): re-enable ollama.service ONLY if it was enabled before game mode
  # touched it (captured in ollama_enabled on the first ON) -- a human who had it disabled for an
  # unrelated reason must get that back, not an enabled unit nobody asked for.
  if [ "$ollama_enabled" = "true" ]; then
    local ollama_enable_cmd="${GAME_MODE_OLLAMA_ENABLE_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user enable $OLLAMA_UNIT}"
    run_step "reenable_ollama_service" "$ollama_enable_cmd"
  fi

  # F-5: mirror ON's disable --now with enable --now, so the timer is actually re-armed to survive
  # future reboots, not merely started for the current session.
  local guard_start_cmd="${GAME_MODE_GUARD_START_CMD_OVERRIDE:-$SYSTEMCTL_BIN --user enable --now $DOWN_GUARD_UNIT}"
  run_step "resume_down_guard" "$guard_start_cmd"

  run_step "restore_master_switch" "write_first_draft_enabled $prev '$(printf '%s' "game mode OFF ($by): restored to pre-game-mode value" | sed "s/'/'\\\\''/g")'"

  GAME_MODE_RUN_CTX_ACTION=""
  write_state false "$by" "" "$prev" false off "$ollama_enabled"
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

# L-3: same flock pattern as ON (see game_mode_on's own comment above it).
game_mode_off() {
  (
    flock -w 30 200 || die 1 "could not acquire the on/off lock within 30s (another on/off stuck?)"
    game_mode_off_locked "$@"
  ) 200>"$LOCK_FILE"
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
  # is-enabled defaults to "enabled" -- matches the REAL shipped ollama.service default (F-2,
  # CYBERSEC NO-GO 40342), so the ordinary ON/OFF roundtrip below exercises the real-world case
  # (re-enable on OFF), not the edge case. FAKE_OLLAMA_ENABLED_STATE overrides it per-test.
  cat > "$SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
if [ "\$1" = "--user" ] && [ "\$2" = "is-enabled" ]; then
  echo "\${FAKE_OLLAMA_ENABLED_STATE:-enabled}"
fi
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

  grep -q "systemctl --user disable --now ollama" "$CALL_LOG" \
    && ok "ON: ollama.service DISABLED (not just stopped, F-2 reboot-safety, CYBERSEC NO-GO 40342), since it was enabled" \
    || no "ON: ollama.service disable --now not called: $(cat "$CALL_LOG")"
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

  grep -q "systemctl --user enable ollama$" "$CALL_LOG" \
    && ok "OFF: ollama.service RE-ENABLED (F-2, CYBERSEC NO-GO 40342) since it was enabled before game mode" \
    || no "OFF: expected a re-enable ollama call, got: $(cat "$CALL_LOG")"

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
if [ "\$1" = "--user" ] && [ "\$2" = "is-enabled" ]; then
  echo "\${FAKE_OLLAMA_ENABLED_STATE:-enabled}"
fi
if [ "\$2" = "disable" ] && [ "\$3" = "--now" ] && [ "\$4" = "ollama" ]; then exit 1; fi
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
  echo "$state_partial" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if len(d["errors"]) == 1 and d["errors"][0]["step"] == "disable_ollama_service" else 1)' \
    && ok "ON: the state file names exactly which step failed (speaking error, rule 12)" \
    || no "ON: expected exactly one named error for disable_ollama_service, got: $state_partial"

  # restore the always-ok systemctl stub for the remaining tests below.
  cat > "$SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
if [ "\$1" = "--user" ] && [ "\$2" = "is-enabled" ]; then
  echo "\${FAKE_OLLAMA_ENABLED_STATE:-enabled}"
fi
exit 0
EOF

  # 6. F-1: the real kill selector targets only a process whose /proc/<pid>/cmdline argv is
  #    EXACTLY [script-path] or [bash-or-sh, script-path] -- a decoy that merely mentions or
  #    carries the path as an unrelated argument (the old pgrep -f substring bug, AND L-1's
  #    narrower "any argv entry" bug, CYBERSEC NO-GO 40342) must survive.
  # Note: `bash -c 'sleep 300' "$path"` does NOT keep "$path" in /proc/<pid>/cmdline -- bash
  # execs the lone simple command directly, replacing its own argv, so the injected $0 is lost.
  # `bash <real script file that blocks on a FIFO>` gives a REAL, killable process whose argv is
  # exactly [bash, script-path] -- the realistic shape (`bash local-llm.sh` / `./local-llm.sh`).
  real_llm_path="$tmp/local-llm.sh"
  real_llm_block_fifo="$tmp/local-llm-block.fifo"
  mkfifo "$real_llm_block_fifo"
  printf '#!/usr/bin/env bash\ncat "%s" >/dev/null 2>&1\n' "$real_llm_block_fifo" > "$real_llm_path"
  chmod +x "$real_llm_path"
  bash "$real_llm_path" &
  real_pid=$!
  # L-1 decoy 1 (GO 40028 shape): a path that merely MENTIONS "local-llm.sh" in an unrelated arg.
  decoy_path="$tmp/decoy-mentions-local-llm.sh-in-an-unrelated-arg"
  mkfifo "$decoy_path"
  cat "$decoy_path" >/dev/null 2>&1 &
  decoy_pid=$!
  # L-1 decoy 2 (NO-GO 40342 shape): `tail -f <real path>` -- the EXACT real path as an argv
  # entry, but argv[0] is neither the path itself nor a shell wrapping it as a script argument.
  tail_decoy_fifo="$tmp/tail-decoy.fifo"
  mkfifo "$tail_decoy_fifo"
  tail -f "$real_llm_path" >/dev/null 2>&1 &
  tail_decoy_pid=$!
  # L-1 decoy 3 (NO-GO 40342 shape): `python3 -c ... <real path>` -- same idea, a program that
  # takes the path as a plain positional argument rather than executing it as a script.
  python3 -c '
import sys, time
while True:
    time.sleep(3600)
' "$real_llm_path" &
  python_decoy_pid=$!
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
    ok "F-1: the real local-llm.sh process (bash <path>) was signaled and is gone"
  fi
  if kill -0 "$decoy_pid" 2>/dev/null; then
    ok "F-1: a decoy process (substring-only match) was left alone, not killed"
    kill -KILL "$decoy_pid" 2>/dev/null
  else
    no "F-1: the decoy process was killed -- unscoped substring-match regression"
  fi
  if kill -0 "$tail_decoy_pid" 2>/dev/null; then
    ok "L-1: tail -f <real path> was left alone, not killed (CYBERSEC NO-GO 40342)"
    kill -KILL "$tail_decoy_pid" 2>/dev/null
  else
    no "L-1: tail -f <real path> was killed -- path-as-any-argv-entry regression"
  fi
  if kill -0 "$python_decoy_pid" 2>/dev/null; then
    ok "L-1: python3 -c ... <real path> was left alone, not killed (CYBERSEC NO-GO 40342)"
    kill -KILL "$python_decoy_pid" 2>/dev/null
  else
    no "L-1: python3 -c ... <real path> was killed -- path-as-any-argv-entry regression"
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
  # U1 (L-5 survived mutant, CYBERSEC NO-GO 40342): the unload body must carry keep_alive 0, not
  # just "a command ran" or "named the right model" -- a mutant changing 0 to 60 (or any nonzero)
  # would leave the model resident, defeating the whole point of the ON step.
  if grep -q '"keep_alive":0' "$unload_log" 2>/dev/null; then
    ok "U1: unload-models request body carries keep_alive:0 (not merely a POST to the right model)"
  else
    no "U1: unload-models request body did not carry keep_alive:0: $(cat "$unload_log" 2>/dev/null)"
  fi

  # 12. S4/S5 (L-5 survived mutants, CYBERSEC NO-GO 40342): the real kill selector must send
  #     SIGTERM first (not go straight to SIGKILL), AND escalate to SIGKILL after the grace
  #     period for a process that ignores TERM -- the incident this exists for ("calls that
  #     ignored SIGTERM") is exactly a process surviving the first signal.
  term_ignoring_fifo="$tmp/term-ignoring.fifo"
  mkfifo "$term_ignoring_fifo"
  # pgrep -f's own prefilter looks for the literal substring "local-llm.sh"; the path must
  # contain it even though this script otherwise stands in for a term-ignoring run.
  term_ignoring_path="$tmp/term-ignoring-local-llm.sh"
  cat > "$term_ignoring_path" <<'SCRIPTEOF'
#!/usr/bin/env bash
trap '' TERM
cat "TERM_IGNORING_FIFO_PLACEHOLDER" >/dev/null 2>&1
SCRIPTEOF
  sed -i "s#TERM_IGNORING_FIFO_PLACEHOLDER#$term_ignoring_fifo#" "$term_ignoring_path"
  chmod +x "$term_ignoring_path"
  bash "$term_ignoring_path" &
  term_ignoring_pid=$!
  sleep 0.3
  export GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE="$term_ignoring_path"
  unset GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  t0=$(date +%s)
  bash "$0" on --by tester --reason "sigkill fallback test" >/dev/null 2>&1
  t1=$(date +%s)
  if kill -0 "$term_ignoring_pid" 2>/dev/null; then
    no "S4/S5: a TERM-ignoring process should have been SIGKILLed after the grace period"
    kill -KILL "$term_ignoring_pid" 2>/dev/null
  else
    ok "S4/S5: a TERM-ignoring process was SIGKILLed after the grace period (ran for $((t1 - t0))s)"
  fi
  unset GAME_MODE_LOCAL_LLM_SCRIPT_PATH_OVERRIDE
  export GAME_MODE_KILL_INFLIGHT_CMD_OVERRIDE='echo "kill_inflight called" >> "'"$CALL_LOG"'"'

  # 13. F-1 (CYBERSEC NO-GO 40342, the round-3 regression this card exists to fix): a KILLED off
  #     must be RESUMABLE -- a retry of OFF after the kill must still restore the real
  #     pre-game-mode switch value, not leave it stuck at false forever.
  echo '{"enabled": true, "note": "f1-round3 pre-existing"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  export FAKE_OLLAMA_ENABLED_STATE=enabled
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "f1-round3 setup" >/dev/null 2>&1
  # A slow start_ollama_service step, SIGTERMed partway through OFF -- simulates the route's 60s
  # execFile timeout or a dashboard restart killing OFF mid-run.
  slow_off_marker="$tmp/f1-round3-off-started.marker"
  rm -f "$slow_off_marker"
  export GAME_MODE_OLLAMA_START_CMD_OVERRIDE="touch '$slow_off_marker'; sleep 5"
  bash "$0" off --by tester >"$tmp/f1-round3-off.out" 2>&1 &
  off_pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -f "$slow_off_marker" ] && break
    sleep 0.2
  done
  # game_mode_off() runs the actual work in a `( ... ) 200>"$LOCK_FILE"` SUBSHELL -- a genuinely
  # separate OS process, child of off_pid. TERMing off_pid alone only kills the WAITING PARENT;
  # the subshell (mid `sleep 5`) becomes an orphan and keeps running to completion in the
  # background, racing the rest of this test. Kill every descendant, not just the top pid.
  descendants="$(pgrep -P "$off_pid" 2>/dev/null)"
  [ -n "$descendants" ] && kill -TERM $descendants 2>/dev/null
  kill -TERM "$off_pid" 2>/dev/null
  wait "$off_pid" 2>/dev/null
  sleep 0.3
  descendants="$(pgrep -P "$off_pid" 2>/dev/null)"
  [ -n "$descendants" ] && kill -KILL $descendants 2>/dev/null
  unset GAME_MODE_OLLAMA_START_CMD_OVERRIDE
  killed_off_state="$(cat "$tmp/game-mode.json" 2>/dev/null)"
  echo "$killed_off_state" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("active") is False and d.get("inProgress") is True and d.get("action") == "off" else 1)' \
    && ok "F-1: a killed OFF leaves active=false, inProgress=true, action=off (visible partial state)" \
    || no "F-1: killed-OFF state wrong: $killed_off_state"
  : > "$CALL_LOG"
  out_retry_off="$(bash "$0" off --by tester 2>&1)"; rc_retry_off=$?
  [ "$rc_retry_off" -eq 0 ] && ok "F-1: retried OFF after a kill exits 0" \
    || no "F-1: retried OFF after a kill should exit 0, got $rc_retry_off: $out_retry_off"
  switch_after_retry_off="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$switch_after_retry_off" | grep -q '"enabled": true' \
    && ok "F-1: retried OFF restores the TRUE pre-game-mode switch value (not stuck at false)" \
    || no "F-1: retried OFF should have restored true, got: $switch_after_retry_off"
  grep -q "systemctl --user start ollama$" "$CALL_LOG" \
    && ok "F-1: retried OFF actually re-runs the restore steps (not a silent no-op)" \
    || no "F-1: retried OFF made no systemctl calls, treated the kill as a clean finish: $(cat "$CALL_LOG")"
  unset FAKE_OLLAMA_ENABLED_STATE

  # 14. F3c/F4b (L-5 survived mutants, CYBERSEC NO-GO 40342): OFF gets the SAME intent-record and
  #     unwritable-state-dir coverage ON already had -- nothing here is ON-only by accident.
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  bash "$0" on --by tester --reason "f3c setup" >/dev/null 2>&1
  export GAME_MODE_GUARD_START_CMD_OVERRIDE="cp '$tmp/game-mode.json' '$tmp/f3c-mid-run-snapshot.json' 2>/dev/null; $SYSTEMCTL_BIN --user enable --now testagent-ollama-down-guard.timer"
  bash "$0" off --by tester >/dev/null 2>&1
  unset GAME_MODE_GUARD_START_CMD_OVERRIDE
  if [ -f "$tmp/f3c-mid-run-snapshot.json" ]; then
    python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
names = [s["step"] for s in d["steps"]]
ok = names[:2] == ["start_ollama_service", "reenable_ollama_service"] and d.get("inProgress") is True and d.get("action") == "off" and d.get("active") is False
sys.exit(0 if ok else 1)
' "$tmp/f3c-mid-run-snapshot.json" \
      && ok "F3c: OFF's own mid-run snapshot shows steps-so-far with inProgress=true (not ON-only)" \
      || no "F3c: OFF mid-run snapshot wrong: $(cat "$tmp/f3c-mid-run-snapshot.json" 2>/dev/null)"
  else
    no "F3c: OFF mid-run snapshot file was not created"
  fi

  f4b_dir="$tmp/f4b-unwritable"
  mkdir -p "$f4b_dir"
  echo '{"enabled": true}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  bash "$0" on --by tester --reason "f4b setup" >/dev/null 2>&1
  chmod 555 "$f4b_dir"
  (
    export GAME_MODE_STATE_DIR="$f4b_dir"
    cp "$tmp/game-mode.json" "$f4b_dir/game-mode.json" 2>/dev/null || true
    bash "$0" off --by tester >/dev/null 2>&1
    echo "rc=$?"
  ) > "$tmp/f4b-result.txt" 2>&1
  chmod 755 "$f4b_dir" 2>/dev/null
  grep -q "^rc=0$" "$tmp/f4b-result.txt" \
    && no "F4b: expected a non-zero exit with an unwritable state dir on OFF, got: $(cat "$tmp/f4b-result.txt")" \
    || ok "F4b: unwritable STATE_DIR on OFF also fails the run (not an ON-only check)"

  # 15. L-3 (CYBERSEC NO-GO 40342): mutual exclusion -- an ON and an OFF fired close together
  #     must never interleave; the lock serializes them so one fully finishes before the other
  #     starts, instead of racing their systemctl/kill/unload steps against each other. ON's
  #     ollama-disable step touches a marker THEN sleeps 1s -- OFF is only fired once that marker
  #     exists, which guarantees ON's intent write has already landed (active=true) and ON is
  #     genuinely mid-run, not relying on a fixed sleep to win a race against process startup.
  echo '{"enabled": true, "note": "l3 pre-existing"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  bash "$0" off --by tester >/dev/null 2>&1 || true
  l3_marker="$tmp/l3-on-mid-run.marker"
  rm -f "$l3_marker"
  export GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE="touch '$l3_marker'; sleep 1; $SYSTEMCTL_BIN --user disable --now ollama"
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "l3 race a" >/dev/null 2>&1 &
  race_on_pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -f "$l3_marker" ] && break
    sleep 0.2
  done
  bash "$0" off --by tester >/dev/null 2>&1 &
  race_off_pid=$!
  wait "$race_on_pid"; rc_race_on=$?
  wait "$race_off_pid"; rc_race_off=$?
  unset GAME_MODE_OLLAMA_STOP_CMD_OVERRIDE
  # The lock's observable invariant: OFF was only FIRED once ON was confirmed mid-run (past its
  # intent write, sitting in a 1s sleep inside disable_ollama_service). With the lock held, OFF
  # cannot even START its own steps until ON's entire critical section -- INCLUDING that delayed
  # "disable --now ollama" call -- has finished, so ON's disable line must appear BEFORE OFF's
  # start line in the log. WITHOUT the lock, OFF runs unblocked and normally finishes (no sleep
  # of its own) before ON wakes up from its 1s sleep, so OFF's start line would land FIRST --
  # this is what actually distinguishes "serialized" from "not", not mere block-contiguity (two
  # non-overlapping runs look identical in a flat log regardless of which one the lock blocked).
  python3 -c '
import sys
lines = [l for l in open(sys.argv[1]).read().splitlines() if l.strip()]
on_disable_idx = next((i for i, l in enumerate(lines) if "disable --now ollama" in l), None)
off_start_idx = next((i for i, l in enumerate(lines) if l.rstrip().endswith("start ollama")), None)
sys.exit(0 if on_disable_idx is not None and off_start_idx is not None and on_disable_idx < off_start_idx else 1)
' "$CALL_LOG" \
    && ok "L-3: OFF did not start its own steps until ON's delayed, mid-sleep step finished (lock held)" \
    || no "L-3: OFF's start-ollama ran BEFORE ON's delayed disable-ollama -- lock did not serialize them: $(cat "$CALL_LOG")"
  [ "$rc_race_on" -eq 0 ] && [ "$rc_race_off" -eq 0 ] \
    && ok "L-3: both the racing ON and the racing OFF exited 0 (no lock-timeout, no crash)" \
    || no "L-3: racing on/off exit codes: on=$rc_race_on off=$rc_race_off"

  # 16. S2 (CYBERSEC NO-GO 40413, round 3's own regression): ON, then OFF killed mid-run BEFORE
  #     it restores anything (inProgress=true, active=false, switch/ollama still game-mode's OWN
  #     flip), then ON AGAIN -- the second ON must keep the FIRST activation's stored
  #     prev/ollamaWasEnabled (both true) instead of re-reading the live, half-restored switch/
  #     unit state (both false) and treating that as the real pre-game-mode value. A final OFF
  #     must then actually restore to true/enabled, not leave them stuck at false/disabled.
  echo '{"enabled": true, "note": "s2 pre-existing"}' > "$LOCAL_FIRST_DRAFT_FLAG_FILE"
  export FAKE_OLLAMA_ENABLED_STATE=enabled
  : > "$CALL_LOG"
  bash "$0" on --by tester --reason "s2 setup" >/dev/null 2>&1
  s2_marker="$tmp/s2-off-started.marker"
  rm -f "$s2_marker"
  export GAME_MODE_OLLAMA_START_CMD_OVERRIDE="touch '$s2_marker'; sleep 5"
  bash "$0" off --by tester >"$tmp/s2-off.out" 2>&1 &
  s2_off_pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -f "$s2_marker" ] && break
    sleep 0.2
  done
  s2_descendants="$(pgrep -P "$s2_off_pid" 2>/dev/null)"
  [ -n "$s2_descendants" ] && kill -TERM $s2_descendants 2>/dev/null
  kill -TERM "$s2_off_pid" 2>/dev/null
  wait "$s2_off_pid" 2>/dev/null
  sleep 0.3
  s2_descendants="$(pgrep -P "$s2_off_pid" 2>/dev/null)"
  [ -n "$s2_descendants" ] && kill -KILL $s2_descendants 2>/dev/null
  unset GAME_MODE_OLLAMA_START_CMD_OVERRIDE
  s2_killed_off_state="$(cat "$tmp/game-mode.json" 2>/dev/null)"
  echo "$s2_killed_off_state" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("active") is False and d.get("inProgress") is True else 1)' \
    && ok "S2 setup: killed OFF leaves active=false, inProgress=true (before ON #2)" \
    || no "S2 setup: killed-OFF state wrong: $s2_killed_off_state"
  bash "$0" on --by tester --reason "s2 retry on" >/dev/null 2>&1
  s2_after_on2_state="$(cat "$tmp/game-mode.json" 2>/dev/null)"
  echo "$s2_after_on2_state" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("prevFirstDraftEnabled") is True and d.get("ollamaWasEnabled") is True else 1)' \
    && ok "S2: ON after a killed OFF keeps the ORIGINAL prev/ollamaWasEnabled (true/true), does not recapture the half-restored live state" \
    || no "S2: ON after a killed OFF recaptured the wrong originals: $s2_after_on2_state"
  bash "$0" off --by tester >/dev/null 2>&1
  s2_final_switch="$(cat "$LOCAL_FIRST_DRAFT_FLAG_FILE")"
  echo "$s2_final_switch" | grep -q '"enabled": true' \
    && ok "S2: the final OFF restores the switch to true (not stuck at false forever)" \
    || no "S2: final OFF should have restored true, got: $s2_final_switch"
  grep -q -- "--user enable $OLLAMA_UNIT$" "$CALL_LOG" \
    && ok "S2: the final OFF re-enables ollama.service (not left disabled for good)" \
    || no "S2: final OFF never re-enabled ollama.service: $(cat "$CALL_LOG")"
  unset FAKE_OLLAMA_ENABLED_STATE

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
