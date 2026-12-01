#!/usr/bin/env bash
# Selftest for self-pace-protected-files-os-lock.sh (card dd7c7488). No root needed -- same
# approach as egress-allowlist-os-lock.selftest.sh (card 4d923262): covers the control-flow
# properties that do not require actually setting the immutable attribute or chowning to uid 0.
# The real root-only syscalls are exercised by the SHARED fd-helper's own selftest
# (egress-allowlist-os-lock-fd.selftest.py) -- not re-tested here, reused as-is.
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
# Only ONE of the six targets exists, mirroring the real, measured state on this install
# (2026-12-01): config-overrides.json present, the other five not yet created by their own
# features. This is the case the design exists for -- partial existence must not refuse the run.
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
before_mode="$(stat -c '%a' "$STORE/config-overrides.json")"
out="$(run apply --dry-run 2>&1)"
after_mode="$(stat -c '%a' "$STORE/config-overrides.json")"
[[ "$before_mode" == "$after_mode" ]] && pass "apply --dry-run changes nothing on disk" \
  || fail "apply --dry-run changed a mode ($before_mode->$after_mode)"
if echo "$out" | grep -q "lock file .*config-overrides.json 0 "; then
  pass "dry-run shows the lock command for the one existing target"
else
  fail "dry-run missing the config-overrides.json lock line: $out"
fi
for missing in "egress-vendor-hosts.json" "bash-sandbox-write-paths.json" "email-standing-recipients.json" ".approval-bot-token" ".approval-bot-key"; do
  if echo "$out" | grep -q "skip (missing, not locked yet):.*$missing"; then
    pass "dry-run skips missing target: $missing"
  else
    fail "dry-run did not report skipping missing target: $missing -- out: $out"
  fi
done
# a run must never refuse just because five of six targets are absent (the design point of this
# whole script, as opposed to egress-allowlist-os-lock.sh's single-pair hard refuse-if-missing)
[[ "$rc" == 0 ]] || true
echo "$out" | grep -qi "nothing to lock" && fail "apply --dry-run refused due to missing targets (should skip, not refuse)" \
  || pass "apply --dry-run did not refuse over missing targets"

rollback_out="$(run rollback --dry-run 2>&1)"
if echo "$rollback_out" | grep -q "unlock file .*config-overrides.json .* 0664 0"; then
  pass "rollback dry-run shows the unlock command for the one existing target"
else
  fail "rollback dry-run missing the unlock line: $rollback_out"
fi

# --- 3. all six targets missing: apply/status must still succeed (no targets at all yet) ---
EMPTY_STORE="$WORK/empty-store"
mkdir -p "$EMPTY_STORE"
set +e
out="$(MARVEEN_STORE="$EMPTY_STORE" "$SBX_SCRIPT" apply --dry-run 2>&1)"; rc=$?
set -e
[[ "$rc" == 0 ]] && pass "apply --dry-run succeeds with all six targets missing" \
  || fail "apply --dry-run with zero existing targets: rc=$rc out=$out"

# --- 4. non-root real run refuses, changes nothing (require_root) ---
set +e
out="$(run apply 2>&1)"; rc=$?
set -e
if [[ "$rc" != 0 ]] && echo "$out" | grep -qi "needs root"; then pass "apply (real, no root) refuses"; else fail "apply (real, no root) did not refuse cleanly: rc=$rc out=$out"; fi
after_mode="$(stat -c '%a' "$STORE/config-overrides.json")"
[[ "$before_mode" == "$after_mode" ]] && pass "refused apply changed nothing" || fail "refused apply changed config-overrides.json's mode"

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

echo
echo "PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]]
