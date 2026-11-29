#!/bin/bash
# Reports how many anti-idle-termination keepalive holder processes
# ("sleep infinity") are running inside THIS distro, against a target of
# TARGET_HOLDERS (see below). Called by the Windows-side watchdog
# (mikrob-wsl-watchdog.ps1) on every tick.
#
# CYBERED NO-GO (card 3f6bb903, comment 38947, F-1/F-2): the original design
# asked wsl.exe to run `pgrep -f "sleep infinity"` directly through its `--`
# shell hop. That has two unproven, measured-both-ways failure modes:
#   - if the shell wsl.exe invokes stays as the PARENT process (e.g. a
#     non-bash default shell), pgrep matches its OWN command line (which
#     necessarily contains the search text) and reports a holder that does
#     not exist -- the watchdog then never relaunches a dead one.
#   - if wsl.exe loses the quoting around "sleep infinity" on the way in (a
#     documented wsl.exe argument-passing issue), pgrep receives it as TWO
#     arguments and errors "only one pattern can be provided" (rc=2) -- the
#     watchdog's old check treated any nonzero LASTEXITCODE as "no holder"
#     and relaunched on EVERY tick, piling up hidden wsl.exe+sleep processes
#     without bound (~288/day at the 5-min cadence).
# Moving the decision into a NAMED SCRIPT, invoked the same way the existing
# rollback/notify scripts already are (`-e bash -lc <path>`, no inline
# multi-word argument crossing the wsl.exe CLI boundary at all), removes the
# quoting failure mode structurally: there is no multi-word argument left
# for wsl.exe to lose quoting on.
#
# For the self-match and lookalike-process failure modes, this reads
# /proc/<pid>/cmdline directly (NUL-separated argv, not a joined string) and
# requires an EXACT 2-element argv: basename "sleep", second element exactly
# "infinity" -- this is what Start-Process actually launches
# (-ArgumentList @(... "/bin/sleep", "infinity")). Unlike a `pgrep -f`
# substring/regex match (even with the "[s]leep" bracket trick), an exact
# argv-length + argv-value check cannot match a process whose cmdline merely
# CONTAINS the text "sleep infinity" as a substring (e.g. a file or script
# literally named "sleep infinity", or this very script's own invocation,
# whose argv is always ["bash", "<path>"] or similar, never ["sleep",
# "infinity"]) -- measured directly against that exact case below.
#
# Called as: wsl.exe -d <distro> -u <user> -e bash -lc "<this script>"
# Exit codes (PowerShell side acts ONLY on exit 1 + the HOLDER_MISSING
# marker together -- never on "any nonzero", per the F-2 fix):
#   0 = exactly TARGET_HOLDERS present, nothing to do
#   1 = fewer than TARGET_HOLDERS present, PowerShell should launch
#       `need=<n>` more (the HOLDER_MISSING line's own count=/need= fields)
#   2 = more than TARGET_HOLDERS (ambiguous) or an internal error -- NEVER
#       relaunch here, to avoid piling up duplicate holders on top of an
#       already-odd state
#
# CYBERED NO-GO round 3 (comment 39005, F-1/F-2): the decisive "zero
# holders" branch above was never exercised by any test, because the live
# distro always has a real holder (the sandbox's own baseline, pid 719) and
# the selftest's behavioural checks spawned a production-shaped
# "/bin/sleep infinity" into the LIVE /proc to test the other branches,
# which both risked leaking it (CYBERED measured a SIGKILL-leaked decoy)
# and could not safely test the zero-holder case without first killing the
# real holder. PROC_ROOT makes the scan directory overridable so a test can
# point this at a fixture directory tree with 0/1/2/N synthetic
# "<pid>/cmdline" files instead of the live distro's /proc -- no real
# process is ever touched by the test.
# Card d97659cb (3f6bb903 live-test follow-up, 2026-11-26): target holder
# count raised 1 -> 2. The live kill-test on 3f6bb903 measured that a SOLE
# holder leaves a gap where WSL's own idle-shutdown can tear the whole
# distro down in the window between that holder dying and the next
# watchdog tick relaunching it -- a second independent holder means losing
# one still leaves one in place. TARGET_HOLDERS is the single source of
# truth for that number so the HOLDER_OK/AMBIGUOUS boundary and the
# `need=` count below cannot drift apart.
#
# Card d037b970 (d97659cb L-3 follow-up, 2026-11-27): the old AMBIGUOUS
# branch only logged and never acted, so a boot-time race between the
# Startup-folder Keepalive.vbs launcher (a separate, pre-existing autostart
# mechanism this script does not create or control) and this watchdog's own
# first tick -- each independently launching a holder before seeing the
# other's -- could overshoot to 3 holders and stay there forever (nothing
# ever reduced the count back down). Fix (MikroB 25494, GO-with-constraints):
# self-heal on AMBIGUOUS by killing the excess down to exactly TARGET_HOLDERS,
# instead of just alerting. This makes "ambiguous" a transient state rather
# than a permanent one, independent of which mechanism (VBS, watchdog, or
# both) produced the extra holder -- so it moots the adopt-vs-retire choice.
# Safety constraints, all from MikroB's go-ahead:
#   - only a process this scan POSITIVELY identifies as a holder (same exact
#     argv check as the counter above) AND that this process's uid owns is
#     ever signalled -- anything else is left untouched and logged as
#     skipped, never guessed at;
#   - never kill below TARGET_HOLDERS (the floor guard in the loop condition
#     below is the single thing enforcing this -- mutation-tested by
#     deleting it, see the selftest);
#   - kill NEWEST-first (highest /proc/<pid>/stat starttime first): the
#     longest-lived holder is the one already keeping the VM up; a holder
#     that just appeared is the likelier boot-race overshoot;
#   - re-count from the real holder scan after every kill attempt (success or
#     failure) rather than assuming the signal took effect, so a kill that
#     fails (EPERM, or the process is already gone) is simply skipped and
#     never retried, loops, or crashes -- the surrounding loop is bounded by
#     a fixed pre-built candidate list either way;
#   - every kill attempt is logged with pid + starttime + result.
set -u

PROC_ROOT="${WSL_WATCHDOG_HOLDER_PROC_ROOT:-/proc}"
TARGET_HOLDERS=2
KILL_BIN="${WSL_WATCHDOG_HOLDER_KILL_BIN:-kill}"

# /proc/<pid>/stat field 22 (starttime). comm (field 2) is parenthesised and
# may itself contain spaces, so this strips through the LAST ") " before
# counting fields -- "state" becomes field 1 of the remainder, making
# starttime field 20. Unreadable/unparseable -> 0 (oldest possible), so an
# unknown-age holder is never preferred as a kill target over a known-newer
# one. Reads through PROC_ROOT like the cmdline scan, so a fixture test can
# supply a synthetic stat file with the same field layout.
holder_starttime() {
  local pid="$1" stat_file="$PROC_ROOT/$pid/stat" line after start
  [ -r "$stat_file" ] || { echo 0; return; }
  line="$(cat "$stat_file" 2>/dev/null)" || { echo 0; return; }
  after="${line##*) }"
  start="$(printf '%s' "$after" | awk '{print $20}')"
  case "$start" in
    ''|*[!0-9]*) echo 0 ;;
    *) echo "$start" ;;
  esac
}

# Directory ownership of /proc/<pid> (or the fixture's "<pid>" dir) is the
# positive-identification uid check MikroB asked for, on top of the argv
# shape the scan below already requires -- a process this agent does not own
# is left alone even if it happens to match the argv shape.
holder_owner_uid() {
  stat -c '%u' "$PROC_ROOT/$1" 2>/dev/null
}

# Populates the globals COUNT, HOLDER_PIDS[], HOLDER_STARTS[] from a fresh
# scan of PROC_ROOT. Called once up front and again after every self-heal
# kill attempt, so the loop below always acts on the real current state
# rather than an assumption about what a signal did.
scan_holders() {
  COUNT=0
  HOLDER_PIDS=()
  HOLDER_STARTS=()
  local cmdline_file pid argv arg bin
  for cmdline_file in "$PROC_ROOT"/[0-9]*/cmdline; do
    [ -r "$cmdline_file" ] || continue
    argv=()
    while IFS= read -r -d '' arg; do
      argv+=("$arg")
    done < "$cmdline_file" 2>/dev/null
    [ "${#argv[@]}" -eq 2 ] || continue
    bin="${argv[0]##*/}"
    [ "$bin" = "sleep" ] || continue
    [ "${argv[1]}" = "infinity" ] || continue
    pid="$(basename "$(dirname "$cmdline_file")")"
    COUNT=$((COUNT + 1))
    HOLDER_PIDS+=("$pid")
    HOLDER_STARTS+=("$(holder_starttime "$pid")")
  done
}

scan_holders

if [ "$COUNT" -gt "$TARGET_HOLDERS" ]; then
  self_uid="$(id -u)"
  cand_pids=()
  cand_starts=()
  i=0
  while [ "$i" -lt "${#HOLDER_PIDS[@]}" ]; do
    pid="${HOLDER_PIDS[$i]}"
    if [ "$(holder_owner_uid "$pid")" = "$self_uid" ]; then
      cand_pids+=("$pid")
      cand_starts+=("${HOLDER_STARTS[$i]}")
    else
      echo "HOLDER_KILL_SKIP pid=$pid reason=uid-mismatch" >&2
    fi
    i=$((i + 1))
  done

  # Snapshot the candidates sorted newest-first (starttime desc, pid desc as
  # a deterministic tiebreak) BEFORE any kill -- scan_holders() below mutates
  # HOLDER_PIDS/HOLDER_STARTS on every iteration, so the kill loop must walk
  # its own fixed copy, not the live arrays.
  sorted_pids=()
  sorted_starts=()
  while IFS=' ' read -r s p; do
    [ -n "$p" ] || continue
    sorted_pids+=("$p")
    sorted_starts+=("$s")
  done < <(
    j=0
    while [ "$j" -lt "${#cand_pids[@]}" ]; do
      printf '%s %s\n' "${cand_starts[$j]}" "${cand_pids[$j]}"
      j=$((j + 1))
    done | sort -k1,1nr -k2,2nr
  )

  k=0
  while [ "$k" -lt "${#sorted_pids[@]}" ] && [ "$COUNT" -gt "$TARGET_HOLDERS" ]; do
    pid="${sorted_pids[$k]}"
    start="${sorted_starts[$k]}"
    if "$KILL_BIN" -TERM "$pid" >/dev/null 2>&1; then
      kill_rc=0
    else
      kill_rc=$?
    fi
    echo "HOLDER_KILL pid=$pid start=$start rc=$kill_rc"
    scan_holders
    k=$((k + 1))
  done
fi

if [ "$COUNT" -eq "$TARGET_HOLDERS" ]; then
  echo "HOLDER_OK count=$COUNT"
  exit 0
elif [ "$COUNT" -lt "$TARGET_HOLDERS" ]; then
  echo "HOLDER_MISSING count=$COUNT need=$((TARGET_HOLDERS - COUNT))"
  exit 1
else
  echo "HOLDER_AMBIGUOUS count=$COUNT"
  exit 2
fi
