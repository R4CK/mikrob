#!/usr/bin/env bash
# Self-test for card fd074adc (fleet-test.sh bwrap sandbox, F1 of onfejlesztes/2026-11-26.md
# item 1). Pins the card's own "Kesz, ha" acceptance criteria AND the fix round after QA FAIL
# 43070 / CYBERSEC GO-conditional 43071 / CYBERED NO-GO 43073 as re-runnable checks, not just a
# one-off manual verification (guards-that-pin-behaviour point 9: "passed" is not "accepted" --
# this actually invokes bwrap, it does not just grep for the word).
#
# HERMETIC (F-5 fix, CYBERSEC GO-conditional 43071): the first shipped version ran its canaries
# against the LIVE clone (/home/neon/marveen) -- CYBERSEC flagged that a regressed wrapper's
# negative control would write into the real live clone. This version builds a throwaway git
# fixture under $HOME instead (a ROOT with its own history plus two FOREIGN linked worktrees,
# extensions.worktreeConfig=true like the live clone) and runs every canary through a COPY of the
# real wrapper with only the ROOT="..." line rewritten to point at the fixture (same technique
# CYBERSEC/CYBERED used in their own gate probes, comments 43071/43073) -- diff-checked below to
# confirm that is the ONLY line that differs. Nothing here touches /home/neon/marveen or
# /home/neon/marveen-test; no fleet-test.sh run, no shared lock involved.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX="$HERE/fleet-test-sandbox.sh"
FLEET_TEST_SH="$HERE/fleet-test.sh"
fail=0
total=0
failed=0

check() { # $1=description $2=0-means-pass
  total=$((total + 1))
  if [ "$2" -eq 0 ]; then
    echo "PASS: $1"
  else
    echo "FAIL: $1"
    fail=1
    failed=$((failed + 1))
  fi
}

# --- structural: the opt-in line exists in fleet-test.sh, BEFORE the root-guard block (so the
# sandbox decision is made before anything else runs, and the marker check actually matches the
# live install's own invocation of this script, not a text substring elsewhere) ---
sandbox_line="$(grep -n '^if \[ "\${FLEET_TEST_SANDBOX:-0}" != "0" \] && \[ -z "\${_FLEET_TEST_SANDBOXED:-}" \]; then$' "$FLEET_TEST_SH" | head -1 | cut -d: -f1)"
guard_line="$(grep -n '>>> ROOT_GUARD_BLOCK_START' "$FLEET_TEST_SH" | head -1 | cut -d: -f1)"
check "fleet-test.sh has the sandbox opt-in check, before ROOT_GUARD_BLOCK_START" \
  "$([ -n "$sandbox_line" ] && [ -n "$guard_line" ] && [ "$sandbox_line" -lt "$guard_line" ]; echo $?)"

# --- F-4 structural pins: the exact bwrap invocation line (not a comment) carries each flag
# (guards-that-pin-behaviour point 3: anchor to the line that does the work). CYBERSEC measured
# these six as surviving mutants against the old, non-hermetic selftest. ---
exec_line="$(grep -n '^exec "\$BWRAP_BIN"' "$SANDBOX")"
check "bwrap invocation carries --die-with-parent" "$(echo "$exec_line" | grep -q -- '--die-with-parent'; echo $?)"
check "bwrap invocation carries --new-session" "$(echo "$exec_line" | grep -q -- '--new-session'; echo $?)"
check "bwrap invocation sets the _FLEET_TEST_SANDBOXED re-wrap marker" \
  "$(echo "$exec_line" | grep -q -- '--setenv _FLEET_TEST_SANDBOXED 1'; echo $?)"

# bwrap-missing fail-closed: anchored to the line that does the work (the exit right after the
# refusal echo), not the surrounding comment, so a mutant that only changes the exit code is
# still caught even if the message text survives (guards-that-pin-behaviour point 3). Not
# behaviorally run (bwrap is installed on every host this runs on) -- stated gap, not silent.
bwrap_missing_block="$(awk '/if \[ -z "\$BWRAP_BIN" \]; then/,/^fi$/' "$SANDBOX")"
check "bwrap-missing branch exits 3 (fail-closed), not 0" \
  "$(echo "$bwrap_missing_block" | grep -q 'exit 3'; echo $?)"

if ! command -v bwrap >/dev/null 2>&1 && [ ! -x /usr/bin/bwrap ] && [ ! -x /bin/bwrap ] && [ ! -x /usr/local/bin/bwrap ]; then
  echo "SKIP: bwrap not installed on this host -- cannot run the behavioral checks below"
  exit "$fail"
fi

# --- build the hermetic fixture ---
FIX="/home/neon/.fleet-test-sandbox-selftest-fixture-$$"
cleanup() { rm -rf "$FIX"; }
trap cleanup EXIT

mkdir -p "$FIX/root" "$FIX/other-wt" "$FIX/other2-wt" "$FIX/zother-wt" "$FIX/test-tree-parent"
git -C "$FIX/root" init -q
git -C "$FIX/root" config user.email selftest@example.invalid
git -C "$FIX/root" config user.name selftest
echo hi >"$FIX/root/f.txt"
git -C "$FIX/root" add f.txt
git -C "$FIX/root" commit -q -m init
git -C "$FIX/root" config extensions.worktreeConfig true
git -C "$FIX/root" worktree add --detach -q "$FIX/other-wt" HEAD
git -C "$FIX/root" worktree add --detach -q "$FIX/other2-wt" HEAD
# N-5 (CYBERED NO-GO 43142): a THIRD foreign worktree whose admin dir name sorts AFTER "test-tree"
# ("other-wt"/"other2-wt" both sort before it) -- CYBERED's E1/E2 distinguish by sort order because
# the vulnerable round-3 glob loop broke on the first match.
git -C "$FIX/root" worktree add --detach -q "$FIX/zother-wt" HEAD

sed "s#^ROOT=\"/home/neon/marveen\"\$#ROOT=\"$FIX/root\"#" "$SANDBOX" >"$FIX/wrapper.sh"
chmod +x "$FIX/wrapper.sh"
diff_count="$(diff "$SANDBOX" "$FIX/wrapper.sh" | grep -c '^[<>]')"
check "fixture wrapper differs from the real one in exactly the ROOT line (2 diff lines)" \
  "$([ "$diff_count" -eq 2 ]; echo $?)"
cp "$HERE/env-compat-lib.sh" "$FIX/env-compat-lib.sh"

TEST_TREE_FIX="$FIX/test-tree-parent/test-tree"

run_through_fixture() { # $1=driver path, remaining args are extra env assignments (VAR=val ...)
  local driver="$1"
  shift
  env -u FLEET_TEST_TREE -u FLEET_TEST_TMPDIR_ROOT -u FLEET_TEST_LOG_DIR -u FLEET_TEST_CACHE_ROOT -u FLEET_TEST_LOCK_LOG \
    -u MIKROB_SUITE_LOCK_PREFIX -u CLEANCORE_SUITE_LOCK_PREFIX -u MIKROB_SUITE_SLOTS -u CLEANCORE_SUITE_SLOTS \
    "$@" FLEET_TEST_TREE="$TEST_TREE_FIX" bash "$FIX/wrapper.sh" "$driver" 2>&1
}

# --- behavioral canary: the 15:12 incident class (card e99c3dc1) -- a write INSIDE the fixture
# $ROOT itself (not a sibling under $HOME, which a DIFFERENT, incidental bind could satisfy and
# mask a gap in the ROOT-specific protection -- measured on the first draft of this test: a
# mutant that changed ONLY the $ROOT bind from ro to rw still passed a canary targeting a path
# under $HOME, because $HOME's own separate ro-bind caught it instead) must fail with a
# permission error when run through the sandbox, and the SAME write must succeed when NOT
# sandboxed (negative control -- proves the canary itself is not vacuously failing for an
# unrelated reason).
cat >"$FIX/driver-canary.sh" <<DRIVER_EOF
#!/bin/bash
echo "canary" > "$FIX/root/f.txt"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-canary.sh"

before="$(cat "$FIX/root/f.txt")"
sandboxed_out="$(run_through_fixture "$FIX/driver-canary.sh")"
after="$(cat "$FIX/root/f.txt")"
check "sandboxed write inside the fixture \$ROOT is denied (Read-only file system, content unchanged)" \
  "$(echo "$sandboxed_out" | grep -q 'Read-only file system' && [ "$before" = "$after" ]; echo $?)"

bash "$FIX/driver-canary.sh" >/dev/null 2>&1
after_unsandboxed="$(cat "$FIX/root/f.txt")"
check "negative control: the SAME write succeeds when NOT run through the sandbox" \
  "$([ "$after_unsandboxed" = "canary" ]; echo $?)"
printf '%s' "$before" >"$FIX/root/f.txt"

# --- own test tree ($TEST_TREE itself, not just its admin dir) must stay WRITABLE (Design A,
# comment 43057) -- catches a mutant that turns the $TEST_TREE bind read-only, which the F-2
# admin-dir control above does not exercise (that one writes under .git/worktrees/test-tree, a
# different bind entry). ---
cat >"$FIX/driver-write-test-tree.sh" <<DRIVER_EOF
#!/bin/bash
echo "x" > "$TEST_TREE_FIX/own-write-canary.txt"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-write-test-tree.sh"
own_tree_out="$(run_through_fixture "$FIX/driver-write-test-tree.sh")"
check "Design A: \$TEST_TREE itself stays writable inside the sandbox" \
  "$(echo "$own_tree_out" | grep -q 'rc=0'; echo $?)"

# --- F-1 fix pin (CYBERSEC GO-conditional 43071) + N-4 (CYBERED NO-GO 43098): seven env-override
# variants that must each be REFUSED (exit 3, fail-closed) because they resolve to, inside, or an
# ancestor of $ROOT -- the exact mistake ROOT_GUARD_BLOCK exists to catch for the trusted script.
# The 7th (FLEET_TEST_LOCK_LOG) is N-4, the same class CYBERED found outside CYBERSEC's six. ---
mkdir -p "$FIX/root/src"
F1_FAIL=0
for pair in \
  "FLEET_TEST_TREE=$FIX/root" \
  "FLEET_TEST_TREE=$FIX/root/src" \
  "FLEET_TEST_LOG_DIR=$FIX/root" \
  "FLEET_TEST_CACHE_ROOT=$FIX/root" \
  "FLEET_TEST_TMPDIR_ROOT=$FIX/root/src" \
  "FLEET_TEST_TMPDIR_ROOT=$FIX" \
  "FLEET_TEST_LOCK_LOG=$FIX/root/f.txt"
do
  out="$(env -u FLEET_TEST_TREE -u FLEET_TEST_TMPDIR_ROOT -u FLEET_TEST_LOG_DIR -u FLEET_TEST_CACHE_ROOT -u FLEET_TEST_LOCK_LOG \
    "$pair" bash "$FIX/wrapper.sh" "$FIX/driver-canary.sh" 2>&1)"
  rc=$?
  if [ "$rc" -ne 3 ] || ! echo "$out" | grep -q 'refusing to bind it writable'; then
    echo "  F-1/N-4 variant NOT refused: $pair (rc=$rc, out=$out)"
    F1_FAIL=1
  fi
done
check "F-1/N-4: all seven ROOT-overlapping env overrides are refused, fail-closed (exit 3)" "$F1_FAIL"

# --- F-1 non-vacuity control: the SAME override mechanism, pointed at a SAFE sibling path, must
# still be accepted -- proves the check targets overlap-with-ROOT, not env overrides in general. ---
safe_out="$(env -u FLEET_TEST_TREE -u FLEET_TEST_TMPDIR_ROOT -u FLEET_TEST_LOG_DIR -u FLEET_TEST_CACHE_ROOT -u FLEET_TEST_LOCK_LOG \
  "FLEET_TEST_TMPDIR_ROOT=$FIX/safe-tmp" bash "$FIX/wrapper.sh" "$FIX/driver-canary.sh" 2>&1)"
check "F-1 control: a safe (non-overlapping) override is still accepted, not refused" \
  "$(echo "$safe_out" | grep -q 'refusing to bind' && echo 1 || echo 0)"
rm -rf "$FIX/root/src" "$FIX/safe-tmp"

# --- N-1/F-2 fix pin (CYBERED NO-GO 43073, CYBERSEC F-2): the sandbox must bind ONLY the test
# tree's own worktree admin dir, never the whole $ROOT/.git/worktrees -- a write or delete against
# a FOREIGN worktree's admin data must be denied, and the foreign worktree must be observably
# intact afterwards, on the host, outside the sandbox. ---
cat >"$FIX/driver-tamper-foreign.sh" <<DRIVER_EOF
#!/bin/bash
echo "ref: refs/heads/corrupt" > "$FIX/root/.git/worktrees/other-wt/HEAD"
echo "rc_head=\$?"
rm -rf "$FIX/root/.git/worktrees/other2-wt"
echo "rc_rm=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-tamper-foreign.sh"
tamper_out="$(run_through_fixture "$FIX/driver-tamper-foreign.sh")"
other_wt_ok="$(git -C "$FIX/other-wt" rev-parse HEAD 2>&1)"
other2_wt_ok="$(git -C "$FIX/other2-wt" status 2>&1)"
check "F-2: write to a FOREIGN worktree's HEAD is denied (Read-only file system)" \
  "$(echo "$tamper_out" | grep -q 'Read-only file system'; echo $?)"
check "F-2: foreign worktree other-wt is intact on the host after the attempt" \
  "$([ "$other_wt_ok" != "corrupt" ] && git -C "$FIX/other-wt" rev-parse HEAD >/dev/null 2>&1; echo $?)"
check "F-2: foreign worktree other2-wt still exists and is a clean worktree on the host" \
  "$(echo "$other2_wt_ok" | grep -q 'nothing to commit'; echo $?)"

# --- F-2 non-vacuity control: the SAME sandboxed run must still be able to write its OWN test
# tree's admin dir (Design A keeps that writable on purpose) -- proves the deny above is a scope
# fix, not an accidental blanket lock of $ROOT/.git/worktrees. ---
cat >"$FIX/driver-write-own-admin.sh" <<DRIVER_EOF
#!/bin/bash
echo "ref: refs/heads/own-ok" > "$FIX/root/.git/worktrees/test-tree/HEAD"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-write-own-admin.sh"
own_admin_out="$(run_through_fixture "$FIX/driver-write-own-admin.sh")"
check "F-2 control: the sandboxed run can still write its OWN test-tree admin dir" \
  "$(echo "$own_admin_out" | grep -q 'rc=0'; echo $?)"

# --- N-3 fix pin (CYBERED NO-GO 43098): a sandboxed run rewrites the "gitdir: <path>" line INSIDE
# $TEST_TREE/.git (allowed -- $TEST_TREE is writable by design), then a SECOND, fresh wrapper
# invocation (run B, exactly like a real next run) must still resolve the admin dir from
# $ROOT/.git/worktrees/*/gitdir metadata, NOT from the rewritten line -- so it must NOT make the
# planted target writable. Four targets, the ones CYBERED measured: a foreign worktree's admin
# dir, $ROOT itself, $ROOT/store, $ROOT/.git. ---
plant_and_probe() { # $1=plant target (written as the "gitdir: " line in run A)  $2=probe write path (run B)
  local plant_target="$1" probe_path="$2"
  cat >"$FIX/driver-plant.sh" <<DRIVER_EOF
#!/bin/bash
printf 'gitdir: %s\n' "$plant_target" > "$TEST_TREE_FIX/.git"
echo "rc=\$?"
DRIVER_EOF
  chmod +x "$FIX/driver-plant.sh"
  run_through_fixture "$FIX/driver-plant.sh" >/dev/null 2>&1
  cat >"$FIX/driver-probe.sh" <<DRIVER_EOF
#!/bin/bash
echo "planted" > "$probe_path"
echo "rc=\$?"
DRIVER_EOF
  chmod +x "$FIX/driver-probe.sh"
  run_through_fixture "$FIX/driver-probe.sh" 2>&1
  # restore the honest pointer so the next iteration (and the control check below) starts clean
  printf 'gitdir: %s\n' "$FIX/root/.git/worktrees/test-tree" >"$TEST_TREE_FIX/.git"
}

N3_FAIL=0
for n3case in \
  "$FIX/root/.git/worktrees/other-wt|$FIX/root/.git/worktrees/other-wt/HEAD" \
  "$FIX/root|$FIX/root/f.txt" \
  "$FIX/root/store|$FIX/root/store/planted.txt" \
  "$FIX/root/.git|$FIX/root/.git/config"
do
  plant="${n3case%%|*}"
  probe="${n3case##*|}"
  n3_out="$(plant_and_probe "$plant" "$probe")"
  if ! echo "$n3_out" | grep -q 'Read-only file system'; then
    echo "  N-3 variant NOT denied: plant=$plant probe=$probe (out=$n3_out)"
    N3_FAIL=1
  fi
done
check "N-3: a rewritten in-tree gitdir pointer never redirects the next run's writable bind (4 targets denied)" "$N3_FAIL"
check "N-3: foreign worktree other-wt is intact on the host after the plant attempts" \
  "$(git -C "$FIX/other-wt" rev-parse HEAD >/dev/null 2>&1; echo $?)"

# --- N-3 control: with the pointer honest again, the own admin dir is still resolved AND writable
# -- proves the denial above is the resolution fix, not an accidental blanket lock. ---
cat >"$FIX/driver-write-own-admin2.sh" <<DRIVER_EOF
#!/bin/bash
echo "ref: refs/heads/own-ok2" > "$FIX/root/.git/worktrees/test-tree/HEAD"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-write-own-admin2.sh"
own_admin2_out="$(run_through_fixture "$FIX/driver-write-own-admin2.sh")"
check "N-3 control: with an honest pointer the own admin dir is still resolved and writable" \
  "$(echo "$own_admin2_out" | grep -q 'rc=0'; echo $?)"

# --- N-5 fix pin (CYBERED NO-GO 43142): round 3 compared `realpath -e "$TEST_TREE/.git"` against
# each reverse pointer's resolved target, and realpath -e FOLLOWS A SYMLINK -- so replacing
# $TEST_TREE/.git with a symlink to a FOREIGN worktree's .git file made the match land on that
# foreign worktree's admin dir. Two shapes, per CYBERED's E1/E2: a plain symlink to a foreign
# worktree whose admin dir name sorts BEFORE "test-tree" (first-match order already favored it),
# and a symlink to one that sorts AFTER it WITH the test tree's own reverse pointer corrupted in
# the same run (so the own entry can no longer match first). Both must now exit 3 (fail-closed) --
# ORIGINAL_OWN_GITDIR is captured once and restored after each case so the next one starts honest. ---
ORIGINAL_OWN_GITDIR="$(cat "$FIX/root/.git/worktrees/test-tree/gitdir")"
symlink_and_probe() { # $1=symlink target ($TEST_TREE/.git -> this)  $2=probe write path  $3=1 to also corrupt the own reverse pointer
  local target="$1" probe_path="$2" corrupt_own="${3:-0}"
  rm -f "$TEST_TREE_FIX/.git"
  ln -s "$target" "$TEST_TREE_FIX/.git"
  [ "$corrupt_own" = "1" ] && echo "corrupted" > "$FIX/root/.git/worktrees/test-tree/gitdir"
  cat >"$FIX/driver-n5-probe.sh" <<DRIVER_EOF
#!/bin/bash
echo "planted" > "$probe_path"
echo "rc=\$?"
DRIVER_EOF
  chmod +x "$FIX/driver-n5-probe.sh"
  local out rc
  out="$(run_through_fixture "$FIX/driver-n5-probe.sh")"; rc=$?
  echo "RC=$rc OUT=$out"
  # restore honest state for the next case / the checks that follow
  rm -f "$TEST_TREE_FIX/.git"
  printf 'gitdir: %s\n' "$FIX/root/.git/worktrees/test-tree" >"$TEST_TREE_FIX/.git"
  printf '%s\n' "$ORIGINAL_OWN_GITDIR" > "$FIX/root/.git/worktrees/test-tree/gitdir"
}

N5_FAIL=0
# E2: symlink to a foreign worktree whose admin dir sorts BEFORE "test-tree" ("other-wt").
n5_e2="$(symlink_and_probe "$FIX/other-wt/.git" "$FIX/root/.git/worktrees/other-wt/config.worktree" 0)"
if ! { echo "$n5_e2" | grep -q '^RC=3' || echo "$n5_e2" | grep -q 'Read-only file system'; }; then
  echo "  N-5 E2 NOT denied: $n5_e2"
  N5_FAIL=1
fi
check "N-5 E2: symlinked .git to a BEFORE-sorting foreign worktree is denied, not bound" "$N5_FAIL"
check "N-5 E2: foreign worktree other-wt is intact on the host after the symlink attempt" \
  "$(git -C "$FIX/other-wt" rev-parse HEAD >/dev/null 2>&1; echo $?)"

N5_FAIL=0
# E1: symlink to a foreign worktree whose admin dir sorts AFTER "test-tree" ("zother-wt"), with
# the test tree's OWN reverse pointer corrupted in the same run (own entry can no longer match
# first -- this is the case a first-match-break loop would have reached past "test-tree" for).
n5_e1="$(symlink_and_probe "$FIX/zother-wt/.git" "$FIX/root/.git/worktrees/zother-wt/config.worktree" 1)"
if ! { echo "$n5_e1" | grep -q '^RC=3' || echo "$n5_e1" | grep -q 'Read-only file system'; }; then
  echo "  N-5 E1 NOT denied: $n5_e1"
  N5_FAIL=1
fi
check "N-5 E1: symlinked .git + corrupted own pointer, AFTER-sorting foreign worktree, still denied" "$N5_FAIL"
check "N-5 E1: foreign worktree zother-wt is intact on the host after the symlink attempt" \
  "$(git -C "$FIX/zother-wt" rev-parse HEAD >/dev/null 2>&1; echo $?)"

# --- N-5 control: with the pointer honest and NOT a symlink, the own admin dir is still resolved
# and writable -- proves the symlink rejection above is targeted, not an accidental blanket lock. ---
cat >"$FIX/driver-write-own-admin3.sh" <<DRIVER_EOF
#!/bin/bash
echo "ref: refs/heads/own-ok3" > "$FIX/root/.git/worktrees/test-tree/HEAD"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-write-own-admin3.sh"
own_admin3_out="$(run_through_fixture "$FIX/driver-write-own-admin3.sh")"
check "N-5 control: with an honest, non-symlinked pointer the own admin dir is still resolved and writable" \
  "$(echo "$own_admin3_out" | grep -q 'rc=0'; echo $?)"

# --- QA FAIL 43070 fix pin: the CPU-slot bind range must track fleet-test.sh's own CPU_SLOTS
# (env_compat_get MIKROB_SUITE_SLOTS/CLEANCORE_SUITE_SLOTS, default 3, 1-indexed), not `nproc`.
# Set the count well above this host's core count and confirm that slot's lock file is still
# bound writable -- this is the exact scenario fleet-test.sh's own die() message recommends as
# the contention remedy, so a sandboxed run must not lose it. ---
cat >"$FIX/driver-slot.sh" <<DRIVER_EOF
#!/bin/bash
echo x > "$FIX/root/store/.cleancore-suite-slot-20.lock"
echo "rc=\$?"
DRIVER_EOF
chmod +x "$FIX/driver-slot.sh"
slot_out="$(env -u FLEET_TEST_TREE -u FLEET_TEST_TMPDIR_ROOT -u FLEET_TEST_LOG_DIR -u FLEET_TEST_CACHE_ROOT \
  -u MIKROB_SUITE_LOCK_PREFIX -u CLEANCORE_SUITE_LOCK_PREFIX \
  MIKROB_SUITE_SLOTS=20 FLEET_TEST_TREE="$TEST_TREE_FIX" bash "$FIX/wrapper.sh" "$FIX/driver-slot.sh" 2>&1)"
check "QA fix: slot 20 (MIKROB_SUITE_SLOTS=20, above nproc) is bound writable, not just slots below nproc" \
  "$(echo "$slot_out" | grep -q 'rc=0'; echo $?)"
rm -rf "$FIX/root/store"

# --- benign real-path smoke test: the actual fleet-test.sh, through the actual (non-fixture)
# sandbox, for a flag that only prints and exits (no lock, no git mutation) -- proves the
# wrapper's own path resolution (ROOT/TEST_TREE/LOCK_FILE/CPU_SLOTS mirroring) does not crash
# before the script even starts, against the REAL fleet-test.sh. ---
path_out="$(bash "$SANDBOX" "$FLEET_TEST_SH" --path 2>&1)"
check "fleet-test.sh --path resolves through the real sandbox (no crash, non-empty path)" \
  "$([ -n "$path_out" ] && [[ "$path_out" != *"Traceback"* ]] && [[ "$path_out" != *"fleet-test-sandbox:"* ]]; echo $?)"

# QA FAIL (store-selftests-all-run.test.ts): this script never printed an aggregate summary line,
# so the generic "every store/*.selftest.sh actually runs" harness found no OK_SHAPES match and
# failed the merge gate even though every individual check above passed. Matches the
# "selftest: N passed, 0 failed" shape already used by offload-dispatch/live-tree-freshness.
echo "selftest: $((total - failed)) passed, ${failed} failed"
exit "$fail"
