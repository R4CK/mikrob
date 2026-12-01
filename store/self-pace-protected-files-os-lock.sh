#!/usr/bin/env bash
# OS-level immutability for the six self-pace-gate.mjs PROTECTED_STORE_FILES entries added after
# card 4d923262 (card dd7c7488, same threat model: agent-privileged rewrite of security-relevant
# runtime state). These six are a SOFTWARE-gate list (self-pace-gate.mjs refuses an agent write to
# any of them) with no OS-level layer yet -- this script is that layer, sibling to
# egress-allowlist-os-lock.sh, reusing its fd-safe mutation helper unchanged.
#
# SCOPE: egress-vendor-hosts.json, config-overrides.json, bash-sandbox-write-paths.json,
# email-standing-recipients.json, .approval-bot-token, .approval-bot-key (all six, under
# $MARVEEN_STORE). All six are git-UNTRACKED (verified: `git ls-files store/` does not list any of
# them) -- unlike store/bash-egress-allowlist.json (card 4d923262's documented exclusion, which IS
# tracked and stays on the software gate alone because an OS-immutable tracked file would break
# update.sh's `git pull --ff-only`), none of these six has that conflict, so none needs a written
# tracked-exclusion decision.
#
# MEASURED AT WRITE TIME (2026-12-01, card dd7c7488 grilling): only config-overrides.json exists
# on disk. The other five (egress-vendor-hosts.json, bash-sandbox-write-paths.json,
# email-standing-recipients.json, .approval-bot-token, .approval-bot-key) do not exist yet, and no
# reader for any of the five was found anywhere in src/ or scripts/ (grep for both the literal
# filenames and "approval.bot"/"ApprovalBot" case-insensitive) -- the approval-bot feature itself
# is not built yet, only reserved in self-pace-gate.mjs's PROTECTED_STORE_FILES list and this
# script's own scope comment. Unlike egress-allowlist-os-lock.sh (ONE target pair, missing = hard
# refuse: there is nothing sane to lock), THIS script has SIX independent targets where partial
# existence is the expected, ongoing state as each feature ships -- apply/status SKIP a missing
# target with a visible note instead of refusing the whole run, so this script does not need a
# re-run every time one more of the six is created. Re-run `apply` (idempotent, see below) once a
# new one of the six exists.
#
# Design carried over unchanged from egress-allowlist-os-lock.sh (MikroB verdict 40646), same
# reasoning, not re-derived here:
#   1. Never touches a target by PATH for the mutation -- egress-allowlist-os-lock-fd.py (REUSED,
#      not copied: it is already generic over kind/path/uid/gid/mode, nothing egress-specific in
#      its own logic) opens the target ONCE with O_NOFOLLOW, so a symlink swap is refused outright.
#   2. Refuses to run for real (non-dry-run) unless installed at a root-owned, agent-unwritable
#      path, and prints its own + the (shared) helper's sha256 first.
#   3. Delegates idempotency to the fd-helper: a second `apply` on an already-locked target no-ops.
#   4. Exact argument allowlist (apply|rollback|status, optional --dry-run only).
#
# NO switch file here, unlike egress-allowlist-os-lock.sh's EGRESS_LOCK_SWITCH_PATH. That switch
# exists so READERS of the egress allowlist can fail closed if the lock was ever removed (a
# reader-trust mechanism). These six files have no such reader today (see above) -- the OS lock
# here is pure defense-in-depth behind self-pace-gate.mjs's existing software gate, not something
# a reader checks. If a future reader for one of these six needs the same fail-closed guarantee,
# add a switch for THAT file at that time; do not invent one now for a mechanism nothing consumes.
#
# This script is NEVER run by an agent. No agent has sudo. Peti runs it by hand, after the gates,
# following the runbook below.
#
# RUNBOOK (Peti, one-time install + each later apply/rollback):
#   1. Diff this script (and egress-allowlist-os-lock-fd.py, already installed for 4d923262) against
#      the gated Gate-SHA before trusting it:
#        git show <Gate-SHA>:store/self-pace-protected-files-os-lock.sh | sha256sum
#   2. Install once, root-owned, agent-unwritable (reuses the SAME install dir and the SAME
#      fd-helper already placed there for egress-allowlist-os-lock.sh -- no second helper copy):
#        sudo install -o root -g root -m 0755 store/self-pace-protected-files-os-lock.sh /usr/local/sbin/
#   3. Preview, then apply:
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/self-pace-protected-files-os-lock.sh apply --dry-run
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/self-pace-protected-files-os-lock.sh apply
#   4. To edit one of the six (e.g. rotate .approval-bot-key): rollback that run, edit, apply again:
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/self-pace-protected-files-os-lock.sh rollback
#   5. Check state any time (no root needed): self-pace-protected-files-os-lock.sh status
#   6. As each of the five not-yet-existing files is created by its own feature, re-run apply: a
#      target status shows "(missing, not locked yet)" until then and locks on the next apply once
#      it exists -- no script change needed to pick it up.
set -euo pipefail

usage() {
  echo "Usage: self-pace-protected-files-os-lock.sh status" >&2
  echo "       MARVEEN_STORE=<store-dir> sudo self-pace-protected-files-os-lock.sh apply [--dry-run]" >&2
  echo "       MARVEEN_STORE=<store-dir> sudo self-pace-protected-files-os-lock.sh rollback [--dry-run]" >&2
  exit 2
}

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
# Same helper file egress-allowlist-os-lock.sh uses -- generic, reused, not duplicated.
HELPER="$SELF_DIR/egress-allowlist-os-lock-fd.py"
PROTECTED_LOCK_INSTALL_DIR="${PROTECTED_LOCK_INSTALL_DIR:-/usr/local/sbin}"

echo "script: $SELF"
if [[ -f "$SELF" ]]; then
  echo "sha256: $(sha256sum "$SELF" | awk '{print $1}')"
fi
if [[ -f "$HELPER" ]]; then
  echo "helper sha256: $(sha256sum "$HELPER" | awk '{print $1}')"
fi

require_installed_self() {
  if [[ "$SELF_DIR" != "$PROTECTED_LOCK_INSTALL_DIR" ]]; then
    echo "refuse: must run from $PROTECTED_LOCK_INSTALL_DIR (agent-unwritable), not $SELF_DIR -- see the runbook in this script's own header" >&2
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
  gw=$(( (8#$dir_mode / 10) % 10 ))
  ow=$(( 8#$dir_mode % 10 ))
  if (( gw & 2 || ow & 2 )); then
    echo "refuse: $SELF_DIR is group- or world-writable" >&2
    exit 1
  fi
  if [[ ! -f "$HELPER" ]]; then
    echo "refuse: $HELPER is missing -- install egress-allowlist-os-lock-fd.py alongside this script first (see the runbook)" >&2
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

# The six basenames, under $STORE -- the exact list self-pace-gate.mjs's PROTECTED_STORE_FILES
# constant names for the files it added after 4d923262 (card c556a35a). Kept as literal basenames
# here, not imported from the .mjs, so this shell script has zero runtime dependency on node --
# a drift check belongs to a test (see the selftest), not to this script importing JS at apply time.
TARGETS=(
  "egress-vendor-hosts.json"
  "config-overrides.json"
  "bash-sandbox-write-paths.json"
  "email-standing-recipients.json"
  ".approval-bot-token"
  ".approval-bot-key"
)

AGENT_UID="$(stat -c '%u' "$STORE")"
AGENT_GID="$(stat -c '%g' "$STORE")"

run_helper() {
  # $1=action(lock|unlock) $2=path $4=mode-octal -- kind is always "file" here, no dir targets.
  local action="$1" path="$2" mode="$3"
  local uid gid expected_uid
  if [[ "$action" == "lock" ]]; then uid=0; gid="$AGENT_GID"; expected_uid="$AGENT_UID"; else uid="$AGENT_UID"; gid="$AGENT_GID"; expected_uid=0; fi
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "DRY-RUN: python3 $HELPER $action file $path $uid $gid $mode $expected_uid"
  else
    echo "+ python3 $HELPER $action file $path $uid $gid $mode $expected_uid"
    python3 "$HELPER" "$action" file "$path" "$uid" "$gid" "$mode" "$expected_uid"
  fi
}

do_status() {
  for name in "${TARGETS[@]}"; do
    local path="$STORE/$name"
    echo "-- $path --"
    if [[ -e "$path" ]]; then
      python3 "$HELPER" status file "$path" 2>&1 || true
    else
      echo "(missing, not locked yet)"
    fi
  done
  echo "-- filesystem --"
  df -T "$STORE" | tail -1
}

apply() {
  require_root
  for name in "${TARGETS[@]}"; do
    local path="$STORE/$name"
    if [[ ! -e "$path" ]]; then
      echo "skip (missing, not locked yet): $path"
      continue
    fi
    run_helper lock "$path" 0640
  done
  echo "done. Verify with: $0 status"
}

rollback() {
  require_root
  for name in "${TARGETS[@]}"; do
    local path="$STORE/$name"
    if [[ ! -e "$path" ]]; then
      echo "skip (missing): $path"
      continue
    fi
    run_helper unlock "$path" 0664
  done
  echo "done. Verify with: $0 status"
}

case "$MODE" in
  apply) apply ;;
  rollback) rollback ;;
  status) do_status ;;
esac
