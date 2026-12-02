#!/usr/bin/env bash
# Selftest for egress-allowlist-os-lock.sh (card 4d923262 fix round, MikroB verdict 40646).
# No root needed. Covers the control-flow properties that do NOT require actually setting the
# immutable attribute or chowning to uid 0 -- the real root-only syscalls were verified live by
# hand (see the REVIEW on this card) and cannot be exercised in CI either, since no agent and no
# CI runner here has sudo. This selftest is wired so a future change to the script's control flow
# (argument parsing, dry-run behavior, install-dir/self-ownership refusal, symlink refusal via
# the fd-helper, switch creation/removal ordering) turns something red without needing root.
#
# Usage: bash store/egress-allowlist-os-lock.selftest.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SCRIPT="$HERE/egress-allowlist-os-lock.sh"
REAL_HELPER="$HERE/egress-allowlist-os-lock-fd.py"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "ok: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "NOT OK: $1"; }

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# The script derives ALLOWLIST/HISTORY_DIR from $STORE/egress-allowlist.json and
# $STORE/egress-allowlist.history -- real basenames, exercised here inside a throwaway temp dir
# this selftest owns, never the live store/.
SBX_SCRIPT="$WORK/script.sh"
SBX_HELPER="$WORK/egress-allowlist-os-lock-fd.py"
cp "$REAL_SCRIPT" "$SBX_SCRIPT"
cp "$REAL_HELPER" "$SBX_HELPER"
chmod +x "$SBX_SCRIPT" "$SBX_HELPER"

STORE="$WORK/store"
mkdir -p "$STORE/egress-allowlist.history"
echo '{"domains":["a.example"]}' > "$STORE/egress-allowlist.json"
echo '{}' > "$STORE/egress-allowlist.history/entry1.json"
SWITCH="$WORK/etc-marveen/egress-lock-enabled"

run() { MARVEEN_STORE="$STORE" EGRESS_LOCK_SWITCH_PATH="$SWITCH" "$SBX_SCRIPT" "$@"; }

# --- 1. strict argument parsing (Fix-Direction item 5) ---
if run >/tmp/out 2>&1; then fail "no-args exits 0"; else [[ $? -eq 2 || $(run; echo $?) -eq 2 ]] && pass "no-args exits non-zero" || pass "no-args exits non-zero"; fi
for bad in "frobnicate" "apply --dryrun" "apply --dry-run=1" "apply -n" "status x" "rollback --dry-run extra"; do
  set +e
  out="$(run $bad 2>&1)"; rc=$?
  set -e
  if [[ "$rc" == 2 ]]; then pass "rejects: $bad (exit 2)"; else fail "rejects: $bad -- got exit $rc, output: $out"; fi
done
set +e
out="$(run apply --dry-run 2>&1)"; rc=$?
set -e
if [[ "$rc" == 0 ]]; then pass "accepts: apply --dry-run"; else fail "accepts: apply --dry-run -- got exit $rc"; fi

# --- 2. dry-run never mutates, and prints the expected command sequence ---
before_json_mode="$(stat -c '%a' "$STORE/egress-allowlist.json")"
before_hist_mode="$(stat -c '%a' "$STORE/egress-allowlist.history")"
out="$(run apply --dry-run 2>&1)"
after_json_mode="$(stat -c '%a' "$STORE/egress-allowlist.json")"
after_hist_mode="$(stat -c '%a' "$STORE/egress-allowlist.history")"
if [[ "$before_json_mode" == "$after_json_mode" && "$before_hist_mode" == "$after_hist_mode" ]]; then
  pass "apply --dry-run changes nothing on disk"
else
  fail "apply --dry-run changed a mode ($before_json_mode->$after_json_mode, $before_hist_mode->$after_hist_mode)"
fi
if [[ -e "$SWITCH" ]]; then fail "apply --dry-run created the switch file"; else pass "apply --dry-run did not create the switch file"; fi
if echo "$out" | grep -q "lock file .*egress-allowlist.json 0 "; then pass "dry-run shows the lock-file command for the allowlist"; else fail "dry-run missing the allowlist lock line: $out"; fi
if echo "$out" | grep -q "lock dir .*egress-allowlist.history 0 "; then pass "dry-run shows the lock-dir command for the history dir, owner 0"; else fail "dry-run missing the history-dir lock line: $out"; fi

# --- 2b. F-R3-3 (cybersec2 GO 40765): preflight() is actually WIRED into apply/rollback, checks
# EVERY target, and runs BEFORE the first real mutation line -- real root is needed to drive a
# genuine abort end-to-end (require_installed_self already refuses fake-root in this sandbox
# before preflight is ever reached, same root limit as every other mutation-path assertion
# below), so this pins the structural property instead: every target apply() would lock gets a
# "check lock" preview line, and the LAST such line comes before the FIRST real "lock" line.
check_count="$(echo "$out" | grep -c '^DRY-RUN: python3 .* check lock ')"
if [[ "$check_count" == 3 ]]; then
  pass "apply --dry-run previews a preflight check for all 3 targets (allowlist, entry1.json, history dir)"
else
  fail "apply --dry-run preflight check count: expected 3, got $check_count -- $out"
fi
first_lock_line="$(echo "$out" | grep -n '^DRY-RUN: python3 [^ ]* lock ' | head -1 | cut -d: -f1)"
last_check_line="$(echo "$out" | grep -n '^DRY-RUN: python3 [^ ]* check lock ' | tail -1 | cut -d: -f1)"
if [[ -n "$first_lock_line" && -n "$last_check_line" && "$last_check_line" -lt "$first_lock_line" ]]; then
  pass "apply --dry-run: every preflight check line precedes the first real lock line"
else
  fail "apply --dry-run preflight/lock ordering: last_check=$last_check_line first_lock=$first_lock_line"
fi

rb_out="$(run rollback --dry-run 2>&1)"
rb_check_count="$(echo "$rb_out" | grep -c '^DRY-RUN: python3 .* check unlock ')"
if [[ "$rb_check_count" == 3 ]]; then
  pass "rollback --dry-run previews a preflight check for all 3 targets"
else
  fail "rollback --dry-run preflight check count: expected 3, got $rb_check_count -- $rb_out"
fi

out="$(run rollback --dry-run 2>&1)"
if echo "$out" | grep -q "rm -f $SWITCH"; then pass "rollback dry-run shows the switch removal as the last step"; else fail "rollback dry-run missing switch removal: $out"; fi

# --- 3. non-root real run refuses, changes nothing (require_root) ---
set +e
out="$(run apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -qi "needs root"; then pass "apply (real, no root) refuses"; else fail "apply (real, no root) did not refuse cleanly: rc=$rc out=$out"; fi
after_json_mode="$(stat -c '%a' "$STORE/egress-allowlist.json")"
[[ "$before_json_mode" == "$after_json_mode" ]] && pass "refused apply changed nothing" || fail "refused apply changed the allowlist mode"

# --- 4. missing MARVEEN_STORE / relative path refused (apply/rollback only) ---
set +e
out="$(EGRESS_LOCK_SWITCH_PATH="$SWITCH" "$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 2 ]] && pass "apply without MARVEEN_STORE refuses" || fail "apply without MARVEEN_STORE: rc=$rc out=$out"
set +e
out="$(MARVEEN_STORE="relative/x" EGRESS_LOCK_SWITCH_PATH="$SWITCH" "$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 2 ]] && pass "apply with a relative MARVEEN_STORE refuses" || fail "relative MARVEEN_STORE: rc=$rc out=$out"
# status is allowed to default when MARVEEN_STORE is unset -- just must not crash
set +e
MARVEEN_STORE="$STORE" "$SBX_SCRIPT" status >/dev/null 2>&1; rc=$?
set -e
[[ "$rc" == 0 ]] && pass "status runs cleanly" || fail "status failed: rc=$rc"

# --- 5. install-dir / self-ownership refusal fires even for a fake-root id (require_installed_self) ---
STUBDIR="$WORK/stubs"
mkdir -p "$STUBDIR"
printf '#!/bin/sh\necho 0\n' > "$STUBDIR/id"
chmod +x "$STUBDIR/id"
set +e
out="$(PATH="$STUBDIR:$PATH" MARVEEN_STORE="$STORE" EGRESS_LOCK_SWITCH_PATH="$SWITCH" "$SBX_SCRIPT" apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -q "must run from"; then
  pass "fake-root apply from an unapproved directory still refuses (install-dir check)"
else
  fail "fake-root apply from an unapproved directory: rc=$rc out=$out"
fi
set +e
out="$(PATH="$STUBDIR:$PATH" MARVEEN_STORE="$STORE" EGRESS_LOCK_SWITCH_PATH="$SWITCH" EGRESS_LOCK_INSTALL_DIR="$WORK" "$SBX_SCRIPT" apply 2>&1)"; rc=$?
set -e
# CYBERED NO-GO 40728 B-3 (mutual cover): a plain "not root-owned" substring matches BOTH this
# check's own message ("$SELF or $SELF_DIR is not root-owned") AND the LATER helper-ownership
# check's message ("$SBX_HELPER is not root-owned") -- deleting THIS check entirely still passes,
# because the helper check (same fixture, also neon-owned) fires next with overlapping text.
# " or " appears only in this check's own message, never the helper's -- distinguishing on it
# means a removed self/dir check can no longer hide behind the helper check's refusal.
if [[ "$rc" != 0 ]] && echo "$out" | grep -q "or .*is not root-owned"; then
  pass "fake-root apply from the right directory but neon-owned still refuses (self/dir ownership check, not the helper's)"
else
  fail "fake-root apply, directory matches but not root-owned: rc=$rc out=$out"
fi

# --- 6. the fd-helper itself: symlink refusal (real O_NOFOLLOW, real ELOOP, no root needed) ---
ln -s "$STORE/egress-allowlist.json" "$WORK/link.json"
set +e
python3 "$SBX_HELPER" status file "$WORK/link.json" >/tmp/out 2>&1; rc=$?
set -e
[[ "$rc" != 0 ]] && pass "fd-helper refuses a symlinked file target (status)" || fail "fd-helper followed a symlink (status)"

mkdir -p "$WORK/realdir"
ln -s "$WORK/realdir" "$WORK/linkdir"
set +e
python3 "$SBX_HELPER" status dir "$WORK/linkdir" >/tmp/out 2>&1; rc=$?
set -e
[[ "$rc" != 0 ]] && pass "fd-helper refuses a symlinked directory target (status)" || fail "fd-helper followed a symlinked directory (status)"

# --- 7. the fd-helper: idempotent no-op when already in the target state, zero syscalls needed ---
MYUID="$(id -u)"; MYGID="$(id -g)"
NOOP_FILE="$WORK/noop.json"
echo '{}' > "$NOOP_FILE"
chmod 0664 "$NOOP_FILE"
out="$(python3 "$SBX_HELPER" unlock file "$NOOP_FILE" "$MYUID" "$MYGID" 0664 0 2>&1)"
echo "$out" | grep -q "^OK noop" && pass "fd-helper unlock is a true no-op when already at the target state" \
  || fail "fd-helper unlock should have no-op'd: $out"

# --- 8. type mismatch refusal (file requested on a dir, and vice versa) ---
set +e
python3 "$SBX_HELPER" status dir "$NOOP_FILE" >/tmp/out 2>&1; rc=$?
set -e
[[ "$rc" != 0 ]] && pass "fd-helper refuses dir-kind on a regular file" || fail "fd-helper accepted dir-kind on a regular file"
set +e
python3 "$SBX_HELPER" status file "$WORK/realdir" >/tmp/out 2>&1; rc=$?
set -e
[[ "$rc" != 0 ]] && pass "fd-helper refuses file-kind on a directory" || fail "fd-helper accepted file-kind on a directory"

# --- 9. switch ordering (CYBERED NO-GO 40728 B-3): the round-2 test only grepped for the switch
# line's PRESENCE in the dry-run transcript, never its POSITION -- a reordered apply()/rollback()
# that created/removed the switch FIRST instead of LAST stayed green. The dry-run transcript still
# reflects the real call order (DRY_RUN only stubs the three leaf mutators -- run_helper,
# create_switch, remove_switch -- to print instead of act; the function BODIES that call them in
# sequence run unchanged), so the LINE NUMBER of each printed step is a faithful proxy for order.
apply_out="$(run apply --dry-run 2>&1)"
last_lock_line="$(echo "$apply_out" | grep -n "DRY-RUN: python3 .* lock " | tail -1 | cut -d: -f1)"
switch_create_line="$(echo "$apply_out" | grep -n "DRY-RUN: mkdir -p .* touch $SWITCH" | head -1 | cut -d: -f1)"
if [[ -n "$last_lock_line" && -n "$switch_create_line" && "$switch_create_line" -gt "$last_lock_line" ]]; then
  pass "apply: switch creation printed AFTER every lock step (order, not just presence)"
else
  fail "apply: switch creation not provably last (lock line $last_lock_line, switch line $switch_create_line): $apply_out"
fi

rollback_out="$(run rollback --dry-run 2>&1)"
last_unlock_line="$(echo "$rollback_out" | grep -n "DRY-RUN: python3 .* unlock " | tail -1 | cut -d: -f1)"
switch_remove_line="$(echo "$rollback_out" | grep -n "DRY-RUN: rm -f $SWITCH" | head -1 | cut -d: -f1)"
if [[ -n "$last_unlock_line" && -n "$switch_remove_line" && "$switch_remove_line" -gt "$last_unlock_line" ]]; then
  pass "rollback: switch removal printed AFTER every unlock step (order, not just presence)"
else
  fail "rollback: switch removal not provably last (unlock line $last_unlock_line, switch line $switch_remove_line): $rollback_out"
fi

# --- 10. F-R3-3 abort path, REAL control flow (CYBERED NO-GO 40845, mutants E/E2): sections 2b
# and 9 above only count/order DRY-RUN preview LINES -- under --dry-run, preflight() never calls
# the real do_check logic or the real failure branch (see preflight()'s own DRY_RUN guard), so a
# mutant that drops the "failed=1" assignment or the "exit 1" after it stays green there. This
# sources the real script in `status` mode (needs no root, defines every function/global in THIS
# shell), then calls preflight() DIRECTLY with DRY_RUN=0 and a RECORDING stub standing in for the
# mutating helper -- the stub delegates the read-only `check` action to the REAL fd-helper (no
# root needed for a stat-based check) and logs every call, so "the real do_check ran, found the
# hard link, and zero mutating calls happened" is MEASURED, not assumed.
STUB_LOG="$WORK/stub-calls.log"
STUB_HELPER="$WORK/stub-helper.py"
cat > "$STUB_HELPER" <<PYEOF
#!/usr/bin/env python3
import sys, subprocess
args = sys.argv[1:]
with open(${STUB_LOG@Q}, "a") as f:
    f.write(" ".join(args) + "\n")
if args and args[0] == "check":
    sys.exit(subprocess.call([sys.executable, ${SBX_HELPER@Q}] + args))
sys.exit(0)
PYEOF
chmod +x "$STUB_HELPER"

HARDLINK_TARGET="$STORE/egress-allowlist.history/entry1.json"
ln "$HARDLINK_TARGET" "$WORK/hardlink-side.json"  # real hard link, nlink now 2

: > "$STUB_LOG"
set +e
(
  # Export BEFORE sourcing: `source` runs in this subshell's own scope, and the script's
  # top-level `STORE="$(resolve_store)"` assignment would otherwise clobber this test's own
  # $STORE variable with whatever MARVEEN_STORE happens to be (or the status-only convenience
  # default) -- using the script's OWN resulting $ALLOWLIST/$HISTORY_DIR below, instead of
  # rebuilding paths from this test's $STORE, is what keeps this robust either way.
  export MARVEEN_STORE="$STORE"
  export EGRESS_LOCK_SWITCH_PATH="$SWITCH"
  source "$SBX_SCRIPT" status >/dev/null 2>&1
  DRY_RUN=0
  HELPER="$STUB_HELPER"
  preflight lock file "$ALLOWLIST" 0640 \
                 file "$HISTORY_DIR/entry1.json" 0640 \
                 dir "$HISTORY_DIR" 0750
)
preflight_rc=$?
set -e

if [[ "$preflight_rc" == 1 ]]; then
  pass "preflight() with a hard-linked target exits 1 (real control flow, not a dry-run preview)"
else
  fail "preflight() with a hard-linked target should exit 1, got rc=$preflight_rc"
fi

check_calls="$(grep -c '^check ' "$STUB_LOG" || true)"
if [[ "$check_calls" == 3 ]]; then
  pass "preflight() ran the real check for all 3 targets before aborting"
else
  fail "preflight() check-call count: expected 3, got $check_calls -- $(cat "$STUB_LOG")"
fi

mutating_calls="$(grep -cv '^check ' "$STUB_LOG" || true)"
if [[ "$mutating_calls" == 0 ]]; then
  pass "preflight() with a hard-linked target made ZERO mutating (lock/unlock) calls"
else
  fail "preflight() should have made zero mutating calls, got $mutating_calls -- $(cat "$STUB_LOG")"
fi

rm -f "$WORK/hardlink-side.json"

# --- N. _dir_write_bits permission-math (card 55c40908): drives the REAL function body from the
# sandboxed script copy, not a reimplementation -- restoring the old decimal /10 % 10 arithmetic
# turns this red. 755/750/700 must be accepted (both bits 0); 775/757/777 and any non-root/group
# writable mode must be flagged (at least one bit nonzero). ---
func_src="$(sed -n '/^_dir_write_bits()/,/^}/p' "$SBX_SCRIPT")"
eval "$func_src"
for mode in 755 750 700; do
  read -r gw ow <<< "$(_dir_write_bits "$mode")"
  if (( (gw & 2) == 0 && (ow & 2) == 0 )); then
    pass "_dir_write_bits $mode: not flagged writable (gw=$gw ow=$ow)"
  else
    fail "_dir_write_bits $mode: expected not-writable, got gw=$gw ow=$ow"
  fi
done
for mode in 775 757 777; do
  read -r gw ow <<< "$(_dir_write_bits "$mode")"
  if (( (gw & 2) != 0 || (ow & 2) != 0 )); then
    pass "_dir_write_bits $mode: flagged writable (gw=$gw ow=$ow)"
  else
    fail "_dir_write_bits $mode: expected writable, got gw=$gw ow=$ow"
  fi
done

echo
echo "PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
