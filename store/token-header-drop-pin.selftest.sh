#!/usr/bin/env bash
# Round 3 of card 0aba66b8 (MikroB msg 25287, following CYBERSEC NO-GO 8c291307 F-3): a per-call-
# site pin against the "header-drop mutant" -- code that KEEPS the stdin/process-substitution
# SHAPE (so it looks fixed, and store/token-header-no-tempfile-scan.py's static shape-scan sees
# nothing wrong) but silently stops actually sending the real credential. F-3 measured this: two
# of the converted scripts' OWN existing selftests (fleet-concurrency-checks.selftest.sh,
# mopsion-preland.selftest.sh) still pass under a dropped header, because they assert on behaviour/
# output, never on what curl's -H argument actually carried.
#
# The companion gap F-3 also names -- a full-file REVERT back to the old mktemp-without-trap
# pattern -- is NOT this file's job, and is NOT closed by store/token-header-no-tempfile-scan.py
# either: CYBERSEC's round-3 re-gate (NO-GO 39297, F-2) disproved the earlier claim that the scan
# catches every revert structurally -- its header-use regex misses the quoted `-H "@$HDR"` form,
# so a revert of store/git-object-integrity-monitor.sh (which used that quoted shape) and of
# store/local-llm.sh both SURVIVED the scan unflagged. Fixing the scanner's regex and re-proving
# revert coverage is deferred to the follow-up card 16822e2f (MikroB split 39309), together with
# local-llm.sh.
#
# Mechanism: `curl` is overridden to a shell FUNCTION for the duration of each site's real,
# sed-extracted source. The override never makes a network call -- it just looks at every `@...`
# argument (covers `-H @-` stdin, `-H @<(...)` process substitution, since bash has already
# resolved the substitution to a real /dev/fd path by the time curl sees it, and `-H @/some/file`)
# and copies whatever is readable there into a capture file. The test then asserts the real fake
# credential string landed in that capture file. A function-call override cannot intercept a
# command that execs `curl` directly without going through this shell's function table -- that is
# why the local-llm.sh gateway site (its curl call is wrapped in `flock ... curl ...`, and flock
# execs its argument, bypassing shell functions entirely) is NOT covered here and is called out as
# a stated gap instead of a silently-skipped one.
#
# Sync-merge fix (MikroB msg 25990, after origin/develop's card 08de93d5 landed
# fleet_test_redact_log() and wired it into fleet_test_notify_finish()): the
# "fleet-test.sh fleet_test_notify_finish" site below sed-extracts the function bodies it needs
# to run that one function standalone. It did not yet know about fleet_test_redact_log, so after
# merging develop in, fleet_test_notify_finish's call to it hit "command not found" and returned
# early via its own `|| return 0` -- never reaching curl at all, which this site's check_site
# correctly reported as "credential did NOT reach curl". Fixed by sed-extracting
# fleet_test_redact_log alongside the other two functions, so the site runs the real call path
# again; the header-drop mutant class itself is still caught the same way it always was (see the
# control case above).
set -uo pipefail

SELF_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SELF_DIR/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAIL=0
SITES_RUN=0
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1"; FAIL=1; }

# run_capture CAPTURE_FILE BODY -- runs BODY in a subshell with curl() overridden as above,
# writing whatever reached any "@..." curl argument into CAPTURE_FILE. No command substitution
# here on purpose: capture_for used to be invoked as `x="$(capture_for ...)"`, which forks a
# subshell for the WHOLE function and silently discarded this function's SITES_RUN increment
# back when that counter lived in here (caught the first time this ran: "sites checked: 0").
run_capture() {
  local capture="$1" body="$2"
  : > "$capture"
  (
    curl() {
      local args=("$@") i=0 a p
      while [ "$i" -lt "${#args[@]}" ]; do
        a="${args[$i]}"
        case "$a" in
          @-) cat >> "$capture" 2>/dev/null ;;
          @*) p="${a#@}"; [ -r "$p" ] && cat "$p" >> "$capture" 2>/dev/null ;;
        esac
        i=$((i + 1))
      done
      echo 200
      return 0
    }
    eval "$body"
  ) >/dev/null 2>&1
}

# check_site NAME BODY NEEDLE -- PASSes iff NEEDLE appears verbatim in whatever reached curl.
check_site() {
  local name="$1" body="$2" needle="$3"
  SITES_RUN=$((SITES_RUN + 1))
  local capture="$WORK/capture.$SITES_RUN"
  run_capture "$capture" "$body"
  if grep -qF "$needle" "$capture" 2>/dev/null; then
    pass "$name: credential reaches curl"
  else
    fail "$name: credential did NOT reach curl (a header-drop mutant would survive here)"
  fi
}

# --- Mutation control: proves the mechanism actually detects a dropped header ------------------
# (deliberately NOT via check_site: a "found" result here would be the bug, so the pass/fail sense
# is inverted and kept out of the per-site helper above).
SITES_RUN=$((SITES_RUN + 1))
CONTROL_CAPTURE="$WORK/capture.$SITES_RUN"
run_capture "$CONTROL_CAPTURE" 'curl -s -H @- "http://127.0.0.1:9/x" </dev/null'
if grep -qF "Authorization: Bearer" "$CONTROL_CAPTURE" 2>/dev/null; then
  fail "control: a curl call with an empty stdin header still produced a captured Authorization line -- the detection mechanism itself is broken"
else
  pass "control: dropping the header (empty stdin, same -H @- shape) leaves nothing in the capture -- the mechanism actually detects a drop"
fi

# --- Original 11 call sites (card 0aba66b8 round 1) ----------------------------------------------
check_site "fleet-concurrency-checks.sh _curl_get" "
TOKEN_FILE=\"$WORK/tok-fcc\"; printf '%s' 'FCCFAKE1' > \"\$TOKEN_FILE\"
DASH=\"http://127.0.0.1:9\"
$(sed -n '/^_curl_get() {/,/^}/p' "$REPO_ROOT/store/fleet-concurrency-checks.sh")
_curl_get /x
" "Authorization: Bearer FCCFAKE1"

check_site "gate-dispatch-check.sh _curl_get" "
TOKEN_FILE=\"$WORK/tok-gdc\"; printf '%s' 'GDCFAKE1' > \"\$TOKEN_FILE\"
DASH=\"http://127.0.0.1:9\"
$(sed -n '/^_curl_get() {/,/^}/p' "$REPO_ROOT/store/gate-dispatch-check.sh")
_curl_get /x
" "Authorization: Bearer GDCFAKE1"

check_site "redispatch-guard.sh _curl_get" "
TOKEN_FILE=\"$WORK/tok-rg1\"; printf '%s' 'RGFAKE1' > \"\$TOKEN_FILE\"
DASH=\"http://127.0.0.1:9\"
$(sed -n '/^_curl_get() {/,/^}/p' "$REPO_ROOT/store/redispatch-guard.sh")
_curl_get /x
" "Authorization: Bearer RGFAKE1"

check_site "redispatch-guard.sh _record_incident" "
TOKEN_FILE=\"$WORK/tok-rg2\"; printf '%s' 'RGFAKE2' > \"\$TOKEN_FILE\"
DASH=\"http://127.0.0.1:9\"
REDISPATCH_GUARD_LOG=1
$(sed -n '/^now_ts() {/,/^}/p' "$REPO_ROOT/store/redispatch-guard.sh")
$(sed -n '96,127p' "$REPO_ROOT/store/redispatch-guard.sh")
_record_incident C1 agent1 ALLOW 0
" "Authorization: Bearer RGFAKE2"

check_site "redispatch-guard.sh _record_sibling_handover" "
TOKEN_FILE=\"$WORK/tok-rg3\"; printf '%s' 'RGFAKE3' > \"\$TOKEN_FILE\"
DASH=\"http://127.0.0.1:9\"
REDISPATCH_GUARD_LOG=1
$(sed -n '/^now_ts() {/,/^}/p' "$REPO_ROOT/store/redispatch-guard.sh")
$(sed -n '137,159p' "$REPO_ROOT/store/redispatch-guard.sh")
_record_sibling_handover C1 agent1 agent2 0
" "Authorization: Bearer RGFAKE3"

check_site "gemini-agy-call.sh card-content fetch" "
DASHBOARD_TOKEN_FILE=\"$WORK/tok-ga1\"; printf '%s' 'GAFAKE1' > \"\$DASHBOARD_TOKEN_FILE\"
DASHBOARD_URL=\"http://127.0.0.1:9\"
kartya=C1
$(sed -n '130,133p' "$REPO_ROOT/store/gemini-agy-call.sh")
" "Authorization: Bearer GAFAKE1"

check_site "gemini-agy-call.sh daily-log notify" "
DASHBOARD_TOKEN_FILE=\"$WORK/tok-ga2\"; printf '%s' 'GAFAKE2' > \"\$DASHBOARD_TOKEN_FILE\"
DASHBOARD_URL=\"http://127.0.0.1:9\"
hivo=agent1 kartya=C1 MODEL=m feladattipus=t sent_count=0 HOURLY_LIMIT=10 rc=0 t0=0 t1=0
call_status=ok duration_s=0.1
$(sed -n '250,261p' "$REPO_ROOT/store/gemini-agy-call.sh")
" "Authorization: Bearer GAFAKE2"

check_site "mopsion-preland.sh pending_all GET" "
TOKEN_FILE=\"$WORK/tok-mp1\"; printf '%s' 'MPFAKE1' > \"\$TOKEN_FILE\"
API=\"http://127.0.0.1:9\"
$(sed -n '144,146p' "$REPO_ROOT/store/mopsion-preland.sh")
" "Authorization: Bearer MPFAKE1"

check_site "mopsion-preland.sh per-card comments GET" "
TOKEN_FILE=\"$WORK/tok-mp2\"; printf '%s' 'MPFAKE2' > \"\$TOKEN_FILE\"
API=\"http://127.0.0.1:9\"
card=C1
$(sed -n '164,166p' "$REPO_ROOT/store/mopsion-preland.sh")
" "Authorization: Bearer MPFAKE2"

check_site "pre-dispatch-check.sh try_oauth_usage" "
CLAUDE_OAUTH_TOKEN=PDFAKE1
WEEKLY_STATE=\"$WORK/weekly-state.json\"
$(sed -n '/^try_oauth_usage() {/,/^}/p' "$REPO_ROOT/store/pre-dispatch-check.sh")
try_oauth_usage
" "Authorization: Bearer PDFAKE1"

check_site "fleet-test.sh fleet_test_notify_finish" "
FLEET_TEST_NOTIFY_TOKEN_FILE=\"$WORK/tok-ft1\"; printf '%s' 'FTFAKE1' > \"\$FLEET_TEST_NOTIFY_TOKEN_FILE\"
FLEET_TEST_LOG_DIR=\"$WORK/ft-logs\"; mkdir -p \"\$FLEET_TEST_LOG_DIR\"
SUMMARY_CHAR_CAP=2000
WEB_PORT=9
echo 'Tests  3 passed' > \"$WORK/src.log\"
$(sed -n '/^fleet_test_redact_log() {/,/^}/p' "$REPO_ROOT/store/fleet-test.sh")
$(sed -n '/^fleet_test_safe_summary() {/,/^}/p' "$REPO_ROOT/store/fleet-test.sh")
$(sed -n '/^fleet_test_notify_finish() {/,/^}/p' "$REPO_ROOT/store/fleet-test.sh")
fleet_test_notify_finish agent1 0 \"$WORK/src.log\"
" "Authorization: Bearer FTFAKE1"

# --- Round 2 + round 3 call sites (this card's own fix rounds) -----------------------------------
# Line number below: card e30b6a0a (10a189bed) collapsed this from a 2-line stdin-pipe statement
# (lines 266-267 before) to a single process-substitution line (then 264) and shortened the comment
# above it -- the old hardcoded 266,267 range silently started grabbing the unrelated `ok "..."` /
# `else` lines instead, which never call curl at all.
# Re-measured (card e3639e67 upstream-sync, this round's merge added the "Hook double-run" block
# above this site, pushing the curl line from 264 to 275): confirmed via direct read, same single
# process-substitution line, just shifted -- not a behaviour change.
check_site "scripts/doctor.sh Dashboard API block" "
mkdir -p \"$WORK/doc/store\"; printf '%s' 'DOCFAKE1' > \"$WORK/doc/store/.dashboard-token\"
cd \"$WORK/doc\"
WEB_PORT=9
$(sed -n '275p' "$REPO_ROOT/scripts/doctor.sh")
" "Authorization: Bearer DOCFAKE1"

# Line numbers below: card e30b6a0a's upstream merge shrank channels.sh by ~38 lines (net), shifting
# both trigger bodies up from 1536/1562 to 1481/1507 (then).
# Re-measured (card e3639e67 upstream-sync, this round's merge grew the main-agent-isolated-config
# block above these triggers): confirmed via direct read, same two inner `if [ -f
# "$INSTALL_DIR/store/.dashboard-token" ]; then ... fi` bodies, same 18/16-line size, just shifted
# to 1614,1631 / 1640,1655 -- not a behaviour change.
check_site "scripts/channels.sh trigger-1 guard alert" "
INSTALL_DIR=\"$WORK/ch1\"; mkdir -p \"\$INSTALL_DIR/store\"
printf '%s' 'CHFAKE1' > \"\$INSTALL_DIR/store/.dashboard-token\"
MAIN_AGENT_ID=marveen
$(sed -n '/^_guard_sender() {/,/^}/p' "$REPO_ROOT/scripts/channels.sh")
$(sed -n '1614,1631p' "$REPO_ROOT/scripts/channels.sh")
" "Authorization: Bearer CHFAKE1"

check_site "scripts/channels.sh trigger-2 guard alert" "
INSTALL_DIR=\"$WORK/ch2\"; mkdir -p \"\$INSTALL_DIR/store\"
printf '%s' 'CHFAKE2' > \"\$INSTALL_DIR/store/.dashboard-token\"
MAIN_AGENT_ID=marveen
$(sed -n '/^_guard_sender() {/,/^}/p' "$REPO_ROOT/scripts/channels.sh")
$(sed -n '1640,1655p' "$REPO_ROOT/scripts/channels.sh")
" "Authorization: Bearer CHFAKE2"

check_site "store/git-object-integrity-monitor.sh corruption alert" "
ROOT=\"$WORK/git1\"; mkdir -p \"\$ROOT/store\"
printf '%s' 'GITFAKE1' > \"\$ROOT/store/.dashboard-token\"
SCAN_ROOT=/x BAD_REPOS=1 DETAIL=d WEB_PORT=9
log() { :; }
$(sed -n '332,353p' "$REPO_ROOT/store/git-object-integrity-monitor.sh")
" "Authorization: Bearer GITFAKE1"

check_site "store/gemini-offload-call.sh VALIDATE_ONLY probe" "
API_KEY=GEMFAKE1
GEMINI_API_BASE=\"http://127.0.0.1:9\"
VALIDATE_ONLY=1
$(sed -n '340,343p' "$REPO_ROOT/store/gemini-offload-call.sh")
" "x-goog-api-key: GEMFAKE1"

echo "-- OUT OF SCOPE (not a silent skip): store/local-llm.sh is reverted to its develop shape in" \
     "this round (CYBERSEC NO-GO 39297 on f024b180 -- the round-3 array-held process substitution" \
     "closes its /dev/fd/N before curl runs, breaking the gateway call with rc 26; MikroB split" \
     "39309 moves local-llm.sh to the follow-up card 16822e2f). It still carries the original" \
     "mktemp-without-trap token file (grep -n GATEWAY_AUTH_HDR store/local-llm.sh), unconverted;" \
     "its gateway curl call is also wrapped in 'flock -w ... \"\$GPU_LOCK\" curl ...', which execs" \
     "its argument via execvp and would bypass a curl() function override the same way the other" \
     "sites here rely on, so even a correct fix will need a real network-capturing listener to pin" \
     "dynamically, not this harness's mechanism. Both the fix and that pin are 16822e2f's job."

echo "sites checked: $SITES_RUN"
[ "$FAIL" -eq 0 ] && echo "selftest: PASS"
exit "$FAIL"
