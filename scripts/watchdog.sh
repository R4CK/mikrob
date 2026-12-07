#!/bin/bash
# Watchdog: checks sessions every 5 minutes, restarts if missing.
# Cron: */5 * * * * ~/marveen/scripts/watchdog.sh

# Card 23a14ae1: deriving INSTALL_DIR from $0 broke on 2026-11-06 when watchdog.sh ran from an
# unexpected invocation path and resolved to agents/logs -- it then mkdir -p'd logs/ THERE,
# which is how a plain log-only directory got listed as a phantom agent on the dashboard.
# Architecturally this script is never installed/registered by any in-repo step (it needs a
# crontab entry nothing creates, see scripts/main-inbox-observer.sh's header), so there is no
# install-time substitution to keep it anchored the way the systemd-launched siblings are.
# WATCHDOG_INSTALL_DIR lets tests/alternate hosts override it; the default is the one real path.
INSTALL_DIR="${WATCHDOG_INSTALL_DIR:-/home/neon/marveen}"
LOG="$INSTALL_DIR/logs/watchdog.log"
mkdir -p "$INSTALL_DIR/logs"

# Dashboard port: config-driven (.env WEB_PORT), default 3420.
[ -f "$INSTALL_DIR/.env" ] && WEB_PORT="$(grep -E '^WEB_PORT=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"')"
WEB_PORT="${WEB_PORT:-3420}"

timestamp() { date '+%Y-%m-%d %H:%M:%S'; }

# Card 313c8a71 F3: same direct-Bot-API alert pattern as ollama-boot-restore.sh/disk-space-guard.sh
# (duplicated on purpose -- no shared module between these standalone cron scripts). Cooldown via a
# sentinel file so a persistently-missing dist/node does not re-alert on every 5-minute tick; the
# log line in agent_launch_env still fires every time, this just rate-limits the Telegram ping.
WATCHDOG_ALERT_COOLDOWN_SEC="${WATCHDOG_ALERT_COOLDOWN_SEC:-3600}"
WATCHDOG_FLEET_OAUTH_ALERT_SENTINEL="$INSTALL_DIR/store/.watchdog-fleet-oauth-undecidable-alert"
alert_owner() {
  local msg="$1" token chat tg_env="$HOME/.claude/channels/telegram/.env"
  if [ "${WATCHDOG_ALERT_DRYRUN:-}" = "1" ]; then
    echo "ALERT_DRYRUN: $msg"; return 0
  fi
  token="$(grep -E '^TELEGRAM_BOT_TOKEN=' "$tg_env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  chat="$(grep -E '^ALLOWED_CHAT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r ')"
  if [ -z "$token" ] || [ -z "$chat" ]; then
    echo "$(timestamp) [watchdog] ALERT (no bot token or owner chat id configured, could not Telegram): $msg" >> "$LOG"
    return 1
  fi
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" \
    | curl -s -m 10 -o /dev/null -K - \
    --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" \
    && echo "$(timestamp) [watchdog] owner alerted via direct Bot API: $msg" >> "$LOG" \
    || echo "$(timestamp) [watchdog] ALERT sendMessage FAILED: $msg" >> "$LOG"
}

# Single source for "which REFUSE reasons page the owner", called from both the main restart
# loop's REFUSE case and the --selftest-refuse-alert hook below -- so the two cannot drift apart
# the way the dead post-case check (card 313c8a71 F1) and this logic once would have.
maybe_alert_for_refuse_reason() {
  case "$1" in
    fleet-oauth-undecidable|provider-env-unavailable) alert_owner_fleet_oauth_undecidable ;;
  esac
}

# Rate-limited wrapper for the F3 alert specifically: at most once per WATCHDOG_ALERT_COOLDOWN_SEC,
# regardless of how many agents hit the undecidable branch in the same run.
alert_owner_fleet_oauth_undecidable() {
  local now last=0
  now=$(date +%s)
  [ -f "$WATCHDOG_FLEET_OAUTH_ALERT_SENTINEL" ] && last=$(cat "$WATCHDOG_FLEET_OAUTH_ALERT_SENTINEL" 2>/dev/null || echo 0)
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  if [ $((now - last)) -lt "$WATCHDOG_ALERT_COOLDOWN_SEC" ]; then
    return 0
  fi
  mkdir -p "$(dirname "$WATCHDOG_FLEET_OAUTH_ALERT_SENTINEL")"
  printf '%s' "$now" > "$WATCHDOG_FLEET_OAUTH_ALERT_SENTINEL"
  alert_owner "⚠️ watchdog: the needs-fleet-oauth predicate (node/dist) is undecidable on this restart -- at least one agent's fleet-token decision could not be computed and defaulted to NOT exporting it. Check node is on PATH and dist/ is built (see $LOG)."
}

# Resolve which channel an agent must be respawned on, from its OWN
# agent-config.json channelProvider -- the same field src/web/agent-process.ts
# launches from. Sets AGENT_PROVIDER / TOKEN_VAR / STATE_ENV_VAR.
#
# Hardcoding telegram here had two failure modes for a non-telegram agent:
# (a) no TELEGRAM_BOT_TOKEN in its .env, so the loop hit "no bot token,
# skipping" and the watchdog NEVER restarted it -- precisely the agent the
# watchdog exists for stayed dead, while the log line looked routine; or
# (b) it came back on the wrong channel and was mute on its real one.
#
# Unknown / missing / malformed provider falls back to telegram, matching
# the pre-existing default so single-channel telegram installs are unaffected.
resolve_agent_provider() {
  local agent_dir="$1"
  AGENT_PROVIDER=$(python3 -c "import json; d=json.load(open('$agent_dir/agent-config.json')); print(d.get('channelProvider','telegram'))" 2>/dev/null || echo telegram)
  [ -n "$AGENT_PROVIDER" ] || AGENT_PROVIDER=telegram
  case "$AGENT_PROVIDER" in
    slack)      TOKEN_VAR="SLACK_BOT_TOKEN";      STATE_ENV_VAR="SLACK_STATE_DIR" ;;
    discord)    TOKEN_VAR="DISCORD_BOT_TOKEN";    STATE_ENV_VAR="DISCORD_STATE_DIR" ;;
    teams)      TOKEN_VAR="TEAMS_BOT_TOKEN";      STATE_ENV_VAR="TEAMS_STATE_DIR" ;;
    googlechat) TOKEN_VAR="GOOGLECHAT_BOT_TOKEN"; STATE_ENV_VAR="GOOGLECHAT_STATE_DIR" ;;
    *)          AGENT_PROVIDER=telegram; TOKEN_VAR="TELEGRAM_BOT_TOKEN"; STATE_ENV_VAR="TELEGRAM_STATE_DIR" ;;
  esac
}

# Self-test hook: print the resolution for one agent dir and exit, without
# touching tmux, the dashboard API or the log. Lets the contract be tested
# from fixtures (scripts/__tests__/watchdog-provider.test.sh) instead of
# requiring a live agent with a real bot token.
if [ "${1:-}" = "--resolve-provider" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --resolve-provider <agent-dir>" >&2; exit 2; }
  resolve_agent_provider "$2"
  echo "provider=$AGENT_PROVIDER token_var=$TOKEN_VAR state_env_var=$STATE_ENV_VAR"
  exit 0
fi

# ISOLATION PARITY: the dashboard launches every sub-agent with a per-agent
# CLAUDE_CONFIG_DIR (agent-process.ts provisions <agent>/.claude-config, gated
# on the fleet OAuth token) so plugin registries never clobber each other in
# the shared ~/.claude. channel-watchdog.sh already rebuilds the same CFG_ENV
# on its respawn path (channel-watchdog.sh:183-201); this watchdog's tmux
# launch dropped it, so the FIRST auto-recovery silently moved an agent back
# onto the shared ~/.claude. Same gating as agent-process.ts: no token file ->
# no isolation (degraded shared mode is then the intended behaviour). The
# token is read inside the pane via $(cat), so the literal secret never lands
# in the command string, `ps` output or tmux pane history.
# oauthTokenFile (card 006b506b WhiteHat F5, MikroB comment 13989): a second
# launch site besides src/web/agent-process.ts -- this one hadn't been taught
# the field at all, so a watchdog-triggered respawn of an agent configured with
# its own setup-token silently exported the FLEET token instead, exactly the
# failure src/web/agent-oauth-token-file.ts's fail-closed stance exists to
# prevent (an agent given its own token that quietly ran on the fleet's would
# spend exactly the quota the field exists to protect, with no signal anywhere
# that it happened). Present-but-unusable must refuse the restart, never fall
# back to the fleet token. Both call sites capture this via command
# substitution (a subshell), so the refusal cannot travel out as a global the
# way resolve_agent_provider's AGENT_PROVIDER does -- it is encoded in stdout
# instead, as a "REFUSE:<reason>" line the prefix text can never otherwise
# produce (the prefix is always "export ... && "). This mirrors a SUBSET of
# checkOauthTokenFile's checks (path shape, mode, ownership via same-file
# test, non-empty, setup-token prefix); that TS module is canonical -- keep
# this in sync if its rules change.
#
# Card bc32d233 (006b506b Cybersec delta-GO ea46eecf, G1-G4): the config-level resolution (ENOENT
# vs any other read/parse failure, field type/shape) moved into scripts/lib/oauth_token_file_check.py
# (one script, mirroring resolveOauthTokenFileSetting/readAgentConfigForOauthDecision exactly,
# instead of this file's own bare `except Exception: print('')`, which silently treated an
# unreadable config or a malformed-but-key-naming one as "unset" -> fleet token, G1). AGENT_DIR is
# passed as argv, never interpolated into a Python source string -- G3's surviving mutant was
# exactly that interpolation: a single-quote in the path broke out of the quoted shell argument the
# old f-string built. The remaining FILE-level checks (isolation dir, symlink/missing, mode,
# fleet-identity, setup-token shape) stay here, plus two checks G2 found missing: content-bad-
# characters and a byte-identical COPY of the fleet token under another name (not just the same
# inode) -- also delegated to the same script so the comparison never prints either token's value.
OAUTH_TOKEN_FILE_CHECK_PY="${OAUTH_TOKEN_FILE_CHECK_PY:-$INSTALL_DIR/scripts/lib/oauth_token_file_check.py}"
# Card 3ae2411d round 2: the needsFleetOauthFor mirror for the UNSET-field fallback below is a
# node script, not a python one -- it needs the compiled dist to stay a single source of truth
# with agent-process.ts (see needs-fleet-oauth.mjs's own header). NODE_BIN empty (node not on
# PATH) fails closed below, same as a missing/crashing checker.
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
NEEDS_FLEET_OAUTH_MJS="${NEEDS_FLEET_OAUTH_MJS:-$INSTALL_DIR/scripts/needs-fleet-oauth.mjs}"
WATCHDOG_PROVIDER_ENV_MJS="${WATCHDOG_PROVIDER_ENV_MJS:-$INSTALL_DIR/scripts/watchdog-provider-env.mjs}"
agent_launch_env() {
  local AGENT_DIR="$1"
  local CONFIG_VERDICT CONFIG_RC
  CONFIG_VERDICT=$(python3 "$OAUTH_TOKEN_FILE_CHECK_PY" "$AGENT_DIR" 2>/dev/null)
  CONFIG_RC=$?

  # Card bc32d233 (RedHat NO-GO 14838, QA2 FAIL 14840, MikroB 14734's own named requirement):
  # a missing/crashing/empty-output checker used to fall through this case silently to the
  # unconditional fleet-token fallback below -- exactly the fail-open class G1 exists to close,
  # just at the PROCESS level instead of the config-content level. A non-zero exit, or any
  # output that is not exactly "UNSET"/"SET:*"/"REFUSE:*" (empty, multi-line, garbage), is now
  # REFUSE:checker-failed. "UNSET" (never "") is the checker's explicit "no field" sentinel --
  # see oauth_token_file_check.py's own docstring for why an empty string is never trusted here.
  if [ "$CONFIG_RC" -ne 0 ]; then
    printf '%s' "REFUSE:checker-failed"
    return
  fi

  case "$CONFIG_VERDICT" in
    REFUSE:*)
      printf '%s' "$CONFIG_VERDICT"
      return
      ;;
    UNSET)
      ;;
    SET:*)
      local OWN_TOKEN_PATH="${CONFIG_VERDICT#SET:}"
      if [ ! -d "$AGENT_DIR/.claude-config" ]; then
        printf '%s' "REFUSE:not-isolated"; return
      fi
      if [ -L "$OWN_TOKEN_PATH" ] || [ ! -f "$OWN_TOKEN_PATH" ]; then
        printf '%s' "REFUSE:missing-or-symlink"; return
      fi
      if [ ! -s "$OWN_TOKEN_PATH" ]; then
        printf '%s' "REFUSE:empty"; return
      fi
      local MODE
      MODE=$(stat -c '%a' "$OWN_TOKEN_PATH" 2>/dev/null || stat -f '%Lp' "$OWN_TOKEN_PATH" 2>/dev/null)
      if [ "$MODE" != "600" ]; then
        printf '%s' "REFUSE:mode-not-0600"; return
      fi
      if [ -s "$INSTALL_DIR/store/.claude-oauth-token" ] && [ "$OWN_TOKEN_PATH" -ef "$INSTALL_DIR/store/.claude-oauth-token" ]; then
        printf '%s' "REFUSE:is-fleet-token-file"; return
      fi
      if ! head -c 20 "$OWN_TOKEN_PATH" 2>/dev/null | grep -q '^sk-ant-oat'; then
        printf '%s' "REFUSE:not-a-setup-token"; return
      fi
      # Card 6b7a606d (RedHat LOW on ae5af304, msg 19513): the checker's own contract for these two
      # flags is exit 0 (match) / exit 1 (no match) -- anything else (a crash, an unanticipated
      # exception exiting 1 in a way indistinguishable from this script's own intent, a kill signal)
      # must REFUSE, not be read as "no match" by a bare `if CMD; then`, which collapses every
      # non-zero exit to the same "false" branch. The exit code is captured explicitly so a 3rd
      # outcome exists.
      python3 "$OAUTH_TOKEN_FILE_CHECK_PY" --bad-content-characters "$OWN_TOKEN_PATH" 2>/dev/null
      BAD_CHARS_RC=$?
      if [ "$BAD_CHARS_RC" -eq 0 ]; then
        printf '%s' "REFUSE:content-bad-characters"; return
      elif [ "$BAD_CHARS_RC" -ne 1 ]; then
        printf '%s' "REFUSE:checker-failed"; return
      fi
      python3 "$OAUTH_TOKEN_FILE_CHECK_PY" --same-as-fleet-token "$OWN_TOKEN_PATH" "$INSTALL_DIR/store/.claude-oauth-token" 2>/dev/null
      SAME_AS_FLEET_RC=$?
      if [ "$SAME_AS_FLEET_RC" -eq 0 ]; then
        printf '%s' "REFUSE:same-as-fleet-token"; return
      elif [ "$SAME_AS_FLEET_RC" -ne 1 ]; then
        printf '%s' "REFUSE:checker-failed"; return
      fi
      printf '%s' "export CLAUDE_CONFIG_DIR=\"$AGENT_DIR/.claude-config\" && export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat '$OWN_TOKEN_PATH')\" && "
      return
      ;;
    *)
      printf '%s' "REFUSE:checker-failed"
      return
      ;;
  esac

  # Card 3ae2411d (RedHat GO 617d136d, comment 16008): this UNSET-field fallback used to export
  # the fleet token unconditionally, same as needsFleetOauthFor's src/web/agent-process.ts call
  # site had to be taught NOT to do for a BYO/customProvider agent (RedHat NO-GO B1, comment
  # 15850) -- a watchdog-triggered restart is a SECOND launch site for the exact same mistake.
  #
  # Round 2 (MikroB msg_id:16839, WhiteHat2 F1): a hand-written Python copy of the predicate
  # (the former oauth_token_file_check.py --needs-fleet-oauth) drifted from needsFleetOauthFor
  # on a model ALIAS ("sonnet") and a modelProfile-only config, because it read the raw `model`
  # string instead of resolving it the way agent-process.ts does. Replaced with ONE source of
  # truth: scripts/needs-fleet-oauth.mjs dynamically imports the compiled dist and calls the
  # exact same functions agent-process.ts calls at its own launch site -- no second copy.
  #
  # The verdict is computed on its own (not short-circuited together with the .claude-config/
  # fleet-token-file checks below) so F4's provider-env branch further down can tell "this agent
  # does not need the fleet token" apart from "it needs it but the fleet token file/isolated
  # config happen to be unusable right now" -- the latter still falls through to empty output,
  # same as before this card, it just does so for its own, distinct reason.
  # Card 313c8a71 F3 (WhiteHat2, comment 28768): needs-fleet-oauth.mjs's own contract is exit 0
  # (needed), exit 1 (not needed), exit 2 (undecidable -- caught error). A missing NODE_BIN is the
  # same "undecidable" bucket (rc=127, same shell convention as "command not found"). Both used to
  # collapse into "not needed" here with nothing logged -- the actual availability loss this F3
  # exists to surface: a mid-rebuild dist, or node missing from PATH, silently strips the fleet
  # token from EVERY restarted agent that needs it, not only BYO ones.
  # Card 313c8a71 F2 (WhiteHat2): a missing/deleted needs-fleet-oauth.mjs, or one with a syntax
  # error, never reaches its own logic -- node's module loader fails first and exits 1, the EXACT
  # same code the script's real "not needed" decision uses. Exit code alone cannot tell these
  # apart. The script now also prints a stdout sentinel ("needed"/"not-needed") the instant it
  # reaches that decision; its ABSENCE on an exit-1 run proves the script never actually ran its
  # own logic, so that case is undecidable too, not a real decision.
  local FLEET_OAUTH_NEEDED=0 FLEET_OAUTH_RC FLEET_OAUTH_OUT
  if [ -n "$NODE_BIN" ]; then
    FLEET_OAUTH_OUT="$("$NODE_BIN" "$NEEDS_FLEET_OAUTH_MJS" "$AGENT_DIR" 2>/dev/null)"
    FLEET_OAUTH_RC=$?
  else
    FLEET_OAUTH_OUT=""
    FLEET_OAUTH_RC=127
  fi
  if [ "$FLEET_OAUTH_RC" = 0 ] && [ "$FLEET_OAUTH_OUT" = "needed" ]; then
    FLEET_OAUTH_NEEDED=1
  elif [ "$FLEET_OAUTH_RC" = 1 ] && [ "$FLEET_OAUTH_OUT" = "not-needed" ]; then
    : # genuinely not needed -- FLEET_OAUTH_NEEDED stays 0, falls through to the provider-env branch
  else
    echo "$(timestamp) [watchdog] $(basename "$AGENT_DIR"): needs-fleet-oauth predicate UNDECIDABLE (rc=$FLEET_OAUTH_RC, out='$FLEET_OAUTH_OUT', node=${NODE_BIN:-missing}) -- refusing restart rather than guessing whether this agent needs the fleet token" >> "$LOG"
    # MikroB decision (msg_id:16938, explicit: do not decide this silently): an undecidable
    # fleet-oauth verdict refuses for EVERY agent, not only BYO/customProvider ones -- falling
    # through to the provider-env branch below would, for a plain Claude agent, likely still
    # succeed there (that script has no opinion on whether the fleet token specifically was
    # needed) and restart it silently missing a token it may have actually required. The same
    # undecidable cause (dist/node unavailable) usually makes BOTH scripts fail together in
    # practice, but this makes that NOT incidental -- a plain Claude agent refuses here directly,
    # before the provider-env branch is ever reached.
    printf '%s' "REFUSE:fleet-oauth-undecidable"
    return
  fi

  if [ "$FLEET_OAUTH_NEEDED" = 1 ]; then
    if [ -d "$AGENT_DIR/.claude-config" ] && [ -s "$INSTALL_DIR/store/.claude-oauth-token" ]; then
      printf '%s' "export CLAUDE_CONFIG_DIR=\"$AGENT_DIR/.claude-config\" && export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat '$INSTALL_DIR/store/.claude-oauth-token')\" && "
    fi
    return
  fi

  # Card 3ae2411d F4 (WhiteHat2 GO on a879697c0/a1ebf6bca): needs-fleet-oauth.mjs just said this
  # agent does NOT need the fleet token (a BYO/customProvider agent, or Claude on its own vault
  # API key) -- which used to mean this function printed nothing at all, so the restarted agent
  # came up as plain Claude with no credentials of its own. Single source with the dashboard start
  # path: resolveProviderEnv via watchdog-provider-env.mjs (same dynamic-dist-import pattern as
  # needs-fleet-oauth.mjs).
  #
  # Card 313c8a71 (MikroB decision on ac0bf02d's own WhiteHat GO 28831 F1/F2): "fails closed" here
  # used to mean "exports nothing", NOT "does not restart" -- every failure of this branch (node
  # missing, dist missing, a customProvider's vault key gone, an unregistered customProvider, an
  # unreadable agent-config.json) ended in an EMPTY prefix, and the restart loop only skips a
  # restart for a `REFUSE:` prefix, so the agent was restarted anyway, silently, on whatever default
  # login the shared ~/.claude holds. An agent on authMode own_team genuinely has nothing to export
  # here (exit 0, empty output BY DESIGN -- its credentials are its own /login) and must still
  # restart normally; only a NON-ZERO exit (an actual failure, not a legitimate empty decision) now
  # refuses the restart, matching the existing oauthTokenFile REFUSE mechanism already used above.
  local PROVIDER_ENV_OUT PROVIDER_ENV_RC
  if [ -n "$NODE_BIN" ]; then
    local AGENT_NAME
    AGENT_NAME=$(basename "$AGENT_DIR")
    PROVIDER_ENV_OUT="$("$NODE_BIN" "$WATCHDOG_PROVIDER_ENV_MJS" "$AGENT_DIR" "$AGENT_NAME" 2>/dev/null)"
    PROVIDER_ENV_RC=$?
  else
    PROVIDER_ENV_OUT=""
    PROVIDER_ENV_RC=127
  fi
  if [ "$PROVIDER_ENV_RC" != 0 ]; then
    echo "$(timestamp) [watchdog] $(basename "$AGENT_DIR"): watchdog-provider-env UNAVAILABLE (rc=$PROVIDER_ENV_RC, node=${NODE_BIN:-missing}) -- refusing restart rather than launching with no credentials of its own" >> "$LOG"
    printf '%s' "REFUSE:provider-env-unavailable"
    return
  fi
  printf '%s' "$PROVIDER_ENV_OUT"
}

# BASHSANDBOX1022: an agent on the owner's BASH_SANDBOX_AGENTS list runs its Bash in Claude
# Code's sandbox, from a --settings file the dashboard writes on every start of it (and removes
# for an agent the switch does not list). A restart from here must carry the same file, or the
# first auto-recovery would bring the agent back unsandboxed. The file's presence decides: this
# script cannot read the dashboard's settings, and a stale file errs on the restrictive side.
agent_sandbox_flag() {
  local F="$INSTALL_DIR/store/bash-sandbox/$1.settings.json"
  if [ -f "$F" ]; then printf " --settings '%s'" "$F"; fi
}

# Self-test hook, mirroring --resolve-provider: print the launch-env prefix
# for one agent dir and exit, so the isolation contract is testable from
# fixtures (scripts/__tests__/watchdog-config-isolation.test.sh).
if [ "${1:-}" = "--sandbox-flag" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --sandbox-flag <agent-id>" >&2; exit 2; }
  echo "flag=$(agent_sandbox_flag "$2")"
  exit 0
fi
if [ "${1:-}" = "--launch-env" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --launch-env <agent-dir>" >&2; exit 2; }
  ENV_PREFIX="$(agent_launch_env "$2")"
  case "$ENV_PREFIX" in
    REFUSE:*) echo "isolation=refuse reason=${ENV_PREFIX#REFUSE:}" ;;
    "") echo "isolation=no" ;;
    *) echo "isolation=yes prefix=$ENV_PREFIX" ;;
  esac
  exit 0
fi

# Self-test hook, card 313c8a71 F1 (WhiteHat2 CYBERSEC GO 28868 + QA2 FAIL 28874): the owner
# alert lives in the MAIN RESTART LOOP's REFUSE case (below, in the per-agent for-loop), not in
# agent_launch_env itself -- --launch-env above calls only the latter, so it can never exercise
# the alert wiring. Driving the real main loop needs a live tmux session, the dashboard process
# and the main-agent channel setup, none of which a disposable fixture should have to fake just
# to prove one case/alert call. This hook reproduces the EXACT case statement and alert call the
# main loop runs on $ISO_ENV, nothing else, so the fixture test can prove the alert actually fires
# (or does not) without touching tmux, the dashboard or any channel state.
if [ "${1:-}" = "--selftest-refuse-alert" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --selftest-refuse-alert <agent-dir>" >&2; exit 2; }
  ISO_ENV="$(agent_launch_env "$2")"
  case "$ISO_ENV" in
    REFUSE:*)
      REFUSE_REASON="${ISO_ENV#REFUSE:}"
      maybe_alert_for_refuse_reason "$REFUSE_REASON"
      echo "refused reason=$REFUSE_REASON"
      ;;
    "") echo "no-export" ;;
    *) echo "export-prefix" ;;
  esac
  exit 0
fi

# An agent is READY to be started only once both personality files exist. The
# dashboard wizard creates the directory first and generates CLAUDE.md /
# SOUL.md afterwards through an LLM call that can take minutes
# (routes/agents.ts: "Generating agent CLAUDE.md and SOUL.md..."), so a
# directory alone proves nothing about whether the agent is finished. Claude
# Code reads CLAUDE.md at startup: a session started before the files land
# comes up with no identity, no rules and no persona, and stays that way
# until restarted by hand -- from the outside the creation looks failed.
agent_is_scaffolded() {
  [ -f "$1/CLAUDE.md" ] && [ -f "$1/SOUL.md" ]
}

# Self-test hook, mirroring --resolve-provider: evaluate the predicate and
# exit before touching tmux, so the contract is testable from fixtures
# (scripts/__tests__/watchdog-scaffold-guard.test.sh).
if [ "${1:-}" = "--check-scaffolded" ]; then
  [ -n "${2:-}" ] || { echo "usage: watchdog.sh --check-scaffolded <agent-dir>" >&2; exit 2; }
  if agent_is_scaffolded "$2"; then echo "scaffolded=yes"; else echo "scaffolded=no"; fi
  exit 0
fi


# NATIVECLAUDEFIRST1011 (#1896): $HOME/.local/bin first, as in channels.sh -- the
# sub-agent restart below resolves claude by name (CLAUDE_BIN) under this PATH.
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
. "$INSTALL_DIR/scripts/fleet-venv-prefix.sh" 2>/dev/null || fleet_venv_prefix() { :; }

TOKEN=""
HDR_FILE=""
if [ -f "$INSTALL_DIR/store/.dashboard-token" ]; then
  TOKEN=$(cat "$INSTALL_DIR/store/.dashboard-token")
  # Drop any inherited export attribute (613a8142 F1 class, follow-up card 2d4c7943 INFO -> 03d48dab):
  # if a caller already exported a variable named TOKEN, bash would keep that attribute across this
  # reassignment and leak the real token into the curl children spawned below.
  declare +x TOKEN
  # SECURITY (Cybersec/gate-ops-scripts-token-in-argv, card b267df80): 0600 temp
  # header file instead of a curl argv (/proc/<pid>/cmdline is world-readable).
  HDR_FILE="$(mktemp)"; chmod 600 "$HDR_FILE"
  trap 'rm -f "$HDR_FILE"' EXIT
  printf 'Authorization: Bearer %s\n' "$TOKEN" > "$HDR_FILE"
fi
# VOICETOKENLEAK1101 round 3: never in a child's environment (an exported TOKEN the caller had keeps its export
# attribute through the assignment), and never on curl's argv (the replay below passes it by process substitution).
export -n TOKEN

# Replays delivered-but-not-completed messages from the last 2 hours into
# a freshly restarted agent session. Called after a confirmed restart.
replay_unfinished_messages() {
  local AGENT_ID="$1"
  local SESSION_NAME="$2"

  [ -z "$TOKEN" ] && return

  local NOW CUTOFF RESPONSE TMPDATA
  NOW=$(date +%s)
  CUTOFF=$(( NOW - 7200 ))

  # ⛔ `agent`, nem `to`: a `to` SOSEM volt ismert parameter ezen a vegponton (KNOWN_PARAMS:
  # agent, status, limit, before), es 2026-08-18 ota HANGOS 400-at kap.
  # ⛔ A hiba NEM a `|| return` agan bukott ki: a curl `-f` nelkul 400-nal is 0-val ter vissza, es
  # a hiba-JSON se nem ures, se nem "[]" -- tehat ADATKENT ment tovabb a replay-nek, ahol a
  # json.load egy dict-et ad es a "for m in msgs" a KULCSOKON iteral. Ezert kell a HTTP-kod is.
  # ⛔ A kommentek SZANDEKOSAN a parancs ELOTT allnak: egy `\`-folytatasorok koze tett komment
  # elnyeli a sor hatralevo reszet (merve: az URL is a kommentbe kerult, a `bash -n` megis zold
  # maradt -- a szintaxis-ellenorzes a JELENTEST nem meri).
  RESPONSE=$(curl -s -m 5 \
    -H @"$HDR_FILE" \
    -w '\n%{http_code}' \
    "http://localhost:${WEB_PORT}/api/messages?agent=${AGENT_ID}&limit=200" 2>/dev/null) || return
  HTTP_CODE=$(printf '%s' "$RESPONSE" | tail -n1)
  RESPONSE=$(printf '%s' "$RESPONSE" | sed '$d')
  if [ "$HTTP_CODE" != "200" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: /api/messages HTTP $HTTP_CODE, replay kihagyva" >> "$LOG"
    return
  fi

  [ -z "$RESPONSE" ] || [ "$RESPONSE" = "[]" ] && return

  TMPDATA=$(mktemp)
  echo "$RESPONSE" > "$TMPDATA"

  # Replay logic extracted to its own file (testable) + MSGSZIVARGAS826: every
  # injected message writes a dated marker into the dashboard log -- this used
  # to be a fully record-less injection path, invisible to every detector.
  # stderr goes to the watchdog log, NOT /dev/null (NOTIFYVAKSWEEP826 zaro
  # kor, Marveen msg 16091): the replay python is honest about a failed
  # marker write, but the old 2>/dev/null buried exactly that line -- the
  # instrument built against silence would have gone blind silently.
  python3 "$INSTALL_DIR/scripts/watchdog-replay.py" \
    "$SESSION_NAME" "$AGENT_ID" "$CUTOFF" "$TMPDATA" \
    "$INSTALL_DIR/store/dashboard.log" 2>>"$LOG"

  rm -f "$TMPDATA"
}

# ── Dashboard ──────────────────────────────────────────────────────────────
DASHBOARD_PID=$(ps -ef | grep "node dist/index.js" | grep -v grep | awk '{print $2}' | head -1)
if [ -z "$DASHBOARD_PID" ]; then
  echo "$(timestamp) [watchdog] Dashboard down, restarting..." >> "$LOG"
  cd "$INSTALL_DIR" && nohup npm start >> "$INSTALL_DIR/logs/dashboard.log" 2>&1 &
  sleep 5
  NEW_PID=$(ps -ef | grep "node dist/index.js" | grep -v grep | awk '{print $2}' | head -1)
  echo "$(timestamp) [watchdog] Dashboard restarted (PID: ${NEW_PID:-?})" >> "$LOG"
fi

# ── Main agent session ─────────────────────────────────────────────────────
MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"
MAIN_SESSION="${MAIN_AGENT_ID}-channels"

if ! tmux has-session -t "=$MAIN_SESSION:" 2>/dev/null; then
  # Mutual-exclusion gate, mirroring channel-watchdog.sh's gate 4. The dashboard
  # channel-monitor, channel-watchdog.sh, systemd (Restart=always) and this cron
  # loop can all recreate the main channels session; they coordinate through the
  # shared respawn stamp (store/.channel-last-respawn, written by channels.sh).
  # Without this gate this loop spawned a competing channels.sh every 5 min while
  # another actor was mid-respawn -> two claude processes contending for the same
  # bot token (409) and rapid-exit (root-caused 2026-08-06, ~4.5h outage). Defer
  # while a respawn is inside the grace window (same 15 min as channel-watchdog.sh);
  # only act as the last-resort backstop once every other actor has stopped trying.
  MAIN_RESPAWN_STAMP="$INSTALL_DIR/store/.channel-last-respawn"
  _mlast=0
  [ -f "$MAIN_RESPAWN_STAMP" ] && _mlast="$(stat -c %Y "$MAIN_RESPAWN_STAMP" 2>/dev/null || echo 0)"
  if [ "$(( $(date +%s) - _mlast ))" -lt 900 ]; then
    echo "$(timestamp) [watchdog] $MAIN_SESSION missing but a respawn is within the 900s grace -- deferring (systemd/channels.sh/channel-watchdog cover it)" >> "$LOG"
  else
    echo "$(timestamp) [watchdog] $MAIN_SESSION missing, restarting..." >> "$LOG"
    nohup "$INSTALL_DIR/scripts/channels.sh" >> "$INSTALL_DIR/logs/marveen-channels.log" 2>&1 &
    sleep 5
    if tmux has-session -t "=$MAIN_SESSION:" 2>/dev/null; then
      echo "$(timestamp) [watchdog] $MAIN_SESSION restarted OK" >> "$LOG"
    else
      echo "$(timestamp) [watchdog] $MAIN_SESSION restart FAILED" >> "$LOG"
    fi
  fi
fi

# ── Sub-agents: restart if missing ────────────────────────────────────────
if [ ! -d "$INSTALL_DIR/agents" ]; then
  exit 0
fi

CLAUDE_BIN="$(command -v claude)"

for AGENT_DIR in "$INSTALL_DIR/agents"/*/; do
  AGENT_ID=$(basename "$AGENT_DIR")
  SESSION_NAME="agent-${AGENT_ID}"

  if tmux has-session -t "=$SESSION_NAME:" 2>/dev/null; then
    continue
  fi

  # Do not start a half-scaffolded agent: the wizard's LLM call may still be
  # writing CLAUDE.md / SOUL.md. The next tick starts it once both exist.
  if ! agent_is_scaffolded "$AGENT_DIR"; then
    echo "$(timestamp) [watchdog] $AGENT_ID: personality files not ready yet (wizard still generating?), skipping this tick" >> "$LOG"
    continue
  fi

  echo "$(timestamp) [watchdog] $AGENT_ID missing, restarting..." >> "$LOG"

  resolve_agent_provider "$AGENT_DIR"

  CHAN_DIR="$AGENT_DIR/.claude/channels/$AGENT_PROVIDER"
  BOT_TOKEN=$(grep "$TOKEN_VAR" "$CHAN_DIR/.env" 2>/dev/null | cut -d= -f2- | head -1)
  MODEL=$(python3 -c "import json; d=json.load(open('$AGENT_DIR/agent-config.json')); print(d.get('model','claude-haiku-4-5-20251001'))" 2>/dev/null || echo "claude-haiku-4-5-20251001")

  if [ -z "$BOT_TOKEN" ]; then
    echo "$(timestamp) [watchdog] $AGENT_ID: no $AGENT_PROVIDER bot token, skipping" >> "$LOG"
    continue
  fi

  ISO_ENV="$(agent_launch_env "$AGENT_DIR")"
  case "$ISO_ENV" in
    REFUSE:*)
      REFUSE_REASON="${ISO_ENV#REFUSE:}"
      # Card 313c8a71 F1 (WhiteHat2 + QA2 FAIL 28874): the alert used to live AFTER this case
      # block, gated on $FLEET_OAUTH_UNDECIDABLE -- dead code twice over. That variable is set
      # INSIDE agent_launch_env, which this line runs as a command SUBSTITUTION (a subshell), so
      # the assignment never survives back to this parent shell; and this REFUSE case already
      # `continue`s, so the line after it was unreachable regardless of the variable's scope. The
      # alert now fires HERE, decided from the REASON STRING itself (the one piece of
      # agent_launch_env's decision that does cross the subshell boundary), for both undecidable
      # causes (the fleet-oauth predicate itself, and the provider-env script for a BYO agent).
      # maybe_alert_for_refuse_reason is the single source for this decision -- also called from
      # the --selftest-refuse-alert hook above, so a fixture test can prove it without tmux.
      maybe_alert_for_refuse_reason "$REFUSE_REASON"
      # Card 313c8a71 F4 (WhiteHat2): "oauthTokenFile set but unusable" is misleading for a reason
      # that has nothing to do with oauthTokenFile -- an operator chasing that field on a
      # fleet-oauth-undecidable or provider-env-unavailable refusal would look in the wrong place.
      # The reason string alone already names the actual cause (oauthTokenFile's own REFUSE
      # reasons -- missing-or-symlink, mode-not-0600, etc. -- are still self-explanatory on their
      # own, same as before).
      echo "$(timestamp) [watchdog] $AGENT_ID: restart refused ($REFUSE_REASON) -- NOT restarted (fail-closed, no fallback to the fleet token)" >> "$LOG"
      continue
      ;;
  esac

  # FLEETVENV923: the fleet venv's bin/ first, as in startAgentProcess -- a
  # watchdog restart must not hand the agent a different python3 (#1626 review).
  FLEET_VENV_PREFIX="$(fleet_venv_prefix "$INSTALL_DIR" "$LOG")"

  # card 00499708 (WhiteHat2 O1 off d95f71c9): this sub-agent restarter carried only
  # CLAUDE_CODE_DISABLE_AGENT_VIEW=1 -- missing the feedback-survey/prompt-suggestion flags and the
  # MCP_* tuning set that channels.sh's MCP_BATCH_ENV (channels.sh:868) already carries on the
  # agent-process.ts normal sub-agent launch and on the three main-agent respawn paths fixed by
  # d95f71c9 (86cdfe04/bf39d8a2). A watchdog-triggered sub-agent restart reopened exactly the 23h
  # feedback-survey freeze and the MCP-registration-timeout outage those vars exist to prevent.
  # ROOTRESPAWN1001 (upstream #1665, batch 13): every claude launch on a root host must carry
  # IS_SANDBOX=1 too, same reasoning -- a watchdog restart is still a claude launch.
  # NATIVECLAUDEFIRST1011 (upstream #1896, Koteg 22): $HOME/.local/bin leads,
  # adopted on top of the fork-only MCP_* vars, not instead of them (same
  # pattern as channel-watchdog.sh/stuck-modal-guard.sh above).
  # BASHSANDBOX1022 (Koteg 26, upstream #2149): append agent_sandbox_flag so a
  # watchdog-triggered restart carries the same per-agent Bash-sandbox flag as
  # the normal launch path, on top of the fork-only env, not instead of it.
  CMD="${ISO_ENV}export PATH=\"${FLEET_VENV_PREFIX}\$HOME/.local/bin:/opt/homebrew/bin:\$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\" && unset TELEGRAM_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN DISCORD_BOT_TOKEN && export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 MCP_SERVER_CONNECTION_BATCH_SIZE=10 MCP_CONNECTION_NONBLOCKING=1 MCP_TIMEOUT=60000 && export CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && { [ \"\$(id -u)\" != 0 ] || export IS_SANDBOX=1; } && export ${STATE_ENV_VAR}=\"$CHAN_DIR\" && cd \"$AGENT_DIR\" && ${CLAUDE_BIN} --dangerously-skip-permissions --model '$MODEL' --channels plugin:${AGENT_PROVIDER}@claude-plugins-official$(agent_sandbox_flag "$AGENT_ID")"

  tmux new-session -d -s "$SESSION_NAME" "$CMD" 2>/dev/null
  sleep 2

  if tmux has-session -t "=$SESSION_NAME:" 2>/dev/null; then
    echo "$(timestamp) [watchdog] $AGENT_ID restarted OK" >> "$LOG"
    REPLAY_OUT=$(replay_unfinished_messages "$AGENT_ID" "$SESSION_NAME" 2>&1)
    [ -n "$REPLAY_OUT" ] && echo "$(timestamp) $REPLAY_OUT" >> "$LOG"
  else
    echo "$(timestamp) [watchdog] $AGENT_ID restart FAILED" >> "$LOG"
  fi
done
