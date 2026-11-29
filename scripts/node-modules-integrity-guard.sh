#!/bin/bash
# Spelling-independent write detector for the live clone's node_modules (card ddea2bb5,
# MikroB decision 40112 on f39ce778: "layer 2").
#
# WHY: npm-protect-guard.py (card 0e135261/f39ce778) is a regex over the Bash tool's command
# string. Three gate rounds (CYBERSEC 40090, 40091, 40108) each found a new spelling that got
# past it (bash -c with inner quotes, heredocs, bun, decoy cd chains) -- and it cannot see a
# write that never goes through the Bash tool at all. This guard does not care HOW the write
# happened: it watches the RESULT. The 2026-11-15 incident (pnpm through a worktree whose
# node_modules symlinks into the live clone, rewriting live .modules.yaml and breaking
# better-sqlite3) changed three independent things at once, any one of which this detects:
#   1. the top-level entry SET of node_modules (name + inode + mtime of every direct child)
#   2. the package-manager STATE FILE (.modules.yaml for pnpm, .package-lock.json for npm)
#   3. whether better-sqlite3 can still open a database at all (the literal incident symptom)
#
# GITHUB-FIRST NOTE: inotify-tools (inotifywait) would watch (1)/(2) more cheaply than polling,
# but it is not installed on this host and installing it is a root action (apt-get), which needs
# Peti's explicit approval per this agent's own infra-constraints (CLAUDE.md "Root-szintu...
# csak Peti jovahagyasaval"). A periodic snapshot needs no new package and matches every other
# guard already running on this host (scripts/disk-space-guard.sh, scripts/ollama-down-guard.sh,
# scripts/build-freshness-guard.sh) -- same alert_owner pattern, same cooldown-stamp convention,
# installed the same way via scripts/install-guard-timers.sh. If inotify-tools is ever approved
# and installed, this script's snapshot/compare core can be reused unchanged behind an
# inotifywait loop instead of a timer tick; that is a follow-up, not blocking this card.
#
# SANCTIONED PATH (requirement 3): a write is sanctioned when
# store/.node-modules-sanctioned-write exists and is no older than SANCTION_WINDOW_SEC. Two
# writers of that marker:
#   - update.sh touches it near its own top, unconditionally, on every run (covers its npm ci
#     calls without needing to track each call site inside that already-sensitive script).
#   - scripts/sanction-node-modules-write.sh, run deliberately before a one-off, explicit
#     `MARVEEN_ALLOW_NPM_WRITE=1 npm ci` in the main clone (npm-protect-guard.py's own escape
#     hatch covers the BLOCK decision; this marker is the separate, explicit "and I want the
#     write-detector to stay quiet about this one" step -- the two guards stay independent so a
#     fix to one is never a silent, unreviewed change to the other).
# A detected change with NO recent marker is unsanctioned: loud alert, no auto-repair.
#
# Test hooks (env, used only by scripts/__tests__/node-modules-integrity-guard.test.sh):
#   NMIG_NM_DIR            - node_modules directory to watch (default: INSTALL_DIR/node_modules)
#   NMIG_STATE_DIR         - baseline/cooldown/marker dir (default: INSTALL_DIR/store)
#   NMIG_SQLITE_OVERRIDE   - "0" or "1" to force the better-sqlite3 smoke result instead of running it
#   NMIG_SANCTION_WINDOW   - override SANCTION_WINDOW_SEC
#   NMIG_ALERT_DRYRUN      - if 1, print "ALERT_DRYRUN: <msg>" instead of curl/agent-msg.sh
#   NMIG_ALERT_COOLDOWN    - override ALERT_COOLDOWN (seconds)
#   NMIG_NODE_BIN          - node binary for the smoke test (default: node)

set -u

SANCTION_WINDOW_SEC="${NMIG_SANCTION_WINDOW:-1800}"   # 30 min -- generous enough for a slow npm ci
ALERT_COOLDOWN="${NMIG_ALERT_COOLDOWN:-3600}"           # at most one alert/hour while unresolved

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NM_DIR="${NMIG_NM_DIR:-$INSTALL_DIR/node_modules}"
STATE_DIR="${NMIG_STATE_DIR:-$INSTALL_DIR/store}"
BASELINE_FILE="$STATE_DIR/.node-modules-integrity-baseline"
MARKER_FILE="$STATE_DIR/.node-modules-sanctioned-write"
ALERT_STAMP="$STATE_DIR/.node-modules-integrity-alerted"
NODE_BIN="${NMIG_NODE_BIN:-node}"
LOG_TAG="node-modules-integrity-guard"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [$LOG_TAG] $*" || true; }

# Hash of "name inode mtime" for every DIRECT child of $NM_DIR, sorted so entry order never
# matters. Missing dir -> a stable sentinel (not an error -- an agent's own worktree may have no
# node_modules of its own yet, and this script's caller always points it at the shared one).
toplevel_hash() {
  if [ ! -d "$NM_DIR" ]; then echo "ABSENT"; return; fi
  find "$NM_DIR" -mindepth 1 -maxdepth 1 -printf '%f %i %T@\n' 2>/dev/null | sort | sha256sum | cut -d' ' -f1
}

# Hash of whichever package-manager state file exists (pnpm's .modules.yaml, else npm's
# .package-lock.json), or a stable sentinel if neither does.
state_file_hash() {
  local f
  for f in "$NM_DIR/.modules.yaml" "$NM_DIR/.package-lock.json"; do
    if [ -f "$f" ]; then sha256sum "$f" | cut -d' ' -f1; return; fi
  done
  echo "NONE"
}

# Echoes 1 (better-sqlite3 opens an in-memory DB fine) or 0 (it does not), or the test override.
# In-memory only -- never touches disk, never the live DB file.
sqlite_smoke() {
  if [ -n "${NMIG_SQLITE_OVERRIDE:-}" ]; then echo "$NMIG_SQLITE_OVERRIDE"; return; fi
  if "$NODE_BIN" -e "new (require('$NM_DIR/better-sqlite3'))(':memory:').prepare('SELECT 1').get()" >/dev/null 2>&1; then
    echo 1
  else
    echo 0
  fi
}

marker_is_fresh() {
  [ -f "$MARKER_FILE" ] || return 1
  local marker_ts now
  marker_ts="$(stat -c %Y "$MARKER_FILE" 2>/dev/null || echo 0)"
  now="$(date +%s)"
  [ $(( now - marker_ts )) -le "$SANCTION_WINDOW_SEC" ]
}

write_baseline() {
  printf '%s %s %s\n' "$1" "$2" "$3" > "$BASELINE_FILE" 2>/dev/null || true
}

# Two alerts: inter-agent to MikroB (scripts/agent-msg.sh, checked delivery + retry), and direct
# Telegram to the owner (mirrors disk-space-guard.sh/ollama-down-guard.sh -- never depends on the
# in-session MCP plugin being alive, since an incident class that corrupts the live install's own
# dependencies is exactly the kind of thing that could coincide with other host trouble).
alert_mikrob() {
  local msg="$1"
  if [ "${NMIG_ALERT_DRYRUN:-}" = "1" ]; then echo "ALERT_DRYRUN(mikrob): $msg"; return 0; fi
  bash "$INSTALL_DIR/scripts/agent-msg.sh" --priority high node-modules-integrity-guard mikrob "$msg" >/dev/null 2>&1
}

alert_owner_telegram() {
  local msg="$1" token chat
  if [ "${NMIG_ALERT_DRYRUN:-}" = "1" ]; then echo "ALERT_DRYRUN(telegram): $msg"; return 0; fi
  local tg_env="$INSTALL_DIR/.claude/channels/telegram/.env"
  [ -f "$tg_env" ] || tg_env="$HOME/.claude/channels/telegram/.env"
  token="$(grep -E '^TELEGRAM_BOT_TOKEN=' "$tg_env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  chat="$(grep -E '^ALLOWED_CHAT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  [ -z "$chat" ] && chat="$(grep -E '^TELEGRAM_CHAT_ID=' "$tg_env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  if [ -z "$token" ] || [ -z "$chat" ]; then
    log "ALERT (no bot token or owner chat id configured, could not Telegram): $msg"; return 1
  fi
  . "$INSTALL_DIR/scripts/lib/send-telegram.sh"
  if send_telegram_message "$token" "$chat" "$msg" >/dev/null 2>&1; then
    log "owner alerted via direct Bot API (delivery confirmed)"; return 0
  fi
  log "ALERT sendMessage to owner FAILED"; return 1
}

main() {
  mkdir -p "$STATE_DIR" 2>/dev/null || true

  local cur_top cur_state cur_sqlite
  cur_top="$(toplevel_hash)"
  cur_state="$(state_file_hash)"
  cur_sqlite="$(sqlite_smoke)"

  if [ ! -f "$BASELINE_FILE" ]; then
    write_baseline "$cur_top" "$cur_state" "$cur_sqlite"
    log "no baseline yet -- recorded current state as the first known-good snapshot, no-op"
    return 0
  fi

  local old_top old_state old_sqlite
  read -r old_top old_state old_sqlite < "$BASELINE_FILE" 2>/dev/null
  old_top="${old_top:-}"; old_state="${old_state:-}"; old_sqlite="${old_sqlite:-}"

  if [ "$cur_top" = "$old_top" ] && [ "$cur_state" = "$old_state" ] && [ "$cur_sqlite" = "1" ]; then
    if [ -f "$ALERT_STAMP" ]; then
      log "state matches baseline and better-sqlite3 opens fine -- clearing alert stamp"
      rm -f "$ALERT_STAMP" 2>/dev/null || true
    fi
    return 0
  fi

  if marker_is_fresh; then
    log "change detected but a fresh sanctioned-write marker exists -- re-baselining silently"
    write_baseline "$cur_top" "$cur_state" "$cur_sqlite"
    rm -f "$MARKER_FILE" "$ALERT_STAMP" 2>/dev/null || true
    return 0
  fi

  local what=""
  [ "$cur_top" != "$old_top" ] && what="${what}node_modules top-level entry set changed; "
  [ "$cur_state" != "$old_state" ] && what="${what}package-manager state file changed; "
  [ "$cur_sqlite" != "1" ] && what="${what}better-sqlite3 can no longer open a database (the 2026-11-15 symptom); "

  log "UNSANCTIONED change detected: $what"
  local now last
  now="$(date +%s)"
  last=0; [ -f "$ALERT_STAMP" ] && last="$(cat "$ALERT_STAMP" 2>/dev/null || echo 0)"
  case "$last" in (''|*[!0-9]*) last=0;; esac
  if [ $(( now - last )) -ge "$ALERT_COOLDOWN" ]; then
    local msg="🔴 NODE_MODULES-INTEGRITY: nem-szankcionalt iras a KOZOS node_modules-ben ($NM_DIR) -- $what Nincs auto-javitas. Ha ez tudatos (update.sh vagy jovahagyott manualis install), futtasd: scripts/sanction-node-modules-write.sh, majd ellenorizd ujra."
    local m_ok=0 t_ok=0
    alert_mikrob "$msg" && m_ok=1
    alert_owner_telegram "$msg" && t_ok=1
    if [ "$m_ok" = "1" ] || [ "$t_ok" = "1" ]; then
      echo "$now" > "$ALERT_STAMP" 2>/dev/null || true
    else
      log "neither alert channel delivered -- cooldown stamp NOT written, will retry next tick"
    fi
  else
    log "unsanctioned change persists but within alert cooldown ($(( now - last ))s) -- skip alert"
  fi
}

main "$@"
exit 0
