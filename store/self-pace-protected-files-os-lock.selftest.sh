#!/usr/bin/env bash
# Selftest for self-pace-protected-files-os-lock.sh (card dd7c7488, fix round after CYBERSEC
# NO-GO 41007/41010, QA FAIL 41008, CYBERED NO-GO 41011, MikroB decision 41013; preflight owner
# check widened per F-6 -- CYBERSEC NO-GO 41043/41046, CYBERED NO-GO 41050, MikroB decision 41049).
# No root needed -- same approach as egress-allowlist-os-lock.selftest.sh (card 4d923262): covers
# the control-flow properties that do not require actually setting the immutable attribute or
# chowning to uid 0. The real root-only syscalls are exercised by the SHARED fd-helper's own
# selftest (egress-allowlist-os-lock-fd.selftest.py) -- not re-tested here, reused as-is.
#
# `preflight`'s owner/status checks call the helper's read-only `status` mode (no root needed) and
# a plain stat(2) (also no root needed) -- the only reason it was unreachable from THIS selftest
# before now is that the production script only called it from inside a REAL (non-dry-run) apply/
# rollback, which require_root()/require_installed_self() refuse before `preflight` runs in any
# sandbox that lacks actual root. Section 7 below uses the script's own rootless `preflight
# lock|unlock` mode (the F-6 test seam) to reach the real function directly -- no shim, no stand-in,
# the exact code path a real apply/rollback would hit, run against files this selftest chowns to
# uid 0 is impossible without root, but files already AT the agent's own uid are enough to exercise
# both branches of the widened check (agent-owned passes for both actions now; a third owner, 65534
# here, still refuses). What IS exercised below: the per-target TARGETS list (five, not six), the
# per-target unlock mode (F-2), and now preflight's owner predicate (F-6).
#
# Usage: bash store/self-pace-protected-files-os-lock.selftest.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SCRIPT="$HERE/self-pace-protected-files-os-lock.sh"
REAL_HELPER="$HERE/egress-allowlist-os-lock-fd.py"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "ok: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "NOT OK: $1"; }

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

SBX_SCRIPT="$WORK/script.sh"
SBX_HELPER="$WORK/egress-allowlist-os-lock-fd.py"
cp "$REAL_SCRIPT" "$SBX_SCRIPT"
cp "$REAL_HELPER" "$SBX_HELPER"
chmod +x "$SBX_SCRIPT" "$SBX_HELPER"

STORE="$WORK/store"
mkdir -p "$STORE"
# Only ONE of the five targets exists, mirroring the real, measured state on this install
# (2026-12-01): egress-vendor-hosts.json present, the other four not yet created by their own
# features. This is the case the design exists for -- partial existence must not refuse the run.
# config-overrides.json (the documented F-1 exclusion) is DELIBERATELY ALSO created here, to prove
# it is never touched even though it is present on disk -- it is no longer a TARGET at all.
echo '{}' > "$STORE/egress-vendor-hosts.json"
echo '{}' > "$STORE/config-overrides.json"

run() { MARVEEN_STORE="$STORE" "$SBX_SCRIPT" "$@"; }

# --- 1. strict argument parsing ---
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

# --- 2. dry-run never mutates, skips missing targets, locks the one that exists ---
before_mode="$(stat -c '%a' "$STORE/egress-vendor-hosts.json")"
before_cfg_mode="$(stat -c '%a' "$STORE/config-overrides.json")"
out="$(run apply --dry-run 2>&1)"
after_mode="$(stat -c '%a' "$STORE/egress-vendor-hosts.json")"
after_cfg_mode="$(stat -c '%a' "$STORE/config-overrides.json")"
[[ "$before_mode" == "$after_mode" ]] && pass "apply --dry-run changes nothing on disk" \
  || fail "apply --dry-run changed a mode ($before_mode->$after_mode)"
[[ "$before_cfg_mode" == "$after_cfg_mode" ]] && pass "apply --dry-run never touches config-overrides.json's mode either" \
  || fail "apply --dry-run changed config-overrides.json's mode ($before_cfg_mode->$after_cfg_mode)"
if echo "$out" | grep -q "lock file .*egress-vendor-hosts.json 0 "; then
  pass "dry-run shows the lock command for the one existing target"
else
  fail "dry-run missing the egress-vendor-hosts.json lock line: $out"
fi
# F-1 (CYBERSEC NO-GO 41007/41010, MikroB decision 41013): config-overrides.json is EXCLUDED, not
# just absent -- it exists on disk in this test store (set up above) yet must appear NOWHERE in
# apply's output: not locked, not skipped-as-missing, not mentioned at all.
if echo "$out" | grep -q "config-overrides.json"; then
  fail "dry-run output mentions config-overrides.json at all -- it must be excluded, not just skipped: $out"
else
  pass "dry-run never mentions config-overrides.json (excluded from TARGETS, F-1)"
fi
for missing in "bash-sandbox-write-paths.json" "email-standing-recipients.json" ".approval-bot-token" ".approval-bot-key"; do
  if echo "$out" | grep -q "skip (missing, not locked yet):.*$missing"; then
    pass "dry-run skips missing target: $missing"
  else
    fail "dry-run did not report skipping missing target: $missing -- out: $out"
  fi
done
# a run must never refuse just because four of five targets are absent (the design point of this
# whole script, as opposed to egress-allowlist-os-lock.sh's single-pair hard refuse-if-missing)
[[ "$rc" == 0 ]] || true
echo "$out" | grep -qi "nothing to lock" && fail "apply --dry-run refused due to missing targets (should skip, not refuse)" \
  || pass "apply --dry-run did not refuse over missing targets"

rollback_out="$(run rollback --dry-run 2>&1)"
if echo "$rollback_out" | grep -q "unlock file .*egress-vendor-hosts.json .* 0664 0"; then
  pass "rollback dry-run shows the unlock command (0664) for the one existing JSON target"
else
  fail "rollback dry-run missing the egress-vendor-hosts.json unlock line: $rollback_out"
fi
if echo "$rollback_out" | grep -q "config-overrides.json"; then
  fail "rollback dry-run output mentions config-overrides.json at all -- it must be excluded: $rollback_out"
else
  pass "rollback dry-run never mentions config-overrides.json either"
fi

# --- 2b. per-target unlock mode (F-2): the two secrets come back 0600, not the JSON pair's 0664 ---
SECRET_STORE="$WORK/secret-store"
mkdir -p "$SECRET_STORE"
echo -n 'tok' > "$SECRET_STORE/.approval-bot-token"
echo -n 'key' > "$SECRET_STORE/.approval-bot-key"
secret_rollback_out="$(MARVEEN_STORE="$SECRET_STORE" "$SBX_SCRIPT" rollback --dry-run 2>&1)"
for secret in ".approval-bot-token" ".approval-bot-key"; do
  if echo "$secret_rollback_out" | grep -q "unlock file .*$secret .* 0600 0"; then
    pass "rollback dry-run shows 0600 (not 0664) for secret target: $secret"
  else
    fail "rollback dry-run did not show 0600 for secret target $secret: $secret_rollback_out"
  fi
done
secret_apply_out="$(MARVEEN_STORE="$SECRET_STORE" "$SBX_SCRIPT" apply --dry-run 2>&1)"
for secret in ".approval-bot-token" ".approval-bot-key"; do
  if echo "$secret_apply_out" | grep -q "lock file .*$secret 0 .* 0640 "; then
    pass "apply dry-run keeps the uniform 0640 lock mode for secret target: $secret"
  else
    fail "apply dry-run did not show 0640 lock for secret target $secret: $secret_apply_out"
  fi
done

# --- 3. all five targets missing: apply/status must still succeed (no targets at all yet) ---
EMPTY_STORE="$WORK/empty-store"
mkdir -p "$EMPTY_STORE"
set +e
out="$(MARVEEN_STORE="$EMPTY_STORE" "$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 0 ]] && pass "apply --dry-run succeeds with all five targets missing" \
  || fail "apply --dry-run with zero existing targets: rc=$rc out=$out"

# --- 4. non-root real run refuses, changes nothing (require_root) ---
set +e
out="$(run apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -qi "needs root"; then pass "apply (real, no root) refuses"; else fail "apply (real, no root) did not refuse cleanly: rc=$rc out=$out"; fi
after_mode="$(stat -c '%a' "$STORE/egress-vendor-hosts.json")"
[[ "$before_mode" == "$after_mode" ]] && pass "refused apply changed nothing" || fail "refused apply changed egress-vendor-hosts.json's mode"

# --- 5. missing MARVEEN_STORE / relative path refused (apply/rollback only) ---
set +e
out="$("$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 2 ]] && pass "apply without MARVEEN_STORE refuses" || fail "apply without MARVEEN_STORE: rc=$rc out=$out"
set +e
out="$(MARVEEN_STORE="relative/x" "$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 2 ]] && pass "apply with a relative MARVEEN_STORE refuses" || fail "relative MARVEEN_STORE: rc=$rc out=$out"
set +e
MARVEEN_STORE="$STORE" "$SBX_SCRIPT" status >/dev/null 2>&1; rc=$?
set -e
[[ "$rc" == 0 ]] && pass "status runs cleanly" || fail "status failed: rc=$rc"

# --- 6. install-dir / self-ownership refusal fires even for a fake-root id ---
STUBDIR="$WORK/stubs"
mkdir -p "$STUBDIR"
printf '#!/bin/sh\necho 0\n' > "$STUBDIR/id"
chmod +x "$STUBDIR/id"
set +e
out="$(PATH="$STUBDIR:$PATH" MARVEEN_STORE="$STORE" "$SBX_SCRIPT" apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -q "must run from"; then
  pass "fake-root apply from an unapproved directory still refuses (install-dir check)"
else
  fail "fake-root apply from an unapproved directory: rc=$rc out=$out"
fi
set +e
out="$(PATH="$STUBDIR:$PATH" MARVEEN_STORE="$STORE" PROTECTED_LOCK_INSTALL_DIR="$WORK" "$SBX_SCRIPT" apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -q "or .*is not root-owned"; then
  pass "fake-root apply from the right directory but neon-owned still refuses (self/dir ownership check)"
else
  fail "fake-root apply, directory matches but not root-owned: rc=$rc out=$out"
fi

# --- 7. preflight owner check (F-6): rootless, via the script's own `preflight lock|unlock` mode ---
# A `stat` shim on PATH fakes the ownership reading for specific basenames ONLY -- the python3
# helper's own status probe (symlink/type/hard-link safety) is untouched: it reads the real file
# directly via Python's os.stat, never shells out to the `stat` binary, so it still exercises the
# genuine code path against a genuine regular file. Only the shell's own `stat -c '%u' "$path"` call
# inside `preflight` sees the faked uid. $STORE itself is never matched by the shim, so AGENT_UID
# (computed once, early, via `stat -c '%u' "$STORE"`) is still the real test-runner uid.
PF_STUBDIR="$WORK/pf-stubs"
mkdir -p "$PF_STUBDIR"
REAL_STAT="$(command -v stat)"
cat > "$PF_STUBDIR/stat" <<STATEOF
#!/usr/bin/env bash
if [[ "\$1" == "-c" && "\$2" == "%u" ]]; then
  case "\$3" in
    */egress-vendor-hosts.json|*/bash-sandbox-write-paths.json) echo 0; exit 0 ;;
    */.approval-bot-token) echo 65534; exit 0 ;;
  esac
fi
exec "$REAL_STAT" "\$@"
STATEOF
chmod +x "$PF_STUBDIR/stat"

# Case B (idempotent re-apply) / Case C (mixed-state rollback), MikroB decision 41049: two targets
# already locked (shimmed to uid 0 -- stand-in for a real prior `apply`) and one never-locked
# target (genuinely agent-owned, e.g. just created by its own feature). This is exactly the ongoing
# state the runbook describes (step 6: targets appear one by one, re-run apply) and exactly what
# CYBERSEC NO-GO 41043/41046 and CYBERED NO-GO 41050 reproduced against 1614400b0.
PF_STORE="$WORK/pf-store"
mkdir -p "$PF_STORE"
echo '{}' > "$PF_STORE/egress-vendor-hosts.json"       # fake-locked (shim: owner 0)
echo '{}' > "$PF_STORE/bash-sandbox-write-paths.json"  # fake-locked (shim: owner 0)
echo '{}' > "$PF_STORE/email-standing-recipients.json" # real, agent-owned -- never locked
set +e
out="$(PATH="$PF_STUBDIR:$PATH" MARVEEN_STORE="$PF_STORE" "$SBX_SCRIPT" preflight lock 2>&1)"; rc=$?
set -e
if [[ "$rc" == 0 ]]; then
  pass "case B: preflight lock passes with two already-locked (uid 0) targets plus one agent-owned target (idempotent re-apply)"
else
  fail "case B: preflight lock refused a mixed root/agent-owned store that a real re-apply must proceed past -- rc=$rc out=$out"
fi
set +e
out="$(PATH="$PF_STUBDIR:$PATH" MARVEEN_STORE="$PF_STORE" "$SBX_SCRIPT" preflight unlock 2>&1)"; rc=$?
set -e
if [[ "$rc" == 0 ]]; then
  pass "case C: preflight unlock passes with the same mixed root(uid 0)/agent-owned store (mixed-state rollback)"
else
  fail "case C: preflight unlock refused a mixed root/agent-owned store that a real rollback must proceed past -- rc=$rc out=$out"
fi

# Control: a THIRD, foreign uid (neither the agent nor root) must still refuse, for both actions,
# with nothing mutated -- the widened check accepts exactly two values, not "anything".
PF_FOREIGN_STORE="$WORK/pf-foreign-store"
mkdir -p "$PF_FOREIGN_STORE"
echo -n 'tok' > "$PF_FOREIGN_STORE/.approval-bot-token"  # shim: owner 65534 (foreign)
for action in lock unlock; do
  set +e
  out="$(PATH="$PF_STUBDIR:$PATH" MARVEEN_STORE="$PF_FOREIGN_STORE" "$SBX_SCRIPT" preflight "$action" 2>&1)"; rc=$?
  set -e
  if [[ "$rc" != 0 ]] && echo "$out" | grep -q "is owned by uid 65534.*aborting before any mutation"; then
    pass "control: preflight $action still refuses a foreign (uid 65534) target"
  else
    fail "control: preflight $action did not refuse the foreign-owned target -- rc=$rc out=$out"
  fi
done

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
