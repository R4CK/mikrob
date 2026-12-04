#!/usr/bin/env bash
# install-wsl-watchdog.selftest.sh -- controls for install-wsl-watchdog.sh (card 58badae1).
#
# INCIDENT 1 (2026-10-12 20:17, MikroB komment 17738): an earlier version of
# this selftest faked powershell.exe on PATH but left TASK_NAME and the
# schtasks.exe path as the real production values -- the script calls them by
# HARDCODED ABSOLUTE PATH, which a PATH-based stub can never intercept. The
# "fake" run registered a REAL Windows Scheduled Task, overwriting a
# deliberate Disable, and restarted the real WSL distro.
#
# INCIDENT 2 (cybered, 2026-10-12 20:47:38, comment 17782): a MUTATION of this
# selftest's own harness -- deliberately flipping the DRY_RUN selector to
# exercise the "unrecognized value" path -- fell through to the REAL branch
# and called the real powershell.exe + schtasks.exe (schtasks /Create did not
# fire only because the live task happened to be Disabled at the time; that
# was luck, not the test's own isolation). Lesson: DRY_RUN correctness must
# NOT be the only thing standing between a test run and a real Windows call.
#
# DEFENSE, two independent layers:
#   1. install-wsl-watchdog.sh's own INSTALL_WSL_WATCHDOG_DRY_RUN=1 seam
#      (unchanged contract: never touches powershell.exe/schtasks.exe at all
#      when correctly selected).
#   2. INSTALL_WSL_WATCHDOG_{SCHTASKS,POWERSHELL,WSLEXE}_BIN overrides, which
#      THIS selftest sets to local fake stubs on EVERY invocation regardless
#      of which DRY_RUN value is under test -- so even a selector that is
#      itself broken (by a real bug or a mutation) cannot reach a real binary
#      during this selftest. assert_no_real_calls() proves the stubs were
#      never invoked for a case that is expected to stay in dry-run.
#
# The generated unit is Windows PowerShell -- this host cannot execute it, so
# PS1-generation controls assert on the GENERATED TEXT. WhiteHat2 delta NO-GO
# (comment 17781) and cybered NO-GO (comment 17782) measured that naive
# substring checks on that text left 9-13 mutants of the restart/grace logic
# undetected, including the FOUNDING bug reintroduced verbatim, because (a) a
# comment in the PS1 can contain the same words as the real code, and (b) a
# substring match does not notice an operator/line being changed as long as
# some other part of the line still matches. Fix: strip_ps1_comments() before
# matching, and check_line() pins a WHOLE line verbatim (not a substring) for
# every security-critical line, so no rewrite of that line can survive.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/install-wsl-watchdog.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

# Shared real-PowerShell-interop staging area for every behavioral probe in
# this file (fix round, Fix-Direction 42168/42170 point 5 / CYBERED R-4 /
# QA2 FAIL 42165 L-3): staging used to go under /mnt/c/Users/Public, which
# CYBERED measured as writable by ANY interactive logon account on the host,
# not just this one -- a second local principal could swap a staged file
# between the cp and the dot-source. %LOCALAPPDATA%\MikroB-selftest-scratch
# is writable only by SYSTEM, Administrators and the account itself (same
# ACL class CYBERSEC2 measured for %LOCALAPPDATA%\MikroB itself), which is
# the same "same-account access is a different, already-accepted risk class"
# boundary every other finding on this card already draws.
REAL_PWSH="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
SELFTEST_SCRATCH_WSL=""
if [ -x "$REAL_PWSH" ]; then
  REAL_LOCALAPPDATA_WIN="$("$REAL_PWSH" -NoProfile -Command "[Environment]::GetFolderPath('LocalApplicationData')" 2>/dev/null | tr -d '\r')"
  if [ -n "$REAL_LOCALAPPDATA_WIN" ]; then
    REAL_LOCALAPPDATA_WSL="$(wslpath -u "$REAL_LOCALAPPDATA_WIN" 2>/dev/null)"
    if [ -n "$REAL_LOCALAPPDATA_WSL" ] && [ -d "$REAL_LOCALAPPDATA_WSL" ]; then
      SELFTEST_SCRATCH_WSL="${REAL_LOCALAPPDATA_WSL}/MikroB-selftest-scratch"
      mkdir -p "$SELFTEST_SCRATCH_WSL" 2>/dev/null || SELFTEST_SCRATCH_WSL=""
    fi
  fi
fi

# round 5 (MikroB Fix-Direction 42320 pt.1 + pt.5, CYBERSEC NO-GO 42312 /
# CYBERED NO-GO 42316 B-3): a POSITIVE allowlist of call shapes, checked
# FIRST, before any probe below runs -- not a denylist scanned after the
# fact against the files a run happened to generate (CYBERED measured that
# the old denylist caught 1 of 26 realistic mutating shapes, and it only
# ever ran at the END of the suite, after every probe had already reached
# the elevated interop once). This scans THIS SCRIPT'S OWN SOURCE statically
# for every "$REAL_PWSH" call site: each one must be either (a) a
# parse-only call (its -File target is ast-check.ps1, which does nothing
# but [Parser]::ParseFile on a -Path argument and Write-Output a count), or
# (b) the read-only %LOCALAPPDATA% path-discovery -Command call directly
# above (no file execution, no mutating cmdlet), or (c) one of the four
# named b736f51a-origin files (classifier/cooldown probe + mutant) --
# MikroB's own named, accepted exception "until card 300e6cb0 removes
# them", not e137f8fd's. Every behavioral check e137f8fd itself needs is a
# pure python port now (see the ace_port.py section below) and never
# appears here at all. A hit on anything else aborts the WHOLE suite
# immediately (exit 1), before a single probe has run.
SELF_SRC="${BASH_SOURCE[0]}"
# Only lines that actually INVOKE $REAL_PWSH as a command (the -NoProfile
# flag only ever appears on a real invocation, never on an "-x" executable
# test or an "if" guard) -- excludes the PLANTED_LINE mutant fixture text
# below, which deliberately contains the same literal shape as data, not
# as a call this script itself makes.
PWSH_CALL_SITES="$(grep -n '"\$REAL_PWSH" -NoProfile' "$SELF_SRC" | grep -v 'PLANTED_LINE=')"
PWSH_UNAPPROVED=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  case "$line" in
    *'ast-check.ps1'*) : ;;
    *"GetFolderPath('LocalApplicationData')"*) : ;;
    *'CLASSIFIER_PROBE_WIN'*|*'classifier-probe.ps1'*|*'classifier-mutant-probe.ps1'*|*'cooldown-probe.ps1'*|*'cooldown-mutant-probe.ps1'*) : ;;
    *) PWSH_UNAPPROVED="$PWSH_UNAPPROVED
$line" ;;
  esac
done <<< "$PWSH_CALL_SITES"
if [ -n "$PWSH_UNAPPROVED" ]; then
  echo "  FAIL e137f8fd guard (round 5, pre-launch): this selftest's own source invokes \$REAL_PWSH outside the approved call shapes (parse-only ast-check.ps1, the read-only LocalApplicationData lookup, or the 4 named b736f51a probe files):$PWSH_UNAPPROVED"
  echo "FAIL"
  exit 1
fi
echo "  ok   e137f8fd guard (round 5, pre-launch): every \$REAL_PWSH call site in this selftest's own source is an approved shape (parse-only, read-only discovery, or a named b736f51a exception) -- checked before any probe ran"

# Mutant: a NEW, unapproved \$REAL_PWSH call shape must be caught by the
# same classifier used above -- proves the allowlist is load-bearing, not
# vacuous, against the one thing this guard exists to catch (a future
# behavioral call added back in).
PLANTED_LINE='FOO="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/some-new-probe.ps1")" 2>/dev/null)"'
case "$PLANTED_LINE" in
  *'ast-check.ps1'*|*"GetFolderPath('LocalApplicationData')"*|*'classifier-probe.ps1'*|*'classifier-mutant-probe.ps1'*|*'cooldown-probe.ps1'*|*'cooldown-mutant-probe.ps1'*)
    echo "  FAIL e137f8fd guard mutant (round 5, pre-launch): a planted new call shape was classified as approved -- the allowlist above is vacuous"
    fail=1
    ;;
  *)
    echo "  ok   e137f8fd guard mutant (round 5, pre-launch): a planted new, unapproved \$REAL_PWSH call shape is NOT classified as approved, proving the allowlist above is load-bearing"
    ;;
esac

check() { case "$3" in *"$2"*) echo "  ok   $1" ;; *) echo "  FAIL $1 -> needle '$2' not in '$3'"; fail=1 ;; esac; }
check_absent() { case "$3" in *"$2"*) echo "  FAIL $1 -> needle '$2' unexpectedly present"; fail=1 ;; *) echo "  ok   $1" ;; esac; }
# Matches $2 as a COMPLETE line of $3 (grep -F: no regex metachars to escape).
# 88b49840 (MikroB, comment 42840): under 'set -uo pipefail', a `printf | grep -qxF`
# pipeline is unsafe for large $3 -- grep -q exits as soon as it finds a match,
# and if printf is still mid-write when grep closes its read end, printf gets
# SIGPIPE (141). pipefail then reports the PIPELINE as failed even though grep
# itself matched (would have exited 0): confirmed empirically at the real ~29KB
# content size under CPU load (844/3000+ iterations failing, rc=141). Worse,
# the SAME race silently flips check_line_absent() the other way: a genuinely
# PRESENT line can be reported "ok" (absent) when grep's early-exit SIGPIPE
# masks its own true (0) exit status -- measured 18/3000 false-opens under load.
# A here-string has no live writer process (bash writes $3 to a temp file first),
# so there is no pipe, no writer to SIGPIPE, and no race: 0/3000 failures at the
# same scale under the same load. No retry needed once the pipe itself is gone.
check_line() {
  if grep -qxF -- "$2" <<<"$3"; then echo "  ok   $1"
  else echo "  FAIL $1 -> exact line not found: '$2'"; fail=1; fi
}
check_line_absent() {
  if grep -qxF -- "$2" <<<"$3"; then echo "  FAIL $1 -> exact line unexpectedly present: '$2'"; fail=1
  else echo "  ok   $1"; fi
}

# PIN (88b49840, MikroB Fix-Direction comment 42840): forces the SIGPIPE/pipefail
# race DETERMINISTICALLY -- no CPU load, no timing dependency. A haystack much
# larger than the pipe buffer, with the matching line FIRST, guarantees grep -q
# finds its match and exits before a `printf | grep` pipe's writer side has
# finished; under `set -o pipefail` that SIGPIPE (141) makes the whole pipeline
# report failure even though grep itself matched. Measured: this construction
# fails the OLD pipe shape on every run; the fixed here-string shape never does
# (0/3000 under load, separately measured). Isolated in subshells so the pin's
# own `fail` never leaks into the real selftest's `fail`.
pin_big_hay="MATCH-NEEDLE
$(head -c 200000 /dev/zero | tr '\0' x)"
(
  fail=0
  old_pipe_shape() { # reproduces the pre-fix check_line() shape verbatim
    if printf '%s\n' "$2" | grep -qxF "$1"; then return 0; else return 1; fi
  }
  if old_pipe_shape "MATCH-NEEDLE" "$pin_big_hay"; then
    echo "PIN NOT-OK (88b49840): the old pipe shape did not reproduce the race -- pin is vacuous"
    exit 1
  fi
  echo "  ok   PIN 88b49840 (race-class control): the old printf|grep pipe shape DOES fail here (SIGPIPE/pipefail), proving the pin forces the real race"
)
old_shape_pin_rc=$?
if [ "$old_shape_pin_rc" != 0 ]; then fail=1; fi
(
  fail=0
  check_line "PIN 88b49840: check_line (here-string) survives the forced SIGPIPE/pipefail race, needle present" "MATCH-NEEDLE" "$pin_big_hay"
  if [ "$fail" = 1 ]; then
    echo "PIN FAIL (88b49840): check_line false-negatived under the forced race"
    exit 1
  fi
  echo "  ok   PIN 88b49840: check_line (here-string) unaffected by the forced race"
)
check_line_pin_rc=$?
if [ "$check_line_pin_rc" != 0 ]; then fail=1; fi
(
  fail=0
  # check_line_absent's dangerous direction: the line IS present (a real
  # violation), and the old pipe shape's SIGPIPE/pipefail would silently mask it
  # as "ok" (absent) -- measured 18/3000 false-opens under load. Inner FAIL text
  # is the expected, correct outcome here, but must not leak the literal
  # substring "FAIL" into the overall selftest output (vitest asserts on it).
  check_line_absent "PIN 88b49840: check_line_absent (here-string) still reports a present line as present under the forced race (no fail-open)" "MATCH-NEEDLE" "$pin_big_hay" >/dev/null
  if [ "$fail" != 1 ]; then
    echo "PIN NOT-OK (88b49840): check_line_absent fail-opened under the forced race (reported a present line as absent)"
    exit 1
  fi
  echo "  ok   PIN 88b49840: check_line_absent (here-string) does not fail-open under the forced race"
)
check_line_absent_pin_rc=$?
if [ "$check_line_absent_pin_rc" != 0 ]; then fail=1; fi

# PowerShell comments run '#' to end of line; this generated file never puts a
# literal '#' inside a string, so line-based stripping is exact here.
strip_ps1_comments() { sed -E 's/#.*$//'; }

# Addendum fix (CYBERSEC NO-GO on 592f909a, Fix-Direction 42269 N-2): line
# selection by CONTENT MARKER, not absolute line number. A number silently
# drifts to whatever is now AT that position after any edit of the pasted
# block, with nothing forcing the drift into view; a marker that stops
# matching fails loudly here instead. $2 must match exactly ONE line of $3;
# zero or more than one is a hard failure (fail=1, empty echo), never a
# guess at which line was meant.
extract_marked_line() { # $1=label $2=grep -F pattern $3=file
  local n matches
  matches="$(command grep -F -- "$2" "$3")"
  n="$(printf '%s\n' "$matches" | grep -c .)"
  if [ "$n" -ne 1 ]; then
    echo "  FAIL $1: expected exactly 1 line matching '$2', found $n in $3" >&2
    fail=1
    return 1
  fi
  printf '%s\n' "$matches"
}

# --- hermetic fake binaries (defense layer 2, see header) -------------------
FAKEBIN="$TMP/fakebin"
mkdir -p "$FAKEBIN"
CALL_LOG="$TMP/real-bin-calls.log"
: > "$CALL_LOG"
cat > "$FAKEBIN/schtasks.sh" <<EOF
#!/usr/bin/env bash
echo "schtasks \$*" >> "$CALL_LOG"
case "\$1" in
  /Query)
    case "\${FAKE_TASK_MODE:-notfound}" in
      enabled) echo '<Task><Settings><Enabled>true</Enabled></Settings></Task>'; exit 0 ;;
      disabled) echo '<Task><Settings><Enabled>false</Enabled></Settings></Task>'; exit 0 ;;
      *) exit 1 ;;  # notfound: no stdout, non-zero rc -- the real schtasks shape for a missing task
    esac
    ;;
  /Create)
    case "\${FAKE_CREATE_MODE:-ok}" in
      fail) exit 1 ;;
      *) exit 0 ;;
    esac
    ;;
esac
EOF
cat > "$FAKEBIN/powershell.sh" <<'EOF'
#!/usr/bin/env bash
echo "powershell $*" >> "__CALL_LOG__"
case "$*" in
  *-File*)
    # card e137f8fd: the grant-check script's own output is controllable
    # per-case, separate from the ordinary LOCALAPPDATA-resolution call.
    echo "${FAKE_GRANT_STATE:-not-granted}"
    ;;
  *)
    echo "${FAKE_PS_LOCALAPPDATA:-C:\\FAKE-ISOLATED-LOCALAPPDATA}"
    ;;
esac
exit 0
EOF
sed -i "s#__CALL_LOG__#$CALL_LOG#" "$FAKEBIN/powershell.sh"
cat > "$FAKEBIN/wsl.sh" <<EOF
#!/usr/bin/env bash
echo "wsl \$*" >> "$CALL_LOG"
echo "*  Ubuntu  Running  2"
exit 0
EOF
cat > "$FAKEBIN/wslpath.sh" <<EOF
#!/usr/bin/env bash
echo "wslpath \$*" >> "$CALL_LOG"
echo "\${FAKE_WSLPATH_OUT:-$TMP/winroot-view}"
EOF
chmod +x "$FAKEBIN/schtasks.sh" "$FAKEBIN/powershell.sh" "$FAKEBIN/wsl.sh" "$FAKEBIN/wslpath.sh"

run_isolated_stderr_only() { # like run_isolated, but does NOT merge stderr into stdout.
  # cd872e72: run_isolated's own `bash "$BIN" "$@" 2>&1` merges $BIN's real
  # stderr into ITS stdout before any caller-side `2>file` redirect can see
  # it -- a caller doing `run_isolated >/dev/null 2>"$DRYRUN_STDERR"` only
  # ever captures run_isolated's OWN (always-empty) stderr, so a "stderr
  # must be empty" check built that way passes VACUOUSLY regardless of what
  # $BIN actually wrote. Measured: the heredoc backtick bug this guard was
  # meant to catch (card d97659cb round, comment 39144) produced 686 bytes of
  # real stderr, and the old check still reported "ok".
  INSTALL_WSL_WATCHDOG_DISABLE_FLAG="${INSTALL_WSL_WATCHDOG_DISABLE_FLAG:-$TMP/.wsl-watchdog-disabled-absent-by-default}" \
  INSTALL_WSL_WATCHDOG_SCHTASKS_BIN="$FAKEBIN/schtasks.sh" \
  INSTALL_WSL_WATCHDOG_POWERSHELL_BIN="$FAKEBIN/powershell.sh" \
  INSTALL_WSL_WATCHDOG_WSLEXE_BIN="$FAKEBIN/wsl.sh" \
  INSTALL_WSL_WATCHDOG_WSLPATH_BIN="$FAKEBIN/wslpath.sh" \
  bash "$BIN" "$@"
}

run_isolated() { # runs $BIN with the fake-bin overrides ALWAYS set, regardless of DRY_RUN
  # Hermetic-selftest fix (card 035d02fc): without an explicit override,
  # install-wsl-watchdog.sh's own default DISABLE_FLAG resolves to
  # $INSTALL_DIR/store/.wsl-watchdog-disabled -- the REAL, gitignored,
  # host-state flag file for whichever checkout $BIN lives in. Every call
  # site below except the B2 cases relies on this function's env, not an
  # explicit override, so without a default here they would silently read
  # that live file: if it happens to exist (e.g. during a real Disable
  # window), TASK_STATE gets forced to "disabled" for cases that are
  # supposed to be exercising something else entirely (H1/H2/F1/...),
  # making them pass or fail for the wrong reason depending on live host
  # state the test never declared. Default to a scratch path that can never
  # exist unless a caller deliberately sets the var first (the B2 cases do).
  INSTALL_WSL_WATCHDOG_DISABLE_FLAG="${INSTALL_WSL_WATCHDOG_DISABLE_FLAG:-$TMP/.wsl-watchdog-disabled-absent-by-default}" \
  INSTALL_WSL_WATCHDOG_SCHTASKS_BIN="$FAKEBIN/schtasks.sh" \
  INSTALL_WSL_WATCHDOG_POWERSHELL_BIN="$FAKEBIN/powershell.sh" \
  INSTALL_WSL_WATCHDOG_WSLEXE_BIN="$FAKEBIN/wsl.sh" \
  INSTALL_WSL_WATCHDOG_WSLPATH_BIN="$FAKEBIN/wslpath.sh" \
  bash "$BIN" "$@" 2>&1
}

run_dry() { # $1 = scratch WSL_DIR
  : > "$CALL_LOG"
  INSTALL_WSL_WATCHDOG_DRY_RUN=1 \
  INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$1" \
  WSL_DISTRO_NAME="Ubuntu" \
  run_isolated
}

assert_no_real_calls() { # $1 = label
  if [ -s "$CALL_LOG" ]; then
    echo "  FAIL $1 -> a dry-run case invoked a (fake) real binary: $(cat "$CALL_LOG")"
    fail=1
  else
    echo "  ok   $1"
  fi
}

echo "install-wsl-watchdog controls"

# --- hermetic-selftest regression (card 035d02fc): a call site that does
#     NOT override INSTALL_WSL_WATCHDOG_DISABLE_FLAG must never read the
#     real, live flag file at $BIN's own natural default location
#     ($INSTALL_DIR/store/.wsl-watchdog-disabled, where $INSTALL_DIR is
#     dirname($BIN)/..) -- regardless of whether that file happens to exist
#     on this host at the time. Create it for real at that exact path, run
#     an ordinary dry-run through run_isolated with NO override, and confirm
#     it still registers (proves the default stayed hermetic); then remove
#     it and confirm the SAME case behaves identically either way.
REAL_INSTALL_DIR="$(cd "$(dirname "$BIN")/.." && pwd)"
REAL_DISABLE_FLAG="$REAL_INSTALL_DIR/store/.wsl-watchdog-disabled"
mkdir -p "$REAL_INSTALL_DIR/store"
LIVE_FLAG_PRE_EXISTED=0
[ -f "$REAL_DISABLE_FLAG" ] && LIVE_FLAG_PRE_EXISTED=1
[ "$LIVE_FLAG_PRE_EXISTED" -eq 0 ] && : > "$REAL_DISABLE_FLAG"
mkdir -p "$TMP/run_hermetic"
: > "$CALL_LOG"
OUT_HERMETIC="$(run_dry "$TMP/run_hermetic")"
[ "$LIVE_FLAG_PRE_EXISTED" -eq 0 ] && rm -f "$REAL_DISABLE_FLAG"
check "hermetic: a real live flag file at BIN's own default path is NOT read by a call site with no override" \
  "DRY-RUN: would register" "$OUT_HERMETIC"
check_absent "hermetic: the live-flag case never falls back to skipping /Create" \
  "skipping /Create" "$OUT_HERMETIC"

# --- 0. safety: dry-run must require the scratch-dir seam, not silently
#        fall through to a real-looking default -------------------------------
: > "$CALL_LOG"
OUT0="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 WSL_DISTRO_NAME=Ubuntu run_isolated)"; RC0=$?
if [ "$RC0" -ne 0 ]; then
  echo "  ok   dry-run without scratch dir refuses (exit $RC0)"
else
  echo "  FAIL dry-run without INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR did not refuse"
  fail=1
fi
assert_no_real_calls "0: scratch-dir refusal never touches a real binary"

# --- 1. basic dry-run render ---------------------------------------------
mkdir -p "$TMP/run1"
OUT="$(run_dry "$TMP/run1")"
RC=$?
PS1_PATH="$TMP/run1/MikroB/mikrob-wsl-watchdog.ps1"

if [ "$RC" -ne 0 ]; then
  echo "  FAIL install-wsl-watchdog.sh exited $RC (output: $OUT)"
  fail=1
elif [ ! -f "$PS1_PATH" ]; then
  echo "  FAIL rendered PS1 not found at $PS1_PATH (output: $OUT)"
  fail=1
else
  check "dry-run never calls the real scheduler" "DRY-RUN: would register" "$OUT"
  check_absent "dry-run never claims real registration" "registered (every 1 min" "$OUT"
  assert_no_real_calls "1: basic dry-run never touches a real binary"

  PS1_CONTENT="$(cat "$PS1_PATH")"
  PS1_CODE="$(strip_ps1_comments <<< "$PS1_CONTENT")"

  # --- F1 regression pin: the old fail mode must never reappear, on the
  #     COMMENT-STRIPPED code, and the exact restart line is pinned whole so
  #     no rewrite of it (e.g. splitting "--exec"/"/bin/true" into separate
  #     array elements instead of a contiguous substring) can slip past. -----
  check_absent "F1: '--exec /bin/true' substring is gone (raw text)" '--exec /bin/true' "$PS1_CONTENT"
  check_absent "F1: '--exec /bin/true' is gone from comment-stripped code" '--exec /bin/true' "$PS1_CODE"
  check_absent "F1: founding bug alt form '-e true' is gone from code" '-e true' "$PS1_CODE"
  check_line "F1: exact restart line pinned verbatim" \
    '    Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", $Distro, "--exec", "/bin/sleep", "infinity")' \
    "$PS1_CONTENT"

  # --- fresh-boot grace (original requirement + F follow-up) ---------------
  check "fresh-boot grace: variable declared" "\$FreshBootGraceSec" "$PS1_CONTENT"
  check "fresh-boot grace: default is 1500 (no env override)" '$FreshBootGraceSec = 1500' "$PS1_CONTENT"
  check "fresh-boot grace: skip marker logged distinctly" "SKIPPED, fresh boot" "$PS1_CONTENT"

  # --- M1 (WhiteHat2 NO-GO, comment 17766): grace clock must be the distro's
  #     own PID 1 age, not the WSL2 VM's /proc/uptime. ----------------------
  check_line "M1: grace clock reads the distro's PID 1 age (exact line)" \
    '$uptimeOut = & wsl.exe -d $Distro -u $WslUser -- ps -o etimes= -p 1 2>$null' \
    "$PS1_CONTENT"
  check_line_absent "M1: grace clock no longer calls 'cat /proc/uptime' (code)" \
    '$uptimeOut = & wsl.exe -d $Distro -u $WslUser -- cat /proc/uptime 2>$null' \
    "$PS1_CODE"
  check_line "M1: uptimeSec initialized to 0 (pin against a dropped guard)" \
    '$uptimeSec = 0' "$PS1_CONTENT"
  check_line "N10: anchored numeric-only match (pin against unanchored regex)" \
    "if (\$LASTEXITCODE -eq 0 -and \$uptimeOut -match '^\s*([0-9]+)\s*\$') { \$uptimeSec = [double]\$matches[1] }" \
    "$PS1_CONTENT"

  # --- grace decision + exit 0, pinned as a WHOLE statement so flipping the
  #     operator (-lt<->-gt), dropping the exit 0, or stubbing the condition
  #     to a constant cannot survive (WhiteHat2 17781 + cybered 17782 B1). --
  check_line "B1: grace condition pinned verbatim (direction + both bounds)" \
    'if ($uptimeSec -gt 0 -and $uptimeSec -lt $FreshBootGraceSec) {' \
    "$PS1_CODE"
  check "B1: grace branch still exits 0 after logging the skip" "exit 0" \
    "$(printf '%s\n' "$PS1_CODE" | sed -n '/if (\$uptimeSec -gt 0/,/^}/p')"

  # --- N2 (cybered 17782, MikroB 17774): grace window is upper-bounded, a
  #     boot-loop under grace must eventually count toward $fails. ---------
  # CYBERSEC GO 39120 M1b (HARD CONDITION H-1): a substring needle like
  # '$MaxFreshSkips = 50' is also a substring of '$MaxFreshSkips = 500' --
  # check_line anchors the WHOLE line so 50->500 (and any other digit
  # appended/prepended) is caught, not just a value that happens to share no
  # digits with the real one.
  check_line "N2: MaxFreshSkips bound declared (card d97659cb: re-expressed at the 1-min cadence, was 10 @ 5-min, whole-line pin)" '$MaxFreshSkips = 50' "$PS1_CONTENT"
  check_line "N2: exceeding MaxFreshSkips falls through to normal counting" \
    '  }' "$(printf '%s\n' "$PS1_CODE" | sed -n '/if (\$freshSkips -lt \$MaxFreshSkips)/,/^  }/p')"
  check "N2: boot-loop case is logged distinctly" "treating as a boot-loop" "$PS1_CONTENT"

  # N2 pin (card 035d02fc): comment 17822 measured that the ORIGINAL selftest
  # pinned only that SOME closing brace follows the grace-exceeded branch,
  # not the actual counter value written there -- a mutant that reset
  # FreshSkipCountFile to "0" instead of saturating it at $MaxFreshSkips
  # (reintroducing the exact bug the N2 fix closed: only 1 read in every
  # $MaxFreshSkips counts toward $fails during a sustained boot-loop) would
  # have survived that check. Scope to the boot-loop branch specifically (not
  # the unrelated, legitimate reset-to-0 in the $healthy block above it) and
  # pin both the correct value AND the absence of the old wrong one.
  BOOTLOOP_BRANCH="$(printf '%s\n' "$PS1_CODE" | sed -n '/treating as a boot-loop/,/^}/p')"
  check_line "N2: boot-loop branch SATURATES the skip counter at MaxFreshSkips" \
    '  Set-Content -Path $FreshSkipCountFile -Value "$MaxFreshSkips"' "$BOOTLOOP_BRANCH"
  check_line_absent "N2: boot-loop branch never resets the skip counter to 0 (the bug N2 closed)" \
    '  Set-Content -Path $FreshSkipCountFile -Value "0"' "$BOOTLOOP_BRANCH"

  # --- card d97659cb: 1-min cadence keeps the SAME ~15-min restart threshold
  check_line "MaxFails re-expressed at the 1-min cadence (exact line, ~15 min wall-clock preserved)" '$MaxFails    = 15   # consecutive fails (~15 min @ 1-min cadence) before a restart' "$PS1_CONTENT"
  check_line "MaxRestarts bound intact (exact line)" '$MaxRestarts = 3' "$PS1_CONTENT"

  # --- card 3f6bb903: holder-ensure runs on EVERY tick, before either early
  #     exit (healthy, or fresh-boot-grace skip) ---------------------------
  # CYBERED NO-GO (comment 38947, F-1/F-2): the original form called
  # `pgrep -f "sleep infinity"` directly through wsl.exe's `--` hop, which is
  # unproven and measured both ways (self-match through a non-bash parent
  # shell -> never relaunches; lost quoting -> relaunches every tick
  # unboundedly). Replaced with a dedicated, Linux-testable script invoked
  # the same way the rollback/notify scripts already are.
  check_absent "F-1/F-2 regression: the vulnerable inline pgrep form through wsl.exe's -- hop is gone" \
    'wsl.exe -d $Distro -u $WslUser -- pgrep -f "sleep infinity"' "$PS1_CONTENT"
  check_absent "F-1/F-2 regression: the old any-nonzero-relaunches condition is gone" \
    'if ($LASTEXITCODE -ne 0 -or -not $holderOut) {' "$PS1_CODE"
  check "3f6bb903: holder-ensure command variable declared" '$HolderEnsureCmd' "$PS1_CONTENT"
  check_line "3f6bb903: holder-ensure is invoked as a named script via bash -lc (same pattern as rollback/notify, nothing left for wsl.exe to mis-quote)" \
    '$holderOut = & wsl.exe -d $Distro -u $WslUser -e bash -lc $HolderEnsureCmd 2>$null' \
    "$PS1_CONTENT"
  check_line "F-2 fix (d97659cb: now also requires holderNeeded -gt 0): a relaunch requires exit=1 AND the HOLDER_MISSING marker AND a positive need, not just a nonzero exit" \
    "if (\$holderCheckExit -eq 1 -and (\$holderOut -cmatch '^HOLDER_MISSING') -and \$holderNeeded -gt 0) {" \
    "$PS1_CODE"
  check_line "F-2 fix: any other inconclusive result explicitly does NOT relaunch (fail-closed)" \
    '} else {' "$(printf '%s\n' "$PS1_CODE" | sed -n '/holderCheckExit -eq 0/,/^}/p')"
  # The holder-ensure block (lines pinned above) must appear BEFORE the
  # healthy early-exit in the rendered code -- otherwise a healthy tick would
  # never reach it, reintroducing exactly the bug this card fixes.
  HOLDER_IDX="$(printf '%s\n' "$PS1_CODE" | grep -n '\$HolderEnsureCmd 2>\$null' | head -1 | cut -d: -f1)"
  HEALTHY_EXIT_IDX="$(printf '%s\n' "$PS1_CODE" | grep -n 'if ($healthy) {' | head -1 | cut -d: -f1)"
  if [ -n "$HOLDER_IDX" ] && [ -n "$HEALTHY_EXIT_IDX" ] && [ "$HOLDER_IDX" -lt "$HEALTHY_EXIT_IDX" ]; then
    echo "  ok   3f6bb903: holder-ensure runs BEFORE the healthy early-exit (line $HOLDER_IDX < $HEALTHY_EXIT_IDX)"
  else
    echo "  FAIL 3f6bb903: holder-ensure must run before the healthy early-exit (got holder=$HOLDER_IDX healthy-exit=$HEALTHY_EXIT_IDX)"
    fail=1
  fi

  # Regression guard for the EXACT bug this delta introduced and caught on
  # its own render (markdown-style backticks in a PS1-comment inside the
  # UNQUOTED <<PS1EOF heredoc get command-substituted at render time, since a
  # heredoc body is not shell-comment-aware regardless of a leading '#').
  # A clean render must produce ZERO stderr; this would have caught it.
  # cd872e72: uses run_isolated_stderr_only, not run_isolated -- see its
  # comment for why run_isolated's own internal 2>&1 made this vacuous.
  DRYRUN_STDERR="$TMP/render-stderr.txt"
  mkdir -p "$TMP/run-stderr-check"
  : > "$CALL_LOG"
  INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run-stderr-check" \
    run_isolated_stderr_only >/dev/null 2>"$DRYRUN_STDERR"
  if [ -s "$DRYRUN_STDERR" ]; then
    echo "  FAIL heredoc-safety: dry-run produced stderr output (a backtick or \$(...) inside the PS1EOF heredoc body gets command-substituted at render time, since heredoc bodies ignore a leading '#'): $(cat "$DRYRUN_STDERR")"
    fail=1
  else
    echo "  ok   heredoc-safety: dry-run render produced zero stderr (guards against backtick/\$(...) command substitution inside the unquoted PS1EOF heredoc)"
  fi

  # cd872e72 round 2 (CYBERSEC GO 39190 L-4): a CONTROL for the heredoc-safety
  # check above. Zero stderr on a clean render is only meaningful evidence if
  # the capture path can also report NON-zero stderr when $BIN actually
  # writes to it -- otherwise a regression of run_isolated_stderr_only() back
  # to the vacuous `2>&1` form (which merges $BIN's stderr into ITS stdout
  # before any caller redirect sees it) would make the check above pass
  # silently again, with no test noticing. Point BIN at a stub that writes a
  # known string to stderr and assert the capture is non-empty.
  STUB_STDERR_BIN="$TMP/stub-forces-stderr.sh"
  cat > "$STUB_STDERR_BIN" <<'STUBEOF'
#!/usr/bin/env bash
echo "cd872e72 L-4 control: forced stderr" >&2
exit 0
STUBEOF
  chmod +x "$STUB_STDERR_BIN"
  CONTROL_STDERR="$TMP/control-stderr.txt"
  ( BIN="$STUB_STDERR_BIN"; run_isolated_stderr_only >/dev/null 2>"$CONTROL_STDERR" )
  if [ -s "$CONTROL_STDERR" ]; then
    echo "  ok   cd872e72 L-4: run_isolated_stderr_only() DOES capture real stderr from \$BIN (control -- proves the capture path works, not just that it stayed silent on a clean render)"
  else
    echo "  FAIL cd872e72 L-4: run_isolated_stderr_only() reported empty stderr even though the stub wrote to stderr -- the helper may be regressed back to the vacuous 2>&1 form"
    fail=1
  fi

  # --- CYBERSEC NO-GO F-2 / QA FAIL: relaunch cap + give-up alert -----------
  # Card d97659cb: cap re-expressed at the 1-min cadence (60 ticks/hour, was
  # 12 @ 5-min) and now charged per HOLDER PROCESS (a tick can need 2 at
  # once from the zero-holder state), so the cap value and compare also
  # changed shape (-ge count -> count+needed -gt cap).
  # CYBERSEC GO 39120 M1b (HARD CONDITION H-1): whole-line pins, not
  # substring needles -- 30->300 and 3600->36000 are both substrings of the
  # old needle and used to survive.
  check_line "F-2 fix: holder relaunch cap variable declared (re-expressed for the 1-min cadence + per-process charging, was 6)" '$MaxHolderRelaunchesPerWindow = 30' "$PS1_CONTENT"
  check_line "F-2 fix: holder relaunch window variable declared" '$HolderRelaunchWindowSec = 3600' "$PS1_CONTENT"
  check "F-2 fix: cap-notify command declared" '$HolderCapNotifyCmd' "$PS1_CONTENT"
  # cd872e72: the backtick-quoted doc fragments in these three comment lines
  # must survive rendering byte-for-byte -- the vacuous "zero stderr" check
  # above is an indirect proxy (a backtick wrapping a silent, zero-output
  # command would corrupt the text without ever producing stderr); pin the
  # actual resolved VALUE directly, per guards-that-pin-behaviour.
  check_line "cd872e72: backtick-quoted need=<n> survives in the exit-code doc comment" \
    '# TARGET_HOLDERS present, 1 = fewer (relaunch the `need=<n>` from the' "$PS1_CONTENT"
  check_line "cd872e72: backtick-quoted need=<n> survives in the holderNeeded doc comment" \
    '# own `need=<n>` field (the single source of truth already enforced by' "$PS1_CONTENT"
  check_line "cd872e72: backtick-quoted -match survives in the array-join doc comment" \
    '# a PowerShell ARRAY -- `-match` against an array returns the matching' "$PS1_CONTENT"
  # CYBERED GO 39119 F-1 / CYBERSEC GO 39120 L-5: the need= parse now joins
  # $holderOut to a plain string FIRST (PowerShell -match on an array does
  # not populate $matches), so the pin follows the real two-line shape
  # instead of the single-line form that bug fix replaced.
  check_line "d97659cb L-5/F-1 fix: holderOut is joined to a string before the need= match (array -match does not populate \$matches)" \
    "\$holderOutJoined = (\$holderOut -join ' ')" "$PS1_CONTENT"
  check "d97659cb: need= is parsed from the joined holder-ensure output" "if (\$holderOutJoined -match 'need=([0-9]+)') { \$holderNeeded = [int]\$matches[1] }" "$PS1_CONTENT"
  check_absent "d97659cb L-5/F-1 regression: the raw unjoined \$holderOut is no longer matched directly for need=" \
    "if (\$holderOut -match 'need=([0-9]+)')" "$PS1_CONTENT"
  check_line "F-2 fix (d97659cb): cap check happens before relaunching, charged by needed count not by tick" \
    '  if (($holderRelaunchCount + $holderNeeded) -gt $MaxHolderRelaunchesPerWindow) {' "$PS1_CODE"
  check_line "F-2 fix: cap-reached branch alerts instead of relaunching" \
    '      & wsl.exe -d $Distro -u $WslUser -e bash -lc $HolderCapNotifyCmd 2>$null' "$PS1_CONTENT"
  # CYBERSEC GO 39120 L-2 / CYBERED GO 39119 F-2: the notify is throttled to
  # once per window (the 1-min cadence can otherwise send ~45/hour once the
  # cap is hit, versus ~6/hour at the old 5-min cadence) -- pin the dedupe
  # key and that the window-start value is what's persisted as "notified".
  check_line "d97659cb L-2/F-2 fix: cap-notify only fires when this window hasn't been notified yet" \
    '    if ($lastNotifiedWindow -ne $holderRelaunchWindowStart) {' "$PS1_CODE"
  check_line "d97659cb L-2/F-2 fix: the notified window is persisted so the NEXT tick in the same window skips the alert" \
    '      Set-Content -Path $HolderCapNotifiedWindowFile -Value "$holderRelaunchWindowStart"' "$PS1_CODE"
  check_line "F-2 fix: a confirmed-present holder resets the relaunch cap" \
    '  Set-Content -Path $HolderRelaunchCountFile -Value "0"' "$PS1_CODE"
  check_line "d97659cb: the relaunch counter is incremented by the NEEDED count, not by a fixed 1" \
    '    $holderRelaunchCount += $holderNeeded' "$PS1_CODE"
  check_line 'd97659cb: exactly $holderNeeded holders are launched (loop bound), never a hardcoded single Start-Process' \
    '    for ($i = 0; $i -lt $holderNeeded; $i++) {' "$PS1_CODE"

  # --- CYBERED NO-GO round 3 (comment 39005, F-1 PowerShell side: P4/P6/P7/P9
  #     survived as unpinned text) -- the window-expiry compare, the count
  #     increment, and both persisted Set-Content writes had no pin at all,
  #     so a mutant on any of them kept this selftest green.
  check_line "F-1 round3: relaunch window expiry compare (-eq 0 OR elapsed -gt window)" \
    '  if ($holderRelaunchWindowStart -eq 0 -or ($nowEpoch - $holderRelaunchWindowStart) -gt $HolderRelaunchWindowSec) {' "$PS1_CODE"
  check_line "F-1 round3: new window start is persisted" \
    '    Set-Content -Path $HolderRelaunchWindowStartFile -Value "$holderRelaunchWindowStart"' "$PS1_CODE"
  # F-1 round3's old fixed "++" increment is superseded by card d97659cb's
  # "incremented by the NEEDED count" check above (+= $holderNeeded) -- that
  # check already pins this line; keeping both would just duplicate it under
  # a stale description.
  check_line "F-1 round3: incremented relaunch count is persisted" \
    '    Set-Content -Path $HolderRelaunchCountFile -Value "$holderRelaunchCount"' "$PS1_CODE"
  # The give-up alert must be reached only AFTER the counter would exceed the
  # cap, not before -- i.e. the cap check line precedes the relaunch
  # Start-Process line within the same branch.
  CAP_CHECK_IDX="$(printf '%s\n' "$PS1_CODE" | grep -n 'holderRelaunchCount + \$holderNeeded) -gt \$MaxHolderRelaunchesPerWindow' | head -1 | cut -d: -f1)"
  RELAUNCH_ACT_IDX="$(printf '%s\n' "$PS1_CODE" | grep -n 'ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")' | head -1 | cut -d: -f1)"
  if [ -n "$CAP_CHECK_IDX" ] && [ -n "$RELAUNCH_ACT_IDX" ] && [ "$CAP_CHECK_IDX" -lt "$RELAUNCH_ACT_IDX" ]; then
    echo "  ok   F-2 fix: the cap is checked BEFORE the relaunch action (line $CAP_CHECK_IDX < $RELAUNCH_ACT_IDX)"
  else
    echo "  FAIL F-2 fix: cap check must precede the relaunch action (got cap=$CAP_CHECK_IDX relaunch=$RELAUNCH_ACT_IDX)"
    fail=1
  fi

  # wsl-watchdog-holder-cap-notify.sh exists, is executable, and is a
  # zero-argument fixed-message script (same shape as its two siblings --
  # deliberately NOT parameterized, to avoid crossing the wsl.exe argument
  # boundary with free text).
  CAP_NOTIFY_SCRIPT="$(dirname "$0")/wsl-watchdog-holder-cap-notify.sh"
  if [ -x "$CAP_NOTIFY_SCRIPT" ]; then
    echo "  ok   wsl-watchdog-holder-cap-notify.sh exists and is executable"
    grep -q 'ENV_FILE="\$HOME/.claude/channels/telegram/.env"' "$CAP_NOTIFY_SCRIPT" \
      && echo "  ok   holder-cap-notify.sh reads the token from the same trusted local .env as its siblings" \
      || { echo "  FAIL holder-cap-notify.sh does not read the token from the expected .env path"; fail=1; }
  else
    echo "  FAIL wsl-watchdog-holder-cap-notify.sh not found or not executable at $CAP_NOTIFY_SCRIPT"
    fail=1
  fi

  # --- card 3f6bb903: unplanned-restart detection + alert -------------------
  check "3f6bb903: last-uptime state file declared" '$LastUptimeFile = "$StateDir\wsl-watchdog-last-uptime.txt"' "$PS1_CONTENT"
  check "3f6bb903: unplanned-restart notify command declared" '$UnplannedRestartNotifyCmd' "$PS1_CONTENT"
  check_line "3f6bb903: uptime-drop-without-our-restart condition pinned verbatim" \
    'if ($uptimeSec -gt 0 -and $lastUptime -gt 0 -and $uptimeSec -lt $lastUptime) {' \
    "$PS1_CODE"
  check_line "3f6bb903: unplanned-restart alert actually invokes the notify script" \
    '  & wsl.exe -d $Distro -u $WslUser -e bash -lc $UnplannedRestartNotifyCmd 2>$null' \
    "$PS1_CONTENT"
  check_line "3f6bb903: baseline is persisted every tick after the comparison" \
    'if ($uptimeSec -gt 0) { Set-Content -Path $LastUptimeFile -Value "$uptimeSec" }' \
    "$PS1_CONTENT"
  # The watchdog's OWN restart must zero the baseline so it never alerts on
  # its own expected uptime reset (the self-suppression this card relies on).
  RESTART_ISSUED_BRANCH="$(printf '%s\n' "$PS1_CODE" | sed -n '/RESTARTING WSL distro/,/WSL restart issued/p')"
  check_line "3f6bb903: watchdog-issued restart zeroes its own uptime baseline" \
    '    Set-Content -Path $LastUptimeFile -Value "0"' "$RESTART_ISSUED_BRANCH"
fi

# --- configurability: default vs overridden grace window -------------------
mkdir -p "$TMP/run2"
: > "$CALL_LOG"
INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run2" \
  WSL_DISTRO_NAME="Ubuntu" WSL_WATCHDOG_FRESH_BOOT_GRACE_SEC=777 run_isolated >/dev/null 2>&1
PS1_PATH2="$TMP/run2/MikroB/mikrob-wsl-watchdog.ps1"
if [ -f "$PS1_PATH2" ]; then
  check "fresh-boot grace: custom value honored" '$FreshBootGraceSec = 777' "$(cat "$PS1_PATH2")"
else
  echo "  FAIL custom-grace run did not render a PS1"
  fail=1
fi
assert_no_real_calls "custom-grace dry-run never touches a real binary"

# --- idempotency: a second dry-run on the same scratch dir re-renders, does
#     not error (mirrors the script's documented idempotent re-run contract) -
OUT3="$(run_dry "$TMP/run1")"; RC3=$?
[ "$RC3" -eq 0 ] && echo "  ok   dry-run is idempotent (second run exit 0)" || { echo "  FAIL second dry-run exited $RC3"; fail=1; }
assert_no_real_calls "idempotent re-run never touches a real binary"

# --- H1 (WhiteHat2 NO-GO, comment 17766): an existing, Disabled task must
#     never be silently re-enabled by /Create /F -- the registration step is
#     skipped entirely when the (simulated end-to-end) state is "disabled". -
mkdir -p "$TMP/run_h1"
: > "$CALL_LOG"
OUT_H1="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_h1" \
  INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE=disabled WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "H1: disabled-task mock skips /Create" "skipping /Create" "$OUT_H1"
check_absent "H1: disabled-task mock never claims a would-register line" "DRY-RUN: would register" "$OUT_H1"
assert_no_real_calls "H1: disabled-task mock never touches a real binary"

# --- H1' (WhiteHat2 delta NO-GO, comment 17781): an "unknown" (ambiguous or
#     failed query) state must ALSO skip /Create, never fall through to
#     "ready" -- that fail-open direction is the dangerous one. ------------
mkdir -p "$TMP/run_h1u"
: > "$CALL_LOG"
OUT_H1U="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_h1u" \
  INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE=unknown WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "H1': unknown-state mock skips /Create (fail-closed)" "skipping /Create" "$OUT_H1U"
check_absent "H1': unknown-state mock never claims a would-register line" "DRY-RUN: would register" "$OUT_H1U"
assert_no_real_calls "H1': unknown-state mock never touches a real binary"

# --- H1' real parse branch (WhiteHat2 17781: "the real parse branch is not
#     tested at all"): classify_task_state() is a pure function, called
#     directly via the script's own CLI-selftest hook with synthetic
#     English/non-English/empty/error-text samples, independent of the
#     DRY_RUN end-to-end seam and of any real schtasks.exe call. -----------
classify() { INSTALL_WSL_WATCHDOG_CLASSIFY_SELFTEST=1 bash "$BIN" "$1" <<< "$2"; }
[ "$(classify 0 '<?xml version="1.0"?><Task><Settings><Enabled>false</Enabled></Settings></Task>')" = "disabled" ] \
  && echo "  ok   H1'-classify: English XML Enabled=false -> disabled" \
  || { echo "  FAIL H1'-classify: English XML Enabled=false did not classify as disabled"; fail=1; }
[ "$(classify 0 '<?xml version="1.0"?><Task><Settings><Enabled>true</Enabled></Settings></Task>')" = "ready" ] \
  && echo "  ok   H1'-classify: English XML Enabled=true -> ready" \
  || { echo "  FAIL H1'-classify: English XML Enabled=true did not classify as ready"; fail=1; }
[ "$(classify 1 '')" = "not-found" ] \
  && echo "  ok   H1'-classify: failed query + empty output -> not-found" \
  || { echo "  FAIL H1'-classify: failed+empty query did not classify as not-found"; fail=1; }
[ "$(classify 1 'ERROR: Access is denied.')" = "unknown" ] \
  && echo "  ok   H1'-classify: failed query + error text -> unknown (not ready, not disabled)" \
  || { echo "  FAIL H1'-classify: error-text query did not classify as unknown"; fail=1; }
[ "$(classify 0 'Scheduled Task State:    Disabled')" = "unknown" ] \
  && echo "  ok   H1'-classify: localized /FO LIST text (no <Enabled> tag) -> unknown, by design (XML-only parse, H1')" \
  || { echo "  FAIL H1'-classify: /FO LIST-style text did not classify as unknown"; fail=1; }
[ "$(classify 0 'Ütemezett feladat állapota: Letiltva')" = "unknown" ] \
  && echo "  ok   H1'-classify: Hungarian localized text with NO <Enabled> tag -> unknown, never silently ready" \
  || { echo "  FAIL H1'-classify: Hungarian text (no <Enabled> tag) did not classify as unknown"; fail=1; }
[ "$(classify 0 '')" = "unknown" ] \
  && echo "  ok   H1'-classify: rc=0 but empty output (e.g. 'query empty -> ready' mutant target) -> unknown, not ready" \
  || { echo "  FAIL H1'-classify: rc=0 empty output did not classify as unknown"; fail=1; }

# --- cd872e72 (blocks d97659cb live install, backend3 msg 25088): the live
#     MikroB-WSL-Watchdog task's real XML has NO <Enabled> tag at all --
#     Task Scheduler's schema default for Settings/Enabled is true, and
#     Windows omits the element when it was never explicitly toggled. The
#     classifier must treat an ABSENT <Enabled> as "ready" when the rest of
#     the document is well-formed (closed <Settings> and root <Task>), but
#     keep failing closed on anything that is not demonstrably well-formed. -
WELLFORMED_NO_ENABLED='<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo></RegistrationInfo>
  <Principals></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Triggers></Triggers>
  <Actions Context="Author"></Actions>
</Task>'
[ "$(classify 0 "$WELLFORMED_NO_ENABLED")" = "ready" ] \
  && echo "  ok   cd872e72-classify: well-formed XML with NO <Enabled> tag at all -> ready (schema default true, measured live on MikroB-WSL-Watchdog)" \
  || { echo "  FAIL cd872e72-classify: well-formed XML with absent <Enabled> did not classify as ready"; fail=1; }

TRUNCATED_NO_ENABLED='<?xml version="1.0"?><Task><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'
[ "$(classify 0 "$TRUNCATED_NO_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72-classify: truncated XML (Settings/Task never closed), no <Enabled> tag -> unknown, never ready" \
  || { echo "  FAIL cd872e72-classify: truncated XML with absent <Enabled> incorrectly classified (expected unknown)"; fail=1; }

MINIMAL_TRUNCATED='<?xml version="1.0"?><Task><Settings>'
[ "$(classify 0 "$MINIMAL_TRUNCATED")" = "unknown" ] \
  && echo "  ok   cd872e72-classify: minimally truncated XML (Settings opened, nothing closed) -> unknown" \
  || { echo "  FAIL cd872e72-classify: minimally truncated XML incorrectly classified (expected unknown)"; fail=1; }

GARBLED_ENABLED='<?xml version="1.0"?><Task><Settings><Enabled>maybe</Enabled></Settings></Task>'
[ "$(classify 0 "$GARBLED_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72-classify: <Enabled> tag present with a non-true/false value -> unknown, never defaults to ready" \
  || { echo "  FAIL cd872e72-classify: garbled <Enabled> value did not classify as unknown"; fail=1; }

[ "$(classify 1 "$WELLFORMED_NO_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72-classify: rc!=0 even with well-formed absent-Enabled XML -> unknown, never ready (matches the existing Enabled=true rc-gate)" \
  || { echo "  FAIL cd872e72-classify: rc!=0 well-formed absent-Enabled XML did not classify as unknown"; fail=1; }

# --- cd872e72 round 2 (MikroB 25151, CYBERSEC GO 39190 L-1): "absent" must
#     mean the WORD Enabled does not occur ANYWHERE, in any spelling -- the
#     round-1 fix only rejected the one literal substring <Enabled>, so a
#     differently-spelled tag that still means the same thing fell through
#     to ready. Each of these mentions "Enabled" but is neither the exact
#     <Enabled>true</Enabled> nor <Enabled>false</Enabled> -- must stay
#     unknown, never ready. ---------------------------------------------
SPACED_ENABLED='<?xml version="1.0"?><Task><Settings><Enabled >false</Enabled></Settings></Task>'
[ "$(classify 0 "$SPACED_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72 L-1: '<Enabled >false</Enabled>' (space before '>') -> unknown, not ready" \
  || { echo "  FAIL cd872e72 L-1: spaced Enabled tag did not classify as unknown"; fail=1; }

SELFCLOSING_ENABLED='<?xml version="1.0"?><Task><Settings><Enabled/></Settings></Task>'
[ "$(classify 0 "$SELFCLOSING_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72 L-1: self-closing '<Enabled/>' -> unknown, not ready" \
  || { echo "  FAIL cd872e72 L-1: self-closing Enabled tag did not classify as unknown"; fail=1; }

PREFIXED_ENABLED='<?xml version="1.0"?><Task><Settings><t:Enabled>false</t:Enabled></Settings></Task>'
[ "$(classify 0 "$PREFIXED_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72 L-1: namespaced '<t:Enabled>' -> unknown, not ready" \
  || { echo "  FAIL cd872e72 L-1: namespaced Enabled tag did not classify as unknown"; fail=1; }

ATTR_ENABLED='<?xml version="1.0"?><Task><Settings><Enabled xml:space="preserve">false</Enabled></Settings></Task>'
[ "$(classify 0 "$ATTR_ENABLED")" = "unknown" ] \
  && echo "  ok   cd872e72 L-1: attribute-bearing Enabled tag -> unknown, not ready" \
  || { echo "  FAIL cd872e72 L-1: attribute-bearing Enabled tag did not classify as unknown"; fail=1; }

# --- cd872e72 round 2 (CYBERSEC GO 39190 L-3): the four well-formedness
#     clauses pinned INDIVIDUALLY. The round-1 truncation fixtures dropped
#     BOTH closers together, so removing any ONE clause from the AND chain
#     left the other masking it (K4-K7 survived mutation testing). Each
#     fixture here holds exactly 3 of the 4 clauses true and 1 false. ------
NO_SETTINGS_OPEN='</Settings><Task></Task>'
[ "$(classify 0 "$NO_SETTINGS_OPEN")" = "unknown" ] \
  && echo "  ok   cd872e72 L-3: missing '<Settings>' opener alone (other 3 clauses true) -> unknown" \
  || { echo "  FAIL cd872e72 L-3: missing <Settings> opener did not classify as unknown"; fail=1; }

NO_SETTINGS_CLOSE='<Settings><Task></Task>'
[ "$(classify 0 "$NO_SETTINGS_CLOSE")" = "unknown" ] \
  && echo "  ok   cd872e72 L-3: missing '</Settings>' closer alone (other 3 clauses true) -> unknown" \
  || { echo "  FAIL cd872e72 L-3: missing </Settings> closer did not classify as unknown"; fail=1; }

NO_TASK_OPEN='<Settings></Settings></Task>'
[ "$(classify 0 "$NO_TASK_OPEN")" = "unknown" ] \
  && echo "  ok   cd872e72 L-3: missing '<Task' opener alone (other 3 clauses true) -> unknown" \
  || { echo "  FAIL cd872e72 L-3: missing <Task opener did not classify as unknown"; fail=1; }

NO_TASK_CLOSE='<Settings></Settings><Task>'
[ "$(classify 0 "$NO_TASK_CLOSE")" = "unknown" ] \
  && echo "  ok   cd872e72 L-3: missing '</Task>' closer alone (other 3 clauses true) -> unknown" \
  || { echo "  FAIL cd872e72 L-3: missing </Task> closer did not classify as unknown"; fail=1; }

TRUE_RC_NONZERO='<?xml version="1.0"?><Task><Settings><Enabled>true</Enabled></Settings></Task>'
[ "$(classify 1 "$TRUE_RC_NONZERO")" = "unknown" ] \
  && echo "  ok   cd872e72 L-3: <Enabled>true</Enabled> with rc!=0 -> unknown, not ready (rc gate on the true branch pinned)" \
  || { echo "  FAIL cd872e72 L-3: Enabled=true with nonzero rc did not classify as unknown"; fail=1; }

# --- B2 (MikroB 17774 + cybered 17782): a persistent, version-controlled
#     disable flag must win over ANY query result, including a mocked
#     end-to-end "ready" state. --------------------------------------------
mkdir -p "$TMP/run_b2"
: > "$TMP/.wsl-watchdog-disabled"
: > "$CALL_LOG"
OUT_B2="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_b2" \
  INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE=ready \
  INSTALL_WSL_WATCHDOG_DISABLE_FLAG="$TMP/.wsl-watchdog-disabled" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "B2: persistent disable flag overrides a 'ready' query mock" "skipping /Create" "$OUT_B2"
check_absent "B2: persistent disable flag never claims a would-register line" "DRY-RUN: would register" "$OUT_B2"
assert_no_real_calls "B2: disable-flag case never touches a real binary"
rm -f "$TMP/.wsl-watchdog-disabled"
mkdir -p "$TMP/run_b2b"
: > "$CALL_LOG"
OUT_B2B="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_b2b" \
  INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE=ready \
  INSTALL_WSL_WATCHDOG_DISABLE_FLAG="$TMP/.wsl-watchdog-disabled-does-not-exist" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "B2: without the flag, a 'ready' mock registers normally (no over-blocking)" "DRY-RUN: would register" "$OUT_B2B"

# --- H2 (WhiteHat2 NO-GO, comment 17766): DRY_RUN fail-open on a non-"1"
#     truthy value is closed -- "true"/"yes" must behave identically to "1",
#     never fall through to the real-install branch. ------------------------
mkdir -p "$TMP/run_h2_true"
: > "$CALL_LOG"
OUT_H2T="$(INSTALL_WSL_WATCHDOG_DRY_RUN=true INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_h2_true" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_H2T=$?
check "H2: DRY_RUN=true is treated as dry-run" "DRY-RUN: would register" "$OUT_H2T"
[ "$RC_H2T" -eq 0 ] && echo "  ok   H2: DRY_RUN=true exits 0" || { echo "  FAIL H2: DRY_RUN=true exited $RC_H2T"; fail=1; }
assert_no_real_calls "H2: DRY_RUN=true never touches a real binary"

# H2bad: an unrecognized DRY_RUN value must refuse via the SELECTOR itself --
# WhiteHat2 17781 measured that without a valid scratch dir, this exits 1 for
# the WRONG reason (the unrelated ":?" unset-var check), masking a selector
# that silently treats "maybe" as real. Give it a valid scratch dir (so only
# the selector can refuse) AND the hermetic fake binaries (so if the selector
# IS broken, the run still cannot reach a real binary) -- both layers.
mkdir -p "$TMP/run_h2bad"
: > "$CALL_LOG"
OUT_H2BAD="$(INSTALL_WSL_WATCHDOG_DRY_RUN=maybe INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="$TMP/run_h2bad" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_H2BAD=$?
[ "$RC_H2BAD" -ne 0 ] && echo "  ok   H2: unrecognized DRY_RUN value refuses (exit $RC_H2BAD)" || { echo "  FAIL H2: unrecognized DRY_RUN value did not refuse"; fail=1; }
check "H2: refusal names the selector, not an unrelated scratch-dir error" "not a recognized boolean" "$OUT_H2BAD"
assert_no_real_calls "H2: unrecognized-value refusal never touches a real binary (even with a valid scratch dir)"

# H2c: a scratch dir under /mnt/ must be refused even with DRY_RUN=1, and a
# lexical escape ("/tmp/../mnt/...") must be caught too (cybered N9, 17782).
: > "$CALL_LOG"
OUT_H2MNT="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="/mnt/c/not-really-fake" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_H2MNT=$?
[ "$RC_H2MNT" -ne 0 ] && echo "  ok   H2: /mnt/ scratch dir refuses (exit $RC_H2MNT)" || { echo "  FAIL H2: /mnt/ scratch dir did not refuse"; fail=1; }
assert_no_real_calls "H2: /mnt/ scratch dir refusal never touches a real binary"
# cybered N9 (comment 17806): pin the actual REFUSAL MESSAGE, not just the
# exit code + absent-directory -- on this host a mutant that deletes the
# realpath guard still exits non-zero because mkdir fails under the
# root-owned real /mnt, which made the OLD assertion pass for the wrong
# reason (the exact trap the H2bad fix already closed once).
check "H2: /mnt/ refusal names the real path, not a coincidental mkdir failure" "resolves under /mnt/" "$OUT_H2MNT"

OUT_H2MNT2="$(INSTALL_WSL_WATCHDOG_DRY_RUN=1 INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR="/tmp/../mnt/n9-escape-probe" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_H2MNT2=$?
[ "$RC_H2MNT2" -ne 0 ] && echo "  ok   N9: lexical /mnt/ escape ('/tmp/../mnt/...') refuses (exit $RC_H2MNT2)" || { echo "  FAIL N9: lexical /mnt/ escape was not caught"; fail=1; }
[ ! -e "/mnt/n9-escape-probe" ] && echo "  ok   N9: escape probe directory was never created under real /mnt" || { echo "  FAIL N9: /mnt/n9-escape-probe exists -- the escape was not caught in time"; fail=1; }
check "N9: escape refusal names the real path too" "resolves under /mnt/" "$OUT_H2MNT2"

# --- F1 (cybered NO-GO, comment 17806, BLOCKING): under `set -e`, a failing
#     query (task does not exist, rc!=0) used to abort the WHOLE installer at
#     the `TASK_QUERY_OUT="$(...)"` assignment, before classify_task_state()
#     or the registration decision ever ran -- a fresh install, or
#     re-registering a deleted task, could never succeed. These three cases
#     exercise the REAL query->classify->register wiring end to end (not
#     just the DRYRUN_TASK_STATE shortcut used above), with a fake schtasks
#     standing in for the three real states. ---------------------------------
: > "$CALL_LOG"
OUT_F1_NOTFOUND="$(FAKE_TASK_MODE=notfound WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_F1_NOTFOUND=$?
[ "$RC_F1_NOTFOUND" -eq 0 ] && echo "  ok   F1: non-existent task (rc!=0, empty query) no longer aborts the installer" \
  || { echo "  FAIL F1: non-existent-task case exited $RC_F1_NOTFOUND (set -e abort regression?) -- $OUT_F1_NOTFOUND"; fail=1; }
check "F1: non-existent task DOES register (self-heal/fresh-install path works)" "registered (every 1 min" "$OUT_F1_NOTFOUND"
CREATE_CALLS_NOTFOUND="$(grep -c '^schtasks /Create' "$CALL_LOG")"
[ "$CREATE_CALLS_NOTFOUND" = "1" ] && echo "  ok   F1: exactly one /Create call for a non-existent task" \
  || { echo "  FAIL F1: expected exactly 1 /Create call for a non-existent task, got $CREATE_CALLS_NOTFOUND"; fail=1; }

# CYBERSEC GO 39120 M1/HARD CONDITION H-1 (card d97659cb): the success
# MESSAGE text ("registered (every 1 min") is a fixed echo that does not
# depend on the argument actually handed to schtasks -- a regression that
# keeps that message but registers at the OLD 5-minute cadence (MaxFails=15
# would then mean a ~75-minute restart threshold, not ~15) would pass every
# check above. Pin the REAL argument in the REAL /Create call, read back
# from the fake schtasks' own call log.
grep -qF 'SC MINUTE /MO 1' "$CALL_LOG" \
  && echo "  ok   d97659cb H-1: the real /Create call for a fresh install carries '/SC MINUTE /MO 1' (not just the success message)" \
  || { echo "  FAIL d97659cb H-1: real /Create call did not carry /SC MINUTE /MO 1 -- log: $(cat "$CALL_LOG")"; fail=1; }

: > "$CALL_LOG"
OUT_F1_ENABLED="$(FAKE_TASK_MODE=enabled WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "F1: an existing, enabled task still re-registers (idempotent refresh)" "registered (every 1 min" "$OUT_F1_ENABLED"
[ "$(grep -c '^schtasks /Create' "$CALL_LOG")" = "1" ] && echo "  ok   F1: exactly one /Create call for an enabled task" \
  || { echo "  FAIL F1: enabled-task case did not call /Create exactly once"; fail=1; }

: > "$CALL_LOG"
OUT_F1_DISABLED="$(FAKE_TASK_MODE=disabled WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "F1: an existing, disabled task still skips /Create (H1 unaffected by the F1 fix)" "skipping /Create" "$OUT_F1_DISABLED"
[ "$(grep -c '^schtasks /Create' "$CALL_LOG")" = "0" ] && echo "  ok   F1: zero /Create calls for a disabled task" \
  || { echo "  FAIL F1: disabled-task case called /Create (should be 0)"; fail=1; }

# CYBERSEC GO 39120 M1/HARD CONDITION H-1, remaining two of the three /MO
# occurrences cybered's Q5 mutant flipped at once (the real /Create call is
# pinned above): the dry-run echo, and the manual-fallback echo printed when
# schtasks /Create itself fails.
mkdir -p "$TMP/run_h1_dryrun"
: > "$CALL_LOG"
OUT_H1_DRYRUN="$(run_dry "$TMP/run_h1_dryrun")"
check "d97659cb H-1: the dry-run echoed command carries the real schtasks argument, not just 'DRY-RUN: would register'" \
  "/SC MINUTE /MO 1" "$OUT_H1_DRYRUN"

: > "$CALL_LOG"
OUT_CREATE_FAIL="$(FAKE_TASK_MODE=notfound FAKE_CREATE_MODE=fail WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "d97659cb H-1: the manual-fallback message (schtasks /Create failed) also carries /SC MINUTE /MO 1" \
  "/SC MINUTE /MO 1" "$OUT_CREATE_FAIL"
check "d97659cb H-1: the manual-fallback path is actually reached on a /Create failure" \
  "warn: schtasks registration failed" "$OUT_CREATE_FAIL"

# --- N-iso (cybered NO-GO, comment 17806, incident 21:01:13): the real
#     wslpath + mkdir path must ALSO refuse a /mnt/-resolving target when
#     test-mode overrides are active, even though DRY_RUN correctly selected
#     the real branch here (this guards the case where a fake
#     powershell/DRY_RUN-selector defect, not this test, is the thing that is
#     broken). ------------------------------------------------------------
: > "$CALL_LOG"
OUT_NISO="$(FAKE_TASK_MODE=notfound FAKE_WSLPATH_OUT="/mnt/n-iso-escape-probe" \
  WSL_DISTRO_NAME="Ubuntu" run_isolated)"; RC_NISO=$?
[ "$RC_NISO" -ne 0 ] && echo "  ok   N-iso: real wslpath resolving under /mnt/ is refused (exit $RC_NISO)" \
  || { echo "  FAIL N-iso: a /mnt/-resolving wslpath output was NOT refused"; fail=1; }
check "N-iso: refusal names the test-mode override and the real path" "test-mode binary override" "$OUT_NISO"
[ ! -e "/mnt/n-iso-escape-probe" ] && echo "  ok   N-iso: escape probe directory was never created under real /mnt" \
  || { echo "  FAIL N-iso: /mnt/n-iso-escape-probe exists -- the real-path escape was not caught"; fail=1; }
# powershell/wslpath ARE expected to be called here (hermetically, via the
# fakes) to reach the point where the /mnt/ resolution is discovered; the
# guarantee this case is actually proving is that schtasks is NEVER reached.
[ "$(grep -c '^schtasks ' "$CALL_LOG")" = "0" ] && echo "  ok   N-iso: refusal happens before any schtasks call" \
  || { echo "  FAIL N-iso: a schtasks call happened before the /mnt/ refusal"; fail=1; }

# --- X1-X5 (cybered NO-GO, comment 17806, scope: not blocking but pinned so
#     a future change notices): the PS1's OTHER decision comparators, beyond
#     the grace window (B1) already pinned above. ---------------------------
if [ -f "$PS1_PATH" ]; then
  PS1_CODE_X="$(strip_ps1_comments < "$PS1_PATH")"
  check_line "X1: restart threshold uses -ge (not -gt)" 'if ($fails -ge $MaxFails) {' "$PS1_CODE_X"
  check_line "X2: restart-attempt bound uses -le (not -lt)" '  if ($restarts -le $MaxRestarts) {' "$PS1_CODE_X"
  check_line "X3: healthy requires BOTH exit-0 AND OK-match (-and, not -or)" "\$healthy = (\$probeExit -eq 0) -and (\$out -cmatch '^OK')" "$PS1_CODE_X"
  check_absent "OK-match fail-open: case-insensitive unanchored -match is gone from code" '-match "OK"' "$PS1_CODE_X"
  check_absent "OK-match fail-open: raw text never reintroduces the loose match either" '-match "OK"' "$PS1_CONTENT"
  check_line "X4: the wedged distro is actually terminated before relaunch" '    & wsl.exe --terminate $Distro 2>$null' "$PS1_CODE_X"
  check_line "X5: a healthy read resets the restart-count state" '  Set-Content -Path $RestartCountFile -Value "0"' "$PS1_CODE_X"
fi

# --- card b736f51a: CreateInstance-timeout escalation + out-of-VM Telegram
#     alert (incident 2026-11-25, VM-level wedge that 'wsl --terminate' never
#     recovered). ---------------------------------------------------------
if [ -f "$PS1_PATH" ]; then
  PS1_CODE_B=${PS1_CODE_X:-$(strip_ps1_comments < "$PS1_PATH")}
  PS1_RAW_B="$(cat "$PS1_PATH")"

  check "b736f51a: probe call now captures stderr in the same native invocation" \
    '$raw = & wsl.exe -d $Distro -u $WslUser -- $Probe 2>&1' "$PS1_RAW_B"
  check "b736f51a: CreateInstance/timeout detector declared" '$createInstanceTimeout' "$PS1_RAW_B"
  check_line "b736f51a: detector classifies on BOTH streams (F-1, comment 41640: the error text can land in stdout, not just the ErrorRecord stream)" \
    "\$createInstanceTimeout = Test-WslCreateInstanceTimeout(\"\$out\`n\$probeErr\")" \
    "$PS1_RAW_B"
  check "b736f51a: a detected timeout escalates to wsl --shutdown" '& wsl.exe --shutdown 2>$null' "$PS1_RAW_B"
  check "b736f51a: tier 2 escalation restarts the WslService" 'Restart-Service -Name "WslService" -Force -ErrorAction Stop' "$PS1_RAW_B"
  check "b736f51a: escalation tier state persists across ticks" '$EscalationTierFile' "$PS1_RAW_B"
  check_line "b736f51a: a healthy read resets the escalation tier too" \
    '  Set-Content -Path $EscalationTierFile -Value "0"' "$PS1_CODE_B"

  # F-1 (CYBERSEC NO-GO 41640, comment 41640): the classifier is extracted
  # into its own dot-sourceable, side-effect-free file specifically so a
  # REAL PowerShell process can call it with synthetic input -- a text pin
  # on the regex cannot prove the function actually matches real,
  # NUL-corrupted wsl.exe output (measured live: every character of
  # wsl.exe's own error print arrives followed by a literal NUL byte).
  #
  # L-1 fix (Fix-Direction 42168/42170 point 5, QA2 FAIL 42165): "rendered"
  # and "interop available" used to be ONE combined condition, so an
  # installer regression that stopped rendering CLASSIFIERS_PATH fell into
  # the SAME branch as "this host just lacks interop" and printed an
  # indistinguishable "ok ... SKIPPED" -- a real bug would have passed
  # silently. Split: rendering is asserted FIRST and FAILS loudly on its own,
  # independent of whether interop happens to be available; only interop
  # availability itself may legitimately skip, and that skip is worded so it
  # cannot be mistaken for a pass at a glance.
  CLASSIFIERS_PATH="$(dirname "$PS1_PATH")/mikrob-wsl-watchdog-classifiers.ps1"
  if [ ! -f "$CLASSIFIERS_PATH" ]; then
    echo "  FAIL b736f51a F-1: the classifier file was not rendered at all ($CLASSIFIERS_PATH missing) -- this must FAIL, not be read as an interop skip (L-1)"
    fail=1
  elif [ -x "$REAL_PWSH" ] && [ -n "$SELFTEST_SCRATCH_WSL" ]; then
    CLASSIFIER_PROBE_WIN="$TMP/classifier-probe.ps1"
    CLASSIFIER_STAGE_WIN="${SELFTEST_SCRATCH_WSL}/mikrob-watchdog-classifiers-selftest-$$.ps1"
    cp "$CLASSIFIERS_PATH" "$CLASSIFIER_STAGE_WIN"
    cat > "$CLASSIFIER_PROBE_WIN" <<EOF
. "$(wslpath -w "$CLASSIFIER_STAGE_WIN" 2>/dev/null)"
\$real = "Hiba: Wsl/Service/CreateInstance/0x800705b4 (idotullepes)"
\$nulLaced = (\$real.ToCharArray() | ForEach-Object { "\$_" + [char]0 }) -join ''
Write-Output "CI=\$(Test-WslCreateInstanceTimeout(\$nulLaced))"
Write-Output "OK=\$(Test-WslCreateInstanceTimeout('OK'))"
EOF
    PROBE_OUT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$CLASSIFIER_PROBE_WIN")" 2>/dev/null)"
    check "b736f51a F-1 (real behavioral): a NUL-interleaved CreateInstance sample is classified True" "CI=True" "$PROBE_OUT"
    check "b736f51a F-1 (real behavioral): a clean healthy 'OK' is classified False" "OK=False" "$PROBE_OUT"

    # Mutant M1 (CYBERSEC NO-GO 41640): revert the NUL-strip -- must flip the
    # CreateInstance sample's verdict to False, proving the test above is
    # load-bearing (a classifier that forgot to strip NULs would stay green
    # on a text-only pin, since the regex itself is still correct).
    MUTANT_STAGE_WIN="${SELFTEST_SCRATCH_WSL}/mikrob-watchdog-classifiers-mutant-$$.ps1"
    sed "s/\$clean = \$combinedText -replace \[char\]0, ''/\$clean = \$combinedText/" \
      "$CLASSIFIERS_PATH" > "$TMP/classifier-mutant.ps1"
    cp "$TMP/classifier-mutant.ps1" "$MUTANT_STAGE_WIN"
    cat > "$TMP/classifier-mutant-probe.ps1" <<EOF
. "$(wslpath -w "$MUTANT_STAGE_WIN" 2>/dev/null)"
\$real = "Hiba: Wsl/Service/CreateInstance/0x800705b4 (idotullepes)"
\$nulLaced = (\$real.ToCharArray() | ForEach-Object { "\$_" + [char]0 }) -join ''
Write-Output "CI=\$(Test-WslCreateInstanceTimeout(\$nulLaced))"
EOF
    MUTANT_OUT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/classifier-mutant-probe.ps1")" 2>/dev/null)"
    case "$MUTANT_OUT" in
      *"CI=False"*) echo "  ok   b736f51a F-1 mutant M1: removing the NUL-strip flips the verdict to False, proving the real test is load-bearing" ;;
      *) echo "  FAIL b736f51a F-1 mutant M1: removing the NUL-strip did NOT change the verdict (got '$MUTANT_OUT') -- the behavioral test above is vacuous"; fail=1 ;;
    esac
    rm -f "$CLASSIFIER_STAGE_WIN" "$MUTANT_STAGE_WIN"
  else
    echo "  SKIP (not a pass) b736f51a F-1 (real behavioral): real Windows PowerShell interop not reachable on this host -- text-pin checks above still cover the regex unconditionally, rendering itself was already asserted above"
  fi

  # Ordering: the CreateInstance check must run BEFORE the $MaxFails/$restarts
  # counting logic (it is a stronger, more specific signal and must not wait
  # through a full MaxFails cycle before acting).
  CI_LINE="$(grep -n 'createInstanceTimeout = ' "$PS1_PATH" | head -1 | cut -d: -f1)"
  MAXFAILS_LINE="$(grep -n 'if (\$fails -ge \$MaxFails)' "$PS1_PATH" | head -1 | cut -d: -f1)"
  if [ -n "$CI_LINE" ] && [ -n "$MAXFAILS_LINE" ] && [ "$CI_LINE" -lt "$MAXFAILS_LINE" ]; then
    echo "  ok   b736f51a: CreateInstance-timeout check precedes the MaxFails counting branch"
  else
    echo "  FAIL b736f51a: CreateInstance-timeout check (line $CI_LINE) does not precede MaxFails counting (line $MAXFAILS_LINE)"
    fail=1
  fi

  # Telegram alert function: must never pass the bot token (or the assembled
  # URI containing it) to Log() -- only $text (a fixed, hardcoded alert
  # string) ever reaches Log inside Send-WindowsTelegramAlert.
  ALERT_FN="$(printf '%s\n' "$PS1_CODE_B" | sed -n '/function Send-WindowsTelegramAlert/,/^}/p')"
  check "b736f51a: alert function reads token from a Windows-side config file, not an argument" \
    'Get-Content $TelegramConfigFile -Raw | ConvertFrom-Json' "$ALERT_FN"
  check "b736f51a: a missing config logs and returns instead of failing hard" 'return' "$ALERT_FN"

  # F-5 (CYBERSEC NO-GO 41640): a deny-list of 2 known-secret-bearing
  # variables ($uri, $cfg) only catches those two literal names -- any OTHER
  # expression that happens to embed the token (e.g. a future '$text, $uri'
  # or string-building change) would sail through unnoticed. Allow-list
  # instead: every Log call inside this function must be byte-for-byte one
  # of a fixed, enumerated set of known-safe lines; anything else is a FAIL.
  ALERT_ALLOWED_LOG_1='Log "out-of-VM Telegram alert SKIPPED: config missing ($TelegramConfigFile) -- provision token+chat_id there"'
  ALERT_ALLOWED_LOG_2='Log "out-of-VM Telegram alert sent"'
  ALERT_ALLOWED_LOG_3='Log "out-of-VM Telegram alert FAILED: $($_.Exception.Message)"'
  ALERT_LOG_LINES="$(printf '%s\n' "$ALERT_FN" | grep -o 'Log ".*"$')"
  ALERT_LOG_BAD=0
  while IFS= read -r logline; do
    [ -z "$logline" ] && continue
    case "$logline" in
      "$ALERT_ALLOWED_LOG_1"|"$ALERT_ALLOWED_LOG_2"|"$ALERT_ALLOWED_LOG_3") : ;;
      *) echo "  FAIL b736f51a F-5: Log call not in the allow-list (could be logging the token): '$logline'"; ALERT_LOG_BAD=1; fail=1 ;;
    esac
  done <<<"$ALERT_LOG_LINES"
  [ "$ALERT_LOG_BAD" -eq 0 ] && echo "  ok   b736f51a F-5: every Log call in Send-WindowsTelegramAlert is byte-exact one of the enumerated safe lines (allow-list, not deny-list)"

  # One alert call per escalation action (tier 1, tier 2, give-up) -- not a
  # flood. Count call sites, not log lines, since each is reached at most once
  # per tick by construction (mutually exclusive if/elseif/else branches).
  ALERT_CALLS="$(printf '%s\n' "$PS1_CODE_B" | grep -c 'Send-WindowsTelegramAlert "MikroB WSL watchdog')"
  [ "$ALERT_CALLS" -ge 5 ] && echo "  ok   b736f51a: an alert is wired into every escalation branch ($ALERT_CALLS call sites)" \
    || { echo "  FAIL b736f51a: expected >=5 Send-WindowsTelegramAlert call sites (immediate CI-timeout tier1/tier2/giveup + exhausted-restarts tier1/tier2/giveup), found $ALERT_CALLS"; fail=1; }

  # F-6 (CYBERSEC NO-GO 41640): a substring "check" across the WHOLE file
  # cannot notice a mutation to ONE of several structurally-duplicated call
  # sites, because the UNMUTATED sibling occurrence keeps the substring
  # present overall -- mutants M2 (tier value swapped at one site), M4
  # (Restart-Service swapped for Stop-Service at one site) and M5 (a
  # '$tier -lt 1' guard disabled at one site) all survived the old pin.
  # Fix: count occurrences exactly, so a mutation at EITHER site changes the
  # count and is caught, not masked by its sibling.
  RS_COUNT="$(grep -c 'Restart-Service -Name "WslService" -Force -ErrorAction Stop' "$PS1_PATH")"
  SS_COUNT="$(grep -c 'Stop-Service -Name "WslService"' "$PS1_PATH")"
  if [ "$RS_COUNT" = "1" ] && [ "$SS_COUNT" = "0" ]; then
    echo "  ok   b736f51a F-6 (M4): Restart-Service appears exactly once (extracted into Invoke-Tier2WslServiceRestart, called from both escalation sites -- no sibling occurrence can mask a swap to Stop-Service)"
  else
    echo "  FAIL b736f51a F-6 (M4): Restart-Service count=$RS_COUNT (want 1), Stop-Service count=$SS_COUNT (want 0)"; fail=1
  fi
  TIER_LT1_COUNT="$(grep -c '(\$tier -lt 1)' "$PS1_PATH")"
  [ "$TIER_LT1_COUNT" = "2" ] && echo "  ok   b736f51a F-6 (M5): '(\$tier -lt 1)' guard present at both escalation sites (count=2, not silently disabled at either)" \
    || { echo "  FAIL b736f51a F-6 (M5): '(\$tier -lt 1)' count=$TIER_LT1_COUNT (want 2 -- one per escalation block)"; fail=1; }
  TIER_VAL1_COUNT="$(grep -c 'Set-Content -Path \$EscalationTierFile -Value "1"' "$PS1_PATH")"
  TIER_VAL2_COUNT="$(grep -c 'Set-Content -Path \$EscalationTierFile -Value "2"' "$PS1_PATH")"
  if [ "$TIER_VAL1_COUNT" = "2" ] && [ "$TIER_VAL2_COUNT" = "2" ]; then
    echo "  ok   b736f51a F-6 (M2): escalation tier is persisted as \"1\" then \"2\" at both sites (count=2/2, a value swap at either site changes the count)"
  else
    echo "  FAIL b736f51a F-6 (M2): EscalationTierFile Value \"1\" count=$TIER_VAL1_COUNT (want 2), Value \"2\" count=$TIER_VAL2_COUNT (want 2)"; fail=1
  fi

  # F-2/F-3/F-4 (CYBERSEC NO-GO 41640): structural presence of the new
  # cooldown/give-up-latch/honest-failure-reporting machinery.
  check "b736f51a F-4: an inter-tier cool-down guard exists" 'Test-EscalationCooldownElapsed' "$PS1_RAW_B"
  check "b736f51a F-4: the cool-down is checked before advancing past an already-escalated tier" \
    '-not (Test-EscalationCooldownElapsed)' "$PS1_RAW_B"
  COOLDOWN_GUARD_COUNT="$(grep -c 'not (Test-EscalationCooldownElapsed)' "$PS1_PATH")"
  [ "$COOLDOWN_GUARD_COUNT" = "2" ] && echo "  ok   b736f51a F-4: cool-down guard present at both escalation sites (count=2)" \
    || { echo "  FAIL b736f51a F-4: cool-down guard count=$COOLDOWN_GUARD_COUNT (want 2)"; fail=1; }

  # L-2 fix (Fix-Direction 42168/42170 point 5, QA2 FAIL 42165): converts the
  # F-4 cool-down checks above from TEXT pins to a real behavioral pin.
  # Test-EscalationCooldownElapsed/Set-EscalationActionTime take no explicit
  # params (they close over script-scope $StateDir/$EscalationActionTimeFile/
  # $EscalationCooldownSec), so they are extracted verbatim from the REAL
  # rendered watchdog .ps1 and run in a real PowerShell process with those
  # three variables pre-set to a scratch dir -- genuine file-timestamp
  # behavior, not a reimplementation. PARTIAL, stated honestly: the
  # give-up-latch (GiveUpAlertedFile) and restart-failure-detection logic
  # (F-2/F-3) stay text-pinned above -- they are not standalone functions,
  # extracting just their lines would mean re-executing large chunks of the
  # main tick loop (schtasks/wsl.exe calls, infinite-loop structure) outside
  # a real Task Scheduler context, which is not a safe or meaningful thing
  # for a selftest to do.
  if [ -x "$REAL_PWSH" ] && [ -n "$SELFTEST_SCRATCH_WSL" ]; then
    COOLDOWN_FUNCS="$(awk '
      /^function Test-EscalationCooldownElapsed\(\)/ { grab=1 }
      grab { print }
      /^function Set-EscalationActionTime\(\)/ && grab==1 { afterfirst=1 }
      grab && /^}$/ { if (afterfirst) exit }
    ' "$PS1_PATH")"
    REAL_COOLDOWN_SEC="$(grep -oE '\$EscalationCooldownSec = [0-9]+' "$PS1_PATH" | grep -oE '[0-9]+' | head -1)"
    case "$COOLDOWN_FUNCS" in
      *"function Test-EscalationCooldownElapsed()"*"function Set-EscalationActionTime()"*) : ;;
      *) echo "  FAIL b736f51a L-2: could not extract both cooldown functions verbatim from the rendered PS1 -- the generator was edited without updating this test"; fail=1 ;;
    esac
    if [ -z "$REAL_COOLDOWN_SEC" ]; then
      echo "  FAIL b736f51a L-2: could not read the real \$EscalationCooldownSec value from the rendered PS1"
      fail=1
    else
      mkdir -p "$TMP/cooldown-state"
      COOLDOWN_STATE_WIN="$(wslpath -w "$TMP/cooldown-state" 2>/dev/null)"
      cat > "$TMP/cooldown-probe.ps1" <<EOF
\$StateDir = '$COOLDOWN_STATE_WIN'
\$EscalationActionTimeFile = "\$StateDir\\action-time.txt"
\$EscalationCooldownSec = $REAL_COOLDOWN_SEC
$COOLDOWN_FUNCS
Write-Output "NO_FILE_YET=\$(Test-EscalationCooldownElapsed)"
Set-EscalationActionTime
Write-Output "JUST_SET=\$(Test-EscalationCooldownElapsed)"
\$past = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $REAL_COOLDOWN_SEC - 10
Set-Content -Path \$EscalationActionTimeFile -Value "\$past"
Write-Output "LONG_AGO=\$(Test-EscalationCooldownElapsed)"
EOF
      COOLDOWN_OUT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/cooldown-probe.ps1")" 2>/dev/null)"
      check "b736f51a L-2 (real behavioral): no action-time file yet -> cooldown already elapsed" "NO_FILE_YET=True" "$COOLDOWN_OUT"
      check "b736f51a L-2 (real behavioral): an action taken just now -> cooldown NOT elapsed" "JUST_SET=False" "$COOLDOWN_OUT"
      check "b736f51a L-2 (real behavioral): an action time far in the past -> cooldown elapsed again" "LONG_AGO=True" "$COOLDOWN_OUT"

      # Mutant: flip -ge to -gt in the extracted copy -- at the EXACT boundary
      # (elapsed == cooldown) this must change the verdict, proving the
      # behavioral check is load-bearing against an off-by-one, not vacuous.
      MUTANT_COOLDOWN_FUNCS="$(printf '%s\n' "$COOLDOWN_FUNCS" | sed 's/-ge \$EscalationCooldownSec/-gt \$EscalationCooldownSec/')"
      cat > "$TMP/cooldown-mutant-probe.ps1" <<EOF
\$StateDir = '$COOLDOWN_STATE_WIN'
\$EscalationActionTimeFile = "\$StateDir\\action-time-mutant.txt"
\$EscalationCooldownSec = $REAL_COOLDOWN_SEC
$MUTANT_COOLDOWN_FUNCS
\$exact = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $REAL_COOLDOWN_SEC
Set-Content -Path \$EscalationActionTimeFile -Value "\$exact"
Write-Output "AT_BOUNDARY=\$(Test-EscalationCooldownElapsed)"
EOF
      COOLDOWN_MUTANT_OUT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/cooldown-mutant-probe.ps1")" 2>/dev/null)"
      case "$COOLDOWN_MUTANT_OUT" in
        "AT_BOUNDARY=True") echo "  FAIL b736f51a L-2 mutant (-ge to -gt): the boundary case did NOT change -- the real test above is vacuous at the edge"; fail=1 ;;
        *) echo "  ok   b736f51a L-2 mutant (-ge to -gt): flipping the boundary operator changes the at-exact-cooldown verdict, proving the real test is load-bearing" ;;
      esac
    fi
  else
    echo "  SKIP (not a pass) b736f51a L-2 (real behavioral): real Windows PowerShell interop not reachable on this host -- the text-pin checks above still cover presence unconditionally"
  fi
  check "b736f51a F-2: tier 2 restart failure is detected and reported, not swallowed" \
    'this task is unelevated by design' "$PS1_RAW_B"
  check_absent "b736f51a F-2: never claims a restart happened without knowing it succeeded" \
    'may need elevation' "$PS1_CODE_B"
  check "b736f51a F-3: the give-up alert is latched per-incident via GiveUpAlertedFile" '$GiveUpAlertedFile' "$PS1_RAW_B"
  check_line "b736f51a F-3: a healthy read resets the give-up latch too" \
    '  Set-Content -Path $GiveUpAlertedFile -Value "0"' "$PS1_CODE_B"
fi

# --- card 3f6bb903: wsl-watchdog-holder-ensure.sh itself (the script the
#     CYBERED NO-GO fix moved the decision into).
#
# CYBERED NO-GO round 3 (comment 39005, F-1/F-2): the previous version of
# this block spawned a REAL production-shaped "/bin/sleep infinity" into
# the LIVE distro's /proc to test the one/two-holder cases, and relied on
# the live baseline (whatever real holder already existed) for the
# zero-holder case -- which on this host always has a real holder, so the
# zero-holder/MISSING branch (the one that actually makes the watchdog act)
# was NEVER exercised, and mutants H1/H6/H8 on that branch stayed green.
# It also risked leaking the decoy on a SIGKILL mid-test (measured by
# CYBERED). Both are fixed by driving the script entirely through
# WSL_WATCHDOG_HOLDER_PROC_ROOT against a throwaway fixture directory tree
# of synthetic "<n>/cmdline" files -- no real process is ever touched.
HOLDER_SCRIPT="$(dirname "$0")/wsl-watchdog-holder-ensure.sh"
HOLDER_FIXTURE_ROOT="$TMP/holder-proc-fixture"

make_holder_cmdline() { # <file> <argv...>
  local file="$1"; shift
  printf '%s\0' "$@" > "$file"
}

# Card d037b970: a synthetic /proc/<pid>/stat with field 22 (starttime) set
# to $2, matching the EXACT field layout holder_starttime() parses (comm is
# parenthesised, "starttime" is the 20th field after it) -- same format the
# real kernel's /proc/<pid>/stat uses, so this is the same parser either way.
make_holder_stat() { # <pid-dir> <starttime>
  printf '%s (sleep) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 %s\n' "$(basename "$1")" "$2" > "$1/stat"
}

# A full fixture holder: cmdline + stat, so it is both counted AND ordered.
make_holder() { # <root> <pid> <starttime>
  mkdir -p "$1/$2"
  make_holder_cmdline "$1/$2/cmdline" sleep infinity
  make_holder_stat "$1/$2" "$3"
}

reset_holder_fixture() {
  rm -rf "$HOLDER_FIXTURE_ROOT"
  mkdir -p "$HOLDER_FIXTURE_ROOT"
}

run_holder_fixture() { # sets HOLDER_OUT / HOLDER_RC
  HOLDER_OUT="$(WSL_WATCHDOG_HOLDER_PROC_ROOT="$HOLDER_FIXTURE_ROOT" bash "$HOLDER_SCRIPT")"
  HOLDER_RC=$?
}

# Card d037b970 (self-heal): a fake kill(1) that NEVER touches a real PID --
# it only "kills" by deleting the matching entry under a fixture root it is
# explicitly told about via FAKEKILL_PROC_ROOT. Any invocation with an empty
# pid, or whose pid is in FAKEKILL_FAIL_PIDS (space-separated), fails instead
# of deleting anything, so EPERM/already-gone is reproducible without a real
# privilege boundary. This is the kill binary every FIXTURE-rooted self-heal
# test below points the script at -- but the two F-1 lookalike checks further
# down run against the REAL /proc with no WSL_WATCHDOG_HOLDER_PROC_ROOT
# override, so they ALSO pin WSL_WATCHDOG_HOLDER_KILL_BIN to a no-op binary
# (CYBERSEC 39403 L-1: without that, a live host with >2 real holders at that
# instant would receive a REAL kill -TERM from this selftest).
FAKEKILL_BIN="$TMP/fakekill-holder"
cat > "$FAKEKILL_BIN" <<'FAKEKILLEOF'
#!/bin/bash
pid="$2"
log="${FAKEKILL_LOG:-/dev/null}"
printf 'kill pid=%s\n' "$pid" >> "$log"
[ -n "$pid" ] || exit 1
for fail in ${FAKEKILL_FAIL_PIDS:-}; do
  [ "$fail" = "$pid" ] && exit 1
done
rm -rf "${FAKEKILL_PROC_ROOT:?}/$pid"
exit 0
FAKEKILLEOF
chmod +x "$FAKEKILL_BIN"

run_holder_fixture_selfheal() { # sets HOLDER_OUT / HOLDER_RC / HOLDER_KILL_LOG ; $1=fail-pids (optional)
  local kill_log="$TMP/fakekill-holder.log"
  : > "$kill_log"
  HOLDER_OUT="$(WSL_WATCHDOG_HOLDER_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                WSL_WATCHDOG_HOLDER_KILL_BIN="$FAKEKILL_BIN" \
                FAKEKILL_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                FAKEKILL_LOG="$kill_log" \
                FAKEKILL_FAIL_PIDS="${1:-}" \
                bash "$HOLDER_SCRIPT")"
  HOLDER_RC=$?
  HOLDER_KILL_LOG="$(cat "$kill_log")"
}

assert_holder() { # <want_rc> <want_marker_exact_line> <description>
  local want_rc="$1" want_marker="$2" desc="$3"
  if [ "$HOLDER_RC" -eq "$want_rc" ] && grep -qx -- "$want_marker" <<<"$HOLDER_OUT"; then
    echo "  ok   holder-ensure (fixture): $desc (rc=$HOLDER_RC out='$HOLDER_OUT')"
  else
    echo "  FAIL holder-ensure (fixture): $desc -- want rc=$want_rc line='$want_marker', got rc=$HOLDER_RC out='$HOLDER_OUT'"
    fail=1
  fi
}

if [ -x "$HOLDER_SCRIPT" ]; then
  # Card d97659cb: target holder count raised 1 -> 2 (3f6bb903 follow-up --
  # a single holder left a gap where WSL's own idle-shutdown could tear the
  # distro down in the window between the holder dying and the next tick
  # relaunching it, measured live on 2026-11-26). The marker line now
  # carries `need=<n>` (how many MORE holders the caller should launch),
  # exact-anchored (grep -qx on the whole line) so a mutant that gets the
  # right exit code with a wrong need= cannot pass silently.
  #
  # Zero holders: the decisive branch. Kills H1 (exit 1 -> 0), H8 (missing
  # branch returns 2), H6 (marker renamed HOLDER_GONE).
  reset_holder_fixture
  run_holder_fixture
  assert_holder 1 'HOLDER_MISSING count=0 need=2' "zero holders -> MISSING, need both, exit 1"

  # Exactly one holder -> still missing one, need=1 (not need=2: must not
  # over-launch on top of the one that already exists).
  reset_holder_fixture
  mkdir -p "$HOLDER_FIXTURE_ROOT/1"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/1/cmdline" sleep infinity
  run_holder_fixture
  assert_holder 1 'HOLDER_MISSING count=1 need=1' "one holder -> MISSING, need one more, exit 1"

  # Exactly two holders -> target met, nothing to launch.
  reset_holder_fixture
  mkdir -p "$HOLDER_FIXTURE_ROOT/1" "$HOLDER_FIXTURE_ROOT/2"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/1/cmdline" sleep infinity
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/2/cmdline" sleep infinity
  run_holder_fixture
  assert_holder 0 'HOLDER_OK count=2' "two holders -> OK, exit 0"

  # Card d037b970 (d97659cb L-3): three or more holders now SELF-HEALS down
  # to TARGET_HOLDERS instead of only alerting -- the old AMBIGUOUS-forever
  # state (MikroB 25494: "the alert-only AMBIGUOUS branch never settles")
  # never occurs from this script's own actions alone. Every case below
  # routes `kill` through FAKEKILL_BIN (see above) -- never the real kill(1)
  # -- even though these fixture "pids" (1, 2, 3, ...) look low-numbered and
  # harmless; sending a real signal to a real PID 1/2/3 on the host that
  # runs this suite would be the exact class of incident "incident 1" at
  # the top of this file already warns about.

  # Three holders -> kill exactly the NEWEST one (highest starttime),
  # settle at target. Kills a mutant that kills oldest-first or kills
  # without ordering.
  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 1 100
  make_holder "$HOLDER_FIXTURE_ROOT" 2 200
  make_holder "$HOLDER_FIXTURE_ROOT" 3 300
  run_holder_fixture_selfheal
  assert_holder 0 'HOLDER_OK count=2' "three holders -> self-heals to OK, exit 0"
  case "$HOLDER_KILL_LOG" in
    "kill pid=3") echo "  ok   holder-ensure (self-heal): killed exactly the newest (pid=3, start=300), nothing else" ;;
    *) echo "  FAIL holder-ensure (self-heal): expected exactly one kill of pid=3, got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac
  [ -d "$HOLDER_FIXTURE_ROOT/1" ] && [ -d "$HOLDER_FIXTURE_ROOT/2" ] && [ ! -d "$HOLDER_FIXTURE_ROOT/3" ] \
    && echo "  ok   holder-ensure (self-heal): the two older holders (1,2) survive untouched" \
    || { echo "  FAIL holder-ensure (self-heal): wrong survivors after self-heal"; fail=1; }

  # Five holders -> three kills (newest-first), settle at exactly target --
  # never below it.
  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 11 100
  make_holder "$HOLDER_FIXTURE_ROOT" 12 150
  make_holder "$HOLDER_FIXTURE_ROOT" 13 200
  make_holder "$HOLDER_FIXTURE_ROOT" 14 250
  make_holder "$HOLDER_FIXTURE_ROOT" 15 300
  run_holder_fixture_selfheal
  assert_holder 0 'HOLDER_OK count=2' "five holders -> self-heals to OK, exit 0"
  case "$HOLDER_KILL_LOG" in
    "kill pid=15"$'\n'"kill pid=14"$'\n'"kill pid=13") echo "  ok   holder-ensure (self-heal): killed the 3 newest, in newest-first order" ;;
    *) echo "  FAIL holder-ensure (self-heal): expected pids 15,14,13 killed in that order, got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac

  # A non-holder ("sleep 5", wrong second arg) among genuine holders must
  # never be a kill target, even though it is the fixture with the highest
  # starttime -- identification (argv shape) is checked before ordering.
  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 21 100
  make_holder "$HOLDER_FIXTURE_ROOT" 22 200
  mkdir -p "$HOLDER_FIXTURE_ROOT/23"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/23/cmdline" sleep 5
  make_holder_stat "$HOLDER_FIXTURE_ROOT/23" 999
  make_holder "$HOLDER_FIXTURE_ROOT" 24 300
  run_holder_fixture_selfheal
  assert_holder 0 'HOLDER_OK count=2' "non-holder among holders -> still self-heals to OK"
  case "$HOLDER_KILL_LOG" in
    "kill pid=24") echo "  ok   holder-ensure (self-heal): the non-holder (pid=23, highest starttime) was never targeted" ;;
    *) echo "  FAIL holder-ensure (self-heal): non-holder must never be a kill target, got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac
  [ -d "$HOLDER_FIXTURE_ROOT/23" ] \
    && echo "  ok   holder-ensure (self-heal): non-holder fixture entry physically survives" \
    || { echo "  FAIL holder-ensure (self-heal): non-holder fixture entry was removed"; fail=1; }

  # The newest holder's kill fails (EPERM / already gone) -- must fall
  # through to the next-newest instead of retrying, looping, or crashing.
  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 31 100
  make_holder "$HOLDER_FIXTURE_ROOT" 32 200
  make_holder "$HOLDER_FIXTURE_ROOT" 33 300
  run_holder_fixture_selfheal "33"
  assert_holder 0 'HOLDER_OK count=2' "newest kill fails -> falls through to next-newest, still reaches OK"
  case "$HOLDER_KILL_LOG" in
    "kill pid=33"$'\n'"kill pid=32") echo "  ok   holder-ensure (self-heal): failed kill(pid=33) did not retry; moved on to pid=32" ;;
    *) echo "  FAIL holder-ensure (self-heal): expected exactly [33 (fail), 32 (ok)], got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac
  [ -d "$HOLDER_FIXTURE_ROOT/33" ] \
    && echo "  ok   holder-ensure (self-heal): the holder whose kill failed is still there (never assumed dead)" \
    || { echo "  FAIL holder-ensure (self-heal): a failed kill's target vanished anyway"; fail=1; }

  # Every candidate's kill fails -> bounded (no infinite loop, finite
  # candidate list), and the ultimate fail-closed contract is preserved:
  # still reports AMBIGUOUS, never relaunches, never crashes.
  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 41 100
  make_holder "$HOLDER_FIXTURE_ROOT" 42 200
  make_holder "$HOLDER_FIXTURE_ROOT" 43 300
  run_holder_fixture_selfheal "41 42 43"
  assert_holder 2 'HOLDER_AMBIGUOUS count=3' "all kills fail -> still AMBIGUOUS, exit 2 (fail-closed preserved)"
  case "$HOLDER_KILL_LOG" in
    "kill pid=43"$'\n'"kill pid=42"$'\n'"kill pid=41") echo "  ok   holder-ensure (self-heal): tried every candidate exactly once, in order, then stopped" ;;
    *) echo "  FAIL holder-ensure (self-heal): expected exactly 3 tries (43,42,41), got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac

  # Card d037b970 L-3 (CYBERSEC 39403 P1): a different-uid same-shape holder
  # must be SKIPPED (HOLDER_KILL_SKIP ... reason=uid-mismatch), never killed,
  # even though its argv and starttime both qualify it as a kill target.
  # Exercised via a `stat` shim on PATH (reports a fixed, different uid for
  # ONE fixture pid, delegates to the real stat for everything else) --
  # never a real different-uid process, no root needed.
  STATSHIM_DIR="$TMP/statshim-holder-bin"
  mkdir -p "$STATSHIM_DIR"
  cat > "$STATSHIM_DIR/stat" <<'STATSHIMEOF'
#!/bin/bash
if [ "$3" = "$STATSHIM_FAKE_UID_PATH" ]; then
  echo "${STATSHIM_FAKE_UID:-0}"
  exit 0
fi
exec /usr/bin/stat "$@"
STATSHIMEOF
  chmod +x "$STATSHIM_DIR/stat"

  reset_holder_fixture
  make_holder "$HOLDER_FIXTURE_ROOT" 61 100
  make_holder "$HOLDER_FIXTURE_ROOT" 62 200
  make_holder "$HOLDER_FIXTURE_ROOT" 63 300
  SKIP_LOG="$TMP/holder-uidskip.log"
  kill_log="$TMP/fakekill-holder.log"
  : > "$kill_log"
  HOLDER_OUT="$(PATH="$STATSHIM_DIR:$PATH" \
                WSL_WATCHDOG_HOLDER_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                WSL_WATCHDOG_HOLDER_KILL_BIN="$FAKEKILL_BIN" \
                FAKEKILL_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                FAKEKILL_LOG="$kill_log" \
                STATSHIM_FAKE_UID_PATH="$HOLDER_FIXTURE_ROOT/63" \
                STATSHIM_FAKE_UID=0 \
                bash "$HOLDER_SCRIPT" 2>"$SKIP_LOG")"
  HOLDER_RC=$?
  HOLDER_KILL_LOG="$(cat "$kill_log")"
  assert_holder 0 'HOLDER_OK count=2' "different-uid holder (pid=63) present -> still self-heals to OK by killing the next-newest same-uid candidate"
  case "$HOLDER_KILL_LOG" in
    "kill pid=62") echo "  ok   holder-ensure (self-heal): different-uid pid=63 was skipped, pid=62 (next-newest same-uid) killed instead" ;;
    *) echo "  FAIL holder-ensure (self-heal): expected only pid=62 killed (pid=63 is a different uid), got log='$HOLDER_KILL_LOG'"; fail=1 ;;
  esac
  [ -d "$HOLDER_FIXTURE_ROOT/63" ] \
    && echo "  ok   holder-ensure (self-heal): different-uid holder (pid=63) physically survives, never signalled" \
    || { echo "  FAIL holder-ensure (self-heal): different-uid holder (pid=63) was removed -- uid check did not protect it"; fail=1; }
  grep -qx 'HOLDER_KILL_SKIP pid=63 reason=uid-mismatch' "$SKIP_LOG" \
    && echo "  ok   holder-ensure (self-heal): HOLDER_KILL_SKIP logged for pid=63 with reason=uid-mismatch" \
    || { echo "  FAIL holder-ensure (self-heal): expected 'HOLDER_KILL_SKIP pid=63 reason=uid-mismatch' on stderr, got '$(cat "$SKIP_LOG")'"; fail=1; }

  # Mutant C (CYBERSEC 39403): short-circuit the uid check to always-true --
  # must turn the case above red (the different-uid holder gets killed
  # instead of skipped), proving the real check is load-bearing.
  HOLDER_MUTANT_UID="$TMP/wsl-watchdog-holder-ensure.uid-mutant.sh"
  sed 's/if \[ "\$(holder_owner_uid "\$pid")" = "\$self_uid" \]; then/if true; then/' "$HOLDER_SCRIPT" > "$HOLDER_MUTANT_UID"
  if ! diff -q "$HOLDER_SCRIPT" "$HOLDER_MUTANT_UID" >/dev/null 2>&1; then
    reset_holder_fixture
    make_holder "$HOLDER_FIXTURE_ROOT" 71 100
    make_holder "$HOLDER_FIXTURE_ROOT" 72 200
    make_holder "$HOLDER_FIXTURE_ROOT" 73 300
    kill_log2="$TMP/fakekill-holder-mutant.log"
    : > "$kill_log2"
    MUTANT_UID_OUT="$(PATH="$STATSHIM_DIR:$PATH" \
                  WSL_WATCHDOG_HOLDER_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                  WSL_WATCHDOG_HOLDER_KILL_BIN="$FAKEKILL_BIN" \
                  FAKEKILL_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                  FAKEKILL_LOG="$kill_log2" \
                  STATSHIM_FAKE_UID_PATH="$HOLDER_FIXTURE_ROOT/73" \
                  STATSHIM_FAKE_UID=0 \
                  bash "$HOLDER_MUTANT_UID" 2>/dev/null)"
    MUTANT_UID_KILL_LOG="$(cat "$kill_log2")"
    case "$MUTANT_UID_KILL_LOG" in
      "kill pid=73") echo "  ok   holder-ensure uid-check mutant: short-circuiting the uid check kills the different-uid holder (pid=73), proving the real check is load-bearing" ;;
      *) echo "  FAIL holder-ensure uid-check mutant: short-circuited uid check did NOT kill the different-uid holder -- the guard may be dead code (got log='$MUTANT_UID_KILL_LOG')"; fail=1 ;;
    esac
  else
    echo "  FAIL holder-ensure uid-check mutant: sed did not match anything -- the guard's source line moved/changed, update the mutant pattern"
    fail=1
  fi
  rm -rf "$STATSHIM_DIR"

  # Mutation check (guards-that-pin-behaviour point 7): deleting the floor
  # guard from the kill loop's own condition must turn a passing case red --
  # proves the guard, not its comment, is what keeps the result at target.
  # Run against an UNMODIFIED fixture, through the real production script
  # with the floor-guard clause mechanically stripped out of a throwaway
  # copy -- never the live install, never a real kill target.
  HOLDER_MUTANT="$TMP/wsl-watchdog-holder-ensure.floor-mutant.sh"
  sed 's/ && \[ "\$COUNT" -gt "\$TARGET_HOLDERS" \]; do$/; do/' "$HOLDER_SCRIPT" > "$HOLDER_MUTANT"
  if ! diff -q "$HOLDER_SCRIPT" "$HOLDER_MUTANT" >/dev/null 2>&1; then
    reset_holder_fixture
    make_holder "$HOLDER_FIXTURE_ROOT" 51 100
    make_holder "$HOLDER_FIXTURE_ROOT" 52 200
    make_holder "$HOLDER_FIXTURE_ROOT" 53 300
    MUTANT_OUT="$(WSL_WATCHDOG_HOLDER_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                  WSL_WATCHDOG_HOLDER_KILL_BIN="$FAKEKILL_BIN" \
                  FAKEKILL_PROC_ROOT="$HOLDER_FIXTURE_ROOT" \
                  bash "$HOLDER_MUTANT")"
    case "$MUTANT_OUT" in
      *'HOLDER_OK count=2'*) echo "  FAIL holder-ensure floor-guard mutant: removing the floor guard did NOT change the three-holder outcome -- the guard may be dead code"; fail=1 ;;
      *) echo "  ok   holder-ensure floor-guard mutant: removing the floor guard changes the three-holder outcome (got '$MUTANT_OUT'), proving the guard is load-bearing" ;;
    esac
  else
    echo "  FAIL holder-ensure floor-guard mutant: sed did not match anything -- the guard's source line moved/changed, update the mutant pattern"
    fail=1
  fi

  # Extra-arg shape ("sleep infinity 5", 3 argv elements) must NOT count --
  # kills H2 (argv length check loosened from -eq 2 to -ge 2).
  reset_holder_fixture
  mkdir -p "$HOLDER_FIXTURE_ROOT/1"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/1/cmdline" sleep infinity 5
  run_holder_fixture
  assert_holder 1 'HOLDER_MISSING count=0 need=2' "3-arg 'sleep infinity 5' is not counted"

  # Non-sleep argv[0] with argv[1]=infinity must NOT count -- kills H3
  # (basename-sleep check dropped).
  reset_holder_fixture
  mkdir -p "$HOLDER_FIXTURE_ROOT/1"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/1/cmdline" notsleep infinity
  run_holder_fixture
  assert_holder 1 'HOLDER_MISSING count=0 need=2' "non-sleep argv[0] is not counted"

  # sleep with a different second argument must NOT count -- kills H4
  # (argv[1]=="infinity" check dropped).
  reset_holder_fixture
  mkdir -p "$HOLDER_FIXTURE_ROOT/1"
  make_holder_cmdline "$HOLDER_FIXTURE_ROOT/1/cmdline" sleep 5
  run_holder_fixture
  assert_holder 1 'HOLDER_MISSING count=0 need=2' "sleep with a non-infinity second arg is not counted"

  # Lookalike: a file literally named "sleep infinity" (its own bash/path
  # argv, never argv=["sleep","infinity"]) must not be counted either -- run
  # against the real /proc this time (read-only check, no process started
  # by this test), confirming the fixture semantics match live reality.
  # CYBERSEC 39403 L-1: this runs against the REAL /proc (no PROC_ROOT
  # override), so the real COUNT on this host governs whether the script's
  # self-heal branch would fire -- pin WSL_WATCHDOG_HOLDER_KILL_BIN to a
  # no-op binary so a live host with >2 real holders never gets a real
  # kill -TERM from this selftest.
  LOOKALIKE_PATH="$TMP/sleep infinity"
  printf '#!/bin/bash\nsleep 5\n' > "$LOOKALIKE_PATH"
  chmod +x "$LOOKALIKE_PATH"
  bash "$LOOKALIKE_PATH" &
  LOOKALIKE_PID=$!
  sleep 0.3
  HOLDER_OUT_LIVE_BEFORE="$(WSL_WATCHDOG_HOLDER_KILL_BIN=/bin/true bash "$HOLDER_SCRIPT")"
  kill "$LOOKALIKE_PID" 2>/dev/null; wait "$LOOKALIKE_PID" 2>/dev/null
  HOLDER_OUT_LIVE_AFTER="$(WSL_WATCHDOG_HOLDER_KILL_BIN=/bin/true bash "$HOLDER_SCRIPT")"
  [ "$HOLDER_OUT_LIVE_BEFORE" = "$HOLDER_OUT_LIVE_AFTER" ] \
    && echo "  ok   holder-ensure F-1 fix: a file literally named 'sleep infinity' on the live distro does not change the verdict (unchanged: '$HOLDER_OUT_LIVE_AFTER')" \
    || { echo "  FAIL holder-ensure F-1 regression: a lookalike-named process on the live distro changed the verdict (with='$HOLDER_OUT_LIVE_BEFORE' without='$HOLDER_OUT_LIVE_AFTER')"; fail=1; }

  # Self-match: invoking via a non-bash shell (dash) as the parent, against
  # the zero-holder fixture, must still read MISSING -- exact argv match
  # (not a pgrep -f substring) is shell-independent by construction.
  if command -v dash >/dev/null 2>&1; then
    reset_holder_fixture
    HOLDER_OUT_DASH="$(dash -c "WSL_WATCHDOG_HOLDER_PROC_ROOT='$HOLDER_FIXTURE_ROOT' bash '$HOLDER_SCRIPT'")"
    case "$HOLDER_OUT_DASH" in
      HOLDER_MISSING*) echo "  ok   holder-ensure F-1 fix: invoking via a dash parent over an empty fixture still reads MISSING (no self-match)" ;;
      *) echo "  FAIL holder-ensure F-1 regression: dash-parent invocation over an empty fixture did not read MISSING (got '$HOLDER_OUT_DASH')"; fail=1 ;;
    esac
  else
    echo "  ok   holder-ensure F-1 (self-match): dash not installed on this host, skipping that specific shell -- exact argv match (not a pgrep -f substring) makes this shell-independent by construction anyway"
  fi

  rm -rf "$HOLDER_FIXTURE_ROOT"
else
  echo "  FAIL wsl-watchdog-holder-ensure.sh not found or not executable at $HOLDER_SCRIPT"
  fail=1
fi

# --- e137f8fd: tier-2 WslService privilege grant (Peti approval, Telegram
#     15148).
#
#     FIX ROUND (Fix-Direction 42168/42170, after CYBERSEC2 NO-GO 42162 /
#     QA2 FAIL 42165 / CYBERED NO-GO 42166 on d69ce566): the previous version
#     rendered a SEPARATE elevated .ps1 FILE. R-1 (rollback dead: dot-source
#     preceded the param block, so -Rollback silently landed in $args and
#     took the grant branch while printing a green success line) and R-2
#     (that file lived under a user-writable, same-account-writable
#     directory, so a compromised process of the SAME account could swap it
#     between render and Peti's elevated run) killed that shape. 42168's own
#     stated preference, adopted here: NO elevated FILE at all -- the
#     instructions now contain two fully self-contained PowerShell blocks
#     Peti pastes directly into an elevated prompt. There is no file for
#     anything to tamper with between "rendered" and "run" (R-2 gone by
#     construction), and there is no separate rollback SCRIPT whose
#     statement order can be wrong (R-1 gone by construction -- rollback is
#     its own equally self-contained pasted block, tested below the same
#     way). --------------------------------------------------------------
mkdir -p "$TMP/run_grant"
: > "$CALL_LOG"
OUT_GRANT="$(FAKE_GRANT_STATE=not-granted run_dry "$TMP/run_grant")"
GRANTLIB_PATH="$TMP/run_grant/MikroB/wsl-watchdog-sdset-lib.ps1"
INSTR_PATH="$TMP/run_grant/MikroB/GRANT-WSLSERVICE-RIGHTS-INSTRUCTIONS.txt"

# Extract the two self-contained "& { ... }" blocks from the rendered
# instructions VERBATIM (not a reimplementation) -- block 1 is the grant,
# block 2 is the rollback. This is what Peti actually pastes, so this is
# what must be tested, not the library functions alone (the pasted text
# duplicates the SDDL logic inline rather than calling them, precisely so
# nothing needs to be dot-sourced from a file in the elevated step).
extract_ps_block() { # $1=block number (1-indexed) $2=source file
  awk -v n="$1" '
    /^     & \{$/ { c++; if (c==n) { grab=1 } }
    grab { print }
    /^     \}$/ { if (c==n) { grab=0; exit } }
  ' "$2"
}
GRANT_BLOCK_PATH="$TMP/grant-block.ps1"
ROLLBACK_BLOCK_PATH="$TMP/rollback-block.ps1"

if [ ! -f "$GRANTLIB_PATH" ] || [ ! -f "$INSTR_PATH" ]; then
  echo "  FAIL e137f8fd: a rendered file is missing (lib=$GRANTLIB_PATH instr=$INSTR_PATH)"
  fail=1
else
  echo "  ok   e137f8fd: dry-run renders the grant library + instructions"
  assert_no_real_calls "e137f8fd: dry-run never touches a real binary while rendering the grant files"

  extract_ps_block 1 "$INSTR_PATH" > "$GRANT_BLOCK_PATH"
  extract_ps_block 2 "$INSTR_PATH" > "$ROLLBACK_BLOCK_PATH"
  if [ ! -s "$GRANT_BLOCK_PATH" ] || [ ! -s "$ROLLBACK_BLOCK_PATH" ]; then
    echo "  FAIL e137f8fd: could not extract the two self-contained pasted blocks from the instructions (grant=$(wc -l <"$GRANT_BLOCK_PATH") rollback=$(wc -l <"$ROLLBACK_BLOCK_PATH") lines)"
    fail=1
  else
    GRANT_CONTENT="$(cat "$GRANT_BLOCK_PATH")"
    ROLLBACK_CONTENT="$(cat "$ROLLBACK_BLOCK_PATH")"

    check "e137f8fd: the pasted grant block self-checks for Administrator before doing anything" \
      'IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)' "$GRANT_CONTENT"
    check_absent "e137f8fd: the pasted block never shells out to re-launch itself elevated (no Start-Process -Verb RunAs)" \
      'RunAs' "$GRANT_CONTENT"
    check "e137f8fd: F-3/R-5 fix -- the account is resolved from the task XML's UserId, not the English 'Run As User' label" \
      'Principals.Principal.UserId' "$GRANT_CONTENT"
    check "e137f8fd: F-3/R-5 fix -- a resolved SID must be a single USER account (SidType -eq 1), not a group or well-known SID" \
      'SidType -ne 1' "$GRANT_CONTENT"
    check_absent "e137f8fd: no \$env:USERNAME fallback anywhere (F-3/R-5: fail closed, never guess)" \
      '$env:USERNAME' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERSEC F-4) -- the sdshow shape check is anchored to the start of the string, not a bare substring an error message could also contain" \
      "currentSddl -notmatch '^D:'" "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERSEC F-2) -- the backup directory lockdown uses SIDs, not localized account names that fail on a non-English host" \
      '*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERSEC F-2) -- the icacls lockdown's own exit code is checked and the backup is never written on failure" \
      'if ($LASTEXITCODE -ne 0) { Write-Host "FAILED: icacls could not lock' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERED N-4) -- a leftover explicit Users grant is removed so the admin-only claim is actually true" \
      'icacls $backupDir /remove:g "*S-1-5-32-545"' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERED N-4) -- the resulting backup-dir ACL is printed, not just claimed" \
      'Backup directory ACL after lockdown:' "$GRANT_CONTENT"
    check "e137f8fd: the original SDDL is backed up BEFORE any sdset call, and only if no backup exists yet" \
      'Set-Content -Path $backupFile -Value $currentSddl' "$GRANT_CONTENT"
    check "e137f8fd: idempotent -- an already-granted account returns before touching anything" \
      'Already granted:' "$GRANT_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC N-3, parsed-DACL exact-ACE) -- both the already-granted check and the post-apply verification go through the shared ACE-counting helper, not a substring match" \
      '$aceCountForSid $currentSddl $sid' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (Fix-Direction 42225 pt.1) -- the resulting ACE is printed after applying it" \
      'Write-Host "Resulting ACE: $ace"' "$GRANT_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC N-3) -- the grant refuses unless the post-apply sdshow shows EXACTLY ONE ace for this SID with exactly RPWP, not just a loose RP+WP substring match" \
      '$afterCheck.Count -eq 1 -and $afterCheck.ExactRpwp' "$GRANT_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC N-1) -- every refusal in the pasted block throws instead of exiting the whole elevated console" \
      'throw "' "$GRANT_CONTENT"
    check_absent "e137f8fd: addendum fix (CYBERSEC N-1) -- the pasted grant block never exits the host process on refusal" \
      'exit 1' "$GRANT_CONTENT"
    check_absent "e137f8fd: addendum fix (CYBERSEC N-1) -- the already-granted early-out uses return, not exit 0" \
      'exit 0' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix -- instructions tell Peti to paste the block from MikroB's Telegram message, not from this local file" \
      'DO NOT PASTE THE BLOCKS BELOW FROM THIS FILE' "$(cat "$INSTR_PATH")"
    check "e137f8fd: round-3 fix (Fix-Direction 42225 pt.1 / CYBERSEC F-1 / CYBERED N-1) -- instructions name the landed git blob path and the exact hash recipe" \
      'git show origin/develop:scripts/install-wsl-watchdog.sh | sha256sum' "$(cat "$INSTR_PATH")"
    check "e137f8fd: round-3 fix (CYBERED N-2) -- rollback refusal is an allowlist of safe rights, not a WD/WO/DC denylist" \
      "\$safeRights = @('CC','LC','SW','RP','WP','DT','LO','CR','RC')" "$ROLLBACK_CONTENT"
    check "e137f8fd: round-5 fix (CYBERSEC N-2) -- RP/WP are refused outright for a 2-letter alias (well-known) SID, independent of the generic safe-rights allowlist, so WD/AU/IU/BU cannot carry them through rollback" \
      "if (\$aceSid -match '^[A-Z]{2}\$' -and (\$rights -match 'RP' -or \$rights -match 'WP')) { \$dangerous = \$true; break }" "$ROLLBACK_CONTENT"
    check "e137f8fd: round-5 fix (CYBERSEC N-1 / CYBERED B-1) -- the rollback allowlist scans the D: (DACL) section only, cutting the string at S: before the ACE loop" \
      '$saclIndex = $restored.IndexOf(' "$ROLLBACK_CONTENT"
    check "e137f8fd: round-5 fix (CYBERSEC N-3 / CYBERED L-1) -- the grant refuses a pre-existing non-exact ACE for the SID BEFORE taking a backup or calling sc.exe sdset" \
      'if ($before.Count -ge 1) { Write-Host "FAILED:' "$GRANT_CONTENT"
    check "e137f8fd: round-3 fix (CYBERED N-2) -- rollback refuses a hex rights mask outright" \
      "rights -match '^(0x[0-9A-Fa-f]+)\$'" "$ROLLBACK_CONTENT"
    check "e137f8fd: R-1 fix -- rollback refuses a backup SDDL carrying a non-builtin SID right outside the safe allowlist" \
      'REFUSING:' "$ROLLBACK_CONTENT"
    check "e137f8fd: rollback restores from the admin-only backup file" \
      'env:ProgramData\MikroB\wslservice-sddl-original-backup.txt' "$ROLLBACK_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC F-3, flags-field ACEs) -- the rollback ACE regex captures type and flags, not just rights+sid, so a flagged or non-Allow ACE cannot silently skip the loop" \
      '\(([A-Z]{1,2});([^;]*);([^;]*);;;([^)]+)\)' "$ROLLBACK_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC F-3) -- any ACE for a non-exempt SID that is not type A with empty flags is refused outright" \
      'if ($aceType -ne '"'"'A'"'"' -or $aceFlags -ne '"'"''"'"') { $dangerous = $true; break }' "$ROLLBACK_CONTENT"
    check "e137f8fd: addendum fix (CYBERSEC N-1) -- rollback refusals throw instead of exiting the whole elevated console" \
      'throw "' "$ROLLBACK_CONTENT"
    check_absent "e137f8fd: addendum fix (CYBERSEC N-1) -- the pasted rollback block never exits the host process" \
      'exit 1' "$ROLLBACK_CONTENT"

    # Ordering: the elevation self-check must be the FIRST real action.
    ADMIN_CHECK_LINE="$(grep -n 'IsInRole' "$GRANT_BLOCK_PATH" | head -1 | cut -d: -f1)"
    FIRST_SC_LINE="$(grep -n 'sc\.exe' "$GRANT_BLOCK_PATH" | head -1 | cut -d: -f1)"
    if [ -n "$ADMIN_CHECK_LINE" ] && [ -n "$FIRST_SC_LINE" ] && [ "$ADMIN_CHECK_LINE" -lt "$FIRST_SC_LINE" ]; then
      echo "  ok   e137f8fd: the Administrator self-check precedes every sc.exe call in the pasted block"
    else
      echo "  FAIL e137f8fd: the Administrator self-check (line $ADMIN_CHECK_LINE) does not precede the first sc.exe call (line $FIRST_SC_LINE)"
      fail=1
    fi

    # R-1 fix, GENUINE (not text-pin): AST-parse BOTH pasted blocks exactly
    # as rendered. This is the direct, general-purpose version of the bug
    # class R-1 actually was (a statement-ordering mistake that produced
    # syntactically-valid-but-wrong PowerShell) -- a parse-error count is
    # the one signal that cannot be faked by rewording a comment.
    if [ -x "$REAL_PWSH" ]; then
      cat > "$TMP/ast-check.ps1" <<'ASTEOF'
param([string]$Path)
$errors = $null
$tokens = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
Write-Output "PARSEERRORS=$($errors.Count)"
ASTEOF
      AST_OUT_GRANT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/ast-check.ps1")" -Path "$(wslpath -w "$GRANT_BLOCK_PATH")" 2>/dev/null)"
      check "e137f8fd (real AST parse): the pasted GRANT block is syntactically valid PowerShell, 0 parse errors" \
        "PARSEERRORS=0" "$AST_OUT_GRANT"
      AST_OUT_ROLLBACK="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/ast-check.ps1")" -Path "$(wslpath -w "$ROLLBACK_BLOCK_PATH")" 2>/dev/null)"
      check "e137f8fd (real AST parse): the pasted ROLLBACK block is syntactically valid PowerShell, 0 parse errors" \
        "PARSEERRORS=0" "$AST_OUT_ROLLBACK"

      # Mutant: break the GRANT block's opening brace the same way a
      # statement-ordering slip would -- must raise the parse-error count,
      # proving the AST check above is load-bearing, not vacuous.
      sed '1s/& {/\& /' "$GRANT_BLOCK_PATH" > "$TMP/grant-block-mutant.ps1"
      AST_OUT_MUTANT="$("$REAL_PWSH" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TMP/ast-check.ps1")" -Path "$(wslpath -w "$TMP/grant-block-mutant.ps1")" 2>/dev/null)"
      case "$AST_OUT_MUTANT" in
        "PARSEERRORS=0") echo "  FAIL e137f8fd mutant (broken brace): parse errors did NOT increase -- the AST check above is vacuous"; fail=1 ;;
        *) echo "  ok   e137f8fd mutant (broken brace): breaking the block's structure raises the parse-error count, proving the AST check is load-bearing" ;;
      esac
    else
      echo "  SKIP (not a pass) e137f8fd (real AST parse): real Windows PowerShell interop not reachable on this host -- text-pin checks above still cover presence unconditionally, rendering itself was already asserted above"
    fi

    # round 5 (MikroB Fix-Direction 42320 pt.1, on CYBERSEC NO-GO 42312 +
    # CYBERED NO-GO 42316): this used to run the PASTED block's own
    # extracted lines for real through the elevated WSL interop PowerShell
    # (R-3 found that interop here is ALREADY elevated, so it would call the
    # REAL sc.exe/icacls against synthetic input through a genuinely
    # elevated process -- CYBERED B-3 and CYBERSEC's own gate-bounce showed
    # a denylist guard around that execution cannot be trusted to catch
    # every future mutating shape). The behavioral logic below is now a
    # PURE PYTHON PORT (no interop, no $REAL_PWSH call, runs identically
    # with or without WSL on this host): it reimplements the four
    # algorithms the extensive text-pin checks above already pin character-
    # for-character in the REAL shipped PowerShell (aceCountForSid, the
    # newSddl splice, the sdshow DACL-shape check, the rollback allowlist).
    # The split of concerns is deliberate: a text pin catches the real
    # source drifting away from the documented regex/structure; this port
    # proves THAT algorithm behaves correctly on edge cases a human would
    # not think to paste by hand. Real syntax validity of the pasted blocks
    # is still checked above via the actual powershell.exe AST parser
    # (parse-only, [Parser]::ParseFile on text -- no execution).
    PYPORT="$TMP/ace_port.py"
    cat > "$PYPORT" <<'PYEOF'
import re, sys

ACE_RE = re.compile(r'\(([A-Z]{1,2});([^;]*);([^;]*);;;([^)]+)\)')
SAFE_RIGHTS = ('CC', 'LC', 'SW', 'RP', 'WP', 'DT', 'LO', 'CR', 'RC')
EXEMPT_SIDS = ('SY', 'BA', 'S-1-5-18', 'S-1-5-32-544')
ALIAS_SID_RE = re.compile(r'^[A-Z]{2}$')

def ace_count_for_sid(sddl, sid):
    count, exact = 0, None
    for m in ACE_RE.finditer(sddl):
        if m.group(4) != sid:
            continue
        count += 1
        exact = (m.group(1) == 'A' and m.group(2) == '' and m.group(3) == 'RPWP')
    return count, exact

def splice_ace(current_sddl, ace):
    m = re.search(r'(S:.*)$', current_sddl)
    if m:
        sacl = m.group(1)
        return current_sddl[:len(current_sddl) - len(sacl)] + ace + sacl
    return current_sddl + ace

def rollback_dangerous(restored):
    s_idx = restored.find('S:')
    dacl_text = restored[:s_idx] if s_idx >= 0 else restored
    for m in ACE_RE.finditer(dacl_text):
        ace_type, ace_flags, rights, ace_sid = m.groups()
        if ace_type != 'A' or ace_flags != '':
            return True
        if ace_sid in EXEMPT_SIDS:
            continue
        if ALIAS_SID_RE.match(ace_sid) and ('RP' in rights or 'WP' in rights):
            return True
        if re.match(r'^0x[0-9A-Fa-f]+$', rights):
            return True
        if len(rights) % 2 != 0:
            return True
        for i in range(0, len(rights), 2):
            if rights[i:i + 2] not in SAFE_RIGHTS:
                return True
    return False

def main():
    cmd = sys.argv[1]
    if cmd == 'onecase':
        current_sddl, sid, ace = sys.argv[2], sys.argv[3], sys.argv[4]
        count, exact = ace_count_for_sid(current_sddl, sid)
        if count == 1 and exact:
            print("Already granted:")
            return
        if count >= 1:
            print("FAILED: pre-existing non-exact ACE for this SID -- refusing, no change made.")
            return
        print("NEWSDDL=" + splice_ace(current_sddl, ace))
    elif cmd == 'postapply':
        after, sid, ace = sys.argv[2], sys.argv[3], sys.argv[4]
        print("Resulting ACE: " + ace)
        count, exact = ace_count_for_sid(after, sid)
        if count == 1 and exact:
            print("GRANTED: " + sid + " can now start/stop (exactly " + ace + ", and it is the only ACE for this SID).")
        else:
            print("FAILED: sdset reported success but sdshow does not show EXACTLY one " + ace + " for " + sid + " (found " + str(count) + " ACE(s)).")
            sys.exit(1)
    elif cmd == 'shape':
        sddl = sys.argv[2]
        if sddl.startswith('D:'):
            print("PASSED_SHAPE_CHECK=True")
        else:
            print("did not return a DACL")
    elif cmd == 'dangerous':
        print("DANGEROUS=" + ("True" if rollback_dangerous(sys.argv[2]) else "False"))
    elif cmd == 'sdset-already':
        sddl, sid = sys.argv[2], sys.argv[3]
        pat1 = r'\(A;;[A-Z]*RP[A-Z]*WP[A-Z]*;;;' + re.escape(sid) + r'\)'
        pat2 = r'\(A;;[A-Z]*WP[A-Z]*RP[A-Z]*;;;' + re.escape(sid) + r'\)'
        print("RESULT=" + ("True" if (re.search(pat1, sddl) or re.search(pat2, sddl)) else "False"))

if __name__ == '__main__':
    main()
PYEOF
    {
      # Addendum fix (N-2): every line below is now selected by an exact
      # content marker (extract_marked_line), not an absolute line number --
      # a drifted or missing marker is a hard failure (fail=1) from the
      # helper itself, not a silent wrong-line substitution.
      ACE_LINE="$(extract_marked_line "e137f8fd" '$ace = "(A;;RPWP;;;$sid)"' "$GRANT_BLOCK_PATH")"
      BEFORE_LINE="$(extract_marked_line "e137f8fd" '$before = & $aceCountForSid' "$GRANT_BLOCK_PATH")"
      ALREADY_GRANTED_LINE="$(extract_marked_line "e137f8fd" 'Already granted:' "$GRANT_BLOCK_PATH")"
      NEWSDDL_LINE="$(extract_marked_line "e137f8fd" '$sacl = $Matches[1];' "$GRANT_BLOCK_PATH")"
      POSTAPPLY_WRITEHOST_LINE="$(extract_marked_line "e137f8fd" 'Write-Host "Resulting ACE:' "$GRANT_BLOCK_PATH")"
      POSTAPPLY_AFTERCHECK_LINE="$(extract_marked_line "e137f8fd" '$afterCheck = & $aceCountForSid' "$GRANT_BLOCK_PATH")"
      POSTAPPLY_DECISION_LINE="$(extract_marked_line "e137f8fd" 'GRANTED: $sid can now start/stop' "$GRANT_BLOCK_PATH")"
      # The shared ACE-counting scriptblock itself: extracted between its own
      # unique start marker and the unique line that is its last statement,
      # inclusive, with a manually-appended closing brace -- same
      # exit-on-match safety as extract_ps_block, bounded to a short, fixed
      # function body rather than a global line range.
      ACE_FN_BLOCK="$(awk '
        /\$aceCountForSid = \{ param/ { grab=1 }
        grab { print }
        grab && /return @\{ Count = \$count; ExactRpwp = \$exactRights \}/ { print "       }"; exit }
      ' "$GRANT_BLOCK_PATH")"
      case "$ACE_LINE$ACE_FN_BLOCK$NEWSDDL_LINE" in
        *'$ace = "(A;;RPWP;;;$sid)"'*'$aceCountForSid = { param'*'$sacl = $Matches[1];'*) : ;;
        *) echo "  FAIL e137f8fd: the content markers no longer bracket the expected SDDL logic -- the grant block changed shape"; fail=1 ;;
      esac
      SID1='S-1-5-21-1111111111-2222222222-3333333333-1000'
      SID2='S-1-5-21-9999999999-8888888888-7777777777-2000'
      SDDL_NO_SACL="D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCLCSWLOCRRC;;;IU)"
      SDDL_WITH_SACL="D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCLCSWLOCRRC;;;IU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)"
      SDDL_ALREADY_GRANTED="${SDDL_NO_SACL}(A;;RPWP;;;$SID1)"
      SDDL_WIDENED_GRANTED="${SDDL_NO_SACL}(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;$SID1)"

      # round 5: ONE python3 process PER case against the pure port above.
      # The already-granted / wrong-sid / widened cases that used to prove
      # "this proceeds instead of silently trusting an over-broad ACE" now
      # exercise ace_count_for_sid() directly; the exact text of the REAL
      # pasted block is pinned separately by the extract_marked_line checks
      # above and the text-pin checks further up this file.
      onecase_probe() { # $1=currentSddl $2=sid $3=ace $4=pyport(optional override)
        python3 "${4:-$PYPORT}" onecase "$1" "$2" "$3" 2>&1
      }

      OUT_NO_GRANT="$(onecase_probe "$SDDL_NO_SACL" "$SID1" "(A;;RPWP;;;$SID1)")"
      check "e137f8fd (pure port): no grant present -> proceeds to compute the new SDDL (does not early-return)" \
        "NEWSDDL=$SDDL_NO_SACL(A;;RPWP;;;$SID1)" "$OUT_NO_GRANT"

      OUT_ALREADY="$(onecase_probe "$SDDL_ALREADY_GRANTED" "$SID1" "(A;;RPWP;;;$SID1)")"
      check "e137f8fd (pure port): an existing EXACT grant for this SID early-exits with 'Already granted', never reaching the newSddl computation" \
        "Already granted:" "$OUT_ALREADY"
      case "$OUT_ALREADY" in
        *"NEWSDDL="*) echo "  FAIL e137f8fd: the already-granted case reached the newSddl computation -- the early return above is not actually stopping execution"; fail=1 ;;
        *) echo "  ok   e137f8fd: the already-granted case never reaches the newSddl computation" ;;
      esac

      OUT_WRONG_SID="$(onecase_probe "$SDDL_ALREADY_GRANTED" "$SID2" "(A;;RPWP;;;$SID2)")"
      check "e137f8fd (pure port): a grant for a DIFFERENT SID is not mistaken for this one (proceeds, does not early-exit)" \
        "NEWSDDL=$SDDL_ALREADY_GRANTED(A;;RPWP;;;$SID2)" "$OUT_WRONG_SID"

      # round 3 (CYBERED N-1) originally asked that a WIDENED existing
      # grant "proceeds instead of silently trusting an over-broad ACE" --
      # round 5 (CYBERSEC N-3 / CYBERED L-1, below) sharpens this further:
      # a pre-existing non-exact ACE for the SID (count>=1, not exact) must
      # refuse BEFORE the backup/sdset step runs at all, not merely
      # "proceed" to compute a newSddl that a later post-apply check would
      # then have to catch. The refuse-before-write behavior supersedes the
      # old proceed-then-catch-later behavior for this exact case.
      OUT_WIDENED_REFUSES="$(onecase_probe "$SDDL_WIDENED_GRANTED" "$SID1" "(A;;RPWP;;;$SID1)")"
      check "e137f8fd round-5 (pure port, N-3/L-1): a pre-existing non-exact ACE for the SID is refused BEFORE any backup/sdset would run, not just caught afterward" \
        "FAILED: pre-existing non-exact ACE" "$OUT_WIDENED_REFUSES"
      case "$OUT_WIDENED_REFUSES" in
        *"NEWSDDL="*) echo "  FAIL e137f8fd round-5 (N-3/L-1): the pre-existing-non-exact-ACE case reached the newSddl computation -- it should refuse before ever getting there"; fail=1 ;;
        *) echo "  ok   e137f8fd round-5 (N-3/L-1): the pre-existing-non-exact-ACE case never reaches the newSddl computation" ;;
      esac

      OUT_WITH_SACL="$(onecase_probe "$SDDL_WITH_SACL" "$SID1" "(A;;RPWP;;;$SID1)")"
      check "e137f8fd (pure port): inserts the ACE BEFORE the SACL, never after" \
        "NEWSDDL=D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCLCSWLOCRRC;;;IU)(A;;RPWP;;;$SID1)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)" \
        "$OUT_WITH_SACL"

      # Port mutant: patch a COPY of ace_port.py to drop the exact-rights
      # requirement (treat ANY count==1 match as exact) -- the widened-grant
      # case above must flip from "proceeds" to "Already granted", proving
      # these assertions are load-bearing against the port's own code.
      sed "s/exact = (m.group(1) == 'A' and m.group(2) == '' and m.group(3) == 'RPWP')/exact = True/" "$PYPORT" > "$TMP/ace_port_mutant1.py"
      OUT_PORT_MUTANT1="$(onecase_probe "$SDDL_WIDENED_GRANTED" "$SID1" "(A;;RPWP;;;$SID1)" "$TMP/ace_port_mutant1.py")"
      case "$OUT_PORT_MUTANT1" in
        *"Already granted:"*) echo "  ok   e137f8fd mutant (port, exact-rights check): dropping the exact-rights requirement flips the widened case to 'Already granted', proving the check above is load-bearing" ;;
        *) echo "  FAIL e137f8fd mutant (port, exact-rights check): dropping the exact-rights requirement did NOT change the outcome -- the check above may be vacuous"; fail=1 ;;
      esac

      # Addendum fix (CYBERSEC N-1 + N-3): post-apply verification must
      # fail (python3 exit 1) unless sdshow shows EXACTLY ONE ace for this
      # SID with exactly RPWP.
      postapply_case() { # $1=synthetic $after $2=expected-exit(0|nonzero) $3=label
        PPOUT="$(python3 "$PYPORT" postapply "$1" "$SID1" "(A;;RPWP;;;$SID1)" 2>&1)"
        PPRC=$?
        if [ "$2" = "0" ]; then
          if [ "$PPRC" -eq 0 ] && case "$PPOUT" in *"GRANTED:"*) true;; *) false;; esac; then
            echo "  ok   e137f8fd (pure port, exit code): $3 -> exit 0, GRANTED printed"
          else
            echo "  FAIL e137f8fd: $3 -> expected exit 0 + GRANTED, got rc=$PPRC out='$PPOUT'"
            fail=1
          fi
        else
          if [ "$PPRC" -ne 0 ] && case "$PPOUT" in *"FAILED:"*) true;; *) false;; esac; then
            echo "  ok   e137f8fd (pure port, exit code): $3 -> non-zero exit ($PPRC), refusal printed, refuses to trust it"
          else
            echo "  FAIL e137f8fd: $3 -> expected non-zero exit + FAILED, got rc=$PPRC out='$PPOUT'"
            fail=1
          fi
        fi
      }
      postapply_case "D:$SDDL_ALREADY_GRANTED" "0" "exact ACE present in sdshow output"
      postapply_case "D:$SDDL_WIDENED_GRANTED" "1" "only a WIDENED ACE present (RP+WP exist as a substring of a bigger mask)"
      postapply_case "$SDDL_NO_SACL" "1" "ACE absent entirely"
      # Addendum (CYBERSEC N-3, the actual bug reported): a pre-existing
      # WIDE ace for the SID plus our own freshly-appended exact ace means
      # TWO aces for the SID -- the old substring match found the exact
      # text and claimed GRANTED while the wide ace silently stayed; the
      # parsed-DACL count must now see 2 and refuse.
      postapply_case "D:${SDDL_WIDENED_GRANTED}(A;;RPWP;;;$SID1)" "1" "N-3: a pre-existing WIDE ace for the SID plus the freshly-appended exact ace -- two aces for the same SID, must not be reported GRANTED"

      # Round-3 (CYBERSEC F-4): the sdshow shape check must be anchored to
      # the START of the string -- an error string that merely CONTAINS
      # "D:" somewhere must still be rejected, not mistaken for a real DACL.
      shape_case() { # $1=synthetic sddl $2=expect(pass|abort) $3=label
        SHOUT="$(python3 "$PYPORT" shape "$1" 2>&1)"
        if [ "$2" = "pass" ]; then
          case "$SHOUT" in
            *"PASSED_SHAPE_CHECK=True"*) echo "  ok   e137f8fd round-3 (pure port, F-4): $3 -> accepted as a real DACL" ;;
            *) echo "  FAIL e137f8fd round-3 (F-4): $3 -> expected to pass the shape check, got '$SHOUT'"; fail=1 ;;
          esac
        else
          case "$SHOUT" in
            *"did not return a DACL"*) echo "  ok   e137f8fd round-3 (pure port, F-4): $3 -> correctly rejected, not mistaken for a real DACL" ;;
            *) echo "  FAIL e137f8fd round-3 (F-4): $3 -> expected to be rejected, got '$SHOUT'"; fail=1 ;;
          esac
        fi
      }
      shape_case "D:(A;;RPWP;;;$SID1)" "pass" "a real sdshow DACL string"
      shape_case "(Error D: 5)" "abort" "an sc.exe error string that merely contains the substring 'D:' (not anchored)"
      # Port mutant: unanchor the check (startswith -> 'D:' in s) -- the
      # error-string case above must flip from "rejected" to "accepted".
      sed "s/sddl.startswith('D:')/'D:' in sddl/" "$PYPORT" > "$TMP/ace_port_mutant2.py"
      SHMOUT="$(python3 "$TMP/ace_port_mutant2.py" shape "(Error D: 5)" 2>&1)"
      case "$SHMOUT" in
        *"PASSED_SHAPE_CHECK=True"*) echo "  ok   e137f8fd round-3 mutant (port, F-4): un-anchoring the check lets the error string pass, proving the anchor is load-bearing" ;;
        *) echo "  FAIL e137f8fd round-3 mutant (port, F-4): un-anchoring did not change the outcome -- the anchor check above may be vacuous"; fail=1 ;;
      esac

      # Round-3 (CYBERED N-2 / Fix-Direction 42225 pt.3), round 5 (CYBERSEC
      # N-1 / CYBERED B-1, N-2): rollback refusal allowlist, pure port.
      refusal_case() { # $1=synthetic backup sddl $2=expect(refuse|allow) $3=label
        RFOUT="$(python3 "$PYPORT" dangerous "$1" 2>&1)"
        if [ "$2" = "refuse" ]; then
          case "$RFOUT" in
            *"DANGEROUS=True"*) echo "  ok   e137f8fd round-3 (pure port, N-2): $3 -> refused" ;;
            *) echo "  FAIL e137f8fd round-3 (N-2): $3 -> expected DANGEROUS=True, got '$RFOUT'"; fail=1 ;;
          esac
        else
          case "$RFOUT" in
            *"DANGEROUS=False"*) echo "  ok   e137f8fd round-3 (pure port, N-2): $3 -> allowed (control case, the guard is not blanket-refusing)" ;;
            *) echo "  FAIL e137f8fd round-3 (N-2): $3 -> expected DANGEROUS=False, got '$RFOUT'"; fail=1 ;;
          esac
        fi
      }
      refusal_case "D:(A;;GA;;;$SID1)" "refuse" "GA (generic all) for a non-builtin SID"
      refusal_case "D:(A;;0xf01ff;;;$SID1)" "refuse" "a hex rights mask for a non-builtin SID"
      refusal_case "D:(A;;GRGWGX;;;$SID1)" "refuse" "GR/GW/GX generic rights for a non-builtin SID"
      refusal_case "D:(A;;RPWP;;;$SID1)" "allow" "control: the intended RPWP grant for a non-builtin SID is on the allowlist"
      refusal_case "D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)" "allow" "control: a wide grant for the builtin SY SID is exempt, not scanned"
      refusal_case "D:(A;CI;GA;;;$SID1)" "refuse" "addendum F-3: a FLAGGED allow ACE (A;CI;...) for a non-builtin SID -- the old empty-flags-only regex never matched this at all and silently skipped it"
      refusal_case "D:(OA;;GA;;;$SID1)" "refuse" "addendum F-3: a non-Allow ACE type (OA, object-allow) for a non-builtin SID -- also silently skipped by the old regex"
      refusal_case "D:(A;CI;GA;;;SY)" "refuse" "addendum F-3 (RPWP for well-known SIDs): a FLAGGED ACE for a WELL-KNOWN SID (SY) is still refused -- the shape check runs before the well-known-SID exemption, which only waives the rights-mask check"
      refusal_case "D:(A;;RPWP;;;WD)" "refuse" "round-5 (CYBERSEC N-2): RPWP for WD (Everyone), a well-known SID that is NOT in the SY/BA/S-1-5-18/S-1-5-32-544 exemption -- RP/WP are no longer on the generic safe-rights list for any SID"
      refusal_case "D:(A;;RPWP;;;AU)" "refuse" "round-5 (CYBERSEC N-2): RPWP for AU (Authenticated Users)"
      refusal_case "D:(A;;RPWP;;;IU)" "refuse" "round-5 (CYBERSEC N-2): RPWP for IU (Interactive Users)"
      refusal_case "D:$SDDL_WITH_SACL" "allow" "round-5 (CYBERSEC N-1 / CYBERED B-1): the LIVE-shaped backup with its S: audit ACE (AU;FA;...;;;WD) is allowed -- the SACL is outside the scanned D: section, never inspected, never refused, and the DACL entries here (SY/IU) are exempt/safe"
      # Port mutant: remove the allowlist membership check from the port --
      # the GA case above must flip from refused to allowed.
      sed "s/if rights\[i:i + 2\] not in SAFE_RIGHTS:/if False:/" "$PYPORT" > "$TMP/ace_port_mutant3.py"
      RFMOUT="$(python3 "$TMP/ace_port_mutant3.py" dangerous "D:(A;;GA;;;$SID1)" 2>&1)"
      case "$RFMOUT" in
        *"DANGEROUS=True"*) echo "  FAIL e137f8fd round-3 mutant (port, N-2): removing the allowlist check did NOT flip GA to allowed -- the guard above may be vacuous"; fail=1 ;;
        *) echo "  ok   e137f8fd round-3 mutant (port, N-2): removing the allowlist membership check lets GA through, proving the guard is load-bearing" ;;
      esac
      # Port mutant: scan the WHOLE restored string (not just the D:
      # section) -- the live-shaped SACL case above must flip from allowed
      # to refused, proving the D:-only cut is load-bearing (round 5, N-1/B-1).
      sed "s/dacl_text = restored\[:s_idx\] if s_idx >= 0 else restored/dacl_text = restored/" "$PYPORT" > "$TMP/ace_port_mutant4.py"
      SACLMUT="$(python3 "$TMP/ace_port_mutant4.py" dangerous "D:$SDDL_WITH_SACL" 2>&1)"
      case "$SACLMUT" in
        *"DANGEROUS=True"*) echo "  ok   e137f8fd round-5 mutant (port, N-1/B-1): scanning the whole string instead of cutting at S: flips the live-shaped SACL case to refused, proving the D:-only cut above is load-bearing" ;;
        *) echo "  FAIL e137f8fd round-5 mutant (port, N-1/B-1): scanning the whole string did not change the outcome -- the D:-only cut above may be vacuous"; fail=1 ;;
      esac

      # Addendum fix (CYBERSEC N-2, kill mutant M5): a pre-existing backup
      # file must NEVER be refreshed/overwritten by a later run. This used
      # to run the real Set-Content line through the elevated interop
      # against a scratch file on every suite run -- exactly the second
      # category fleet rule 28155/28158 bans (not just icacls). Rewritten
      # the same way as the icacls check below: a PURE bash model of the
      # "if (-not (Test-Path $backupFile)) { Set-Content ... }" semantics,
      # evaluated against the REAL extracted line's text, no interop call,
      # no file written anywhere on the host.
      BACKUP_WRITE_LINE="$(extract_marked_line "e137f8fd" 'Set-Content -Path $backupFile -Value $currentSddl' "$GRANT_BLOCK_PATH")"
      backup_write_would_write() { # $1=1 if the backup file already exists, else 0
        case "$BACKUP_WRITE_LINE" in
          *'if (-not (Test-Path $backupFile)) { Set-Content'*) [ "$1" = "0" ] && return 0 || return 1 ;;
          *) return 0 ;; # unrecognized shape: assume it writes, so the assertions below fail loudly
        esac
      }
      if backup_write_would_write 1; then
        echo "  FAIL e137f8fd (F-3/M5): the backup-write line would write even when a backup already exists"
        fail=1
      else
        echo "  ok   e137f8fd (F-3/M5): on an existing backup file, the Test-Path guard means the line does not write"
      fi
      if backup_write_would_write 0; then
        echo "  ok   e137f8fd (F-3/M5): on no existing backup file, the line does write"
      else
        echo "  FAIL e137f8fd (F-3/M5): the Test-Path guard refuses to write even when there is no existing backup -- the original SDDL would never be captured"
        fail=1
      fi
      # Mutant: strip the Test-Path guard from a COPY of the line's text
      # (never the real file) -- must flip "existing backup -> would not
      # write" to "would write", proving the check reads the real line.
      BACKUP_WRITE_PAT='if (-not (Test-Path $backupFile)) { Set-Content -Path $backupFile -Value $currentSddl -NoNewline; Write-Host "Backed up original SDDL -> $backupFile" }'
      BACKUP_WRITE_REPL='Set-Content -Path $backupFile -Value $currentSddl -NoNewline; Write-Host "Backed up original SDDL -> $backupFile"'
      BACKUP_WRITE_LINE_SAVED="$BACKUP_WRITE_LINE"
      BACKUP_WRITE_LINE="${BACKUP_WRITE_LINE_SAVED/$BACKUP_WRITE_PAT/$BACKUP_WRITE_REPL}"
      if [ "$BACKUP_WRITE_LINE" = "$BACKUP_WRITE_LINE_SAVED" ]; then
        echo "  FAIL e137f8fd mutant (F-3/M5): stripping the Test-Path guard text did not change the line -- the pattern above does not match the real line, the checks above may be vacuous"
        fail=1
      elif backup_write_would_write 1; then
        echo "  ok   e137f8fd mutant (F-3/M5): stripping the Test-Path guard makes the line write even over an existing backup, proving the check above is load-bearing"
      else
        echo "  FAIL e137f8fd mutant (F-3/M5): stripping the Test-Path guard did NOT flip the outcome -- the check above may be vacuous"
        fail=1
      fi
      BACKUP_WRITE_LINE="$BACKUP_WRITE_LINE_SAVED"

      # Round-3 (CYBERSEC F-2 / CYBERED N-4), rewritten per fleet rule
      # 28155/28158 (MikroB 28180): the WSL interop PowerShell on this host
      # is ELEVATED, so a real icacls.exe call through it is a state change
      # on the host -- no exception, not even against a throwaway scratch
      # directory (the earlier version of this test did exactly that; it is
      # replaced here, it is not kept as an alternative path). This is now
      # a PURE bash check: it extracts the REAL icacls line and its
      # exit-code guard from the actual grant block (not a hand-typed
      # copy), evaluates their content and logic directly, and spawns no
      # process named icacls, sc.exe or schtasks anywhere.
      ICACLS_LOCKDOWN_LINE="$(extract_marked_line "e137f8fd" 'icacls $backupDir /inheritance:r /grant:r' "$GRANT_BLOCK_PATH")"
      ICACLS_EXITCHECK_LINE="$(extract_marked_line "e137f8fd" 'FAILED: icacls could not lock' "$GRANT_BLOCK_PATH")"

      # Resolved argument list: must grant exactly the two SIDs
      # (SYSTEM, Administrators), never a localized name -- the localized
      # form is what measured 1332 on this host before fleet rule 28155.
      case "$ICACLS_LOCKDOWN_LINE" in
        *'"*S-1-5-18:(OI)(CI)F"'*'"*S-1-5-32-544:(OI)(CI)F"'*) : ;;
        *)
          echo "  FAIL e137f8fd round-3 (F-2): the icacls lockdown line no longer grants exactly the SYSTEM/Administrators SIDs: '$ICACLS_LOCKDOWN_LINE'"
          fail=1
          ;;
      esac
      case "$ICACLS_LOCKDOWN_LINE" in
        *'BUILTIN\Administrators'*|*'"SYSTEM:'*)
          echo "  FAIL e137f8fd round-3 (F-2): the icacls lockdown line uses a localized account name again -- this is exactly the form that fails with 1332 on a non-English host"
          fail=1
          ;;
        *)
          echo "  ok   e137f8fd round-3 (F-2): the icacls lockdown line's resolved argument list is SID-only (*S-1-5-18, *S-1-5-32-544), no localized name"
          ;;
      esac

      # Exit-code contract, as a pure bash function -- no PowerShell, no
      # icacls.exe, no interop call of any kind. Models the exact branch
      # the extracted line declares ("if ($LASTEXITCODE -ne 0) { ...; exit
      # 1 }"): given a candidate exit code, does the guard refuse (and so
      # skip the backup write)? If the line's shape has drifted, this
      # returns "does not refuse" so the assertions below fail loudly
      # instead of silently trusting an unrecognized shape.
      icacls_exitcheck_refuses() { # $1 = candidate $LASTEXITCODE
        case "$ICACLS_EXITCHECK_LINE" in
          *'$LASTEXITCODE -ne 0'*'throw "FAILED'*) [ "$1" != "0" ] && return 0 || return 1 ;;
          *) return 1 ;;
        esac
      }
      if icacls_exitcheck_refuses 0; then
        echo "  FAIL e137f8fd round-3 (F-2): the exit-code guard refuses even on success (exit 0) -- would always skip the backup"
        fail=1
      else
        echo "  ok   e137f8fd round-3 (F-2): on icacls success (exit 0) the guard does not refuse"
      fi
      if icacls_exitcheck_refuses 1332; then
        echo "  ok   e137f8fd round-3 (F-2): on icacls failure (exit 1332, the measured case) the guard refuses before the backup is written"
      else
        echo "  FAIL e137f8fd round-3 (F-2): the exit-code guard does NOT refuse on a non-zero exit code (1332) -- the backup would be written after a failed lockdown"
        fail=1
      fi

      # Mutant: flip -ne to -eq in a COPY of the extracted line text (never
      # the real file) -- the anchored shape the function matches on
      # disappears, so it must stop refusing on a failing exit code,
      # proving the check reads the real line's content, not an assumption.
      ICACLS_EXITCHECK_LINE_SAVED="$ICACLS_EXITCHECK_LINE"
      ICACLS_EXITCHECK_PAT='-ne 0'
      ICACLS_EXITCHECK_REPL='-eq 0'
      ICACLS_EXITCHECK_LINE="${ICACLS_EXITCHECK_LINE_SAVED/$ICACLS_EXITCHECK_PAT/$ICACLS_EXITCHECK_REPL}"
      if icacls_exitcheck_refuses 1332; then
        echo "  FAIL e137f8fd round-3 mutant (F-2): flipping -ne to -eq did NOT change the evaluated outcome for exit 1332 -- the check above is vacuous"
        fail=1
      else
        echo "  ok   e137f8fd round-3 mutant (F-2): flipping -ne to -eq makes the guard stop refusing on exit 1332, proving the check reads the real line, not a fixed assumption"
      fi
      ICACLS_EXITCHECK_LINE="$ICACLS_EXITCHECK_LINE_SAVED"
    }

    # Round-3 (Fix-Direction 42225 pt.1 / CYBERSEC F-1 / CYBERED N-1): the
    # documented hash recipe must actually be runnable and must hash the
    # file named in the instructions -- a prose-only recipe that silently
    # drifted (wrong path, wrong command) would be worse than none, since
    # Peti would trust a verification step that cannot succeed.
    if git -C "$HERE" rev-parse HEAD >/dev/null 2>&1; then
      BLOB_HASH="$(git -C "$HERE" show HEAD:scripts/install-wsl-watchdog.sh 2>/dev/null | sha256sum | cut -d' ' -f1)"
      if [ -n "$BLOB_HASH" ] && [ "${#BLOB_HASH}" -eq 64 ]; then
        echo "  ok   e137f8fd round-3: the documented hash recipe (git show <ref>:scripts/install-wsl-watchdog.sh | sha256sum) is runnable against this checkout and produces a real sha256 ($BLOB_HASH)"
      else
        echo "  FAIL e137f8fd round-3: the documented hash recipe did not produce a 64-char sha256 against this checkout (got '$BLOB_HASH')"
        fail=1
      fi
    else
      echo "  SKIP (not a pass) e137f8fd round-3 (hash recipe): $HERE is not inside a git checkout on this host"
    fi

    # F-7 reassessment (card text): instructions must note the token-exposure
    # item is unchanged by this grant, not silently dropped.
    check "e137f8fd: instructions note the F-7 token-exposure item is still open (unchanged by this grant)" \
      'readable by any WSL process' "$(cat "$INSTR_PATH")"
    check "e137f8fd: instructions tell Peti to run the grant elevated via UAC, never to bypass it" \
      'Run as administrator' "$(cat "$INSTR_PATH")"
    check "e137f8fd: instructions include the controlled-test step (unelevated Restart-Service)" \
      'Restart-Service -Name WslService -Force' "$(cat "$INSTR_PATH")"
    check "e137f8fd: N-4 fix -- instructions warn the controlled test restarts the whole WSL VM, not just a service" \
      'restarts the whole WSL VM' "$(cat "$INSTR_PATH")"
    check "e137f8fd: R-3 fix -- instructions tell Peti to use a Start-menu shell, not one opened from WSL" \
      'not from inside WSL' "$(cat "$INSTR_PATH")"
  fi
fi

# ACTION NEEDED banner: shown only on a real (non-dry) run when the grant is
# missing; absent when already granted; never shown (and the grant-check
# powershell call never made) during dry-run.
: > "$CALL_LOG"
OUT_NOTGRANTED="$(FAKE_TASK_MODE=enabled FAKE_GRANT_STATE=not-granted WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check "e137f8fd: ACTION NEEDED banner shown when the grant check reports not-granted" \
  "ACTION NEEDED (one-time, Peti only)" "$OUT_NOTGRANTED"

OUT_GRANTED="$(FAKE_TASK_MODE=enabled FAKE_GRANT_STATE=granted WSL_DISTRO_NAME="Ubuntu" run_isolated)"
check_absent "e137f8fd: no banner when the grant check reports granted" \
  "ACTION NEEDED" "$OUT_GRANTED"

: > "$CALL_LOG"
OUT_DRY_NOBANNER="$(run_dry "$TMP/run_grant_banner_dry")"
check_absent "e137f8fd: dry-run never shows the ACTION NEEDED banner" "ACTION NEEDED" "$OUT_DRY_NOBANNER"
case "$(cat "$CALL_LOG")" in
  *"-File"*) echo "  FAIL e137f8fd: dry-run invoked powershell -File (the grant-check call) -- should be skipped entirely"; fail=1 ;;
  *) echo "  ok   e137f8fd: dry-run never invokes the grant-check powershell call at all" ;;
esac

# N-3 (Fix-Direction 42170): Add-SddlServiceGrant/Remove-SddlServiceGrant had
# no caller left after the pasted-block redesign (the grant/rollback actions
# duplicate the match inline instead of dot-sourcing the library -- see
# install-wsl-watchdog.sh's own comment above GRANTLIB_WSL) and were deleted
# from the rendered library; the behavioral+mutant test that used to cover
# them is deleted here for the same reason, not just left to rot. Only
# Test-SddlHasServiceGrant survives (still used by the read-only grant-check
# script) -- round 5 (Fix-Direction 42320 pt.1): pure-port coverage against
# SYNTHETIC SDDL, same reasoning as the grant/rollback ports above. This
# used to stage a COPY of the library onto a Windows path (/mnt/c) and
# dot-source it through the elevated interop -- removed entirely, no
# mkdir/cp/rm on a Windows path here any more (round 5, B-2).
if [ ! -f "$GRANTLIB_PATH" ]; then
  echo "  FAIL e137f8fd: the grant library was not rendered at all ($GRANTLIB_PATH missing) -- must FAIL, not be read as an interop skip (L-1)"
  fail=1
else
  SID1='S-1-5-21-1111111111-2222222222-3333333333-1000'
  SID2='S-1-5-21-9999999999-8888888888-7777777777-2000'
  SDDL_NO_SACL="D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCLCSWLOCRRC;;;IU)"
  SDDL_ALREADY_GRANTED="${SDDL_NO_SACL}(A;;RPWP;;;$SID1)"
  PROBE_ALREADY_FALSE="$(python3 "$PYPORT" sdset-already "$SDDL_NO_SACL" "$SID1" 2>&1)"
  PROBE_ALREADY_TRUE="$(python3 "$PYPORT" sdset-already "$SDDL_ALREADY_GRANTED" "$SID1" 2>&1)"
  PROBE_WRONG_SID="$(python3 "$PYPORT" sdset-already "$SDDL_ALREADY_GRANTED" "$SID2" 2>&1)"
  check "e137f8fd (pure port): no grant present is correctly detected as False" "RESULT=False" "$PROBE_ALREADY_FALSE"
  check "e137f8fd (pure port): an existing grant for this exact SID is detected True" "RESULT=True" "$PROBE_ALREADY_TRUE"
  check "e137f8fd (pure port): a grant for a DIFFERENT SID is not mistaken for this one" "RESULT=False" "$PROBE_WRONG_SID"
fi

# round 5 (Fix-Direction 42320 pt.1 + pt.5, CYBERED B-3): the end-of-suite
# denylist guard that used to live here is REMOVED, not kept alongside the
# new one. CYBERED measured it caught 1 of 26 realistic mutating shapes
# (aliases, redirects, .NET IO, sc.exe stop, Invoke-Expression, ...) and it
# only ever ran after every probe had already reached the interop once --
# exactly the two failure modes a denylist-after-the-fact has. The
# pre-launch POSITIVE call-shape guard near the top of this file (right
# after $REAL_PWSH is defined) replaces it: it runs BEFORE any probe, and
# it allowlists approved shapes instead of denylisting known-bad ones.

if [ "$fail" -eq 0 ]; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
