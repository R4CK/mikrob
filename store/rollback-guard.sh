#!/usr/bin/env bash
# Rollback distance-guard (card 980454f7).
#
# WHY THIS EXISTS -- incident 2026-08-06 19:50
# -------------------------------------------
# A stale rollback target sent the live install back 529 commits, to a July-24
# commit (45004ec), on a detached HEAD. It then repeated: 45004ec still carries
# the old store/update-health-watchdog.sh, which re-reads the same stale target
# and rolls back again. Three rollbacks, all to the same SHA, all "successful".
# Nothing was corrupt and nothing errored -- the rollback machinery did exactly
# what it was told, with a target nobody sanity-checked.
#
# The lesson is not "fix that one script". It is that an auto-rollback with an
# unvalidated target is a loaded gun: it preserves uptime while silently
# deleting weeks of forward progress, and it looks like success in every log.
#
# WHAT IT CHECKS
# --------------
# A rollback target is accepted only if all three hold:
#   1. ANCESTRY   -- the target is an ancestor of the current HEAD. A target off
#                    the current history is not "the previous version", it is a
#                    different timeline; restoring it is a merge, not a revert.
#   2. DISTANCE   -- at most $ROLLBACK_GUARD_MAX_DISTANCE commits back (50),
#                    UNLESS the target is one of the last 5 distinct versions
#                    recorded in store/.update-history (card 3fda34bc, Peti
#                    Telegram 15641) -- see EXEMPTION below. A legitimate
#                    "undo the update I just did" is normally a handful of
#                    commits; hundreds means the target came from stale state.
#   3. FLOOR      -- the target contains $ROLLBACK_GUARD_MIN_SHA (5bc0983, the
#                    commit that removed the duplicate update-health-watchdog).
#                    Below that line, rolling back re-arms the very loop this
#                    guard exists to stop. The floor is NEVER exempted, even for
#                    a recorded version -- Peti's request (15641) only relaxes
#                    the distance rule.
#
# Anything else is REFUSED and escalated to the operator. Refusing is the safer
# failure: a refused rollback leaves a visibly broken version that someone fixes
# today, while a wrong rollback leaves a plausibly-working old version that
# nobody notices for two weeks.
#
# DISTANCE EXEMPTION (card 3fda34bc)
# -----------------------------------
# Peti: auto-recovery should be able to walk back through the last 5 known-good
# versions, not just one -- and the 50-commit distance rule must not refuse one
# of those 5 just because the install went a long time between updates. The
# exemption is narrow by design:
#   - It waives DISTANCE ONLY. Ancestry and floor still apply to every target,
#     recorded or not -- a recorded entry that points off-history or below the
#     floor is refused exactly like an unrecorded one.
#   - It never waives distance past ROLLBACK_EXEMPT_MAX_DISTANCE (default 500,
#     fix round 1, card 3fda34bc / CYBERSEC NO-GO 44397 F-2): a recorded target
#     beyond that hard cap is still refused on distance, exemption or not. This
#     bounds what a forged store/.update-history line can buy -- see the
#     forgery note below.
#   - "Recorded" means: one of the most recent 5 DISTINCT values in the TO_SHA
#     column of store/.update-history, among rows that represent a version the
#     install actually RAN HEALTHILY on: a `checkpoint` row, a successful
#     `update` row, or a `rollback` row whose note starts with "auto-walk
#     landed, healthy". NEVER the TO of a plain `rollback` row written before
#     the health check ran (recovery-prev-version.sh's own rollback, or the
#     walk's "exhausted, none healthy" row) and never a `rollback-refused` row
#     -- neither represents a version the system is confirmed to run on; both
#     are exactly the state the guard exists to keep OUT of the trusted list
#     (fix round 1, card 3fda34bc: CYBERSEC2 NO-GO 44397 F-1 / QA2 FAIL 44400,
#     independently reproduced -- a plain `rollback` row to a stale, unhealthy
#     target was being treated as the NEWEST recorded version and exempted).
#     See rollback_guard_recent_versions() below. A 6th or older entry gets no
#     exemption even if it is otherwise identical to one of the 5. The current
#     HEAD is also dropped from the list -- rolling back to where you already
#     are is not a candidate.
#   - The list is ordered by ANCESTRY (fewest commits from HEAD first), not by
#     file position. A file-position order can start the walk at the OLDEST
#     candidate; once HEAD is reset there, every NEWER candidate stops being an
#     ancestor of the (now older) HEAD and the walk locks itself out of better
#     options (fix round 1, CYBERSEC2 NO-GO 44397 F-1 observation P4).
#   - store/.update-history is therefore the TRUST ROOT of this exemption.
#     Today it is written only by local scripts running as the install's own
#     OS user (update.sh, recovery-prev-version.sh, this file) -- there is no
#     API route or network-reachable path that appends to it (grepped
#     2026-12-10: only src/web/last-update.ts reads it, nothing writes it from
#     a route). Its write access is therefore exactly as privileged as the
#     scripts themselves and the filesystem permissions on store/, nothing
#     looser. A local attacker able to write arbitrary lines into that file
#     already has write access to every script this guard would also trust, so
#     the exemption adds no NEW privilege boundary -- but see the forgery note
#     below for the limit of what a crafted entry can actually buy.
#   - Forging a line in the history does not grant an arbitrary deep rollback:
#     the ancestry and floor checks are not exemptable, so a forged entry can
#     at most unlock a target that genuinely is an ancestor of HEAD and at or
#     above the floor -- i.e. a real old version of THIS install, never an
#     unrelated commit. The exemption only removes the "how long ago" axis.
#   - Every exemption that actually bypasses the distance check is logged (both
#     store/rollback-guard.log and, via rollback_guard_check's normal refusal/
#     allow trail, nothing in store/.update-history is silent) -- see
#     rollback_guard_check() below.
#
# USAGE
#   Library:  . store/rollback-guard.sh
#             if rollback_guard_check "$INSTALL_DIR" "$CUR_SHA" "$TARGET_SHA"; then ... fi
#             rollback_guard_recent_versions "$INSTALL_DIR" [count=5]   # newest-first SHAs, one per line
#   CLI:      store/rollback-guard.sh --check <target> [current]   # exit 0 = allowed
#             store/rollback-guard.sh --quarantine-stray [dir]     # boot hygiene
#             store/rollback-guard.sh --selftest                   # no repo needed
#
# Env overrides (tests / forks). A non-numeric MAX_DISTANCE falls back to the
# default instead of disabling the check, and any non-default value is written to
# store/rollback-guard.log -- a weakened control must not be silent.
#   ROLLBACK_GUARD_MAX_DISTANCE   default 50 (non-numeric -> back to 50)
#   ROLLBACK_GUARD_MIN_SHA        default 5bc0983 (empty string disables the floor)
#   ROLLBACK_GUARD_NOTIFY         0 = do not send an operator notification
#   ROLLBACK_GUARD_RECENT_COUNT   default 5 -- how many recorded versions are exempt
#   ROLLBACK_EXEMPT_MAX_DISTANCE  default 500 (non-positive-integer -> back to 500,
#                                 NEVER unlimited) -- hard cap on how far the
#                                 distance-exemption above can reach (card 3fda34bc
#                                 fix round 1, MikroB/Peti policy decision, msg 44398:
#                                 the real last-5 checkpoints measured 16-393 commits
#                                 behind on 2026-12-10, so 500 covers every honest
#                                 target while still bounding a forged entry well
#                                 short of the ~9900-commit range above the floor)

ROLLBACK_GUARD_DEFAULT_MAX_DISTANCE=50
ROLLBACK_GUARD_DEFAULT_MIN_SHA="5bc09832367c530dbc9796c3efc90d29f54ae728"
ROLLBACK_EXEMPT_MAX_DISTANCE_DEFAULT=500

ROLLBACK_GUARD_MAX_DISTANCE="${ROLLBACK_GUARD_MAX_DISTANCE:-$ROLLBACK_GUARD_DEFAULT_MAX_DISTANCE}"
ROLLBACK_EXEMPT_MAX_DISTANCE="${ROLLBACK_EXEMPT_MAX_DISTANCE:-$ROLLBACK_EXEMPT_MAX_DISTANCE_DEFAULT}"
# Set explicitly to "" to disable the floor check; unset falls back to the default.
if [ -z "${ROLLBACK_GUARD_MIN_SHA+x}" ]; then
  ROLLBACK_GUARD_MIN_SHA="$ROLLBACK_GUARD_DEFAULT_MIN_SHA"
fi

# A non-numeric threshold makes `[ "$distance" -gt "$MAX" ]` print an integer
# error to stderr and evaluate FALSE -- so the "over the limit, refuse" branch
# never runs and the guard fails OPEN. A typo in a fork or test env would then
# silently disable the only control against a deep rollback (Cybersec NO-GO on
# 0006c5f: MAX=abc / 50x / "  " all ALLOWED the real 529-commit target).
# Validated at USE time, not just at source time, so a caller that sets the
# variable after sourcing is covered too. Same `case` shape the repo already
# uses in scripts/disk-space-guard.sh.
_rg_validate_max() {
  case "$ROLLBACK_GUARD_MAX_DISTANCE" in
    ''|*[!0-9]*)
      echo "[rollback-guard] ervenytelen ROLLBACK_GUARD_MAX_DISTANCE=($ROLLBACK_GUARD_MAX_DISTANCE); vissza a(z) ${ROLLBACK_GUARD_DEFAULT_MAX_DISTANCE}-es alapertekre" >&2
      ROLLBACK_GUARD_MAX_DISTANCE="$ROLLBACK_GUARD_DEFAULT_MAX_DISTANCE" ;;
  esac
}

# Same reasoning as _rg_validate_max, for the exemption's own hard cap: a bad
# value here must fall back to the default, never disable the cap (card 3fda34bc
# fix round 1, F-2). "0" is rejected too -- the cap is a POSITIVE integer, "no
# exemption ever reaches past zero commits" is not a sane cap, it is the
# exemption silently doing nothing while looking configured.
_rg_validate_exempt_max() {
  case "$ROLLBACK_EXEMPT_MAX_DISTANCE" in
    ''|*[!0-9]*|0)
      echo "[rollback-guard] ervenytelen ROLLBACK_EXEMPT_MAX_DISTANCE=($ROLLBACK_EXEMPT_MAX_DISTANCE); vissza a(z) ${ROLLBACK_EXEMPT_MAX_DISTANCE_DEFAULT}-es alapertekre" >&2
      ROLLBACK_EXEMPT_MAX_DISTANCE="$ROLLBACK_EXEMPT_MAX_DISTANCE_DEFAULT" ;;
  esac
}

# A weakened control must never be silent: a permissive override (huge distance
# limit, disabled floor) is exactly the configuration under which a bad rollback
# would sail through, so it leaves a trace to read afterwards.
_rg_config_note() {
  local notes=""
  [ "$ROLLBACK_GUARD_MAX_DISTANCE" = "$ROLLBACK_GUARD_DEFAULT_MAX_DISTANCE" ] || \
    notes="max-distance=$ROLLBACK_GUARD_MAX_DISTANCE"
  if [ "$ROLLBACK_GUARD_MIN_SHA" != "$ROLLBACK_GUARD_DEFAULT_MIN_SHA" ]; then
    notes="${notes:+$notes }floor=${ROLLBACK_GUARD_MIN_SHA:-<kikapcsolva>}"
  fi
  [ "$ROLLBACK_EXEMPT_MAX_DISTANCE" = "$ROLLBACK_EXEMPT_MAX_DISTANCE_DEFAULT" ] || \
    notes="${notes:+$notes }exempt-max-distance=$ROLLBACK_EXEMPT_MAX_DISTANCE"
  printf '%s' "$notes"
}

# rollback_guard_reason <install_dir> <current_sha> <target_sha>
# Prints an empty string when the rollback is allowed, otherwise a one-line
# human-readable refusal reason. Always exits 0 -- the caller reads the string,
# so this stays usable under `set -e` and inside command substitution.
rollback_guard_reason() {
  local dir="$1" cur="$2" target="$3"
  local reason=""
  _rg_validate_max
  _rg_validate_exempt_max
  local cfg; cfg="$(_rg_config_note)"
  [ -z "$cfg" ] || echo "[rollback-guard] NEM-ALAPERTELMEZETT konfig: $cfg" >&2

  if [ -z "$target" ]; then
    printf '%s' "nincs rollback-cel (ures SHA)"; return 0
  fi
  if [ -z "$cur" ] || [ "$cur" = "unknown" ]; then
    printf '%s' "a jelenlegi HEAD ismeretlen, a tavolsag nem ellenorizheto"; return 0
  fi
  if ! git -C "$dir" cat-file -e "${target}^{commit}" 2>/dev/null; then
    printf '%s' "a cel commit nem letezik ebben a repoban: $target"; return 0
  fi

  local target_full cur_full
  target_full="$(git -C "$dir" rev-parse "${target}^{commit}" 2>/dev/null)"
  cur_full="$(git -C "$dir" rev-parse "${cur}^{commit}" 2>/dev/null)"
  [ -n "$cur_full" ] || { printf '%s' "a jelenlegi HEAD nem feloldhato: $cur"; return 0; }

  # 1. ancestry
  if ! git -C "$dir" merge-base --is-ancestor "$target_full" "$cur_full" 2>/dev/null; then
    printf '%s' "a cel ($(_rg_short "$dir" "$target_full")) NEM ose a jelenlegi HEAD-nek ($(_rg_short "$dir" "$cur_full"))"
    return 0
  fi

  # 2. distance
  local distance
  distance="$(git -C "$dir" rev-list --count "${target_full}..${cur_full}" 2>/dev/null || echo "")"
  if [ -z "$distance" ]; then
    printf '%s' "a tavolsag nem szamolhato ki ($target -> $cur)"; return 0
  fi
  if [ "$distance" -gt "$ROLLBACK_GUARD_MAX_DISTANCE" ]; then
    if _rg_in_recent "$dir" "$target_full" && [ "$distance" -le "$ROLLBACK_EXEMPT_MAX_DISTANCE" ]; then
      echo "[rollback-guard] TAVOLSAG-MENTESSEG: a cel ($(_rg_short "$dir" "$target_full")) $distance committal van hatra (max $ROLLBACK_GUARD_MAX_DISTANCE), de az utolso ${ROLLBACK_GUARD_RECENT_COUNT:-5} rogzitett verzio kozott van (store/.update-history) es a mentesseg-plafonon (max $ROLLBACK_EXEMPT_MAX_DISTANCE) belul -- a tavolsag-ellenorzes nem all, az os- es padlo-ellenorzes igen" >&2
      # fall through to the floor check below -- distance alone is waived
    elif _rg_in_recent "$dir" "$target_full"; then
      printf '%s' "a cel $distance committal van hatra (max $ROLLBACK_GUARD_MAX_DISTANCE) -- az utolso ${ROLLBACK_GUARD_RECENT_COUNT:-5} rogzitett verzio kozott van, de tulhaladja a mentesseg-plafont (max $ROLLBACK_EXEMPT_MAX_DISTANCE)"
      return 0
    else
      printf '%s' "a cel $distance committal van hatra (max $ROLLBACK_GUARD_MAX_DISTANCE) -- ez elavult rollback-cel, nem egy frissites visszavonasa, es nincs az utolso ${ROLLBACK_GUARD_RECENT_COUNT:-5} rogzitett verzio kozott sem"
      return 0
    fi
  fi

  # 3. floor. Skipped (with a note on stderr) when the floor commit is not in
  # this repo -- a fork that never had it cannot be judged against it, and
  # failing there would break every rollback on that fork.
  if [ -n "$ROLLBACK_GUARD_MIN_SHA" ]; then
    if git -C "$dir" cat-file -e "${ROLLBACK_GUARD_MIN_SHA}^{commit}" 2>/dev/null; then
      if ! git -C "$dir" merge-base --is-ancestor "$ROLLBACK_GUARD_MIN_SHA" "$target_full" 2>/dev/null; then
        printf '%s' "a cel regebbi mint a padlo-commit ($(_rg_short "$dir" "$ROLLBACK_GUARD_MIN_SHA")) -- alatta ujra elo a duplikalt update-health-watchdog rollback-hurok"
        return 0
      fi
    else
      echo "[rollback-guard] a padlo-commit ($ROLLBACK_GUARD_MIN_SHA) nincs meg ebben a repoban; a padlo-ellenorzes kimarad" >&2
    fi
  fi

  printf '%s' "$reason"
}

_rg_short() { git -C "$1" rev-parse --short "$2" 2>/dev/null || printf '%s' "$2"; }

# rollback_guard_recent_versions <install_dir> [count=5]
# Prints up to <count> DISTINCT commit SHAs, newest first BY ANCESTRY, drawn
# from the TO_SHA column of store/.update-history -- but ONLY from rows that
# represent a version the install is CONFIRMED to have run healthily on:
#   - `checkpoint`  -- an explicit known-good mark (recovery-prev-version.sh)
#   - `update`      -- a successful pull (update.sh), landed by definition
#   - `rollback` whose note STARTS WITH "auto-walk landed, healthy" -- the
#     walk itself confirmed health before writing this row
# NEVER:
#   - `rollback-refused`              -- a refusal, not a version anyone ran
#   - a plain `rollback` row          -- written BEFORE the health check, by
#                                        recovery-prev-version.sh's manual
#                                        rollback or by the walk's own
#                                        "exhausted, none healthy" row (fix
#                                        round 1, card 3fda34bc: this was the
#                                        defect CYBERSEC2 44397 F-1 and QA2
#                                        44400 both found -- a stale, unhealthy
#                                        rollback target was the NEWEST entry
#                                        by file position and got exempted)
# The current HEAD is dropped (rolling back to where you already are is not a
# candidate), and the surviving list is ordered by DISTANCE FROM HEAD (fewest
# commits first = newest), not by file position -- a file-position order can
# start a walk at the oldest candidate and then find every newer one "not an
# ancestor" once HEAD has moved there (CYBERSEC2 44397 F-1 observation P4). A
# candidate git cannot measure a distance for (e.g. forged, off-history) sorts
# last rather than being dropped here -- ancestry/floor are enforced by
# rollback_guard_check, not by this ordering step.
# One SHA per line; prints nothing if the file is absent/empty. `tac` reverses
# the append-only (oldest-first) file so ties break newest-written-first;
# `awk '!seen[$0]++'` dedupes keeping the first (file-order) occurrence.
rollback_guard_recent_versions() {
  local dir="$1" count="${2:-${ROLLBACK_GUARD_RECENT_COUNT:-5}}"
  local hist="$dir/store/.update-history"
  [ -s "$hist" ] || return 0
  local head; head="$(git -C "$dir" rev-parse HEAD 2>/dev/null || echo "")"
  local raw
  raw="$(tac "$hist" 2>/dev/null \
    | awk -F'\t' 'NF>=6 && (($2=="checkpoint"||$2=="update") || ($2=="rollback" && index($6,"auto-walk landed, healthy")==1)){print $5}' \
    | awk -v h="$head" 'h=="" || $0!=h' \
    | awk '!seen[$0]++')"
  [ -n "$raw" ] || return 0
  printf '%s\n' "$raw" | while IFS= read -r s; do
    [ -n "$s" ] || continue
    local d; d="$(git -C "$dir" rev-list --count "${s}..${head}" 2>/dev/null)"
    printf '%s %s\n' "${d:-999999}" "$s"
  done | sort -n -s -k1,1 | awk '{print $2}' | head -n "$count"
}

# _rg_in_recent <install_dir> <target_sha> [count=5]
# True iff target_sha is literally one of rollback_guard_recent_versions' output.
_rg_in_recent() {
  local dir="$1" target="$2" count="${3:-${ROLLBACK_GUARD_RECENT_COUNT:-5}}" s
  while IFS= read -r s; do
    [ -n "$s" ] && [ "$s" = "$target" ] && return 0
  done < <(rollback_guard_recent_versions "$dir" "$count")
  return 1
}

# rollback_guard_check <install_dir> <current_sha> <target_sha> [context]
# Returns 0 when the rollback may proceed. On refusal: returns 1, prints the
# reason, records a `rollback-refused` row in store/.update-history, appends to
# store/rollback-guard.log, and best-effort notifies the operator.
rollback_guard_check() {
  local dir="$1" cur="$2" target="$3" context="${4:-rollback}"
  local reason cfg
  # rollback_guard_reason is invoked via `$(...)`, which runs it in a SUBSHELL --
  # any variable it sets is gone the instant that subshell exits, so detecting
  # "did the distance-exemption just fire" cannot use a shared variable. Instead,
  # capture ITS stderr (where the advisory TAVOLSAG-MENTESSEG line is printed) to
  # a scratch file, re-emit it (so the message still reaches the caller exactly
  # as before), then grep that file for the marker. rollback_guard_reason() stays
  # untouched and still prints nothing durable on its own -- the DRY-RUN path
  # that calls it directly never goes through this relay and never writes a log.
  local _rg_relay; _rg_relay="$(mktemp 2>/dev/null)" || _rg_relay=""
  if [ -n "$_rg_relay" ]; then
    reason="$(rollback_guard_reason "$dir" "$cur" "$target" 2>"$_rg_relay")"
    cat "$_rg_relay" >&2
  else
    reason="$(rollback_guard_reason "$dir" "$cur" "$target")"
  fi
  local _rg_exempted=0
  [ -n "$_rg_relay" ] && grep -q 'TAVOLSAG-MENTESSEG' "$_rg_relay" 2>/dev/null && _rg_exempted=1
  [ -n "$_rg_relay" ] && rm -f "$_rg_relay"
  # Record a weakened configuration even when the rollback is ALLOWED -- that is
  # precisely the case where the trace matters afterwards.
  cfg="$(_rg_config_note)"
  if [ -n "$cfg" ]; then
    mkdir -p "$dir/store" 2>/dev/null || true
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] NON-DEFAULT-CONFIG ($context) $cfg" \
      >>"$dir/store/rollback-guard.log" 2>/dev/null || true
  fi
  # The distance-exemption weakens a real control (same reasoning as the
  # non-default-config trace above), so an exempted ALLOW is logged exactly
  # like a weakened config would be -- never silent, even though the outcome
  # is "allowed" rather than "refused" (card 3fda34bc). Logged (and exposed to
  # the caller via ROLLBACK_GUARD_LAST_EXEMPTED, fix round 1 JAVASLAT 1) only
  # once the FINAL decision is known (reason empty = truly allowed) -- the
  # exemption can still fire on the distance step and then be overridden by
  # the floor check below it; that case is a refusal, not an exempted allow,
  # and must not be logged or flagged as one.
  ROLLBACK_GUARD_LAST_EXEMPTED=0
  if [ "$_rg_exempted" = "1" ] && [ -z "$reason" ]; then
    mkdir -p "$dir/store" 2>/dev/null || true
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] DISTANCE-EXEMPT ($context) $cur -> $target :: recorded rollback point, distance rule waived" \
      >>"$dir/store/rollback-guard.log" 2>/dev/null || true
    ROLLBACK_GUARD_LAST_EXEMPTED=1
  fi
  [ -z "$reason" ] && return 0

  local line="[$(date '+%Y-%m-%d %H:%M:%S')] REFUSED ($context) $cur -> $target :: $reason"
  echo "[rollback-guard] MEGTAGADVA: $reason" >&2
  echo "[rollback-guard] a rendszer a jelenlegi verzion marad; kezi dontes kell (./recovery-prev-version.sh --list)" >&2
  mkdir -p "$dir/store" 2>/dev/null || true
  echo "$line" >>"$dir/store/rollback-guard.log" 2>/dev/null || true
  printf '%s\trollback-refused\t%s\t%s\t%s\t%s\n' \
    "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$context" "$cur" "$target" "$reason" \
    >>"$dir/store/.update-history" 2>/dev/null || true

  if [ "${ROLLBACK_GUARD_NOTIFY:-1}" = "1" ] && [ -f "$dir/scripts/notify.sh" ]; then
    bash "$dir/scripts/notify.sh" \
      "🛑 Rollback MEGTAGADVA ($context): $reason. A rendszer a jelenlegi verzion maradt, kezi dontes kell: ./recovery-prev-version.sh --list" \
      >/dev/null 2>&1 || true
  fi
  return 1
}

# rollback_guard_quarantine_stray <install_dir>
# Moves a stray store/update-health-watchdog.sh out of the way. That script was
# removed upstream (v1.23.1) in favour of the integrated store/update-finalize.sh
# and is the loop's second half: it re-reads the same stale target and rolls back
# again after every rollback that lands below the floor commit.
# Any tree new enough to run THIS file has the watchdog deliberately deleted, so
# a copy on disk is stray by construction -- untracked leftovers survive a
# checkout, which is exactly how it came back. Quarantined (moved + de-executed),
# not deleted, so the file is still inspectable afterwards.
rollback_guard_quarantine_stray() {
  local dir="${1:-.}"
  local stray="$dir/store/update-health-watchdog.sh"
  [ -e "$stray" ] || return 0
  local qdir="$dir/store/quarantine"
  mkdir -p "$qdir" 2>/dev/null || true
  local dest="$qdir/update-health-watchdog.sh.$(date +%Y%m%d-%H%M%S)"
  if mv "$stray" "$dest" 2>/dev/null; then
    chmod -x "$dest" 2>/dev/null || true
    echo "stray update-health-watchdog.sh karantenezve: $dest"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] QUARANTINED $stray -> $dest" >>"$dir/store/rollback-guard.log" 2>/dev/null || true
  else
    echo "stray update-health-watchdog.sh megvan, de nem sikerult karantenezni: $stray" >&2
    return 1
  fi
}

# ---- CLI --------------------------------------------------------------------
# Only runs when executed directly, never when sourced.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  _rg_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  case "${1:-}" in
    --check)
      _rg_cur="${3:-$(git -C "$_rg_dir" rev-parse HEAD 2>/dev/null || echo unknown)}"
      if rollback_guard_check "$_rg_dir" "$_rg_cur" "${2:-}" "cli"; then
        echo "[rollback-guard] OK: ${2:-} elfogadhato rollback-cel"
      else
        exit 1
      fi
      ;;
    --quarantine-stray)
      rollback_guard_quarantine_stray "${2:-$_rg_dir}"
      ;;
    --selftest)
      # Builds a throwaway repo so the guard's three rules are provable without
      # touching (or needing) the real install.
      _rg_tmp="$(mktemp -d)"
      trap 'rm -rf "$_rg_tmp"' EXIT
      git -C "$_rg_tmp" init -q
      git -C "$_rg_tmp" config user.email selftest@local
      git -C "$_rg_tmp" config user.name selftest
      for _i in $(seq 1 12); do
        echo "$_i" > "$_rg_tmp/f"
        git -C "$_rg_tmp" add f
        git -C "$_rg_tmp" commit -q -m "c$_i"
      done
      _rg_head="$(git -C "$_rg_tmp" rev-parse HEAD)"
      _rg_c10="$(git -C "$_rg_tmp" rev-parse HEAD~2)"
      _rg_c1="$(git -C "$_rg_tmp" rev-parse HEAD~11)"
      git -C "$_rg_tmp" checkout -q -b side HEAD~5
      echo side > "$_rg_tmp/g"; git -C "$_rg_tmp" add g; git -C "$_rg_tmp" commit -q -m side
      _rg_side="$(git -C "$_rg_tmp" rev-parse HEAD)"
      _rg_fail=0
      _rg_case() { # name expect_refused reason_substring target maxdist minsha
        local got
        got="$(ROLLBACK_GUARD_MAX_DISTANCE="$5" ROLLBACK_GUARD_MIN_SHA="$6" \
               rollback_guard_reason "$_rg_tmp" "$_rg_head" "$4")"
        if [ "$2" = "1" ] && [ -z "$got" ]; then
          echo "FAIL $1: engedelyezte, pedig meg kellett volna tagadni"; _rg_fail=1; return
        fi
        if [ "$2" = "0" ] && [ -n "$got" ]; then
          echo "FAIL $1: megtagadta ($got)"; _rg_fail=1; return
        fi
        if [ -n "$3" ] && ! printf '%s' "$got" | grep -q "$3"; then
          echo "FAIL $1: rossz indok ($got)"; _rg_fail=1; return
        fi
        echo "ok   $1"
      }
      _rg_case "kozeli os elfogadva"        0 ""            "$_rg_c10"  50 ""
      _rg_case "tul tavoli cel megtagadva"  1 "committal"   "$_rg_c1"    5 ""
      _rg_case "nem-os cel megtagadva"      1 "NEM ose"     "$_rg_side" 50 ""
      _rg_case "nemletezo cel megtagadva"   1 "nem letezik" "deadbeef"  50 ""
      _rg_case "ures cel megtagadva"        1 "ures SHA"    ""          50 ""
      _rg_case "padlo alatti cel megtagadva" 1 "padlo"      "$_rg_c1"   50 "$_rg_c10"
      _rg_case "padlo feletti cel elfogadva" 0 ""           "$_rg_head" 50 "$_rg_c10"

      # ---- distance-exemption via recorded rollback points (card 3fda34bc) ----
      mkdir -p "$_rg_tmp/store"
      # Use "$_rg_head~N" (a literal sha + relative suffix), not "HEAD~N" --
      # the "side" branch checkout above moved the working tree's HEAD, so a
      # literal "HEAD~N" here would resolve against the WRONG ref.
      _rg_c2="$(git -C "$_rg_tmp" rev-parse "${_rg_head}~9")"
      # Only _rg_c1 is recorded (newest-first: a real `update` row, then two
      # `checkpoint` rows -- a `rollback-refused` row must NOT count as recorded).
      {
        printf '%s\tcheckpoint\tmain\t%s\t%s\tc\n' "2020-01-01T00:00:00+0000" "$_rg_c1" "$_rg_c1"
        printf '%s\trollback-refused\tx\t%s\t%s\tstale\n' "2020-01-02T00:00:00+0000" "$_rg_head" "$_rg_c2"
        printf '%s\tupdate\tmain\t%s\t%s\tauto\n' "2020-01-03T00:00:00+0000" "$_rg_c1" "$_rg_head"
      } > "$_rg_tmp/store/.update-history"

      got="$(ROLLBACK_GUARD_MAX_DISTANCE=5 rollback_guard_reason "$_rg_tmp" "$_rg_head" "$_rg_c1")"
      if [ -n "$got" ]; then echo "FAIL recordolt tavoli cel elfogadva (mentesseg): megtagadta ($got)"; _rg_fail=1
      else echo "ok   recordolt tavoli cel elfogadva (mentesseg)"; fi

      got="$(ROLLBACK_GUARD_MAX_DISTANCE=5 rollback_guard_reason "$_rg_tmp" "$_rg_head" "$_rg_c2")"
      if [ -z "$got" ]; then echo "FAIL nem-recordolt tavoli cel tevesen engedve"; _rg_fail=1
      elif ! printf '%s' "$got" | grep -q "nincs az utolso"; then echo "FAIL nem-recordolt tavoli cel: rossz indok ($got)"; _rg_fail=1
      else echo "ok   nem-recordolt tavoli cel megtagadva (nincs listan)"; fi

      got="$(ROLLBACK_GUARD_MAX_DISTANCE=5 ROLLBACK_GUARD_MIN_SHA="$_rg_c2" rollback_guard_reason "$_rg_tmp" "$_rg_head" "$_rg_c1")"
      if [ -z "$got" ]; then echo "FAIL recordolt-de-padlo-alatti cel tevesen engedve (a padlo nem mentesithet)"; _rg_fail=1
      elif ! printf '%s' "$got" | grep -q "padlo"; then echo "FAIL recordolt-de-padlo-alatti cel: rossz indok ($got)"; _rg_fail=1
      else echo "ok   recordolt-de-padlo-alatti cel megtagadva (a mentesseg nem erinti a padlot)"; fi

      got="$(ROLLBACK_GUARD_MAX_DISTANCE=5 rollback_guard_reason "$_rg_tmp" "$_rg_head" "$_rg_side")"
      if [ -z "$got" ]; then echo "FAIL forgalt/nem-os cel tevesen engedve"; _rg_fail=1
      elif ! printf '%s' "$got" | grep -q "NEM ose"; then echo "FAIL forgalt/nem-os cel: rossz indok ($got)"; _rg_fail=1
      else echo "ok   forgalt/nem-os cel megtagadva (az os-ellenorzes nem mentesithet)"; fi

      # 6th-and-older recorded entry gets no exemption even though it is genuinely recorded.
      _rg_tmp2="$(mktemp -d)"
      git -C "$_rg_tmp2" init -q
      git -C "$_rg_tmp2" config user.email selftest@local
      git -C "$_rg_tmp2" config user.name selftest
      for _i in $(seq 1 70); do echo "$_i" > "$_rg_tmp2/f"; git -C "$_rg_tmp2" add f; git -C "$_rg_tmp2" commit -q -m "c$_i"; done
      _rg2_head="$(git -C "$_rg_tmp2" rev-parse HEAD)"
      _rg2_6th="$(git -C "$_rg_tmp2" rev-parse HEAD~60)"
      mkdir -p "$_rg_tmp2/store"
      # Written oldest-event-first (as a real history file grows): the earliest
      # recorded checkpoint points to the OLDEST commit, the latest recorded
      # checkpoint to the NEWEST -- so after tac reverses it, HEAD~10 comes out
      # first (newest recorded) and HEAD~60 last (6th, oldest recorded).
      for _n in 60 50 40 30 20 10; do
        printf '%s\tcheckpoint\tmain\t%s\t%s\tc\n' "2020-01-01T00:00:0${_n: -1}+0000" "$(git -C "$_rg_tmp2" rev-parse "HEAD~$_n")" "$(git -C "$_rg_tmp2" rev-parse "HEAD~$_n")"
      done > "$_rg_tmp2/store/.update-history"
      got="$(ROLLBACK_GUARD_MAX_DISTANCE=5 rollback_guard_reason "$_rg_tmp2" "$_rg2_head" "$_rg2_6th")"
      _rg_fail_cleanup() { rm -rf "$_rg_tmp2"; }
      if [ -z "$got" ]; then echo "FAIL 6. (regi, nem a top-5-ben) recordolt cel tevesen mentesitve"; _rg_fail=1; _rg_fail_cleanup
      else echo "ok   6. recordolt cel NEM mentesitve (csak az utolso 5)"; _rg_fail_cleanup; fi

      [ "$_rg_fail" = "0" ] && echo "[rollback-guard] selftest OK"
      exit "$_rg_fail"
      ;;
    *)
      grep '^#' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 2
      ;;
  esac
fi
