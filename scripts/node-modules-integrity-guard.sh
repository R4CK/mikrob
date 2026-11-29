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
#   1. a recursive (path, size, mtime) hash of every FILE anywhere under node_modules, INCLUDING
#      nested package internals (B-3, CYBERED NO-GO 40157: the first version only hashed direct
#      children, so an in-place edit inside a package, or an `npm rebuild` replacing
#      build/Release/*.node, was invisible). Measured cost on the live tree (16752 files): ~33ms
#      wall clock for the find+sort+sha256sum pipeline -- negligible against the 60s tick
#      interval, so there is no cheaper-but-worse tier to fall back to.
#      EXCLUDED: .vite, .vite-temp, .cache anywhere in the tree (CYBERSEC F-1, 40169: these are
#      tool-cache directories vite/vitest touch on every config load -- fleet-test.sh runs
#      vitest in this tree constantly, so hashing them turned every test run into a standing
#      false alert). Not excluded: .bin, .pnpm, the package-manager state files below -- those
#      are real install-state signals, not caches.
#   2. the package-manager STATE FILE (.modules.yaml for pnpm, .package-lock.json for npm) --
#      redundant with (1) now that it also hashes this file's own mtime, kept as its own signal
#      so the alert text can name it specifically.
#   3. whether better-sqlite3 can still open a database at all (the literal incident symptom).
#      Kept as a SEPARATE check from (1) (CYBERSEC/CYBERED item 5): (1) is a purely structural
#      signal (something under node_modules changed) and says nothing about whether the module
#      still WORKS -- an edit that corrupts the binary while preserving its size and restoring
#      its mtime (touch -r) would pass (1) silently; the smoke test is the only thing that catches
#      a functional break regardless of how the file's metadata looks. Measured cost: ~26ms,
#      same negligible-against-60s-interval argument as (1).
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
# SANCTIONED PATH (requirement 3, redesigned round 2 per QA2 FAIL 40155 / CYBERED NO-GO 40157):
# a START/END marker pair, not a single marker:
#   - store/.node-modules-sanctioned-write-start: update.sh touches it after its own preflight
#     checks (version/rollback-distance checks, the mandatory checkpoint), not at the top of the
#     script -- arming unconditionally at the very top left an open window even on a run that
#     refuses before doing anything. scripts/sanction-node-modules-write.sh touches it right
#     before running the caller's command.
#   - store/.node-modules-sanctioned-write-end: written in EVERY one of update.sh's EXIT traps
#     (so it fires on success, failure, or an early exit, never leaving the window open past the
#     run that opened it) and by sanction-node-modules-write.sh right after its wrapped command
#     returns (success or failure).
# While START is fresh (<= SANCTION_WINDOW_SEC old) and END has not yet arrived, a tick records
# NOTHING and alerts NOTHING -- the install is still running, mid-change snapshots are expected
# and meaningless. Once END arrives (and is not older than START), the tick re-baselines to the
# CURRENT tree and clears both markers: this is the one point where a change becomes the new
# known-good. A START that is FUTURE-DATED, or has gone STALE (older than SANCTION_WINDOW_SEC
# with no END), is treated as INVALID: the guard alerts about the bad marker AND falls through to
# the normal unsanctioned-change check for whatever is currently different from the baseline --
# it never silently sanctions on an invalid marker (CYBERSEC F-2 / tamper-signal requirement from
# MikroB's threat-scope decision 40160).
#
# TAMPER SIGNALS (requirement 4, 40160): these never silently reset --
#   - baseline missing after it existed (store/.node-modules-integrity-initialized is a separate,
#     never-deleted-by-this-script init stamp; its presence with no baseline file means the
#     baseline was removed out from under the guard, not a genuine first run) -> ALERT.
#   - a future-dated cooldown/heartbeat stamp (clock-step or tamper) -> treated as invalid, never
#     silently suppresses an alert.
#   - the timer not running for more than 2x its expected interval -> detected on the NEXT run
#     that does execute, by comparing against the heartbeat this script writes on every tick
#     (quiet or not); a genuinely dead timer cannot detect its own death, but the first tick after
#     it revives reports the gap it was dead for.
#
# Test hooks (env, used only by scripts/__tests__/node-modules-integrity-guard.test.sh):
#   NMIG_NM_DIR            - node_modules directory to watch (default: INSTALL_DIR/node_modules)
#   NMIG_STATE_DIR         - baseline/cooldown/marker dir (default: INSTALL_DIR/store)
#   NMIG_SQLITE_OVERRIDE   - "0" or "1" to force the better-sqlite3 smoke result instead of running it
#   NMIG_SANCTION_WINDOW   - override SANCTION_WINDOW_SEC
#   NMIG_ALERT_DRYRUN      - if 1, print "ALERT_DRYRUN: <msg>" instead of curl/agent-msg.sh
#   NMIG_ALERT_COOLDOWN    - override ALERT_COOLDOWN (seconds)
#   NMIG_EXPECTED_INTERVAL - override EXPECTED_INTERVAL_SEC (the timer's own cadence)
#   NMIG_NODE_BIN          - node binary for the smoke test (default: node)
#   NMIG_NOW               - override "now" (unix seconds) for deterministic future/stale tests

set -u

SANCTION_WINDOW_SEC="${NMIG_SANCTION_WINDOW:-1800}"     # 30 min -- generous enough for a slow npm ci
ALERT_COOLDOWN="${NMIG_ALERT_COOLDOWN:-3600}"           # at most one alert/hour while unresolved
EXPECTED_INTERVAL_SEC="${NMIG_EXPECTED_INTERVAL:-60}"   # matches install-guard-timers.sh's cadence

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NM_DIR="${NMIG_NM_DIR:-$INSTALL_DIR/node_modules}"
STATE_DIR="${NMIG_STATE_DIR:-$INSTALL_DIR/store}"
BASELINE_FILE="$STATE_DIR/.node-modules-integrity-baseline"
INIT_STAMP_FILE="$STATE_DIR/.node-modules-integrity-initialized"
START_MARKER="$STATE_DIR/.node-modules-sanctioned-write-start"
END_MARKER="$STATE_DIR/.node-modules-sanctioned-write-end"
ALERT_STAMP="$STATE_DIR/.node-modules-integrity-alerted"
MARKER_ALERT_STAMP="$STATE_DIR/.node-modules-integrity-marker-alerted"
HEARTBEAT_GAP_ALERT_STAMP="$STATE_DIR/.node-modules-integrity-heartbeat-alerted"
HEARTBEAT_FILE="$STATE_DIR/.node-modules-integrity-heartbeat"
NODE_BIN="${NMIG_NODE_BIN:-node}"
LOG_TAG="node-modules-integrity-guard"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [$LOG_TAG] $*" || true; }

now() {
  if [ -n "${NMIG_NOW:-}" ]; then echo "$NMIG_NOW"; else date +%s; fi
}

# Recursive (path, size, mtime) hash of every FILE under $NM_DIR, excluding known tool-cache
# directories (.vite, .vite-temp, .cache) wherever they appear. "ABSENT" if NM_DIR does not
# exist (an agent's own worktree may have no node_modules of its own yet).
recursive_hash() {
  if [ ! -d "$NM_DIR" ]; then echo "ABSENT"; return; fi
  # Files, directories, AND symlinks (L-1, CYBERSEC GO 40220): a bare, still-empty new top-level
  # directory (the first moment of an install, or a decoy) is otherwise invisible until a file
  # lands inside it, and a top-level symlink retarget/add/remove/replace was invisible entirely
  # (only -type f/-type d were scanned) -- %l (link target, empty for a non-symlink) makes a
  # retarget show up even though the symlink's own name/size/mtime can stay identical.
  find "$NM_DIR" -mindepth 1 \( -name .vite -o -name .vite-temp -o -name .cache \) -prune \
    -o \( -type f -o -type d -o -type l \) -printf '%P %s %T@ %l\n' 2>/dev/null \
    | sort | sha256sum | cut -d' ' -f1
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

# mtime of a stamp file, or "" if missing. Never negative-ages: a FUTURE mtime is returned as-is
# so callers can detect and reject it explicitly (tamper signal), never silently treated as "very
# fresh" by a naive `now - ts` that goes negative.
stamp_mtime() {
  [ -f "$1" ] && stat -c %Y "$1" 2>/dev/null
}

write_baseline() {
  if printf '%s %s %s\n' "$1" "$2" "$3" > "$BASELINE_FILE" 2>/dev/null; then
    touch "$INIT_STAMP_FILE" 2>/dev/null || true
    return 0
  fi
  return 1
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

# Sends on both channels, cooldown-gated by `stamp_file` (a FUTURE stamp content is treated as
# invalid/expired, never as "still in cooldown" -- CYBERSEC F-2(c): a clock-step-back or a
# tampered stamp must not suppress a real alert forever). Writes the stamp ONLY on confirmed
# delivery on at least one channel, same rule as every other guard in this fleet.
alert_both(){
  local msg="$1" stamp_file="$2" cur_now="$3" last=0
  if [ -f "$stamp_file" ]; then last="$(cat "$stamp_file" 2>/dev/null || echo 0)"; fi
  case "$last" in (''|*[!0-9]*) last=0;; esac
  if [ "$last" -gt "$cur_now" ]; then
    log "cooldown stamp $stamp_file is FUTURE-DATED ($last > $cur_now) -- treating as invalid, alerting anyway"
    last=0
  fi
  if [ $(( cur_now - last )) -lt "$ALERT_COOLDOWN" ]; then
    log "alert suppressed by cooldown ($(( cur_now - last ))s since last, threshold ${ALERT_COOLDOWN}s): $msg"
    return 1
  fi
  local m_ok=0 t_ok=0
  alert_mikrob "$msg" && m_ok=1
  alert_owner_telegram "$msg" && t_ok=1
  if [ "$m_ok" = "1" ] || [ "$t_ok" = "1" ]; then
    echo "$cur_now" > "$stamp_file" 2>/dev/null || true
    return 0
  fi
  log "neither alert channel delivered -- cooldown stamp NOT written, will retry next tick"
  return 1
}

# Classifies the sanction window. Echoes one of: none | open | closed | invalid-future |
# invalid-stale.
classify_window() {
  local cur_now="$1" start_ts end_ts
  start_ts="$(stamp_mtime "$START_MARKER")"
  if [ -z "${start_ts:-}" ]; then echo "none"; return; fi
  if [ "$start_ts" -gt "$cur_now" ]; then echo "invalid-future"; return; fi
  end_ts="$(stamp_mtime "$END_MARKER")"
  if [ -n "${end_ts:-}" ] && [ "$end_ts" -ge "$start_ts" ] && [ "$end_ts" -le "$cur_now" ]; then
    echo "closed"; return
  fi
  if [ $(( cur_now - start_ts )) -gt "$SANCTION_WINDOW_SEC" ]; then echo "invalid-stale"; return; fi
  echo "open"
}

check_heartbeat_gap() {
  local cur_now="$1" prev_ts gap
  prev_ts="$(stamp_mtime "$HEARTBEAT_FILE")"
  if [ -n "${prev_ts:-}" ]; then
    if [ "$prev_ts" -gt "$cur_now" ]; then
      log "heartbeat stamp is FUTURE-DATED ($prev_ts > $cur_now) -- clock stepped back or tampered"
      alert_both "🟠 NODE_MODULES-INTEGRITY: a timer heartbeat-bélyege a JÖVŐBEN van ($prev_ts > $cur_now) -- óra visszaállt vagy manipulálva. $NM_DIR" "$HEARTBEAT_GAP_ALERT_STAMP" "$cur_now"
    else
      gap=$(( cur_now - prev_ts ))
      if [ "$gap" -gt $(( EXPECTED_INTERVAL_SEC * 2 )) ]; then
        log "timer gap detected: ${gap}s since the last tick (expected ~${EXPECTED_INTERVAL_SEC}s)"
        alert_both "🟠 NODE_MODULES-INTEGRITY: a figyelő-timer ${gap}s-ig nem futott (elvárt ~${EXPECTED_INTERVAL_SEC}s) -- ellenőrizd a systemd timert. $NM_DIR" "$HEARTBEAT_GAP_ALERT_STAMP" "$cur_now"
      fi
    fi
  fi
  touch "$HEARTBEAT_FILE" 2>/dev/null || true
  touch -d "@$cur_now" "$HEARTBEAT_FILE" 2>/dev/null || true
}

main() {
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  local cur_now; cur_now="$(now)"

  # Heartbeat FIRST, every tick, quiet or not -- this is the "its own heartbeat/log line" the
  # card's own Kesz-ha 3 asks for, and the only mechanism that can notice a gap after the fact.
  check_heartbeat_gap "$cur_now"
  log "tick"

  local cur_top cur_state cur_sqlite
  cur_top="$(recursive_hash)"
  cur_state="$(state_file_hash)"
  cur_sqlite="$(sqlite_smoke)"

  if [ ! -f "$BASELINE_FILE" ]; then
    if [ -f "$INIT_STAMP_FILE" ]; then
      # Tamper signal (requirement 4): a baseline that existed and is now gone is NOT a fresh
      # install -- recording whatever is currently on disk as the new "known good" would erase
      # the evidence. Alert instead; do not touch the baseline file at all.
      log "BASELINE MISSING after initialization -- NOT re-recording, this is a tamper signal"
      alert_both "🔴 NODE_MODULES-INTEGRITY: a baseline fájl ($BASELINE_FILE) eltűnt, miután korábban már létezett -- ez NEM első futás, hanem egy törölt/manipulált állapot. A guard NEM írja felül csendben; kézi ellenőrzés kell." "$ALERT_STAMP" "$cur_now"
      return 0
    fi
    write_baseline "$cur_top" "$cur_state" "$cur_sqlite" \
      && log "no baseline yet -- recorded current state as the first known-good snapshot, no-op" \
      || { log "FAILED to write the initial baseline ($BASELINE_FILE) -- state dir may be read-only or full"; \
           alert_both "🔴 NODE_MODULES-INTEGRITY: nem sikerült kiírni a baseline fájlt ($BASELINE_FILE) -- a state-könyvtár írásvédett vagy tele lehet. A guard innentől VAK." "$ALERT_STAMP" "$cur_now"; }
    return 0
  fi

  local old_top old_state old_sqlite
  read -r old_top old_state old_sqlite < "$BASELINE_FILE" 2>/dev/null
  old_top="${old_top:-}"; old_state="${old_state:-}"; old_sqlite="${old_sqlite:-}"
  local unchanged=0
  if [ "$cur_top" = "$old_top" ] && [ "$cur_state" = "$old_state" ] && [ "$cur_sqlite" = "1" ]; then
    unchanged=1
  fi

  local window; window="$(classify_window "$cur_now")"

  case "$window" in
    open)
      # Install still running (START fresh, no END yet): record nothing, alert nothing,
      # regardless of what changed -- a mid-install snapshot is meaningless by definition.
      log "sanction window OPEN -- install in progress, no comparison this tick"
      return 0
      ;;
    closed)
      # END arrived: THIS tick's tree becomes the new baseline, whatever it is.
      if write_baseline "$cur_top" "$cur_state" "$cur_sqlite"; then
        log "sanction window CLOSED (END marker) -- re-baselined to the current tree"
        rm -f "$START_MARKER" "$END_MARKER" "$ALERT_STAMP" "$MARKER_ALERT_STAMP" 2>/dev/null || true
      else
        log "FAILED to write the re-baseline after a closed sanction window"
        alert_both "🔴 NODE_MODULES-INTEGRITY: a szankcionált telepítés végén nem sikerült újra-baseline-olni ($BASELINE_FILE)." "$ALERT_STAMP" "$cur_now"
      fi
      return 0
      ;;
    invalid-future|invalid-stale)
      local label="jövőbe datált" ; [ "$window" = "invalid-stale" ] && label="elavult/be-nem-fejezett (SANCTION_WINDOW_SEC-nél régebbi, END nélkül)"
      log "sanction marker is INVALID ($window) -- not sanctioning, falling through to normal comparison"
      alert_both "🟠 NODE_MODULES-INTEGRITY: a szankció-jelölő $label -- NEM szankcionál, a normál ellenőrzés fut tovább. $NM_DIR" "$MARKER_ALERT_STAMP" "$cur_now"
      ;;
    none) : ;;
  esac

  if [ "$unchanged" = "1" ]; then
    if [ -f "$ALERT_STAMP" ]; then
      log "state matches baseline and better-sqlite3 opens fine -- clearing alert stamp"
      rm -f "$ALERT_STAMP" 2>/dev/null || true
    fi
    return 0
  fi

  local what=""
  [ "$cur_top" != "$old_top" ] && what="${what}node_modules file set/content changed; "
  [ "$cur_state" != "$old_state" ] && what="${what}package-manager state file changed; "
  [ "$cur_sqlite" != "1" ] && what="${what}better-sqlite3 can no longer open a database (the 2026-11-15 symptom); "

  log "UNSANCTIONED change detected: $what"
  alert_both "🔴 NODE_MODULES-INTEGRITY: nem-szankcionalt iras a KOZOS node_modules-ben ($NM_DIR) -- $what Nincs auto-javitas. Ha ez tudatos (update.sh vagy jovahagyott manualis install), hasznald: scripts/sanction-node-modules-write.sh <parancs>." "$ALERT_STAMP" "$cur_now"
}

main "$@"
exit 0
