#!/usr/bin/env bash
# wsl-interop-elevation-check.sh -- READ-ONLY check: is the Windows token behind a WSL interop
# socket ELEVATED?  (card 048ab6bc, follow-up to CYBERED NO-GO 42166 finding R-3)
#
# WHY. Every Windows .exe the fleet starts from inside WSL (powershell.exe, schtasks.exe, ...) runs
# under the Windows token that belongs to the interop socket it was sent through. Measured
# 2026-12-04: the default socket /run/WSL/1_interop (a symlink to 2_interop) carried a HIGH
# integrity, Administrators-enabled token, because the boot task MikroB-WSL-Preboot ("run with
# highest privileges") was the first client that created the VM. Sockets created later by normal
# wsl.exe clients (the Startup keepalive) were MEDIUM. All sockets are world-connectable inside the
# VM, so one elevated socket is enough for any process in the VM to run elevated Windows commands
# with no UAC prompt. This script turns that into a one-line, heartbeat-friendly verdict.
#
# HOW. For every *_interop socket under /run/WSL, run `whoami.exe /groups /fo csv /nh` through it and
# read the mandatory-label SID (S-1-16-<rid>). The label is language independent (the csv group
# names and attribute text are localised on a non-English host, so nothing else is parsed).
#   rid >= 12288 (High, System, Protected)  -> elevated
#   rid  < 12288 (Low 4096, Medium 8192+)   -> not elevated
# One elevated socket is enough for ELEVATED (assume breach: a process can pick any socket).
# Symlinked duplicates are probed once. A socket that does not answer (timeout, non-zero exit, no
# label, more than one label, a label that is not 1-6 digits) is retried once and then marked
# "dead". FAIL CLOSED: a dead socket blocks NOT-ELEVATED. Nothing elevated plus any dead socket is
# UNKNOWN (exit 2), because the dead socket may be the elevated one (a stalled probe looks exactly
# like a stale socket). NOT-ELEVATED needs EVERY socket to have answered, none elevated. A stale
# socket left by a closed session therefore reads UNKNOWN until it is gone; that is the price of
# not being fooled by a stalled probe of the one elevated socket (CYBERSEC finding F-1).
#
# READ-ONLY. It runs whoami.exe and nothing else on the Windows side: no service, task, ACL or
# registry change, no WSL restart.
#
# Output (one line, stdout):
#   WSL-INTEROP-ELEVATION: <STATE> default=<level of 1_interop or -> sockets: <name>=<level> ...
# Exit codes (a heartbeat alerts on 1 and 2):
#   0 NOT-ELEVATED   every socket answered with a readable label and none is elevated
#   1 ELEVATED       at least one socket answered with a High-or-above mandatory label
#   2 UNKNOWN        nothing elevated, but at least one socket is dead (or none answered)
#   3 NOT-APPLICABLE no *_interop socket under the socket dir (not WSL)
#  64 usage error
#
# Arguments (argv only, deliberately NO environment overrides: a detector whose binary or socket
# directory can be redirected by an inherited environment variable can be told "NOT-ELEVATED"):
#   --whoami <path>    probe binary          (default /mnt/c/Windows/System32/whoami.exe)
#   --sock-dir <dir>   socket directory      (default /run/WSL)
#   --timeout <secs>   per-socket timeout    (default 10)
set -uo pipefail

WHOAMI="/mnt/c/Windows/System32/whoami.exe"
SOCK_DIR="/run/WSL"
PROBE_TIMEOUT=10

usage() {
  # the leading comment block is the help text
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --whoami|--sock-dir|--timeout)
      [ $# -ge 2 ] || { echo "missing value for $1" >&2; exit 64; }
      case "$1" in
        --whoami) WHOAMI="$2" ;;
        --sock-dir) SOCK_DIR="$2" ;;
        --timeout) PROBE_TIMEOUT="$2" ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done
case "$PROBE_TIMEOUT" in ''|*[!0-9]*) echo "--timeout must be a positive integer" >&2; exit 64 ;; esac
[ "$PROBE_TIMEOUT" -ge 1 ] || { echo "--timeout must be a positive integer" >&2; exit 64; }

# classify <rid> -> HIGH / SYSTEM / MEDIUM / LOW
classify() {
  local rid="$1"
  case "$rid" in ''|*[!0-9]*) echo UNKNOWN; return ;; esac
  if   [ "$rid" -ge 16384 ]; then echo SYSTEM
  elif [ "$rid" -ge 12288 ]; then echo HIGH
  elif [ "$rid" -ge 8192 ];  then echo MEDIUM
  else echo LOW; fi
}

# probe_rid <socket> -> prints the mandatory-label RID, returns 1 when the socket did not answer
# or the output holds no (or more than one) mandatory label.
probe_rid() {
  local out sids rid
  out="$(WSL_INTEROP="$1" timeout "$PROBE_TIMEOUT" "$WHOAMI" /groups /fo csv /nh 2>/dev/null | LC_ALL=C tr -d '\r')" || return 1
  sids="$(printf '%s\n' "$out" | LC_ALL=C grep -o 'S-1-16-[0-9][0-9]*' | LC_ALL=C sort -u)"
  [ -n "$sids" ] || return 1
  rid="${sids#S-1-16-}"
  # a real label is 4 to 5 digits (4096..20480); anything not 1-6 plain digits is a bad answer, not a level.
  # Two different labels in one answer leave a newline in rid, so this also rejects them.
  [[ "$rid" =~ ^[0-9]{1,6}$ ]] || return 1
  printf '%s' "$rid"
}

shopt -s nullglob
socks=("$SOCK_DIR"/*_interop)
if [ "${#socks[@]}" -eq 0 ]; then
  echo "WSL-INTEROP-ELEVATION: NOT-APPLICABLE no *_interop socket under the socket dir"
  exit 3
fi

declare -A cache=()
elevated=0
answered=0
unproven=0
default_level="-"
parts=()
for s in "${socks[@]}"; do
  name="$(basename "$s" | LC_ALL=C tr -cd 'A-Za-z0-9_.-')"
  real="$(readlink -f -- "$s" 2>/dev/null || printf '%s' "$s")"
  if [ -n "${cache[$real]+x}" ]; then
    level="${cache[$real]}"
  else
    rid=""
    for attempt in 1 2; do
      if rid="$(probe_rid "$s")"; then break; fi
      rid=""
    done
    if [ -n "$rid" ]; then level="$(classify "$rid")"; else level="dead"; fi
    cache[$real]="$level"
  fi
  case "$level" in
    HIGH|SYSTEM) elevated=$((elevated + 1)); answered=$((answered + 1)) ;;
    MEDIUM|LOW) answered=$((answered + 1)) ;;
    *) unproven=$((unproven + 1)) ;;
  esac
  [ "$name" = "1_interop" ] && default_level="$level"
  parts+=("$name=$level")
done

if [ "$elevated" -gt 0 ]; then state="ELEVATED"; rc=1
elif [ "$unproven" -gt 0 ]; then state="UNKNOWN"; rc=2
elif [ "$answered" -gt 0 ]; then state="NOT-ELEVATED"; rc=0
else state="UNKNOWN"; rc=2; fi

echo "WSL-INTEROP-ELEVATION: $state default=$default_level sockets: ${parts[*]}"
if [ "$rc" -eq 1 ]; then
  echo "hint: an elevated interop socket lets every process in the VM run elevated Windows commands without a UAC prompt (card 048ab6bc)" >&2
fi
exit "$rc"
