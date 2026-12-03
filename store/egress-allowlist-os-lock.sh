#!/usr/bin/env bash
# OS-level immutability for the egress-allowlist runtime state (card 4d923262).
#
# Fix round (MikroB verdict 40646, binding, following CYBERSEC NO-GO 40641/40648 and CYBERED
# NO-GO 40644 on the first version, Gate-SHA 920c4b93d). This version:
#   1. Never touches a target by PATH for the actual mutation -- every chown/chmod/immutable-flag
#      change happens through egress-allowlist-os-lock-fd.py, which opens the target ONCE with
#      O_NOFOLLOW and acts on that file descriptor only, so a symlink swap (before or during a
#      run) is refused outright instead of silently redirecting root's chown/chmod (F-1/B-1).
#   2. Refuses to run for real (non-dry-run) unless it is installed at a root-owned, agent-
#      unwritable path ($EGRESS_LOCK_INSTALL_DIR, default /usr/local/sbin) and prints its own
#      sha256 first, so Peti can diff it against the gated blob before trusting a `sudo` run of
#      agent-writable code (F-2/B-1(a)).
#   3. Creates/removes a root-owned switch file ($EGRESS_LOCK_SWITCH_PATH, default
#      /etc/marveen/egress-lock-enabled) outside the agent-writable tree. Every reader of the
#      allowlist (scripts/hooks/egress-gate.mjs, src/web/agent-scaffold.ts,
#      src/web/egress-allowlist-baseline.ts, scripts/yt-ingest/yt_ingest_lib.py) checks this
#      switch and fails closed if the allowlist/history content is not a non-symlink regular
#      file/dir owned by uid 0 -- this is what closes the "rename store/ away and recreate it"
#      class the two locked inodes alone do not cover (F-2/B-2, D4). apply creates the switch
#      LAST (only once both targets are actually locked); rollback removes it LAST too, so a
#      reader stays fail-closed for the whole unlock window, not just the locked window.
#   4. Delegates idempotency to the fd-helper, which compares the CURRENT owner/mode/immutable
#      state to the requested one and no-ops if they already match -- a second `apply` on an
#      already-locked tree no longer dies at the first chown (QA FAIL 40643 / CYBERSEC NO-GO
#      40648 D3: chown/chmod on an immutable inode is EPERM even for root until the flag is
#      cleared first).
#   5. Exact argument allowlist (apply|rollback|status, optional --dry-run only) -- anything else
#      exits 2 before any command runs, so a typo'd flag (--dryrun, --dry-run=1, -n) can never
#      silently perform the real, weakening action (B-4).
#
# SCOPE (unchanged from the prior round, MikroB verdict 40623): ONLY store/egress-allowlist.json
# and store/egress-allowlist.history/ (plus its existing entries). store/bash-egress-allowlist.json
# is EXCLUDED on purpose -- it is git-tracked, and chown'ing it to root + the immutable flag would
# make `update.sh`'s `git pull --ff-only` fail the next time that file changes upstream. It stays
# on the existing software gate (scripts/self-pace-gate.mjs, EGRESSSELFEDIT824), pinned for the
# Bash path (not just the four native tools) by the parity-control test added this round in
# src/__tests__/egress-allowlist-selfedit.test.ts. The six files self-pace-gate.mjs's
# PROTECTED_STORE_FILES added later under the same threat model are out of scope too (card
# dd7c7488).
#
# This script is NEVER run by an agent. No agent has sudo. Peti runs it by hand, after the gates,
# following the runbook below.
#
# RUNBOOK (Peti, one-time install + each later apply/rollback):
#   1. Compare the gated blob to what you are about to install:
#        git -C /home/neon/marveen show <Gate-SHA>:store/egress-allowlist-os-lock.sh | sha256sum
#        git -C /home/neon/marveen show <Gate-SHA>:store/egress-allowlist-os-lock-fd.py | sha256sum
#   2. Install both as root, from that exact commit, into the root-owned install dir. Piped
#      through STDIN, not process substitution (N-6, cybered GO 40752 on card c793fc28): this
#      host's sudoers closes file descriptors above 2 before the command runs, so `install
#      <(git show ...) dest` would try to read an already-closed /dev/fd/N and fail; a pipe keeps
#      the content on fd 0, which sudo always preserves.
#        git -C /home/neon/marveen show <Gate-SHA>:store/egress-allowlist-os-lock.sh | \
#          sudo install -o root -g root -m 0755 -D /dev/stdin /usr/local/sbin/egress-allowlist-os-lock.sh
#        git -C /home/neon/marveen show <Gate-SHA>:store/egress-allowlist-os-lock-fd.py | \
#          sudo install -o root -g root -m 0755 -D /dev/stdin /usr/local/sbin/egress-allowlist-os-lock-fd.py
#   3. Preview, then apply (apply/rollback both run a read-only PREFLIGHT pass over every target
#      before touching any of them -- F-R3-3, cybersec2 GO 40765 -- so a planted hard link or an
#      unexpected owner on ANY target aborts the whole call with nothing mutated, instead of
#      stopping mid-way through the list):
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/egress-allowlist-os-lock.sh apply --dry-run
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/egress-allowlist-os-lock.sh apply
#   4. To edit the allowlist later (it is locked -- a direct edit fails EACCES by design):
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/egress-allowlist-os-lock.sh rollback
#        <edit store/egress-allowlist.json as neon, same as before this card>
#        <wait a few seconds for the dashboard's baseline watcher to record the new history entry>
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/egress-allowlist-os-lock.sh apply
#   5. Check state any time (no root needed): egress-allowlist-os-lock.sh status
#   6. RECOVERING FROM A HALF-APPLIED LOCK (N-5, cybered GO 40752): the owner precondition (B-4)
#      means a target that is already root-owned but NOT yet immutable (e.g. a prior run's
#      immutable-flag ioctl failed) is REFUSED by a second `apply`, not silently completed -- it
#      reports "owned by uid 0, expected <agent-uid> before lock". This is not corruption: run
#      `rollback` first (it accepts root-owned targets and returns them to agent-owned/unlocked),
#      then `apply` again from a clean, consistent state.
#
# RESIDUALS, named (not fixed by this card):
#   - The history dir's own WRITE path (the dashboard's baseline watcher, src/web/
#     egress-allowlist-baseline.ts) cannot record a legitimate change made while the dashboard is
#     down and the lock is applied -- its write is wrapped in a best-effort try/catch, so it fails
#     silently rather than crashing. Follow the edit procedure above (rollback, edit, wait, apply)
#     and this does not happen; skipping the "wait" step can leave history.log stale.
#   - The agent-facing message in scripts/hooks/egress-gate.mjs ("ask the main agent to add a
#     domain") describes the PRE-lock flow. Once applied, adding a domain needs the edit
#     procedure above -- update that message text in a follow-up if this becomes confusing.

set -euo pipefail

usage() {
  echo "Usage: egress-allowlist-os-lock.sh status" >&2
  echo "       MARVEEN_STORE=<store-dir> sudo egress-allowlist-os-lock.sh apply [--dry-run]" >&2
  echo "       MARVEEN_STORE=<store-dir> sudo egress-allowlist-os-lock.sh rollback [--dry-run]" >&2
  exit 2
}

# --- strict argument parsing (B-4): anything outside this exact shape exits 2, before any
# command below runs. No typo'd flag can fall through to a real run. ---
[[ $# -ge 1 && $# -le 2 ]] || usage
MODE="$1"
FLAG="${2:-}"
case "$MODE" in
  apply|rollback)
    if [[ $# -eq 2 ]]; then
      [[ "$FLAG" == "--dry-run" ]] || usage
    fi
    ;;
  status)
    [[ $# -eq 1 ]] || usage
    ;;
  *) usage ;;
esac
DRY_RUN=0
[[ "$FLAG" == "--dry-run" ]] && DRY_RUN=1

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
SELF_DIR="$(dirname "$SELF")"
HELPER="$SELF_DIR/egress-allowlist-os-lock-fd.py"
EGRESS_LOCK_INSTALL_DIR="${EGRESS_LOCK_INSTALL_DIR:-/usr/local/sbin}"
EGRESS_LOCK_SWITCH_PATH="${EGRESS_LOCK_SWITCH_PATH:-/etc/marveen/egress-lock-enabled}"

# Printed first, always, dry-run or not (F-2/B-1(a)): Peti compares this against
# `git show <Gate-SHA>:store/egress-allowlist-os-lock.sh | sha256sum` before trusting a real run.
echo "script: $SELF"
if [[ -f "$SELF" ]]; then
  echo "sha256: $(sha256sum "$SELF" | awk '{print $1}')"
fi
if [[ -f "$HELPER" ]]; then
  echo "helper sha256: $(sha256sum "$HELPER" | awk '{print $1}')"
fi

# Group/other write bits of an octal mode STRING (e.g. "755"), as printed by `stat -c '%a'`.
# `8#$mode` converts the string to decimal first, so digit extraction must operate on that
# decimal value with bit operators (>>/&), never with decimal /10 % 10 (that was the bug: for
# mode 755, 8#755=493 decimal, and (493/10)%10=9 / 493%10=3 -- both nonzero, so every root-owned
# 0755 dir was refused as "group- or world-writable"). Echoes "<gw> <ow>", each 0 or 2.
_dir_write_bits() {
  local dir_mode="$1"
  echo "$(( (8#$dir_mode >> 3) & 2 )) $(( 8#$dir_mode & 2 ))"
}

require_installed_self() {
  if [[ "$SELF_DIR" != "$EGRESS_LOCK_INSTALL_DIR" ]]; then
    echo "refuse: must run from $EGRESS_LOCK_INSTALL_DIR (agent-unwritable), not $SELF_DIR -- see the runbook in this script's own header" >&2
    exit 1
  fi
  local self_owner dir_owner dir_mode gw ow
  self_owner="$(stat -c '%u' "$SELF")"
  dir_owner="$(stat -c '%u' "$SELF_DIR")"
  if [[ "$self_owner" != "0" || "$dir_owner" != "0" ]]; then
    echo "refuse: $SELF or $SELF_DIR is not root-owned" >&2
    exit 1
  fi
  dir_mode="$(stat -c '%a' "$SELF_DIR")"
  read -r gw ow <<< "$(_dir_write_bits "$dir_mode")"
  if (( gw & 2 || ow & 2 )); then
    echo "refuse: $SELF_DIR is group- or world-writable" >&2
    exit 1
  fi
  if [[ ! -f "$HELPER" ]]; then
    echo "refuse: $HELPER is missing -- install it alongside this script (see the runbook)" >&2
    exit 1
  fi
  local helper_owner
  helper_owner="$(stat -c '%u' "$HELPER")"
  [[ "$helper_owner" == "0" ]] || { echo "refuse: $HELPER is not root-owned" >&2; exit 1; }
}

require_root() {
  if [[ "$DRY_RUN" == 0 && "$(id -u)" != "0" ]]; then
    echo "This step changes ownership/immutability and needs root (CAP_LINUX_IMMUTABLE)." >&2
    echo "Re-run with sudo, or pass --dry-run to preview without needing it." >&2
    exit 1
  fi
  if [[ "$DRY_RUN" == 0 ]]; then
    require_installed_self
  fi
}

# --store resolution (O2: the first version derived STORE from its own location, which breaks
# once this script must live in $EGRESS_LOCK_INSTALL_DIR, away from the repo -- an explicit,
# validated env var replaces that).
resolve_store() {
  local store="${MARVEEN_STORE:-}"
  if [[ -z "$store" ]]; then
    if [[ "$MODE" == "status" ]]; then
      store="/home/neon/marveen/store"  # read-only convenience default, status only
    else
      echo "refuse: set MARVEEN_STORE=<absolute path to the store dir> (apply/rollback need it explicitly, no guessing)" >&2
      exit 2
    fi
  fi
  case "$store" in
    /*) ;;
    *) echo "refuse: MARVEEN_STORE must be an absolute path, got: $store" >&2; exit 2 ;;
  esac
  [[ -d "$store" ]] || { echo "refuse: MARVEEN_STORE is not a directory: $store" >&2; exit 2; }
  echo "$store"
}
STORE="$(resolve_store)"
ALLOWLIST="$STORE/egress-allowlist.json"
HISTORY_DIR="$STORE/egress-allowlist.history"

# L-1: derive the agent owner/group from the store dir itself rather than hard-coding "neon" --
# a wrong hard-coded name would abort apply half way under set -e (CYBERSEC NO-GO 40648 L-1).
AGENT_UID="$(stat -c '%u' "$STORE")"
AGENT_GID="$(stat -c '%g' "$STORE")"

# Round 3, B-4 (CYBERED NO-GO 40728): the expected OWNER of a target BEFORE a lock/unlock
# mutation -- lock expects an agent-owned (not-yet-locked) target, unlock expects a root-owned
# (already locked) one. Shared by run_helper (the real mutation) and preflight (F-R3-3, the
# read-only pass over every target before any of them is touched) so the two can never disagree
# about what "expected" means for a given action.
owner_args_for() {
  local action="$1"
  if [[ "$action" == "lock" ]]; then printf '%s %s %s\n' 0 "$AGENT_GID" "$AGENT_UID"
  else printf '%s %s %s\n' "$AGENT_UID" "$AGENT_GID" 0
  fi
}

run_helper() {
  # $1=action(lock|unlock) $2=kind(file|dir) $3=path $4=mode-octal
  local action="$1" kind="$2" path="$3" mode="$4"
  local uid gid expected_uid
  read -r uid gid expected_uid < <(owner_args_for "$action")
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "DRY-RUN: python3 $HELPER $action $kind $path $uid $gid $mode $expected_uid"
  else
    echo "+ python3 $HELPER $action $kind $path $uid $gid $mode $expected_uid"
    python3 "$HELPER" "$action" "$kind" "$path" "$uid" "$gid" "$mode" "$expected_uid"
  fi
}

# F-R3-3 (cybersec2 GO 40765, card c793fc28): check EVERY target before mutating ANY of them. A
# planted hard link or unexpected owner on a LATER target used to be discovered only when
# run_helper reached it -- by then EARLIER targets in the same apply/rollback were already
# mutated, leaving the store half-applied (fail-closed, but mid-way: Peti's only recovery was
# removing the link and re-running rollback, which hits the same problem on retry). preflight
# runs the helper's OWN precondition check (do_check: symlink via O_NOFOLLOW, hard-link via
# st_nlink, owner via the same expected-uid rule run_helper uses) read-only, over the WHOLE list
# of targets, and aborts the whole call before the first mutation if any one of them would fail.
# Call shape: preflight <lock|unlock> <kind1> <path1> <mode1> [<kind2> <path2> <mode2> ...].
preflight() {
  local action="$1"; shift
  local uid gid expected_uid
  read -r uid gid expected_uid < <(owner_args_for "$action")
  local kind path mode failed=0
  while (($#)); do
    kind="$1" path="$2" mode="$3"; shift 3
    if [[ "$DRY_RUN" == 1 ]]; then
      # DRY-RUN previews commands only -- it must stay safe to run on a store nothing has ever
      # locked (every target agent-owned), where a REAL rollback preflight would correctly refuse
      # every target as "not root-owned yet". Running the real check here would make --dry-run
      # fail on exactly the state it exists to preview from.
      echo "DRY-RUN: python3 $HELPER check $action $kind $path $uid $gid $mode $expected_uid"
    else
      echo "+ preflight: python3 $HELPER check $action $kind $path $uid $gid $mode $expected_uid"
      python3 "$HELPER" check "$action" "$kind" "$path" "$uid" "$gid" "$mode" "$expected_uid" || failed=1
    fi
  done
  if [[ "$failed" == 1 ]]; then
    echo "preflight FAILED -- aborting before any mutation (nothing changed, see the error(s) above)" >&2
    exit 1
  fi
}

status_helper() {
  local kind="$1" path="$2"
  if [[ -e "$path" ]]; then
    python3 "$HELPER" status "$kind" "$path" 2>&1 || true
  else
    echo "(missing) $path"
  fi
}

do_status() {
  echo "-- $ALLOWLIST --"
  status_helper file "$ALLOWLIST"
  echo "-- $HISTORY_DIR --"
  status_helper dir "$HISTORY_DIR"
  if [[ -d "$HISTORY_DIR" ]]; then
    while IFS= read -r -d '' f; do
      echo "-- $f --"
      status_helper file "$f"
    done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0 2>/dev/null)
  fi
  echo "-- switch ($EGRESS_LOCK_SWITCH_PATH) --"
  if [[ -e "$EGRESS_LOCK_SWITCH_PATH" ]]; then echo "present"; else echo "absent"; fi
  echo "-- filesystem --"
  df -T "$STORE" | tail -1
}

create_switch() {
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "DRY-RUN: mkdir -p $(dirname "$EGRESS_LOCK_SWITCH_PATH") && touch $EGRESS_LOCK_SWITCH_PATH && chmod 0644 $EGRESS_LOCK_SWITCH_PATH"
    return
  fi
  if [[ -e "$EGRESS_LOCK_SWITCH_PATH" ]]; then
    echo "+ switch already present: $EGRESS_LOCK_SWITCH_PATH"
    return
  fi
  echo "+ mkdir -p $(dirname "$EGRESS_LOCK_SWITCH_PATH") && touch $EGRESS_LOCK_SWITCH_PATH"
  mkdir -p "$(dirname "$EGRESS_LOCK_SWITCH_PATH")"
  touch "$EGRESS_LOCK_SWITCH_PATH"
  chmod 0644 "$EGRESS_LOCK_SWITCH_PATH"
}

remove_switch() {
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "DRY-RUN: rm -f $EGRESS_LOCK_SWITCH_PATH"
    return
  fi
  if [[ ! -e "$EGRESS_LOCK_SWITCH_PATH" ]]; then
    echo "+ switch already absent: $EGRESS_LOCK_SWITCH_PATH"
    return
  fi
  echo "+ rm -f $EGRESS_LOCK_SWITCH_PATH"
  rm -f "$EGRESS_LOCK_SWITCH_PATH"
}

apply() {
  require_root
  [[ -e "$ALLOWLIST" ]] || { echo "missing: $ALLOWLIST -- nothing to lock" >&2; exit 1; }
  [[ -d "$HISTORY_DIR" ]] || { echo "missing: $HISTORY_DIR -- nothing to lock" >&2; exit 1; }

  local targets=(file "$ALLOWLIST" 0640)
  while IFS= read -r -d '' f; do
    targets+=(file "$f" 0640)
  done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)
  targets+=(dir "$HISTORY_DIR" 0750)
  preflight lock "${targets[@]}"

  run_helper lock file "$ALLOWLIST" 0640

  while IFS= read -r -d '' f; do
    run_helper lock file "$f" 0640
  done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)

  run_helper lock dir "$HISTORY_DIR" 0750

  # Switch LAST (header point 3): readers only start trusting once both targets are actually
  # locked; creating it any earlier would make a reader trust a target this run has not reached yet.
  create_switch

  echo "done. Verify with: $0 status"
}

rollback() {
  require_root
  local targets=()
  if [[ -d "$HISTORY_DIR" ]]; then
    targets+=(dir "$HISTORY_DIR" 0700)
    while IFS= read -r -d '' f; do
      targets+=(file "$f" 0600)
    done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)
  fi
  if [[ -e "$ALLOWLIST" ]]; then
    targets+=(file "$ALLOWLIST" 0664)
  fi
  if [[ "${#targets[@]}" -gt 0 ]]; then
    preflight unlock "${targets[@]}"
  fi

  if [[ -d "$HISTORY_DIR" ]]; then
    run_helper unlock dir "$HISTORY_DIR" 0700
    while IFS= read -r -d '' f; do
      run_helper unlock file "$f" 0600
    done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)
  fi
  if [[ -e "$ALLOWLIST" ]]; then
    run_helper unlock file "$ALLOWLIST" 0664
  fi

  # Switch LAST (header point 3): a reader stays fail-closed for the whole unlock window, not
  # just the locked one -- removing the switch any earlier would make a reader trust a
  # not-yet-unlocked (or already-unlocked-but-still-neon-owned, equally untrustworthy) target.
  remove_switch

  echo "done. Verify with: $0 status"
}

case "$MODE" in
  apply) apply ;;
  rollback) rollback ;;
  status) do_status ;;
esac
