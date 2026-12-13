#!/bin/bash
# Marveen Updater

set -e

BOLD='\033[1m'
GREEN='\033[0;32m'
RED='\033[0;31m'
ORANGE='\033[0;33m'
DIM='\033[2m'
NC='\033[0m'

INSTALL_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$INSTALL_DIR"
# Card 508153a9: the shared state-based node_modules check, same implementation fleet-test.sh uses
# for the identical symlink-vs-npm-ci decision. Overridable so a test can point it at a scratch
# fixture without touching $INSTALL_DIR itself.
NODE_MODULES_STALE_CHECK_PY="${NODE_MODULES_STALE_CHECK_PY:-$INSTALL_DIR/store/node-modules-stale-check.py}"

# HOSTINGERDOCKER1107: in the container the image owns the code (docker/code-sync.py) and the claude CLI version; a
# git pull here would be overwritten by the next start, or fail on a tree with no .git. Update with a new image.
if [ -f "$INSTALL_DIR/.env" ] && grep -qx 'MARVEEN_DEPLOYMENT=docker' "$INSTALL_DIR/.env"; then
  echo "This Marveen runs in a container, and its image owns the version: update it with a new image"
  echo "(docker compose pull && docker compose up -d). update.sh does nothing here."
  exit 3
fi
# ── Language (saved by installer, falls back to HU) ──────────────────────────
MARVEEN_LANG="$(cat "${INSTALL_DIR}/.lang" 2>/dev/null || echo hu)"
export MARVEEN_LANG
# shellcheck source=install-lang.sh
source "$(dirname "$0")/install-lang.sh"

# --- Rollback distance-guard (card 980454f7) ---------------------------------
# Every auto-rollback below must clear store/rollback-guard.sh first: ancestor of
# HEAD, within 50 commits, above the update-health-watchdog floor. Incident
# 2026-08-06: a stale target rolled the live install back 529 commits, three
# times in a row, each one logged as a success.
# The guard missing is itself the anomaly this exists to catch, so the fallback
# refuses rather than waving the rollback through -- a refused rollback leaves a
# visibly broken version someone fixes today, a wrong one leaves a plausible old
# version nobody notices for two weeks.
if [ -r "$INSTALL_DIR/store/rollback-guard.sh" ]; then
  # shellcheck source=store/rollback-guard.sh
  source "$INSTALL_DIR/store/rollback-guard.sh"
else
  rollback_guard_check() {
    echo "[rollback-guard] MEGTAGADVA: store/rollback-guard.sh hianyzik, a rollback-cel nem ellenorizheto" >&2
    return 1
  }
fi

# --- Outcome reporting (kills the false-success UI) ---------------------------
RESULT_STATUS="failed"
RESULT_PHASE="init"
RESULT_MSG=""
RESULT_FILE="$INSTALL_DIR/store/update.last-result"
# Once the restart is handed off to the detached finalizer, that process owns
# the outcome file. update.sh may be reaped mid-restart on Linux (dashboard
# cgroup teardown), so its EXIT trap must NOT clobber the finalizer's verdict.
FINALIZE_LAUNCHED=0

_json_escape() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "$1"; }

write_result() {
  local code="${1:-$?}"
  [ "$FINALIZE_LAUNCHED" = "1" ] && return 0
  mkdir -p "$INSTALL_DIR/store" 2>/dev/null || true
  printf '{"status":%s,"phase":%s,"code":%s,"old":%s,"new":%s,"message":%s,"ts":%s}\n' \
    "$(_json_escape "$RESULT_STATUS")" "$(_json_escape "$RESULT_PHASE")" "$code" \
    "$(_json_escape "${OLD_VERSION:-unknown}")" "$(_json_escape "${NEW_VERSION:-unknown}")" \
    "$(_json_escape "$RESULT_MSG")" "$(date +%s)" > "$RESULT_FILE" 2>/dev/null || true
}

retry() {
  local tries="$1" pause="$2"; shift 2
  local i=1 rc=0
  while true; do
    rc=0; "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    # UPDOOMNPMCI926: return the LAST attempt's exit code, not a flat 1 -- a
    # caller that must tell an OOM kill (137) from a lockfile error needs it.
    if [ "$i" -ge "$tries" ]; then return "$rc"; fi
    echo -e "  ${DIM}retry $i/$tries...${NC}"; sleep "$pause"; pause=$(( pause * 2 )); i=$(( i + 1 ))
  done
}

# #950: the honest test that the better-sqlite3 native binding is usable is
# whether it LOADS, not whether a rebuild exited 0. better-sqlite3 13.x ships a
# Node-API prebuilt binary (stable ABI), so a plain install/rebuild uses the
# prebuild and there is nothing to compile per Node version.
native_module_loads() {
  node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1
}

health_ok() {
  local port="${WEB_PORT:-3420}" i=0
  while [ "$i" -lt 20 ]; do
    if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${port}/" 2>/dev/null; then return 0; fi
    sleep 1; i=$(( i + 1 ))
  done
  return 1
}
# ─────────────────────────────────────────────────────────────────────────────


# --- Optional modes (CLI flags or env vars) ---------------------------------
# The default run is unchanged: it pulls, installs deps, and seeds only the
# fleet skills/tasks that are MISSING (skip-if-exists), never touching copies
# the operator already has.
#
#   --reseed-fleet  (RESEED_FLEET=1)   Force-refresh the fleet-canonical seeds
#       (seed-skills/ + seed-scheduled-tasks/) to the repo's current version,
#       overwriting the already-installed copies. This is how a corrected
#       canonical seed -- e.g. a security/identity cleanup -- reaches installs
#       that already seeded the old one. User-authored skills/tasks (anything
#       NOT present under seed-*) are never touched. Runs even when the code is
#       already up to date.
#   --regen-claudemd  (REGEN_CLAUDEMD=1)   Re-render the main CLAUDE.md from
#       templates/CLAUDE.md.template using this install's .env identity. Opt-in
#       and backed up first, because the operator may have hand-edited it.
RESEED_FLEET="${RESEED_FLEET:-0}"
REGEN_CLAUDEMD="${REGEN_CLAUDEMD:-0}"
#   --rebuild  (FORCE_REBUILD=1)   Force a rebuild + restart even when the code
#       is already up to date. Manual escape hatch for the case where the
#       compiled dist/ is stale relative to the checked-out source (see the
#       build-marker self-heal in the already-latest branch below). The marker
#       normally heals this automatically; --rebuild is the explicit override.
FORCE_REBUILD="${FORCE_REBUILD:-0}"
#   POST_MERGE_MODE=1 (env only, no CLI flag -- set by the dashboard's
#       POST /api/updates/apply repo=upstream handler after it has already
#       fetched+merged upstream/main directly). HEAD is already where it needs
#       to be, so skip the ahead-check + `git pull` below (HEAD being ahead of
#       origin is the EXPECTED result of that merge, not the divergence the
#       ahead-check guards against) and go straight to dep-install/build/
#       restart with the already-current HEAD. POST_MERGE_OLD_SHA is the
#       PRE-MERGE sha (captured by the caller before HEAD moved), used as the
#       rollback/dep-diff baseline in place of the normal pre-pull OLD_VERSION.
POST_MERGE_MODE="${POST_MERGE_MODE:-0}"
POST_MERGE_OLD_SHA="${POST_MERGE_OLD_SHA:-}"
for arg in "$@"; do
  case "$arg" in
    --reseed-fleet|--security-reseed) RESEED_FLEET=1 ;;
    --regen-claudemd) REGEN_CLAUDEMD=1 ;;
    --rebuild) FORCE_REBUILD=1 ;;
  esac
done

# Pin Node to the version the RUNNING dashboard service uses, so the native
# better-sqlite3 rebuild yields a binding the service node can load. The old
# hardcoded nvm version disagreed with .nvmrc (22) and package.json engines
# (<24); compiling for the wrong ABI crash-looped the service. Resolution:
#   1) the node exe of the live dashboard process; 2) .nvmrc via nvm; 3) PATH node.
# `ps -o comm=` is tried FIRST because it is the only method that needs no extra
# binary and works on both platforms. lsof is NOT on the default PATH on macOS
# (it lives in /usr/sbin, which login shells omit), so `command -v lsof` failed
# there, /proc does not exist, and a Homebrew-node box with no ~/.nvm fell all
# the way through to PATH node -- a different major than the service, which is
# exactly the ABI mismatch this function exists to prevent.
resolve_service_node_dir() {
  local pid exe
  pid="$(pgrep -f "$INSTALL_DIR/dist/index.js" 2>/dev/null | head -n1)"
  if [ -n "$pid" ]; then
    exe="$(ps -o comm= -p "$pid" 2>/dev/null | sed 's/^ *//;s/ *$//')"
    case "$exe" in /*) ;; *) exe="" ;; esac
    if [ -z "$exe" ]; then
      for _lsof in lsof /usr/sbin/lsof /usr/bin/lsof; do
        command -v "$_lsof" >/dev/null 2>&1 || continue
        exe="$("$_lsof" -p "$pid" -Fn 2>/dev/null | awk '/\/node$/{print substr($0,2); exit}')"
        [ -n "$exe" ] && break
      done
    fi
    [ -z "$exe" ] && [ -r "/proc/$pid/exe" ] && exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null)"
    if [ -n "$exe" ] && [ -x "$exe" ]; then printf '%s\texe\n' "$(dirname "$exe")"; return 0; fi
  fi
  local want=""
  [ -f "$INSTALL_DIR/.nvmrc" ] && want="$(tr -d ' \n' < "$INSTALL_DIR/.nvmrc")"
  if [ -n "$want" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then
    local cand
    cand="$(ls -d "$HOME"/.nvm/versions/node/v"$want"* 2>/dev/null | sort -V | tail -n1)"
    [ -n "$cand" ] && [ -x "$cand/bin/node" ] && { printf '%s\tnvmrc\n' "$cand/bin"; return 0; }
  fi
  # Homebrew keg-only node@N. Without this, a Mac that installs node via brew
  # (no ~/.nvm at all) has no way to reach the pinned major while the service
  # is stopped -- the one moment an update most needs the pin.
  if [ -n "$want" ]; then
    local brew_dir
    for brew_dir in /opt/homebrew/opt/node@"$want"/bin /usr/local/opt/node@"$want"/bin; do
      [ -x "$brew_dir/node" ] && { printf '%s\tbrew\n' "$brew_dir"; return 0; }
    done
  fi
  return 1
}
# The resolver returns "<dir>\t<source>". The source decides what we may CLAIM
# (NODEPINMAC921, 2026-09-21, external report + own re-measure): on macOS the
# exe detection routinely comes back empty (ps -o comm= gives a bare "node",
# /proc does not exist, lsof can be unavailable), so the pin falls back to
# .nvmrc -- and this block used to print "matches the running dashboard"
# regardless. That sentence was not measured in the fallback branches. The
# reporter lost 16 hours of scheduler time to it: better-sqlite3 was built
# for the .nvmrc node while launchd started the service with another major.
# The pin itself is unchanged; only the false confirmation goes.
_node_pin="$(resolve_service_node_dir || true)"
NODE_PIN_DIR="${_node_pin%%$'\t'*}"
NODE_PIN_SOURCE="${_node_pin#*$'\t'}"
[ "$NODE_PIN_SOURCE" = "$_node_pin" ] && NODE_PIN_SOURCE=""
if [ -n "$NODE_PIN_DIR" ] && [ -x "$NODE_PIN_DIR/node" ]; then
  export PATH="$NODE_PIN_DIR:$PATH"
  case "$NODE_PIN_SOURCE" in
    exe)
      echo -e "  ${DIM}Node pin: $(node -v) (matches the running dashboard, better-sqlite3 ABI)${NC}" ;;
    nvmrc)
      echo -e "  ${DIM}Node pin: $(node -v) (from .nvmrc via nvm -- the running dashboard's node exe could NOT be detected, so this is not a measured match; if the service unit starts a different node major, better-sqlite3 will not load)${NC}" ;;
    brew)
      echo -e "  ${DIM}Node pin: $(node -v) (from Homebrew node@$(tr -d ' \n' < "$INSTALL_DIR/.nvmrc" 2>/dev/null) -- the running dashboard's node exe could NOT be detected, so this is not a measured match; if the service unit starts a different node major, better-sqlite3 will not load)${NC}" ;;
    *)
      echo -e "  ${DIM}Node pin: $(node -v) (source unknown -- not a measured match with the running dashboard)${NC}" ;;
  esac
fi

# Pidfile gate. The dashboard's /api/updates/apply creates
# store/update.pid atomically with O_EXCL before spawning this script,
# so a concurrent second click cannot race past the gate. Here we just
# overwrite the dashboard's placeholder with our own PID plus a start
# epoch (ms), and arrange to clean up on exit. Format:
#   <pid>\n<start-epoch-ms>\n
# The epoch lets checkNoConcurrentUpdate treat a pidfile older than
# one hour as stale, which guards against PID recycling after a
# SIGKILL / power loss left the file behind.
UPDATE_PIDFILE="$INSTALL_DIR/store/update.pid"
mkdir -p "$(dirname "$UPDATE_PIDFILE")"
# Atomic rename so a concurrent reader never sees a half-written file:
# write to .tmp in the same directory, then mv (rename is atomic on
# the same filesystem on macOS / Linux).
UPDATE_PIDFILE_TMP="$UPDATE_PIDFILE.$$.tmp"
# If the tmp-write itself fails before we own the pidfile, the dashboard
# still holds its placeholder lock. Clean up only the tmp file if it
# leaked; leave the dashboard's pidfile alone so the lock does not
# disappear on a write error.
trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE_TMP"; touch "$INSTALL_DIR/store/.node-modules-sanctioned-write-end" 2>/dev/null || true' EXIT
# Wall-clock epoch in ms for the pidfile's second line. date +%s%3N is
# GNU-only: on BSD (macOS) %3N is no conversion at all, and uutils
# coreutils (the Rust date, 0.8.0) ignores the width and prints the full
# nanoseconds, 19 digits, which checkNoConcurrentUpdate read as a start
# far in the future, so a stale pidfile never aged out (card 48612d05).
# Only an exactly 13-digit value is taken as ms (good until the year
# 2286); anything else falls back to seconds * 1000. One-second
# granularity is plenty for an hour-level age cutoff, and the fallback
# never prints an empty line, which the helper would read as a legacy
# pidfile without age info (alive-probe only, no age cutoff).
update_pidfile_epoch_ms() {
  local ms
  ms=$(date +%s%3N 2>/dev/null) || ms=""
  if [[ "$ms" =~ ^[0-9]{13}$ ]]; then
    printf '%s\n' "$ms"
  else
    printf '%s\n' "$(( $(date +%s) * 1000 ))"
  fi
}
{
  echo "$$"
  update_pidfile_epoch_ms
} > "$UPDATE_PIDFILE_TMP"
mv "$UPDATE_PIDFILE_TMP" "$UPDATE_PIDFILE"
# Only after mv succeeds do we own the lock; extend the trap to remove
# the final pidfile too. Until this point a mv failure left the
# dashboard's placeholder intact for its normal age-based recovery.
trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP"; touch "$INSTALL_DIR/store/.node-modules-sanctioned-write-end" 2>/dev/null || true' EXIT

# Tee the full run into store/update.log so failures are inspectable
# after the fact. The dashboard launches this script detached with
# stdio: 'ignore', so without the log there is no record of why a
# run exited non-zero.
#
# Size-based rotation: if the log is over 1 MiB, roll once to .1 and
# start fresh. No dated history, no cap on .1, just enough to keep
# the store/ directory bounded while preserving one prior run.
UPDATE_LOG="$INSTALL_DIR/store/update.log"
mkdir -p "$(dirname "$UPDATE_LOG")"
if [ -f "$UPDATE_LOG" ]; then
  LOG_SIZE=$(wc -c <"$UPDATE_LOG" 2>/dev/null | tr -d ' ')
  if [ -n "$LOG_SIZE" ] && [ "$LOG_SIZE" -gt 1048576 ]; then
    mv "$UPDATE_LOG" "$UPDATE_LOG.1" 2>/dev/null || true
  fi
fi
# Pre-touch the log before the tee redirect. If the filesystem is
# read-only or out of inodes, fail here with a clear message on the
# caller's stderr instead of blowing up later via SIGPIPE when tee
# cannot open its target and the next echo writes to a closed pipe.
if ! : >> "$UPDATE_LOG" 2>/dev/null; then
  echo "HIBA: nem lehet irni a naplofajlba: $UPDATE_LOG" >&2
  echo "       ellenorizd a store/ jogosultsagait es szabad helyet." >&2
  exit 4
fi
# Redirect stdout+stderr through tee. When this shell exits, the
# write-end of the pipe closes, tee reads EOF, flushes its buffer,
# and exits -- so no explicit wait is needed.
exec > >(tee -a "$UPDATE_LOG") 2>&1

echo ""
if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
  echo -e "${BOLD}Marveen update...${NC} [$(date -u +%Y-%m-%dT%H:%M:%SZ)]"
else
  echo -e "${BOLD}Marveen frissítés...${NC} [$(date -u +%Y-%m-%dT%H:%M:%SZ)]"
fi
echo ""

# DOCKERSEEDREFRESH1108: the seed-refresh rules live in scripts/lib/seed-refresh.sh (shared with the Docker image). Loaded
# here, BEFORE the pull, so the run that pulls keeps executing the old update.sh with the old rules; the next run gets
# the new pair. Without it (a torn checkout) only the seed refresh is skipped (run_seed_refresh says so).
if [ -f "$INSTALL_DIR/scripts/lib/seed-refresh.sh" ]; then
  # shellcheck source=scripts/lib/seed-refresh.sh
  . "$INSTALL_DIR/scripts/lib/seed-refresh.sh" || true
fi

# Guard 1: derive the release branch from the current checkout and refuse
# only a detached HEAD. The pull below targets origin/<CURRENT_BRANCH>, so
# an install tracking any release branch (main, develop, ...) self-updates
# instead of being hardcoded to main. A detached HEAD is the one state with
# no branch to pull, so it is still rejected. Because the dashboard launches
# this script detached with stdio: 'ignore', a silent non-zero exit would be
# invisible to the operator (the UI just reloads on the same pending-commit
# list), so the guards exit with a readable message. The same detached-HEAD
# pre-check also exists server-side in /api/updates/apply as a 409;
# this is defense-in-depth for manual invocations.
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [ "$CURRENT_BRANCH" = "HEAD" ] || [ -z "$CURRENT_BRANCH" ]; then
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}ERROR:${NC} The repo is in detached-HEAD state."
  else
    echo -e "${RED}HIBA:${NC} A repo detached-HEAD állapotban van."
  fi
  # SHALLOWGUARD921: a `git checkout main` tanacs egy SHALLOW, tagre allitott
  # klonon biztosan elbukik, es ez a Docker image-bol telepitett peldany alap-
  # allapota. Merve 2026-09-21 egy eldobhato `git clone --depth 1 --branch v1.37.0`
  # klonon: `.git/shallow` letezik, egyetlen ref van (`refs/tags/v1.37.0`), nulla
  # remote-tracking ag, es a `git checkout main` `error: pathspec 'main' did not
  # match any file(s) known to git`-tel all meg (exit 1).
  #
  # ES A `git fetch --unshallow origin` ONMAGABAN NEM ELEG (ugyanott merve): a
  # klon fetch-refspec-je `+refs/tags/<tag>:refs/tags/<tag>`, tehat az unshallow
  # csak TAGEKET hoz, ag-refet nem, es a checkout UTANA IS elbukik (exit 1). A
  # refspec kiterjesztese nelkul nincs honnan elojonnie az agnak.
  #
  # A merve mukodo sorrend (exit 0, ag=main, shallow=false a vegen):
  #   git remote set-branches origin <ag> && git fetch --unshallow origin && git checkout <ag>
  #
  # AMIT A FELHASZNALO TUDJON (a #1438 review-lelete): a `set-branches`
  # LECSERELI a fetch-refspecet, nem HOZZAFUZ -- a klon eredeti
  # `+refs/tags/<tag>:refs/tags/<tag>` sora kiesik. Az update-utra artalmatlan
  # (az ag-refbol dolgozik), de ez a parancs maradando config-valtozas.
  #
  # BRANCHHEAL925 (2026-09-25, #1566): the advice below is no longer the bare
  # `git checkout main`. On an install with two remotes that both carry main
  # (origin plus a fork) that form exits 128 -- git cannot infer which to
  # follow -- and `checkout -b main --track origin/main` works exactly ONCE,
  # failing on every install that has healed before. `git switch main ||
  # git switch -c main --track origin/main` covers both states, and it is the
  # same command the dashboard hands the user (web/app.js BRANCH_HEAL_COMMAND).
  # The SHALLOW limitation above is unchanged by that: with no branch refs
  # there is nothing for either form to switch TO, which is why the fetch
  # steps still come first here.
  if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ] || [ -f .git/shallow ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo "       This is a SHALLOW clone with no branch refs, so no switch to main can work here yet."
      echo "       Fetch the release branch first, then switch to it:"
    else
      echo "       Ez egy SHALLOW klon, ag-ref nelkul, tehat main-re valtani itt meg semmivel nem lehet."
      echo "       Eloszor hozd le a release branchet, es csak utana valts ra:"
    fi
    echo "         git remote set-branches origin main"
    echo "         git fetch --unshallow origin"
    echo "         git switch main || git switch -c main --track origin/main"
  else
    # NYELV-AG (UPDATEENHU921, 2026-09-21). Korabban ez a ket sor EN nyelven is
    # MAGYARUL ment, mikozben a folotte allo HIBA/ERROR fejlec helyesen valtott.
    # A #1438-ban szandekosan maradt igy, mert a kartya a regresszio-merest a
    # valtozatlan HU alakra kotte ki; a HU szoveg itt BAJTRA ugyanaz maradt.
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo "       Switch to a release branch, then you can start the update again, e.g.:"
    else
      echo "       Allj at egy release branchre, majd indithatod ujra a frissitest, pl.:"
    fi
    echo "         git switch main || git switch -c main --track origin/main"
  fi
  exit 2
fi
# The branch must exist on origin, otherwise 'git pull' below cannot find a
# ref to fast-forward to (e.g. a local-only feature branch). Fail early with
# a clear message instead of letting set -e abort mid-run.
if ! git ls-remote --exit-code --heads origin "$CURRENT_BRANCH" >/dev/null 2>&1; then
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}ERROR:${NC} Branch '${CURRENT_BRANCH}' does not exist on origin."
  else
    echo -e "${RED}HIBA:${NC} A '${CURRENT_BRANCH}' branch nem létezik az origin-on."
  fi
  # UGYANAZ A LELET, A TESTVER-KAPUN (UPDATEENHU921): a fenti ERROR/HIBA fejlec
  # nyelvfuggo volt, az alatta allo ket sor nem. Ugyanabban a kepernyoben all,
  # mint a Guard 1 uzenete, ezert a ketto EGYUTT valt nyelvet -- egy felig javitott
  # kepernyo rosszabb, mint egy egyseges magyar.
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo "       You can only update from a branch that also exists on origin (a tracked branch)."
    echo "       Switch to a release branch, e.g.:"
  else
    echo "       Csak az origin-on is meglevo (kovetett) branchrol lehet frissiteni."
    echo "       Allj at egy release branchre, pl.:"
  fi
  echo "         git switch main || git switch -c main --track origin/main"
  exit 2
fi

# --- Mandatory pre-update checkpoint (card ae071239, Peti request 2026-09-13) ------------------
# Peti's literal ask: a checkpoint of the LOCAL version must exist BEFORE the update proceeds,
# guaranteed by ORDER, not just an after-the-fact log line. Until now update.sh only wrote a
# rollback point (FROM/TO) AFTER `git pull` already succeeded (further below) -- the change had
# already happened by then, so a crash mid-pull (network cut, disk full) left no recorded point
# to roll back to at all. recovery-prev-version.sh already has a non-destructive `checkpoint`
# action (just appends a row to store/.update-history); this is its first call from update.sh's
# own normal run, placed before Guard 2's dirty-check/stash and before the pull, so it always
# runs before any change this script makes.
#
# Fail-closed by construction, not by an added check: this script and recovery-prev-version.sh
# both run under `set -e`, so a failed checkpoint write (disk full, permissions) returns
# non-zero and aborts THIS script right here, before git pull/build/restart ever run.
#
# Skipped under POST_MERGE_MODE: there the caller (dashboard's /api/updates/apply) already
# fetched+merged upstream BEFORE invoking this script and already recorded its own rollback
# point (recordUpdateHistory() in src/web/routes/updates.ts, note "upstream-merge") -- HEAD has
# already moved by the time this script starts, so a checkpoint here would record the WRONG
# (post-merge) commit as the "pre-update" point.
if [ "$POST_MERGE_MODE" != "1" ]; then
  RESULT_PHASE="checkpoint"
  "$INSTALL_DIR/recovery-prev-version.sh" checkpoint "pre-update auto"
fi

# Card ddea2bb5: arm the node_modules write-detector's sanction window HERE, after preflight
# (version/rollback-distance checks above, the mandatory checkpoint just above) has already
# decided this run will proceed -- not at the top of the script (CYBERSEC/CYBERED finding on
# the earlier version of this line: arming unconditionally at the very top left an open window
# on every invocation, including one that refuses before doing anything). The matching END
# touch lives in every EXIT trap below (scripts/node-modules-integrity-guard.sh treats an
# unterminated START as stale after SANCTION_WINDOW_SEC and alerts instead of sanctioning, so a
# crash between here and the first EXIT trap assignment at worst opens a bounded, self-closing
# window, never a silent permanent one). Never fails the run (best-effort touch only).
touch "$INSTALL_DIR/store/.node-modules-sanctioned-write-start" 2>/dev/null || true

# Guard 2: refuse to run with a dirty tracked working tree.
# Untracked files (CLAUDE.md.backup-*, SOUL.md mid-edit, agent-generated
# scratchpads) are allowed -- the --untracked-files=no flag excludes
# them. Only staged or unstaged modifications to already-tracked files
# are a block.
#
# AUTO_STASH=1 (set by the dashboard's "Frissítés stash-elve" button)
# turns the block into a managed stash + pop pattern: stash before
# pulling, restore after a successful update. If the pop conflicts with
# the upstream change, pop_auto_stash() below puts the conflicted paths back
# to the upstream version, KEEPS the stash entry in `git stash list` (git
# never drops a stash whose pop failed), and makes the outcome a loud
# non-success. The old wording here ("we drop the stash and emit a warning")
# was wrong twice: nothing was dropped, and the conflict markers were left in
# the working tree (ANETTUPDATESTASH1102).
STASHED_AUTO=0
# INSTALLDIRTYTREE1103: first undo the drift the INSTALL itself left in tracked
# files (the reformatted .claude/settings.json, the Bridge's headless installer,
# the npm lock line). Only provably generated changes are restored; anything a
# human changed stays and meets the guard below as before. Best effort: a
# missing python3 or a failing helper never blocks the update.
if [ -f "$INSTALL_DIR/scripts/install-drift-repair.py" ] && command -v python3 >/dev/null 2>&1; then
  python3 "$INSTALL_DIR/scripts/install-drift-repair.py" --install-dir "$INSTALL_DIR" 2>&1 | sed 's/^/  /' || true
fi
# HEARTBEAT.md is rewritten by the agent every heartbeat tick (self-modifying).
# Exclude it from the dirty check; the preflight ignores it too. It will be
# auto-overwritten on the next heartbeat anyway, so no data loss.
DIRTY=$(git status --porcelain --untracked-files=no | grep -vE ' HEARTBEAT\.md$' | head -n 1)
if [ -n "$DIRTY" ]; then
  if [ "${AUTO_STASH:-0}" = "1" ]; then
    echo -e "  Lokalis valtozasok stash-elve (auto-stash)..."
    # NOTE: no --keep-index. --keep-index re-applies staged changes back into
    # the working tree after stashing, which leaves the tree dirty and makes the
    # `git pull --ff-only` below fail with "local changes would be overwritten"
    # -> set -e aborts before the pop, orphaning the stash. Plain `git stash push`
    # reverts tree AND index to HEAD, so the ff-only pull succeeds and the pop
    # restores everything after.
    #
    # -u (include untracked): an untracked local file that collides with an
    # incoming tracked path aborts `git pull` ("untracked working tree files
    # would be overwritten"). Stashing untracked files too moves them out of
    # the way for the pull and restores them on pop. Gitignored files (store/,
    # dist/, .env) are NOT touched by -u (that needs -a), so runtime data is safe.
    if ! git stash push -u -m "marveen-update-auto-stash $(date +%Y%m%d-%H%M%S)"; then
      if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
        echo -e "${RED}ERROR:${NC} Auto-stash failed. Check: git status"
      else
        echo -e "${RED}HIBA:${NC} Auto-stash sikertelen. Nézd meg: git status"
      fi
      exit 3
    fi
    STASHED_AUTO=1
  else
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} The working tree has uncommitted changes."
    else
      echo -e "${RED}HIBA:${NC} A working tree módosult állapotban van."
    fi
    echo "       Commitold vagy stasheld a valtozasokat, majd indithatod ujra:"
    echo "         git stash"
    exit 3
  fi
fi

# ANETTUPDATESTASH1102 (field report, 2026-11-02): a dashboard "stash + update"
# run whose pop conflicted left <<<<<<< markers in the TRACKED
# .claude/settings.json and install-macos.sh, printed one FIGYELEM line, and
# restarted the services anyway. Claude Code does not load an invalid
# settings.json, so every project-scope hook in it (email approval, outgoing
# copy gate) silently stopped running, while the update reported success.
#
# pop_auto_stash() is the single pop for both restore points. On a failed pop:
#   - every conflicted path goes back to the upstream (HEAD) version, so no
#     tracked file is left with conflict markers in it;
#   - the index is reset (a conflicted pop leaves the cleanly merged part
#     staged); the working tree keeps those cleanly restored local changes;
#   - the stash entry stays in `git stash list` -- it is the operator's only
#     copy of the conflicted local edits -- and is named in the outcome;
#   - UPDATE_WARN is set, which turns the final verdict into "warning".
# A pop that git refused because an untracked file of the stash is in the way
# ("already exists, no checkout") is NOT all-or-nothing (Dani, measured on git
# 2.50.1): the TRACKED edits come back, the untracked ones do not, and the
# stash is kept. So the outcome never says "nothing came back"; it lists, per
# path, what is in the working tree now and what is only in the stash
# (stash_restore_report).
STASH_POP_FAILED=0
STASH_CONFLICT_PATHS=""
UPDATE_WARN=""
add_update_warn() { UPDATE_WARN="${UPDATE_WARN:+$UPDATE_WARN }$1"; }
# Per path of the kept stash (stash@{0}, the one whose pop just failed): is the
# stashed version in the working tree now, or only in the stash? Tracked paths
# compare against stash@{0}, untracked ones against its third parent. A path
# the stash deleted is skipped (nothing to put back).
STASH_RESTORED=""
STASH_NOT_RESTORED=""
stash_restore_report() {
  local p src
  STASH_RESTORED=""; STASH_NOT_RESTORED=""
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    git cat-file -e "stash@{0}:$p" 2>/dev/null || continue
    if [ -f "$p" ] && git show "stash@{0}:$p" 2>/dev/null | cmp -s - "$p"; then
      STASH_RESTORED="${STASH_RESTORED:+$STASH_RESTORED, }$p"
    else
      STASH_NOT_RESTORED="${STASH_NOT_RESTORED:+$STASH_NOT_RESTORED, }$p"
    fi
  done < <(git stash show --name-only 'stash@{0}' 2>/dev/null)
  if git rev-parse -q --verify 'stash@{0}^3' >/dev/null 2>&1; then
    while IFS= read -r p; do
      [ -n "$p" ] || continue
      src="stash@{0}^3:$p"
      if [ -f "$p" ] && git show "$src" 2>/dev/null | cmp -s - "$p"; then
        STASH_RESTORED="${STASH_RESTORED:+$STASH_RESTORED, }$p"
      else
        STASH_NOT_RESTORED="${STASH_NOT_RESTORED:+$STASH_NOT_RESTORED, }$p"
      fi
    done < <(git ls-tree -r --name-only 'stash@{0}^3' 2>/dev/null)
  fi
  return 0
}
pop_auto_stash() {
  if git stash pop; then
    STASHED_AUTO=0
    return 0
  fi
  # Handled here: the entry stays in `git stash list`; never pop it twice.
  STASHED_AUTO=0
  STASH_POP_FAILED=1
  local conflicted p
  conflicted="$(git diff --name-only --diff-filter=U 2>/dev/null)"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if git cat-file -e "HEAD:$p" 2>/dev/null; then
      git checkout HEAD -- "$p" >/dev/null 2>&1 || true
    else
      # Upstream deleted it; the operator's copy is still in the stash.
      git rm -q -f -- "$p" >/dev/null 2>&1 || true
    fi
  done <<< "$conflicted"
  git reset -q >/dev/null 2>&1 || true
  STASH_CONFLICT_PATHS="$(printf '%s\n' "$conflicted" | sed '/^$/d' | paste -sd, - | sed 's/,/, /g')"
  stash_restore_report
  if [ -n "$STASH_CONFLICT_PATHS" ]; then
    add_update_warn "A helyi valtozasok visszatetele utkozott, ezek a fajlok a frissitett (upstream) valtozatukon maradtak: ${STASH_CONFLICT_PATHS}."
  else
    add_update_warn "A git nem tudta az osszes helyi valtozast visszatenni (pl. egy fajl mar ott volt)."
  fi
  add_update_warn "Visszakerult: ${STASH_RESTORED:-semmi}. NEM kerult vissza, csak a stash-ben van: ${STASH_NOT_RESTORED:-semmi}. A stash megmaradt (git stash list, \"marveen-update-auto-stash\"); megnezni: git diff HEAD 'stash@{0}' -- <fajl>."
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}WARNING:${NC} Auto-stash pop failed; the stash remains in 'git stash list'."
    [ -n "$STASH_CONFLICT_PATHS" ] && echo -e "          Conflicted paths were put back to the upstream version: ${STASH_CONFLICT_PATHS}"
  else
    echo -e "${RED}FIGYELEM:${NC} Az auto-stash visszatetele nem sikerult; a stash benne marad a 'git stash list'-ben."
    [ -n "$STASH_CONFLICT_PATHS" ] && echo -e "          Az utkozo fajlok a frissitett valtozatukra alltak vissza: ${STASH_CONFLICT_PATHS}"
  fi
  echo "          Manualisan kezeld: git stash list / git diff HEAD 'stash@{0}' -- <fajl> / git stash drop (csak ellenorzes utan)"
  return 1
}

# Restore an auto-stash before an EARLY exit (AHEAD-check / pull-failure /
# build-failure below) -- any exit between the stash push above and the
# normal restore point further down would otherwise strand the operator's
# local files with no restore. Incident (2026-07-12): the AHEAD-check exit
# left scripts/imap-business-mail/*.py, billingo-report, crm-report etc.
# stashed for hours until manually recovered via `git stash apply`.
restore_stash_before_exit() {
  if [ "$STASHED_AUTO" = "1" ]; then
    echo -e "  Auto-stash visszaallitasa (korai kilepes elott)..."
    if ! pop_auto_stash; then
      RESULT_MSG="${RESULT_MSG:+$RESULT_MSG }${UPDATE_WARN}"
      # A clean exit (e.g. "already up to date") must not stay "success".
      [ "$RESULT_STATUS" = "success" ] && RESULT_STATUS="warning"
    fi
  fi
}

# ANETTUPDATESTASH1102 (b): the tracked .claude/settings.json carries the
# project-scope hooks. If it is not valid JSON when the services restart,
# Claude Code ignores it and the hooks stop with no error anywhere. Gate:
# an invalid copy is saved under store/ and the upstream (HEAD) version is put
# back, so the agents restart on a valid file; the outcome becomes "warning".
# agents/*/.claude/settings.json are generated, not tracked: an invalid one is
# reported, not rewritten.
settings_json_valid() {
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$1" >/dev/null 2>&1
}
settings_json_gate() {
  local f=".claude/settings.json" save a bad=""
  if [ -f "$f" ] && ! settings_json_valid "$f"; then
    save="store/settings.json.invalid-$(date +%Y%m%d-%H%M%S)"
    mkdir -p store 2>/dev/null || true
    cp "$f" "$save" 2>/dev/null || save=""
    if git cat-file -e "HEAD:$f" 2>/dev/null && git checkout HEAD -- "$f" >/dev/null 2>&1 && settings_json_valid "$f"; then
      add_update_warn "A .claude/settings.json ervenytelen JSON volt, a frissitett (ervenyes) valtozatra allt vissza${save:+, a hibas peldany: $save}."
      echo -e "${RED}FIGYELEM:${NC} .claude/settings.json ervenytelen volt; visszaallitva a HEAD valtozatra${save:+ (hibas peldany: $save)}."
    else
      add_update_warn "A .claude/settings.json ervenytelen JSON, es nem sikerult visszaallitani: a projekt-hookok NEM futnak. Kezi javitas kell."
      echo -e "${RED}HIBA:${NC} .claude/settings.json ervenytelen, es nem allithato vissza; a projekt-hookok nem futnak."
    fi
  fi
  for a in agents/*/.claude/settings.json; do
    [ -f "$a" ] || continue
    settings_json_valid "$a" || bad="${bad:+$bad, }$a"
  done
  if [ -n "$bad" ]; then
    add_update_warn "Ervenytelen JSON, az ugynok hookjai nem futnak: ${bad}."
    echo -e "${RED}FIGYELEM:${NC} ervenytelen ugynok-settings.json: ${bad}"
  fi
  return 0
}

# UPDOOMNPMCI926: `npm ci` failed after the pull. npm ci deletes node_modules
# before installing, so the tree is on the NEW commit with a half-installed
# dependency set; the running dashboard still has the old code in memory, but
# its next start (or any fresh node process) would load from the broken tree.
# The old path only printed a fixed "package-lock.json out of sync" line and
# exited 1 with no rollback, so the report said "failed" while the tree sat on
# the new commit. Measured on a 3.8 GB, swapless host: the OOM killer ended
# npm ci three times in 33 s (exit 137), and the message blamed the lockfile.
# Now: name the cause from the exit code, roll back exactly like the build
# failure below (old commit, its dependencies, its build), and report what
# actually happened -- including a rollback whose own npm ci failed too.
npm_ci_failed() {
  local rc="$1"
  if [ "$rc" -eq 137 ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} npm ci was killed (exit 137, SIGKILL) -- most likely the machine ran out of memory."
      echo -e "  Check with: dmesg | grep -i 'killed process'  (the lockfile is not the cause)"
    else
      echo -e "${RED}HIBA:${NC} az npm ci-t a rendszer leállította (137-es kilépési kód, SIGKILL), valószínűleg elfogyott a memória."
      echo -e "  Ellenőrzés: dmesg | grep -i 'killed process'  (nem a package-lock.json a hiba)"
    fi
  else
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} npm ci failed (exit code ${rc}). Details: npm ci"
    else
      echo -e "${RED}HIBA:${NC} az npm ci sikertelen (kilépési kód: ${rc}). Részletek: npm ci"
    fi
  fi
  echo -e "  Visszaallitas a korabbi verziora (${OLD_VERSION})..."
  local deps_ok=0 guard_allowed=0
  # Card 980454f7: every auto-rollback in this script clears rollback_guard_check first
  # (ancestor-of-HEAD, within-distance, above the watchdog floor) -- this npm-ci-failure
  # path is a rollback like any other and must not bypass that invariant.
  if [ -n "$OLD_VERSION_FULL" ] && rollback_guard_check "$INSTALL_DIR" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$OLD_VERSION_FULL" "update-npm-ci-failure"; then
    guard_allowed=1
    git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
    if npm ci --silent --include=dev 2>/dev/null; then deps_ok=1; fi
    # #950: rebuild only when the installed prebuild does not load -- a failing source build
    # deletes the working binary, which is what this rollback is trying to restore.
    native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
    npm run build --silent 2>/dev/null || true
    [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
  fi
  local cause="a függőségek telepítése elbukott (kilépési kód: ${rc})"
  [ "$rc" -eq 137 ] && cause="a függőségek telepítését a rendszer leállította (137, valószínűleg memóriahiány)"
  if [ "$guard_allowed" = "0" ]; then
    RESULT_STATUS="failed"
    RESULT_MSG="A frissítés közben ${cause}, ES a visszaallitast a rollback-guard megtagadta (elavult/tul tavoli cel). A rendszer a jelenlegi verzion maradt, kezi beavatkozas kell: ./recovery-prev-version.sh --list"
  elif [ "$deps_ok" = "1" ]; then
    RESULT_STATUS="rolled-back"
    RESULT_MSG="A frissítés közben ${cause}; a rendszer visszaállt a korábbi működő verzióra (${OLD_VERSION}). A frissítés nem ment ki."
  else
    RESULT_STATUS="failed"
    RESULT_MSG="A frissítés közben ${cause}, és a visszaállítás függőség-telepítése sem sikerült: a kód a korábbi verzión (${OLD_VERSION}) áll, de a node_modules hiányos lehet. Kézi beavatkozás kell: npm ci --include=dev, majd npm run build."
    echo -e "${RED}HIBA:${NC} a visszaallitas npm ci-je is elbukott; a node_modules hianyos lehet. Kezi beavatkozas kell: npm ci --include=dev && npm run build"
  fi
  restore_stash_before_exit
  exit 6
}

# Save current version
OLD_VERSION=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
# Full pre-pull SHA -- the rollback target recovery-prev-version.sh restores to.
OLD_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "unknown")

# HEARTBEAT.md migration/safety: the file is tracked but self-modified every
# heartbeat tick, so it is chronically dirty. The dirty guard above skips it,
# but a `git pull --ff-only` still ABORTS if an incoming commit touches it while
# the worktree copy is modified (e.g. the commit that untracks/gitignores it).
# Reset it to HEAD before pulling so it can never block the pull. The next
# heartbeat regenerates it, so nothing durable is lost. Guarded by ls-files so
# it is a no-op once the file is finally untracked.
if git ls-files --error-unmatch HEARTBEAT.md >/dev/null 2>&1; then
  git checkout -- HEARTBEAT.md 2>/dev/null || true
fi

# Full SHA snapshot for a safe rollback: ff-only means OLD is a strict ancestor
# of NEW, so reset --hard $OLD_VERSION_FULL reverts without a force-push.
OLD_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "")

RESULT_PHASE="pull"
if [ "$POST_MERGE_MODE" = "1" ]; then
  # The caller (POST /api/updates/apply, repo=upstream) already did `git fetch
  # upstream` + `git merge upstream/main` before invoking this script, so HEAD
  # is already where it needs to be -- there is nothing to pull, and being
  # ahead of origin is the EXPECTED/intentional result of that merge (not the
  # divergence the ahead-check below guards against), so skip both. The
  # rollback point for this transition was already recorded by
  # recordUpdateHistory() in src/web/routes/updates.ts (note "upstream-merge");
  # writing a second line below would be a harmless but redundant duplicate,
  # so that write is skipped too. OLD_VERSION_FULL is overridden to the
  # PRE-MERGE sha the caller captured (before this script started, since the
  # merge already moved HEAD) so the dep-install diff and rollback target
  # below cover the right range.
  if [ -n "$POST_MERGE_OLD_SHA" ]; then
    OLD_VERSION_FULL="$POST_MERGE_OLD_SHA"
    OLD_VERSION=$(git rev-parse --short "$POST_MERGE_OLD_SHA" 2>/dev/null || echo "$OLD_VERSION")
  fi
  NEW_VERSION=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
  NEW_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
else
  # Divergence-detect: ff-only refuses only when the two sides have BOTH moved.
  # Being merely AHEAD is not a divergence -- it is the normal state of an install
  # that also develops locally, and there is nothing to fast-forward TO, so the
  # pull below is a no-op ("Already up to date") rather than a failure. Refusing
  # on ahead alone locked such an install out of its own updater: the operator's
  # checkout sat 53 commits ahead / 0 behind on 2026-08-30, having just merged
  # upstream, and the updater still would not run -- no build, no migration, no
  # restart, on a tree that was in fact current. Only ahead AND behind together
  # mean the histories have parted, and reconciling them is a human's call by
  # DEFAULT -- see the UPDATE_AUTO_REBASE block below, which is off unless the
  # operator of this install turns it on.
  # UPSTREAMSRC927: measure divergence against the FRESH remote, not the stale
  # remote-tracking ref that nothing in the product refreshes between updates.
  # If the fetch fails (network or repo issue) we fall back to @{u} with a note.
  DIVERGENCE_REF="FETCH_HEAD"
  if git fetch origin "$CURRENT_BRANCH" --quiet 2>>"$INSTALL_DIR/store/update.log"; then
    BEHIND=$(git rev-list --count "HEAD..$DIVERGENCE_REF" 2>/dev/null || echo 0)
    AHEAD=$(git rev-list --count "$DIVERGENCE_REF..HEAD" 2>/dev/null || echo 0)
  else
    echo -e "  ${ORANGE}Megjegyzes:${NC} a 'git fetch origin ${CURRENT_BRANCH}' elbukott; az utolso ismert origin-refre visszateres."
    DIVERGENCE_REF="@{u}"
    BEHIND=$(git rev-list --count "HEAD..$DIVERGENCE_REF" 2>/dev/null || echo 0)
    AHEAD=$(git rev-list --count "$DIVERGENCE_REF..HEAD" 2>/dev/null || echo 0)
  fi
  if [ "${AHEAD:-0}" -gt 0 ] && [ "${BEHIND:-0}" -gt 0 ]; then
    # Diverged history: ahead AND behind. #1112 made this refuse ON PURPOSE -- a
    # human has to reconcile it -- and that stays the DEFAULT here. What this adds
    # is an explicit opt-in for installs whose operator has already decided that
    # replaying local commits is the right call for their box (fleet operators who
    # commit fixes locally and rarely push hit this on every update; "the Update
    # button does nothing" is the dominant report). Rewriting someone else's
    # history without their say-so is not a default we are willing to ship, so the
    # switch is off unless UPDATE_AUTO_REBASE=1 is set.
    if [ "${UPDATE_AUTO_REBASE:-0}" = "1" ]; then
      echo -e "  ${ORANGE}↻${NC} A helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van; UPDATE_AUTO_REBASE=1, auto-rebase origin/${CURRENT_BRANCH}-re..."
      # A FAILED fetch must NOT fall through to the rebase: rebasing onto a stale
      # origin ref does not error, it just quietly does something other than what
      # the operator asked for. Bail out to the same loud refusal as a conflict.
      if ! git fetch origin "$CURRENT_BRANCH" --quiet 2>>"$INSTALL_DIR/store/update.log"; then
        RESULT_MSG="Auto-rebase megszakitva: a 'git fetch origin ${CURRENT_BRANCH}' elbukott, igy csak egy ELAVULT origin-refre lehetne rebase-elni. Nezd: store/update.log"
        echo -e "${RED}HIBA:${NC} a fetch elbukott, az auto-rebase kimarad (elavult origin-refre nem rebase-elunk)."
        bash "$INSTALL_DIR/scripts/notify.sh" "🔴 Dashboard update: a fetch elbukott, az auto-rebase kimaradt. Részletek: store/update.log" >/dev/null 2>&1 || true
        restore_stash_before_exit
        exit 5
      fi
      if git -c core.editor=true rebase "origin/${CURRENT_BRANCH}" >>"$INSTALL_DIR/store/update.log" 2>&1; then
        echo -e "  ${GREEN}✓${NC} Auto-rebase sikeres (${AHEAD} helyi commit ujrajatszva a friss upstreamre)."
        RESULT_MSG="Auto-rebase: ${AHEAD} helyi commit ujrajatszva origin/${CURRENT_BRANCH}-re."
      else
        git rebase --abort 2>/dev/null || true
        RESULT_MSG="A helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van, es az auto-rebase KONFLIKTUSBA utkozott -- kezi (szemantikus) rebase kell. Nezd: git log @{u}..HEAD"
        echo -e "${RED}HIBA:${NC} auto-rebase konfliktus, kezi feloldas kell (git log @{u}..HEAD)."
        bash "$INSTALL_DIR/scripts/notify.sh" "🔴 Dashboard update: ${AHEAD} helyi commit ütközik az upstreammel, az auto-rebase konfliktusba futott. Kézi szemantikus rebase kell. Részletek: store/update.log" >/dev/null 2>&1 || true
        restore_stash_before_exit
        exit 5
      fi
    else
      RESULT_MSG="A helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van az upstreamhez kepest (szetvalt elozmeny); a fast-forward frissites nem lehetseges. Nezd meg: git log @{u}..HEAD (vagy UPDATE_AUTO_REBASE=1 az automatikus ujrajatszashoz)"
      echo -e "${RED}HIBA:${NC} a helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van (szetvalt elozmeny); fast-forward nem lehetseges. Nezd: git log @{u}..HEAD"
      restore_stash_before_exit
      exit 5
    fi
  fi
  if [ "${AHEAD:-0}" -gt 0 ]; then
    echo -e "  ${ORANGE}Megjegyzes:${NC} a helyi checkout ${AHEAD} committal elore van, lemaradas nincs -- a letoltes nem hoz ujat, a frissites folytatodik."
  fi


  # Pull latest, NON-fatal under set -e so a diverged/network failure is reported.
  echo -e "  Letoltes (origin/${CURRENT_BRANCH})..."
  if ! retry 3 3 git pull --ff-only origin "$CURRENT_BRANCH"; then
    RESULT_MSG="git pull --ff-only sikertelen (divergencia vagy halozati hiba). Nezd: git status; git log @{u}..HEAD"
    echo -e "${RED}HIBA:${NC} git pull --ff-only sikertelen origin/${CURRENT_BRANCH}."
    restore_stash_before_exit
    exit 5
  fi
  NEW_VERSION=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
  # Full SHA for the build-marker (dist/.built-commit). HEAD does not change
  # again in this script (no checkout), so this is the commit any build below
  # produces and the value we compare the marker against.
  NEW_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "unknown")

  # Record a rollback point for recovery-prev-version.sh: the version we were on
  # BEFORE this pull (FROM) and the version we moved to (TO). store/ is gitignored,
  # so this line never blocks a future ff-only pull. Append-only, best-effort.
  if [ "$OLD_VERSION_FULL" != "$NEW_VERSION_FULL" ]; then
    printf '%s\tupdate\t%s\t%s\t%s\t%s\n' \
      "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$CURRENT_BRANCH" \
      "$OLD_VERSION_FULL" "$NEW_VERSION_FULL" "auto" \
      >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
  fi
fi
BUILT_COMMIT_FILE="$INSTALL_DIR/dist/.built-commit"

# ─────────────────────────────────────────────────────────────────────────────
# UNIT MAINTENANCE -- and its position in this file is the fix, not a detail.
#
# These repairs used to live ~150 lines further down, BEHIND the "already on the
# latest commit" `exit 0` below. That made them unreachable exactly when they
# were needed: an update that has nothing to pull returns before them, and the
# update that DOES pull them is still running the OLD copy of this script (bash
# reads a script incrementally and there is no re-exec), so it runs the old code
# that does not contain them either. Measured on a live host on 2026-08-04: a
# machine went 1.28.2 -> 1.29.0 and its channels unit still carried the old
# Restart=on-failure; re-running update.sh did not help, because the second run
# exited at the up-to-date branch. The repair would first have run one whole
# release later.
#
# THE BUG CLASS, so the next person does not re-create it: unit maintenance must
# NOT be placed after the up-to-date early exit. Anything that repairs on-disk
# state of an ALREADY INSTALLED machine belongs here, above that exit -- the
# repairs are idempotent and cost a directory scan. The morning-timer repair had
# the same defect for weeks before the channels migration joined it.
#
# What this placement does NOT solve: the run that pulls a NEW repair still
# cannot execute it (no re-exec). It lands on the next update.sh run of any kind
# -- including a "nothing to pull" one, which is the common case via the
# dashboard button and the seeded auto-update task.

# Morning-timer unit repair (Linux only). Earlier installers wrote
# Requires=<unit>.service into the timer's [Unit] section, which makes every
# activation of the timer unit (each systemd user-manager start, not just the
# 07:27 elapse) start the briefing service immediately -- restart churn then
# multiplies the morning briefing (customer report 2026-07-26: 5 deliveries in
# one day). Idempotent: strips the line wherever it is still present.
repair_morning_timer() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  for morn_timer in "$units_dir/"*-morning.timer; do
    [ -f "$morn_timer" ] || continue
    if grep -q '^Requires=.*-morning\.service' "$morn_timer"; then
      sed -i.marveen-bak '/^Requires=.*-morning\.service/d' "$morn_timer" && rm -f "${morn_timer}.marveen-bak"
      systemctl --user daemon-reload 2>/dev/null || true
      echo -e "  Reggeli-napindito timer javitva (Requires= a [Unit]-bol eltavolitva): $(basename "$morn_timer")"
    fi
  done
  return 0
}

# Channels-unit restart-policy migration (Linux only). The installer template is
# the only place that writes the unit file, and update.sh does NOT re-run the
# installer -- so a fix to the template reaches new installs only. Every machine
# installed before that change keeps Restart=on-failure, under which channels.sh
# exiting zero from its own watchdog leaves the unit inactive/dead forever (seen
# live 2026-08-04). This migration is what actually lands the fix on those hosts.
# Idempotent: it only touches units that still carry the old value.
migrate_channels_restart() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    if grep -q '^Restart=on-failure[[:space:]]*$' "$chan_unit"; then
      if sed -i.marveen-bak 's/^Restart=on-failure[[:space:]]*$/Restart=always/' "$chan_unit" 2>/dev/null; then
        rm -f "${chan_unit}.marveen-bak"
        _patched=1
        echo -e "  Csatorna-unit javitva (Restart=on-failure -> always): $(basename "$chan_unit")"
      else
        echo -e "  FIGYELEM: a csatorna-unit nem volt irhato: $chan_unit"
      fi
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}

# NOT ADOPTED: upstream's install_keepalive_probe_timer and park_morning_timer
# (feat batch 2026-09-11..09-14) leaked into run_unit_maintenance via this merge
# despite being named NOT adopted in src/fork-upstream/acknowledged-conflicts.ts
# (card c2aeefa5, 2026-09-25): each is a real behaviour/UX change to a live
# install (installs and enables a new systemd timer; disables the morning
# timer) that was deferred to its own card, not silently taken on a routine
# upstream drift re-decision. Found by Cybersec (card ef6a8031, 2026-10-02):
# the next ./update.sh on an existing host would have started a new keepalive
# timer and stopped the morning briefing timer without being asked. Removed
# here; adopting either is Peti's call, on its own card.
#
# Koteg 14 (d7e1d611): this upstream merge also carries install_main_inbox_observer_unit
# (named in the SAME not-adopted cluster, acknowledged-conflicts.ts line ~2449-2451,
# enforced by update-unit-maintenance-order.test.ts's ADOPTED_UNIT_FUNCTIONS allowlist --
# only repair_morning_timer/migrate_channels_restart/strip_legacy_notifier_telegram_env
# may be called from run_unit_maintenance), install_keepalive_probe_launchd (the macOS
# twin, same entry), and NEW this round install_stuck_modal_guard_launchd -- a fourth
# live-install systemd/launchd maintenance function with no prior decision on record.
# Same deferral reasoning applies (installs/enables a background watcher on every
# existing host without being asked); not wired into run_unit_maintenance here. All
# four left out, consistent with the already-recorded cluster.
#
# Koteg 18 (card d06a325d): re-confirmed, same five function bodies (install_keepalive_probe_timer,
# install_keepalive_probe_launchd, install_stuck_modal_guard_launchd, park_morning_timer,
# install_main_inbox_observer_unit) proposed again by this batch's upstream commits, none adopted.
# scripts/__tests__/stuck-modal-guard-install.test.sh pins install_stuck_modal_guard_launchd's
# absence specifically, same pattern as the other three.
#
# Koteg 18, round 2 (card 13b2648e, 2026-10-23): the SAME five function bodies, plus a new
# ensure_timer_running()/UPDATETIMER1012 helper that starts an EXISTING-but-inactive timer unit
# (not a fresh install) -- still inside the same not-adopted cluster, since the fork does not wire
# install_keepalive_probe_timer/install_main_inbox_observer_unit at all, so there is no existing
# timer unit for this helper to find. Removed with the rest; adopting any of it remains Peti's call.
# UPDUNITTGENV930: #1450 took `Environment=TELEGRAM_ENV=<home>/.claude/channels/telegram/.env`
# out of the two notifier units install-linux.sh writes (<slug>-host-watchdog.service and
# <slug>-notify@.service), but only for NEW installs: an existing host keeps the line,
# and on a MIGRATED install (install-scoped channel dir) it points at the empty legacy
# path and overrides the notifier's own resolution, so the failure notifier never sends.
# Only that exact legacy value goes (<the unit's own HOME>/.claude/channels/telegram/.env):
# an operator's deliberate TELEGRAM_ENV pointing anywhere else stays. On an
# unmigrated install removing it is harmless, the notifier falls back to the same path.
strip_legacy_notifier_telegram_env() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for _unit in "$units_dir/"*-host-watchdog.service "$units_dir/"*-notify@.service; do
    [ -f "$_unit" ] || continue
    # The legacy value is the SHARED dir under the unit's own HOME: the installer writes
    # both lines from the same $HOME, and the shipped template carried both as the same
    # /home/<user> placeholder, so one form covers both. Matched as whole
    # fixed strings: the install-scoped <install>/.claude/channels/telegram/.env, the
    # correct path on a migrated install, must never match.
    _uhome="$(sed -n 's/^Environment=HOME=//p' "$_unit" | head -1)"
    [ -n "$_uhome" ] || _uhome="$HOME"
    _legacy1="Environment=TELEGRAM_ENV=${_uhome}/.claude/channels/telegram/.env"
    if grep -qxF -e "$_legacy1" "$_unit"; then
      if grep -vxF -e "$_legacy1" "$_unit" >"${_unit}.marveen-new" 2>/dev/null \
         && cat "${_unit}.marveen-new" >"$_unit" 2>/dev/null; then
        rm -f "${_unit}.marveen-new"
        _patched=1
        echo -e "  Hiba-ertesito unit javitva (regi TELEGRAM_ENV sor ki): $(basename "$_unit")"
      else
        rm -f "${_unit}.marveen-new"
        echo -e "  FIGYELEM: a hiba-ertesito unit nem volt irhato: $_unit"
      fi
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}

# Shell rc secret scrub (Linux only, SECSZIVEKKIADAS1008). Installers before
# #1785 wrote the Claude token / API key as `export ...=` lines into ~/.bashrc
# and ~/.zshrc; nothing on the update path removed them, and a re-run of the
# installer never reached its own cleanup on an install that already has auth.
# The functions live in scripts/lib/rc-secrets.sh (identical to the installer's
# copy, kept equal by a test). Idempotent: no export line, no change. Like every
# repair here it lands on the update.sh run AFTER the one that pulls it (no
# re-exec). A failure never stops the update: it is reported, and retried next run.
scrub_rc_secrets() {
  [ "$(uname -s 2>/dev/null)" = "Linux" ] || return 0
  [ -f "$INSTALL_DIR/scripts/lib/rc-secrets.sh" ] || return 0
  ( . "$INSTALL_DIR/scripts/lib/rc-secrets.sh" && scrub_secret_exports_from_rc ) \
    || echo -e "  ${ORANGE}FIGYELEM:${NC} a shell rc fajlok titok-takaritasa nem sikerult, a kovetkezo frissites ujraprobalja."
  return 0
}

# Keepalive-probe unit backfill (card 3f2886d8, Peti incident 2026-10-30, Telegram 12831).
# install-linux.sh writes ${SERVICE_ID}-channel-keepalive-probe.service/.timer (card 40d2d2f9),
# but update.sh never (re)generates a missing helper unit on an EXISTING install -- a host
# installed before 40d2d2f9 landed never gets it, and the only producer of
# store/.channel-keepalive left is organic inbound traffic, which is exactly the night-restart
# failure class card 40d2d2f9 exists to prevent. Measured live on this host: `systemctl --user
# enable --now mikrob-channel-keepalive-probe.timer` failed with "Unit does not exist"
# (hand-installed 2026-10-30 11:35, the host's only producer until then).
#
# Idempotent and non-destructive: per existing *-channels.service on the host (same
# derive-the-service-id-from-an-existing-unit pattern as migrate_channels_restart above), it
# creates ONLY the unit file(s) that are missing -- a unit that already exists is never opened
# for writing, so an operator's own edit to it is never touched. Deliberately a different name
# from upstream's install_keepalive_probe_timer (not adopted, see the breadcrumb and
# update-unit-maintenance-order.test.ts): that function also unconditionally enables+starts a new
# background watcher on every host; this one only backfills the file content install-linux.sh
# already defines for a host that is supposed to have it, and does not enable or start anything,
# so an operator (or a later, separately-reviewed card) decides when it goes live.
ensure_keepalive_probe_unit() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _created=0
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    _sid="$(basename "$chan_unit" "-channels.service")"
    _svc="$units_dir/${_sid}-channel-keepalive-probe.service"
    _timer="$units_dir/${_sid}-channel-keepalive-probe.timer"
    [ -f "$_svc" ] && [ -f "$_timer" ] && continue
    _install_dir="$(sed -n 's/^WorkingDirectory=//p' "$chan_unit" | head -1)"
    [ -n "$_install_dir" ] || continue
    _home="$(sed -n 's/^Environment=HOME=//p' "$chan_unit" | head -1)"
    [ -n "$_home" ] || _home="$HOME"
    _tz_line="$(sed -n '/^Environment=TZ=/p' "$chan_unit" | head -1)"
    [ -n "$_tz_line" ] || _tz_line="# no explicit TZ detected; inheriting host default"
    if [ ! -f "$_svc" ]; then
      cat >"$_svc" <<EOF
[Unit]
Description=${_sid} token-free idle-path channel keepalive probe
After=${_sid}-channels.service

[Service]
Type=oneshot
WorkingDirectory=${_install_dir}
ExecStart=${_install_dir}/scripts/channel-keepalive-probe.sh
Environment=PATH=${_home}/.local/bin:${_home}/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=HOME=${_home}
${_tz_line}
StandardOutput=append:${_install_dir}/store/channel-keepalive-probe.log
StandardError=append:${_install_dir}/store/channel-keepalive-probe.log
EOF
      echo -e "  Channel keepalive-probe unit letrehozva (hianyzott): $(basename "$_svc")"
      _created=1
    fi
    if [ ! -f "$_timer" ]; then
      cat >"$_timer" <<EOF
[Unit]
Description=${_sid} channel keepalive probe every 3 minutes

[Timer]
OnBootSec=90s
OnUnitActiveSec=3min
AccuracySec=20s

[Install]
WantedBy=timers.target
EOF
      echo -e "  Channel keepalive-probe timer letrehozva (hianyzott): $(basename "$_timer")"
      _created=1
    fi
  done
  if [ "$_created" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}

# GROMZONOPROVIDER1108 (finding 73573): migrates a Bridge install stuck on CHANNEL_PROVIDER=telegram
# with no bot token (see the script's own header for the exact shape). Never fails the update: the
# script itself exits 0 on skip or error, and this wrapper discards stderr on top of that.
# NOT inside run_unit_maintenance's own body, same reasoning as scrub_rc_secrets right below it:
# that function has its own strict ADOPTED_UNIT_FUNCTIONS allowlist (card ef6a8031) and a new
# call site there needs its own dedicated security review, not a ride-along in this card.
migrate_gromzo_provider() {
  node "$INSTALL_DIR/scripts/gromzo-provider-migrate.mjs" "$INSTALL_DIR" 2>/dev/null || true
  return 0
}

run_unit_maintenance() {
  repair_morning_timer "$@"
  migrate_channels_restart "$@"
  strip_legacy_notifier_telegram_env "$@"
  ensure_keepalive_probe_unit "$@"
  return 0
}
run_unit_maintenance
scrub_rc_secrets
migrate_gromzo_provider

# ─────────────────────────────────────────────────────────────────────────────
# SEED REFRESH -- update a shipped skill/task copy ONLY while it is provably
# untouched, and sits here (above the up-to-date exit) for the same reason the
# unit maintenance does.
#
# The problem it solves: seeding is skip-if-exists, so a fix to a file we ship
# reaches new installs only. That is how a broken recipe survived on every
# existing machine (the kanban-audit task called sqlite3/jq, absent on a stock
# Linux box, so two of its steps died silently four times a day). --reseed-fleet
# fixes it, but somebody has to run it.
#
# The safety rule, and the only reason this is allowed to write at all: a file is
# refreshed ONLY if its current bytes match SOME version we ourselves shipped.
# Then the operator demonstrably never edited it, and the worst case of a wrong
# call is that a modified file stays old -- which --reseed-fleet still handles by
# hand. An edited file is never overwritten behind the operator's back.
#
# "Some version we shipped" is the whole history of that path in this checkout,
# not just the current one: a machine carrying an untouched copy from two
# releases ago is just as entitled to the fix.
#
# Scheduled tasks are TEMPLATED at seed time, so a historical blob is compared
# in RENDERED form, with this install's own values. If the operator renamed the
# bot after seeding, nothing matches and we leave the file alone -- conservative
# in the safe direction.
#
# NOT touched here: the operator's own skills/tasks (they have no seed source, so
# the loop never visits them) and CLAUDE.md (its refresh stays behind the
# explicit --regen-claudemd flag, because that file is the operator's text).
SEED_REFRESH_UPDATED=0
SEED_REFRESH_KEPT=0
SEED_REFRESH_ADDED=0

# Render a template stream the same way the seeder does. Keep in sync with the
# sed blocks in the seeding loops below and in install-linux.sh.
# Resolved HERE, before the first render_seed_template call (refresh_untouched_seeds at ~line 600),
# not at the scheduled-task seeding block further down -- that block runs AFTER, so a value set only
# there is empty at render time (card d041760b, Cybered MEDIUM).
#
# WHY IT MATTERS: render_seed_template arrived from upstream, where NO seed task uses {{CHAT_ID}} --
# so upstream is correct to omit it. In THIS fork four fleet tasks do use it (gate-reconciler,
# fleet-nudger, folyamatos-munka-orchestrator, stuck-card-monitor). Without the rule below, the
# rendered template keeps the literal {{CHAT_ID}} while the INSTALLED file has the real id, the
# hashes never match, and seed_copy_is_untouched concludes "operator-modified" -- so those four
# files are skipped FOREVER and silently booked as KEPT. A fix to gate-reconciler would never
# reach a single install.
# The installer WRITES `ALLOWED_CHAT_ID` (install-linux.sh: env_merge_key ALLOWED_CHAT_ID)
# and renders the seeds from its own `$CHAT_ID` shell variable. Grepping only `^CHAT_ID=`
# here matched nothing, so this rendered EMPTY while the installer rendered the real id.
# That is worse than the literal `{{CHAT_ID}}` it replaced: the two renderings diverge, so
# seed_copy_is_untouched() never matches any historical hash and the four fleet-orchestration
# prompts are treated as user-modified FOREVER -- refresh_untouched_seeds stops updating
# them, silently. The escalation line they carry (`reply chat_id {{CHAT_ID}}`) also loses its
# destination. Read the key the installer actually writes, preferring a bare CHAT_ID if some
# install ever sets one, and default to `0` exactly as the installer does.
SCHED_CHAT_ID=""
if [ -f "$INSTALL_DIR/.env" ]; then
  SCHED_CHAT_ID=$(grep '^CHAT_ID=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2- | tr -d '\r')
  [ -n "$SCHED_CHAT_ID" ] || SCHED_CHAT_ID=$(grep '^ALLOWED_CHAT_ID=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2- | tr -d '\r')
fi
SCHED_CHAT_ID="${SCHED_CHAT_ID:-0}"

# {{PROJECT_ROOT}} is the node seeder's alias for {{INSTALL_DIR}}
# (substituteTemplatePlaceholders) -- without it here, any shipped task using
# that form (ledger-live-drain does) hash-mismatches every rendered historical
# version and is permanently classified "touched", so it never refreshes.
render_seed_template() {
  # {{PROJECT_ROOT}} is the node seeder's alias for {{INSTALL_DIR}}
  # (substituteTemplatePlaceholders) -- without it here, any shipped task using
  # that form (ledger-live-drain does) hash-mismatches every rendered historical
  # version and is permanently classified "touched", so it never refreshes.
  sed -e "s/{{MAIN_AGENT_ID}}/${MAIN_AGENT_ID:-}/g" \
      -e "s/{{BOT_NAME}}/${BOT_NAME:-}/g" \
      -e "s/{{OWNER_NAME}}/${OWNER_NAME:-}/g" \
      -e "s|{{INSTALL_DIR}}|${INSTALL_DIR}|g" \
      -e "s/{{CHAT_ID}}/${SCHED_CHAT_ID:-0}/g" \
      -e "s|{{PROJECT_ROOT}}|${INSTALL_DIR}|g" \
      -e "s/{{WEB_PORT}}/${WEB_PORT:-3420}/g"
}

# A top-level task-config.json on stdin, as the dashboard seeder writes it
# (agent-scaffold.ts copyTaskConfigWithAgentRewrite): parsed, a string "agent"
# set to MAIN_AGENT_ID, re-serialised as 2-space JSON plus a newline, and NO
# placeholder substitution. Unparseable input comes out as is (the seeder's
# byte-copy fallback). #2285: comparing against the placeholder render instead
# kept the shipped literal "agent": "marveen", so on any other MAIN_AGENT_ID the
# untouched copy never matched and a config fix never arrived.
render_seeded_task_config() {
  MAIN_AGENT_ID="${MAIN_AGENT_ID:-}" node -e '
    let raw = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (d) => { raw += d })
    process.stdin.on("end", () => {
      let cfg
      try { cfg = JSON.parse(raw) } catch { process.stdout.write(raw); return }
      if (cfg && typeof cfg === "object" && typeof cfg.agent === "string") cfg.agent = process.env.MAIN_AGENT_ID
      process.stdout.write(JSON.stringify(cfg, null, 2) + "\n")
    })'
}

# The bytes a seeder writes for the shipped file on stdin. $1 = mode, $2 = its
# path (repo-relative or the source file; only the file name is read).
#   verbatim  as is (seed-skills)
#   template  the identity placeholders (the shell seeders: seed-scheduled-tasks)
#   seeded    what ensureDefaultScheduledTasks writes for the top-level
#             scheduled-tasks: task-config.json via render_seeded_task_config,
#             any other file with the placeholders
render_seed_stream() {
  case "$1" in
    template) render_seed_template ;;
    seeded)
      case "$2" in
        */task-config.json|task-config.json) render_seeded_task_config ;;
        *) render_seed_template ;;
      esac ;;
    *) cat ;;
  esac
}

# True (0) iff $1 (an installed file) is byte-identical to ANY historical version
# of $2 (a repo-relative path), rendered by mode $3 (render_seed_stream).
seed_copy_is_untouched() {
  installed="$1"; rel="$2"; mode="${3:-verbatim}"
  [ -f "$installed" ] || return 1
  cur="$(shasum -a 256 <"$installed" 2>/dev/null | awk '{print $1}')"
  [ -n "$cur" ] || return 1
  # Newest first, capped: a file we shipped 25+ revisions ago and never fixed
  # since is not worth the extra git calls.
  for blob in $(git -C "$INSTALL_DIR" log --format=%H -n 25 -- "$rel" 2>/dev/null); do
    candidate="$(git -C "$INSTALL_DIR" show "$blob:$rel" 2>/dev/null | render_seed_stream "$mode" "$rel" | shasum -a 256 | awk '{print $1}')"
    [ "$cur" = "$candidate" ] && return 0
    if [ "$mode" = "template" ]; then
      # ...and ALSO accept the UNRENDERED blob (card 041681b5, QA2's reproduction on a live install).
      # A file can be byte-identical to something we shipped and still contain raw {{INSTALL_DIR}}:
      # that is what an install looks like when a path was turned into a placeholder in a directory
      # that was being seeded VERBATIM at the time. Compared only against rendered hashes, such a
      # copy matches nothing -- a rendered blob never equals its own unrendered source unless the
      # substituted value happens to equal its own literal -- so it is booked as operator-modified
      # and skipped FOREVER. Measured on this box: ~/.claude/skills/local-llm-offload/SKILL.md kept
      # 25 raw {{INSTALL_DIR}} through every update, and the card's own motivating example was the
      # one file that could never heal itself.
      #
      # This does not weaken the rule it belongs to. "Untouched" still means byte-identical to
      # something WE shipped; this only stops treating our own unrendered text as a stranger's edit.
      candidate="$(git -C "$INSTALL_DIR" show "$blob:$rel" 2>/dev/null | shasum -a 256 | awk '{print $1}')"
      [ "$cur" = "$candidate" ] && return 0
    fi
  done
  return 1
}

# Card 4ba71429: seed_copy_is_untouched requires the WHOLE file to be byte-identical to something we
# shipped, so a single unrelated operator edit anywhere in a scheduled-task SKILL.md freezes EVERY
# future seed-side fix to that path forever -- measured live twice (gate-reconciler, heartbeat-
# consolidated), both had to be hand-synced by MikroB because a real fix (the dependency_blocked
# bullet) could not reach a file the operator had also touched elsewhere (a chat_id line, a marker).
#
# This is a FALLBACK, tried only after seed_copy_is_untouched has already failed: a plain three-way
# text merge (git merge-file), base = a historical shipped blob (same newest-first, 25-deep search
# seed_copy_is_untouched already does), ours = the installed file, theirs = the CURRENT shipped
# version. Applied ONLY when git merge-file reports ZERO conflicts for some base -- an operator edit
# and a seed fix in different regions of the file merge cleanly and both survive; a same-region
# collision is a real conflict, and on ANY conflict (or if git merge-file is unavailable at all) this
# changes NOTHING, same fully-conservative behaviour as before this existed. The first clean base
# wins (newest tried first): a wrong, too-old base tends to produce MORE apparent conflict, which
# falls to the safe (untouched) branch, not a silent bad merge -- the risk runs the safe direction.
#
# Markdown only (.md) on purpose: task-config.json's line-based diff is not a safe proxy for its
# structured meaning (the SAME setting can move to a different line on re-serialisation without
# actually changing), so JSON config stays under the plain whole-file gate -- a distinct risk profile,
# deliberately out of scope here.
#
# A timestamped .bak is written before any merge is applied -- the live file lives only on the
# operator's disk (not itself git-tracked), so this is the undo path if a merge ever needs reverting
# by hand.
seed_copy_try_merge() {
  installed="$1"; rel="$2"; mode="${3:-verbatim}"
  case "$installed" in
    *.md) ;;
    *) return 1 ;;
  esac
  command -v git >/dev/null 2>&1 || return 1
  git merge-file --help >/dev/null 2>&1 || return 1
  [ -f "$installed" ] || return 1
  src="$INSTALL_DIR/$rel"
  [ -f "$src" ] || return 1

  theirs_tmp="$(mktemp)"
  if [ "$mode" = "template" ]; then
    render_seed_template <"$src" >"$theirs_tmp"
  else
    cat "$src" >"$theirs_tmp"
  fi
  theirs_hash="$(shasum -a 256 <"$theirs_tmp" | awk '{print $1}')"

  merged=1
  for blob in $(git -C "$INSTALL_DIR" log --format=%H -n 25 -- "$rel" 2>/dev/null); do
    base_tmp="$(mktemp)"
    if [ "$mode" = "template" ]; then
      git -C "$INSTALL_DIR" show "$blob:$rel" 2>/dev/null | render_seed_template >"$base_tmp"
    else
      git -C "$INSTALL_DIR" show "$blob:$rel" 2>/dev/null >"$base_tmp"
    fi
    [ -s "$base_tmp" ] || { rm -f "$base_tmp"; continue; }
    # A base identical to the CURRENT seed content (typically the newest historical blob, which by
    # definition of `git log -- path` set the file to its current state) merges trivially -- theirs
    # has "changed nothing" relative to that base, so the result is just ours, unchanged. That is a
    # real success by git merge-file's own definition, but it accomplishes nothing: the fix never
    # gets applied, and the loop would stop having done no useful work. Skip straight past it to a
    # genuinely older base that can actually express the seed's own change.
    base_hash="$(shasum -a 256 <"$base_tmp" | awk '{print $1}')"
    [ "$base_hash" = "$theirs_hash" ] && { rm -f "$base_tmp"; continue; }
    ours_tmp="$(mktemp)"
    cp "$installed" "$ours_tmp"
    if git merge-file -q "$ours_tmp" "$base_tmp" "$theirs_tmp" >/dev/null 2>&1; then
      cp "$installed" "$installed.seedbak.$(date +%s)" 2>/dev/null || true
      prune_seedbaks "$installed"
      mv "$ours_tmp" "$installed"
      rm -f "$base_tmp"
      merged=0
      break
    fi
    rm -f "$ours_tmp" "$base_tmp"
  done
  rm -f "$theirs_tmp"
  return "$merged"
}

# Keep at most SEEDBAK_KEEP backups per merged file (card 4276708e, Cybersec finding 2).
#
# Every successful merge wrote one .seedbak.<epoch> and nothing ever removed them, so the count only
# ever grew: measured 3 -> 6 -> 9 over four runs in the test fixture, and 39 files / 415 KB on this
# live install (up from the 33 / 371 KB the finding recorded, i.e. still climbing while the card sat
# open). Small in bytes, but it is an unbounded loop next to the operator's own files, and the point
# of a backup is to be findable -- a directory holding a dozen near-identical .seedbak.<epoch> files
# is one nobody reads.
#
# Keeps the NEWEST few and drops the rest. Epoch-second suffixes are fixed-width for the next couple
# of centuries, so a plain lexical sort is a chronological sort here; `sort` is not assumed to exist
# in any particular flavour beyond POSIX.
prune_seedbaks() {
  target="$1"
  # Defaulted INSIDE the function, not as a module-level assignment: under `set -u` an
  # unset global would abort the caller, and the seed-refresh tests slice these functions
  # out of update.sh individually, so anything defined outside a function is simply absent
  # there. Measured: the module-level form broke two existing merge tests.
  keep="${SEEDBAK_KEEP:-3}"
  # `head -n -N` is GNU-only -- BSD head (macOS, which this script supports: see the bash 3.2 and
  # md5sum notes elsewhere) rejects it. Count first, then take a positive number.
  # shellcheck disable=SC2012  # names are our own epoch-suffixed backups, not arbitrary input
  total="$(ls -1 "$target".seedbak.* 2>/dev/null | wc -l | tr -d ' ')"
  [ "${total:-0}" -gt "$keep" ] || return 0
  drop=$((total - keep))
  # shellcheck disable=SC2012
  ls -1 "$target".seedbak.* 2>/dev/null \
    | sort \
    | head -n "$drop" \
    | while IFS= read -r old_bak; do
        [ -f "$old_bak" ] && rm -f "$old_bak"
      done
}

# Render one shipped file the way the seeder would write it ($1 = source, $2 = mode).
render_seed_file() {
  render_seed_stream "$2" "$1" <"$1"
}

# Scheduled-task registry: take the registry verdict of the task dir being
# refreshed, ONCE per dir, right before its first file is rewritten or added
# (sched_pre_ok: "" = not asked yet, 1 = trusted, 0 = not trusted, u = unknown /
# no CLI). A no-op outside a scheduled-task dir. Reads/sets the per-dir state
# refresh_untouched_seeds keeps (sched_task, sched_pre_ok, name).
sched_pre_verify_once() {
  if [ "${sched_task:-0}" = "1" ] && [ -z "${sched_pre_ok:-}" ]; then
    sched_pre_rc=0
    sched_task_verified_ok "$name" || sched_pre_rc=$?
    case "$sched_pre_rc" in 0) sched_pre_ok=1 ;; 1) sched_pre_ok=0 ;; *) sched_pre_ok=u ;; esac
  fi
}

# Refresh ONE installed copy of a shipped file if it is provably untouched, falling back to
# seed_copy_try_merge (card 4ba71429) when it is not -- shared by every caller (top-level seed
# files and the SEEDREFDIR1018/SEEDSKILLSUB1018 subdir files alike) so the 3-way-merge recovery
# is not a top-level-only special case.
# $1 = source file, $2 = installed path, $3 = repo-relative path, $4 = mode.
refresh_one_seed_file() {
  f="$1"; installed="$2"; rel="$3"; mode="$4"
  # Already identical to what we would write -> not an update. Without this
  # the run is not idempotent: it would rewrite the same bytes and report a
  # refresh on every single update, which is exactly the kind of constant
  # signal that stops being read.
  want="$(render_seed_file "$f" "$mode" | shasum -a 256 | awk '{print $1}')"
  have="$(shasum -a 256 <"$installed" 2>/dev/null | awk '{print $1}')"
  [ "$want" = "$have" ] && return 0
  if seed_copy_is_untouched "$installed" "$rel" "$mode"; then
    sched_pre_verify_once
    if [ "$mode" = "verbatim" ]; then
      cp "$f" "$installed"
    else
      render_seed_file "$f" "$mode" >"$installed.seedtmp" && mv "$installed.seedtmp" "$installed"
      if [ -x "$f" ]; then chmod 755 "$installed"; else chmod 644 "$installed"; fi
    fi
    SEED_REFRESH_UPDATED=$((SEED_REFRESH_UPDATED + 1))
    sched_dir_refreshed=1
  elif seed_copy_try_merge "$installed" "$rel" "$mode"; then
    SEED_REFRESH_MERGED=$((SEED_REFRESH_MERGED + 1))
  else
    SEED_REFRESH_KEPT=$((SEED_REFRESH_KEPT + 1))
  fi
  return 0
}

# Refresh one seeded directory tree. $1 = repo source dir (relative), $2 = target
# root, $3 = verbatim|template, $4 = which subdirs ship: "references" (a task's
# references/ only, the default) or "all" (every subdir: a skill's scripts/,
# references/, ...; SEEDSKILLSUB1018).
refresh_untouched_seeds() {
  src_rel="$1"; target_root="$2"; mode="${3:-verbatim}"; subdirs="${4:-references}"
  [ -d "$INSTALL_DIR/$src_rel" ] || return 0
  [ -d "$target_root" ] || return 0
  for d in "$INSTALL_DIR/$src_rel"/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    # -L BEFORE -d, and this order is the whole point: `-d` follows symlinks, so a directory
    # SYMLINK answers yes and every cp/mv below then writes THROUGH it into whatever it points at.
    # Not hypothetical -- it already happened on this install: 14 sp-* skill dirs are symlinks into
    # the vendored ~/.claude/external/superpowers checkout, and three files there carry our seed
    # content (byte-identical to seed-skills/, +70 lines, differing from the vendor's own HEAD).
    # We silently forked a third-party repo. A seeded entry we own is a real directory; a symlink is
    # someone else's ground and is never ours to refresh.
    [ -L "$target_root/$name" ] && continue     # symlink -> foreign ground, never write through it
    [ -d "$target_root/$name" ] || continue     # not seeded here -> not ours to add
    # Scheduled-task registry: the registry hash covers the WHOLE task dir,
    # references/ included, so every write below (a top-level file, a
    # references/ file refreshed, a missing references/ file added) sits inside
    # the same bracket: verify once before the first write
    # (sched_pre_verify_once), re-register once after the last one.
    sched_task=0
    case "$target_root" in */scheduled-tasks) sched_task=1 ;; esac
    sched_pre_ok=""
    sched_dir_refreshed=0
    for f in "$d"*; do
      [ -f "$f" ] || continue
      base="$(basename "$f")"
      installed="$target_root/$name/$base"
      # A FILE THAT NEVER EXISTED CANNOT HAVE BEEN OPERATOR-EDITED (card 383829fc). The untouched-
      # check below exists to protect a file the operator MIGHT have modified; a brand-new seed file
      # added to an already-seeded directory (this fork shipping a new script into an existing
      # skill, e.g. fleet-helper/scripts/) has no installed counterpart at all, so there is nothing
      # to protect and nothing it could silently overwrite. Measured before this fix: such a file
      # NEVER reached an already-installed tree -- only a fresh install ever saw it, permanently.
      if [ ! -f "$installed" ]; then
        if [ "$mode" = "template" ]; then
          render_seed_template <"$f" >"$installed.seedtmp" && mv "$installed.seedtmp" "$installed"
          if [ -x "$f" ]; then chmod 755 "$installed"; else chmod 644 "$installed"; fi
        else
          cp "$f" "$installed"
        fi
        SEED_REFRESH_ADDED=$((SEED_REFRESH_ADDED + 1))
        continue
      fi
      refresh_one_seed_file "$f" "$installed" "$src_rel/$name/$base" "$mode"
    done
    # SEEDREFDIR1018: the references/ subdir a SKILL.md points at. An existing
    # copy follows the same untouched-only rule. A MISSING one is the single
    # exception to "never add files": it is added only when the installed
    # SKILL.md is now byte-identical to the shipped one -- that copy runs our
    # text, and our text points at the file. A locally edited SKILL.md is the
    # operator's, so its directory gets nothing added.
    skill_current=0
    if [ -f "${d}SKILL.md" ] && [ -f "$target_root/$name/SKILL.md" ]; then
      want="$(render_seed_file "${d}SKILL.md" "$mode" | shasum -a 256 | awk '{print $1}')"
      have="$(shasum -a 256 <"$target_root/$name/SKILL.md" | awk '{print $1}')"
      [ "$want" = "$have" ] && skill_current=1
    fi
    # Subdir files: the TRACKED ones only, the same set the seed loops copy
    # (an untracked or ignored file can be a secret; SEEDSKILLSUB1018). Read
    # into a variable first: the loop body must update the counters in THIS
    # shell, not in a pipeline subshell.
    tracked="$(git -C "$d" ls-files 2>/dev/null)"
    while IFS= read -r rel; do
      case "$rel" in */*) ;; *) continue ;; esac
      [ "$subdirs" = "all" ] || case "$rel" in references/*) ;; *) continue ;; esac
      f="$d$rel"
      [ -f "$f" ] || continue
      installed="$target_root/$name/$rel"
      if [ -f "$installed" ]; then
        refresh_one_seed_file "$f" "$installed" "$src_rel/$name/$rel" "$mode"
      elif [ "$skill_current" = "1" ]; then
        sched_pre_verify_once
        mkdir -p "$(dirname "$installed")"
        if [ "$mode" = "verbatim" ]; then
          cp -p "$f" "$installed"   # verbatim keeps the mode bits (a skill's scripts)
        else
          render_seed_file "$f" "$mode" >"$installed.seedtmp" && mv "$installed.seedtmp" "$installed"
          if [ -x "$f" ]; then chmod 755 "$installed"; else chmod 644 "$installed"; fi
        fi
        SEED_REFRESH_UPDATED=$((SEED_REFRESH_UPDATED + 1))
        sched_dir_refreshed=1
      fi
    done <<EOF_TRACKED
$tracked
EOF_TRACKED
    # Scheduled-task registry: a refreshed scheduled task changed on disk, so its registry
    # hash must be renewed or the runner refuses it -- but ONLY when the task is
    # provably trusted, and right now (not at the end of the whole run), so the
    # runner's ticks in between do not flag it as "NOT firing".
    if [ "$sched_task" = "1" ] && [ "$sched_dir_refreshed" = "1" ]; then
      register_refreshed_schedule "$name" "$sched_pre_ok" "$target_root/$name" "$d" "$mode"
    fi
  done
  return 0
}

# The shipped files under a seed dir $1, relative to it: what git tracks (an untracked or ignored file can be a secret;
# SEEDSKILLSUB1018). A seam of scripts/lib/seed-refresh.sh; the Docker image defines its own.
seed_tracked_files() {
  git -C "$1" ls-files 2>/dev/null
}

run_seed_refresh() {
  if ! command -v refresh_untouched_seeds >/dev/null 2>&1; then
    echo "  seed refresh skipped: $INSTALL_DIR/scripts/lib/seed-refresh.sh is missing"
    return 0
  fi
  # Self-initialising counters: the function must not depend on a caller having
  # set them, or it dies under `set -u` the moment it is called from anywhere
  # else (a test harness found exactly that).
  SEED_REFRESH_UPDATED="${SEED_REFRESH_UPDATED:-0}"
  SEED_REFRESH_KEPT="${SEED_REFRESH_KEPT:-0}"
  SEED_REFRESH_MERGED="${SEED_REFRESH_MERGED:-0}"
  SEED_REFRESH_ADDED="${SEED_REFRESH_ADDED:-0}"
  # .env values feed the template rendering; without MAIN_AGENT_ID a rendered
  # comparison would be meaningless, so templated tasks are skipped then.
  if [ -f "$INSTALL_DIR/.env" ]; then
    MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(sed -n 's/^MAIN_AGENT_ID=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    BOT_NAME="${BOT_NAME:-$(sed -n 's/^BOT_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    OWNER_NAME="${OWNER_NAME:-$(sed -n 's/^OWNER_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    WEB_PORT="${WEB_PORT:-$(sed -n 's/^WEB_PORT=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
  fi
  # TEMPLATE, not verbatim (card 041681b5): seed skills carry {{INSTALL_DIR}}, and copying them
  # byte-for-byte shipped that placeholder into commands agents are told to run. render_seed_template
  # only replaces the known UPPERCASE identity placeholders, so the i18n skill's {{name}} examples --
  # which are its subject matter -- pass through untouched. "all" (SEEDSKILLSUB1018/SEEDREFDIR1018):
  # a skill's subdirs (scripts/, references/, ...) refresh too, not just its top-level files.
  refresh_untouched_seeds "seed-skills" "$HOME/.claude/skills" "template" "all"
  if [ -n "${MAIN_AGENT_ID:-}" ]; then
    refresh_untouched_seeds "seed-scheduled-tasks" "$HOME/.claude/scheduled-tasks" "template"
    # SEEDREFRESH826, adopted from upstream in the B-wave (card 39b32ac6). The TOP-LEVEL
    # scheduled-tasks/ dir is seeded once by ensureDefaultScheduledTasks and was never refreshed
    # afterwards, so every shipped fix to those tasks reached NEW installs only. Not taken on
    # upstream's word: measured on this host with the same comparison refresh_untouched_seeds
    # itself uses (render the template, hash both sides) -- 6/6 installed copies had drifted,
    # reggeli-napindito/SKILL.md worst at 1190 B installed against 6351 B shipped.
    # Safe by construction: the function refreshes only copies that are still byte-identical to
    # something we shipped, so a locally-edited task is kept, not overwritten.
    # "seeded", not "template": that seeder rewrites the config's agent field and
    # substitutes nothing else in it (#2285, render_seeded_task_config).
    refresh_untouched_seeds "scheduled-tasks" "$HOME/.claude/scheduled-tasks" "seeded"
  fi
  if [ "$SEED_REFRESH_UPDATED" -gt 0 ] || [ "$SEED_REFRESH_MERGED" -gt 0 ] || [ "$SEED_REFRESH_ADDED" -gt 0 ]; then
    echo -e "  ${GREEN}✓${NC} Szallitott skill/feladat frissitve: ${SEED_REFRESH_UPDATED} (erintetlen masolat), ${SEED_REFRESH_MERGED} (osszefesulve helyi szerkesztessel), ${SEED_REFRESH_ADDED} (uj fajl potolva); megtartva: ${SEED_REFRESH_KEPT} (konfliktus vagy nem osszefesulheto)"
  fi
  # Scheduled-task registry: one summary line at the end, so an unattended auto-update log
  # shows every refreshed-but-unregistered task in one place.
  if [ -n "$(echo "${SCHED_REVIEW_NAMES:-}" | tr -d ' ')" ]; then
    echo -e "  ${ORANGE:-}⚠${NC:-} Kezi atnezesre varo utemezett feladatok (frissitve, de NEM regisztralva):${SCHED_REVIEW_NAMES}"
  fi
  return 0
}
# Scheduled-task registry: the schedule runner fires a task only if its
# files hash-match the dashboard's registry (store/claudeclaw.db). A task dir
# THIS script creates from the seed is entirely shipped content, so it is
# registered here through the registry CLI of the CURRENTLY built dist (a
# REFRESHED dir goes through register_refreshed_schedule below, which checks
# trust first). On the very first update to a build with the guard the CLI is
# not built yet -- that is fine: the dashboard's one-time upgrade backfill
# registers every task on disk at its first start. Idempotent; clears the
# pending list.
register_seeded_schedules() {
  _names="${SCHED_REGISTER_NAMES:-}"
  SCHED_REGISTER_NAMES=""
  [ -n "$(echo "$_names" | tr -d ' ')" ] || return 0
  _cli="$INSTALL_DIR/dist/web/schedule-registry-cli.js"
  if [ ! -f "$_cli" ] || ! command -v node >/dev/null 2>&1; then
    echo -e "  ${ORANGE}⚠${NC} Utemezes-regisztracio kihagyva (nincs $_cli):${_names}. Az elso, registry-t tartalmazo frissitesnel ezt a dashboard egyszeri backfillje potolja; kulonben build utan: node $_cli register${_names}"
    return 0
  fi
  # shellcheck disable=SC2086 # word-splitting the name list is intended
  if node "$_cli" register --source update-sh $(printf '%s\n' $_names | sort -u) >/dev/null 2>&1; then
    echo -e "  ${GREEN}✓${NC} Utemezett feladatok regisztralva:$(printf ' %s' $(printf '%s\n' $_names | sort -u))"
  else
    echo -e "  ${ORANGE}⚠${NC} Utemezes-regisztracio sikertelen:${_names} -- futtasd: node $_cli status"
  fi
  return 0
}

# Scheduled-task registry, seed refresh: the seed refresh rewrites a task only FILE BY
# FILE -- a locally modified sibling (SKILL.md, task-config.json, an in-dir
# preCheck script) is kept. Registering the whole dir afterwards would make that
# kept file trusted, i.e. launder a plant on the next (unattended) auto-update
# that ships a change to any other file of the task. So a refreshed task is
# re-registered only if
#   (a) it verified OK against the registry BEFORE the refresh (its kept files
#       were already trusted; the refreshed ones are ours), or
#   (b) every file now in its dir, references/ included, equals the CURRENT
#       shipped content (sched_task_all_shipped).
# Anything else stays unregistered (the runner skips it) and is listed for
# operator review.
SCHED_REVIEW_NAMES=""

# Registry verdict of task $1 as it is on disk NOW:
#   0 = trusted (ok), 1 = a REAL not-ok verdict (unregistered / hash mismatch /
#   not found), 2 = UNKNOWN: no CLI (first update to a guard build, or an
#   unbuilt dist), no node, a CLI without `verify` (usage exit 2), or a crash.
# A crash also exits 1 in node, so 1 counts only together with the CLI's own
# "<verdict> <name>" line.
sched_task_verified_ok() {
  _sv_cli="$INSTALL_DIR/dist/web/schedule-registry-cli.js"
  [ -f "$_sv_cli" ] || return 2
  command -v node >/dev/null 2>&1 || return 2
  _sv_rc=0
  _sv_out="$(node "$_sv_cli" verify "$1" 2>/dev/null)" || _sv_rc=$?
  [ "$_sv_rc" = "0" ] && return 0
  # registry-error = the CLI could not read the registry: unknown, not a verdict.
  if [ "$_sv_rc" = "1" ] && printf '%s\n' "$_sv_out" | grep -xE "[a-z-]+ $1" | grep -qv '^registry-error '; then
    return 1
  fi
  return 2
}

# True (0) iff every entry of the installed task dir $1 is shipped content:
#   - a regular top-level file (no symlink) byte-identical to the current
#     shipped version of the same file in the seed source dir $2 (rendered when
#     $3 = "template"), or
#   - the references/ subdir (SEEDREFDIR1018) or a file under it: the subdir
#     a real directory (no symlink) that the seed has too, and each file in it
#     byte-identical to a file git TRACKS at the same path in the seed (the same
#     set the seed loops copy).
# Any other entry fails: an extra file with no shipped counterpart (e.g. a
# planted preCheck script), a symlink, any other subdir.
sched_task_all_shipped() {
  _sa_dir="${1%/}"; _sa_src="${2%/}"; _sa_mode="${3:-verbatim}"
  [ -d "$_sa_dir" ] || return 1
  _sa_list="$(find "$_sa_dir" -mindepth 1 2>/dev/null)" || return 1
  [ -n "$_sa_list" ] || return 1
  _sa_tracked="$(git -C "$_sa_src" ls-files 2>/dev/null)"
  while IFS= read -r _sa_entry; do
    [ -n "$_sa_entry" ] || continue
    _sa_rel="${_sa_entry#"$_sa_dir"/}"
    [ ! -L "$_sa_entry" ] || return 1
    _sa_seed="$_sa_src/$_sa_rel"
    case "$_sa_rel" in
      references)
        [ -d "$_sa_entry" ] && [ ! -L "$_sa_seed" ] && [ -d "$_sa_seed" ] || return 1
        continue ;;
      references/*)
        [ -f "$_sa_entry" ] || return 1
        printf '%s\n' "$_sa_tracked" | grep -qxF -- "$_sa_rel" || return 1 ;;
      */*) return 1 ;;
      *) [ -f "$_sa_entry" ] || return 1 ;;
    esac
    [ ! -L "$_sa_seed" ] && [ -f "$_sa_seed" ] || return 1
    _sa_want="$(render_seed_file "$_sa_seed" "$_sa_mode" | shasum -a 256 | awk '{print $1}')"
    _sa_have="$(shasum -a 256 <"$_sa_entry" 2>/dev/null | awk '{print $1}')"
    [ -n "$_sa_have" ] && [ "$_sa_want" = "$_sa_have" ] || return 1
  done <<EOF_SA
$_sa_list
EOF_SA
  return 0
}

# $1 task name, $2 pre-refresh verdict (1 = trusted, 0 = not trusted,
# u = unknown), $3 installed dir, $4 seed source dir, $5 verbatim|template.
register_refreshed_schedule() {
  _rr_name="$1"; _rr_pre="$2"; _rr_dir="$3"; _rr_src="$4"; _rr_mode="${5:-verbatim}"
  if [ "$_rr_pre" = "1" ] || sched_task_all_shipped "$_rr_dir" "$_rr_src" "$_rr_mode"; then
    SCHED_REGISTER_NAMES="$_rr_name"
    register_seeded_schedules
    return 0
  fi
  SCHED_REVIEW_NAMES="${SCHED_REVIEW_NAMES:-} $_rr_name"
  if [ "$_rr_pre" = "0" ]; then
    echo -e "  ${ORANGE:-}⚠${NC:-} Utemezett feladat NEM regisztralva (kezi atnezes kell): $_rr_name -- a frissites elott sem volt megbizhato, es a konyvtaraban nem csak szallitott tartalom van. A runner addig kihagyja. Atnezes utan: node $INSTALL_DIR/dist/web/schedule-registry-cli.js status ; register $_rr_name"
  else
    # No usable CLI: on the first update to a guard build (old dist) the
    # dashboard's one-time backfill will register AND fire this task as it is
    # on disk, so "the runner skips it" would be false here.
    echo -e "  ${ORANGE:-}⚠${NC:-} Utemezett feladat NEM regisztralva (kezi atnezes kell): $_rr_name -- a registry-ellenorzes nem futott (nincs vagy nem mukodik: $INSTALL_DIR/dist/web/schedule-registry-cli.js verify), a frissites elotti allapota ISMERETLEN, es a konyvtaraban nem csak szallitott tartalom van. Ha ez az elso frissites a registry-t tartalmazo buildre, a dashboard egyszeri backfillje az elso indulaskor regisztralja es a runner futtatni fogja: nezd at MOST ($_rr_dir). Kulonben build utan: node $INSTALL_DIR/dist/web/schedule-registry-cli.js status ; register $_rr_name"
  fi
  return 0
}

# PERSONAESC1107 seed A: the seeds' language, read only (scripts/lib/seed-lang.sh -> persona-template.sh agent_text_lang;
# update.sh never decides it). Every seeding and refresh below reads i18n/en/<rel> for <rel> on en when it exists.
# Without the helper (a tree from before seed A): Hungarian, as before.
SEED_LANG=hu
if [ -f "$INSTALL_DIR/scripts/lib/seed-lang.sh" ]; then
  . "$INSTALL_DIR/scripts/lib/seed-lang.sh"
  SEED_LANG="$(seed_lang "$INSTALL_DIR")"
fi

run_seed_refresh

# Marketplace channel plugins (SLACKPLUGINVER1006): the official
# `claude plugin update`, on every config dir that already has the plugin.
# Here, before the "already up to date" exit, so a plugin release also reaches
# an install whose marveen code did not move; the new version is loaded at the
# next channel start (the restart below, or the next natural one). Outside any
# channel session, never installs, never fatal: scripts/lib/channel-plugin-refresh.sh.
if [ -f "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" ]; then
  ( . "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" && refresh_channel_plugins "$INSTALL_DIR" "$HOME" ) || true
fi

# >>> NPM_CI_STATE_DECISION_BLOCK_START (card 508153a9)
if [ "$OLD_VERSION" = "$NEW_VERSION" ]; then
  # Already on the latest commit -- but "no new commits" does NOT guarantee the
  # compiled dist/ matches the source. A prior update can pull new source and
  # then ABORT before building (set -e on a transient build/npm error, run
  # detached with stdio:'ignore' so the failure is invisible). That leaves
  # git=NEW + dist=OLD, and because this branch used to `exit 0`, every later
  # re-run skipped the build too -- the stale dist never self-healed (the
  # "two updates + a reboot didn't fix it" symptom). We detect it with a
  # build-marker: dist/.built-commit records the commit dist was built from.
  # If it is missing or != HEAD (or --rebuild was passed), the dist is stale,
  # so we fall through to the normal build + restart instead of exiting.
  BUILT_COMMIT="$(cat "$BUILT_COMMIT_FILE" 2>/dev/null || echo "")"
  DIST_STALE=0
  if [ ! -d "$INSTALL_DIR/dist" ] || [ "$BUILT_COMMIT" != "$NEW_VERSION_FULL" ]; then
    DIST_STALE=1
  fi

  # DEPS_STALE (card 508153a9, RedHat R1): the exact gap this card closes. OLD_VERSION==NEW_VERSION
  # here means nothing new to pull -- including right after sync_live_install() (marveen-land.sh)
  # fast-forwards $INSTALL_DIR's source outside of this script entirely, moving package-lock.json
  # without ever running npm ci. Without this check, a dist-fresh / no-reseed-flag run took the
  # "already up to date" exit at the bottom of this branch WITHOUT ever reaching the npm-ci decision
  # below (that decision is only reached if this branch falls through) -- the stale node_modules
  # would sit there, invisible, until a later update happened to also change package.json's text.
  DEPS_STALE=0
  # RedHat B1 (6070f801, comment 15695): this script runs under `set -e` (line 4). A BARE
  # `cmd; RC=$?` is NOT exempt from errexit -- only a command that is part of an &&/|| list or an
  # if/while condition is. The checker's own confirmed-fresh signal is rc=1 (see the fail-closed
  # comment below), which is the NORMAL case on a fresh node_modules, so the script aborted right
  # here on every ordinary run and never reached the fail-closed check it was meant to feed.
  DEPS_STALE_RC=0
  python3 "$NODE_MODULES_STALE_CHECK_PY" "$INSTALL_DIR" || DEPS_STALE_RC=$?
  # Fail-closed (card 6070f801, WhiteHat F1): exit 1 is the ONLY confirmed-fresh signal the checker
  # gives. Any other code (0=confirmed stale, 127=python3 itself missing, or an uncaught crash) must
  # be treated as stale -- `if python3 ...; then` used to treat every nonzero code as "not stale",
  # which silently skipped the self-heal on a crash or a missing interpreter.
  if [ "$DEPS_STALE_RC" -ne 1 ]; then
    DEPS_STALE=1
  fi

  if [ "$FORCE_REBUILD" = "1" ] || [ "$DIST_STALE" = "1" ] || [ "$DEPS_STALE" = "1" ]; then
    # Self-heal (or forced): do NOT exit, do NOT set SKIP_BUILD -- let the
    # build block below run and the script reach the end-of-run restart. The dep-install diff
    # (OLD..NEW) is empty here, but the state-based check right below independently re-evaluates
    # node_modules staleness and will still trigger npm ci when DEPS_STALE=1.
    if [ "$FORCE_REBUILD" = "1" ]; then
      echo -e "  ${ORANGE}↻${NC} Mar a legfrissebb verzion ($NEW_VERSION), de --rebuild -> ujraforditas + restart"
    elif [ "$DEPS_STALE" = "1" ]; then
      echo -e "  ${ORANGE}↻${NC} Mar a legfrissebb verzion ($NEW_VERSION), de a node_modules elavult a sajat lockhoz kepest -> ongyogyito fuggoseg-telepites + ujraforditas + restart"
    else
      echo -e "  ${ORANGE}↻${NC} Mar a legfrissebb verzion ($NEW_VERSION), de a dist elavult (built=${BUILT_COMMIT:-none}) -> ongyogyito ujraforditas + restart"
    fi
  elif [ "$RESEED_FLEET" != "1" ] && [ "$REGEN_CLAUDEMD" != "1" ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${GREEN}✓${NC} Already on the latest version ($NEW_VERSION)"
    else
      echo -e "  ${GREEN}✓${NC} Már a legfrissebb verzión vagy ($NEW_VERSION)"
    fi
    # Report SUCCESS explicitly. RESULT_STATUS defaults to "failed" (line 22)
    # and is only flipped to a success verdict by the detached restart
    # finalizer (_finish success ...). This happy path exits 0 WITHOUT
    # restarting, so without setting the status here the EXIT trap's
    # write_result records {status:"failed",phase:"pull",code:0} -- a false
    # failure that the dashboard shows as "update failed" every time the box
    # is already current. Set the real outcome before the clean exit.
    RESULT_STATUS="success"
    RESULT_PHASE="up-to-date"
    RESULT_MSG="Mar a legfrissebb verzion ($NEW_VERSION); nincs teendo."
    # Nothing to pull, but an auto-stash may still be sitting on top of HEAD
    # (dashboard's "stash + update" run against an already-current checkout).
    # Without this, the operator's local files stay stashed with no restore.
    restore_stash_before_exit
    exit 0
  else
    # --reseed-fleet / --regen-claudemd are explicit refresh requests, so they
    # run even when the code is already current. dist is verified fresh (marker
    # == HEAD), so skip the dep-install + build below and jump to the
    # seed/identity refresh.
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${GREEN}✓${NC} Already on the latest version ($NEW_VERSION), continuing due to fleet-reseed/regen flag"
    else
      echo -e "  ${GREEN}✓${NC} Már a legfrissebb verzión ($NEW_VERSION), folytatás a kért fleet-reseed/regen miatt"
    fi
    SKIP_BUILD=1
  fi
fi

# Install deps if package.json OR package-lock.json changed. Use `npm ci`
# (not `npm install`) so the install is byte-exact against the committed
# lockfile -- a supply-chain-compromised package that ships a new semver-
# compatible version will NOT sneak in on a patch upgrade. Then run
# `npm audit` at high severity and ABORT the update if any known-high or
# critical CVE is present in the installed production tree. The operator
# gets a loud stop with a CVE pointer instead of silently running a
# patched-over malicious dep.
#
# The git-diff check alone is NOT enough (card 508153a9, RedHat R1 follow-up on d1641163): it only
# sees OLD_VERSION..NEW_VERSION, which is empty right after sync_live_install() (marveen-land.sh)
# fast-forwards $INSTALL_DIR's source without running npm ci there -- a landing can move
# package-lock.json while $INSTALL_DIR/node_modules stays on the old packages, and this script
# would see "no diff" and never notice. Add a state-based check, the same helper fleet-test.sh uses
# for the identical decision (store/node-modules-stale-check.py), so a stale node_modules is caught
# regardless of what the diff says.
# RedHat B1 (6070f801, comment 15695): same errexit gap as the DEPS_STALE check above -- a bare
# `cmd; RC=$?` under `set -e` aborts the script when cmd's exit code (rc=1, confirmed-fresh, the
# normal case) is nonzero, before the assignment below is ever reached.
NPM_CI_DEPS_STALE_RC=0
python3 "$NODE_MODULES_STALE_CHECK_PY" "$INSTALL_DIR" || NPM_CI_DEPS_STALE_RC=$?
# Fail-closed (card 6070f801, WhiteHat F1): exit 1 is the ONLY confirmed-fresh signal; any other
# code (0=confirmed stale, 127=python3 itself missing, or an uncaught crash) must trigger npm ci,
# the same contract as the DEPS_STALE check above.
if git diff "$OLD_VERSION" "$NEW_VERSION" --name-only | grep -qE "^package(-lock)?\.json$" \
  || [ "$NPM_CI_DEPS_STALE_RC" -ne 1 ]; then
  echo -e "  Fuggosegek frissitese (lock-strict)..."
  RESULT_PHASE="npm-ci"
  # --include=dev adopted from upstream (AUTOUPDNODEENV905, card 50af1a27). Under
  # NODE_ENV=production a plain `npm ci` PRUNES the compiler, so the TypeScript build
  # below dies with nothing to point at. No-op on this host today -- NODE_ENV is set
  # nowhere in .env, start.sh, install-linux.sh or this script (measured 2026-09-06) --
  # so this is closing a latent hole, not a live outage. The audit below keeps its own
  # --omit=dev, so the security scope is unchanged.
  NPM_CI_RC=0
  retry 3 3 npm ci --silent --include=dev || NPM_CI_RC=$?
  [ "$NPM_CI_RC" -eq 0 ] || npm_ci_failed "$NPM_CI_RC"
  # Security posture check, NOT a hard gate. npm audit queries the
  # registry and can fail for reasons entirely outside the operator's
  # control (network blip, upstream CVE newly disclosed minutes ago,
  # private-registry auth hiccup). Exiting here would leave a half-
  # upgraded install: new source + new node_modules + stale dist/ + old
  # services. Instead, warn loudly and continue; the operator decides
  # whether to roll back.
  echo -e "  Biztonsagi ellenorzes..."
  if ! npm audit --audit-level=high --omit=dev --silent; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  WARNING: npm audit reported high-severity item(s)."
    else
      echo -e "  FIGYELEM: npm audit magas-súlyosságú tételt jelzett."
    fi
    echo -e "  A frissites folytatodik, de vizsgald meg: npm audit --omit=dev"
  fi
fi
# <<< NPM_CI_STATE_DECISION_BLOCK_END

# Native module rebuild for current Node ABI (critical when Node version changes;
# better-sqlite3 NODE_MODULE_VERSION must match the running node binary).
# Skipped on an already-up-to-date --reseed-fleet/--regen-claudemd run: the
# compiled tree did not change, only the seeded skills/tasks need refreshing.
if [ "${SKIP_BUILD:-0}" != "1" ]; then
  RESULT_PHASE="build"
  # #950: prefer the Node-API prebuild; only rebuild if it does not load, and
  # NEVER --build-from-source. A source build under a Node the toolchain cannot
  # target (24/26) failed AND deleted the working binary, and the update then
  # restarted with no native module; the old rollback ran the same failing
  # command. The load check below is the real gate.
  if ! native_module_loads; then
    retry 2 3 npm rebuild better-sqlite3 --silent || true
  fi

  # Rebuild. On failure, auto-rollback to the pre-update commit (safe ff-only
  # ancestor) and rebuild that, leaving the box on a WORKING old version rather
  # than git=NEW/dist=OLD.
  # Clean build: `tsc` emits into dist/ WITHOUT wiping it, so a stale/orphaned
  # dist file can survive a rebuild and crash-loop the app at import time.
  # Incident 2026-07-25: dist/web/federation/capabilities.js imported
  # OWNER_NAME_PLACEHOLDER from a stale dist/config.js that lacked the export
  # (added in a later source commit) -> ESM SyntaxError crash-loop for ~1h,
  # while the build-marker still matched HEAD so the self-heal thought dist was
  # fresh. Wiping dist before every build makes each build internally coherent.
  echo -e "  Forditas..."
  rm -rf "$INSTALL_DIR/dist"
  if ! retry 2 3 npm run build --silent; then
    echo -e "${RED}HIBA:${NC} build sikertelen. Visszaallitas a korabbi verziora (${OLD_VERSION})..."
    ROLLED_BACK=0
    if [ -n "$OLD_VERSION_FULL" ] && rollback_guard_check "$INSTALL_DIR" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$OLD_VERSION_FULL" "update-build-failure"; then
      git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
      # Restore the dependency tree of the OLD version before rebuilding it: the
      # failed `npm ci` above may have pruned dev deps (NODE_ENV=production),
      # and without the compiler this rollback build would also fail silently,
      # leaving git=OLD + node_modules=pruned (AUTOUPDNODEENV905 finding A).
      npm ci --silent --include=dev 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      rm -rf "$INSTALL_DIR/dist"
      npm run build --silent 2>/dev/null || true
      [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
      ROLLED_BACK=1
    fi
    if [ "$ROLLED_BACK" = "1" ]; then
      RESULT_STATUS="rolled-back"
      RESULT_MSG="A build elbukott; a rendszer visszaallt a korabbi mukodo verziora (${OLD_VERSION}). A frissites nem ment ki."
    else
      # Guard refused (or there was no target): stay put and say so plainly.
      # Reporting this as "rolled-back" would be the exact false-success the
      # guard exists to prevent.
      RESULT_STATUS="failed"
      RESULT_MSG="A build elbukott, ES a visszaallitast a rollback-guard megtagadta (elavult/tul tavoli cel). A rendszer a jelenlegi verzion maradt, kezi beavatkozas kell: ./recovery-prev-version.sh --list"
    fi
    restore_stash_before_exit
    exit 6
  fi

  # #950 (Koteg 26, upstream): verify the native module actually loads before we
  # restart anything. If it does not, roll back to the previous working version
  # (whose prebuild loads) WHILE IT IS STILL RUNNING, rather than restarting into
  # a dashboard that cannot open its database. Rollback gated by rollback_guard_check
  # (card 980454f7), same pattern as the build-failure branch above.
  if ! native_module_loads; then
    echo -e "${RED}HIBA:${NC} a better-sqlite3 modul nem toltheto be a frissites utan. Visszaallitas (${OLD_VERSION})..."
    # #950 follow-up: name the Node version and the requirement, so a host still
    # on Node 20 learns WHY every update rolls back (better-sqlite3 13.x needs
    # Node >=22) instead of only seeing "the module cannot load".
    echo -e "  ${DIM}Futo Node: $(node -v 2>/dev/null || echo '?'). A better-sqlite3 13.x Node 22 vagy ujabbat igenyel; ha ez alatt futsz, frissitsd a Node-ot es futtasd ujra a frissitest.${NC}"
    ROLLED_BACK=0
    if [ -n "$OLD_VERSION_FULL" ] && rollback_guard_check "$INSTALL_DIR" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$OLD_VERSION_FULL" "update-native-module-load-failure"; then
      git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
      npm ci --silent --include=dev 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      npm run build --silent 2>/dev/null || true
      [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
      ROLLED_BACK=1
    fi
    if [ "$ROLLED_BACK" = "1" ]; then
      RESULT_STATUS="rolled-back"
      RESULT_MSG="A frissites utan a natv adatbazis-modul nem toltodott be (futo Node: $(node -v 2>/dev/null || echo ?); a better-sqlite3 13.x Node 22 vagy ujabbat igenyel). A rendszer visszaallt a korabbi mukodo verziora (${OLD_VERSION}). A frissites nem ment ki."
    else
      RESULT_STATUS="failed"
      RESULT_MSG="A natv adatbazis-modul nem toltodik be, ES a visszaallitast a rollback-guard megtagadta (elavult/tul tavoli cel). A rendszer a jelenlegi verzion maradt, kezi beavatkozas kell: ./recovery-prev-version.sh --list"
    fi
    restore_stash_before_exit
    exit 6
  fi

  # Stamp the build-marker AFTER a successful build (set -e means we only
  # reach this line if the build succeeded). dist/.built-commit records the
  # commit dist was built from, so the already-latest branch above can detect
  # a stale dist on a later run and self-heal. `tsc` emits into dist/ without
  # wiping it, so a marker written here survives subsequent incremental builds;
  # dist/ is gitignored, so the marker is a pure runtime artifact.
  if [ -d "$INSTALL_DIR/dist" ]; then
    echo "$NEW_VERSION_FULL" > "$BUILT_COMMIT_FILE"
  fi
fi

# Hook-ok szinkronizálása (~/.claude/hooks/ + ~/.claude/settings.json).
# Minden scripts/install-*-hook.sh idempotens. Új hook-féle védelmet
# committelve a következő update auto-deploy-olja minden installáción.
if [ -x "$INSTALL_DIR/scripts/sync-hooks.sh" ]; then
  echo -e "  Hook-ok szinkronizalasa..."
  bash "$INSTALL_DIR/scripts/sync-hooks.sh" || echo -e "  FIGYELEM: sync-hooks.sh nem-nulla exit; manualisan ellenorizd."
fi

# Unit maintenance (morning-timer repair + channels restart-policy migration)
# deliberately does NOT live here any more. It ran from this spot for weeks and
# was unreachable on an already-current machine, because the up-to-date branch
# exits ~150 lines above. It now runs before that exit -- see the block above
# the OLD_VERSION check. Do not move repairs back down here.

# ExecStartPre native-module guard migration (Linux only). ensure-native-modules.sh
# rebuilds better-sqlite3 for the current Node ABI before the unit starts (the
# "Could not locate the bindings file" crash-loop, root-caused 2026-07-03).
# install-linux.sh wires it in for new installs, but hosts installed before that
# fix -- or that had it stripped by a manual unit edit -- never get it, so a
# restart during/after a Node/npm upgrade can crash-loop with no self-heal (Peti
# report 2026-08-05: has to start WSL/MikroB by hand). Idempotent: only adds the
# line when missing, right before ExecStart=.
migrate_native_module_guard() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for svc_unit in "$units_dir/"*-channels.service "$units_dir/"*-dashboard.service; do
    [ -f "$svc_unit" ] || continue
    grep -q '^ExecStartPre=.*ensure-native-modules\.sh' "$svc_unit" && continue
    guard="$INSTALL_DIR/scripts/ensure-native-modules.sh"
    [ -x "$guard" ] || continue
    if sed -i.marveen-bak "s|^ExecStart=|ExecStartPre=${guard}\nExecStart=|" "$svc_unit" 2>/dev/null; then
      rm -f "${svc_unit}.marveen-bak"
      _patched=1
      echo -e "  Unit javitva (natic-modul guard ExecStartPre felvéve): $(basename "$svc_unit")"
    else
      echo -e "  FIGYELEM: a unit nem volt irhato: $svc_unit"
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}
migrate_native_module_guard

# StartLimit* section-placement migration (Linux only). systemd only honors
# StartLimitIntervalSec/StartLimitBurst under [Unit]; earlier templates wrote
# them under [Service], where systemd logs "Unknown key" and silently ignores
# them -- so a tight crash-loop never trips the built-in stop-restarting safety
# net. Idempotent: only adds the [Unit]-section copy when missing there; leaves
# the harmless ignored [Service] copy alone.
migrate_channels_startlimit() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    if awk '/^\[Unit\]/{u=1;next} /^\[/{u=0} u&&/^StartLimitIntervalSec=/{f=1} END{exit !f}' "$chan_unit"; then
      continue
    fi
    if sed -i.marveen-bak '/^\[Unit\]/a StartLimitIntervalSec=300\nStartLimitBurst=5' "$chan_unit" 2>/dev/null; then
      rm -f "${chan_unit}.marveen-bak"
      _patched=1
      echo -e "  Csatorna-unit javitva (StartLimit* felvéve [Unit]-be): $(basename "$chan_unit")"
    else
      echo -e "  FIGYELEM: a csatorna-unit nem volt irhato: $chan_unit"
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}
migrate_channels_startlimit

# Seed skills & scheduled tasks (idempotent: skip existing)
# Source .env for template variables needed by seed-scheduled-tasks
MAIN_AGENT_ID=""
BOT_NAME=""
OWNER_NAME=""
if [ -f "$INSTALL_DIR/.env" ]; then
  MAIN_AGENT_ID=$(grep '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" | cut -d= -f2-)
  BOT_NAME=$(grep '^BOT_NAME=' "$INSTALL_DIR/.env" | cut -d= -f2-)
  OWNER_NAME=$(grep '^OWNER_NAME=' "$INSTALL_DIR/.env" | cut -d= -f2-)
fi
SKILLS_DIR="$HOME/.claude/skills"
SCHED_TARGET_DIR="$HOME/.claude/scheduled-tasks"

# Seed skills (no template vars needed, safe without .env).
# Default: only seed MISSING skills (skip-if-exists), never clobbering the
# operator's copies. With --reseed-fleet: force-refresh the canonical copy of
# every skill that ships under seed-skills/. The loop only ever iterates the
# seed-skills/ source, so a user-authored skill that has no seed-skills/
# counterpart is never visited -- it stays untouched either way.
SEED_SKILLS_DIR="$INSTALL_DIR/seed-skills"
if [ -d "$SEED_SKILLS_DIR" ]; then
  SEED_NEW=0
  SEED_SKIP=0
  SEED_FORCED=0
  for skill_dir in "$SEED_SKILLS_DIR"/*/; do
    [ -d "$skill_dir" ] || continue
    skill_name=$(basename "$skill_dir")
    target="$SKILLS_DIR/$skill_name"
    forced=0
    if [ -d "$target" ]; then
      if [ "$RESEED_FLEET" = "1" ]; then
        rm -rf "$target"
        forced=1
      else
        SEED_SKIP=$((SEED_SKIP + 1))
        continue
      fi
    fi
    mkdir -p "$target"
    for f in "$skill_dir"*; do
      [ -f "$f" ] || continue
      seed_src="$f"
      command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-skills/$skill_name/$(basename "$f")" "${SEED_LANG:-hu}")"
      cp "$seed_src" "$target/$(basename "$f")"
    done
    # SEEDSKILLSUB1018: a skill's subdirs (scripts/, references/, ...) ship too,
    # verbatim and with their mode bits; its SKILL.md points into them.
    # Only the files git TRACKS: a whole-dir copy also carried untracked and
    # ignored files, and fleet-helper's own scripts/.gitignore names exactly
    # those as secrets/personal data (mail_rules.json, .dashboard-token).
    # Outside a git checkout nothing below the top level is copied.
    git -C "$skill_dir" ls-files -z 2>/dev/null | while IFS= read -r -d '' rel; do
      case "$rel" in */*) ;; *) continue ;; esac   # top-level files: the loop above
      mkdir -p "$target/$(dirname "$rel")"
      seed_src="$skill_dir$rel"
      command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-skills/$skill_name/$rel" "${SEED_LANG:-hu}")"
      cp -p "$seed_src" "$target/$rel"
    done
    if [ "$forced" = "1" ]; then SEED_FORCED=$((SEED_FORCED + 1)); else SEED_NEW=$((SEED_NEW + 1)); fi
  done
  if [ "$SEED_NEW" -gt 0 ] || [ "$SEED_SKIP" -gt 0 ] || [ "$SEED_FORCED" -gt 0 ]; then
    echo -e "  ${GREEN}✓${NC} Seed skills: ${SEED_NEW} új, ${SEED_FORCED} frissítve, ${SEED_SKIP} kihagyva"
  fi
fi

# Seed scheduled tasks (requires MAIN_AGENT_ID from .env for template substitution)
SEED_SCHED_DIR="$INSTALL_DIR/seed-scheduled-tasks"
if [ -d "$SEED_SCHED_DIR" ]; then
  if [ -z "$MAIN_AGENT_ID" ]; then
    echo -e "  ${ORANGE}⚠${NC} Seed scheduled tasks kihagyva: .env hiányzik vagy MAIN_AGENT_ID nincs beállítva"
  else
    mkdir -p "$SCHED_TARGET_DIR"
    SCHED_NEW=0
    SCHED_SKIP=0
    SCHED_FORCED=0
    # {{CHAT_ID}} must be substituted here too, not just in the CLAUDE.md regen below: a seeded task
    # that says "report to chat_id <literal>" would post to ONE operator's personal Telegram on every
    # install. Empty when .env has no CHAT_ID -> renders as the bound-channel form, never a stale id.
    # Already resolved once near render_seed_template (card d041760b) -- deliberately NOT re-derived
    # here, so the seed-refresh comparison and this seeding pass can never disagree about the value.
    # Default skip-if-exists; --reseed-fleet force-refreshes the canonical task
    # content (SKILL.md + task-config.json). Task RUN-STATE lives in store/ (not
    # in the task dir), so it is preserved across a force-reseed. Tasks the user
    # authored themselves have no seed-scheduled-tasks/ source -> never visited.
    SCHED_TOMBSTONE="$SCHED_TARGET_DIR/.removed-defaults"
    # SEEDRENDERLITERAL1108: the loop renders through the lib update.sh sourced at the top; a torn checkout without it
    # skips the new-task seeding with one line (the next update seeds them).
    _seed_render_ok=1
    command -v render_seed_template >/dev/null 2>&1 || { _seed_render_ok=0; echo "  new seed tasks skipped: $INSTALL_DIR/scripts/lib/seed-refresh.sh is missing"; }
    for tpl in "$SEED_SCHED_DIR"/*/; do
      [ "${_seed_render_ok:-1}" = 1 ] || break
      [ -d "$tpl" ] || continue
      task_name=$(basename "$tpl")
      target="$SCHED_TARGET_DIR/$task_name"
      forced=0
      if [ -d "$target" ]; then
        if [ "$RESEED_FLEET" = "1" ]; then
          rm -rf "$target"
          forced=1
        else
          SCHED_SKIP=$((SCHED_SKIP + 1))
          continue
        fi
      fi
      mkdir -p "$target"
      # SEEDREFDIR1018: the references/ subdir ships too (see install-linux.sh).
      for sub in "" "references/"; do
        [ -z "$sub" ] || [ -d "$tpl$sub" ] || continue
        mkdir -p "$target/$sub"
        for f in "$tpl$sub"*; do
          [ -f "$f" ] || continue
          # {{WEB_PORT}} belongs here too: install-linux.sh substitutes it in both
          # of its seeding loops, and a task seeded by THIS path used to keep the
          # literal placeholder in its URLs. Same placeholder set on both paths,
          # or a template silently means different things depending on which
          # script created the copy.
          seed_src="$f"
          command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-scheduled-tasks/$task_name/$sub$(basename "$f")" "${SEED_LANG:-hu}")"
          # SEEDRENDERLITERAL1108: the shared render (literal values; the bytes the seed refresh compares against)
          render_seed_template < "$seed_src" > "$target/$sub$(basename "$f")"
        done
      done
      SCHED_REGISTER_NAMES="${SCHED_REGISTER_NAMES:-} $task_name"
      if [ "$forced" = "1" ]; then SCHED_FORCED=$((SCHED_FORCED + 1)); else SCHED_NEW=$((SCHED_NEW + 1)); fi
    done
    register_seeded_schedules
    if [ "$SCHED_NEW" -gt 0 ] || [ "$SCHED_SKIP" -gt 0 ] || [ "$SCHED_FORCED" -gt 0 ]; then
      echo -e "  ${GREEN}✓${NC} Seed scheduled tasks: ${SCHED_NEW} új, ${SCHED_FORCED} frissítve, ${SCHED_SKIP} kihagyva"
    fi
    # Init state files for new seeded tasks
    if [ "$SCHED_NEW" -gt 0 ]; then
      STATE_FILE="$INSTALL_DIR/store/kanban-audit-state.json"
      if [ ! -f "$STATE_FILE" ]; then
        echo '{"last_audit_at":null}' > "$STATE_FILE"
      fi
    fi

    # Seed bumblebee threat-intel catalogs into ~/.claude/tools/
    BB_SEED_TI="$SEED_SCHED_DIR/bumblebee-hygiene-scan/threat-intel"
    BB_TARGET_TI="$HOME/.claude/tools/bumblebee-threat-intel"
    if [ -d "$BB_SEED_TI" ] && [ ! -d "$BB_TARGET_TI" ]; then
      mkdir -p "$BB_TARGET_TI"
      cp "$BB_SEED_TI"/*.json "$BB_TARGET_TI/" 2>/dev/null
      echo -e "  ${GREEN}✓${NC} Bumblebee threat-intel katalógusok telepítve"
    fi
  fi
fi

# --- Main CLAUDE.md identity check / optional regen (fleet-reseed only) ------
# A stale install can carry hardcoded references to agents that do not exist
# here (the origin fleet's roster baked into an old template). We never know
# those names statically -- and must not bake them into the shipped updater --
# so we detect the SYMPTOM generically: inter-agent delegation targets in the
# main CLAUDE.md that are neither this install's main agent nor a real local
# sub-agent under agents/. Warn only; the operator decides (or opts into regen).
if [ "$RESEED_FLEET" = "1" ] || [ "$REGEN_CLAUDEMD" = "1" ]; then
  CLAUDE_MD="$INSTALL_DIR/CLAUDE.md"
  if [ "$REGEN_CLAUDEMD" = "1" ] && [ -f "$INSTALL_DIR/templates/CLAUDE.md.template" ]; then
    # Opt-in: re-render from the canonical template with this install's identity.
    # Back up first -- the operator may have hand-edited CLAUDE.md.
    [ -f "$CLAUDE_MD" ] && cp "$CLAUDE_MD" "$CLAUDE_MD.backup-$(date +%Y%m%d-%H%M%S)"
    # Reuses the SCHED_CHAT_ID resolved once at the top instead of re-deriving it here.
    # A local grep of `^CHAT_ID=` is the key the installer never writes, so that path
    # rendered {{CHAT_ID}} EMPTY into the regenerated CLAUDE.md -- the same defect Cybered
    # found in the seed path, in a third place. Two variables resolving the same value from
    # different keys is what produced this bug family; one source of truth removes the class.
    # PERSONARENDERLITERAL1108: the shared literal render, through a temp file: a failed render keeps CLAUDE.md as it was.
    if RENDER_CHAT_ID="${SCHED_CHAT_ID:-0}" RENDER_TIMEZONE="$(. "$INSTALL_DIR/scripts/lib/install-tz.sh"; z="$(install_tz "$INSTALL_DIR")"; printf '%s' "${z:-UTC}")" \
      render_persona_file "$(. "$INSTALL_DIR/scripts/lib/persona-template.sh"; persona_template "$INSTALL_DIR" CLAUDE.md.template)" "$CLAUDE_MD"; then
      echo -e "  ${GREEN}✓${NC} CLAUDE.md újrarenderelve a sablonból (előző verzió mentve: CLAUDE.md.backup-*)"
    else
      echo -e "  ${RED}HIBA:${NC} a CLAUDE.md nem renderelhető a sablonból; a régi fájl változatlan maradt."
    fi
  elif [ -f "$CLAUDE_MD" ]; then
    KNOWN_IDS=" ${MAIN_AGENT_ID} ${BOT_NAME} "
    if [ -d "$INSTALL_DIR/agents" ]; then
      for d in "$INSTALL_DIR"/agents/*/; do
        [ -d "$d" ] && KNOWN_IDS="${KNOWN_IDS}$(basename "$d") "
      done
    fi
    UNKNOWN=""
    while IFS= read -r tgt; do
      [ -z "$tgt" ] && continue
      case "$tgt" in *[A-Z]*) continue ;; esac           # UPPERCASE placeholder, not an id
      case "$KNOWN_IDS" in *" $tgt "*) continue ;; esac   # a real local agent
      case " $UNKNOWN " in *" $tgt "*) continue ;; esac   # dedupe
      UNKNOWN="$UNKNOWN $tgt"
    done <<INNER_EOF
$(grep -oE '"to"[[:space:]]*:[[:space:]]*"[a-z][a-z0-9_-]*"' "$CLAUDE_MD" 2>/dev/null | sed -E 's/.*"([a-z][a-z0-9_-]*)".*/\1/')
INNER_EOF
    if [ -n "$UNKNOWN" ]; then
      echo -e "  ${ORANGE}⚠${NC} A fő CLAUDE.md olyan inter-agent címzett(ek)re hivatkozik ami NEM létezik ezen az installon:${UNKNOWN}"
      echo -e "     Ez tipikusan egy régi sablon maradéka. Tisztítsd kézzel, vagy futtasd: ./update.sh --regen-claudemd"
    fi
  fi
fi

# Seed config: merge missing keys into existing store/ configs.
# Fresh install: copy if target absent. Existing install: merge new
# categories into autonomy-config.json without touching user-set levels.
SEED_CONFIG_DIR="$INSTALL_DIR/seed-config"
if [ -d "$SEED_CONFIG_DIR" ]; then
  for cfg in "$SEED_CONFIG_DIR"/*.json; do
    [ -f "$cfg" ] || continue
    cfg_name=$(basename "$cfg")
    target="$INSTALL_DIR/store/$cfg_name"
    if [ ! -f "$target" ]; then
      cp "$cfg" "$target"
      echo -e "  ${GREEN}✓${NC} Seed config: $cfg_name"
    elif [ "$cfg_name" = "autonomy-config.json" ] && command -v node >/dev/null 2>&1; then
      MERGED=$(node -e "
        const seed = JSON.parse(require('fs').readFileSync('$cfg','utf8'));
        const live = JSON.parse(require('fs').readFileSync('$target','utf8'));
        const existing = new Set(live.categories.map(c => c.key));
        let added = 0;
        for (const c of seed.categories) {
          if (!existing.has(c.key)) { live.categories.push(c); added++; }
        }
        if (added) {
          live.updated_at = Math.floor(Date.now()/1000);
          require('fs').writeFileSync('$target', JSON.stringify(live,null,2)+'\n');
        }
        console.log(added);
      " 2>/dev/null || echo "0")
      if [ "$MERGED" != "0" ] && [ -n "$MERGED" ]; then
        echo -e "  ${GREEN}✓${NC} autonomy-config.json: ${MERGED} uj kategoria merge-elve"
      fi
    fi
  done
fi

# Slack channel plugin smoke-test: if the marketplace slack-channel ref
# changed since the last update, and a slack-provider agent exists, run
# the smoke-test (if SLACK_SMOKE_TEST_ALLOWED=true in its .env).
SLACK_REF_FILE="$INSTALL_DIR/store/marveen-marketplace-slack-channel-ref.txt"
MARKETPLACE_PLUGIN_DIR="$HOME/.claude/plugins/cache/marveen-marketplace/slack-channel"
if [ -d "$MARKETPLACE_PLUGIN_DIR" ]; then
  # The registry's installPath (and commit) is the version in use; the dir
  # listing alone keeps returning the oldest version dir (SLACKPLUGINVER1006B).
  CURRENT_REF="$( . "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" 2>/dev/null \
    && channel_plugin_current_ref "$HOME/.claude" "slack-channel@marveen-marketplace" )" || true
  if [ -z "$CURRENT_REF" ]; then
    CURRENT_REF="$(ls "$MARKETPLACE_PLUGIN_DIR" 2>/dev/null | head -1)"
  fi
  LAST_REF="$(cat "$SLACK_REF_FILE" 2>/dev/null || true)"
  if [ -n "$CURRENT_REF" ] && [ "$CURRENT_REF" != "$LAST_REF" ]; then
    echo -e "  Slack channel plugin ref valtozott: ${LAST_REF:-ismeretlen} -> $CURRENT_REF"
    SLACK_AGENT=""
    for agent_dir in "$INSTALL_DIR"/agents/*/; do
      if [ -f "${agent_dir}.claude/channels/slack/.env" ]; then
        SLACK_AGENT="$(basename "$agent_dir")"
        break
      fi
    done
    if [ -n "$SLACK_AGENT" ] && [ -x "$INSTALL_DIR/scripts/smoke-test-slack-channel.sh" ]; then
      AGENT_ENV="${INSTALL_DIR}/agents/${SLACK_AGENT}/.claude/channels/slack/.env"
      if grep -q 'SLACK_SMOKE_TEST_ALLOWED=true' "$AGENT_ENV" 2>/dev/null; then
        echo -e "  Slack smoke-test futtatasa ($SLACK_AGENT)..."
        if ! bash "$INSTALL_DIR/scripts/smoke-test-slack-channel.sh" "$SLACK_AGENT"; then
          if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
            echo -e "${RED}WARNING:${NC} Slack smoke-test FAILED. Check the plugin integration."
          else
            echo -e "${RED}FIGYELEM:${NC} Slack smoke-test SIKERTELEN. Ellenőrizd a plugin integrációt."
          fi
        fi
      fi
    fi
    SLACK_REF_TMP="$(mktemp "${SLACK_REF_FILE}.XXXXXX")"
    trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP" "$SLACK_REF_TMP"; touch "$INSTALL_DIR/store/.node-modules-sanctioned-write-end" 2>/dev/null || true' EXIT
    echo "$CURRENT_REF" > "$SLACK_REF_TMP"
    mv "$SLACK_REF_TMP" "$SLACK_REF_FILE"
    trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP"; touch "$INSTALL_DIR/store/.node-modules-sanctioned-write-end" 2>/dev/null || true' EXIT
  fi
fi

# Scrub any polluted channel tokens from the tmux server's global env
# (legacy installs picked this up via `set -a && source .env` in the old
# channels.sh). Leaving it there made every sub-agent poll the main bot
# token and loop on 409 Conflict. Safe to run every update.
if command -v tmux >/dev/null 2>&1; then
  tmux set-environment -g -u TELEGRAM_BOT_TOKEN 2>/dev/null || true
  tmux set-environment -g -u SLACK_BOT_TOKEN 2>/dev/null || true
  tmux set-environment -g -u SLACK_APP_TOKEN 2>/dev/null || true
fi

# Restore auto-stashed local changes before restarting services.
# A stash conflict here typically means the upstream rebase touched
# the same lines the operator had locally; we drop and warn rather
# than block the restart, but the entry stays in `git stash list`
# until the operator deals with it.
#
# Incident (2026-07-12): the build above (SKIP_BUILD branch aside) compiles
# whatever is on disk AT THAT POINT -- the pulled commit WITHOUT the
# operator's stashed local files, since the stash is not popped until here.
# A locally-added source file (e.g. a new route) therefore never made it into
# dist/, even though `git stash pop` puts it back on disk right after: the
# pop happens too late for the build that already ran. Rebuild again below,
# only when the pop actually restored something, to close that gap without
# moving the pop earlier -- an earlier pop would put local edits back on disk
# before the build-failure rollback further up, so a failed build's
# `git reset --hard` would destroy them instead of leaving them safe in the
# stash.
if [ "$STASHED_AUTO" = "1" ]; then
  echo -e "  Auto-stash visszaallitasa..."
  if pop_auto_stash; then
    if [ "${SKIP_BUILD:-0}" != "1" ]; then
      echo -e "  Ujraforditas a visszaallitott helyi valtozasokkal..."
      if ! retry 2 3 npm run build --silent; then
        if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
          echo -e "${RED}WARNING:${NC} Rebuild after stash-restore failed; dist/ may not reflect local changes."
        else
          echo -e "${RED}FIGYELEM:${NC} Az ujraforditas a stash-visszaallitas utan sikertelen; a dist/ lehet hogy nem tartalmazza a helyi valtozasokat."
        fi
        echo -e "          Futtasd kezzel: npm run build"
      elif [ -d "$INSTALL_DIR/dist" ]; then
        echo "$NEW_VERSION_FULL" > "$BUILT_COMMIT_FILE"
      fi
    fi
  fi
fi

# ANETTUPDATESTASH1102 (b): never restart onto an invalid settings.json.
settings_json_gate

# Restart services -- via a DETACHED finalizer.
#
# Two hard constraints force this shape:
#   1) Self-kill: when triggered from the dashboard, update.sh runs INSIDE the
#      marveen-*-dashboard systemd cgroup. stop.sh tears that cgroup down, which
#      reaps THIS script before start.sh runs -> services stay dead. setsid is
#      NOT enough (same cgroup); only a separate cgroup (systemd-run --scope)
#      survives. So the restart must run OUTSIDE our cgroup.
#   2) Health-check + rollback must ALSO survive our death. Since update.sh may
#      be reaped at stop.sh, the whole restart -> health-poll -> rollback-on-fail
#      -> write final result sequence lives in a standalone finalizer script that
#      we launch detached and then exit. The finalizer, not update.sh, owns the
#      outcome file from here on (FINALIZE_LAUNCHED guards the EXIT trap).
#
# XDG_RUNTIME_DIR is derived if unset (service env sometimes trims it), so the
# systemd-run scope can be created instead of silently falling back to a direct
# restart that self-kills and bricks the box.
FINALIZE_SCRIPT="$INSTALL_DIR/store/update-finalize.sh"
cat > "$FINALIZE_SCRIPT" <<'FINALIZE_EOF'
#!/usr/bin/env bash
# Detached update finalizer. Args:
#   $1 INSTALL_DIR  $2 OLD_FULL_SHA  $3 OLD_SHORT  $4 PORT
#   $5 RESULT_FILE  $6 BUILT_COMMIT_FILE  $7 NEW_SHORT  $8 NODE_PIN_DIR
#   $9 NOTIFY (1 = also send a channel report after the outcome; used by the
#             unattended auto-update task, silent for a dashboard-triggered run)
#   $10 WARN (ANETTUPDATESTASH1102: non-empty = the update applied but needs a
#             human -- stash conflict or settings.json gate; verdict "warning")
INSTALL_DIR="$1"; OLD_FULL="$2"; OLD_SHORT="$3"; PORT="$4"
RESULT_FILE="$5"; BUILT="$6"; NEW_SHORT="$7"; NODE_PIN_DIR="$8"; NOTIFY="${9:-0}"; WARN="${10:-}"
# cf8d047a (MEDIUM F1, 3caa7e9f): the very first thing we do, before anything
# that could fail, is prove we actually started -- the launcher's fallback
# below reads this to tell "systemd-run itself never ran us" apart from "we
# ran and then exited non-zero" (a legitimate rolled-back/failed outcome).
touch "$RESULT_FILE.started" 2>/dev/null || true
[ -n "$NODE_PIN_DIR" ] && export PATH="$NODE_PIN_DIR:$PATH"
cd "$INSTALL_DIR" 2>/dev/null || true

# FINSTAGE930: the verdict has gone missing on installs where the finalizer
# reaches the restart and then simply is not there any more, so nothing told
# "died" apart from "never got to _write". These stage marks cost two echoes
# and turn the next occurrence into a location.
# The trap is deliberately NON-FATAL: a TERM/HUP/INT is logged with the stage
# and the finalizer carries on, so a stray reaper TERM no longer costs the
# verdict (measured: one still arrives in the field, source unknown). This
# includes the rollback branch, git reset --hard included. The flip side: a
# deliberate stop of a running finalizer needs SIGKILL, which leaves the last
# stage= line as the marker.
STAGE="boot"
_stage() { STAGE="$1"; echo "[finalize] stage=$1 $(date '+%H:%M:%S')" >&2; }
# Same check as update.sh's native_module_loads (#950): this script runs on its own.
native_module_loads() { node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1; }
trap 'echo "[finalize] SIGNAL caught in stage=${STAGE} $(date +%H:%M:%S)" >&2' TERM HUP INT

_esc() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "$1"; }
_write() { # status phase code message
  printf '{"status":%s,"phase":%s,"code":%s,"old":%s,"new":%s,"message":%s,"ts":%s}\n' \
    "$(_esc "$1")" "$(_esc "$2")" "$3" "$(_esc "$OLD_SHORT")" "$(_esc "$NEW_SHORT")" \
    "$(_esc "$4")" "$(date +%s)" > "$RESULT_FILE" 2>/dev/null || true
}
# Channel report for the unattended auto-update. Plugin-independent (Bot API via
# notify.sh), because at 4am the Telegram plugin may be down and the finalizer
# runs detached with no tmux session. Silent (NOTIFY!=1) for manual runs, where
# the dashboard UI already polls /api/updates/status.
_notify() { # status [message]
  [ "$NOTIFY" = "1" ] || return 0
  [ -x "$INSTALL_DIR/scripts/notify.sh" ] || [ -f "$INSTALL_DIR/scripts/notify.sh" ] || return 0
  local msg
  case "$1" in
    warning)     msg="⚠️ Auto-update lement (${OLD_SHORT} -> ${NEW_SHORT}), a dashboard válaszol, DE kézi figyelem kell: $2" ;;
    success)     msg="✅ Auto-update kész: ${OLD_SHORT} -> ${NEW_SHORT}. A dashboard újraindult, és válaszol (health OK)." ;;
    rolled-back) msg="⚠️ Auto-update: a frissítés nem sikerült (a dashboard nem indult), visszaálltunk a korábbi működő verzióra (${OLD_SHORT}). Részletek: store/update.log" ;;
    *)           msg="🔴 Auto-update SIKERTELEN: a dashboard a frissítés ÉS a rollback után sem válaszol a ${PORT} porton. Kézi beavatkozás kell. Részletek: store/update.log" ;;
  esac
  bash "$INSTALL_DIR/scripts/notify.sh" "$msg" >/dev/null 2>&1 || true
}
_finish() { _write "$1" "$2" "$3" "$4"; _notify "$1" "$4"; exit "$3"; }
_health() { local i=0; while [ "$i" -lt 20 ]; do
  curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${PORT}/" 2>/dev/null && return 0
  sleep 1; i=$(( i + 1 )); done; return 1; }
_restart() { "$INSTALL_DIR/scripts/stop.sh"; "$INSTALL_DIR/scripts/start.sh"; }

# ZAKARFELUGY921: THE PORT ANSWERING IS NOT PROOF THAT THE SERVICES ARE UNDER
# THEIR UNITS. That is exactly how the reported install looked for two days: the
# dashboard answered, the channel answered, and both units were `inactive`, so
# Restart= and OnFailure= no longer applied to anything. _health cannot see this
# -- it only asks the port. This check asks systemd instead, and it reports
# rather than fails: a unit drift is not fixed by a rollback, so turning it into
# a failed update would swap a silent problem for a destructive one.
# The SLUG is derived the same way start.sh/stop.sh derive it.
_unit_drift() {
  command -v systemctl >/dev/null 2>&1 || return 0
  pidof systemd >/dev/null 2>&1 || return 0
  local slug drift="" u scope=""
  slug="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
  slug="${slug:-marveen}"
  if systemctl cat "${slug}-dashboard.service" >/dev/null 2>&1; then scope=""
  elif systemctl --user cat "${slug}-dashboard.service" >/dev/null 2>&1; then scope="--user"
  else return 0
  fi
  for u in "${slug}-dashboard" "${slug}-channels"; do
    # Only enabled units are a promise; a deliberately disabled one is not drift.
    systemctl $scope is-enabled --quiet "$u" 2>/dev/null || continue
    systemctl $scope is-active --quiet "$u" 2>/dev/null || drift="${drift} ${u}"
  done
  [ -n "$drift" ] && printf '%s' "${drift# }"
  return 0
}

_stage restart
_restart
_stage unit-drift
UNIT_DRIFT="$(_unit_drift)"
if [ -n "$UNIT_DRIFT" ]; then
  echo "FIGYELEM: enabled, de NEM active unit(ok) a restart utan: ${UNIT_DRIFT}" >&2
  echo "          A szolgaltatas valaszolhat a portjan, de a unitjan KIVUL fut:" >&2
  echo "          a Restart= es az OnFailure= ilyenkor NEM vonatkozik ra." >&2
fi
_stage health
if _health; then
  _stage write-verdict
  # Card 08f024cd: this is a VERIFIED successful update (service restarted and answering), so
  # it re-baselines the execution-surface tripwire -- same trusted-write-path reasoning as
  # marveen-land.sh's gated sync_live_install rebaseline. Non-fatal by construction: a failure
  # here must not turn a real, confirmed update success into a reported failure.
  # NEW_SHORT (not NEW_VERSION -- this finalizer runs in its own scope, where NEW_VERSION is
  # never defined, only NEW_SHORT/$7; CYBERSEC NO-GO 43516 F-6 caught this -- every update.sh:
  # link was silently recording an empty version). `timeout` is defense-in-depth on top of the
  # tripwire's own lstat regular-file check (F-4): the lstat fix is what actually prevents a
  # FIFO/socket from hanging the open() call, this just bounds anything else unforeseen.
  # Run BEFORE the WARN-exit check below: a warning (e.g. unit drift) does not mean the update
  # itself failed, so the rebaseline must still happen even on that branch.
  timeout 60 "$INSTALL_DIR/store/execution-surface-tripwire.py" --main "$INSTALL_DIR" --rebaseline \
    --reason "update.sh:${NEW_SHORT}" >>"$INSTALL_DIR/store/update.log" 2>&1 || true
  # ANETTUPDATESTASH1102: an applied update that left something for a human is
  # never a plain "success" -- the UI and the channel report must say so.
  if [ -n "$WARN" ]; then
    if [ -n "$UNIT_DRIFT" ]; then
      WARN="${WARN} Ezen felul enabled unit(ok) nem active: ${UNIT_DRIFT}."
    fi
    _finish warning restart 0 "$WARN"
  fi
  if [ -n "$UNIT_DRIFT" ]; then
    _finish success restart 0 "A frissites lement es a dashboard valaszol, DE enabled unit(ok) nem active: ${UNIT_DRIFT}. A szolgaltatas a unitjan kivul fut, tehat a Restart=/OnFailure= felugyelet nem ervenyes ra."
  fi
  _finish success restart 0 ""
fi

# Restart did not bring the dashboard back -> auto-rollback. Walks UP TO 5
# candidates, newest first, health-checking after each, and stops at the first
# one that comes back healthy (card 3fda34bc, Peti Telegram 15641): OLD_FULL
# (the authoritative immediate-pre-update version for THIS run) first, then the
# rest of the last 5 distinct versions recorded in store/.update-history, so a
# bad version two updates ago doesn't strand the install just because the most
# recent pre-update point also happens to be bad.
# Every candidate still goes through the SAME rollback distance-guard (card
# 980454f7). Incident 2026-08-06: a stale target sent the live install back 529
# commits, three times, each run reported as a successful rollback. A refused
# candidate is simply skipped (next one tried); a refused rollback is always
# the safer failure than a wrong one.
ROLLED_BACK=0
ROLLBACK_LANDED_SHA=""
ORIG_HEAD="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
_stage rollback
if [ -n "$OLD_FULL" ]; then
  if [ -r "$INSTALL_DIR/store/rollback-guard.sh" ]; then
    . "$INSTALL_DIR/store/rollback-guard.sh"
  else
    rollback_guard_check() { echo "[rollback-guard] MEGTAGADVA: store/rollback-guard.sh hianyzik, a rollback-cel nem ellenorizheto" >&2; return 1; }
    rollback_guard_recent_versions() { :; }
  fi

  # Build the candidate list: OLD_FULL first, then up to 5 distinct recorded
  # versions (store/.update-history), excluding the currently-checked-out
  # (broken) HEAD and any duplicate, capped at 5 attempts total.
  # rollback_guard_recent_versions now orders by ancestry and excludes a plain
  # (unhealthy-until-proven) rollback row itself (fix round 1, card 3fda34bc) --
  # this candidate build only needs to drop ORIG_HEAD and dedupe.
  CANDIDATES=""
  _rf_add_candidate() {
    local s="$1"
    [ -n "$s" ] && [ "$s" != "$ORIG_HEAD" ] || return 0
    case " $CANDIDATES " in *" $s "*) return 0 ;; esac
    CANDIDATES="$CANDIDATES $s"
  }
  _rf_add_candidate "$OLD_FULL"
  while IFS= read -r _rf_s; do _rf_add_candidate "$_rf_s"; done \
    < <(rollback_guard_recent_versions "$INSTALL_DIR" 5)
  CANDIDATES="$(printf '%s\n' $CANDIDATES | head -n 5)"

  # Fix round 1 JAVASLAT 2 (CYBERSEC NO-GO 44397): one guard refusal per
  # candidate used to notify the operator up to 4 times for a single failed
  # update. The per-candidate refusal is still logged and recorded in
  # .update-history -- only the operator PING is deferred to the single
  # end-of-walk summary _finish() already sends.
  export ROLLBACK_GUARD_NOTIFY=0
  ATTEMPTED=0
  for CAND in $CANDIDATES; do
    ATTEMPTED=1
    _stage "rollback-try-${CAND:0:9}"
    if ! rollback_guard_check "$INSTALL_DIR" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$CAND" "update-health-check"; then
      continue
    fi
    CAND_EXEMPTED="$ROLLBACK_GUARD_LAST_EXEMPTED"
    git reset --hard "$CAND" >/dev/null 2>&1 || continue
    # --include=dev: same reason as the main npm ci above, and it matters MORE here.
    # Without it the rollback re-creates the very pruned tree it is trying to escape,
    # and it does so silently (`|| true`), so the recovery path would report success on
    # a build that never ran. The fork's rollback_guard_check wrapper around this block
    # stays as it is -- upstream has no equivalent.
    # #950 (Koteg 26, upstream): rebuild only when the installed prebuild does not
    # load, never --build-from-source -- a failing source build deletes the working
    # binary this rollback is trying to restore.
    npm ci --silent --include=dev 2>/dev/null || true
    native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
    npm run build --silent 2>/dev/null || true
    [ -d "$INSTALL_DIR/dist" ] && echo "$CAND" > "$BUILT"
    _restart
    if _health; then
      ROLLED_BACK=1
      ROLLBACK_LANDED_SHA="$CAND"
      ROLLBACK_LANDED_EXEMPTED="$CAND_EXEMPTED"
      break
    fi
  done

  if [ "$ROLLED_BACK" = "0" ]; then
    _stage rollback-walk-exhausted
    if [ "$ATTEMPTED" = "1" ]; then
      # None of the (up to 5) candidates came back healthy. Landing on whichever
      # one the walk happened to stop at would regress the install further with
      # no proven benefit, so the LEAST harmful end state is defined here as the
      # ORIGINAL post-update commit: an operator inspecting the box then sees
      # exactly what the update produced, not a leftover of a failed walk.
      # (Documented decision, card 3fda34bc -- open to revisiting if Peti wants
      # a different definition.) The note deliberately does NOT start with
      # "auto-walk landed, healthy" -- rollback_guard_recent_versions excludes
      # it on purpose (fix round 1): ORIG_HEAD is exactly the state that just
      # failed, and must not be offered as a recorded candidate on the NEXT run.
      printf '%s\trollback\tauto-walk-finalize\t%s\t%s\texhausted after %s candidate(s), none healthy -- restored original post-update state\n' \
        "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ORIG_HEAD" "$(printf '%s\n' $CANDIDATES | sed -n '$=')" \
        >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
      git reset --hard "$ORIG_HEAD" >/dev/null 2>&1 || true
      npm ci --silent --include=dev 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      npm run build --silent 2>/dev/null || true
      _restart
    else
      # Fix round 1 JAVASLAT 2: no candidate existed to try (empty history,
      # nothing recorded yet) -- the install is already sitting on ORIG_HEAD,
      # so reset/npm ci/build/restart would repeat work for no reason.
      printf '%s\trollback\tauto-walk-finalize\t%s\t%s\tno recorded candidates to try -- staying on current state\n' \
        "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ORIG_HEAD" \
        >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
    fi
  else
    # Fix round 1 JAVASLAT 1 (CYBERSEC NO-GO 44397): mark the history note
    # itself when the landed candidate only passed via the distance exemption
    # -- rollback_guard_recent_versions matches on an "auto-walk landed,
    # healthy" PREFIX, so appending here still keeps this row eligible as a
    # future recorded candidate.
    ROLLBACK_NOTE="auto-walk landed, healthy"
    [ "${ROLLBACK_LANDED_EXEMPTED:-0}" = "1" ] && ROLLBACK_NOTE="auto-walk landed, healthy, distance-exempt"
    printf '%s\trollback\tauto-walk-finalize\t%s\t%s\t%s\n' \
      "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ROLLBACK_LANDED_SHA" "$ROLLBACK_NOTE" \
      >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
  fi
fi
if [ "$ROLLED_BACK" = "0" ]; then
  _finish failed health-check 1 "A dashboard a frissites utan nem valaszol a ${PORT} porton. Automatikus visszaallas vegigprobalta az utolso rogzitett verziokat (max 5), mind sikertelen volt vagy a rollback-guard megtagadta -- a rendszer visszaallt az eredeti, frissites utani allapotra. Kezi dontes kell: ./recovery-prev-version.sh --list"
elif _health; then
  _finish rolled-back health-check 6 "A frissites utan a dashboard nem indult el; automatikus visszaallas egy korabbi, egeszseges verziot talalt (${ROLLBACK_LANDED_SHA}) a rogzitett pontok kozul. A frissites nem ment ki."
else
  _finish failed health-check 1 "A dashboard a frissites es a visszaallitasi probalkozasok utan sem valaszol a ${PORT} porton. Kezi beavatkozas szukseges."
fi
FINALIZE_EOF
chmod +x "$FINALIZE_SCRIPT"

echo -e "  Szolgaltatasok ujrainditasa..."
RESULT_PHASE="restart"
# The finalizer owns the result file from here; do not let our EXIT trap write.
FINALIZE_LAUNCHED=1
# MARVEEN_UPDATE_NOTIFY=1 (set by the unattended auto-update task) makes the
# finalizer send a channel report after the restart+health outcome. A manual
# dashboard-triggered run leaves it unset -> silent (the UI polls the status).
FINALIZE_ARGS=("$INSTALL_DIR" "$OLD_VERSION_FULL" "$OLD_VERSION" "${WEB_PORT:-3420}" "$RESULT_FILE" "$BUILT_COMMIT_FILE" "$NEW_VERSION" "${NODE_PIN_DIR:-}" "${MARVEEN_UPDATE_NOTIFY:-0}" "$UPDATE_WARN")
XDG_RUN="${XDG_RUNTIME_DIR:-/run/user/$(id -u 2>/dev/null)}"
if [ ! -d "$XDG_RUN" ]; then
  # d9f33249 (QA2 FAIL 27050 / cybersec2 27053): the `:-` fallback above only
  # kicks in when XDG_RUNTIME_DIR is unset/empty (the "service env sometimes
  # trims it" case the comment at line 1882 already covers). A caller that
  # sets it to a WRONG, non-empty value (stale/mismatched env) skips that
  # fallback and used to fall straight into the elif/plain-setsid branch below
  # -- no scope, no cgroup escape, killed by `systemctl --user restart` under
  # any KillMode other than process. Re-derive the real default here so the
  # scope-protected branch is still used whenever a working runtime dir
  # genuinely exists, regardless of what the caller happened to set.
  XDG_RUN="/run/user/$(id -u 2>/dev/null)"
fi
# ZAKARFELUGY921 (external report, 2026-09-21): the finalizer used to leave no
# trace at all, so a run that died mid-restart looked identical to one that
# never started. Every branch below writes here now.
FINALIZE_LOG="$INSTALL_DIR/store/update-finalize.log"
# cf8d047a (MEDIUM F1, source 3caa7e9f CYBERSEC GO 1dec4841): the `||` below
# used to fire whenever the WRAPPED command's own exit code was non-zero, not
# only when systemd-run itself failed to launch anything -- `--scope` relays
# the finalizer's own exit status, and the finalizer exits 1/6 on a legitimate
# failed/rolled-back outcome. That ran the finalizer a SECOND time: measured,
# the second run overwrote the result file from rolled-back/6 back to
# success/0, sent two contradicting notifications, and restarted services a
# third time. The marker file the finalizer writes as its first statement
# (above) distinguishes "never started" from "started and then failed".
rm -f "$RESULT_FILE.started" 2>/dev/null || true
if command -v systemd-run >/dev/null 2>&1 && [ -d "$XDG_RUN" ]; then
  # Linux/systemd: the finalizer runs inside a transient scope whose OWN cgroup
  # is separate from the dashboard cgroup, so it survives stop.sh tearing that
  # cgroup down (which reaps update.sh).
  #
  # THE CGROUP IS NECESSARY BUT NOT SUFFICIENT, and this comment used to claim
  # otherwise (ZAKARFELUGY921). `--scope` does NOT detach the controlling
  # terminal: the finalizer inherited the calling tmux pane's pty, and stop.sh
  # ends with `tmux kill-session`, which destroys that very pty. The hangup then
  # killed the finalizer AFTER stop.sh returned and BEFORE start.sh ran, so the
  # services came back outside their units -- Restart= and OnFailure= silently
  # stopped applying.
  #
  # MEASURED on Ubuntu 24.04 / systemd 255, A/B in one pty session, with a
  # no-systemd-run child as the positive control: after the hangup the plain
  # child and the bare `systemd-run --scope` child were both gone (heartbeat
  # frozen), while the `setsid systemd-run --scope` child kept running. The
  # setsid child still sits in its own transient scope cgroup, so detaching the
  # terminal costs nothing that the cgroup gave us.
  #
  # setsid is NOT hoisted out of this branch on purpose: macOS has no setsid at
  # all (measured), and this branch only runs where systemd-run exists.
  (
    # cf8d047a CYBERED NO-GO (C1, HIGH): update.sh runs under `set -e` (line 4),
    # which this subshell inherits. A bare `systemd-run ...; if [ $? -ne 0 ]`
    # let errexit kill the subshell on a non-zero systemd-run exit BEFORE the
    # `if` ever ran -- so when systemd-run truly never launched anything (e.g.
    # no user bus), the fallback never fired either: no finalizer run at all,
    # no restart, no result file, no notification. Capturing the status via
    # `|| _rc=$?` keeps the command's own exit out of errexit's reach.
    _rc=0
    XDG_RUNTIME_DIR="$XDG_RUN" setsid systemd-run --user --scope --collect --quiet \
      bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" \
      < /dev/null >> "$FINALIZE_LOG" 2>&1 || _rc=$?
    if [ "$_rc" -ne 0 ] && [ ! -f "$RESULT_FILE.started" ]; then
      setsid bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1
    fi
  ) &
elif command -v setsid >/dev/null 2>&1; then
  # Reached only when systemd-run itself is not installed (true macOS/launchd
  # or a non-systemd Linux) -- with no systemd-run binary there is no D-Bus
  # user-session scope to create, and no portable, unguessed equivalent for
  # it (d9f33249: explicitly not inventing a manual cgroupfs hack here). No
  # cgroup self-kill protection: detach in the background so a parent signal
  # during restart cannot abort the health/rollback sequence and update.sh
  # returns promptly, but this child's survival depends entirely on the
  # CALLING unit's own KillMode (process survives a restart, control-group/
  # mixed does not -- measured, see d9f33249 REVIEW). Log it loudly so this
  # is never a silent assumption.
  echo "WARNING: finalizer launched without a systemd-run --user --scope (binary not found); it only survives a service restart if the calling unit has KillMode=process. Check with: systemctl --user show -p KillMode <unit>" >> "$FINALIZE_LOG"
  setsid bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1 &
else
  echo "WARNING: finalizer launched with neither systemd-run nor setsid available; it only survives a service restart if the calling unit has KillMode=process." >> "$FINALIZE_LOG"
  bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1 &
fi

# ENVRELAXGATE1104 step 2: a .env line that would LOOSEN a security key no longer counts (the .env may only tighten
# one; loosening is the Settings page's, behind the owner login). Name each such key here, the name only, so a
# hand-written line does not fall back to the default in silence. A warning, never a failure.
_env_check_cli="$INSTALL_DIR/dist/settings-env-check-cli.js"
if [ -f "$_env_check_cli" ] && command -v node >/dev/null 2>&1; then
  _ignored_env_keys="$(node "$_env_check_cli" 2>/dev/null || true)"
  for _ik in $_ignored_env_keys; do
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${ORANGE:-}⚠${NC:-} The .env line for ${_ik} is IGNORED: it would loosen a security control. Set it on the Settings page instead."
    else
      echo -e "  ${ORANGE:-}⚠${NC:-} A .env ${_ik} sora NEM hat: egy biztonsági kapcsolót lazítana. A Beállítások oldalon állítható."
    fi
  done
fi

echo ""
if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
  echo -e "${GREEN}✓ Update applied (${OLD_VERSION} -> ${NEW_VERSION}); restarting and health-checking...${NC}"
else
  echo -e "${GREEN}✓ Frissites alkalmazva (${OLD_VERSION} -> ${NEW_VERSION}); ujrainditas es health-check folyamatban...${NC}"
fi
echo ""
