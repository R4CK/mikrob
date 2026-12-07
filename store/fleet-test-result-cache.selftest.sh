#!/usr/bin/env bash
# fleet-test-result-cache.selftest.sh -- dedicated test for fleet-test.sh's sha+lockfile result
# cache (card d9fdc25c, parent dd1cd810: "a wrong cache hit = a false green gate" is the Gate line
# on the parent card, so every case here either sources the SHIPPED function body verbatim
# (fleet-test-incomplete-run.selftest.sh's own convention) or drives the real CLI's read-only
# diagnostic flags (--cache-key/--cache-dir/--cache-lookup, same "ask is free" pattern as the
# existing --lock-path/--cpu-slot-path) -- NEVER a plain invocation of fleet-test.sh, which would
# take the real machine-wide lock and could trigger a real vitest run on this shared host.
set -uo pipefail

# CYBERSEC NO-GO 43606 (F-1): marveen-land.sh exports FLEET_TEST_NO_CACHE=1 for its whole run
# (marveen-land.sh:1764, own comment: the land path must never consume the result cache), and
# FLEET_TEST_PRIORITY/FLEET_TEST_AGENT are set the same way -- neither fleet-test.sh nor the
# vitest harness scrubs any of the three before this selftest runs nested as one of its test
# files, so every real-invocation case below inherited a DETERMINISTIC cache MISS, not the rare
# L-1 drift the earlier rounds assumed (cybersec measured: 51 passed/4 failed with the var alone).
# The simulated export+unset pair below makes that regression self-testing on every run of this
# file, standalone or nested: it simulates exactly what a real land already does to this process,
# then strips it, so every real-invocation case downstream sees a clean environment regardless of
# what actually spawned this script. Revert the unset (or drop the simulated export) and the
# existing Part B/D cases below reproduce cybersec's measured failures on their own.
export FLEET_TEST_NO_CACHE=1 FLEET_TEST_PRIORITY=land FLEET_TEST_AGENT=land-pin-selftest
unset FLEET_TEST_NO_CACHE FLEET_TEST_PRIORITY FLEET_TEST_AGENT

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/fleet-test.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok()  { printf '  ok   %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  FAIL %s\n       %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# lock_probe_busy $1=lock_path; 0=busy right now, 1=free (and releases immediately if it got it).
# Non-blocking, same "ask is free" read as --lock-path/--cpu-slot-path -- never queues, never
# holds. Card b2c8666d: a real (plain) invocation of $SRC takes this EXACT lock unconditionally
# (LOCK_FILE is derived from the hardcoded $ROOT, not from any injected tree -- card 2f0c7d24
# closed that override on purpose), so if this selftest itself runs nested under a process that
# already holds it (e.g. as one file in a gate's own full-suite run), a real invocation here would
# queue behind its OWN ancestor and only escape via the external `timeout 20` below, rc=124 --
# exactly the b2c8666d symptom. Probing first lets the real-invocation cases skip-with-reason
# instead of racing their own parent's lock.
lock_probe_busy() {
  local lock_path="$1" fd
  exec {fd}>>"$lock_path" || return 1
  if flock -n "$fd"; then
    flock -u "$fd"; exec {fd}>&-
    return 1
  else
    exec {fd}>&-
    return 0
  fi
}

extract_functions() { # $1=output path, pulls every fleet_test_cache_* function body verbatim
  : > "$1"
  for fn in fleet_test_cache_lockfile_hash fleet_test_cache_key fleet_test_cache_script_identity \
            fleet_test_cache_probe_contention fleet_test_cache_store fleet_test_cache_should_check \
            fleet_test_cache_lookup; do
    sed -n "/^${fn}() {/,/^}/p" "$SRC" >> "$1"
  done
}

FUNCS="$TMP/extracted.sh"
extract_functions "$FUNCS"
# shellcheck disable=SC1090
source "$FUNCS"

# --- Part A: pure functions, sourced verbatim from the shipped file ---------------------------

# A1/A2: lockfile hash
FIX_ROOT="$TMP/fixroot"
mkdir -p "$FIX_ROOT"
printf '{"lockfileVersion":1,"name":"x"}' > "$FIX_ROOT/package-lock.json"
EXPECT_HASH="$(sha256sum "$FIX_ROOT/package-lock.json" | cut -c1-12)"
GOT_HASH="$(fleet_test_cache_lockfile_hash "$FIX_ROOT")"
[ "$GOT_HASH" = "$EXPECT_HASH" ] && ok "lockfile_hash matches a direct sha256sum of the same file" \
  || bad "lockfile_hash mismatch" "want=$EXPECT_HASH got=$GOT_HASH"

NO_LOCK_ROOT="$TMP/nolockroot"; mkdir -p "$NO_LOCK_ROOT"
[ "$(fleet_test_cache_lockfile_hash "$NO_LOCK_ROOT")" = "nolockfile" ] \
  && ok "missing lockfile -> the literal 'nolockfile' marker, not a crash" \
  || bad "missing-lockfile case" "got '$(fleet_test_cache_lockfile_hash "$NO_LOCK_ROOT")'"

# A3: key composition and sensitivity to BOTH dimensions independently
SHA_A="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
SHA_B="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
KEY_A="$(fleet_test_cache_key "$SHA_A" "$FIX_ROOT")"
[ "$KEY_A" = "${SHA_A}-${EXPECT_HASH}" ] && ok "cache_key is <sha>-<lockfile-hash>, verbatim" \
  || bad "cache_key format" "got '$KEY_A'"
KEY_B_SAME_ROOT="$(fleet_test_cache_key "$SHA_B" "$FIX_ROOT")"
[ "$KEY_A" != "$KEY_B_SAME_ROOT" ] && ok "a different sha, same lockfile -> a different key" \
  || bad "sha must distinguish keys" "both were '$KEY_A'"
printf '{"lockfileVersion":1,"name":"x","dep":"bumped"}' > "$FIX_ROOT/package-lock.json"
KEY_A_BUMPED="$(fleet_test_cache_key "$SHA_A" "$FIX_ROOT")"
[ "$KEY_A" != "$KEY_A_BUMPED" ] && ok "same sha, a bumped lockfile -> a different key (the whole point: dependency drift without a new commit must miss)" \
  || bad "lockfile change must distinguish keys" "both were '$KEY_A'"

# A4/A5: store() honours the clean flag -- the ONE thing a wrong default here turns into a false
# green gate, so this is checked both ways, not just the happy path.
STORE_LOG="$TMP/store-src.log"
printf 'RUN  v2.1.9\n Test Files  814 passed (814)\n' > "$STORE_LOG"
SHA_FIX="cccccccccccccccccccccccccccccccccccccccc"
LFH_FIX="deadbeef1234"
SID_FIX="scriptid5678"
NOTCLEAN_DIR="$TMP/cache-notclean"
fleet_test_cache_store "$NOTCLEAN_DIR" 1 "$STORE_LOG" 1 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"   # clean=1 (nonzero) -> must NOT store
[ ! -e "$NOTCLEAN_DIR" ] && ok "store() with clean=nonzero writes NOTHING (incomplete/contended run)" \
  || bad "store() wrote despite clean=nonzero" "$(ls -la "$NOTCLEAN_DIR" 2>&1)"

CLEAN_DIR="$TMP/cache-clean"
fleet_test_cache_store "$CLEAN_DIR" 0 "$STORE_LOG" 0 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"       # clean=0, status=0 -> must store
if [ -f "$CLEAN_DIR/status" ] && [ -f "$CLEAN_DIR/log" ] && [ -f "$CLEAN_DIR/run_id" ] && [ -f "$CLEAN_DIR/stored_at" ] \
   && [ -f "$CLEAN_DIR/target_sha" ] && [ -f "$CLEAN_DIR/lockfile_hash" ] && [ -f "$CLEAN_DIR/script_id" ]; then
  ok "store() with clean=0, status=0 writes all seven files (incl. the F-1/F-2 integrity fields)"
  [ "$(cat "$CLEAN_DIR/status")" = "0" ] && ok "stored status matches the input" \
    || bad "stored status" "got '$(cat "$CLEAN_DIR/status")'"
  [ "$(cat "$CLEAN_DIR/target_sha")" = "$SHA_FIX" ] && ok "stored target_sha matches the input" \
    || bad "stored target_sha" "got '$(cat "$CLEAN_DIR/target_sha")'"
  [ "$(cat "$CLEAN_DIR/lockfile_hash")" = "$LFH_FIX" ] && ok "stored lockfile_hash matches the input" \
    || bad "stored lockfile_hash" "got '$(cat "$CLEAN_DIR/lockfile_hash")'"
  [ "$(cat "$CLEAN_DIR/script_id")" = "$SID_FIX" ] && ok "stored script_id matches the input" \
    || bad "stored script_id" "got '$(cat "$CLEAN_DIR/script_id")'"
  diff -q "$STORE_LOG" "$CLEAN_DIR/log" >/dev/null 2>&1 && ok "stored log is byte-identical to the source log" \
    || bad "stored log mismatch" "diff: $(diff "$STORE_LOG" "$CLEAN_DIR/log" 2>&1)"
  DIR_PERM="$(stat -c %a "$CLEAN_DIR" 2>/dev/null)"
  [ "$DIR_PERM" = "700" ] && ok "F-1 fix: the stored entry directory is 0700, not world/group readable" \
    || bad "entry directory permissions" "got $DIR_PERM, want 700"
  FILE_PERM="$(stat -c %a "$CLEAN_DIR/status" 2>/dev/null)"
  [ "$FILE_PERM" = "600" ] && ok "F-1 fix: a stored entry file is 0600, not world/group readable" \
    || bad "entry file permissions" "got $FILE_PERM, want 600"
else
  bad "store() with clean=0, status=0 did not write the expected files" "$(ls -la "$CLEAN_DIR" 2>&1)"
fi

# F-5 fix: a legitimately-COMPLETE but RED run (clean=0, i.e. not incomplete/contended, but the
# suite actually failed) must NEVER be stored -- cybersec measured status=1 being reused
# (a load flake or a fixable environment red served to every caller until the lockfile changed).
RED_DIR="$TMP/cache-red"
fleet_test_cache_store "$RED_DIR" 1 "$STORE_LOG" 0 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"
RED_STORE_RC=$?
[ ! -e "$RED_DIR" ] && ok "F-5 fix: store() with clean=0 but status=1 (a real, complete red) writes NOTHING" \
  || bad "F-5: a red run was stored" "$(ls -la "$RED_DIR" 2>&1)"

# N-4 fix (cybersec NO-GO 42245): store() must return NON-ZERO when it refuses to write, so the
# caller's `cmd && echo "stored..."` never prints that message for a run that was never written.
# Returning 0 on a refused store (the pre-fix behaviour) made every red run claim to have stored
# itself while nothing was on disk.
[ "$RED_STORE_RC" -ne 0 ] && ok "N-4 fix: store() returns non-zero when it refuses a non-clean status, so the caller cannot print a false 'stored' message" \
  || bad "N-4: store() returned 0 (success) despite refusing to write" "rc=$RED_STORE_RC"
NOTCLEAN_RC_DIR="$TMP/cache-notclean-rc"
fleet_test_cache_store "$NOTCLEAN_RC_DIR" 1 "$STORE_LOG" 1 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"
NOTCLEAN_RC=$?
[ "$NOTCLEAN_RC" -ne 0 ] && ok "N-4 fix: store() also returns non-zero when clean is nonzero (incomplete/contended)" \
  || bad "N-4: store() returned 0 (success) despite clean being nonzero" "rc=$NOTCLEAN_RC"

# MUTATION (F-5): remove the status=0 guard -- a red run must start being stored again, proving
# the guard above is load-bearing and not just a comment.
MUTANT_F5_SRC="$(sed -n '/^fleet_test_cache_store() {/,/^}/p' "$SRC" | sed '/\[ "\$status" = "0" \] || return 1/d')"
( unset -f fleet_test_cache_store 2>/dev/null; eval "$MUTANT_F5_SRC"
  MUTANT_F5_DIR="$TMP/cache-mutant-f5"
  fleet_test_cache_store "$MUTANT_F5_DIR" 1 "$STORE_LOG" 0 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"
  [ -e "$MUTANT_F5_DIR/status" ] && echo MUTANT_STORED=yes || echo MUTANT_STORED=no
) > "$TMP/mutant-f5.out"
case "$(cat "$TMP/mutant-f5.out")" in
  MUTANT_STORED=yes) ok "MUTATION: removing the status==0 guard DOES store a red run, proving the F-5 fix is load-bearing" ;;
  *) bad "MUTATION: removing the status==0 guard did not change the outcome -- the F-5 fix is vacuous" "$(cat "$TMP/mutant-f5.out")" ;;
esac

# MUTATION (store): flip the clean guard so it ALWAYS stores regardless of $4 -- the exact class
# of bug that would make a killed run's garbage become "the" cached result for its sha.
MUTANT_STORE_SRC="$(sed -n '/^fleet_test_cache_store() {/,/^}/p' "$SRC" | sed "s/\[ \"\$clean\" -ne 0 \] && return 1/: # mutant: guard removed/")"
( unset -f fleet_test_cache_store 2>/dev/null; eval "$MUTANT_STORE_SRC"
  MUTANT_DIR="$TMP/cache-mutant"
  fleet_test_cache_store "$MUTANT_DIR" 0 "$STORE_LOG" 1 "$SHA_FIX" "$LFH_FIX" "$SID_FIX"
  [ -e "$MUTANT_DIR/status" ] && echo MUTANT_STORED=yes || echo MUTANT_STORED=no
) > "$TMP/mutant-store.out"
case "$(cat "$TMP/mutant-store.out")" in
  MUTANT_STORED=yes) ok "MUTATION: removing the clean guard DOES store a not-clean run, proving A4 above is load-bearing" ;;
  *) bad "MUTATION: removing the clean guard did not change the outcome -- A4 is vacuous" "$(cat "$TMP/mutant-store.out")" ;;
esac

# A6: lookup() MISS vs HIT, and the HIT fields match what store() actually wrote
LOOKUP_MISS_DIR="$TMP/never-stored"
[ "$(fleet_test_cache_lookup "$LOOKUP_MISS_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")" = "MISS" ] \
  && ok "lookup() on a never-stored dir reports MISS" \
  || bad "lookup MISS case" "got '$(fleet_test_cache_lookup "$LOOKUP_MISS_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")'"

LOOKUP_HIT="$(fleet_test_cache_lookup "$CLEAN_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")"
case "$LOOKUP_HIT" in
  "HIT 0 "*) ok "lookup() on a stored clean entry reports HIT with the stored status, when ALL THREE integrity fields match" ;;
  *) bad "lookup HIT case" "got '$LOOKUP_HIT'" ;;
esac

# F-1/F-2 fix: a stored entry is a HIT ONLY when the expected sha/lockfile_hash/script_id match
# what is recorded inside it -- this is what makes "the same entry copied verbatim to another
# sha's key name" (cybersec's exact measured attack) a MISS now, one dimension at a time.
[ "$(fleet_test_cache_lookup "$CLEAN_DIR" "WRONG-SHA-NOT-$SHA_FIX" "$LFH_FIX" "$SID_FIX")" = "MISS" ] \
  && ok "F-1/F-2 fix: a target_sha mismatch -> MISS, even with every file physically present" \
  || bad "target_sha mismatch did not MISS" "$(fleet_test_cache_lookup "$CLEAN_DIR" "WRONG-SHA-NOT-$SHA_FIX" "$LFH_FIX" "$SID_FIX")"
[ "$(fleet_test_cache_lookup "$CLEAN_DIR" "$SHA_FIX" "wronglockfilehash" "$SID_FIX")" = "MISS" ] \
  && ok "F-1/F-2 fix: a lockfile_hash mismatch -> MISS" \
  || bad "lockfile_hash mismatch did not MISS" "$(fleet_test_cache_lookup "$CLEAN_DIR" "$SHA_FIX" "wronglockfilehash" "$SID_FIX")"
[ "$(fleet_test_cache_lookup "$CLEAN_DIR" "$SHA_FIX" "$LFH_FIX" "wrongscriptid")" = "MISS" ] \
  && ok "F-1/F-2 fix: a script_id mismatch -> MISS (a different fleet-test.sh body can never HIT this entry)" \
  || bad "script_id mismatch did not MISS" "$(fleet_test_cache_lookup "$CLEAN_DIR" "$SHA_FIX" "$LFH_FIX" "wrongscriptid")"

# MUTATION (F-1/F-2): drop the target_sha comparison from lookup() -- a mismatched sha must start
# HITting again, proving the comparison above is load-bearing and not just present as dead code.
MUTANT_INTEGRITY_SRC="$(sed -n '/^fleet_test_cache_lookup() {/,/^}/p' "$SRC" | sed '/\[ "\$(cat "\$dir\/target_sha")" = "\$expected_sha" \]/d')"
( unset -f fleet_test_cache_lookup 2>/dev/null; eval "$MUTANT_INTEGRITY_SRC"
  fleet_test_cache_lookup "$CLEAN_DIR" "WRONG-SHA-NOT-$SHA_FIX" "$LFH_FIX" "$SID_FIX"
) > "$TMP/mutant-integrity.out" 2>&1
case "$(cat "$TMP/mutant-integrity.out")" in
  "HIT"*) ok "MUTATION: removing the target_sha check makes a mismatched-sha lookup HIT again, proving the F-1/F-2 check is load-bearing" ;;
  *) bad "MUTATION: removing the target_sha check did not change the outcome -- vacuous" "$(cat "$TMP/mutant-integrity.out")" ;;
esac

# F-1 fix: reject a SYMLINK standing in for any of the required files, even if it resolves to a
# byte-identical real file elsewhere -- "present" must mean "a real file actually written here".
SYMLINK_DIR="$TMP/cache-symlink"
mkdir -p "$SYMLINK_DIR"
for f in status log run_id stored_at target_sha lockfile_hash script_id; do
  cp "$CLEAN_DIR/$f" "$SYMLINK_DIR/$f" 2>/dev/null || true
done
rm -f "$SYMLINK_DIR/status"
ln -s "$CLEAN_DIR/status" "$SYMLINK_DIR/status"
[ "$(fleet_test_cache_lookup "$SYMLINK_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")" = "MISS" ] \
  && ok "F-1 fix: a symlinked status file (even pointing at a byte-identical real entry) -> MISS" \
  || bad "symlinked status file did not MISS" "$(fleet_test_cache_lookup "$SYMLINK_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")"

# F-4(f): a PARTIAL entry (only a status file, the exact case QA2/CYBERSEC's mutant survived)
# must MISS, not HIT on whatever subset happens to be present.
PARTIAL_DIR="$TMP/cache-partial"
mkdir -p "$PARTIAL_DIR"
echo 0 > "$PARTIAL_DIR/status"
[ "$(fleet_test_cache_lookup "$PARTIAL_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")" = "MISS" ] \
  && ok "F-4(f) fix: an entry with only a status file (no log/run_id/stored_at/integrity fields) -> MISS" \
  || bad "partial entry did not MISS" "$(fleet_test_cache_lookup "$PARTIAL_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX")"

# F-6 fix: malformed status must fail CLOSED (a plain MISS), never fall through into a different
# code path. Cybersec's exact probes: "" (shifted run_id), "256", "-1", "abc", "0 1" (multi-value).
for bad_status in "" "256" "-1" "abc" "0 1" "999"; do
  MALFORMED_DIR="$TMP/cache-malformed-$(echo -n "$bad_status" | md5sum | cut -c1-8)"
  mkdir -p "$MALFORMED_DIR"
  printf '%s' "$bad_status" > "$MALFORMED_DIR/status"
  for f in log run_id stored_at target_sha lockfile_hash script_id; do echo x > "$MALFORMED_DIR/$f"; done
  echo "$SHA_FIX" > "$MALFORMED_DIR/target_sha"
  echo "$LFH_FIX" > "$MALFORMED_DIR/lockfile_hash"
  echo "$SID_FIX" > "$MALFORMED_DIR/script_id"
  RESULT="$(fleet_test_cache_lookup "$MALFORMED_DIR" "$SHA_FIX" "$LFH_FIX" "$SID_FIX" 2>&1)"
  [ "$RESULT" = "MISS" ] && ok "F-6 fix: status='$bad_status' -> plain MISS, not a fallthrough" \
    || bad "F-6: status='$bad_status' did not MISS cleanly" "got '$RESULT'"
done

# A7: should_check -- the FLEET_TEST_NO_CACHE bypass and the full-run-only scope, both directions,
# WITHOUT ever letting the real CLI proceed past the point where it would take a real lock.
if fleet_test_cache_should_check 0 0; then ok "should_check: full run, no override -> consult the cache"
else bad "should_check" "full run + no override should have said yes"; fi
if ! fleet_test_cache_should_check 0 1; then ok "should_check: FLEET_TEST_NO_CACHE=1 -> never consult the cache"
else bad "should_check" "FLEET_TEST_NO_CACHE=1 should have said no"; fi
if ! fleet_test_cache_should_check 2 0; then ok "should_check: a scoped run (ARGS present) -> never consult the cache"
else bad "should_check" "a scoped run should have said no"; fi

# A8/A9: contention probe -- CPU_SLOTS=1 (only our own slot exists) is trivially clear; a second
# slot genuinely held by ANOTHER process must be detected, and release of that slot clears it.
PROBE_PREFIX="$TMP/cpu-slot"
if fleet_test_cache_probe_contention "$PROBE_PREFIX" 1 1; then
  ok "probe_contention: CPU_SLOTS=1, my own slot excluded -> clear (nothing else to check)"
else
  bad "probe_contention (1-slot case)" "expected clear"
fi

: >>"${PROBE_PREFIX}-2.lock"
# Hold slot 2 from a SEPARATE process (a genuine, different open file description) for the
# duration of the probe below -- same-process re-opening of an already-held fd is a known flock
# false-positive the function's own header warns about, so the holder here must be a real
# subprocess, not another fd in this shell.
( exec 9>>"${PROBE_PREFIX}-2.lock"; flock 9; sleep 2 ) &
HOLDER_PID=$!
sleep 0.3
if ! fleet_test_cache_probe_contention "$PROBE_PREFIX" 2 1; then
  ok "probe_contention: slot 2 genuinely held by another process -> contended, detected"
else
  bad "probe_contention (contended case)" "expected contended while a holder process has slot 2 locked"
fi
wait "$HOLDER_PID" 2>/dev/null
if fleet_test_cache_probe_contention "$PROBE_PREFIX" 2 1; then
  ok "probe_contention: after the holder releases slot 2 -> clear again"
else
  bad "probe_contention (post-release case)" "expected clear once the holder exited"
fi

# --- Part B: the real CLI's own diagnostic flags -- read-only against the REAL $ROOT, exactly
#     like the pre-existing --lock-path/--cpu-slot-path (never a plain invocation; see header). ---

HEAD_SHA="$(git -C /home/neon/marveen rev-parse HEAD 2>/dev/null)"
if [ -z "$HEAD_SHA" ]; then
  echo "  ok   Part B SKIPPED: could not resolve /home/neon/marveen HEAD (not a git repo on this host?)"
else
  # Card b2c8666d root cause (MikroB 29412, lock-log evidence): with no --ref, the real CLI
  # re-resolves TARGET from /home/neon/marveen's LIVE HEAD at the moment EACH call below runs, not
  # at the moment HEAD_SHA was captured above. Another agent's concurrent checkout/land on that
  # shared tree between two calls flips TARGET, so the cache key this test pre-populates (for
  # HEAD_SHA) no longer matches the key a later call computes for itself -- a false MISS, not a
  # real cache miss. Pinning --ref "$HEAD_SHA" on every call below makes TARGET the fixed value we
  # already captured, immune to concurrent HEAD movement on the shared tree.
  CLI_KEY="$("$SRC" --ref "$HEAD_SHA" --cache-key 2>/dev/null)"
  EXPECT_CLI_KEY="$(fleet_test_cache_key "$HEAD_SHA" /home/neon/marveen)"
  [ "$CLI_KEY" = "$EXPECT_CLI_KEY" ] && ok "--cache-key (pinned --ref) matches the pure function computed the same way" \
    || bad "--cache-key mismatch" "want=$EXPECT_CLI_KEY got=$CLI_KEY"

  SCRATCH_CACHE_ROOT="$TMP/scratch-cache-root"
  CLI_DIR="$(FLEET_TEST_CACHE_ROOT="$SCRATCH_CACHE_ROOT" "$SRC" --ref "$HEAD_SHA" --cache-dir 2>/dev/null)"
  [ "$CLI_DIR" = "${SCRATCH_CACHE_ROOT}/${CLI_KEY}" ] && ok "--cache-dir honours FLEET_TEST_CACHE_ROOT and matches --cache-key" \
    || bad "--cache-dir mismatch" "want=${SCRATCH_CACHE_ROOT}/${CLI_KEY} got=$CLI_DIR"

  CLI_LOOKUP_MISS="$(FLEET_TEST_CACHE_ROOT="$SCRATCH_CACHE_ROOT" "$SRC" --ref "$HEAD_SHA" --cache-lookup 2>/dev/null)"
  [ "$CLI_LOOKUP_MISS" = "MISS" ] && ok "--cache-lookup on an empty scratch cache root reports MISS" \
    || bad "--cache-lookup (empty) mismatch" "got '$CLI_LOOKUP_MISS'"

  # Pre-populate the scratch cache for the PINNED HEAD_SHA key via the extracted store()
  # function directly -- no real vitest run, no real lock, never touching the live cache root.
  # Integrity fields must match what the REAL CLI will compute (pinned sha, real lockfile hash,
  # real sha256 of fleet-test.sh itself) or this HIT would legitimately MISS under the F-1/F-2 fix.
  PREPOP_LOG="$TMP/prepop.log"
  printf 'RUN  v2.1.9\n Test Files  814 passed (814)\n' > "$PREPOP_LOG"
  REAL_LOCKFILE_HASH="$(fleet_test_cache_lockfile_hash /home/neon/marveen)"
  REAL_SCRIPT_ID="$(fleet_test_cache_script_identity "$SRC")"
  fleet_test_cache_store "$CLI_DIR" 0 "$PREPOP_LOG" 0 "$HEAD_SHA" "$REAL_LOCKFILE_HASH" "$REAL_SCRIPT_ID"

  CLI_LOOKUP_HIT="$(FLEET_TEST_CACHE_ROOT="$SCRATCH_CACHE_ROOT" "$SRC" --ref "$HEAD_SHA" --cache-lookup 2>/dev/null)"
  case "$CLI_LOOKUP_HIT" in
    "HIT 0 "*) ok "--cache-lookup reports HIT once the exact same key is pre-populated in the scratch root" ;;
    *) bad "--cache-lookup (populated) mismatch" "got '$CLI_LOOKUP_HIT'" ;;
  esac

  # CYBERSEC NO-GO 43595 (F-1): a true cache HIT exits BEFORE the CPU-slot wait and the tree flock
  # (fleet-test.sh:936's own comment: "a cache hit needs neither"), so gating this real-invocation
  # case behind a lock_probe_busy skip protected nothing -- it only deleted the only run of this
  # property that ever happens nested under a land/gate (where the lock is routinely held by the
  # ancestor process). Run it UNCONDITIONALLY. The only remaining risk is L-1 (the live host's
  # lockfile hash drifting between pre-populate and call, a genuine rare MISS, measured live on a
  # real land: card b2c8666d's OWN first attempt at this fix fell into exactly this on the merge
  # result's tree): a MISS falls through to the CPU-slot wait FIRST, then the tree lock -- bound
  # BOTH quickly (never silently; only fleet-test.sh's own explicit die(3) messages count as SKIP):
  #   - MIKROB_SUITE_POLL_S=1: the CPU-slot loop checks its own timeout before each sleep, so a
  #     default 20s poll interval means the FIRST sleep is unconditional and outruns `timeout 20`
  #     before the bound is ever consulted; this must come down too, not just the bound itself.
  #   - MIKROB_SUITE_WAIT_MAX_S=2: bounds the CPU-slot wait itself (CPU_WAIT_MAX_S, default 7200s).
  #   - FLEET_TEST_LOCK_WAIT=2: bounds the tree-lock wait (LOCK_WAIT_SECONDS) for the same reason.
  BOUND_ENV=(FLEET_TEST_LOCK_WAIT=2 MIKROB_SUITE_WAIT_MAX_S=2 MIKROB_SUITE_POLL_S=1)
  PART_B_HIT_SKIPPED=0
  PART_B_F4E_SKIPPED=0
  START_S="$(date +%s)"
  REAL_OUT="$(FLEET_TEST_CACHE_ROOT="$SCRATCH_CACHE_ROOT" env "${BOUND_ENV[@]}" timeout 20 "$SRC" --ref "$HEAD_SHA" 2>&1)"
  REAL_RC=$?
  ELAPSED_S=$(( $(date +%s) - START_S ))
  case "$REAL_OUT" in
    *"waiting for the fleet suite lock"*|*"no shared CPU slot after"*)
      PART_B_HIT_SKIPPED=1
      ok "real-invocation (cache-HIT) case SKIPPED: hit fleet-test.sh's own explicit lock/CPU-slot-wait-timeout message (rc=$REAL_RC) -- means this call took a genuine MISS (L-1) and queued; not inferred from a probe"
      ;;
    *"CACHED RESULT, not gate evidence"*)
      ok "a real (no-flag) invocation hits the pre-populated cache and prints the reuse marker"
      case "$REAL_OUT" in
        *"Test Files  814 passed (814)"*) ok "the real invocation's stdout includes the STORED log content, not a fresh run's" ;;
        *) bad "stored log content missing from real invocation output" "${REAL_OUT:0:300}" ;;
      esac
      [ "$REAL_RC" -eq 0 ] && ok "the real invocation exits with the STORED status (0), not something else" \
        || bad "real invocation exit code" "got $REAL_RC, expected 0"
      if [ "$ELAPSED_S" -le 10 ]; then
        ok "the real invocation finished in ${ELAPSED_S}s -- far too fast to have run a real build+suite (proves it never reached that code)"
      else
        bad "real invocation took ${ELAPSED_S}s" "a true cache hit should be near-instant; this suggests it fell through to a real run"
      fi
      ;;
    *)
      bad "real invocation neither showed the reuse marker nor hit the explicit lock-wait-timeout" "rc=$REAL_RC elapsed=${ELAPSED_S}s out[0:300]='${REAL_OUT:0:300}'"
      ;;
  esac

  # F-4(e): a stored RED status must make the real CLI exit with THAT status, not hardcode exit 0
  # on any HIT. store() itself now refuses to write a non-zero status (F-5 fix), so a scratch
  # entry is written directly here -- this isolates the LOOKUP+exit WIRING from the store-side
  # policy, proving the propagation itself is real and not just untested dead code.
  RED_SCRATCH_ROOT="$TMP/scratch-cache-root-red"
  RED_CLI_DIR="$(FLEET_TEST_CACHE_ROOT="$RED_SCRATCH_ROOT" "$SRC" --ref "$HEAD_SHA" --cache-dir 2>/dev/null)"
  mkdir -p "$RED_CLI_DIR"
  printf 'RUN  v2.1.9\n Test Files  1 failed | 813 passed (814)\n' > "$RED_CLI_DIR/log"
  echo 1 > "$RED_CLI_DIR/status"
  date +%s > "$RED_CLI_DIR/stored_at"
  echo "${RANDOM}${RANDOM}" > "$RED_CLI_DIR/run_id"
  echo "$HEAD_SHA" > "$RED_CLI_DIR/target_sha"
  echo "$REAL_LOCKFILE_HASH" > "$RED_CLI_DIR/lockfile_hash"
  echo "$REAL_SCRIPT_ID" > "$RED_CLI_DIR/script_id"
  chmod 0700 "$RED_CLI_DIR" 2>/dev/null; chmod 0600 "$RED_CLI_DIR"/* 2>/dev/null
  # Same reasoning and same bounds as the cache-HIT case above (CYBERSEC NO-GO 43595 F-1): run
  # unconditionally, accept ONLY an explicit die(3) message as a SKIP.
  RED_OUT="$(FLEET_TEST_CACHE_ROOT="$RED_SCRATCH_ROOT" env "${BOUND_ENV[@]}" timeout 20 "$SRC" --ref "$HEAD_SHA" 2>&1)"
  RED_RC=$?
  case "$RED_OUT" in
    *"waiting for the fleet suite lock"*|*"no shared CPU slot after"*)
      PART_B_F4E_SKIPPED=1
      ok "F-4(e) real-invocation case SKIPPED: hit fleet-test.sh's own explicit lock/CPU-slot-wait-timeout message (rc=$RED_RC), not inferred from a probe"
      ;;
    *)
      [ "$RED_RC" -eq 1 ] && ok "F-4(e) fix: a stored status=1 entry makes the real CLI exit 1, not hardcode 0 on a HIT" \
        || bad "F-4(e): stored-red exit code" "got rc=$RED_RC, want 1; out[0:200]='${RED_OUT:0:200}'"
      ;;
  esac

  # CYBERSEC NO-GO 43606 (F-1, item 3): a double SKIP here must not pass silently. Both
  # real-invocation HIT cases skipping (CPU-slot/lock contention) means mutant H (HIT never
  # taken) could hide behind the SKIP in THIS part -- Part D below is the load-bearing pin for
  # that property, but a silent double-SKIP here must still be visible, not a quiet "ok" x2.
  if [ "$PART_B_HIT_SKIPPED" -eq 1 ] && [ "$PART_B_F4E_SKIPPED" -eq 1 ]; then
    bad "Part B: both real-invocation HIT cases SKIPPED (CPU-slot/lock contention)" "mutant H (HIT never taken) could hide behind this double SKIP; Part D below is relied on to still catch it, but this must not go silently 'ok' twice in a row -- re-run when the host is less contended"
  else
    ok "Part B: at least one real-invocation HIT case actually ran (not a double SKIP), so a HIT-never-taken regression cannot hide entirely behind CPU-slot/lock contention in this part"
  fi

  # FLEET_TEST_NO_CACHE=1's bypass is NOT re-tested via a real invocation here: letting it fall
  # through past the cache reaches the real tree lock / checkout / vitest, which this selftest
  # must never trigger on a shared host (see the file header). The behavioral claim is already
  # proven directly and safely in A7 above (pure fleet_test_cache_should_check): that function is
  # the ONLY thing standing between the main code path and a fresh run, and it already asserts
  # FLEET_TEST_NO_CACHE=1 flips it to "skip the cache" in both directions.
  ok "FLEET_TEST_NO_CACHE bypass is proven directly in A7 (pure fleet_test_cache_should_check) -- no real invocation needed, see that function's own comment on why a real fallthrough is never safe to exercise here"
fi

# --- Part C: regression -- lock_probe_busy must correctly detect contention and the
#     real-invocation cases above must actually SKIP (not queue/timeout) when it does. Uses a
#     DISPOSABLE fixture lock file via LOCK_PROBE_PATH_OVERRIDE, never the real global fleet lock
#     ("never bypass fleet-test.sh's lock on the shared tree" -- holding the real one, even
#     briefly, is exactly the shared-host disruption this selftest exists to avoid; see header). ---

FIXTURE_LOCK="$TMP/fixture-fleet-test.lock"
: >>"$FIXTURE_LOCK"
if lock_probe_busy "$FIXTURE_LOCK"; then
  bad "lock_probe_busy (baseline)" "expected free on a fresh, unheld fixture lock"
else
  ok "lock_probe_busy: a fresh, unheld fixture lock reports free"
fi

( exec 9>>"$FIXTURE_LOCK"; flock 9; sleep 2 ) &
LOCK_HOLDER_PID=$!
sleep 0.3
if lock_probe_busy "$FIXTURE_LOCK"; then
  ok "lock_probe_busy: a fixture lock genuinely held by another process -> busy, detected"
else
  bad "lock_probe_busy (contended case)" "expected busy while a holder process holds the fixture lock"
fi

# CYBERSEC NO-GO 43595 (F-2): the previous version's "else" branch here invoked the REAL "$SRC"
# against the REAL /home/neon/marveen (no FLEET_TEST_CACHE_ROOT, no fixture lock) whenever the probe
# FAILED to detect the held fixture lock -- i.e. exactly the failure case touched the real global
# lock/cache/tickets as a side effect of a test regressing. A probe-correctness regression must
# never cause THAT; it must just fail the assertion. So: call `bad`, never invoke "$SRC".
START_NESTED_S="$(date +%s)"
if lock_probe_busy "$FIXTURE_LOCK"; then
  NESTED_DETECTED=1
else
  NESTED_DETECTED=0
fi
ELAPSED_NESTED_S=$(( $(date +%s) - START_NESTED_S ))
if [ "$NESTED_DETECTED" -eq 1 ] && [ "$ELAPSED_NESTED_S" -le 2 ]; then
  ok "nested-under-a-holder regression: lock_probe_busy detects the held fixture lock in ${ELAPSED_NESTED_S}s, the probe a real-invocation guard would use to avoid queueing"
else
  bad "nested-under-a-holder regression" "NESTED_DETECTED=$NESTED_DETECTED elapsed=${ELAPSED_NESTED_S}s -- the probe failed to detect the held fixture lock (did NOT invoke \$SRC, to avoid touching the real lock/cache/tickets on a probe regression)"
fi

wait "$LOCK_HOLDER_PID" 2>/dev/null
if lock_probe_busy "$FIXTURE_LOCK"; then
  bad "lock_probe_busy (post-release case)" "expected free once the holder exited"
else
  ok "lock_probe_busy: after the holder releases the fixture lock -> free again"
fi

# --- Part D: regression -- CYBERSEC NO-GO 43595 F-1's exact ask, "pin it": the HIT-path
#     status-propagation wiring (F-4(e)'s property) must go RED on a cache-replay mutant REGARDLESS
#     of fleet-lock contention, because a true HIT never reaches the lock (fleet-test.sh:936's own
#     comment) -- the prior round's skip-guard made this untestable exactly where every land/gate
#     nests this selftest, under a held lock. Runs the REAL top-level script, but a throwaway COPY
#     with ROOT retargeted to a disposable scratch git repo, and (for the "held" half) a disposable
#     SCRATCH lock file -- never /home/neon/marveen, never the real lock/cache/tickets.

SCRATCH_ROOT_DIR="$TMP/scratch-root-repo"
mkdir -p "$SCRATCH_ROOT_DIR"
git -C "$SCRATCH_ROOT_DIR" init -q
git -C "$SCRATCH_ROOT_DIR" -c user.email=t@t.test -c user.name=t commit -q -m init --allow-empty
SCRATCH_SHA="$(git -C "$SCRATCH_ROOT_DIR" rev-parse HEAD)"

# fleet-test.sh sources two siblings by its OWN directory (BASH_SOURCE[0]'s dirname), not by
# $ROOT: env-compat-lib.sh and kanban-comment-lib.sh. A bare copy of fleet-test.sh into $TMP
# cannot find either -- measured live on the real land (land-b2c8666d log): "No such file or
# directory" on env-compat-lib.sh, which is why every Part D case came back rc=124, not the
# intended mutant-vs-good split. Copy both siblings alongside the scratch script copies.
cp "$HERE/env-compat-lib.sh" "$HERE/kanban-comment-lib.sh" "$TMP/"

make_scratch_src() { # $1=output path $2=0 unmutated | 1 mutant A (hardcode exit 0 on every HIT)
  sed "s#^ROOT=\"/home/neon/marveen\"\$#ROOT=\"$SCRATCH_ROOT_DIR\"#" "$SRC" > "$1"
  if [ "$2" -eq 1 ]; then
    sed -i 's/exit "\$cached_status"/exit 0/' "$1"
  fi
  chmod +x "$1"
}
SRC_SCRATCH_GOOD="$TMP/fleet-test-scratch-good.sh"
SRC_SCRATCH_MUTANT="$TMP/fleet-test-scratch-mutantA.sh"
make_scratch_src "$SRC_SCRATCH_GOOD" 0
make_scratch_src "$SRC_SCRATCH_MUTANT" 1
if grep -q "ROOT=\"$SCRATCH_ROOT_DIR\"" "$SRC_SCRATCH_GOOD"; then
  ok "Part D setup: ROOT retarget onto the scratch repo took effect in the scratch copy"
else
  bad "Part D setup" "ROOT= retarget sed did not match -- fleet-test.sh's ROOT= line shape may have changed"
fi

scratch_red_cache_dir() { # $1=script (for script_id) $2=cache_root -> writes a manual RED entry
  local script="$1" cache_root="$2" lfh sid key dir      # store() itself refuses status!=0 by
  lfh="$(fleet_test_cache_lockfile_hash "$SCRATCH_ROOT_DIR")"  # design (F-5) -- same reason Part B's
  sid="$(fleet_test_cache_script_identity "$script")"          # F-4(e) writes the RED entry by hand
  key="$(fleet_test_cache_key "$SCRATCH_SHA" "$SCRATCH_ROOT_DIR")"
  dir="${cache_root}/${key}"
  mkdir -p "$dir"
  printf 'RUN  v2.1.9\n Test Files  1 failed | 813 passed (814)\n' > "$dir/log"
  echo 1 > "$dir/status"
  date +%s > "$dir/stored_at"
  echo "${RANDOM}${RANDOM}" > "$dir/run_id"
  echo "$SCRATCH_SHA" > "$dir/target_sha"
  echo "$lfh" > "$dir/lockfile_hash"
  echo "$sid" > "$dir/script_id"
  chmod 0700 "$dir" 2>/dev/null; chmod 0600 "$dir"/* 2>/dev/null
}

# CYBERSEC NO-GO 43606 (L-3, carried from 43600): the scratch CPU-slot prefix, so Part D's "held"
# case can hold 3 SCRATCH slots (the real land condition) without ever touching the real global
# CPU-slot files -- previously this fell through to the real default prefix, so a Part D run under
# a genuinely busy real tree was contending on a live resource it never declared.
SCRATCH_CPU_LOCK_PREFIX="$TMP/scratch-cpu-slot"

run_scratch_cli() { # $1=script $2=cache_root -> prints "RC=<n> OUT=<first 200 chars>"
  local script="$1" cache_root="$2" out rc
  # Every call here pre-populates its own exact cache key first (scratch_red_cache_dir), so this
  # should always be a HIT -- these bounds are a defensive fast-fail, not an expected path, same
  # vars as Part B's BOUND_ENV above. MIKROB_SUITE_LOCK_PREFIX/SLOTS point CPU-slot acquisition at
  # the scratch prefix above, never the real global one.
  out="$(FLEET_TEST_CACHE_ROOT="$cache_root" env FLEET_TEST_LOCK_WAIT=2 MIKROB_SUITE_WAIT_MAX_S=2 MIKROB_SUITE_POLL_S=1 MIKROB_SUITE_LOCK_PREFIX="$SCRATCH_CPU_LOCK_PREFIX" MIKROB_SUITE_SLOTS=3 timeout 20 "$script" --ref "$SCRATCH_SHA" 2>&1)"
  rc=$?
  printf 'RC=%s OUT=%s' "$rc" "${out:0:200}"
}

# D1/D2: lock FREE.
CACHE_ROOT_D_FREE_GOOD="$TMP/scratch-cache-d-free-good"
scratch_red_cache_dir "$SRC_SCRATCH_GOOD" "$CACHE_ROOT_D_FREE_GOOD"
D_FREE_GOOD="$(run_scratch_cli "$SRC_SCRATCH_GOOD" "$CACHE_ROOT_D_FREE_GOOD")"
case "$D_FREE_GOOD" in
  "RC=1 "*) ok "Part D (lock free): the unmutated scratch script propagates a stored red status (rc=1)" ;;
  *) bad "Part D (lock free, unmutated)" "$D_FREE_GOOD" ;;
esac

CACHE_ROOT_D_FREE_MUTANT="$TMP/scratch-cache-d-free-mutant"
scratch_red_cache_dir "$SRC_SCRATCH_MUTANT" "$CACHE_ROOT_D_FREE_MUTANT"
D_FREE_MUTANT="$(run_scratch_cli "$SRC_SCRATCH_MUTANT" "$CACHE_ROOT_D_FREE_MUTANT")"
case "$D_FREE_MUTANT" in
  "RC=0 "*) ok "MUTATION A (lock free): hardcoding exit 0 on every HIT DOES swallow a stored red status, proving Part D's assertion is load-bearing" ;;
  *) bad "MUTATION A (lock free) did not reproduce the bug -- vacuous" "$D_FREE_MUTANT" ;;
esac

# D3/D4: lock HELD BY ANOTHER PROCESS, AND all 3 scratch CPU slots held too -- on SCRATCH
# resources only, never the real /home/neon/marveen-test.lock or the real CPU-slot files. A true
# HIT exits before ever touching either, so this must behave IDENTICALLY to D1/D2 above -- this is
# the exact land condition cybersec's F-1 (43606) measured (lock held + all 3 CPU slots held +
# the inherited FLEET_TEST_NO_CACHE/PRIORITY/AGENT the top-of-file unset strips).
SCRATCH_LOCK_FILE="${SCRATCH_ROOT_DIR}-test.lock"
: >>"$SCRATCH_LOCK_FILE"
( exec 9>>"$SCRATCH_LOCK_FILE"; flock 9; sleep 3 ) &
SCRATCH_LOCK_HOLDER_PID=$!

SCRATCH_SLOT_HOLDER_PIDS=()
for slot_n in 1 2 3; do
  slot_file="${SCRATCH_CPU_LOCK_PREFIX}-${slot_n}.lock"
  : >>"$slot_file"
  ( exec 9>>"$slot_file"; flock 9; sleep 3 ) &
  SCRATCH_SLOT_HOLDER_PIDS+=("$!")
done
sleep 0.3

CACHE_ROOT_D_HELD_GOOD="$TMP/scratch-cache-d-held-good"
scratch_red_cache_dir "$SRC_SCRATCH_GOOD" "$CACHE_ROOT_D_HELD_GOOD"
D_HELD_GOOD="$(run_scratch_cli "$SRC_SCRATCH_GOOD" "$CACHE_ROOT_D_HELD_GOOD")"
case "$D_HELD_GOOD" in
  "RC=1 "*) ok "Part D (lock HELD by another process): the unmutated scratch script still propagates the stored red status (rc=1) -- a HIT never reaches the lock" ;;
  *) bad "Part D (lock held, unmutated)" "$D_HELD_GOOD" ;;
esac

CACHE_ROOT_D_HELD_MUTANT="$TMP/scratch-cache-d-held-mutant"
scratch_red_cache_dir "$SRC_SCRATCH_MUTANT" "$CACHE_ROOT_D_HELD_MUTANT"
D_HELD_MUTANT="$(run_scratch_cli "$SRC_SCRATCH_MUTANT" "$CACHE_ROOT_D_HELD_MUTANT")"
case "$D_HELD_MUTANT" in
  "RC=0 "*) ok "MUTATION A (lock HELD by another process): the hardcoded-exit-0 mutant STILL swallows the red status while the scratch lock is genuinely held -- the exact coverage cybersec's F-1 said was dark under nesting, now pinned under both lock states" ;;
  *) bad "MUTATION A (lock held) did not reproduce the bug -- vacuous" "$D_HELD_MUTANT" ;;
esac

wait "$SCRATCH_LOCK_HOLDER_PID" 2>/dev/null
for pid in "${SCRATCH_SLOT_HOLDER_PIDS[@]}"; do wait "$pid" 2>/dev/null; done

echo
if [ "$fail" -eq 0 ]; then
  echo "fleet-test-result-cache.selftest: $pass passed, 0 failed"
  exit 0
else
  echo "fleet-test-result-cache.selftest: $pass passed, $fail failed"
  exit 1
fi
