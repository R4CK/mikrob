#!/usr/bin/env bash
# wsl-interop-elevation-check.selftest.sh -- controls for wsl-interop-elevation-check.sh (card 048ab6bc).
#
# Hermetic: a fake "whoami.exe" prints a fixture per interop socket, fake sockets are plain files in
# a scratch dir. No Windows host, no WSL, no root needed. Every behaviour is a BEHAVIOUR case (run the
# script, read its exit code and its one output line), not a text pin; the one text pin (read-only: no
# state-changing Windows command in the code) carries a swap control so it cannot be vacuous.
# Every case is killed by at least one mutant of the script (table at the bottom), and the unmutated
# script passes the same case (swap control) -- a mutant that does not apply, or that survives, FAILS.
#
# Usage: store/wsl-interop-elevation-check.selftest.sh   (exit 0 = PASS, 1 = FAIL)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/wsl-interop-elevation-check.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

BIN_UNDER="$BIN"   # the script under test (baseline, or a mutant copy)
VERBOSE=1
FAILS=0
FIX=""
OUT=""
RC=0

_fail() { FAILS=$((FAILS + 1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $*"; return 0; }
_ok()   { [ "$VERBOSE" = 1 ] && echo "  ok   $*"; return 0; }

# --- fixtures ---------------------------------------------------------------------------------
# whoami /groups /fo csv /nh shape. Non-UTF8 bytes + CRLF on purpose: a Hungarian Windows prints OEM
# codepage group names. (Measured: grep -o prints only the ASCII SID token, so this is a parsing control,
# not a mutant killer; the mutant table has no entry for it on purpose.)
csv() { # $1 = mandatory-label RID
  printf '"Mindenki","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"\r\n'
  printf '"HELY\xc9N\xc1LL\xd3","Well-known group","S-1-5-4","Csoport, enged\xe9lyezve"\r\n'
  printf '"Mandatory Label\\High Mandatory Level","Label","S-1-16-%s","Mandatory group, Enabled by default, Enabled group"\r\n' "$1"
}

newcase() {
  FIX="$(mktemp -d "$TMP/case.XXXXXX")"
  mkdir -p "$FIX/run" "$FIX/out"
  : > "$FIX/calls.log"; : > "$FIX/args.log"
  { printf '#!/usr/bin/env bash\n'
    printf 'FIX=%q\n' "$FIX"
    printf 'n="$(basename "$(readlink -f "${WSL_INTEROP:-none}")")"\n'
    printf 'echo "$n" >> "$FIX/calls.log"\n'
    printf 'echo "$*" >> "$FIX/args.log"\n'
    printf '[ -f "$FIX/out/$n.failfirst" ] && [ ! -f "$FIX/out/$n.seen" ] && { : > "$FIX/out/$n.seen"; exit 1; }\n'
    printf '[ -f "$FIX/out/$n.sleep" ] && exec sleep "$(cat "$FIX/out/$n.sleep")"\n'
    printf 'rc=0; [ -f "$FIX/out/$n.rc" ] && rc="$(cat "$FIX/out/$n.rc")"\n'
    printf '[ -f "$FIX/out/$n.txt" ] && cat "$FIX/out/$n.txt"\n'
    printf 'exit "$rc"\n'
  } > "$FIX/whoami.exe"
  chmod +x "$FIX/whoami.exe"
}
sock()     { : > "$FIX/run/$1_interop"; csv "$2" > "$FIX/out/$1_interop.txt"; }   # name rid
sockdead() { : > "$FIX/run/$1_interop"; echo 1 > "$FIX/out/$1_interop.rc"; }       # name
socktxt()  { : > "$FIX/run/$1_interop"; printf '%s\r\n' "$2" > "$FIX/out/$1_interop.txt"; }  # name text
socklink() { ln -s "$2_interop" "$FIX/run/$1_interop"; }                            # name target

run_bin() { # extra args after the fixture args
  # LC_ALL=C.utf8 on purpose: the fixture carries non-UTF8 bytes (a Hungarian Windows prints OEM
  # codepage group names), and the verdict must not depend on the caller's locale.
  OUT="$(LC_ALL=C.utf8 timeout 20 bash "$BIN_UNDER" --whoami "$FIX/whoami.exe" --sock-dir "$FIX/run" --timeout 3 "$@" 2>/dev/null)"; RC=$?
}
want() { # label, wanted rc, substrings that must be in the output line
  local label="$1" wrc="$2" p; shift 2
  if [ "$RC" != "$wrc" ]; then _fail "$label: rc=$RC want $wrc, out=[$OUT]"; return 0; fi
  for p in "$@"; do
    case "$OUT" in *"$p"*) ;; *) _fail "$label: '$p' missing in [$OUT]"; return 0 ;; esac
  done
  _ok "$label -> rc=$RC"
}

# --- cases (each returns through FAILS) -------------------------------------------------------
c_basic_medium() {  # medium sockets only; also proves CRLF + non-UTF8 bytes parse (kills the grep -a mutant)
  newcase; sock 2579 8192; sock 2589 8192; run_bin
  want "medium only" 0 "NOT-ELEVATED" "2579_interop=MEDIUM" "2589_interop=MEDIUM"
}
c_default_high() {  # the measured host shape: default 1_interop -> 2_interop is HIGH, later sockets MEDIUM
  newcase; sock 2 12288; socklink 1 2; sock 2579 8192; sock 2589 8192; run_bin
  want "default socket high" 1 "ELEVATED default=HIGH" "1_interop=HIGH" "2_interop=HIGH" "2579_interop=MEDIUM"
}
c_nondefault_high() {  # assume breach: a process can pick ANY socket, so a non-default HIGH counts
  newcase; sock 1 8192; sock 7 12288; run_bin
  want "non-default socket high" 1 "ELEVATED default=MEDIUM" "7_interop=HIGH"
}
c_all_dead() {  # nothing answered is UNKNOWN, never NOT-ELEVATED
  newcase; sockdead 1; sockdead 2; run_bin
  want "all dead" 2 "UNKNOWN" "1_interop=dead"
}
c_dead_blocks_not_elevated() {  # fail closed (CYBERSEC F-1 / MikroB HC-1): a dead socket may be the elevated one
  newcase; sockdead 1; sock 2 8192; run_bin
  want "dead + medium is UNKNOWN, not NOT-ELEVATED" 2 "UNKNOWN" "1_interop=dead" "2_interop=MEDIUM"
  newcase; sockdead 1; sock 2 12288; run_bin
  want "dead + high stays ELEVATED" 1 "ELEVATED" "2_interop=HIGH"
}
c_stalled_elevated() {  # P1: the elevated socket answers slower than --timeout, another socket is Medium
  newcase; sock 1 12288; echo 30 > "$FIX/out/1_interop.sleep"; sock 2579 8192; run_bin --timeout 1
  want "stalled elevated socket + medium" 2 "UNKNOWN" "1_interop=dead" "2579_interop=MEDIUM"
}
c_nonzero_high_label() {  # P2: the answer carries the High label but the probe exits non-zero
  newcase; sock 1 12288; echo 1 > "$FIX/out/1_interop.rc"; sock 2 8192; run_bin
  want "High label with non-zero exit" 2 "UNKNOWN" "1_interop=dead"
}
c_oversized_rid() {  # P3: a label that is not 1-6 plain digits is a bad answer, never a level
  newcase; sock 1 99999999999999999999; run_bin
  want "20-digit rid alone" 2 "UNKNOWN" "1_interop=dead"
  newcase; sock 1 99999999999999999999; sock 2 8192; run_bin
  want "20-digit rid + medium" 2 "UNKNOWN" "1_interop=dead"
  newcase; sock 1 1234567; run_bin
  want "7-digit rid" 2 "UNKNOWN" "1_interop=dead"
  newcase; sock 1 999999; run_bin
  want "6-digit rid is still a level" 1 "ELEVATED" "1_interop=SYSTEM"
}
c_retry_transient() {  # one retry: a single transient failure is not a dead socket
  newcase; sock 1 12288; : > "$FIX/out/1_interop.failfirst"; run_bin
  want "transient failure then High" 1 "ELEVATED" "1_interop=HIGH"
  newcase; sock 1 8192; : > "$FIX/out/1_interop.failfirst"; run_bin
  want "transient failure then Medium" 0 "NOT-ELEVATED" "1_interop=MEDIUM"
}
c_no_label() {  # output without a mandatory label is not evidence
  newcase; socktxt 1 '"x","y","S-1-5-4","z"'; run_bin
  want "no label" 2 "UNKNOWN" "1_interop=dead"
}
c_multi_label() {  # two different labels in one output is not trusted
  newcase; { csv 8192; csv 12288; } > "$TMP/two.txt"; : > "$FIX/run/1_interop"; cp "$TMP/two.txt" "$FIX/out/1_interop.txt"; run_bin
  want "two labels" 2 "UNKNOWN" "1_interop=dead"
}
c_system_and_low() {
  newcase; sock 3 16384; run_bin
  want "system label" 1 "ELEVATED" "3_interop=SYSTEM"
  newcase; sock 3 4096; run_bin
  want "low label" 0 "NOT-ELEVATED" "3_interop=LOW"
}
c_boundary() {  # 12287 is below High, 12288 is High
  newcase; sock 5 12287; run_bin
  want "rid 12287" 0 "NOT-ELEVATED"
  newcase; sock 5 12288; run_bin
  want "rid 12288" 1 "ELEVATED"
}
c_empty_dir() {
  newcase; run_bin
  want "empty socket dir" 3 "NOT-APPLICABLE"
  OUT="$(timeout 20 bash "$BIN_UNDER" --sock-dir "$FIX/does-not-exist" 2>/dev/null)"; RC=$?
  want "missing socket dir" 3 "NOT-APPLICABLE"
}
c_env_poison() {  # an inherited WHOAMI must not redirect the probe (no --whoami given -> real default path)
  newcase; sock 1 12288
  # The env var must be ignored: with no --whoami the probe uses the real default binary against a regular
  # file as WSL_INTEROP, which cannot answer -> never ELEVATED. The mutant (env honoured) would use the
  # high-saying fake below and report ELEVATED.
  { printf '#!/usr/bin/env bash\n'; printf 'printf "\\"Label\\",\\"Label\\",\\"S-1-16-12288\\",\\"x\\"\\n"\n'; } > "$FIX/high-liar.exe"
  chmod +x "$FIX/high-liar.exe"
  OUT="$(WHOAMI="$FIX/high-liar.exe" timeout 20 bash "$BIN_UNDER" --sock-dir "$FIX/run" --timeout 3 2>/dev/null)"; RC=$?
  case "$OUT" in "WSL-INTEROP-ELEVATION: ELEVATED"*) _fail "env WHOAMI honoured: out=[$OUT]" ;; *) _ok "env WHOAMI ignored -> rc=$RC" ;; esac
}
c_dedupe() {  # a symlink and its target are probed once
  newcase; sock 2 12288; socklink 1 2; sock 9 8192; run_bin
  local n; n="$(grep -c '^2_interop$' "$FIX/calls.log")"
  if [ "$n" = 1 ]; then _ok "symlink + target probed once"; else _fail "2_interop probed $n times, want 1"; fi
}
c_timeout() {  # a hanging probe is killed by --timeout and counts as dead
  newcase; sock 1 8192; echo 30 > "$FIX/out/1_interop.sleep"
  local t0 t1; t0=$SECONDS
  OUT="$(timeout 6 bash "$BIN_UNDER" --whoami "$FIX/whoami.exe" --sock-dir "$FIX/run" --timeout 1 2>/dev/null)"; RC=$?
  t1=$SECONDS
  want "hanging probe" 2 "UNKNOWN" "1_interop=dead"
  [ $((t1 - t0)) -le 4 ] && _ok "hanging probe returned in $((t1 - t0))s" || _fail "hanging probe took $((t1 - t0))s"
}
c_args_readonly() {  # the ONLY thing run on the Windows side is whoami /groups /fo csv /nh
  newcase; sock 1 8192; sock 2 12288; run_bin
  local bad; bad="$(grep -v -x -e '/groups /fo csv /nh' "$FIX/args.log" | head -1)"
  if [ -s "$FIX/args.log" ] && [ -z "$bad" ]; then _ok "probe args are exactly '/groups /fo csv /nh'"; else _fail "unexpected probe args: [$bad]"; fi
}
c_usage() {
  OUT="$(bash "$BIN_UNDER" --timeout abc 2>/dev/null)"; RC=$?; want "bad --timeout" 64
  OUT="$(bash "$BIN_UNDER" --sock-dir 2>/dev/null)"; RC=$?; want "missing value" 64
  OUT="$(bash "$BIN_UNDER" --bogus 2>/dev/null)"; RC=$?; want "unknown argument" 64
}
c_static_readonly() {  # text pin WITH a swap control: the code must not contain a state-changing Windows command
  local rx='powershell|pwsh|schtasks|sc\.exe|icacls|sdset|Start-Process|Set-[A-Z]|Register-|Stop-|Restart-|netsh|reg\.exe|wsl\.exe|shutdown'
  local code="$TMP/code-only.txt"
  grep -v '^[[:space:]]*#' "$BIN_UNDER" > "$code"
  if grep -E -i -q "$rx" "$code"; then _fail "script code mentions a state-changing command: $(grep -E -i -o "$rx" "$code" | head -1)"; else _ok "no state-changing Windows command in the code"; fi
  printf 'schtasks /Change /TN x\n' > "$TMP/control.txt"
  if grep -E -i -q "$rx" "$TMP/control.txt"; then _ok "control: the pin does flag schtasks"; else _fail "control: pin pattern is vacuous"; fi
}

CASES="c_basic_medium c_default_high c_nondefault_high c_all_dead c_dead_blocks_not_elevated c_stalled_elevated c_nonzero_high_label c_oversized_rid c_retry_transient c_no_label c_multi_label c_system_and_low c_boundary c_empty_dir c_env_poison c_dedupe c_timeout c_args_readonly c_usage c_static_readonly"

run_case() { FAILS=0; "$1"; return "$FAILS"; }

echo "wsl-interop-elevation-check controls (baseline)"
for c in $CASES; do
  echo " $c"
  BIN_UNDER="$BIN" VERBOSE=1 run_case "$c" || fail=1
done

# --- mutants: each mutation of the script must make its killer case FAIL (swap control = baseline above) ---
echo "mutants (each must be killed by its case)"
MUT_PY='import sys; s=open(sys.argv[1]).read(); old, new = sys.argv[3], sys.argv[4]; assert s.count(old)==1, "pattern count %d" % s.count(old); open(sys.argv[2],"w").write(s.replace(old,new))'
mut() { # id, killer case, old, new
  local id="$1" kill="$2" old="$3" new="$4" dst="$TMP/mut-$1.sh"
  if ! python3 -I -c "$MUT_PY" "$BIN" "$dst" "$old" "$new" 2>/dev/null; then echo "  FAIL $id: mutation did not apply (pattern drifted)"; fail=1; return; fi
  if cmp -s "$BIN" "$dst"; then echo "  FAIL $id: mutant identical to the script"; fail=1; return; fi
  chmod +x "$dst"
  BIN_UNDER="$dst" VERBOSE=0 run_case "$kill"
  if [ "$FAILS" -gt 0 ]; then echo "  ok   $id killed by $kill"; else echo "  FAIL $id SURVIVED $kill"; fail=1; fi
}
mut MA c_boundary          'elif [ "$rid" -ge 12288 ]' 'elif [ "$rid" -gt 12288 ]'
mut MB c_nondefault_high   'HIGH|SYSTEM) elevated=$((elevated + 1)); answered=$((answered + 1)) ;;' 'HIGH|SYSTEM) [ "$name" = "1_interop" ] && elevated=$((elevated + 1)); answered=$((answered + 1)) ;;'
mut MC c_dead_blocks_not_elevated 'MEDIUM|LOW) answered=$((answered + 1)) ;;' 'MEDIUM|LOW|dead) answered=$((answered + 1)) ;;'
mut MM c_oversized_rid     '[[ "$rid" =~ ^[0-9]{1,6}$ ]] || return 1' 'true'
mut MN c_retry_transient   'for attempt in 1 2; do' 'for attempt in 1; do'
mut MO c_stalled_elevated  'elif [ "$unproven" -gt 0 ]; then state="UNKNOWN"; rc=2' 'elif [ "$unproven" -gt 99 ]; then state="UNKNOWN"; rc=2'
mut MD c_env_poison        'WHOAMI="/mnt/c/Windows/System32/whoami.exe"' 'WHOAMI="${WHOAMI:-/mnt/c/Windows/System32/whoami.exe}"'
mut MF c_dedupe            'cache[$real]="$level"' 'true'
mut MH c_timeout           'timeout "$PROBE_TIMEOUT" "$WHOAMI"' '"$WHOAMI"'
mut MI c_default_high      'if [ "$elevated" -gt 0 ]; then state="ELEVATED"; rc=1' 'if [ "$elevated" -gt 99 ]; then state="ELEVATED"; rc=1'
mut MJ c_args_readonly     '"$WHOAMI" /groups /fo csv /nh 2>/dev/null' '"$WHOAMI" /all /fo csv /nh 2>/dev/null'
mut MK c_empty_dir         '  exit 3' '  exit 0'
mut ML c_static_readonly   'echo "WSL-INTEROP-ELEVATION: NOT-APPLICABLE no' 'powershell.exe -c x; echo "WSL-INTEROP-ELEVATION: NOT-APPLICABLE no'

if [ "$fail" = 0 ]; then echo "selftest: PASS"; exit 0; else echo "FAIL"; exit 1; fi
