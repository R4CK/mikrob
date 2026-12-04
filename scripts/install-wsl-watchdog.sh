#!/bin/bash
# Install the Windows-side WSL watchdog: the OUTER resilience net.
#
# The three in-WSL systemd guards recover component-level wedges (deaf channel,
# stuck modal, full disk) but they cannot recover a TOTAL WSL/systemd wedge --
# if the whole VM hangs, nothing inside it runs. This installs a Windows
# Scheduled Task that probes MikroB liveness from OUTSIDE the VM and, only after
# a SUSTAINED wedge, restarts the WSL distro (the boot autostart + systemd/linger
# bring MikroB back). High threshold + dual-signal probe so a healthy fleet is
# never nuked over a transient blip.
#
# WSL-only + idempotent. Safe to re-run (install-linux.sh / startup.sh call it).
# Non-WSL hosts and hosts without powershell.exe are a silent no-op.
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# WhiteHat2 delta NO-GO H1' (card 58badae1, comment 17781): the disabled/ready
# classification is a pure function, extracted so it can be unit-tested
# directly with synthetic English/Hungarian/empty/error-text samples -- not
# only through the end-to-end DRY_RUN seam, which never exercises this
# parsing at all. Classification source is `schtasks /Query ... /XML`, whose
# <Enabled> tag is NOT localized (unlike the /FO LIST text columns, which
# read "Letiltva"/"Deaktiviert" on a non-English Windows and silently fell
# through to "ready" -- the single most dangerous direction, since that path
# re-enables a disabled task). Fail-closed: anything that is not clearly
# "exists and enabled" or "does not exist" classifies as "unknown", and
# "unknown" is treated exactly like "disabled" by the caller (skip /Create).
classify_task_state() { # $1 = query exit code, stdin = query output (XML or empty)
  local rc="$1" out
  out="$(cat)"
  if [ "$rc" -ne 0 ] && [ -z "$out" ]; then
    echo "not-found"
    return
  fi
  if printf '%s' "$out" | grep -qi '<Enabled>false</Enabled>'; then
    echo "disabled"
    return
  fi
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -qi '<Enabled>true</Enabled>'; then
    echo "ready"
    return
  fi
  # Card cd872e72 (blocks d97659cb live install, backend3 msg 25088): Task
  # Scheduler's schema default for Settings/Enabled is true, and Windows
  # OMITS the element entirely when it was never explicitly toggled --
  # measured live on the real MikroB-WSL-Watchdog task, whose /Query /XML
  # has no <Enabled> tag at all. Treat an ABSENT <Enabled> as "ready", but
  # ONLY when the rest of the document is demonstrably well-formed (a
  # closed <Settings> block inside a closed root <Task> element) -- this is
  # what tells "the tag just wasn't written" apart from "the query
  # truncated or errored mid-stream", which must stay "unknown" exactly as
  # before.
  #
  # CYBERSEC L-1 (gate round 2, msg 25151): "absent" means the WORD Enabled
  # does not occur anywhere in the output, in ANY spelling -- not just the
  # one literal substring <Enabled>. A differently-spelled tag (a space
  # before the closing bracket, self-closing, namespaced, carrying an
  # attribute) still mentions the word and must stay unknown, never fall
  # through to ready: ready -> /Create would re-enable a disabled task if
  # Windows ever serialized a disabled flag that way, the one thing
  # 58badae1 H1 forbids.
  if [ "$rc" -eq 0 ] \
     && ! printf '%s' "$out" | grep -qi 'Enabled' \
     && printf '%s' "$out" | grep -qi '<Settings>' \
     && printf '%s' "$out" | grep -qi '</Settings>' \
     && printf '%s' "$out" | grep -qi '<Task' \
     && printf '%s' "$out" | grep -qi '</Task>'; then
    echo "ready"
    return
  fi
  echo "unknown"
}

# CLI-only entry point for the selftest to call classify_task_state() directly
# with synthetic input, with zero side effects and zero real binary calls.
# Usage: INSTALL_WSL_WATCHDOG_CLASSIFY_SELFTEST=1 bash install-wsl-watchdog.sh <rc> <<<"<query output>"
if [ "${INSTALL_WSL_WATCHDOG_CLASSIFY_SELFTEST:-0}" = "1" ]; then
  classify_task_state "${1:-1}"
  exit 0
fi

# --- guard: WSL only ---
if ! grep -qi microsoft /proc/version 2>/dev/null; then
  echo "not WSL -- Windows watchdog not applicable; no-op."
  exit 0
fi
# Card 58badae1 incident (2026-10-12 20:17, MikroB komment 17738): a prior
# selftest for this script faked LOCALAPPDATA but left TASK_NAME and the
# schtasks.exe path as the real, hardcoded production values -- so the "fake"
# run still registered a REAL Windows Scheduled Task under the REAL
# MikroB-WSL-Watchdog name (overwriting a deliberate Disable), and `/mnt/c`
# means even a "fake" LOCALAPPDATA path is still real storage on the C: drive.
# INSTALL_WSL_WATCHDOG_DRY_RUN=1 renders every file (PS1, launcher vbs) and
# prints the registration command it WOULD run, but calls neither
# powershell.exe nor schtasks.exe -- this is the ONLY mode a selftest may use.
#
# WhiteHat2 NO-GO H2 (card 58badae1, comment 17766): the old exact-match
# `[ "$DRY_RUN" = "1" ]` fails OPEN for any other truthy-looking value
# (true/yes/on/TRUE) -- those silently fell through to a REAL install. Any
# value is now normalized to exactly "1" or "0", and an unrecognized value
# aborts instead of guessing which one was meant.
DRY_RUN_RAW="${INSTALL_WSL_WATCHDOG_DRY_RUN:-0}"
case "${DRY_RUN_RAW,,}" in
  1|true|yes|on) DRY_RUN=1 ;;
  0|''|false|no|off) DRY_RUN=0 ;;
  *)
    echo "INSTALL_WSL_WATCHDOG_DRY_RUN='$DRY_RUN_RAW' is not a recognized boolean (1/true/yes/on or 0/false/no/off) -- refusing to guess; abort." >&2
    exit 1
    ;;
esac

# cybered test-isolation incident (card 58badae1, comment 17782, 20:47:38): a
# mutation of the DRY_RUN selector logic itself fell through to this REAL
# branch during a test run and called the real powershell.exe/schtasks.exe.
# These three paths are now independently overridable so a test harness can
# force them to local fake binaries as a SECOND, independent line of defense
# that does not depend on DRY_RUN's own selector being correct -- a selftest
# should set all three regardless of which DRY_RUN value it is exercising.
WSLEXE="${INSTALL_WSL_WATCHDOG_WSLEXE_BIN:-/mnt/c/Windows/System32/wsl.exe}"
WSL_USER="$(id -un)"

if [ "$DRY_RUN" = "1" ]; then
  PS="(dry-run: powershell.exe not invoked)"
else
  PS="${INSTALL_WSL_WATCHDOG_POWERSHELL_BIN:-}"
  [ -z "$PS" ] && PS="$(command -v powershell.exe || true)"
  [ -z "$PS" ] && PS="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
  if [ ! -x "$PS" ]; then
    echo "powershell.exe not reachable -- cannot install Windows watchdog; no-op."
    exit 0
  fi
fi

# --- guard: WSL only --- (checked after the dry-run PS resolve above so a
# dry-run on a non-WSL CI box still exercises the render path; the guard
# below still applies to a REAL install)
if [ "$DRY_RUN" != "1" ] && ! grep -qi microsoft /proc/version 2>/dev/null; then
  echo "not WSL -- Windows watchdog not applicable; no-op."
  exit 0
fi

# --- resolve the distro name (this VM) ---
DISTRO="${WSL_DISTRO_NAME:-}"
if [ -z "$DISTRO" ] && [ "$DRY_RUN" != "1" ]; then
  # Parse `wsl.exe -l -v`: prefer the default (*) row, else the first Running row.
  DISTRO="$("$WSLEXE" -l -v 2>/dev/null | tr -d '\0\r' | awk '/\*/{print $2; found=1} END{if(!found) print ""}')"
fi
[ -z "$DISTRO" ] && DISTRO="Ubuntu"

# --- Windows target dir (LOCALAPPDATA\MikroB), both Windows + WSL views ---
if [ "$DRY_RUN" = "1" ]; then
  # Entirely bypasses powershell.exe AND wslpath -- a dry-run must never
  # resolve to a real path under /mnt/c, real or "fake"-looking.
  WIN_LOCALAPPDATA="${INSTALL_WSL_WATCHDOG_DRYRUN_WIN_LOCALAPPDATA:-C:\\DRYRUN-NOT-REAL}"
  WSL_DIR="${INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR:?dry-run requires INSTALL_WSL_WATCHDOG_DRYRUN_WSL_DIR (a scratch dir, never under /mnt/c)}/MikroB"
  # WhiteHat2 NO-GO H2: the comment above said "never under /mnt/c" but nothing
  # enforced it -- a value under /mnt/ is real Windows-backed storage even
  # with a "fake"-looking name (the exact incident this card exists to fix).
  # cybered N9 (comment 17782): a textual-only check is beaten by a path like
  # "/tmp/../mnt/x" (never literally starts with "/mnt/"); normalize with
  # `realpath -m` (no filesystem access required, pure lexical resolution)
  # before comparing.
  WSL_DIR_REAL="$(realpath -m "$WSL_DIR")"
  case "$WSL_DIR_REAL" in
    /mnt/*)
      echo "resolves under /mnt/ ($WSL_DIR_REAL) -- refusing: dry-run must never touch real Windows-backed storage; abort." >&2
      exit 1
      ;;
  esac
else
  WIN_LOCALAPPDATA="$("$PS" -NoProfile -Command '$env:LOCALAPPDATA' 2>/dev/null | tr -d '\r')"
  [ -z "$WIN_LOCALAPPDATA" ] && { echo "could not resolve LOCALAPPDATA; abort"; exit 1; }
  WSLPATH_BIN="${INSTALL_WSL_WATCHDOG_WSLPATH_BIN:-wslpath}"
  WSL_DIR="$("$WSLPATH_BIN" -u "$WIN_LOCALAPPDATA")/MikroB"
fi

# cybered NO-GO N-iso (card 58badae1, comment 17806, incident 21:01:13): if
# the DRY_RUN selector itself is broken (bug or mutation), a fake
# powershell's made-up LOCALAPPDATA value still passes through the REAL
# wslpath -u and resolves to a real /mnt/c path, and mkdir -p below then
# creates it for real -- measured live, twice, by two different gate runs.
# Whenever ANY of the real-binary test overrides are set (the unambiguous
# signal that this is a test run), refuse a WSL_DIR under /mnt/ in BOTH
# branches, not only the dry-run one -- this does not depend on DRY_RUN
# having been selected correctly.
if [ -n "${INSTALL_WSL_WATCHDOG_SCHTASKS_BIN:-}${INSTALL_WSL_WATCHDOG_POWERSHELL_BIN:-}${INSTALL_WSL_WATCHDOG_WSLEXE_BIN:-}${INSTALL_WSL_WATCHDOG_WSLPATH_BIN:-}" ]; then
  WSL_DIR_TESTMODE_REAL="$(realpath -m "$WSL_DIR")"
  case "$WSL_DIR_TESTMODE_REAL" in
    /mnt/*)
      echo "test-mode binary override(s) detected (INSTALL_WSL_WATCHDOG_*_BIN) but WSL_DIR resolves under /mnt/ ($WSL_DIR_TESTMODE_REAL) -- refusing to touch real Windows-backed storage during a test run; abort." >&2
      exit 1
      ;;
  esac
fi

WIN_DIR="${WIN_LOCALAPPDATA}\\MikroB"
mkdir -p "$WSL_DIR"

WATCHDOG_WIN="${WIN_DIR}\\mikrob-wsl-watchdog.ps1"
WATCHDOG_WSL="${WSL_DIR}/mikrob-wsl-watchdog.ps1"
# CYBERSEC NO-GO F-1 (card 6325600d-fix-round, comment 41640 on b736f51a): the
# CreateInstance/timeout classifier used to be an inline expression in the main
# PS1 body, which a Linux sandbox cannot execute -- so the only verification
# available was grepping its source text, which cannot prove the classifier
# actually MATCHES real wsl.exe output. Extracted into its own, dot-sourceable,
# side-effect-free file so a selftest can load it into a REAL PowerShell
# process (reachable here via /mnt/c interop) and call it with synthetic
# input -- a genuine behavioral test, not a text pin.
CLASSIFIERS_WIN="${WIN_DIR}\\mikrob-wsl-watchdog-classifiers.ps1"
CLASSIFIERS_WSL="${WSL_DIR}/mikrob-wsl-watchdog-classifiers.ps1"
# Card 58badae1 incident: TASK_NAME is deliberately NOT overridable by a plain
# env var with no other guard -- a dry-run never reaches the registration
# call at all (see section 2 below), so there is no name to isolate; a REAL
# install must always use the real production name.
TASK_NAME="MikroB-WSL-Watchdog"
SCHTASKS="${INSTALL_WSL_WATCHDOG_SCHTASKS_BIN:-/mnt/c/Windows/System32/schtasks.exe}"

# Fresh-boot grace (card 58badae1 original requirement + F1 follow-up): skip
# UNHEALTHY counting for the first N seconds of WSL distro uptime, default 25
# minutes, configurable, behavior beyond the window unchanged.
FRESH_BOOT_GRACE_SEC="${WSL_WATCHDOG_FRESH_BOOT_GRACE_SEC:-1500}"

# ----------------------------------------------------------------------------
# 0) Classifier library: pure functions only, no side effects, so a selftest
#    can dot-source this ALONE and call them directly (see 1 above for why).
# ----------------------------------------------------------------------------
cat > "$CLASSIFIERS_WSL" <<'CLASSIFIERSEOF'
# MikroB WSL watchdog classifiers -- pure functions, zero side effects.
# Auto-generated by scripts/install-wsl-watchdog.sh; edit the generator, not
# this copy. Dot-sourced by the main watchdog PS1 AND by the selftest.

# CYBERSEC NO-GO F-1 (card 6325600d-fix-round, comment 41640): wsl.exe's own
# error text can reach PowerShell as a native-command stdout/stderr stream
# decoded through an 8-bit console codepage even though the bytes are really
# UTF-16LE -- measured live on this host (read-only probe against a
# nonexistent distro): the resulting .NET string has a literal NUL character
# between every real letter ("C\0r\0e\0a\0t\0e..."), which defeats a plain
# -match 'CreateInstance' even though $probeErr (ErrorRecord-only) is also
# empty, because the text landed in the stdout stream instead. Stripping NULs
# before matching is codepage-agnostic -- it does not need to guess which
# encoding produced the corruption, only that the real letters are still
# there with NULs interleaved.
function Test-WslCreateInstanceTimeout([string]$combinedText) {
  $clean = $combinedText -replace [char]0, ''
  return ($clean -match '(?i)CreateInstance') -or ($clean -match '0x800705b4')
}
CLASSIFIERSEOF
echo "Rendered classifier library -> $CLASSIFIERS_WIN"

# ----------------------------------------------------------------------------
# 1) The watchdog PS1. Probes liveness via the in-WSL probe script; on a
#    sustained wedge (MAX_FAILS consecutive) restarts the distro.
# ----------------------------------------------------------------------------
cat > "$WATCHDOG_WSL" <<PS1EOF
# MikroB WSL watchdog -- outer net for a TOTAL WSL/VM wedge. Auto-generated by
# scripts/install-wsl-watchdog.sh; edit the generator, not this copy.
. "$CLASSIFIERS_WIN"
\$Distro      = "$DISTRO"
\$WslUser     = "$WSL_USER"
\$Probe       = "$INSTALL_DIR/scripts/wsl-liveness-probe.sh"
\$RollbackCmd = "$INSTALL_DIR/scripts/wsl-watchdog-rollback-notify.sh"
\$UnplannedRestartNotifyCmd = "$INSTALL_DIR/scripts/wsl-watchdog-unplanned-restart-notify.sh"
\$HolderEnsureCmd = "$INSTALL_DIR/scripts/wsl-watchdog-holder-ensure.sh"
\$HolderCapNotifyCmd = "$INSTALL_DIR/scripts/wsl-watchdog-holder-cap-notify.sh"
# Card b736f51a (incident 2026-11-25, 15:07-19:11): the VM-level wedge made
# EVERY wsl.exe call fail with Wsl/Service/CreateInstance/0x800705b4 (timeout)
# from 15:43 onward -- 'wsl --terminate' cannot free a host-side vCPU wedge,
# only 'wsl --shutdown' (tears down the whole WSL2 VM) or a WslService restart
# can. \$TelegramConfigFile is read PURELY from Windows (never through wsl.exe),
# so the out-of-VM alert still works even when the VM cannot be entered at all
# -- the exact condition that left Peti with no alert for 4h.
\$TelegramConfigFile = "\$env:LOCALAPPDATA\\MikroB\\telegram-windows-alert.json"
# Card d97659cb: tick cadence dropped 5-min -> 1-min (see the schtasks
# registration below), so MaxFails is re-expressed at the new cadence to
# keep the SAME ~15-minute wall-clock restart threshold (15 ticks @ 1-min,
# was 3 ticks @ 5-min) -- Peti's "sustained wedge" bar did not change, only
# how finely it is sampled.
\$MaxFails    = 15   # consecutive fails (~15 min @ 1-min cadence) before a restart
# Peti 2026-08-05: "if you can't start on the first try, try 2 more times, then
# restore yourself to the last working backup -- I shouldn't have to start WSL
# myself." MaxRestarts bounds how many times this watchdog will blindly
# terminate+relaunch the distro before giving up and rolling the repo back
# instead of retrying forever (the prior behavior: unbounded restarts every
# ~15min for hours during the 2026-08-05 ollama/dxg VM crash-loop incident).
\$MaxRestarts = 3
# Card 58badae1 (fresh-boot grace): a just-booted distro legitimately needs a
# few minutes before the dashboard/channels come up. Without this, every boot
# read 3x UNHEALTHY and triggered an unnecessary restart cycle. Skipped reads
# during the window are logged but never advance \$fails.
\$FreshBootGraceSec = $FRESH_BOOT_GRACE_SEC
# N2 (cybered 17782, MikroB 17774): the grace window must be upper-bounded --
# the PID1-age clock (M1) resets to near-zero on every watchdog-issued
# restart, so a genuine boot-loop (the distro dying and restarting faster
# than the grace window) would otherwise skip forever and never reach
# MaxFails. After MaxFreshSkips consecutive skips (~50 min @ 1-min cadence,
# re-expressed from the old 5-min cadence by card d97659cb to keep the same
# wall-clock boundary: 50 ticks @ 1-min, was 10 ticks @ 5-min), this read
# counts toward \$fails like any other, instead of being skipped.
\$MaxFreshSkips = 50
\$StateDir    = "\$env:LOCALAPPDATA\\MikroB"
\$StateFile   = "\$StateDir\\wsl-watchdog-fails.txt"
\$RestartCountFile = "\$StateDir\\wsl-watchdog-restart-count.txt"
\$FreshSkipCountFile = "\$StateDir\\wsl-watchdog-freshskip-count.txt"
\$EscalationTierFile = "\$StateDir\\wsl-watchdog-escalation-tier.txt"
# card 6325600d-fix-round / CYBERSEC NO-GO 41640 F-4: a timestamp of the last
# escalation ACTION (shutdown/service-restart issued), so the next tick can
# enforce a minimum cool-down before advancing to a MORE destructive tier --
# without this, a tick right after 'wsl --shutdown' that still sees a
# boot-time error escalates straight to a WslService restart, tearing down
# every WSL VM on the host, not just the wedged one.
\$EscalationActionTimeFile = "\$StateDir\\wsl-watchdog-escalation-action-time.txt"
\$EscalationCooldownSec = 120
# F-3: latch the GIVE-UP alert to once per incident (not once per tick) --
# reset only on a healthy read, alongside every other per-incident counter.
\$GiveUpAlertedFile = "\$StateDir\\wsl-watchdog-giveup-alerted.txt"
\$LastUptimeFile = "\$StateDir\\wsl-watchdog-last-uptime.txt"
# CYBERSEC NO-GO F-2 / QA FAIL (card 3f6bb903): cap holder relaunches per
# rolling window so a misfiring check (or a holder that keeps dying right
# after being launched) cannot pile up hidden wsl.exe+sleep processes
# forever. Counted per HOLDER PROCESS launched, not per tick (card
# d97659cb: a single tick can now launch up to 2 at once, from zero
# holders, so counting ticks would silently double the real cap).
# \$MaxHolderRelaunchesPerWindow=30 in a \$HolderRelaunchWindowSec=3600 window
# is roughly half the 60 ticks/hour the 1-min cadence allows (was 6 of 12
# ticks/hour at the old 5-min cadence, same ~50% ratio) -- generous enough
# for a real, repeated recovery, tight enough to catch a genuine loop well
# before it accumulates double-digit processes.
\$HolderRelaunchCountFile = "\$StateDir\\wsl-watchdog-holder-relaunch-count.txt"
\$HolderRelaunchWindowStartFile = "\$StateDir\\wsl-watchdog-holder-relaunch-window-start.txt"
\$MaxHolderRelaunchesPerWindow = 30
\$HolderRelaunchWindowSec = 3600
# CYBERSEC GO 39120 L-2 / CYBERED GO 39119 F-2 (d97659cb): at the 1-min
# cadence the cap-reached branch would otherwise notify on EVERY tick for
# the rest of the window once the cap is hit (up to ~45 messages/hour, was
# ~6/hour at the old 5-min cadence) -- throttle to at most ONE notify per
# relaunch window (keyed on the same window-start value the cap itself
# uses), logging every tick regardless so the state is still visible on disk.
\$HolderCapNotifiedWindowFile = "\$StateDir\\wsl-watchdog-holder-cap-notified-window.txt"
\$LogFile     = "\$StateDir\\wsl-watchdog.log"
New-Item -ItemType Directory -Force -Path \$StateDir | Out-Null
function Log(\$m){ "\$(Get-Date -Format o) \$m" | Out-File -Append -Encoding utf8 \$LogFile }

# Card b736f51a: out-of-VM Telegram alert. Reads the bot token/chat id from a
# Windows-native JSON file (never passed as an argument, never written to
# \$LogFile) and calls the Telegram API directly from PowerShell -- no wsl.exe,
# so this still works when the distro cannot be entered at all. Missing config
# or a send failure is logged and swallowed (best-effort, never blocks the
# watchdog's own recovery actions).
function Send-WindowsTelegramAlert(\$text) {
  if (-not (Test-Path \$TelegramConfigFile)) {
    Log "out-of-VM Telegram alert SKIPPED: config missing (\$TelegramConfigFile) -- provision token+chat_id there"
    return
  }
  try {
    \$cfg = Get-Content \$TelegramConfigFile -Raw | ConvertFrom-Json
    \$uri = "https://api.telegram.org/bot\$(\$cfg.token)/sendMessage"
    Invoke-RestMethod -Uri \$uri -Method Post -Body @{ chat_id = \$cfg.chat_id; text = \$text } -TimeoutSec 10 | Out-Null
    Log "out-of-VM Telegram alert sent"
  } catch {
    Log "out-of-VM Telegram alert FAILED: \$(\$_.Exception.Message)"
  }
}

# CYBERSEC NO-GO F-4 (comment 41640): a tick right after an escalation action
# (wsl --shutdown, a WslService restart) that still sees a boot-time error
# used to escalate straight to the NEXT, more destructive tier -- tearing
# down every WSL VM on the host, not just the wedged one, if the VM was
# simply still booting. Require a minimum elapsed time since the last
# escalation ACTION (not since the last tick) before advancing further.
function Test-EscalationCooldownElapsed() {
  if (-not (Test-Path \$EscalationActionTimeFile)) { return \$true }
  \$lastActionEpoch = [long](Get-Content \$EscalationActionTimeFile -ErrorAction SilentlyContinue)
  \$nowEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  return (\$nowEpoch - \$lastActionEpoch) -ge \$EscalationCooldownSec
}
function Set-EscalationActionTime() {
  \$nowEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  Set-Content -Path \$EscalationActionTimeFile -Value "\$nowEpoch"
}

# CYBERSEC NO-GO F-2 (comment 41640): the watchdog task is registered at the
# DEFAULT, non-elevated run level by design (no /RL HIGHEST) -- elevating it
# is Peti's decision, not something this script does automatically. The
# WslService DACL grants only SYSTEM/Administrators start/stop rights, so
# Restart-Service predictably fails access-denied from this task. The old
# code swallowed that into a log line ("may need elevation") while still
# unconditionally claiming the tier-2 action was "issued" and alerting as if
# it had worked. Returns whether the restart actually happened, so the
# caller can report the truth instead.
function Invoke-Tier2WslServiceRestart() {
  try {
    Restart-Service -Name "WslService" -Force -ErrorAction Stop
    Log "WslService restarted (escalation tier 2)"
    return \$true
  } catch {
    Log "WslService restart FAILED: \$(\$_.Exception.Message) -- this task is unelevated by design; it will not attempt to elevate itself"
    return \$false
  }
}

# Probe INSIDE wsl. If the VM/systemd is wedged, wsl.exe can't run it and
# \$LASTEXITCODE != 0 -> that IS the total-wedge signal. 2>&1 keeps stderr in
# the same native call (card b736f51a needs it to detect a CreateInstance
# timeout) instead of a second wsl.exe invocation, which would double every
# side effect the probe has and could itself hang on a wedged VM.
\$raw = & wsl.exe -d \$Distro -u \$WslUser -- \$Probe 2>&1
\$probeExit = \$LASTEXITCODE
\$out = (\$raw | Where-Object { \$_ -isnot [System.Management.Automation.ErrorRecord] }) -join "\`n"
\$probeErr = (\$raw | Where-Object { \$_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { \$_.ToString() }) -join "\`n"
# Card 035d02fc (OK-match fail-open): -match is case-INSENSITIVE and
# unanchored, so the UNHEALTHY line's own "channel_ok=0"/"channel_ok=1" text
# contains "ok" and used to satisfy this condition regardless of \$out's real
# verdict -- the only thing actually gating a false-healthy read was
# \$probeExit, which the wsl-liveness-probe.sh contract already guarantees
# matches (exit 0 only on its own "OK" line). -cmatch '^OK' makes the text
# check agree with that contract directly instead of relying on probeExit
# alone to compensate for a loose string match.
\$healthy = (\$probeExit -eq 0) -and (\$out -cmatch '^OK')

# Card 3f6bb903: ensure exactly one keepalive holder exists on EVERY tick, not
# only right after a watchdog-issued restart. The restart branch further below
# already launches one, but if that holder process dies later for an unrelated
# reason (measured: 2026-11-25 21:56, cause unknown), nothing re-launched it
# until the NEXT restart -- and both the \$healthy early-exit above and the
# fresh-boot-grace skip below return before ever reaching that branch, so the
# distro silently lost its only anti-idle-termination client and powered off
# ~14 min later with no watchdog action at all.
#
# CYBERED NO-GO (comment 38947, F-1/F-2): calling 'pgrep -f "sleep infinity"'
# directly through wsl.exe's '--' hop (the prior form of this check) is
# unproven and measured both ways -- a self-matching parent shell makes it
# never relaunch, or lost quoting on the way in makes it relaunch on EVERY
# tick unboundedly. \$HolderEnsureCmd is a dedicated, named, Linux-testable
# script invoked the SAME way the rollback/notify scripts already are
# (bash -lc on a plain path, nothing left for wsl.exe to mis-quote), and it
# reports a precise exit code rather than an ambiguous LASTEXITCODE: 0 =
# TARGET_HOLDERS present, 1 = fewer (relaunch the \`need=<n>\` from the
# HOLDER_MISSING line), 2 = more than target / ambiguous/error (do NOT
# relaunch, to avoid piling up duplicates on top of an already-odd state --
# the F-2 fix). Checking the HOLDER_MISSING marker in addition to exit=1
# guards against a wsl.exe-level failure (VM wedge) coincidentally also
# returning 1 and being mistaken for a clean "fewer than target" answer.
\$holderOut = & wsl.exe -d \$Distro -u \$WslUser -e bash -lc \$HolderEnsureCmd 2>\$null
\$holderCheckExit = \$LASTEXITCODE
# Card d97659cb: the target is now 2 holders, so a missing-holder tick can
# need to launch 1 OR 2, never guessed -- parsed straight from the script's
# own \`need=<n>\` field (the single source of truth already enforced by
# wsl-watchdog-holder-ensure.sh's TARGET_HOLDERS). An unparseable need=
# (should be impossible given the contract) is treated as 0 -- fail-closed,
# never launch on a reading we cannot trust.
#
# CYBERED GO 39119 F-1 / CYBERSEC GO 39120 L-5: wsl.exe -e bash -lc can print
# MORE THAN ONE stdout line (a login-profile banner), which makes \$holderOut
# a PowerShell ARRAY -- \`-match\` against an array returns the matching
# elements but does NOT populate \$matches, so the regex group below would
# silently read nothing and \$holderNeeded would stay 0 even though the
# single real line DOES contain need=<n>. Join to one string first so the
# match always runs against a plain string, array or not.
\$holderNeeded = 0
\$holderOutJoined = (\$holderOut -join ' ')
if (\$holderOutJoined -match 'need=([0-9]+)') { \$holderNeeded = [int]\$matches[1] }
if (\$holderCheckExit -eq 1 -and (\$holderOut -cmatch '^HOLDER_MISSING') -and \$holderNeeded -gt 0) {
  # CYBERSEC NO-GO F-2 / QA FAIL: a relaunch decision is capped per rolling
  # window BEFORE acting on it -- a holder that keeps dying right after
  # launch (or a persistently misfiring check) must give up and alert
  # instead of piling up hidden processes every tick forever. The cap is
  # charged by HOLDER PROCESS, not by tick: a tick that needs 2 charges 2.
  \$holderRelaunchWindowStart = 0
  if (Test-Path \$HolderRelaunchWindowStartFile) { \$holderRelaunchWindowStart = [long](Get-Content \$HolderRelaunchWindowStartFile -ErrorAction SilentlyContinue) }
  \$nowEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  if (\$holderRelaunchWindowStart -eq 0 -or (\$nowEpoch - \$holderRelaunchWindowStart) -gt \$HolderRelaunchWindowSec) {
    \$holderRelaunchWindowStart = \$nowEpoch
    Set-Content -Path \$HolderRelaunchWindowStartFile -Value "\$holderRelaunchWindowStart"
    Set-Content -Path \$HolderRelaunchCountFile -Value "0"
  }
  \$holderRelaunchCount = 0
  if (Test-Path \$HolderRelaunchCountFile) { \$holderRelaunchCount = [int](Get-Content \$HolderRelaunchCountFile -ErrorAction SilentlyContinue) }

  if ((\$holderRelaunchCount + \$holderNeeded) -gt \$MaxHolderRelaunchesPerWindow) {
    # Fail-closed: a tick needing 2 but with only 1 left in the budget does
    # NOT launch a partial 1 -- a half-satisfied need is indistinguishable
    # from a slow recovery and would mask the cap being hit.
    Log "holder-ensure: relaunch cap would be exceeded (\$holderRelaunchCount + need \$holderNeeded > \$MaxHolderRelaunchesPerWindow in the current \${HolderRelaunchWindowSec}s window) -- NOT relaunching, alerting instead"
    # L-2/F-2 throttle: notify at most once per window, logging every tick
    # regardless -- the window's own start value is the dedupe key.
    \$lastNotifiedWindow = 0
    if (Test-Path \$HolderCapNotifiedWindowFile) { \$lastNotifiedWindow = [long](Get-Content \$HolderCapNotifiedWindowFile -ErrorAction SilentlyContinue) }
    if (\$lastNotifiedWindow -ne \$holderRelaunchWindowStart) {
      & wsl.exe -d \$Distro -u \$WslUser -e bash -lc \$HolderCapNotifyCmd 2>\$null
      Set-Content -Path \$HolderCapNotifiedWindowFile -Value "\$holderRelaunchWindowStart"
    }
  } else {
    \$holderRelaunchCount += \$holderNeeded
    Set-Content -Path \$HolderRelaunchCountFile -Value "\$holderRelaunchCount"
    Log "fewer than target keepalive holders on this tick (out='\$holderOut') -- launching \$holderNeeded (\$holderRelaunchCount/\$MaxHolderRelaunchesPerWindow this window)"
    for (\$i = 0; \$i -lt \$holderNeeded; \$i++) {
      Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
    }
  }
} elseif (\$holderCheckExit -eq 0) {
  # A holder is confirmed present -- reset the relaunch cap so a PAST
  # incident does not leave a near-exhausted counter sitting around for the
  # NEXT time a holder genuinely goes missing.
  Set-Content -Path \$HolderRelaunchCountFile -Value "0"
} else {
  Log "holder-ensure check inconclusive (exit=\$holderCheckExit out='\$holderOut') -- NOT relaunching (fail-closed; avoids an unbounded relaunch flood on a VM/probe failure or an ambiguous multi-holder state)"
}

# Read the DISTRO's PID 1 age INSIDE wsl (a separate call -- the liveness
# probe's own exit code/output must stay UNHEALTHY-or-OK only, this is a
# second, independent signal), unconditionally on every tick now (card
# 3f6bb903: the fresh-boot-grace check below used to be the only reader, which
# meant a healthy read, or a tick that exits early right above, never looked
# at uptime at all -- so a silent idle-restart that happened to come back
# healthy by the next tick would never be detected or alerted on).
# WhiteHat2 NO-GO M1 (card 58badae1, comment 17766): /proc/uptime is the WSL2
# VM's lifetime, not the distro's -- measured live, /proc/uptime read 10887s
# (3h) while the distro's own PID 1 was only 1703s old, because
# vmIdleTimeout=-1 keeps the VM up across this watchdog's own
# terminate+relaunch. 'ps -o etimes= -p 1' is the distro instance's own clock.
# A failed read (wedged VM) falls through as uptimeSec=0, both "not fresh" for
# the grace window below and "unknown" for the unplanned-restart check (never
# alerts on a read it could not take).
\$uptimeOut = & wsl.exe -d \$Distro -u \$WslUser -- ps -o etimes= -p 1 2>\$null
\$uptimeSec = 0
# cybered N10 (comment 17782): an unanchored match takes the first digit
# sequence ANYWHERE in the output, including inside an unrelated warning
# string on a 0-exit run -- anchor to "the whole trimmed line is a number".
if (\$LASTEXITCODE -eq 0 -and \$uptimeOut -match '^\s*([0-9]+)\s*$') { \$uptimeSec = [double]\$matches[1] }

# Card 3f6bb903 (unplanned-restart alert): a drop in PID 1 age between two
# ticks means the distro restarted since the last tick. The restart branch
# further below zeroes \$LastUptimeFile itself right after issuing a restart,
# so a drop caused BY this watchdog never reaches here as a surprise -- only a
# restart this watchdog did not cause (holder death, manual Windows action,
# crash) produces a drop against the stored baseline, and that is exactly
# what gets alerted.
\$lastUptime = 0
if (Test-Path \$LastUptimeFile) { \$lastUptime = [double](Get-Content \$LastUptimeFile -ErrorAction SilentlyContinue) }
if (\$uptimeSec -gt 0 -and \$lastUptime -gt 0 -and \$uptimeSec -lt \$lastUptime) {
  Log "distro uptime reset (\${lastUptime}s -> \${uptimeSec}s) without this watchdog issuing a restart -- alerting"
  & wsl.exe -d \$Distro -u \$WslUser -e bash -lc \$UnplannedRestartNotifyCmd 2>\$null
}
if (\$uptimeSec -gt 0) { Set-Content -Path \$LastUptimeFile -Value "\$uptimeSec" }

if (\$healthy) {
  Set-Content -Path \$StateFile -Value "0"
  Set-Content -Path \$RestartCountFile -Value "0"
  Set-Content -Path \$FreshSkipCountFile -Value "0"
  Set-Content -Path \$EscalationTierFile -Value "0"
  Set-Content -Path \$GiveUpAlertedFile -Value "0"
  exit 0
}

# Card b736f51a (incident 2026-11-25): a CreateInstance/timeout error means
# wsl.exe itself could not even launch into the distro -- a stronger signal
# than a mere probe-UNHEALTHY read, and one 'wsl --terminate' already proved
# (9x that night) it cannot fix. Escalate immediately instead of waiting
# through \$MaxFails/\$MaxRestarts cycles that would just repeat the same
# ineffective action.
#
# CYBERSEC NO-GO F-1 (comment 41640): the error text can land in \$out
# (stdout) instead of \$probeErr (ErrorRecord-only) -- measured live, wsl.exe's
# own error print is a plain stdout line, never an ErrorRecord. Classify on
# BOTH streams combined via Test-WslCreateInstanceTimeout (dot-sourced from
# the classifier library above), which also strips the NUL corruption.
\$createInstanceTimeout = Test-WslCreateInstanceTimeout("\$out\`n\$probeErr")
if (\$createInstanceTimeout) {
  \$tier = 0
  if (Test-Path \$EscalationTierFile) { \$tier = [int](Get-Content \$EscalationTierFile -ErrorAction SilentlyContinue) }
  Log "probe call failed with a CreateInstance/timeout error (wsl.exe cannot launch into the distro, tier=\$tier, err='\$probeErr')"
  # F-4: do not advance past an already-escalated tier before the cool-down
  # since the LAST action elapses -- a tick right after 'wsl --shutdown' that
  # still sees a boot-time error must not jump straight to a service restart.
  if (\$tier -ge 1 -and -not (Test-EscalationCooldownElapsed)) {
    Log "escalation cool-down not elapsed since the last action (tier=\$tier) -- holding, not advancing this tick"
  } elseif (\$tier -lt 1) {
    & wsl.exe --shutdown 2>\$null
    Start-Sleep -Seconds 5
    Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
    Set-Content -Path \$EscalationTierFile -Value "1"
    Set-EscalationActionTime
    Log "wsl --shutdown issued (escalation tier 1, triggered by CreateInstance timeout)"
    Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro probe failed with a CreateInstance timeout -- escalated to 'wsl --shutdown'."
  } elseif (\$tier -lt 2) {
    \$tier2Ok = Invoke-Tier2WslServiceRestart
    Start-Sleep -Seconds 5
    Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
    Set-Content -Path \$EscalationTierFile -Value "2"
    Set-EscalationActionTime
    if (\$tier2Ok) {
      Log "escalation tier 2 action issued (triggered by CreateInstance timeout)"
      Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro still failing with a CreateInstance timeout after 'wsl --shutdown' -- attempted a WslService restart."
    } else {
      Log "escalation tier 2 could NOT restart WslService (insufficient rights, unelevated task) -- alerting honestly instead of claiming the restart happened"
      Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro still failing with a CreateInstance timeout after 'wsl --shutdown'. Could NOT restart WslService (insufficient rights -- this task runs unelevated by design). Manual intervention or an elevated task needed."
    }
  } else {
    Log "GIVING UP: CreateInstance timeout persists after shutdown + WslService restart escalation -- nothing left to try automatically."
    # F-3: alert once per incident, not once per tick -- \$GiveUpAlertedFile is
    # reset only on a healthy read (see the \$healthy block above).
    \$giveUpAlerted = (Test-Path \$GiveUpAlertedFile) -and ((Get-Content \$GiveUpAlertedFile -ErrorAction SilentlyContinue) -eq "1")
    if (-not \$giveUpAlerted) {
      Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro still unreachable (CreateInstance timeout) after shutdown + WslService restart escalation. Manual intervention needed."
      Set-Content -Path \$GiveUpAlertedFile -Value "1"
    } else {
      Log "give-up alert already sent for this incident -- not re-alerting"
    }
  }
  Set-Content -Path \$StateFile -Value "0"
  exit 0
}

if (\$uptimeSec -gt 0 -and \$uptimeSec -lt \$FreshBootGraceSec) {
  \$freshSkips = 0
  if (Test-Path \$FreshSkipCountFile) { \$freshSkips = [int](Get-Content \$FreshSkipCountFile -ErrorAction SilentlyContinue) }
  \$freshSkips++
  if (\$freshSkips -lt \$MaxFreshSkips) {
    Set-Content -Path \$FreshSkipCountFile -Value "\$freshSkips"
    Log "probe unhealthy (out='\$out' exit=\$probeExit) -- SKIPPED, fresh boot (uptime=\${uptimeSec}s < grace=\${FreshBootGraceSec}s, skip \$freshSkips/\$MaxFreshSkips)"
    exit 0
  }
  Log "probe unhealthy (out='\$out' exit=\$probeExit) -- fresh-boot grace EXCEEDED MaxFreshSkips (\$MaxFreshSkips): treating as a boot-loop, counting toward failure threshold"
  # cybered N2 (card 58badae1, comment 17806): resetting to 0 here meant only
  # 1 read in every MaxFreshSkips actually counted toward \$fails during a
  # sustained boot-loop (MaxFails=3 would need 30 reads, not 3). Saturating
  # at \$MaxFreshSkips instead of resetting means every read from this point
  # on falls through to the normal \$fails++ below -- a healthy read is still
  # the only thing that resets this counter (see the \$healthy block above).
  Set-Content -Path \$FreshSkipCountFile -Value "\$MaxFreshSkips"
}

\$fails = 0
if (Test-Path \$StateFile) { \$fails = [int](Get-Content \$StateFile -ErrorAction SilentlyContinue) }
\$fails++
Set-Content -Path \$StateFile -Value "\$fails"
Log "probe unhealthy (out='\$out' exit=\$probeExit) -- consecutive fails=\$fails/\$MaxFails"

if (\$fails -ge \$MaxFails) {
  \$restarts = 0
  if (Test-Path \$RestartCountFile) { \$restarts = [int](Get-Content \$RestartCountFile -ErrorAction SilentlyContinue) }
  \$restarts++

  if (\$restarts -le \$MaxRestarts) {
    Log "RESTARTING WSL distro \$Distro (sustained wedge, attempt \$restarts/\$MaxRestarts)"
    & wsl.exe --terminate \$Distro 2>\$null
    Start-Sleep -Seconds 5
    # Card 58badae1 F1 (root cause): relaunching via a wsl.exe call that runs
    # an immediately-exiting command used to be the restart step, but that
    # command exits right away, and with it the ONLY wsl.exe client holding
    # the VM open -- the distro powers off again ~30s later
    # (measured: 20+ times in one night). Start-Process spawns wsl.exe as an
    # INDEPENDENT Windows process, detached from this watchdog run (which
    # itself exits after this script returns), running 'sleep infinity'
    # inside the distro -- the same holding-client pattern as the
    # Startup-folder MikroB-WSL-Keepalive.vbs launcher, just issued here too
    # so the distro survives even if that separate launcher is not running.
    Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
    Set-Content -Path \$RestartCountFile -Value "\$restarts"
    Set-Content -Path \$StateFile -Value "0"
    # Card 3f6bb903: this restart is EXPECTED to reset the distro's PID 1 age --
    # zero the stored baseline ourselves so the next tick's unplanned-restart
    # check does not mistake our own action for a surprise.
    Set-Content -Path \$LastUptimeFile -Value "0"
    Log "WSL restart issued (holding process launched via Start-Process)"
  } else {
    # Card b736f51a: 'wsl --terminate' exhausting \$MaxRestarts without the
    # probe ever going healthy is itself the same "terminate doesn't work"
    # signal as a CreateInstance timeout -- escalate through the same tiers
    # instead of rolling back immediately (rollback needs to ENTER the distro
    # too, so it is the LAST resort, not the first).
    \$tier = 0
    if (Test-Path \$EscalationTierFile) { \$tier = [int](Get-Content \$EscalationTierFile -ErrorAction SilentlyContinue) }
    # F-4: same cool-down as the immediate CreateInstance path -- a tick right
    # after an escalation action must not jump straight to a more destructive
    # tier just because the probe is still unhealthy from the VM rebooting.
    if (\$tier -ge 1 -and -not (Test-EscalationCooldownElapsed)) {
      Log "escalation cool-down not elapsed since the last action (tier=\$tier) -- holding, not advancing this tick"
    } elseif (\$tier -lt 1) {
      Log "GIVING UP after \$MaxRestarts terminate-based restarts -- escalating to 'wsl --shutdown'"
      & wsl.exe --shutdown 2>\$null
      Start-Sleep -Seconds 5
      Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
      Set-Content -Path \$EscalationTierFile -Value "1"
      Set-EscalationActionTime
      Log "wsl --shutdown issued (escalation tier 1)"
      Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro would not recover via terminate -- escalated to 'wsl --shutdown'."
    } elseif (\$tier -lt 2) {
      Log "GIVING UP after shutdown escalation also failed to recover -- escalating to a WslService restart"
      \$tier2Ok = Invoke-Tier2WslServiceRestart
      Start-Sleep -Seconds 5
      Start-Process -WindowStyle Hidden -FilePath "wsl.exe" -ArgumentList @("-d", \$Distro, "--exec", "/bin/sleep", "infinity")
      Set-Content -Path \$EscalationTierFile -Value "2"
      Set-EscalationActionTime
      if (\$tier2Ok) {
        Log "escalation tier 2 action issued"
        Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro still not recovering after 'wsl --shutdown' -- attempted a WslService restart."
      } else {
        Log "escalation tier 2 could NOT restart WslService (insufficient rights, unelevated task) -- alerting honestly instead of claiming the restart happened"
        Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro still not recovering after 'wsl --shutdown'. Could NOT restart WslService (insufficient rights -- this task runs unelevated by design). Manual intervention or an elevated task needed."
      }
    } else {
      Log "GIVING UP after terminate + shutdown + WslService restart all failed -- triggering in-WSL auto-rollback (best-effort, may also fail if the VM is still unreachable)"
      & wsl.exe -d \$Distro -u \$WslUser -e bash -lc \$RollbackCmd 2>\$null
      Set-Content -Path \$EscalationTierFile -Value "0"
      Log "auto-rollback command issued"
      Send-WindowsTelegramAlert "MikroB WSL watchdog: distro \$Distro did not recover after terminate + shutdown + WslService restart -- triggered in-WSL auto-rollback (best-effort)."
    }
    Set-Content -Path \$RestartCountFile -Value "0"
    Set-Content -Path \$StateFile -Value "0"
  }
}
exit 0
PS1EOF

echo "Rendered Windows watchdog for distro=$DISTRO user=$WSL_USER -> $WIN_DIR"

# ----------------------------------------------------------------------------
# 1b) Hidden VBS launcher: wscript (windowless GUI host) -> powershell hidden.
#     WITHOUT this the 5-min task pops a console window EVERY run: the task runs
#     in the interactive session, and `powershell -WindowStyle Hidden` only
#     hides the powershell host AFTER it (and each inner `& wsl.exe`) has already
#     flashed a console. wscript.exe is a GUI-subsystem host, and
#     WScript.Shell.Run(cmd, 0, False) launches powershell fully hidden (window
#     style 0), so no window ever appears -- the exact proven pattern already
#     used by the Startup-folder MikroB-WSL-Autostart.vbs launcher.
# ----------------------------------------------------------------------------
LAUNCHER_WIN="${WIN_DIR}\\mikrob-wsl-watchdog-launcher.vbs"
LAUNCHER_WSL="${WSL_DIR}/mikrob-wsl-watchdog-launcher.vbs"
cat > "$LAUNCHER_WSL" <<VBSEOF
Set s = CreateObject("WScript.Shell")
s.Run "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${WATCHDOG_WIN}""", 0, False
VBSEOF
echo "Rendered hidden VBS launcher -> $LAUNCHER_WIN"

# ----------------------------------------------------------------------------
# 2) Register the Scheduled Task via schtasks.exe. Runs every 1 min as the
#    interactive user (card d97659cb: dropped from 5 min so the holder-ensure
#    gap measured on 3f6bb903 -- a dead sole holder outliving WSL's own idle
#    timeout before the next relaunch tick -- narrows to a 1-min window;
#    `schtasks /SC MINUTE /MO 1` verified accepted on this Windows build with
#    a throwaway probe task, per the card's own "verify, do not assume").
#    Matches the working MikroB Autostart pattern otherwise, reliable
#    per-user wsl.exe control). Notes: (a) schtasks is used instead of
#    PowerShell's Register-ScheduledTask because the latter's
#    RepetitionDuration=MaxValue emits out-of-range TaskXML that Task Scheduler
#    rejects; (b) NO /RL HIGHEST -- elevation would need an admin shell (Access
#    Denied otherwise) and the watchdog only needs to call wsl.exe, not admin
#    rights; (c) /TR runs wscript on the hidden VBS launcher (1b) so no console
#    window pops; the launcher path lives under AppData\Local\MikroB (no spaces)
#    so /TR needs no inner quotes. /F overwrites, so re-running is idempotent.
# ----------------------------------------------------------------------------
TR="wscript.exe //B //Nologo ${LAUNCHER_WIN}"

# WhiteHat2 NO-GO H1 (card 58badae1, comment 17766): /Create /F unconditionally
# OVERWRITES an existing task, and /F turns a deliberately Disabled task back
# to Ready -- exactly what undid MikroB's manual Disable at 20:11. Query the
# task's current state first via the locale-independent XML form (H1', comment
# 17781) and classify_task_state(); if it already exists and is Disabled, OR
# the state cannot be determined (unknown -- a failed/ambiguous query), render
# the files (so a later, explicit re-enable has fresh content) but SKIP the
# /Create call so neither a Disabled state nor an inconclusive read is ever
# acted on by this script. INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE lets a
# selftest simulate the end-to-end state without ever invoking schtasks.exe.
if [ "$DRY_RUN" = "1" ]; then
  TASK_STATE="${INSTALL_WSL_WATCHDOG_DRYRUN_TASK_STATE:-not-found}"
else
  # cybered NO-GO F1 (card 58badae1, comment 17806): under `set -e`, a failing
  # command substitution INSIDE an assignment (`VAR="$(cmd)"`) aborts the
  # whole script right there -- the following `; QUERY_RC=$?` never runs.
  # Measured: a non-existent task (the exact state this fix exists to make
  # re-registerable) made the installer exit before classify_task_state ever
  # ran, so a fresh install or a re-enable after deletion could never
  # register the task again. `&&`/`||` keeps the exit status captured
  # without ever letting `set -e` see a bare failing assignment.
  TASK_QUERY_OUT="$("$SCHTASKS" /Query /TN "$TASK_NAME" /XML 2>/dev/null)" && QUERY_RC=0 || QUERY_RC=$?
  TASK_STATE="$(printf '%s' "$TASK_QUERY_OUT" | classify_task_state "$QUERY_RC")"
fi

# B2 (MikroB 17774 + cybered 17782): a persistent, version-controlled disable
# flag is the PRIMARY protection -- it does not depend on schtasks.exe, a
# Windows locale, or the query succeeding at all, and startup.sh checks the
# same file before even invoking this installer. The flag always wins over
# whatever the query found.
DISABLE_FLAG="${INSTALL_WSL_WATCHDOG_DISABLE_FLAG:-$INSTALL_DIR/store/.wsl-watchdog-disabled}"
if [ -f "$DISABLE_FLAG" ]; then
  TASK_STATE="disabled"
fi

if [ "$TASK_STATE" = "disabled" ] || [ "$TASK_STATE" = "unknown" ]; then
  echo "Scheduled Task '$TASK_NAME' state is '$TASK_STATE' -- skipping /Create (card 58badae1 H1/H1'/B2: never re-enable a disabled task, and never guess on an inconclusive read). Files rendered; registration state left untouched. Re-enable manually once ready."
elif [ "$DRY_RUN" = "1" ]; then
  # Card 58badae1 incident: schtasks.exe is NEVER invoked in dry-run, not even
  # a stubbed one on PATH -- the real binary is called by its hardcoded
  # absolute path below, so faking PATH alone cannot intercept it.
  echo "DRY-RUN: would register Scheduled Task '$TASK_NAME': schtasks /Create /TN \"$TASK_NAME\" /TR \"$TR\" /SC MINUTE /MO 1 /F"
elif "$SCHTASKS" /Create /TN "$TASK_NAME" /TR "$TR" /SC MINUTE /MO 1 /F >/dev/null 2>&1; then
  echo "Scheduled Task '$TASK_NAME' registered (every 1 min, as $WSL_USER)."
else
  echo "warn: schtasks registration failed. Register manually in a cmd/PowerShell:"
  echo "  schtasks /Create /TN \"$TASK_NAME\" /TR \"$TR\" /SC MINUTE /MO 1 /F"
fi

# ----------------------------------------------------------------------------
# 3) Tier-2 privilege grant (card e137f8fd, Peti approval Telegram 15148):
#    "Adjunk neki rendszergazdai jogot!" -- the watchdog task stays UNELEVATED
#    (no /RL HIGHEST, per CYBERSEC NO-GO 41640 F-2 and MikroB's explicit
#    design rule) and instead the ONE Windows service it needs to restart
#    (WslService) gets a narrowly-scoped DACL grant for the EXACT account the
#    task runs as. This is strictly less privilege than /RL HIGHEST: a
#    /RL HIGHEST task gets full admin rights for EVERYTHING it does (every
#    wsl.exe call, every file write), where this grants SERVICE_START +
#    SERVICE_STOP on ONE named service to ONE named account (not a group like
#    "Interactive Users", which is exactly the over-broad grant F-2 flagged
#    as the thing NOT to do).
#
#    This section only RENDERS a read-only status check + a plain-text
#    instructions file, and never executes anything elevated itself.
#
#    FIX ROUND (Fix-Direction 42168/42170, after CYBERSEC2 NO-GO 42162 / QA2
#    FAIL 42165 / CYBERED NO-GO 42166 on d69ce566): the first version rendered
#    a SEPARATE elevated .ps1 FILE (wsl-watchdog-grant-wslservice-rights.ps1)
#    that Peti was told to run with "& <path>". Two HIGH findings killed that
#    shape: (R-1) a dot-source-then-param ordering bug made -Rollback silently
#    a no-op while printing a GREEN success line; (R-2) the file lived under
#    %LOCALAPPDATA%\MikroB, writable by ANY process of the same Windows
#    account (the unprivileged installer re-renders it from WSL on every run)
#    -- so a compromised watchdog-account process could swap the file between
#    render and Peti's elevated run and get SYSTEM code execution through the
#    UAC consent Peti gave for the legitimate script, with R-1 masking the
#    rollback branch as the way back out.
#
#    42168's own stated preference, adopted here instead of patching the
#    script in place: NO elevated FILE at all. The instructions below are a
#    single, fully self-contained PowerShell block Peti pastes directly into
#    an elevated prompt -- it resolves the target account, validates it,
#    reads the current DACL, grants, and verifies, ALL AT PASTE TIME. There is
#    no file for anything to tamper with between "rendered" and "run" (R-2
#    gone by construction), so there is also no separate -Rollback script
#    whose statement order can be wrong (R-1 gone by construction: rollback is
#    its own equally self-contained pasted block). Because it is PASTED TEXT
#    at the interactive prompt, not a .ps1 FILE invocation, the host's
#    Restricted execution policy (CYBERSEC N-1, measured on this host) does
#    not apply and needs no -ExecutionPolicy Bypass.
# ----------------------------------------------------------------------------
GRANTLIB_WIN="${WIN_DIR}\\wsl-watchdog-sdset-lib.ps1"
GRANTLIB_WSL="${WSL_DIR}/wsl-watchdog-sdset-lib.ps1"
GRANT_INSTRUCTIONS_WIN="${WIN_DIR}\\GRANT-WSLSERVICE-RIGHTS-INSTRUCTIONS.txt"
GRANT_INSTRUCTIONS_WSL="${WSL_DIR}/GRANT-WSLSERVICE-RIGHTS-INSTRUCTIONS.txt"

# Pure functions only -- no side effects, dot-sourceable alone, so a selftest
# can load this into a real PowerShell process (the same /mnt/c interop proven
# live for the F-1 classifier fix) and feed it SYNTHETIC SDDL strings, never
# a real sc.exe call. Mirrors the mikrob-wsl-watchdog-classifiers.ps1 pattern.
cat > "$GRANTLIB_WSL" <<'GRANTLIBEOF'
# MikroB WSL watchdog -- WslService DACL grant: pure function, zero side
# effects. Auto-generated by scripts/install-wsl-watchdog.sh; edit the
# generator, not this copy. Dot-sourced by the read-only grant-check script.
#
# Fix round (Fix-Direction 42168/42170 point 2): the elevated grant/rollback
# actions no longer dot-source a file at all (see the pasted-block redesign
# below) -- they duplicate this same match inline, and the SDDL-mutating
# helpers that used to live here (Add-SddlServiceGrant/Remove-SddlServiceGrant)
# have no caller left, so they are removed rather than kept as dead code
# (karpathy-guidelines: simplicity first, no speculative surface).

# The 13 defined service-right letter-codes (CC DC LC SW RP WP DT LO CR SD RC
# WD WO) never overlap as substrings -- RP/WP cannot appear inside any OTHER
# code's two letters -- so matching "does this ACE's access-mask field
# contain RP and WP" by substring is sound without parsing the mask into
# 2-letter chunks.
function Test-SddlHasServiceGrant([string]$Sddl, [string]$Sid) {
  if ($Sddl -match ('\(A;;[A-Z]*RP[A-Z]*WP[A-Z]*;;;' + [regex]::Escape($Sid) + '\)')) { return $true }
  if ($Sddl -match ('\(A;;[A-Z]*WP[A-Z]*RP[A-Z]*;;;' + [regex]::Escape($Sid) + '\)')) { return $true }
  return $false
}
GRANTLIBEOF
echo "Rendered WslService grant library -> $GRANTLIB_WIN"

cat > "$GRANT_INSTRUCTIONS_WSL" <<INSTREOF
MikroB WSL watchdog -- tier 2 privilege grant (card e137f8fd)
================================================================
Peti approval, Telegram 15148 (2026-12-03): "Adjunk neki rendszergazdai jogot!"

This is a ONE-TIME step that must be done manually, elevated, by you (Peti),
at the Windows desktop. It does NOT make the watchdog task itself an admin --
it narrowly grants start/stop rights on the WslService Windows service to the
one account the task runs as, so the watchdog can recover a wedged WSL VM by
restarting that service when a plain 'wsl --shutdown' is not enough.

DO NOT PASTE THE BLOCKS BELOW FROM THIS FILE (round 3, Fix-Direction 42225
point 1 / CYBERSEC NO-GO 42224 F-1 / CYBERED NO-GO 42223 N-1). This file
lives under your own Windows account's profile, so ANY process of that
account -- including a compromised fleet agent inside this very WSL VM --
can rewrite it between now and the moment you paste. Removing the separate
.ps1 file (the round-2 fix) did not remove that edge; it only moved it from a
file you RUN to a file you READ FROM and type into an elevated console.

Wait for MikroB's message on Telegram, sent AFTER this fix lands on
origin/develop. That message quotes the exact grant and rollback block text
plus its SHA-256, computed from the git blob that actually landed:
  git show origin/develop:scripts/install-wsl-watchdog.sh | sha256sum
Paste ONLY from that Telegram message, never from this local file. If no such
message has arrived yet, or the hash MikroB quotes does not match what you
compute with the command above against your own checkout, STOP and tell the
fleet -- do not paste a copy you cannot verify against the landed source.

IMPORTANT -- this restarts the WHOLE WSL VM, not just one service, which
means every fleet agent running inside it (MikroB-WSL-Watchdog's VM, i.e. the
whole fleet). Only do step 4 (the controlled test) when MikroB has told you
the fleet is at a safe, quiet point to interrupt.

IMPORTANT -- WSL interop on this host currently runs ELEVATED by default
(measured by CYBERED, R-3): a PowerShell opened FROM WSL (wsl.exe, a VS Code
WSL terminal, etc.) is already Administrator here, which would make step 4
pass even without the grant below and prove nothing. Steps 1-4 must run from
a PowerShell opened the NORMAL way -- Start menu, not from inside WSL.

Steps:
1. Press Start, type "PowerShell", right-click "Windows PowerShell",
   choose "Run as administrator". Approve the UAC prompt. (Start menu, not a
   WSL-opened terminal -- see the IMPORTANT note above.)
2. Paste the grant block FROM MIKROB'S TELEGRAM MESSAGE (not from this file --
   see the warning above) and press Enter. For reference, the block as it
   renders from THIS landed checkout is:

     & {
       \$ErrorActionPreference = 'Stop'
       # N-1 (CYBERSEC NO-GO on 592f909a, addendum Fix-Direction 42269): a
       # refusal below used to call the exit cmdlet with a nonzero code.
       # That cmdlet, used inside a pasted "& { }" block, ends the WHOLE
       # elevated console process, not just this block -- any message
       # after it, and the window itself, would be lost. throw ends only
       # this block's own pipeline: PowerShell prints the terminating
       # error and returns you to the same prompt. A -File probe still
       # sees a non-zero process exit code from an uncaught throw, so this
       # keeps the selftest's exit-code contract intact.
       \$aceCountForSid = { param(\$sddl, \$targetSid)
         \$count = 0; \$exactRights = \$null
         foreach (\$m in [regex]::Matches(\$sddl, '\(([A-Z]{1,2});([^;]*);([^;]*);;;([^)]+)\)')) {
           if (\$m.Groups[4].Value -ne \$targetSid) { continue }
           \$count++
           if (\$m.Groups[1].Value -eq 'A' -and \$m.Groups[2].Value -eq '' -and \$m.Groups[3].Value -eq 'RPWP') { \$exactRights = \$true } else { \$exactRights = \$false }
         }
         return @{ Count = \$count; ExactRpwp = \$exactRights }
       }
       if (-not ((New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))) { Write-Host "Not elevated -- re-open PowerShell as Administrator and try again." -ForegroundColor Red; throw "Not elevated -- re-open PowerShell as Administrator and try again." }
       \$TaskName = "$TASK_NAME"
       \$ScName = "WslService"
       [xml]\$taskXml = schtasks.exe /Query /TN \$TaskName /XML 2>\$null
       \$userId = \$taskXml.Task.Principals.Principal.UserId
       if (-not \$userId) { Write-Host "Could not read the '\$TaskName' task's UserId -- aborting, no change made. Has install-wsl-watchdog.sh registered the task yet?" -ForegroundColor Red; throw "Could not read the '\$TaskName' task's UserId -- aborting, no change made." }
       if (\$userId -match '^S-1-') { \$sid = \$userId } else { \$sid = (New-Object System.Security.Principal.NTAccount(\$userId)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
       \$acct = Get-CimInstance Win32_Account -Filter "SID='\$sid'" -ErrorAction SilentlyContinue
       if (-not \$acct -or \$acct.SidType -ne 1) { Write-Host "SID \$sid is not a single user account (SidType=\$(\$acct.SidType)) -- refusing to grant a group or well-known SID, no change made." -ForegroundColor Red; throw "SID \$sid is not a single user account -- refusing to grant a group or well-known SID, no change made." }
       \$currentSddl = (sc.exe sdshow \$ScName) -join ''
       if (\$currentSddl -notmatch '^D:') { Write-Host "sc.exe sdshow \$ScName did not return a DACL -- aborting, no change made." -ForegroundColor Red; throw "sc.exe sdshow \$ScName did not return a DACL -- aborting, no change made." }
       \$ace = "(A;;RPWP;;;\$sid)"
       \$before = & \$aceCountForSid \$currentSddl \$sid
       if (\$before.Count -eq 1 -and \$before.ExactRpwp) { Write-Host "Already granted: \$sid already has exactly start/stop rights (\$ace) on \$ScName. No change made." -ForegroundColor Green; return }
       # round 5 (CYBERSEC N-3 / CYBERED L-1, on d4f24027): the old code let a
       # pre-existing non-exact ACE for this SID fall through to the backup
       # and sc.exe sdset, only noticing the problem AFTER sdset via the
       # post-apply count (which then saw TWO aces and threw FAILED, even
       # though the step-3 instructions say a FAILED line means no change
       # was made). Refuse here, before any write, so that sentence stays true.
       if (\$before.Count -ge 1) { Write-Host "FAILED: \$sid already has \$(\$before.Count) ACE(s) on \$ScName that are not exactly \$ace -- refusing to add another, no change made. Verify manually: sc.exe sdshow \$ScName" -ForegroundColor Red; throw "FAILED: \$sid already has a non-exact ACE on \$ScName -- refusing to add another, no change made." }
       \$backupDir = "\$env:ProgramData\MikroB"
       if (-not (Test-Path \$backupDir)) { New-Item -ItemType Directory -Path \$backupDir -Force | Out-Null }
       icacls \$backupDir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
       if (\$LASTEXITCODE -ne 0) { Write-Host "FAILED: icacls could not lock \$backupDir down to SYSTEM+Administrators (exit \$LASTEXITCODE) -- aborting before writing a backup." -ForegroundColor Red; throw "FAILED: icacls could not lock \$backupDir down to SYSTEM+Administrators (exit \$LASTEXITCODE)." }
       icacls \$backupDir /remove:g "*S-1-5-32-545" | Out-Null
       Write-Host "Backup directory ACL after lockdown:"
       icacls \$backupDir
       \$backupFile = "\$backupDir\wslservice-sddl-original-backup.txt"
       if (-not (Test-Path \$backupFile)) { Set-Content -Path \$backupFile -Value \$currentSddl -NoNewline; Write-Host "Backed up original SDDL -> \$backupFile" }
       if (\$currentSddl -match '(S:.*)\$') { \$sacl = \$Matches[1]; \$newSddl = \$currentSddl.Substring(0, \$currentSddl.Length - \$sacl.Length) + \$ace + \$sacl } else { \$newSddl = \$currentSddl + \$ace }
       sc.exe sdset \$ScName \$newSddl
       if (\$LASTEXITCODE -ne 0) { Write-Host "FAILED: sc.exe sdset exited \$LASTEXITCODE. SDDL unchanged (sc.exe applies atomically or not at all)." -ForegroundColor Red; throw "FAILED: sc.exe sdset exited \$LASTEXITCODE. SDDL unchanged." }
       \$after = (sc.exe sdshow \$ScName) -join ''
       Write-Host "Resulting ACE: \$ace"
       \$afterCheck = & \$aceCountForSid \$after \$sid
       if (\$afterCheck.Count -eq 1 -and \$afterCheck.ExactRpwp) { Write-Host "GRANTED: \$sid can now start/stop \$ScName (exactly \$ace, and it is the only ACE for this SID)." -ForegroundColor Green } else { Write-Host "FAILED: sdset reported success but sdshow does not show EXACTLY one \$ace for \$sid (found \$(\$afterCheck.Count) ACE(s) for this SID) -- refusing to trust a widened, duplicated or missing grant. Verify manually: sc.exe sdshow \$ScName" -ForegroundColor Red; throw "sdset reported success but sdshow does not show exactly one \$ace for \$sid." }
     }

3. Read the output. It should end with a green "GRANTED: ... can now
   start/stop WslService (exactly ...)" line. If it says "Already granted",
   nothing needed -- this has already been done. A red "FAILED" line means no
   change was made (icacls/sdset each verify their own result and refuse to
   proceed, or to claim success, on anything but an exact match); tell the
   fleet (MikroB) the exact text instead of retrying blindly.
4. Controlled test -- ONLY once MikroB has confirmed the fleet is at a safe
   point (this restarts the whole WSL VM, see the IMPORTANT note above). From
   an UNELEVATED PowerShell or Command Prompt opened the NORMAL way (Start
   menu, not WSL -- the watchdog task itself never runs elevated, and WSL
   interop on this host is already elevated so it would not prove anything):
     Restart-Service -Name WslService -Force
   This should now succeed silently (no "Access is denied" error). If it
   still fails with Access is denied, the grant did not take -- do not retry
   blindly, tell the fleet (MikroB) what the exact error said.
5. If you ever need to undo this (e.g. before decommissioning the host), from
   an elevated PowerShell (Start menu, not WSL), paste the rollback block FROM
   MIKROB'S TELEGRAM MESSAGE (same rule as step 2 -- not from this file). For
   reference, the block as it renders from THIS landed checkout is:

     & {
       \$backupFile = "\$env:ProgramData\MikroB\wslservice-sddl-original-backup.txt"
       if (-not (Test-Path \$backupFile)) { Write-Host "No backup file at \$backupFile -- nothing to roll back to." -ForegroundColor Red; throw "No backup file at \$backupFile -- nothing to roll back to." }
       \$restored = (Get-Content \$backupFile -Raw).Trim()
       \$safeRights = @('CC','LC','SW','RP','WP','DT','LO','CR','RC')
       \$dangerous = \$false
       # F-3 fix (CYBERSEC NO-GO on 592f909a, addendum Fix-Direction 42269):
       # the old pattern '\(A;;([^;]*);;;([^)]+)\)' required an EMPTY flags
       # field, so a flagged ACE like (A;CI;GA;;;WD) or a non-Allow type like
       # (OA;;GA;;;WD) never matched the regex AT ALL and was silently
       # skipped by this loop, not refused. Matching the type and flags
       # fields explicitly means every ACE for a non-exempt SID is now
       # inspected: anything other than a plain Allow ACE (type A, empty
       # flags) is refused outright, before the rights-mask allowlist even
       # runs.
       # round 5 (CYBERSEC N-1 / CYBERED B-1, on d4f24027): scan the D:
       # (discretionary) section only. This host's REAL WslService SDDL
       # carries a legitimate audit ACE in the S: (SACL) section --
       # S:(AU;FA;...;;;WD) -- which is type AU with non-empty flags (FA):
       # exactly the shape the loop above refuses. Cutting the SACL off
       # before scanning means the audit entry is preserved untouched (it is
       # part of \$restored, written back verbatim by sc.exe sdset below) and
       # never inspected or refused -- only the DACL is allowlist-checked.
       \$saclIndex = \$restored.IndexOf('S:')
       if (\$saclIndex -ge 0) { \$daclText = \$restored.Substring(0, \$saclIndex) } else { \$daclText = \$restored }
       foreach (\$m in [regex]::Matches(\$daclText, '\(([A-Z]{1,2});([^;]*);([^;]*);;;([^)]+)\)')) {
         \$aceType = \$m.Groups[1].Value
         \$aceFlags = \$m.Groups[2].Value
         \$rights = \$m.Groups[3].Value
         \$aceSid = \$m.Groups[4].Value
         # F-3 ("RPWP for well-known SIDs", addendum Fix-Direction 42269):
         # this type/flags check runs BEFORE the well-known-SID exemption
         # below, so a flagged or non-Allow ACE is refused even when the
         # SID itself is exempt from the rights-mask allowlist -- the
         # exemption only ever waives the RIGHTS check, never the ACE
         # shape itself.
         if (\$aceType -ne 'A' -or \$aceFlags -ne '') { \$dangerous = \$true; break }
         if (\$aceSid -eq 'SY' -or \$aceSid -eq 'BA' -or \$aceSid -eq 'S-1-5-18' -or \$aceSid -eq 'S-1-5-32-544') { continue }
         # round 5 (CYBERSEC N-2, on d4f24027): RP (start) and WP (stop) are
         # the exact service-control rights this card exists to grant to
         # ONE real account SID (always the long S-1-5-21-...-RID form). A
         # 2-letter alias like WD (Everyone), AU (Authenticated Users), IU
         # (Interactive Users) or BU (Users) is a well-known/builtin group,
         # never a single account, and is NOT in the hardcoded exemption
         # above -- so it used to fall through to the same generic
         # safeRights check as a real account SID and RPWP (on the generic
         # list for any non-exempt SID) was accepted. Refuse RP/WP outright
         # for any such alias-shaped SID, regardless of the generic
         # allowlist below; a genuine account SID (never 2 letters) is
         # unaffected.
         if (\$aceSid -match '^[A-Z]{2}\$' -and (\$rights -match 'RP' -or \$rights -match 'WP')) { \$dangerous = \$true; break }
         if (\$rights -match '^(0x[0-9A-Fa-f]+)\$') { \$dangerous = \$true; break }
         if (\$rights.Length % 2 -ne 0) { \$dangerous = \$true; break }
         for (\$i = 0; \$i -lt \$rights.Length; \$i += 2) {
           if (\$safeRights -notcontains \$rights.Substring(\$i, 2)) { \$dangerous = \$true; break }
         }
         if (\$dangerous) { break }
       }
       if (\$dangerous) { Write-Host "REFUSING: the backup SDDL grants a non-builtin SID an ACE outside the safe allowlist (must be a plain Allow ACE with rights only from CC/LC/SW/RP/WP/DT/LO/CR/RC) -- not restoring automatically. Inspect \$backupFile manually." -ForegroundColor Red; throw "The backup SDDL grants a non-builtin SID an ACE outside the safe allowlist -- refusing to restore automatically." }
       sc.exe sdset WslService \$restored
       if (\$LASTEXITCODE -ne 0) { Write-Host "FAILED: sc.exe sdset (rollback) exited \$LASTEXITCODE. SDDL unchanged." -ForegroundColor Red; throw "FAILED: sc.exe sdset (rollback) exited \$LASTEXITCODE. SDDL unchanged." }
       Write-Host "Rollback OK: WslService SDDL restored from \$backupFile." -ForegroundColor Green
     }

   This restores the exact original WslService permissions from the backup
   saved in step 2 (%ProgramData%\\MikroB\\wslservice-sddl-original-backup.txt,
   SYSTEM + Administrators only). The allowlist check refuses to restore a
   backup that was planted or tampered with to grant a non-builtin SID any
   right outside CC/LC/SW/RP/WP/DT/LO/CR/RC (round 3, Fix-Direction 42225
   point 3 / CYBERED N-2: the old WD/WO/DC denylist let GA, GRGWGX and hex
   masks through unrefused).

What this does NOT change: the watchdog Scheduled Task itself stays
unelevated (no admin rights for anything else it does); the Telegram alert
token file under %LOCALAPPDATA%\\MikroB is still readable by any WSL process
running as your Windows account (a separate, already-known item -- use an
alert-only Telegram bot/chat for it, not the in-VM fleet bot).
INSTREOF
echo "Rendered WslService grant instructions -> $GRANT_INSTRUCTIONS_WIN"

# Read-only check (sc.exe sdshow never changes anything) so a host that
# already has the grant is not nagged on every install/startup run. This
# invocation itself never calls sc.exe sdset, never elevates, never writes
# anything except the rendered files already written above -- it runs
# UNELEVATED, so unlike the one-liner Peti pastes, a tampered copy of THIS
# file cannot escalate: the worst case is printing the wrong banner, not a
# privilege change (R-2 does not apply to a read-only, unelevated check).
#
# Fix round (F-3/R-5, Fix-Direction 42168 point 4): resolves the account from
# the task XML's UserId element (language-independent; the old version
# matched the English "Run As User:" label) and validates it is a single
# user SID via Win32_Account SIDType, with NO fallback to $env:USERNAME --
# an unresolvable/ambiguous account means "unknown", not a guess. Also
# validates the sdshow output actually looks like an SDDL DACL before
# trusting it (N-2).
if [ "$DRY_RUN" = "1" ]; then
  echo "DRY-RUN: skipping the already-granted check (would query sc.exe sdshow WslService for real)."
elif [ -f "$PS" ]; then
  GRANT_CHECK_WIN="${WIN_DIR}\\wsl-watchdog-grant-check.ps1"
  GRANT_CHECK_WSL="${WSL_DIR}/wsl-watchdog-grant-check.ps1"
  cat > "$GRANT_CHECK_WSL" <<CHECKEOF
. "$GRANTLIB_WIN"
[xml]\$taskXml = schtasks.exe /Query /TN "$TASK_NAME" /XML 2>\$null
\$userId = \$taskXml.Task.Principals.Principal.UserId
if (-not \$userId) { Write-Output "unknown"; exit 0 }
if (\$userId -match '^S-1-') { \$sid = \$userId } else {
  try { \$sid = (New-Object System.Security.Principal.NTAccount(\$userId)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
  catch { Write-Output "unknown"; exit 0 }
}
\$acct = Get-CimInstance Win32_Account -Filter "SID='\$sid'" -ErrorAction SilentlyContinue
if (-not \$acct -or \$acct.SidType -ne 1) { Write-Output "unknown"; exit 0 }
\$sddl = (sc.exe sdshow WslService) -join ''
if (\$sddl -notmatch '^D:') { Write-Output "unknown"; exit 0 }
if (Test-SddlHasServiceGrant \$sddl \$sid) { Write-Output "granted" } else { Write-Output "not-granted" }
CHECKEOF
  GRANT_STATE="$("$PS" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$GRANT_CHECK_WIN" 2>/dev/null | tr -d '\r')" || GRANT_STATE="unknown"
  if [ "$GRANT_STATE" = "not-granted" ]; then
    echo ""
    echo "ACTION NEEDED (one-time, Peti only): tier-2 WslService restart still lacks rights."
    echo "  See: $GRANT_INSTRUCTIONS_WIN"
    echo ""
  fi
fi
