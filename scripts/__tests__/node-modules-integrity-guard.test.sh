#!/bin/bash
# Contract tests for scripts/node-modules-integrity-guard.sh (card ddea2bb5).
# Run: bash scripts/__tests__/node-modules-integrity-guard.test.sh
#
# Builds a scratch "live node_modules" fixture and drives the real script through its NMIG_*
# test hooks -- no real node_modules touched, no real curl/agent-msg.sh call.

set -u

PASS=0; FAIL=0
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$INSTALL_DIR/scripts/node-modules-integrity-guard.sh"
SANCTION="$INSTALL_DIR/scripts/sanction-node-modules-write.sh"

# Args: nm_dir state_dir sqlite_override(0|1|'') cooldown_sec window_sec -> stdout
run_guard() {
  local nm="$1" st="$2" sq="$3" cd_="${4:-3600}" win="${5:-1800}"
  NMIG_NM_DIR="$nm" NMIG_STATE_DIR="$st" NMIG_SQLITE_OVERRIDE="$sq" \
    NMIG_ALERT_COOLDOWN="$cd_" NMIG_SANCTION_WINDOW="$win" NMIG_ALERT_DRYRUN=1 \
    bash "$GUARD" 2>&1
}

fresh_nm() {
  local d="$TMPDIR_BASE/nm-$1"; mkdir -p "$d/pkg-a" "$d/pkg-b"; echo "$d"
}
fresh_state() { local d="$TMPDIR_BASE/state-$1"; mkdir -p "$d"; echo "$d"; }

echo "node-modules-integrity-guard tests"
echo "===================================="

# ---------------------------------------------------------------------------
# (a) First run: no baseline yet -> records one, never alerts
# ---------------------------------------------------------------------------
echo ""; echo "(a) First run (no baseline)"
NM="$(fresh_nm a)"; ST="$(fresh_state a)"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "first run: must not alert"; else pass "first run: no alert"; fi
[ -f "$ST/.node-modules-integrity-baseline" ] && pass "first run: baseline written" || fail "first run: baseline missing"

# ---------------------------------------------------------------------------
# (b) Unchanged state, sqlite OK -> no-op forever
# ---------------------------------------------------------------------------
echo ""; echo "(b) Unchanged"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "unchanged: must not alert"; else pass "unchanged: no alert"; fi

# ---------------------------------------------------------------------------
# (c) Unsanctioned change (new top-level entry) -> alert + cooldown stamp
# ---------------------------------------------------------------------------
echo ""; echo "(c) Unsanctioned top-level change"
mkdir -p "$NM/pkg-new-unsanctioned"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "unsanctioned: alert emitted"; else fail "unsanctioned: no alert"; fi
[ -f "$ST/.node-modules-integrity-alerted" ] && pass "unsanctioned: cooldown stamp written" || fail "unsanctioned: cooldown stamp missing"

# ---------------------------------------------------------------------------
# (d) Same unresolved change, within cooldown -> suppressed
# ---------------------------------------------------------------------------
echo ""; echo "(d) Cooldown suppresses repeat alert"
OUT="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "cooldown: re-alerted within cooldown"; else pass "cooldown: suppressed"; fi

# ---------------------------------------------------------------------------
# (e) Sanctioned change: a fresh marker re-baselines silently and clears cooldown
# ---------------------------------------------------------------------------
echo ""; echo "(e) Sanctioned change via marker"
NM2="$(fresh_nm e)"; ST2="$(fresh_state e)"
run_guard "$NM2" "$ST2" 1 >/dev/null   # establish baseline
mkdir -p "$NM2/pkg-added-sanctioned"
NMIG_STATE_DIR="$ST2" bash "$SANCTION" >/dev/null
OUT="$(run_guard "$NM2" "$ST2" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "sanctioned: must not alert"; else pass "sanctioned: no alert"; fi
[ -f "$ST2/.node-modules-sanctioned-write" ] && fail "sanctioned: marker should be consumed" || pass "sanctioned: marker consumed"
# a SECOND, later change with no new marker must alert normally (not blanket-sanctioned forever)
mkdir -p "$NM2/pkg-added-after-marker-consumed"
OUT="$(run_guard "$NM2" "$ST2" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "sanctioned: a later unmarked change still alerts"; else fail "sanctioned: later change wrongly stayed quiet"; fi

# ---------------------------------------------------------------------------
# (f) Stale marker (older than the sanction window) -> treated as unsanctioned
# ---------------------------------------------------------------------------
echo ""; echo "(f) Stale marker"
NM3="$(fresh_nm f)"; ST3="$(fresh_state f)"
run_guard "$NM3" "$ST3" 1 1>/dev/null
mkdir -p "$NM3/pkg-added-stale-marker"
touch "$ST3/.node-modules-sanctioned-write"
touch -d "@$(( $(date +%s) - 7200 ))" "$ST3/.node-modules-sanctioned-write"   # 2h old
OUT="$(run_guard "$NM3" "$ST3" 1 3600 1800)"   # 30 min window
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "stale marker: alerts (not treated as sanctioned)"; else fail "stale marker: wrongly silent"; fi

# ---------------------------------------------------------------------------
# (g) better-sqlite3 smoke failure alerts even with NO file-level change
# ---------------------------------------------------------------------------
echo ""; echo "(g) sqlite smoke failure alone"
NM4="$(fresh_nm g)"; ST4="$(fresh_state g)"
run_guard "$NM4" "$ST4" 1 >/dev/null   # baseline with sqlite OK
OUT="$(run_guard "$NM4" "$ST4" 0)"     # same files, sqlite now fails
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "sqlite smoke: alerts on its own"; else fail "sqlite smoke: no alert"; fi

# ---------------------------------------------------------------------------
# (h) Recovery clears the stamp so a later incident alerts again immediately
# ---------------------------------------------------------------------------
echo ""; echo "(h) Recovery clears stamp"
# $NM/$ST from case (c)/(d): still has the unresolved change + stamp. Simulate recovery by
# re-establishing a baseline matching the current (changed) state, as a sanctioned write would.
NMIG_STATE_DIR="$ST" bash "$SANCTION" >/dev/null
OUT="$(run_guard "$NM" "$ST" 1)"
[ -f "$ST/.node-modules-integrity-alerted" ] && fail "recovery: stamp should be cleared" || pass "recovery: stamp cleared"
mkdir -p "$NM/pkg-new-after-recovery"
OUT2="$(run_guard "$NM" "$ST" 1)"
if printf '%s' "$OUT2" | grep -q "ALERT_DRYRUN"; then pass "recovery: a fresh change after recovery alerts again immediately"; else fail "recovery: fresh change suppressed"; fi

# ---------------------------------------------------------------------------
# (i) ALLOW control: an agent's own worktree (absent node_modules) never alerts
# ---------------------------------------------------------------------------
echo ""; echo "(i) Absent node_modules (no shared tree here)"
ST5="$(fresh_state i)"
OUT="$(run_guard "$TMPDIR_BASE/does-not-exist" "$ST5" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "absent: must not alert on first run"; else pass "absent: no alert (first run)"; fi
OUT="$(run_guard "$TMPDIR_BASE/does-not-exist" "$ST5" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then fail "absent: must not alert when still absent"; else pass "absent: no alert (unchanged absent)"; fi

# ---------------------------------------------------------------------------
# (j) SPELLING-INDEPENDENCE demonstration: the whole point of this guard is that it does not
# care HOW the write happened. Three real, different command forms (not the mkdir -p proxy used
# above) each write into a FRESH scratch tree; the guard must catch every one with no per-spelling
# logic of its own. bun is used here only because the 40108 gate history named it as an
# unrecognised package manager for npm-protect-guard.py -- this guard needs it to be unrecognised.
# ---------------------------------------------------------------------------
echo ""; echo "(j) Spelling-independence (bash -c, heredoc, bun -- real commands, not a proxy)"
NM6="$(fresh_nm j)"; ST6="$(fresh_state j)"
run_guard "$NM6" "$ST6" 1 >/dev/null   # baseline

bash -c 'mkdir -p "$1/pkg-via-bash-c"' -- "$NM6"
OUT="$(run_guard "$NM6" "$ST6" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "bash -c spelling: detected"; else fail "bash -c spelling: missed"; fi
NMIG_STATE_DIR="$ST6" bash "$SANCTION" >/dev/null; run_guard "$NM6" "$ST6" 1 >/dev/null   # re-baseline for the next sub-case

bash <<EOF2
mkdir -p "$NM6/pkg-via-heredoc"
EOF2
OUT="$(run_guard "$NM6" "$ST6" 1)"
if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "heredoc spelling: detected"; else fail "heredoc spelling: missed"; fi
NMIG_STATE_DIR="$ST6" bash "$SANCTION" >/dev/null; run_guard "$NM6" "$ST6" 1 >/dev/null

if command -v bun >/dev/null 2>&1; then
  bun -e "require('fs').mkdirSync(process.argv[1], {recursive:true})" "$NM6/pkg-via-bun"
  OUT="$(run_guard "$NM6" "$ST6" 1)"
  if printf '%s' "$OUT" | grep -q "ALERT_DRYRUN"; then pass "bun spelling: detected"; else fail "bun spelling: missed"; fi
else
  echo "  SKIP: bun spelling (bun not installed on this host)"
fi

# ---------------------------------------------------------------------------
echo ""
echo "===================================="
TOTAL=$((PASS + FAIL))
echo "Results: $PASS/$TOTAL passed"
if [ "$FAIL" -gt 0 ]; then echo "FAILED: $FAIL tests"; exit 1; fi
echo "All tests passed."
