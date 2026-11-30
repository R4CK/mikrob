#!/bin/bash
# Contract tests for scripts/node-modules-integrity-guard.sh (card ddea2bb5, round 2 -- QA2 FAIL
# 40155, CYBERED NO-GO 40157, CYBERSEC NO-GO 40169, MikroB decisions 40160/40112).
# Run: bash scripts/__tests__/node-modules-integrity-guard.test.sh
#
# Builds a scratch "live node_modules" fixture and drives the real script through its NMIG_*
# test hooks -- no real node_modules touched, no real curl/agent-msg.sh call, no real update.sh
# or systemctl run.

set -u

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$INSTALL_DIR/scripts/node-modules-integrity-guard.sh"
SANCTION="$INSTALL_DIR/scripts/sanction-node-modules-write.sh"

# Args: nm_dir state_dir sqlite_override(0|1|'') now(unix seconds, optional) -> stdout
run_guard() {
  local nm="$1" st="$2" sq="$3" cur_now="${4:-}"
  NMIG_NM_DIR="$nm" NMIG_STATE_DIR="$st" NMIG_SQLITE_OVERRIDE="$sq" NMIG_NOW="$cur_now" \
    NMIG_ALERT_COOLDOWN="${COOLDOWN:-3600}" NMIG_SANCTION_WINDOW="${WINDOW:-1800}" \
    NMIG_EXPECTED_INTERVAL="${INTERVAL:-60}" NMIG_ALERT_DRYRUN=1 \
    bash "$GUARD" 2>&1
}

fresh_nm() {
  local d="$TMPDIR_BASE/nm-$1"; mkdir -p "$d/pkg-a/lib" "$d/pkg-b"; echo "hello" > "$d/pkg-a/lib/index.js"; echo "$d"
}
fresh_state() { local d="$TMPDIR_BASE/state-$1"; mkdir -p "$d"; echo "$d"; }

touch_at() { local f="$1" ts="$2"; touch "$f"; touch -d "@$ts" "$f"; }

echo "node-modules-integrity-guard tests (round 2)"
echo "=============================================="

# ---------------------------------------------------------------------------
# (a) First run: no baseline yet -> records one, never alerts
# ---------------------------------------------------------------------------
echo ""; echo "(a) First run (no baseline)"
NM="$(fresh_nm a)"; ST="$(fresh_state a)"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "first run: must not alert"; else pass "first run: no alert"; fi
[ -f "$ST/.node-modules-integrity-baseline" ] && pass "first run: baseline written" || fail "first run: baseline missing"
[ -f "$ST/.node-modules-integrity-initialized" ] && pass "first run: init stamp written" || fail "first run: init stamp missing"

# ---------------------------------------------------------------------------
# (b) Unchanged, sqlite OK -> no-op forever
# ---------------------------------------------------------------------------
echo ""; echo "(b) Unchanged"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "unchanged: must not alert"; else pass "unchanged: no alert"; fi

# ---------------------------------------------------------------------------
# (c) Unsanctioned change (edit a file INSIDE a package -- B-3) -> alert
# ---------------------------------------------------------------------------
echo ""; echo "(c) Unsanctioned in-package write (B-3)"
echo "tampered" >> "$NM/pkg-a/lib/index.js"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "in-package write: alert emitted (B-3 fixed)"; else fail "in-package write: no alert (B-3 still broken)"; fi
[ -f "$ST/.node-modules-integrity-alerted" ] && pass "unsanctioned: cooldown stamp written" || fail "unsanctioned: cooldown stamp missing"

# ---------------------------------------------------------------------------
# (d) Same unresolved change, within cooldown -> suppressed
# ---------------------------------------------------------------------------
echo ""; echo "(d) Cooldown suppresses repeat alert"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "cooldown: re-alerted within cooldown"; else pass "cooldown: suppressed"; fi

# ---------------------------------------------------------------------------
# (e) START/END sanction window: open mid-install (no comparison, no alert),
# closes at END (re-baselines to the tree AT THAT TICK), a later unmarked
# change still alerts (B-2 / QA2 40155's own finding).
# ---------------------------------------------------------------------------
echo ""; echo "(e) START/END sanction window"
NM2="$(fresh_nm e)"; ST2="$(fresh_state e)"
run_guard "$NM2" "$ST2" 1 >/dev/null   # establish baseline
touch "$ST2/.node-modules-sanctioned-write-start"
mkdir -p "$NM2/pkg-mid-install"
OUT="$(run_guard "$NM2" "$ST2" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "open window: must not alert mid-install"; else pass "open window: silent while install is running"; fi
[ -f "$ST2/.node-modules-integrity-baseline" ] && grep -q "pkg-mid-install" "$ST2/.node-modules-integrity-baseline" 2>/dev/null && fail "open window: must NOT re-baseline mid-install" || pass "open window: baseline untouched mid-install"
mkdir -p "$NM2/pkg-second-step"
touch "$ST2/.node-modules-sanctioned-write-end"
OUT="$(run_guard "$NM2" "$ST2" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "END: must not alert when closing a sanctioned window"; else pass "END: closes silently, re-baselines to the tree at END"; fi
[ -f "$ST2/.node-modules-sanctioned-write-start" ] && fail "END: start marker should be consumed" || pass "END: start marker consumed"
[ -f "$ST2/.node-modules-sanctioned-write-end" ] && fail "END: end marker should be consumed" || pass "END: end marker consumed"
mkdir -p "$NM2/pkg-after-window-closed"
OUT="$(run_guard "$NM2" "$ST2" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "after window closed: a later unmarked change still alerts"; else fail "after window closed: wrongly stayed quiet"; fi

# ---------------------------------------------------------------------------
# (f) Stale/unterminated START (older than the window, no END) -> INVALID:
# alerts about the bad marker AND still alerts about the underlying change.
# ---------------------------------------------------------------------------
echo ""; echo "(f) Stale/unterminated START marker"
NM3="$(fresh_nm f)"; ST3="$(fresh_state f)"
BASE_NOW=2000000000
run_guard "$NM3" "$ST3" 1 "$BASE_NOW" >/dev/null   # baseline + heartbeat at a fixed fake "now"
touch_at "$ST3/.node-modules-sanctioned-write-start" $(( BASE_NOW - 7200 ))   # 2h old
mkdir -p "$NM3/pkg-during-stale-window"
WINDOW=1800 OUT="$(run_guard "$NM3" "$ST3" 1 "$BASE_NOW")"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "stale marker: alerts (marker + underlying change)"; else fail "stale marker: wrongly silent"; fi
STALE_ALERTS="$(printf '%s' "$OUT" | grep -c "ALERT_DRYRUN")"
[ "$STALE_ALERTS" -ge 2 ] && pass "stale marker: alerts on BOTH the bad marker and the change (>=2 lines)" || fail "stale marker: expected >=2 alert lines, got $STALE_ALERTS"

# ---------------------------------------------------------------------------
# (g) Future-dated START -> INVALID: never silently sanctions
# ---------------------------------------------------------------------------
echo ""; echo "(g) Future-dated START marker"
NM4="$(fresh_nm g)"; ST4="$(fresh_state g)"
BASE_NOW=2000000000
run_guard "$NM4" "$ST4" 1 "$BASE_NOW" >/dev/null
touch_at "$ST4/.node-modules-sanctioned-write-start" $(( BASE_NOW + 999999 ))  # far future
mkdir -p "$NM4/pkg-during-future-window"
OUT="$(run_guard "$NM4" "$ST4" 1 "$BASE_NOW")"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "future-dated marker: alerts, does not sanction"; else fail "future-dated marker: wrongly silent"; fi

# ---------------------------------------------------------------------------
# (h) sqlite smoke failure alone alerts even with no file-level change
# ---------------------------------------------------------------------------
echo ""; echo "(h) sqlite smoke failure alone"
NM5="$(fresh_nm h)"; ST5="$(fresh_state h)"
run_guard "$NM5" "$ST5" 1 >/dev/null
OUT="$(run_guard "$NM5" "$ST5" 0)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "sqlite smoke: alerts on its own"; else fail "sqlite smoke: no alert"; fi

# ---------------------------------------------------------------------------
# (i) Recovery (sanctioned close) clears the alert stamp so a later incident
# alerts again immediately
# ---------------------------------------------------------------------------
echo ""; echo "(i) Recovery clears stamp"
NM6="$(fresh_nm i)"; ST6="$(fresh_state i)"
run_guard "$NM6" "$ST6" 1 >/dev/null
echo "tamper" >> "$NM6/pkg-a/lib/index.js"
run_guard "$NM6" "$ST6" 1 >/dev/null   # alerts, stamp written
[ -f "$ST6/.node-modules-integrity-alerted" ] || fail "recovery setup: expected a stamp before recovery"
touch "$ST6/.node-modules-sanctioned-write-start"; touch "$ST6/.node-modules-sanctioned-write-end"
run_guard "$NM6" "$ST6" 1 >/dev/null   # closes window, re-baselines, clears stamp
[ -f "$ST6/.node-modules-integrity-alerted" ] && fail "recovery: stamp should be cleared" || pass "recovery: stamp cleared"
mkdir -p "$NM6/pkg-after-recovery"
OUT="$(run_guard "$NM6" "$ST6" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "recovery: a fresh change after recovery alerts again immediately"; else fail "recovery: fresh change suppressed"; fi

# ---------------------------------------------------------------------------
# (j) ALLOW control: an agent's own worktree (absent node_modules) never alerts
# ---------------------------------------------------------------------------
echo ""; echo "(j) Absent node_modules (no shared tree here)"
ST7="$(fresh_state j)"
OUT="$(run_guard "$TMPDIR_BASE/does-not-exist" "$ST7" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "absent: must not alert on first run"; else pass "absent: no alert (first run)"; fi
OUT="$(run_guard "$TMPDIR_BASE/does-not-exist" "$ST7" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "absent: must not alert when still absent"; else pass "absent: no alert (unchanged absent)"; fi

# ---------------------------------------------------------------------------
# (k) B-1: vite/vitest cache churn must NOT alert (the standing false-alarm fix)
# ---------------------------------------------------------------------------
echo ""; echo "(k) Vite/vitest cache exclusion (B-1)"
NM8="$(fresh_nm k)"; ST8="$(fresh_state k)"
run_guard "$NM8" "$ST8" 1 >/dev/null
mkdir -p "$NM8/.vite-temp" "$NM8/.vite" "$NM8/.cache"
echo "x" > "$NM8/.vite-temp/tmp-config-hash.js"
echo "x" > "$NM8/.vite/deps-manifest.json"
echo "x" > "$NM8/.cache/whatever"
OUT="$(run_guard "$NM8" "$ST8" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "vite cache churn: must NOT alert"; else pass "vite cache churn: silent (excluded)"; fi
rm -rf "$NM8/.vite-temp"   # simulate vite deleting its own temp dir after use
OUT="$(run_guard "$NM8" "$ST8" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "vite temp deletion: must NOT alert"; else pass "vite temp deletion: silent (excluded)"; fi
# control: a REAL package dir still alerts even with cache noise present
mkdir -p "$NM8/pkg-real-new"
OUT="$(run_guard "$NM8" "$ST8" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "real change alongside cache noise: still alerts (not blanket-silenced)"; else fail "real change alongside cache noise: wrongly silent"; fi

# ---------------------------------------------------------------------------
# (l) Tamper signal: baseline missing after it existed -> alerts, does not
# silently re-record the current (possibly tampered) tree as known-good
# ---------------------------------------------------------------------------
echo ""; echo "(l) Baseline deleted after init (tamper signal)"
NM9="$(fresh_nm l)"; ST9="$(fresh_state l)"
run_guard "$NM9" "$ST9" 1 >/dev/null
rm -f "$ST9/.node-modules-integrity-baseline"
mkdir -p "$NM9/pkg-planted-during-tamper"
OUT="$(run_guard "$NM9" "$ST9" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "baseline missing after init: alerts"; else fail "baseline missing after init: wrongly silent"; fi
[ -f "$ST9/.node-modules-integrity-baseline" ] && fail "baseline missing after init: must NOT be silently re-recorded" || pass "baseline missing after init: not re-recorded"

# ---------------------------------------------------------------------------
# (m) Future-dated alert-cooldown stamp does not suppress a real alert
# ---------------------------------------------------------------------------
echo ""; echo "(m) Future-dated cooldown stamp"
NM10="$(fresh_nm m)"; ST10="$(fresh_state m)"
BASE_NOW=2000000000
run_guard "$NM10" "$ST10" 1 "$BASE_NOW" >/dev/null
echo "$(( BASE_NOW + 999999 ))" > "$ST10/.node-modules-integrity-alerted"
mkdir -p "$NM10/pkg-new-despite-future-stamp"
OUT="$(run_guard "$NM10" "$ST10" 1 "$BASE_NOW")"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "future-dated cooldown stamp: does not suppress"; else fail "future-dated cooldown stamp: wrongly suppressed"; fi

# ---------------------------------------------------------------------------
# (n) Heartbeat gap: a tick after a long silence reports the gap
# ---------------------------------------------------------------------------
echo ""; echo "(n) Heartbeat gap detection"
NM11="$(fresh_nm n)"; ST11="$(fresh_state n)"
run_guard "$NM11" "$ST11" 1 >/dev/null
BASE_NOW=2000000000
touch_at "$ST11/.node-modules-integrity-heartbeat" $(( BASE_NOW - 1000 ))  # last tick 1000s ago, interval=60
INTERVAL=60 OUT="$(run_guard "$NM11" "$ST11" 1 "$BASE_NOW")"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "heartbeat gap: alerts after a long silence"; else fail "heartbeat gap: no alert"; fi
INTERVAL=60 OUT="$(run_guard "$NM11" "$ST11" 1 "$BASE_NOW")"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "heartbeat gap: must not alert on the very next, on-time tick"; else pass "heartbeat gap: quiet once ticking normally again"; fi

# ---------------------------------------------------------------------------
# (n2) write_baseline failure (read-only state dir) must ALERT, not silently
# claim success and leave the detector permanently blind (CYBERED NO-GO 40157)
# ---------------------------------------------------------------------------
echo ""; echo "(n2) Baseline write failure (read-only state dir)"
NM13="$(fresh_nm n2)"; ST13="$(fresh_state n2)"
chmod a-w "$ST13"
OUT="$(run_guard "$NM13" "$ST13" 1)"
chmod u+w "$ST13"   # restore so the trap's rm -rf can clean up
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "read-only state dir: alerts instead of silently claiming success"; else fail "read-only state dir: silent, no alert"; fi

# ---------------------------------------------------------------------------
# (o) Spelling-independence (bash -c, heredoc, bun -- real commands, run
# through the REAL sanction-node-modules-write.sh wrapper this time, proving
# the whole integration, not just the detector core)
# ---------------------------------------------------------------------------
echo ""; echo "(o) Spelling-independence via the real sanction wrapper"
NM12="$(fresh_nm o)"; ST12="$(fresh_state o)"
run_guard "$NM12" "$ST12" 1 >/dev/null

NMIG_STATE_DIR="$ST12" bash "$SANCTION" bash -c "mkdir -p '$NM12/pkg-via-bash-c'" >/dev/null
OUT="$(run_guard "$NM12" "$ST12" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "bash -c via sanction wrapper: should be sanctioned"; else pass "bash -c via sanction wrapper: sanctioned, silent"; fi

if command -v bun >/dev/null 2>&1; then
  NMIG_STATE_DIR="$ST12" bash "$SANCTION" bun -e "require('fs').mkdirSync(process.argv[1], {recursive:true})" "$NM12/pkg-via-bun" >/dev/null
  OUT="$(run_guard "$NM12" "$ST12" 1)"
  if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "bun via sanction wrapper: should be sanctioned"; else pass "bun via sanction wrapper: sanctioned, silent"; fi
else
  echo "  SKIP: bun via sanction wrapper (bun not installed on this host)"
fi

# an UNSANCTIONED write with the same spellings still alerts (proves the detector, not just the
# wrapper, by using bash -c directly without going through sanction-node-modules-write.sh)
bash -c "mkdir -p '$NM12/pkg-via-bash-c-UNSANCTIONED'"
OUT="$(run_guard "$NM12" "$ST12" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "bash -c WITHOUT the wrapper: still alerts (spelling-independent detection, not wrapper magic)"; else fail "bash -c without wrapper: wrongly silent"; fi

# ---------------------------------------------------------------------------
# (p) L-1 (CYBERSEC GO 40220): top-level symlink retarget/add/remove must be detected -- the
# 2026-11-15 incident class is exactly a worktree's node_modules SYMLINK pointing at the live
# clone, so a guard that cannot see a symlink change at all is blind to the shape it exists for.
# ---------------------------------------------------------------------------
echo ""; echo "(p) L-1: top-level symlink changes detected"
NM14="$(fresh_nm p)"; ST14="$(fresh_state p)"
TARGET_A="$TMPDIR_BASE/symlink-target-a"; mkdir -p "$TARGET_A"
TARGET_B="$TMPDIR_BASE/symlink-target-b"; mkdir -p "$TARGET_B"
ln -s "$TARGET_A" "$NM14/pkg-linked"
run_guard "$NM14" "$ST14" 1 >/dev/null   # baseline includes the symlink
OUT="$(run_guard "$NM14" "$ST14" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "symlink baseline: unchanged symlink must not alert"; else pass "symlink baseline: unchanged symlink is silent"; fi
rm "$NM14/pkg-linked"; ln -s "$TARGET_B" "$NM14/pkg-linked"   # retarget, same name
OUT="$(run_guard "$NM14" "$ST14" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "symlink retarget: detected (L-1 fixed)"; else fail "symlink retarget: not detected (L-1 regression)"; fi
NM15="$(fresh_nm p2)"; ST15="$(fresh_state p2)"
run_guard "$NM15" "$ST15" 1 >/dev/null
ln -s "$TARGET_A" "$NM15/pkg-new-link"   # a brand new top-level symlink
OUT="$(run_guard "$NM15" "$ST15" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "symlink added: detected (L-1 fixed)"; else fail "symlink added: not detected (L-1 regression)"; fi
# re-baseline (via a sanctioned close) so the link is now PART of the known-good tree, then
# removing it is a real deviation from baseline, not just a return to the original baseline.
touch "$ST15/.node-modules-sanctioned-write-start"; touch "$ST15/.node-modules-sanctioned-write-end"
run_guard "$NM15" "$ST15" 1 >/dev/null   # closes window, baseline now includes pkg-new-link
rm "$NM15/pkg-new-link"   # removing a BASELINED symlink
OUT="$(run_guard "$NM15" "$ST15" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "symlink removed: detected (L-1 fixed)"; else fail "symlink removed: not detected (L-1 regression)"; fi

# ---------------------------------------------------------------------------
# (q) L-2 coverage: re-baseline at a closed sanction window actually uses the
# tree AT END, not a stale pre-install snapshot -- a change made during the
# sanctioned window and still present at END must NOT alert afterwards, but
# the END tree itself (not some earlier point) is what gets pinned.
# ---------------------------------------------------------------------------
echo ""; echo "(q) L-2: re-baseline at END captures the tree AT END, not an earlier tick"
NM16="$(fresh_nm q)"; ST16="$(fresh_state q)"
run_guard "$NM16" "$ST16" 1 >/dev/null
touch "$ST16/.node-modules-sanctioned-write-start"
mkdir -p "$NM16/pkg-step-one"
run_guard "$NM16" "$ST16" 1 >/dev/null   # mid-window tick, must not baseline this
mkdir -p "$NM16/pkg-step-two"            # a SECOND change arrives before END
touch "$ST16/.node-modules-sanctioned-write-end"
run_guard "$NM16" "$ST16" 1 >/dev/null   # closes: must baseline BOTH step-one and step-two
OUT="$(run_guard "$NM16" "$ST16" 1)"      # a quiet tick right after: both steps must be in the baseline now
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "re-baseline at END: a tick right after close must be silent (both steps included)"; else pass "re-baseline at END: silent once closed, both pre-END steps absorbed"; fi

# ---------------------------------------------------------------------------
# (r) L-2 coverage: a closed window with END OLDER than START (clock step, or
# a stale leftover END from a previous run) must NOT be treated as closed --
# classify_window's "end_ts >= start_ts" check. A fresh START with no VALID
# end is classified "open" (silent, matching the existing mid-install
# contract), so the observable invariant here is that the tick must NOT
# silently re-baseline over the real change made during this bad window --
# a mutant dropping the end_ts>=start_ts check would wrongly call this
# "closed" and re-baseline, swallowing pkg-during-bad-window permanently.
# ---------------------------------------------------------------------------
echo ""; echo "(r) L-2: END older than START must not falsely close/re-baseline the window"
NM17="$(fresh_nm r)"; ST17="$(fresh_state r)"
BASE_NOW=2000000000
run_guard "$NM17" "$ST17" 1 "$BASE_NOW" >/dev/null
BASELINE_BEFORE="$(cat "$ST17/.node-modules-integrity-baseline")"
touch_at "$ST17/.node-modules-sanctioned-write-end" $(( BASE_NOW - 500 ))   # END in the past
touch_at "$ST17/.node-modules-sanctioned-write-start" "$BASE_NOW"           # START newer than END
mkdir -p "$NM17/pkg-during-bad-window"
run_guard "$NM17" "$ST17" 1 "$BASE_NOW" >/dev/null
BASELINE_AFTER="$(cat "$ST17/.node-modules-integrity-baseline")"
[ "$BASELINE_BEFORE" = "$BASELINE_AFTER" ] && pass "END older than START: baseline untouched, not falsely closed" || fail "END older than START: wrongly re-baselined (treated as a valid close)"

# ---------------------------------------------------------------------------
# (s) L-2 coverage: an alert is NOT considered delivered, and the cooldown
# stamp is NOT written, when BOTH channels fail -- the next tick must retry
# immediately rather than silently entering a cooldown with nothing sent.
# ---------------------------------------------------------------------------
echo ""; echo "(s) L-2: both alert channels failing writes no cooldown stamp"
NM18="$(fresh_nm s)"; ST18="$(fresh_state s)"
run_guard "$NM18" "$ST18" 1 >/dev/null
echo "tamper" >> "$NM18/pkg-a/lib/index.js"
# Real (non-dry-run) alert path, made to fail on BOTH channels without touching the live PATH:
# a scratch "install dir" with no scripts/agent-msg.sh (alert_mikrob fails fast, file-not-found)
# and an empty fake HOME with no telegram .env (alert_owner_telegram logs and returns 1, no
# network call) -- NM_DIR/STATE_DIR still point at the real fixtures above.
SCRATCH_INSTALL="$TMPDIR_BASE/scratch-install-s/scripts"; mkdir -p "$SCRATCH_INSTALL"
cp "$GUARD" "$SCRATCH_INSTALL/node-modules-integrity-guard.sh"
FAKE_HOME="$TMPDIR_BASE/fake-home-s"; mkdir -p "$FAKE_HOME"
NMIG_NM_DIR="$NM18" NMIG_STATE_DIR="$ST18" NMIG_SQLITE_OVERRIDE=1 \
  NMIG_ALERT_COOLDOWN="${COOLDOWN:-3600}" NMIG_SANCTION_WINDOW="${WINDOW:-1800}" \
  NMIG_EXPECTED_INTERVAL="${INTERVAL:-60}" HOME="$FAKE_HOME" \
  bash "$SCRATCH_INSTALL/node-modules-integrity-guard.sh" >/dev/null 2>&1 || true
[ -f "$ST18/.node-modules-integrity-alerted" ] && fail "no channel delivered: cooldown stamp must NOT be written" || pass "no channel delivered: no cooldown stamp, will retry next tick"

# ---------------------------------------------------------------------------
echo ""
echo "=============================================="
TOTAL=$((PASS + FAIL))
echo "Results: $PASS/$TOTAL passed"
if [ "$FAIL" -gt 0 ]; then echo "FAILED: $FAIL tests"; exit 1; fi
echo "All tests passed."
