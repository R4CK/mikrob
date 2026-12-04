#!/usr/bin/env bash
# OS-level immutability for the six self-pace-gate.mjs PROTECTED_STORE_FILES entries added after
# card 4d923262 (card dd7c7488, same threat model: agent-privileged rewrite of security-relevant
# runtime state). These six are a SOFTWARE-gate list (self-pace-gate.mjs refuses an agent write to
# any of them) with no OS-level layer yet -- this script is that layer, sibling to
# egress-allowlist-os-lock.sh, reusing its fd-safe mutation helper unchanged.
#
# SCOPE: self-pace-gate.mjs's PROTECTED_STORE_FILES lists SIX names. This script locks only FIVE
# of them -- egress-vendor-hosts.json, bash-sandbox-write-paths.json, email-standing-recipients.json,
# .approval-bot-token, .approval-bot-key -- under $MARVEEN_STORE. All six are git-UNTRACKED
# (verified: `git ls-files store/` does not list any of them) -- unlike store/bash-egress-allowlist.json
# (card 4d923262's documented exclusion, which IS tracked and stays on the software gate alone
# because an OS-immutable tracked file would break update.sh's `git pull --ff-only`), none of these
# six has THAT conflict; the one exclusion below has a different reason.
#
# DOCUMENTED EXCLUSION (card dd7c7488 fix round, CYBERSEC NO-GO 41007/41010 F-1, MikroB decision
# 41013): config-overrides.json stays OUT of this OS lock. It is written at runtime by the
# dashboard process itself -- src/settings-store.ts setOverride()/clearOverride(), reached from the
# Settings page's save/reset routes (src/web/routes/settings.ts) and from a fleet-import identity
# takeover (src/web/fleet-transfer.ts) -- via atomicWriteFileSync() (src/web/atomic-write.ts): a tmp
# file is written, then renameSync() over the target. rename(2) onto an immutable inode is EPERM for
# every uid, root included, so Peti's `apply` would have broken every Settings page save/reset and
# left a tmp file behind in store/ on each attempt. The earlier text on this line ("nincs olvasó",
# REVIEW 41004) was WRONG for this file; it is corrected here and in DECISIONS.md's tail entry for
# this fix round. The SOFTWARE gate (self-pace-gate.mjs's PROTECTED_STORE_FILES) still covers
# config-overrides.json unchanged -- only the OS-level immutability layer excludes it.
#
# The REMAINING five's reader inventory, corrected the same way (QA FAIL 41008, QA2 41009, CYBERSEC
# NO-GO 41010, CYBERED NO-GO 41011 all read before this fix): egress-vendor-hosts.json and
# bash-sandbox-write-paths.json DO have a built reader (src/web/bash-sandbox.ts's
# sandboxAllowedDomains()/sandboxWritePaths()) and email-standing-recipients.json DOES have a built
# reader (scripts/hooks/email-approval-gate.py's STANDING_PATH, fail-closed on a missing file by its
# own default) -- all three features are simply OFF by default today (empty agent list / no file
# yet), not unbuilt. Only .approval-bot-token and .approval-bot-key have genuinely zero readers
# anywhere in src/ or scripts/ (the approval-bot feature, #2160, is not built). None of this changes
# what THIS script locks -- it corrects the earlier blanket "no reader for any of the five" claim,
# which was false for three of them. Whether those three readers also need a fail-closed
# switch-file of their own (the egress-allowlist pair's EGRESS_LOCK_SWITCH_PATH mechanism, raised as
# CYBERSEC NO-GO 41010 F-7 / CYBERED NO-GO 41011 N-2) is explicitly OUT OF SCOPE for this fix round:
# MikroB's decision 41013 orders exactly four items (this exclusion, per-file rollback mode, the
# drift test, and a read-only preflight -- all below) and does not order a switch file for these
# three. If one is wanted, it is its own card against bash-sandbox.ts and email-approval-gate.py, not
# this script.
#
# MEASURED AT WRITE TIME (2026-12-01): only config-overrides.json exists on disk, and it is now
# excluded from TARGETS -- so today's `apply` locks nothing yet. The five TARGETS do not exist yet
# either; partial existence is the expected, ongoing state as each feature ships. Unlike
# egress-allowlist-os-lock.sh (ONE target pair, missing = hard refuse: there is nothing sane to
# lock), THIS script has FIVE independent targets -- apply/status SKIP a missing target with a
# visible note instead of refusing the whole run, so this script does not need a re-run every time
# one more of the five is created. Re-run `apply` (idempotent, see below) once a new one exists.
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
# reader-trust mechanism). Three of the five TARGETS DO have a built reader today (see the
# correction above) but each one's feature is off by default (empty agent list / no file created
# yet), and this round does not add a switch for any of them (deferred, see above) -- the OS lock
# here is pure defense-in-depth behind self-pace-gate.mjs's existing software gate for now. If a
# switch is wanted for one of these readers, add it for THAT file in its own card; do not invent
# one here for a mechanism this script was not asked to add.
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
#   4. To edit one of the five (e.g. rotate .approval-bot-key): rollback that run, edit, apply again.
#      Rollback mode is PER TARGET (card dd7c7488 F-2): the two secrets (.approval-bot-token,
#      .approval-bot-key) come back 0600, the three JSON targets come back 0664, same as the
#      egress-allowlist pair -- a secret never comes back group/world-readable.
#        sudo MARVEEN_STORE=/home/neon/marveen/store /usr/local/sbin/self-pace-protected-files-os-lock.sh rollback
#   5. Check state any time (no root needed): self-pace-protected-files-os-lock.sh status
#   6. As each of the five not-yet-existing files is created by its own feature, re-run apply: a
#      target status shows "(missing, not locked yet)" until then and locks on the next apply once
#      it exists -- no script change needed to pick it up.
#   7. Before any REAL mutation (not --dry-run, which never mutates and has nothing to protect
#      against), apply/rollback now run a READ-ONLY preflight pass (card dd7c7488 F-4) over every
#      EXISTING target: each one is probed with the helper's own status mode (refuses a symlink, a
#      wrong type, or more than one hard link the same way lock/unlock would), and its owner must be
#      EITHER the agent uid OR 0 (card dd7c7488 F-6) -- a third uid still refuses. If ANY existing
#      target would fail, NOTHING is mutated this run -- not even the targets earlier in the list --
#      instead of the old mid-loop abort that left a partial lock/unlock behind. Accepting both uids
#      (not just the one this action's pre-state implies) is what lets a second apply and the
#      idempotent re-apply flow in step 6, and a mixed-state rollback, both proceed to the helper --
#      the helper itself (unchanged) is what actually no-ops a target already at the requested end
#      state.
#   8. Preview the preflight verdict on its own, no root needed, no mutation ever:
#        MARVEEN_STORE=/home/neon/marveen/store self-pace-protected-files-os-lock.sh preflight lock
#        MARVEEN_STORE=/home/neon/marveen/store self-pace-protected-files-os-lock.sh preflight unlock
set -euo pipefail

usage() {
  echo "Usage: self-pace-protected-files-os-lock.sh status" >&2
  echo "       MARVEEN_STORE=<store-dir> self-pace-protected-files-os-lock.sh preflight (lock|unlock)" >&2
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
  preflight)
    # Rootless test/preview seam for the read-only preflight check (card dd7c7488 F-6, CYBERSEC
    # NO-GO 41043/41046, CYBERED NO-GO 41050): preflight itself never mutates (status-probe + a
    # stat(2) read), so it needs no root and no --dry-run distinction -- this mode just runs it
    # directly and reports the verdict, instead of only being reachable from inside a real
    # (non-dry-run) apply/rollback that require_root() would refuse in any non-root sandbox.
    [[ $# -eq 2 && ( "$FLAG" == "lock" || "$FLAG" == "unlock" ) ]] || usage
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
  read -r gw ow <<< "$(_dir_write_bits "$dir_mode")"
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

# The FIVE basenames this script locks, under $STORE -- self-pace-gate.mjs's PROTECTED_STORE_FILES
# constant names SIX; config-overrides.json is the one DOCUMENTED EXCLUSION (see the header comment
# above, card dd7c7488 F-1) and is deliberately absent here. Kept as literal basenames here, not
# imported from the .mjs, so this shell script has zero runtime dependency on node -- the drift
# check (TARGETS vs PROTECTED_STORE_FILES minus this exclusion) belongs to a test
# (src/__tests__/self-pace-protected-files-os-lock-drift.test.ts), not to this script importing JS
# at apply time.
TARGETS=(
  "egress-vendor-hosts.json"
  "bash-sandbox-write-paths.json"
  "email-standing-recipients.json"
  ".approval-bot-token"
  ".approval-bot-key"
)

# Per-target rollback (unlock) mode (card dd7c7488 F-2): the two secrets go back to 0600, exactly
# what the repo's own vault writer uses (atomic-write.ts mode option) and what they were before any
# lock -- NOT the 0664 the egress-allowlist pair uses, which would leave a bot token/signing key
# group-writable and world-readable. The three JSON targets keep 0664 (same as the allowlist pair).
# Lock (apply) mode stays uniform at 0640 for all five -- only unlock differs per target.
unlock_mode_for() {
  case "$1" in
    .approval-bot-token|.approval-bot-key) echo "0600" ;;
    *) echo "0664" ;;
  esac
}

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

# Read-only preflight (card dd7c7488 F-4, owner check widened per F-6: CYBERSEC NO-GO 41043/41046,
# CYBERED NO-GO 41050, MikroB decision 41049; owner+mode/immutable end-state predicate per card
# 3758d895 R-1/F-9): before the FIRST mutation of a run, probe every EXISTING target the same way
# `status` does (the helper's open_no_follow refuses a symlink, a wrong type, or more than one hard
# link on its own) and check its CURRENT state against the action's end state BEFORE touching
# anything. Without this, `set -e` + the per-target loop meant a refusal on target 3 of 5 left
# targets 1-2 already mutated and 4-5 untouched -- a partial, confusing state.
#
# Card 3758d895 R-1/F-9 (cybered comment 41111): the previous cut judged owner ONLY, against
# {AGENT_UID, 0}, the SAME two values for both lock and unlock -- but the fd-helper's own
# _check_preconditions (egress-allowlist-os-lock-fd.py, mirrored here, not called directly: the
# real helper reads via os.fstat/ioctl, which a rootless selftest cannot fake for a uid-0 or
# foreign-uid target, so a faithful bash mirror -- kept in lockstep with the Python original -- is
# what stays testable the same way the F-6 round's cases already were) no-ops a target only when
# owner, gid, mode AND the immutable bit ALL already match the ACTION'S end state, and otherwise
# demands owner == that action's OWN expected pre-state uid (0 before unlock, AGENT_UID before
# lock) -- not "either value, for either action". An agent-owned target at a non-canonical mode
# (0644/0600/0660 instead of 0664) passed the old preflight for BOTH lock and unlock, then was
# refused mid-run by the helper itself once rollback's unlock path called it, because that target's
# uid (AGENT_UID) is unlock's own no-op/pre-state case, but its mode did not also match unlock's
# end state (0664/0600 per unlock_mode_for) -- exactly the partial-state hazard F-4 exists to
# prevent. This widens the check from "owner in {AGENT_UID,0}" to the full four-field predicate,
# evaluated per action -- it does not drop the owner check, it makes it action-aware.
preflight() {
  local run_action="$1" name path st_uid st_gid st_mode immutable attrs
  local want_uid want_gid want_mode want_immutable expected_uid
  for name in "${TARGETS[@]}"; do
    path="$STORE/$name"
    [[ -e "$path" ]] || continue
    if ! python3 "$HELPER" status file "$path" >/dev/null 2>&1; then
      echo "preflight refuse: $path failed the read-only status probe (symlink, wrong type, or more than one hard link) -- aborting before any mutation" >&2
      exit 1
    fi
    st_uid="$(stat -c '%u' "$path")"
    st_gid="$(stat -c '%g' "$path")"
    st_mode="$(stat -c '%a' "$path")"
    attrs="$(lsattr -d "$path" 2>/dev/null | awk '{print $1}')"
    if [[ "$attrs" == *i* ]]; then immutable=1; else immutable=0; fi

    if [[ "$run_action" == "lock" ]]; then
      want_uid=0; want_gid="$AGENT_GID"; want_mode="640"; want_immutable=1; expected_uid="$AGENT_UID"
    else
      want_uid="$AGENT_UID"; want_gid="$AGENT_GID"
      want_mode="$(unlock_mode_for "$name")"; want_mode="${want_mode#0}"
      want_immutable=0; expected_uid=0
    fi

    if [[ "$st_uid" == "$want_uid" && "$st_gid" == "$want_gid" && "$st_mode" == "$want_mode" && "$immutable" == "$want_immutable" ]]; then
      continue  # already the end state for this action -- the mutation would no-op, same as the helper
    fi
    if [[ "$st_uid" != "$expected_uid" ]]; then
      echo "preflight refuse: $path is owned by uid $st_uid, expected $expected_uid (the pre-state for $run_action) or already the $run_action end state -- aborting before any mutation" >&2
      exit 1
    fi
  done
}

apply() {
  require_root
  [[ "$DRY_RUN" == 1 ]] || preflight lock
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
  [[ "$DRY_RUN" == 1 ]] || preflight unlock
  for name in "${TARGETS[@]}"; do
    local path="$STORE/$name"
    if [[ ! -e "$path" ]]; then
      echo "skip (missing): $path"
      continue
    fi
    run_helper unlock "$path" "$(unlock_mode_for "$name")"
  done
  echo "done. Verify with: $0 status"
}

case "$MODE" in
  apply) apply ;;
  rollback) rollback ;;
  status) do_status ;;
  preflight)
    if preflight "$FLAG"; then
      echo "preflight ($FLAG): PASS -- a real run would proceed to mutate"
    fi
    ;;
esac
