#!/bin/bash
# --selftest (card 77f70f8f, CYBERSEC NO-GO 40342 F-2): a scratch-HOME, stubbed-systemd,
# stubbed-pidof run proving the down-guard timer is skipped while game mode is ON, and enabled
# normally otherwise -- the "simulated reboot that runs the installer" MikroB asked for. Placed
# before the real script's `set -euo pipefail` so it can report its own pass/fail and exit,
# never falling through into a real-host run.
if [ "${1:-}" = "--selftest" ]; then
  set -u
  fail=0
  ok() { echo "  ok   $1"; }
  no() { echo "  FAIL $1"; fail=1; }

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  FAKE_BIN="$tmp/fake-bin"
  mkdir -p "$FAKE_BIN"
  CALL_LOG="$tmp/calls.log"
  cat > "$FAKE_BIN/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$CALL_LOG"
exit 0
EOF
  chmod +x "$FAKE_BIN/systemctl"
  # pidof systemd gates the whole enable block (real-host safety: do nothing on a headless box
  # with no user systemd yet) -- stub it so the selftest exercises that block deterministically,
  # independent of whether THIS host happens to run systemd as pid 1.
  cat > "$FAKE_BIN/pidof" <<'EOF'
#!/usr/bin/env bash
[ "$1" = "systemd" ] && exit 0
exit 1
EOF
  chmod +x "$FAKE_BIN/pidof"
  export PATH="$FAKE_BIN:$PATH"
  export SYSTEMCTL_BIN="$FAKE_BIN/systemctl"
  export MAIN_AGENT_ID="testagent"
  export GAME_MODE_STATE_DIR="$tmp/store"
  mkdir -p "$GAME_MODE_STATE_DIR"

  # 1. Game mode OFF (no state file at all, the common case): the down-guard timer is enabled
  #    normally, same as every other guard timer.
  rm -f "$GAME_MODE_STATE_DIR/game-mode.json"
  : > "$CALL_LOG"
  bash "$0" >/dev/null 2>&1
  grep -q "enable --now testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "no game-mode state: down-guard timer enabled normally" \
    || no "no game-mode state: down-guard timer should have been enabled: $(cat "$CALL_LOG")"

  # 2. Game mode ON (simulated reboot: a fresh install/startup pass runs while active=true) --
  #    the down-guard timer must be SKIPPED, not re-enabled, undoing game-mode.sh's own disable.
  echo '{"active": true, "setAt": 1, "by": "tester", "reason": "gaming", "inProgress": false, "action": "on"}' \
    > "$GAME_MODE_STATE_DIR/game-mode.json"
  : > "$CALL_LOG"
  out="$(bash "$0" 2>&1)"
  if grep -q "enable --now testagent-ollama-down-guard.timer" "$CALL_LOG"; then
    no "game mode ON (simulated reboot/update pass): down-guard timer was RE-ENABLED (CYBERSEC NO-GO 40342 F-2 regression): $(cat "$CALL_LOG")"
  else
    ok "game mode ON (simulated reboot/update pass): down-guard timer left disabled"
  fi
  printf '%s' "$out" | grep -q "left disabled -- game mode is ON" \
    && ok "game mode ON: the skip is reported, not silent" \
    || no "game mode ON: expected a message naming the skip, got: $out"
  # Every OTHER guard timer must still be enabled -- this is a ONE-unit exception, not a
  # blanket "do nothing while gaming".
  grep -q "enable --now testagent-channel-watchdog.timer" "$CALL_LOG" \
    && ok "game mode ON: sibling guard timers (e.g. channel-watchdog) still enabled normally" \
    || no "game mode ON: sibling guard timers were skipped too, not just the down-guard: $(cat "$CALL_LOG")"

  # 3. Game mode OFF again (active:false, as game-mode.sh's OFF leaves it): back to normal.
  echo '{"active": false, "setAt": 2, "by": "tester", "inProgress": false, "action": "off"}' \
    > "$GAME_MODE_STATE_DIR/game-mode.json"
  : > "$CALL_LOG"
  bash "$0" >/dev/null 2>&1
  grep -q "enable --now testagent-ollama-down-guard.timer" "$CALL_LOG" \
    && ok "game mode OFF again: down-guard timer enabled normally (not stuck skipped)" \
    || no "game mode OFF again: down-guard timer should have been enabled: $(cat "$CALL_LOG")"

  if [ "$fail" -eq 0 ]; then echo "selftest: PASS"; else echo "selftest: FAIL"; fi
  exit "$fail"
fi

# Install the independent resilience guard timers as systemd --user units.
#
# WHY: the dashboard has an in-process channel-monitor that respawns a wedged
# channels session, but it dies WITH the dashboard. These three timers are
# INDEPENDENT of the dashboard process, so a wedged/deaf/disk-full box still
# self-recovers. They exist as templates in scripts/systemd/ but were never
# installed on this host (only mikrob-dashboard-watchdog was). This script
# renders them with real host values and enables them. Idempotent: re-running
# just rewrites + re-enables.
#
#   mikrob-channel-watchdog  (5 min) : stale keepalive => respawn ONLY the
#                                      channels pane (never the fleet / WSL).
#   mikrob-stuck-modal-guard (1 min) : close a wedged /mcp modal that silently
#                                      swallows inbound Telegram.
#   mikrob-disk-space-guard  (1 min) : reap scratch + alert before root fs fills
#                                      (a full disk wedges the whole session).
#   mikrob-load-guard        (7 sec) : PSI/loadavg admission-brake tick (card
#                                      edd8b398) -- NOT dashboard-independence
#                                      motivated like the three above, just
#                                      needs a much faster cadence than a
#                                      heartbeat cron tick can give it.
#   mikrob-ollama-down-guard (5 min) : alert (direct Bot API) the moment the local-LLM
#                                      Ollama service goes down (card 3e094b1e audit
#                                      item 6) -- it used to silently sit down for
#                                      hours with only a quiet dashboard tile to show
#                                      for it.
#   mikrob-node-modules-integrity-guard (1 min) : spelling-independent write detector on the live
#                                      clone's node_modules (card ddea2bb5, f39ce778 decision
#                                      40112's "layer 2") -- alerts (inter-agent + direct Bot API)
#                                      on an unsanctioned change, never auto-repairs.
#   mikrob-build-freshness-guard (5 min) : alert (direct Bot API) when dist/ falls
#                                      behind a landed src/ change (card 77075367) --
#                                      a gated security fix sat inactive for ~1h with
#                                      nothing but a human's own live retest to catch it.
#                                      Never rebuilds or restarts anything itself; that
#                                      stays ./update.sh's confirmed gate.
#   mikrob-boot-reconcile    (5 min) : after a VM reboot, the role-agent tmux sessions do NOT
#                                      auto-start (nothing calls POST /api/agents/<agent>/start
#                                      for them) -- only mikrob-channels/mikrob-dashboard come
#                                      back via their own units. Card 43d98136: ~1.5h of a fully
#                                      stalled fleet (8 in_progress cards, nobody working them)
#                                      after a 2026-10-12 17:38 reboot. Starts (idempotent) any
#                                      agent with a real in_progress card or a waiting+REVIEW
#                                      card, and sends it a resume message naming the card id(s);
#                                      never starts a work-less agent (parking rule 7 intact).
#   gemini-day-draft-tick (5x/hour, randomized) : card 5cb861e6, Peti Telegram 12371 daytime
#                                      mode -- replaces a hand-created, non-version-controlled
#                                      transient timer (lost on every reboot) with the tested
#                                      store/gemini-day-draft-tick.sh. OnCalendar=*:00/12 (5 fixed
#                                      12-minute slots an hour) + RandomizedDelaySec scatters each
#                                      into a random point within its own slot -- "5 random
#                                      ticks/hour", the same shape the lost transient timer used.
#                                      Does not call Gemini directly: it asks store/vram-guard-
#                                      check.sh for the existing gpu-util-hold tier first, and only
#                                      on ADMIT triggers store/gemini-ghost-runner.sh --once (same
#                                      pipeline, same shared hourly budget, quota-bridge's own
#                                      Ghost-mode driver already uses).
#
# Surgical by design: recovery respawns only the affected component. Restarting
# the WSL VM is deliberately NOT done here -- it would SIGKILL all fleet agents
# + the dashboard, turning a one-session hiccup into a full outage.
set -euo pipefail

# Card 8ab5eef3: override point for selftests, same seam as store/ensure-umask-dropin.sh.
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"
STORE="$INSTALL_DIR/store"
# F-2 (card 77f70f8f, CYBERSEC NO-GO 40342): override point for the game-mode state dir (tests
# only; production reads $STORE, the same default game-mode.sh itself uses).
GAME_MODE_STATE_DIR="${GAME_MODE_STATE_DIR:-$STORE}"

# F-2 (CYBERSEC NO-GO 40342): while game mode is ON, game-mode.sh deliberately `disable`s the
# down-guard timer (so it never alerts about a REQUESTED Ollama stop). This install/startup
# script runs on every boot and every update pass (scripts/startup.sh, install-linux.sh) and used
# to unconditionally `enable --now` it again, undoing that disable the moment the user-manager
# next starts or an update runs -- exactly the "closed claim not true" gap CYBERSEC measured.
game_mode_is_active() {
  local f="$GAME_MODE_STATE_DIR/game-mode.json"
  if [ ! -f "$f" ]; then
    echo false
    return 0
  fi
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    print("true" if d.get("active") is True else "false")
except Exception:
    print("false")
' "$f" 2>/dev/null || echo false
}

# Prefer an already-exported MAIN_AGENT_ID (install-linux.sh passes it), else
# read it from .env, else the brand-unaware default.
MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)}"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"

PATH_ENV="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"
mkdir -p "$UNIT_DIR"

# ISSUE1895: the install zone, not a hardcoded Europe/Budapest -- same detection as install-linux.sh.
SYSTEM_TZ="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true)"
SYSTEM_TZ="${SYSTEM_TZ%$'\n'}"
if [ -n "$SYSTEM_TZ" ] && [ "$SYSTEM_TZ" != "Etc/UTC" ] && [ "$SYSTEM_TZ" != "UTC" ]; then
  TZ_LINE="Environment=TZ=$SYSTEM_TZ"
else
  TZ_LINE="# no explicit TZ detected; inheriting host default"
fi

# args: <name> <desc> <script> <output-mode: log|journal>
write_service() {
  local name="$1" desc="$2" script="$3" outmode="$4"
  local out
  if [ "$outmode" = "log" ]; then
    out="StandardOutput=append:$STORE/$name.log
StandardError=append:$STORE/$name.log"
  else
    out="StandardOutput=journal
StandardError=journal"
  fi
  cat > "$UNIT_DIR/${MAIN_AGENT_ID}-${name}.service" <<EOF
[Unit]
Description=$desc
After=${MAIN_AGENT_ID}-channels.service ${MAIN_AGENT_ID}-dashboard.service

[Service]
Type=oneshot
ExecStart=$INSTALL_DIR/scripts/$script
Environment=PATH=$PATH_ENV
Environment=HOME=$HOME
$TZ_LINE
$out
EOF
}

# args: <name> <desc> <onboot-sec> <interval-sec>
write_timer() {
  local name="$1" desc="$2" onboot="$3" interval="$4"
  cat > "$UNIT_DIR/${MAIN_AGENT_ID}-${name}.timer" <<EOF
[Unit]
Description=$desc

[Timer]
OnBootSec=$onboot
OnUnitActiveSec=$interval
AccuracySec=15s
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# args: <name> <desc> <oncalendar> <randomized-delay-sec> -- sibling of write_timer above, for a
# unit that needs OnCalendar + RandomizedDelaySec (card 5cb861e6: "5 random ticks/hour") rather
# than OnBootSec/OnUnitActiveSec. Kept separate instead of widening write_timer's own signature,
# so every existing call site above stays untouched.
write_calendar_timer() {
  local name="$1" desc="$2" oncalendar="$3" randomdelay="$4"
  cat > "$UNIT_DIR/${MAIN_AGENT_ID}-${name}.timer" <<EOF
[Unit]
Description=$desc

[Timer]
OnCalendar=$oncalendar
RandomizedDelaySec=$randomdelay
AccuracySec=15s
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

write_service channel-watchdog  "MikroB channels watchdog (independent net for a wedged channels session)" channel-watchdog.sh  log
write_timer   channel-watchdog  "Run the MikroB channels watchdog every 5 minutes"                            2min 5min

write_service stuck-modal-guard "MikroB stuck-modal guard (close a wedged /mcp modal in the channels session)" stuck-modal-guard.sh journal
write_timer   stuck-modal-guard "Run the MikroB stuck-modal guard every minute"                                150s 60s

write_service disk-space-guard  "MikroB disk-space guard (reap scratch + alert before root fs fills)"          disk-space-guard.sh  journal
write_timer   disk-space-guard  "Run the MikroB disk-space guard every minute"                                 90s  60s

write_service token-health-guard "MikroB bot-token health guard (getMe probe -> alert on a revoked/expired token)" token-health-guard.sh log
write_timer   token-health-guard "Run the MikroB bot-token health guard every 15 minutes"                          5min 15min

write_service ollama-down-guard "MikroB Ollama-down guard (local-LLM up/down probe -> alert on outage)" ollama-down-guard.sh journal
write_timer   ollama-down-guard "Run the MikroB Ollama-down guard every 5 minutes"                                 90s  5min

write_service build-freshness-guard "MikroB build-freshness guard (dist/ vs landed src/ -> alert on stale build)" build-freshness-guard.sh journal
write_timer   build-freshness-guard "Run the MikroB build-freshness guard every 5 minutes"                                     90s  5min

# Card ddea2bb5 (f39ce778 decision 40112, "layer 2"): spelling-independent, so the cadence just
# needs to beat how long an interrupted npm ci leaves node_modules half-wiped before anyone
# notices -- 60s matches disk-space-guard's own cadence for the same reason (a wedge that matters
# in minutes, not hours).
write_service node-modules-integrity-guard "MikroB node_modules integrity guard (spelling-independent write detector on the live clone)" node-modules-integrity-guard.sh journal
write_timer   node-modules-integrity-guard "Run the MikroB node_modules integrity guard every minute"                                     90s  60s

# Card edd8b398 (load-brake phase 19f3bbb5, Feladat 1's systemd wiring): a load spike needs a much
# faster cadence than the other guards above, so it gets its own tighter timer. The script lives in
# store/ (with the rest of the load-guard family), not scripts/ like the others -- write_service
# hardcodes an scripts/$script ExecStart, so the "../store/..." relative hop reaches it without
# changing that shared helper's assumption for every other entry in this file. journal, not log
# mode: the script does its own selective append to store/load-guard.log (only on a state CHANGE,
# card's own request), so mirroring every 7s tick's stdout into a second file would defeat that.
write_service load-guard "MikroB load-guard tick (PSI/loadavg admission-brake state machine)" "../store/load-guard-daemon.sh --cgroup --sigstop --bookkeeping" journal
write_timer   load-guard "Run the MikroB load-guard tick every 7 seconds"                      15s  7s

# Card 43d98136: lives in store/ (kanban/agents wiring, not a system probe), same "../store/..."
# hop as load-guard above -- write_service hardcodes an scripts/$script ExecStart.
write_service boot-reconcile "MikroB agent boot-reconcile (restart role-agents with real work after a VM reboot)" "../store/agent-boot-reconcile.sh" log
write_timer   boot-reconcile "Run the MikroB agent boot-reconcile 90s after boot, then every 5 minutes as a backstop" 90s 5min

# Card 5cb861e6 (daytime-mode phase c7abdf57): same "../store/..." hop as load-guard/boot-reconcile
# above (the script lives in store/, not scripts/). OnCalendar=*:00/12 fires at :00/:12/:24/:36/:48
# (5 fixed slots an hour); RandomizedDelaySec=660 (11 min) scatters each into a random point within
# its own 12-minute slot, so the 5 real ticks land at unpredictable minutes -- "5 random ticks/
# hour", matching the lost transient timer's own shape. The script itself decides GPU-admit vs
# GPU-hold per tick; this unit only supplies the schedule.
write_service gemini-day-draft-tick "MikroB Gemini daytime-mode tick (GPU-gated, 5 random ticks/hour)" "../store/gemini-day-draft-tick.sh" journal
write_calendar_timer gemini-day-draft-tick "Run the MikroB Gemini daytime-mode tick 5x/hour at a random minute" "*:00/12" 660

echo "Rendered guard-timer units for MAIN_AGENT_ID=$MAIN_AGENT_ID into $UNIT_DIR"

# Enable only if a working user systemd is present. During a fresh headless /
# WSL install systemctl --user may be unavailable; the unit files are already
# on disk, so startup.sh (which re-invokes this script) enables them once the
# user session exists. Never hard-fail the caller (install-linux.sh) over this.
if pidof systemd >/dev/null 2>&1 && "$SYSTEMCTL_BIN" --user status >/dev/null 2>&1; then
  "$SYSTEMCTL_BIN" --user daemon-reload || true
  GAME_MODE_ACTIVE="$(game_mode_is_active)"
  for t in channel-watchdog stuck-modal-guard disk-space-guard token-health-guard load-guard ollama-down-guard build-freshness-guard boot-reconcile; do
    if [ "$t" = "ollama-down-guard" ] && [ "$GAME_MODE_ACTIVE" = "true" ]; then
      echo "  ${MAIN_AGENT_ID}-ollama-down-guard.timer: left disabled -- game mode is ON (card 77f70f8f, CYBERSEC NO-GO 40342 F-2)"
      continue
    fi
    "$SYSTEMCTL_BIN" --user enable --now "${MAIN_AGENT_ID}-${t}.timer" || echo "  warn: could not enable ${MAIN_AGENT_ID}-${t}.timer"
  done
  # Card ddea2bb5, MikroB decision 40229: CYBERSEC's hard conditions HC-1 (no --max-time/
  # TimeoutStartSec, a wedged dashboard stalls the tick) and HC-2 (a dead timer goes unreported)
  # are not fixed yet. The unit still gets written every pass (so it's a one-flag flip once
  # HC-1/HC-2 land), but stays opt-in -- same shape as gemini-day-draft-tick below -- until Peti
  # explicitly turns it on.
  if [ "${NODE_MODULES_INTEGRITY_GUARD_ENABLE:-0}" = "1" ]; then
    "$SYSTEMCTL_BIN" --user enable --now "${MAIN_AGENT_ID}-node-modules-integrity-guard.timer" || echo "  warn: could not enable ${MAIN_AGENT_ID}-node-modules-integrity-guard.timer"
  else
    echo "  node-modules-integrity-guard.timer: rendered but NOT enabled (opt-in -- set NODE_MODULES_INTEGRITY_GUARD_ENABLE=1 to enable)"
  fi
  # Card 5cb861e6 Cybersec NO-GO (F1, comment 26900): the tick makes real Gemini calls, and a
  # 503-outage cap bug means this unit stays opt-in (off by default) until the fix is landed and
  # gated -- it must NOT auto-enable on every install/startup pass like the local-only guards above.
  if [ "${GEMINI_DAY_DRAFT_TICK_ENABLE:-0}" = "1" ]; then
    "$SYSTEMCTL_BIN" --user enable --now "${MAIN_AGENT_ID}-gemini-day-draft-tick.timer" || echo "  warn: could not enable ${MAIN_AGENT_ID}-gemini-day-draft-tick.timer"
  else
    echo "  gemini-day-draft-tick.timer: rendered but NOT enabled (opt-in -- set GEMINI_DAY_DRAFT_TICK_ENABLE=1 to enable)"
  fi
  echo "Enabled guard timers:"
  "$SYSTEMCTL_BIN" --user list-timers "${MAIN_AGENT_ID}-*" --all --no-pager || true
else
  echo "user systemd not available now -- units rendered; startup.sh will enable them on next start."
fi
