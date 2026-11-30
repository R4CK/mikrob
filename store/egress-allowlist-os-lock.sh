#!/usr/bin/env bash
# OS-level immutability for the egress-allowlist runtime state (kanban 4d923262,
# Peti/Telegram 11361; MikroB verdict GO-WITH-CHANGES, comment 40623).
#
# SCOPE (deliberately narrow -- see DECISIONS.md for the full reasoning):
#   - store/egress-allowlist.json       (untracked runtime state)
#   - store/egress-allowlist.history/   (untracked runtime dir, plus its files)
#
# store/bash-egress-allowlist.json is EXCLUDED on purpose: it is git-tracked, and
# chown'ing it to root + chattr +i would make `update.sh`'s `git pull --ff-only`
# fail the next time that file changes upstream (git runs as neon and would need
# write access to the working-tree copy). It stays on the existing SOFTWARE gate
# (scripts/self-pace-gate.mjs, tag EGRESSSELFEDIT824), which already denies every
# agent-side write path to it (Write/Edit/bash redirect/mv/rm, symlink-aware) and
# is pinned by a mutation-tested guard: src/__tests__/egress-allowlist-selfedit.test.ts
# (the `%s on store/bash-egress-allowlist.json is denied` case, line 74).
# The six files self-pace-gate.mjs's PROTECTED_STORE_FILES added later under the
# identical threat model are explicitly OUT of this card's scope too (MikroB
# verdict 40623: follow-up card).
#
# This script is NEVER run by an agent. No agent has sudo. Peti runs it by hand,
# after the gates. It is idempotent in both directions -- re-running apply or
# rollback when already in that state is a safe no-op.
#
# Usage:
#   ./egress-allowlist-os-lock.sh status
#   ./egress-allowlist-os-lock.sh apply   [--dry-run]   # needs sudo unless --dry-run
#   ./egress-allowlist-os-lock.sh rollback [--dry-run]  # needs sudo unless --dry-run
#
# Baseline ownership/mode this script restores on rollback (measured live,
# 2026-11-30, before any lock was ever applied):
#   store/egress-allowlist.json         neon:neon 0664
#   store/egress-allowlist.history/     neon:neon 0700
#   store/egress-allowlist.history/*    neon:neon 0600

set -euo pipefail

STORE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALLOWLIST="$STORE/egress-allowlist.json"
HISTORY_DIR="$STORE/egress-allowlist.history"

MODE="${1:-}"
DRY_RUN=0
[[ "${2:-}" == "--dry-run" ]] && DRY_RUN=1

usage() {
  echo "Usage: $0 status" >&2
  echo "       sudo $0 apply [--dry-run]" >&2
  echo "       sudo $0 rollback [--dry-run]" >&2
  exit 2
}

run() {
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "DRY-RUN: $*"
  else
    echo "+ $*"
    "$@"
  fi
}

require_root() {
  if [[ "$DRY_RUN" == 0 && "$(id -u)" != "0" ]]; then
    echo "This step changes ownership/immutability and needs root (CAP_LINUX_IMMUTABLE)." >&2
    echo "Re-run with sudo, or pass --dry-run to preview without needing it." >&2
    exit 1
  fi
}

status() {
  echo "-- $ALLOWLIST --"
  stat -c 'owner=%U:%G mode=%a' "$ALLOWLIST" 2>&1 || echo "(missing)"
  lsattr "$ALLOWLIST" 2>&1 || true
  echo "-- $HISTORY_DIR --"
  stat -c 'owner=%U:%G mode=%a' "$HISTORY_DIR" 2>&1 || echo "(missing)"
  lsattr -d "$HISTORY_DIR" 2>&1 || true
  echo "-- filesystem --"
  df -T "$STORE" | tail -1
}

apply() {
  require_root
  [[ -e "$ALLOWLIST" ]] || { echo "missing: $ALLOWLIST -- nothing to lock" >&2; exit 1; }
  [[ -d "$HISTORY_DIR" ]] || { echo "missing: $HISTORY_DIR -- nothing to lock" >&2; exit 1; }

  run chown root:neon "$ALLOWLIST"
  run chmod 0640 "$ALLOWLIST"
  run chattr +i "$ALLOWLIST"

  # lock existing history files before the dir itself, so a kernel that refuses
  # to touch attributes of files inside an already-immutable dir never matters
  while IFS= read -r -d '' f; do
    run chown root:neon "$f"
    run chmod 0640 "$f"
    run chattr +i "$f"
  done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)

  run chown root:neon "$HISTORY_DIR"
  run chmod 0750 "$HISTORY_DIR"
  run chattr +i "$HISTORY_DIR"

  echo "done. Verify with: $0 status"
}

rollback() {
  require_root
  if [[ -d "$HISTORY_DIR" ]]; then
    run chattr -i "$HISTORY_DIR" || true
    run chmod 0700 "$HISTORY_DIR"
    run chown neon:neon "$HISTORY_DIR"

    while IFS= read -r -d '' f; do
      run chattr -i "$f" || true
      run chmod 0600 "$f"
      run chown neon:neon "$f"
    done < <(find "$HISTORY_DIR" -maxdepth 1 -type f -print0)
  fi

  if [[ -e "$ALLOWLIST" ]]; then
    run chattr -i "$ALLOWLIST" || true
    run chmod 0664 "$ALLOWLIST"
    run chown neon:neon "$ALLOWLIST"
  fi

  echo "done. Verify with: $0 status"
}

case "$MODE" in
  apply) apply ;;
  rollback) rollback ;;
  status) status ;;
  *) usage ;;
esac
