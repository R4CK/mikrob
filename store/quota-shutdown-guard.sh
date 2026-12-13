#!/bin/bash
# quota-shutdown-guard.sh -- Peti kereset (Telegram, 2026-08-27 00:32, msg 5796):
# 99%-os heti kvotanal, ha MINDEN flotta-ugynok leallt, VAGY legkesobb ma este
# 20:00-kor fuggetlenul a kvotatol, kapcsolja le a fizikai gepet (Windows host,
# nem csak a WSL-t -- "kapcsold ki a gepet" / "hardweresen allitsd le").
#
# Idempotens: naponta EGYSZER sul el (STATE fajl datumbelyeggel), ujra futtatva
# ugyanazon a napon mar kilep. 5 perces, Windows shutdown.exe-vel megszakithato
# elore-jelzest ad (Telegram + shutdown.exe /s /t 300), nem azonnali /t 0-t.
#
# Usage: quota-shutdown-guard.sh [--dry-run] [--force-reason "..."]
#        quota-shutdown-guard.sh --selftest
set -uo pipefail

STORE="/home/neon/marveen/store"
SELFTEST=0
DRY_RUN=0
FORCE_REASON=""
ISOLATED=0

usage() { printf 'Usage: %s [--dry-run] [--force-reason "reason"]\n       %s --selftest\n' "$0" "$0" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)      DRY_RUN=1; shift ;;
    --selftest)     SELFTEST=1; shift ;;
    --selftest-subprocess)
      # Card 1b08cf10 F3 (RedHat ccbfece8 19944d / MikroB 19945): the _QSG_*_OVERRIDE env vars
      # (and SHUTDOWN_EXE) used to take effect on ANY invocation, selftest or not -- RedHat
      # reached a real TRIGGER on the live path with no --selftest flag at all, just a missing
      # token-file override, a 99% hardstop override, and a fake binary. This internal flag,
      # set ONLY by the selftest's own subprocess helper (never documented in usage(), never
      # set by production cron), is now the SOLE gate for honoring those overrides below --
      # an attacker who can set env vars but not the version-controlled crontab invocation
      # line gains nothing from them.
      ISOLATED=1; shift ;;
    --force-reason)
      shift
      if [ $# -eq 0 ]; then
        echo "error: --force-reason requires a non-empty value (not a flag)" >&2; usage; exit 2
      fi
      _fr="${1#"${1%%[![:space:]]*}"}"     # strip leading whitespace
      _fr="${_fr%"${_fr##*[![:space:]]}"}" # strip trailing whitespace
      if [ -z "$_fr" ] || [[ "$_fr" == -* ]]; then
        echo "error: --force-reason requires a non-empty value (not a flag)" >&2; usage; exit 2
      fi
      FORCE_REASON="$_fr"; shift ;;
    *)
      echo "error: unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

if [ "$SELFTEST" = "1" ] || [ "$ISOLATED" = "1" ]; then
  TOKEN_FILE="${_QSG_TOKEN_FILE_OVERRIDE:-$STORE/.dashboard-token}"
  API="${_QSG_API_OVERRIDE:-http://localhost:3420}"
  HARDSTOP="${_QSG_HARDSTOP_OVERRIDE:-$STORE/weekly-hard-stop.json}"
  STATE="${_QSG_STATE_OVERRIDE:-$STORE/quota-shutdown-guard-state.json}"
  LOG="${_QSG_LOG_OVERRIDE:-$STORE/quota-shutdown-guard.log}"
  SHUTDOWN_EXE="${SHUTDOWN_EXE:-/mnt/c/Windows/System32/shutdown.exe}"
  # Card 73b500f9 delta (merge with ccbfece8/1b08cf10 F3): the resolver path is an override
  # too, same class as TOKEN_FILE/API/HARDSTOP/STATE/LOG above -- honored only behind the same
  # ISOLATED/SELFTEST gate, never on a bare production invocation.
  WSL_INTEROP_RESOLVE_SH="${QUOTA_SHUTDOWN_GUARD_WSL_INTEROP_RESOLVE:-$STORE/wsl-interop-resolve.sh}"
else
  TOKEN_FILE="$STORE/.dashboard-token"
  API="http://localhost:3420"
  HARDSTOP="$STORE/weekly-hard-stop.json"
  STATE="$STORE/quota-shutdown-guard-state.json"
  LOG="$STORE/quota-shutdown-guard.log"
  SHUTDOWN_EXE="/mnt/c/Windows/System32/shutdown.exe"
  # Card 73b500f9: WSL_INTEROP can be empty or point at a dead socket while another live
  # socket under /run/WSL/ still works -- resolved lazily in trigger_shutdown(), right before
  # calling $SHUTDOWN_EXE, same reasoning and script as gpu-driver-check.sh. No env-override
  # on the production path, same reasoning as the other overrides above.
  WSL_INTEROP_RESOLVE_SH="$STORE/wsl-interop-resolve.sh"
fi

log() { echo "$(date '+%Y-%m-%d %H:%M:%S %Z') $*" >> "$LOG"; }

today="$(date '+%Y-%m-%d')"

# --- idempotency: legfeljebb naponta egyszer sulhet el ---
already_today=0
if [ -f "$STATE" ]; then
  last_date="$(python3 -c 'import json;print(json.load(open("'"$STATE"'")).get("triggeredDate",""))' 2>/dev/null || echo '')"
  [ "$last_date" = "$today" ] && already_today=1
fi

send_telegram() {
  local text="$1"
  # _QSG_NO_TELEGRAM=1 suppresses Telegram sends in selftest subprocess cases -- production never
  # sets this. Card 1b08cf10 F1 (WhiteHat 19791): the suppression now leaves a positive trace in
  # LOG, so a regression that silently stops honoring this override is pinned, not just assumed
  # absent -- a pure "nothing happened" check can't tell suppressed-correctly from broken-silently.
  # Card 1b08cf10 F3 (RedHat ccbfece8 19944d): same gate as the other _QSG_* overrides below --
  # only honored under --selftest/--selftest-subprocess, never on a live invocation.
  if { [ "$SELFTEST" = "1" ] || [ "$ISOLATED" = "1" ]; } && [ "${_QSG_NO_TELEGRAM:-0}" = "1" ]; then
    log "TELEGRAM-SUPPRESSED (_QSG_NO_TELEGRAM=1): $text"
    return 0
  fi
  TG_TOKEN_FILE="$TOKEN_FILE" TG_API="$API" python3 - "$text" <<'PYEOF'
import os, sys, json, urllib.request
text = sys.argv[1]
try:
    token = open(os.environ["TG_TOKEN_FILE"]).read().strip()
    req = urllib.request.Request(
        os.environ["TG_API"] + "/api/messages",
        data=json.dumps({"from": "mikrob", "to": "mikrob", "content": text}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    urllib.request.urlopen(req, timeout=10)
except Exception as e:
    print(f"telegram-bridge-notify failed: {e}", file=sys.stderr)
PYEOF
}

# Card ccbfece8 (RedHat F-RH-T2, 548a92ee komment 19867): a running_flotta szamitast kulon
# fuggvenybe emelve, hogy a selftest a VALODI curl-hivas nelkul tudja injektalni a malformed
# API-valaszokat (lasd _QSG_AGENTS_JSON_OVERRIDE lejjebb) ugyanazzal a parse-logikaval, amit
# az eles kod hasznal -- nincs kulon, driftelhet masolat.
# Fail-closed: nem-lista, ures lista, vagy "running" kulcsot nelkulozo bejegyzes -> -1
# (ISMERETLEN), nem 0 (="minden agens leallt"). A {} es a hiányzó-"running"-sémahiba a sum()-ot
# máskülönben csendben 0-ra vinné, ami 99%-nál élesen leállítana a gépet egy puszta
# séma-elcsúszás miatt.
# Card 58e8cd74 W2 (RedHat CYBERED GO ccbfece8, komment 19944): a "running" kulcs LETET nezte,
# a TIPUSAT nem -- egy int 0/1 vagy string "true"/"false" ertek is atment volna a truthy
# checken, es "running":0 (int, nem JSON bool false) a REGI kodban falsy -> STOPPED-kent
# szamolodott, azaz egy sema-elcsuszas eppen azt a "minden agens leallt" allapotot hamisitotta
# meg, amit ez a fuggveny eredetileg fail-closeddá akart tenni. Most csak a valodi bool
# True/False szamit; minden mas tipus -1-et ad, ugyanazzal az uttal, mint a hianyzo kulcs.
_qsg_parse_agents() {
  python3 -c '
import json,sys
try:
    agents=json.load(sys.stdin)
except Exception:
    print(-1); raise SystemExit
if not isinstance(agents, list) or len(agents) == 0 or any(not isinstance(a, dict) or "running" not in a or not isinstance(a.get("running"), bool) for a in agents):
    print(-1); raise SystemExit
n=sum(1 for a in agents if a.get("running") and a.get("name") != "mikrob")
print(n)
'
}

trigger_shutdown() {
  local reason="$1"
  log "TRIGGER: $reason"
  if [ "$DRY_RUN" = "1" ]; then
    log "DRY-RUN: nem hivom meg a shutdown.exe-t, csak logolok."
    return 0
  fi
  # Card 0daf0033: a STATE csak SIKERES shutdown.exe hivas UTAN irodik -- ezelott a STATE a
  # hivas ELOTT irodott, tehat egy WSL-interop hiba (mert hianyzik/nem futtathato, VAGY mert
  # maga az exec() hibazik, lasd lent) is "ma mar elsult"-nek szamitott, es a guard a nap
  # hatralevo reszeben csendben kihagyta az ujraprobalkozast -- a gep soha nem allt le, es
  # senki nem tudott rola, amig valaki at nem nezte a logot.
  if [ ! -x "$SHUTDOWN_EXE" ]; then
    log "HIBA: $SHUTDOWN_EXE nem talalhato/nem futtathato -- WSL interop hianyzik?"
    send_telegram "Flotta: quota-shutdown-guard HIBA -- $SHUTDOWN_EXE nem futtathato (WSL interop hianyzik?). A gep NEM allt le, STATE nem irodott, ujraprobal a kovetkezo korben. Kezi beavatkozas ajanlott."
    return 1
  fi
  if [ -x "$WSL_INTEROP_RESOLVE_SH" ]; then
    local _resolved_interop
    _resolved_interop="$("$WSL_INTEROP_RESOLVE_SH" 2>/dev/null)" || _resolved_interop=""
    [ -n "$_resolved_interop" ] && export WSL_INTEROP="$_resolved_interop"
  fi
  # 5 perces elore-jelzes, Windows-oldalrol megszakithato: shutdown.exe /a
  # NEM pipe-olva tee-be: a `cmd | tee` mintanal a pipe utolso tagjanak (tee) sikeres exit
  # code-ja elfedi a cmd sajat hibajat pipefail NELKUL is olvashatatlanna tenne a hivo szamara
  # -- itt kulon valtozoba gyujtve, hogy a $? explicit, egyertelmu legyen.
  local shutdown_out shutdown_rc
  shutdown_out="$("$SHUTDOWN_EXE" /s /t 300 /c "MikroB: $reason -- automatikus leallitas 5 percen belul. Megszakitas: nyiss cmd-t, futtasd: shutdown /a" 2>&1)"
  shutdown_rc=$?
  printf '%s\n' "$shutdown_out" >> "$LOG"
  if [ "$shutdown_rc" -ne 0 ]; then
    log "HIBA: $SHUTDOWN_EXE exit=$shutdown_rc -- kimenet: $shutdown_out"
    send_telegram "Flotta: quota-shutdown-guard HIBA -- shutdown.exe hivas sikertelen (exit=$shutdown_rc): $shutdown_out. A gep NEM allt le, STATE nem irodott, ujraprobal a kovetkezo korben. Kezi beavatkozas ajanlott."
    return 1
  fi
  echo "{\"triggeredDate\": \"$today\", \"reason\": $(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$reason"), \"triggeredAt\": \"$(date -Iseconds)\"}" > "$STATE"
  return 0
}

if [ "$SELFTEST" = "1" ]; then
  # Card 0daf0033: izolalt STATE/LOG/SHUTDOWN_EXE minden esethez, SOHA nem a valodi gep leallitasa
  # vagy az eles STATE/LOG. send_telegram no-op-ra cserelve, hogy a selftest ne kuldjon valodi
  # Telegram uzenetet minden futtataskor.
  n=0
  fail=0
  t() { n=$((n + 1)); [ "$2" = "$3" ] || { echo "  FAIL $1: got [$2] want [$3]"; fail=1; }; }
  send_telegram() { :; }

  TMPD="$(mktemp -d)"
  SLOW_API_PID=""
  EMPTY_API_PID=""
  trap '[ -n "$SLOW_API_PID" ] && kill "$SLOW_API_PID" 2>/dev/null; [ -n "$EMPTY_API_PID" ] && kill "$EMPTY_API_PID" 2>/dev/null; rm -rf "$TMPD"' EXIT

  # Card 73b500f9: a 1-4. eset mind a wiring ELOTTI viselkedest rogziti -- egy no-op resolver
  # (mindig "nem talaltam" valaszol) tartja oket byte-for-byte valtozatlanul, nincs valodi
  # cmd.exe-hivas ezen a host-on. A wiring sajat, 5. esetet kap lejjebb.
  NOOP_RESOLVE="$TMPD/noop-resolve.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$NOOP_RESOLVE"
  chmod +x "$NOOP_RESOLVE"
  QUOTA_SHUTDOWN_GUARD_WSL_INTEROP_RESOLVE="$NOOP_RESOLVE"
  WSL_INTEROP_RESOLVE_SH="$NOOP_RESOLVE"

  # Case 1: shutdown.exe sikeresen lefut (exit 0) -> STATE irodik, trigger_shutdown 0-val ter vissza.
  FAKE_OK="$TMPD/fake-ok.sh"
  printf '#!/bin/bash\nexit 0\n' > "$FAKE_OK"
  chmod +x "$FAKE_OK"
  STATE="$TMPD/state-ok.json"
  LOG="$TMPD/log-ok.txt"
  SHUTDOWN_EXE="$FAKE_OK"
  : > "$LOG"
  trigger_shutdown "selftest-ok"
  rc=$?
  t "success: trigger_shutdown returns 0" "$rc" "0"
  t "success: STATE file IS written" "$([ -f "$STATE" ] && echo YES || echo NO)" "YES"

  # Case 2: shutdown.exe lefut de hibazik (mert a mert elesben eset: EINVAL, exit!=0) -> NO
  # STATE, trigger_shutdown nemzerovel ter vissza, a hiba a LOG-ba is bekerul.
  FAKE_FAIL="$TMPD/fake-fail.sh"
  printf '#!/bin/bash\necho "shutdown.exe: Invalid argument" >&2\nexit 1\n' > "$FAKE_FAIL"
  chmod +x "$FAKE_FAIL"
  STATE="$TMPD/state-fail.json"
  LOG="$TMPD/log-fail.txt"
  SHUTDOWN_EXE="$FAKE_FAIL"
  : > "$LOG"
  trigger_shutdown "selftest-fail"
  rc=$?
  t "failure (EINVAL-shaped): trigger_shutdown returns non-zero" "$([ "$rc" -ne 0 ] && echo NONZERO || echo ZERO)" "NONZERO"
  t "failure (EINVAL-shaped): STATE file NOT written" "$([ -f "$STATE" ] && echo YES || echo NO)" "NO"
  t "failure (EINVAL-shaped): the exit code and the exe's own stderr are both logged" \
    "$(grep -q 'HIBA.*exit=1.*Invalid argument' "$LOG" && echo YES || echo NO)" "YES"

  # Case 3: a SHUTDOWN_EXE egyaltalan nem letezik/nem futtathato -> NO STATE, nemzero exit,
  # a hivas meg sem kiserletve (nincs exec, csak a -x teszt bukik).
  STATE="$TMPD/state-missing.json"
  LOG="$TMPD/log-missing.txt"
  SHUTDOWN_EXE="$TMPD/does-not-exist.exe"
  : > "$LOG"
  trigger_shutdown "selftest-missing"
  rc=$?
  t "missing binary: trigger_shutdown returns non-zero" "$([ "$rc" -ne 0 ] && echo NONZERO || echo ZERO)" "NONZERO"
  t "missing binary: STATE file NOT written" "$([ -f "$STATE" ] && echo YES || echo NO)" "NO"

  # Case 4: DRY_RUN=1 marad valtozatlan viselkedesu (nincs regresszio a meglevo ag ellen).
  DRY_RUN=1
  STATE="$TMPD/state-dryrun.json"
  LOG="$TMPD/log-dryrun.txt"
  SHUTDOWN_EXE="$FAKE_OK"
  : > "$LOG"
  trigger_shutdown "selftest-dryrun"
  rc=$?
  t "dry-run: trigger_shutdown returns 0 without calling the binary" "$rc" "0"
  t "dry-run: STATE file NOT written (dry-run never commits)" "$([ -f "$STATE" ] && echo YES || echo NO)" "NO"
  DRY_RUN=0

  # Cases 5-13: argument-feldolgozas fail-closed -- ismeretlen argumentum = exit 2, nincs leallitas.
  # Subprocess-kent futnak, hogy a top-level arg-parsing ag legyen tesztelve; a FAKE_SHUTDOWN_MARKER
  # touch()-ot hivna, ha a trigger_shutdown tenyleg elerhetove valna.
  #
  # Card 49b9e7d0 RedHat F-RH-Q1: korabban CSAK a --dry-run-parser-effect esetek (12-13, a regi
  # _dryrun_test) kaptak STATE/LOG/Telegram izolaciot -- az 5-11. esetek (_arg_test) csak a
  # SHUTDOWN_EXE-t irtak felul. Ha a parser regresszal (vagy egy mutans futtatja), az az ag az ELO
  # STATE/LOG-ba irt es valodi Telegram-uzenetet kuldott -- ez tenylegesen megtortent ketszer
  # (2026-10-15 11:52 es 16:03). Minden subprocess-eset egy kozos helperen fut, ami MINDIG izolal.
  FAKE_MARKER="$TMPD/arg-test-marker.txt"
  FAKE_SHUTDOWN_MARKER="$TMPD/fake-shutdown-marker.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER" > "$FAKE_SHUTDOWN_MARKER"
  chmod +x "$FAKE_SHUTDOWN_MARKER"
  SUBPROC_STATE="$TMPD/subproc-state.json"
  SUBPROC_LOG="$TMPD/subproc-log.txt"

  _subproc_run() {
    # timeout 3: a helyes eset azonnal exit 2-vel/0-val ter vissza; ha a mutacio miatt a script
    # tovabb fut (pl. curl --max-time 10 miatt blokkolna), a timeout 124-gyel ter vissza.
    #
    # Card 1b08cf10 F-RH-A3 (RedHat delta-lelet): --selftest-subprocess korabban "$@" UTAN allt,
    # tehat a "--force-reason without value" eset ("$@" = --force-reason) a hivott script szamara
    # valojaban "--force-reason --selftest-subprocess"-kent latszott -- nem az "ertek nelkul" agat
    # probalta, hanem a "jelzo koveti" agat (ugyanaz a vegeredmeny-exit-kod, de mas pin gyengult
    # el). A jelzo MOST "$@" ELE kerul, hogy minden _arg_test pontosan azt az argumentum-sorrendet
    # kapja, amit a label allit.
    local fake_exe="$1"; shift
    rm -f "$SUBPROC_STATE"
    : > "$SUBPROC_LOG"
    timeout 3 env SHUTDOWN_EXE="$fake_exe" _QSG_NO_TELEGRAM=1 \
      _QSG_STATE_OVERRIDE="$SUBPROC_STATE" _QSG_LOG_OVERRIDE="$SUBPROC_LOG" \
      bash "$0" --selftest-subprocess "$@" 2>/dev/null
  }

  _arg_test() {
    local label="$1"; shift
    rm -f "$FAKE_MARKER"
    _subproc_run "$FAKE_SHUTDOWN_MARKER" "$@"
    local rc=$?
    t "${label}: exit 2" "$rc" "2"
    t "${label}: shutdown marker NOT created" "$([ -f "$FAKE_MARKER" ] && echo YES || echo NO)" "NO"
    t "${label}: isolated STATE NOT written (not the live store)" "$([ -f "$SUBPROC_STATE" ] && echo YES || echo NO)" "NO"
  }

  _arg_test "unknown-arg 'selftest'" selftest
  _arg_test "unknown-arg '--self-test'" --self-test
  _arg_test "--force-reason without value" --force-reason
  _arg_test "--dry-run then unknown 'selftest'" --dry-run selftest
  _arg_test "--force-reason followed by a flag (--dry-run)" --force-reason --dry-run
  _arg_test "--force-reason followed by a flag (--selftest)" --force-reason --selftest
  _arg_test "--force-reason followed by a short flag (-n)" --force-reason -n
  # L1: whitespace-padded values -- exit 2 after trim (whitespace-only or space-prefixed flag).
  _arg_test "--force-reason with all-space value" --force-reason " "
  _arg_test "--force-reason with space-prefixed flag (' --dry-run')" --force-reason " --dry-run"

  # Cases 12-13: --dry-run parser-effect pinned (M3 mutant: DRY_RUN=1 removed from --dry-run branch).
  # Without DRY_RUN=1 in the parser, trigger_shutdown would call SHUTDOWN_EXE, creating the marker.
  # With the correct parser, DRY_RUN=1 causes trigger_shutdown to no-op -- marker stays absent.
  FAKE_MARKER2="$TMPD/dryrun-parse-marker.txt"
  FAKE_SHUTDOWN_DRY="$TMPD/fake-shutdown-dry.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER2" > "$FAKE_SHUTDOWN_DRY"
  chmod +x "$FAKE_SHUTDOWN_DRY"

  _dryrun_test() {
    local label="$1"; shift
    rm -f "$FAKE_MARKER2"
    _subproc_run "$FAKE_SHUTDOWN_DRY" "$@"
    local rc=$?
    t "${label}: exit 0 (dry-run is not an error)" "$rc" "0"
    t "${label}: shutdown marker NOT created (--dry-run honored by parser)" \
      "$([ -f "$FAKE_MARKER2" ] && echo YES || echo NO)" "NO"
    t "${label}: isolated STATE NOT written (dry-run never commits)" "$([ -f "$SUBPROC_STATE" ] && echo YES || echo NO)" "NO"
  }

  _dryrun_test "--dry-run --force-reason ok" --dry-run --force-reason ok
  _dryrun_test "--force-reason ok --dry-run" --force-reason ok --dry-run

  # Case 14: FELTETEL 1 fail-closed hianyzo/olvashatatlan TOKEN_FILE eseten (card 548a92ee,
  # RedHat N3, 19814) -- a fo (nem --selftest) utat futtatjuk subprocess-kent, izolalva, ugy
  # hogy a token-fajl ne leteztessen es a kvota 99% legyen.
  MISSING_TOKEN_FILE="$TMPD/no-such-token"
  HARDSTOP_99="$TMPD/hardstop-99.json"
  printf '{"percent":99}\n' > "$HARDSTOP_99"
  FAKE_MARKER3="$TMPD/token-missing-marker.txt"
  FAKE_SHUTDOWN_TOKEN="$TMPD/fake-shutdown-token.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER3" > "$FAKE_SHUTDOWN_TOKEN"
  chmod +x "$FAKE_SHUTDOWN_TOKEN"
  SUBPROC_STATE3="$TMPD/subproc-state3.json"
  SUBPROC_LOG3="$TMPD/subproc-log3.txt"

  rm -f "$FAKE_MARKER3" "$SUBPROC_STATE3"
  : > "$SUBPROC_LOG3"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_TOKEN" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE3" _QSG_LOG_OVERRIDE="$SUBPROC_LOG3" \
    _QSG_TOKEN_FILE_OVERRIDE="$MISSING_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
    bash "$0" --selftest-subprocess 2>/dev/null
  rc=$?
  t "missing token-file + percent=99: shutdown marker NOT created (fail-closed)" \
    "$([ -f "$FAKE_MARKER3" ] && echo YES || echo NO)" "NO"
  t "missing token-file + percent=99: isolated STATE NOT written" \
    "$([ -f "$SUBPROC_STATE3" ] && echo YES || echo NO)" "NO"
  t "missing token-file + percent=99: isolated LOG names the SKIP reason" \
    "$(grep -q 'token-fajl hianyzik' "$SUBPROC_LOG3" 2>/dev/null && echo YES || echo NO)" "YES"
  # Card ccbfece8 F-RH-T1: nemzero exit a degradalt (token-nelkuli) agban, hogy a
  # scheduled-task failThreshold erzekelje, amikor a Telegram-riasztas maga nem tudott kimenni.
  t "missing token-file + percent=99: exit 1 (degraded, observable even if the Telegram alert itself silently failed)" "$rc" "1"

  # Case 15 (card ccbfece8 F-RH-T3): a TOKEN_FILE LETEZIK, de NEM OLVASHATO -- ez a `[ -r ]`
  # feltetelt pinneli kulon a `[ -f ]`-tol (Case 14 nemletezo fajllal mar a `-f`-en elbukik,
  # tehat egy `[ -r ]`-et kivevo mutans ott nem valna pirossa; itt a fajl LETEZIK).
  UNREADABLE_TOKEN_FILE="$TMPD/unreadable-token"
  printf 'sometoken\n' > "$UNREADABLE_TOKEN_FILE"
  chmod 000 "$UNREADABLE_TOKEN_FILE"
  FAKE_MARKER4="$TMPD/token-unreadable-marker.txt"
  FAKE_SHUTDOWN_UNREADABLE="$TMPD/fake-shutdown-unreadable.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER4" > "$FAKE_SHUTDOWN_UNREADABLE"
  chmod +x "$FAKE_SHUTDOWN_UNREADABLE"
  SUBPROC_STATE4="$TMPD/subproc-state4.json"
  SUBPROC_LOG4="$TMPD/subproc-log4.txt"
  rm -f "$FAKE_MARKER4" "$SUBPROC_STATE4"
  : > "$SUBPROC_LOG4"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_UNREADABLE" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE4" _QSG_LOG_OVERRIDE="$SUBPROC_LOG4" \
    _QSG_TOKEN_FILE_OVERRIDE="$UNREADABLE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
    bash "$0" --selftest-subprocess 2>/dev/null
  rc=$?
  t "unreadable token-file (exists, chmod 000) + percent=99: shutdown marker NOT created (pins [ -r ])" \
    "$([ -f "$FAKE_MARKER4" ] && echo YES || echo NO)" "NO"
  t "unreadable token-file: isolated STATE NOT written" "$([ -f "$SUBPROC_STATE4" ] && echo YES || echo NO)" "NO"
  t "unreadable token-file: exit 1 (same degraded path as missing-file)" "$rc" "1"
  chmod 644 "$UNREADABLE_TOKEN_FILE" 2>/dev/null || true

  # Cases 16-18 (card ccbfece8 F-RH-T2): az /api/agents valasz ALAKJA fail-closed legyen --
  # {}, [], vagy "running" kulcsot nelkulozo bejegyzes 99%-nal NE indítson leallitast
  # (running_flotta=-1, nem 0). A valodi tokent/curl-t az _QSG_AGENTS_JSON_OVERRIDE-dal
  # kerulik ki (lasd a fo script running_flotta-agat).
  FAKE_MARKER5="$TMPD/malformed-shape-marker.txt"
  FAKE_SHUTDOWN_SHAPE="$TMPD/fake-shutdown-shape.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER5" > "$FAKE_SHUTDOWN_SHAPE"
  chmod +x "$FAKE_SHUTDOWN_SHAPE"
  SUBPROC_STATE5="$TMPD/subproc-state5.json"
  SUBPROC_LOG5="$TMPD/subproc-log5.txt"
  READABLE_TOKEN_FILE="$TMPD/readable-token"
  printf 'sometoken\n' > "$READABLE_TOKEN_FILE"

  _shape_test() {
    local label="$1" json="$2" want_marker="$3"
    rm -f "$FAKE_MARKER5" "$SUBPROC_STATE5"
    : > "$SUBPROC_LOG5"
    # Card 4aca2f73 (flake 2): the subprocess forks bash + 2 python3 calls (JSON parse for
    # running_flotta, JSON parse for percent/idempotency); under heavy concurrent CPU load
    # (full-suite run) that can exceed a 3s wall-clock budget before trigger_shutdown() reaches
    # the fake shutdown script, so the YES-expecting positive-control cases below can false-NO.
    # Widened only here (not every `timeout 3` in this file) since this is the one flaking case.
    timeout 10 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_SHAPE" _QSG_NO_TELEGRAM=1 \
      _QSG_STATE_OVERRIDE="$SUBPROC_STATE5" _QSG_LOG_OVERRIDE="$SUBPROC_LOG5" \
      _QSG_TOKEN_FILE_OVERRIDE="$READABLE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
      _QSG_AGENTS_JSON_OVERRIDE="$json" \
      bash "$0" --selftest-subprocess >/dev/null 2>&1
    SHAPE_TEST_RC=$?
    t "${label}: shutdown marker $([ "$want_marker" = YES ] && echo CREATED || echo NOT-created)" \
      "$([ -f "$FAKE_MARKER5" ] && echo YES || echo NO)" "$want_marker"
  }

  _shape_test "malformed shape {} at 99%% (not a list)" '{}' "NO"
  _shape_test "malformed shape [] at 99%% (empty list, schema drift)" '[]' "NO"
  _shape_test "malformed shape, entry missing 'running' key, at 99%%" '[{"name":"backend"}]' "NO"

  # Card 58e8cd74 W2: a "running" ertek TIPUSA nem bool -- egy int 0 ugyanazt a falsy-truthy
  # mintat adja, mint a JSON false, de a REGI kod (csak letet nezte, tipust nem) ezt simán
  # STOPPED-kent szamolta volna (running_flotta=0 -> 99%-nal ELINDITOTTA volna a leallitast,
  # YES). A javitas utan tipus-elcsuszasra -1 (ISMERETLEN) jon, tehat a marker NEM johet letre.
  _shape_test "W2: running value is int 0 (not JSON bool false) at 99%% -- must stay UNKNOWN (NO), not a false-positive all-stopped trigger" \
    '[{"name":"backend","running":0}]' "NO"
  _shape_test "W2: running value is string \"false\" at 99%% -- truthy-string bug would have counted this as RUNNING; must stay UNKNOWN (NO)" \
    '[{"name":"backend","running":"false"}]' "NO"
  # Card 58e8cd74 F-3 (CYBERED NO-GO 37718): null and the empty string are both Python-falsy, same
  # as the int 0 case above -- without the strict bool check, the OLD code counted either as
  # STOPPED (n=0 -> a false-positive shutdown trigger at 99%). These were not pinned before.
  _shape_test "F-3: running value is JSON null at 99%% -- Python-falsy, must stay UNKNOWN (NO), not a false-positive all-stopped trigger" \
    '[{"name":"backend","running":null}]' "NO"
  _shape_test "F-3: running value is an empty string at 99%% -- Python-falsy, must stay UNKNOWN (NO), not a false-positive all-stopped trigger" \
    '[{"name":"backend","running":""}]' "NO"
  # Positive control for W2: a real, correctly-typed bool shape at 99% must be UNCHANGED by the
  # type check -- this is the same assertion as the "legitimate shape ... MUST still trigger"
  # case below, repeated here so the W2 diff's own test block proves it did not break the
  # legitimate path on its own.
  _shape_test "W2 positive control: real bool running:false/true shape at 99%% -- type check must not reject legitimate JSON booleans" \
    '[{"name":"mikrob","running":true},{"name":"backend","running":false}]' "YES"
  # Positive control: a LEGITIMATE all-stopped shape must still shut down -- the F-RH-T2 fix
  # must stay fail-closed for malformed input, not become fail-open for every input.
  _shape_test "legitimate shape, mikrob excluded + backend stopped, at 99%% -- MUST still trigger" \
    '[{"name":"mikrob","running":true},{"name":"backend","running":false}]' "YES"
  # CYBERED D4 (delta-gate NO-GO, komment 20091, nem regresszio, LOW/MEDIUM): a korabbi Cases
  # 16-18 csak ervenyes-JSON-de-rossz-alakot probaltak; a _qsg_parse_agents except-aga (valodi
  # parse-hiba -> -1) pin nelkul maradt, egy mutans ami ott 0-t adna vissza eszrevetlen maradna.
  _shape_test "non-JSON API body (parse error) at 99%% -- must stay UNKNOWN, not 0" \
    'not valid json at all' "NO"

  # Card 58e8cd74 W1: a token OLVASHATO volt (nem a token_unreadable ag), de a flotta-allapot
  # MEGIS ismeretlen maradt (itt: nem-JSON API-valasz) ES a heti sav 99% -- a REGI kod ide esett
  # le csendben "OK, nincs feltetel teljesitve" exit 0-val, mert a token_unreadable ag csak a
  # token HIANYAT kezelte, ezt az esetet nem. Most ugyanaz a nem-nulla exit + SKIP-sor jar neki,
  # mint a token-hiany agnak.
  rm -f "$FAKE_MARKER5" "$SUBPROC_STATE5"
  : > "$SUBPROC_LOG5"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_SHAPE" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE5" _QSG_LOG_OVERRIDE="$SUBPROC_LOG5" \
    _QSG_TOKEN_FILE_OVERRIDE="$READABLE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
    _QSG_AGENTS_JSON_OVERRIDE='not valid json at all' \
    bash "$0" --selftest-subprocess >/dev/null 2>&1
  W1_RC=$?
  t "W1: readable token + malformed API body + percent=99: exit 1 (degraded, not silent OK)" "$W1_RC" "1"
  t "W1: readable token + malformed API body + percent=99: log names the ISMERETLEN/API SKIP reason, not plain OK" \
    "$(grep -c 'SKIP (degradalt).*ISMERETLEN' "$SUBPROC_LOG5" 2>/dev/null || echo 0)" "1"
  t "W1: readable token + malformed API body + percent=99: shutdown marker still NOT created (degraded != triggered)" \
    "$([ -f "$FAKE_MARKER5" ] && echo YES || echo NO)" "NO"
  # Card 58e8cd74 F-3 (CYBERED NO-GO 37718): nothing pinned that send_telegram actually fires on
  # this degraded path -- dropping the alert line left the suite fully green. _QSG_NO_TELEGRAM=1
  # leaves a positive TELEGRAM-SUPPRESSED trace in LOG instead of silently doing nothing, so this
  # asserts the alert attempt happened, not just its absence.
  t "W1/F-3: readable token + malformed API body + percent=99: send_telegram fired (TELEGRAM-SUPPRESSED trace in LOG), not silently skipped" \
    "$(grep -c 'TELEGRAM-SUPPRESSED.*ISMERETLEN' "$SUBPROC_LOG5" 2>/dev/null || echo 0)" "1"

  # Card 58e8cd74 F-1 (CYBERED NO-GO 37718, BLOCKING): everything above injects the API body
  # through _QSG_AGENTS_JSON_OVERRIDE, which bypasses curl entirely -- it never exercises the
  # real `curl | _qsg_parse_agents` pipeline, so it could not see a curl TRANSPORT failure
  # (connection refused, the --max-time 10 timeout) under `set -o pipefail` appending a second
  # "-1" line instead of replacing the value, leaving the OLD "= -1" string check false and the
  # guard silently OK at 99%. A PATH-shadowed curl stub forces the real curl branch to see each
  # transport failure (exit 7 = connection refused, exit 28 = operation timeout) without actually
  # waiting out a real timeout or needing a truly unreachable host; any argv not naming
  # /api/agents (there are none on this path, but the stub is exact on purpose) passes through to
  # the REAL curl binary untouched.
  STUBDIR="$TMPD/curl-stub-bin"
  mkdir -p "$STUBDIR"
  REAL_CURL="$(command -v curl)"
  cat > "$STUBDIR/curl" <<STUBEOF
#!/bin/bash
for a in "\$@"; do
  case "\$a" in
    *"/api/agents"*)
      if [ -n "\${QSG_STUB_CURL_FAIL_CODE:-}" ]; then
        exit "\$QSG_STUB_CURL_FAIL_CODE"
      fi
      ;;
  esac
done
exec "$REAL_CURL" "\$@"
STUBEOF
  chmod +x "$STUBDIR/curl"

  _curl_fail_test() {
    local label="$1" fail_code="$2"
    rm -f "$FAKE_MARKER5" "$SUBPROC_STATE5"
    : > "$SUBPROC_LOG5"
    timeout 3 env PATH="$STUBDIR:$PATH" QSG_STUB_CURL_FAIL_CODE="$fail_code" \
      SHUTDOWN_EXE="$FAKE_SHUTDOWN_SHAPE" _QSG_NO_TELEGRAM=1 \
      _QSG_STATE_OVERRIDE="$SUBPROC_STATE5" _QSG_LOG_OVERRIDE="$SUBPROC_LOG5" \
      _QSG_TOKEN_FILE_OVERRIDE="$READABLE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
      _QSG_API_OVERRIDE="http://127.0.0.1:1/unused" \
      bash "$0" --selftest-subprocess >/dev/null 2>&1
    local rc=$?
    t "F-1: ${label}: exit 1 (degraded, not silent OK)" "$rc" "1"
    t "F-1: ${label}: shutdown marker NOT created" \
      "$([ -f "$FAKE_MARKER5" ] && echo YES || echo NO)" "NO"
  }

  _curl_fail_test "real curl path, connection refused (stub exit 7) at percent=99" 7
  _curl_fail_test "real curl path, operation timeout (stub exit 28) at percent=99" 28
  # Positive control: with the stub curl present but QSG_STUB_CURL_FAIL_CODE unset, it passes
  # straight through to the real curl binary -- the F-RH-A1-style positive control elsewhere
  # already proves the real curl path works end to end against a live fake server; this just
  # proves the STUB ITSELF is a no-op when the failure code is not set, so the two FAIL tests
  # above are testing the injected failure, not some side effect of the stub's mere presence.
  rm -f "$FAKE_MARKER5" "$SUBPROC_STATE5"
  EMPTY_API_PORT_F1="$(python3 -c '
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
')"
  timeout 3 env PATH="$STUBDIR:$PATH" \
    SHUTDOWN_EXE="$FAKE_SHUTDOWN_SHAPE" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE5" _QSG_LOG_OVERRIDE="$SUBPROC_LOG5" \
    _QSG_TOKEN_FILE_OVERRIDE="$READABLE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
    _QSG_API_OVERRIDE="http://127.0.0.1:$EMPTY_API_PORT_F1/unused" \
    bash "$0" --selftest-subprocess >/dev/null 2>&1
  t "F-1 positive control: curl stub present but QSG_STUB_CURL_FAIL_CODE unset -- passes through to real curl (connection refused on the empty port), exit 1, same as unstubbed" \
    "$?" "1"

  # CYBERED B1 (delta-gate NO-GO, komment 20091, MEDIUM, F-RH-F3 osztaly): a
  # _QSG_AGENTS_JSON_OVERRIDE flag nelkul, env-bol is eljutott a TRIGGER-ig, mert nem volt a
  # tobbi _QSG_*_OVERRIDE-dal azonos ISOLATED/SELFTEST kapu mogott. Ezt --selftest-subprocess
  # NELKUL kell pinnelni, de a valodi (nem-izolalt) utat hardkodolt eles STORE/SHUTDOWN_EXE/API
  # ertekekkel futtatni kockazatos lenne -- ezert a RedHat sajat mutacios-tesztelesi mintajat
  # (semlegesitett MASOLAT) kovetjuk: a script egy ideiglenes masolatan a harom eles-utkent
  # hardkodolt literalt (STORE, a hardcoded API URL, a hardcoded SHUTDOWN_EXE -- mindharom csak
  # az ISOLATED=0 agban olvasodik, lasd a fajl elejen) scratch-ertekekre irjuk at sed-del, majd
  # EZT a masolatot futtatjuk --selftest/--selftest-subprocess NELKUL. Igy sem az elo store,
  # sem az elo dashboard API, sem a valodi shutdown.exe nincs elerve.
  B1_NEUTRAL_SRC="$TMPD/b1-neutral-src.sh"
  B1_NEUTRAL_STORE="$TMPD/b1-neutral-store"
  mkdir -p "$B1_NEUTRAL_STORE"
  printf 'sometoken\n' > "$B1_NEUTRAL_STORE/.dashboard-token"
  printf '{"percent":99}\n' > "$B1_NEUTRAL_STORE/weekly-hard-stop.json"
  FAKE_MARKER_B1="$TMPD/b1-marker.txt"
  FAKE_SHUTDOWN_B1="$TMPD/b1-fake-shutdown.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER_B1" > "$FAKE_SHUTDOWN_B1"
  chmod +x "$FAKE_SHUTDOWN_B1"
  sed \
    -e "s|^STORE=\"/home/neon/marveen/store\"|STORE=\"$B1_NEUTRAL_STORE\"|" \
    -e "s|http://localhost:3420|http://127.0.0.1:1|g" \
    -e "s|/mnt/c/Windows/System32/shutdown.exe|$FAKE_SHUTDOWN_B1|g" \
    "$0" > "$B1_NEUTRAL_SRC"
  chmod +x "$B1_NEUTRAL_SRC"
  # WhiteHat F1 + RedHat F1 (ccbfece8, komment 20095/20097): a B1 pin erzekenysege azon all,
  # hogy mindharom eles literal (STORE, az API URL, a SHUTDOWN_EXE) tenyleg lecserelodott -- ha
  # egy jovobeli atnevezes miatt valamelyik minta nem illeszkedik, a masolat csendben eles
  # utvonalakat tartalmazna, es a pin eppen a leggondosabb mutansnal (a kapu-kivetel agban)
  # vesztene erzekenyseget. Explicit FAIL, ne csendes vakuum-zold.
  # A STORE-mintat KULON, SORHOZ-KOTOTTEN kell nezni (nem egy sima substring-kereses): a fenti
  # sed csak a tenyleges "^STORE=..." sort cereli (nem /g), tehat a "/home/neon/marveen/store"
  # szoveg a masolat tobbi, erintetlenul maradt reszen (keso-casek sajat sed/grep mintaszovege,
  # kommentek) is szerepel ARTALMATLANUL -- ezekre egy sima grep hamis pozitivot adna. Az
  # idezojel-stilustol fuggetlenul kell detektalni (egy jovobeli STORE='...' atiras is leak
  # lenne), ezert a `^STORE=` sor TARTALMAT nezzuk, nem a pontos idezett alakot. A masik ket
  # literal /g-vel cserelodik, azokra a sima substring-kereses helyes (nulla maradvany az egesz
  # fajlban, ha a cserek lefutottak).
  if grep -qE '^STORE=.*/home/neon/marveen/store' "$B1_NEUTRAL_SRC" \
    || grep -q 'http://localhost:3420\|/mnt/c/Windows/System32/shutdown.exe' "$B1_NEUTRAL_SRC"; then
    echo "quota-shutdown-guard selftest: B1 neutral-copy sed substitution left a LIVE path in place -- refusing to run it (would hit production)" >&2
    exit 1
  fi
  rm -f "$FAKE_MARKER_B1"
  timeout 3 env _QSG_AGENTS_JSON_OVERRIDE='[{"name":"mikrob","running":true},{"name":"backend","running":false}]' \
    "$B1_NEUTRAL_SRC" >/dev/null 2>&1
  t "B1: _QSG_AGENTS_JSON_OVERRIDE set but NO --selftest/--selftest-subprocess flag -- shutdown marker NOT created (override must be gated)" \
    "$([ -f "$FAKE_MARKER_B1" ] && echo YES || echo NO)" "NO"

  # F-RH-A4 (RedHat delta-lelet, 1b08cf10): a case 15/16 subprocessei nem irtak felul a
  # token-fajlt. Ha az F2 (FORCE_REASON alatt nincs API-hivas) visszaesne, ezek a subprocessek
  # az ELO dashboard-tokent olvasnak es az ELO /api/agents-et hivnak -- egy biztonsagos, letezo
  # hamis token-fajl ezt kizarja meg regresszio eseten is.
  FAKE_TOKEN_FILE="$TMPD/fake-token-for-force-cases.txt"
  printf 'fake-token-not-a-real-credential\n' > "$FAKE_TOKEN_FILE"

  # Case 15: F1 pozitiv kontroll (card 1b08cf10, WhiteHat 19791 a 49b9e7d0 4. deltajan). A
  # korabbi izolacios pinek CSAK negativak voltak ("az izolalt STATE NEM irodott") -- egyik sem
  # bizonyitotta, hogy maga az izolacio ERVENYESUL. Ha egy regresszio csendben eldobja a
  # _QSG_STATE_OVERRIDE/_QSG_LOG_OVERRIDE env-sort a _subproc_run-bol, az irast ez nem akadalyozza
  # meg, csak az ELO utvonalra tereli -- a negativ allitas ("a stand-in NEM irodott") AKKOR IS
  # igaz marad. Ez az eset egy VALODI (nem --dry-run) force-triggert valt ki, es MINDEGYIK
  # izolalt celpontra (SUBPROC_STATE, SUBPROC_LOG, a marker) POZITIVAN allitja, hogy odairodott,
  # plusz hogy az ELO STATE/LOG mtime-ja valtozatlan maradt.
  LIVE_STATE="$STORE/quota-shutdown-guard-state.json"
  LIVE_LOG="$STORE/quota-shutdown-guard.log"
  live_state_mtime_before="$(stat -c %Y "$LIVE_STATE" 2>/dev/null || echo ABSENT)"
  live_log_mtime_before="$(stat -c %Y "$LIVE_LOG" 2>/dev/null || echo ABSENT)"

  FAKE_MARKER4="$TMPD/positive-control-marker.txt"
  FAKE_SHUTDOWN_POSITIVE="$TMPD/fake-shutdown-positive.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER4" > "$FAKE_SHUTDOWN_POSITIVE"
  chmod +x "$FAKE_SHUTDOWN_POSITIVE"
  SUBPROC_STATE4="$TMPD/subproc-state4.json"
  SUBPROC_LOG4="$TMPD/subproc-log4.txt"
  rm -f "$FAKE_MARKER4" "$SUBPROC_STATE4"
  : > "$SUBPROC_LOG4"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_POSITIVE" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE4" _QSG_LOG_OVERRIDE="$SUBPROC_LOG4" \
    _QSG_TOKEN_FILE_OVERRIDE="$FAKE_TOKEN_FILE" _QSG_API_OVERRIDE="http://127.0.0.1:1" \
    bash "$0" --force-reason "positive-control" --selftest-subprocess 2>/dev/null
  rc=$?
  t "F1 positive-control: trigger_shutdown returns 0" "$rc" "0"
  t "F1 positive-control: shutdown marker IS created (the fake exe was actually invoked)" \
    "$([ -f "$FAKE_MARKER4" ] && echo YES || echo NO)" "YES"
  t "F1 positive-control: isolated STATE IS written (the override took effect)" \
    "$([ -f "$SUBPROC_STATE4" ] && echo YES || echo NO)" "YES"
  t "F1 positive-control: isolated LOG contains the TRIGGER line (the override took effect)" \
    "$(grep -q 'TRIGGER: manualis force: positive-control' "$SUBPROC_LOG4" && echo YES || echo NO)" "YES"
  t "F1 positive-control: isolated LOG shows Telegram was suppressed, not silently skipped" \
    "$(grep -q 'TELEGRAM-SUPPRESSED' "$SUBPROC_LOG4" && echo YES || echo NO)" "YES"
  live_state_mtime_after="$(stat -c %Y "$LIVE_STATE" 2>/dev/null || echo ABSENT)"
  live_log_mtime_after="$(stat -c %Y "$LIVE_LOG" 2>/dev/null || echo ABSENT)"
  t "F1 positive-control: the LIVE state file was not touched" "$live_state_mtime_after" "$live_state_mtime_before"
  t "F1 positive-control: the LIVE log file was not touched" "$live_log_mtime_after" "$live_log_mtime_before"

  # Case 16: F2 pozitiv kontroll (card 1b08cf10, WhiteHat 19791). A force-ut korabban MINDIG
  # meghivta az elo /api/agents-et is, es egy lassu/elerhetetlen API a selftest 3 mp-es
  # timeout-jaba futott bele (rc=124, hamis piros -- ez tortent elesben is, lasd a
  # quota-shutdown-guard-state.json.false-trigger-* fajlokat). Egy valodi, 4 mp-et varakozo
  # helyi HTTP-szerverre iranyitjuk az _QSG_API_OVERRIDE-ot (ugyanaz a repro, mint amit WhiteHat
  # mert): ha a javitas helyes, a force-ut SOHA nem er oda, es a subprocess a 3 mp-es timeout-on
  # belul visszater; ha visszaregresszalna (megint mindig lekerdezne running_flotta-t), a curl
  # --max-time 10 a 4 mp-es valaszra varva a `timeout 3`-ba futna, rc=124-et adva.
  SLOW_API_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  python3 - "$SLOW_API_PORT" <<'PYEOF' &
import sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
port = int(sys.argv[1])
class SlowHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(4)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b"[]")
    def log_message(self, *a):
        pass
HTTPServer(("127.0.0.1", port), SlowHandler).serve_forever()
PYEOF
  SLOW_API_PID=$!

  SUBPROC_STATE5="$TMPD/subproc-state5.json"
  SUBPROC_LOG5="$TMPD/subproc-log5.txt"
  rm -f "$SUBPROC_STATE5"
  : > "$SUBPROC_LOG5"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_POSITIVE" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE5" _QSG_LOG_OVERRIDE="$SUBPROC_LOG5" \
    _QSG_TOKEN_FILE_OVERRIDE="$FAKE_TOKEN_FILE" \
    _QSG_API_OVERRIDE="http://127.0.0.1:$SLOW_API_PORT" \
    bash "$0" --dry-run --force-reason "f2-positive-control" --selftest-subprocess 2>/dev/null
  rc=$?
  t "F2 positive-control: force path finishes within the timeout (skips running_flotta)" "$rc" "0"

  kill "$SLOW_API_PID" 2>/dev/null
  wait "$SLOW_API_PID" 2>/dev/null
  SLOW_API_PID=""

  # Local stand-in returning zero running agents, instant response -- shared by Case 17 (F-RH-A1)
  # and Case 18 (F-RH-A2 control), both of which need FELTETEL 1 to actually fire under override.
  # NOT a literal "[]": _qsg_parse_agents (card ccbfece8 F-RH-T1/T2, merged in alongside this
  # case) fail-closes an empty list to -1 (UNKNOWN), not 0 -- an empty array is indistinguishable
  # from a schema glitch, so it must never read as "all agents stopped". A single well-formed
  # not-running entry gives the same "zero running" count (the sum excludes "running":false)
  # without hitting that fail-closed path.
  EMPTY_API_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  # RedHat B1 (1b08cf10 delta, komment 20141): the old version used Case 17/18 right after `&`,
  # with no readiness wait -- under CPU load, bind()+listen() had not always happened yet, so the
  # first request raced the server and the case failed for timing, not for the thing it pins.
  # Fix: the server writes a marker file AFTER bind() succeeds (not a fixed sleep, not a socket
  # probe), and the shell waits on that file before running the cases that depend on it.
  EMPTY_API_READY="$TMPD/empty-api-ready"
  rm -f "$EMPTY_API_READY"
  python3 - "$EMPTY_API_PORT" "$EMPTY_API_READY" <<'PYEOF' &
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
port = int(sys.argv[1])
ready_marker = sys.argv[2]
class EmptyHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'[{"name":"mikrob","running":false}]')
    def log_message(self, *a):
        pass
server = HTTPServer(("127.0.0.1", port), EmptyHandler)
with open(ready_marker, "w") as fh:
    fh.write("ready")
server.serve_forever()
PYEOF
  EMPTY_API_PID=$!
  _empty_api_waited=0
  while [ ! -f "$EMPTY_API_READY" ]; do
    _empty_api_waited=$((_empty_api_waited + 1))
    if [ "$_empty_api_waited" -ge 50 ]; then
      echo "quota-shutdown-guard selftest: empty-api stand-in did not become ready within 5s" >&2
      exit 1
    fi
    sleep 0.1
  done

  # Case 17: F-RH-A1 positive control (RedHat ccbfece8/1b08cf10 delta). Case 15's positive control
  # never drove FELTETEL 1 (the non-force path) through the overrides, so losing EITHER
  # _QSG_API_OVERRIDE or _QSG_HARDSTOP_OVERRIDE alone still passed 53/53 -- without them, a
  # real-looking percent/running-flotta reading (from the real files/API) just as plausibly fails
  # the condition and stays green for the wrong reason. This drives HARDSTOP=99% + a stand-in
  # reporting zero running agents through to an actual (safely faked) trigger: losing either
  # override breaks the match and the trigger silently stops firing.
  FAKE_MARKER6="$TMPD/a1-positive-control-marker.txt"
  FAKE_SHUTDOWN_A1="$TMPD/fake-shutdown-a1.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$FAKE_MARKER6" > "$FAKE_SHUTDOWN_A1"
  chmod +x "$FAKE_SHUTDOWN_A1"
  SUBPROC_STATE6="$TMPD/subproc-state6.json"
  SUBPROC_LOG6="$TMPD/subproc-log6.txt"
  rm -f "$FAKE_MARKER6" "$SUBPROC_STATE6"
  : > "$SUBPROC_LOG6"
  timeout 3 env SHUTDOWN_EXE="$FAKE_SHUTDOWN_A1" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$SUBPROC_STATE6" _QSG_LOG_OVERRIDE="$SUBPROC_LOG6" \
    _QSG_TOKEN_FILE_OVERRIDE="$FAKE_TOKEN_FILE" _QSG_HARDSTOP_OVERRIDE="$HARDSTOP_99" \
    _QSG_API_OVERRIDE="http://127.0.0.1:$EMPTY_API_PORT" \
    bash "$0" --selftest-subprocess 2>/dev/null
  t "F-RH-A1 positive-control: shutdown marker IS created (hardstop+API overrides both took effect)" \
    "$([ -f "$FAKE_MARKER6" ] && echo YES || echo NO)" "YES"
  t "F-RH-A1 positive-control: isolated STATE IS written" "$([ -f "$SUBPROC_STATE6" ] && echo YES || echo NO)" "YES"
  t "F-RH-A1 positive-control: isolated LOG shows the HARDSTOP override's 99% drove the trigger" \
    "$(grep -q 'TRIGGER: heti kvota 99%, minden flotta-ugynok leallt' "$SUBPROC_LOG6" && echo YES || echo NO)" "YES"

  # Case 18: F-RH-A2 (RedHat finding, 1b08cf10 delta). Every case above runs FROM WITHIN this
  # already-isolated selftest, so a bug in the SELFTEST||ISOLATED gate itself could write to this
  # run's own TMPD-backed defaults instead of anything real and still read as green -- it can't
  # prove the gate holds on a flag-less, "looks like production" invocation. This builds an actual
  # STANDALONE COPY of the script with its own defaults (STORE and the hardcoded shutdown.exe path)
  # rewritten to scratch locations, and runs THAT without any --selftest/--selftest-subprocess flag
  # at all -- proving the _QSG_*_OVERRIDE vars, AND a direct environment-variable spoof of
  # ISOLATED=1/SELFTEST=1 (RedHat's own second mutant), have NO effect without the flag, with a
  # same-overrides control run WITH the flag proving the test is sensitive.
  NEUTRAL_COPY="$TMPD/neutral-copy.sh"
  NEUTRAL_STORE="$TMPD/neutral-store"
  mkdir -p "$NEUTRAL_STORE"
  NEUTRAL_STUB="$TMPD/neutral-stub-shutdown.sh"
  printf '#!/bin/bash\nexit 0\n' > "$NEUTRAL_STUB"
  chmod +x "$NEUTRAL_STUB"
  # Card ccbfece8 F-RH-T1 (fail-closed exit 1 on a missing/unreadable token-file) now runs
  # BEFORE the final "OK: nincs feltetel teljesitve (percent=...)" log line below -- without a
  # default token-file here, the no-flag run exits early on that path and never reaches the
  # percent=0 line the next assertion checks for, which isn't what this case means to pin (the
  # override being ignored, not a missing-token short-circuit). A real default token-file lets
  # the run proceed past that check, same as production would. The live API URL literal is also
  # neutralized (same pattern as the B1 case above) so a dead default token doesn't result in a
  # real curl call to the live dashboard.
  printf 'neutral-default-token-not-a-real-credential\n' > "$NEUTRAL_STORE/.dashboard-token"
  cp "$0" "$NEUTRAL_COPY"
  sed -i "s#/home/neon/marveen/store#$NEUTRAL_STORE#g; s#/mnt/c/Windows/System32/shutdown.exe#$NEUTRAL_STUB#g; s#http://localhost:3420#http://127.0.0.1:1#g" "$NEUTRAL_COPY"
  chmod +x "$NEUTRAL_COPY"
  # RedHat F1 (same hardening as the ccbfece8 F1 finding): if a future rename makes the sed
  # pattern above stop matching, NEUTRAL_COPY would keep the LIVE store/shutdown.exe paths and
  # Case 18 would run the real guard (real token, real API, real hard-stop) instead of the
  # neutralized copy it is meant to be. Assert the live literals are gone before running it.
  if grep -q '/home/neon/marveen/store\|/mnt/c/Windows/System32/shutdown.exe' "$NEUTRAL_COPY"; then
    echo "quota-shutdown-guard selftest: neutral-copy sed substitution left a LIVE path in place -- refusing to run it (Case 18 would hit production)" >&2
    exit 1
  fi

  NEUTRAL_OVERRIDE_HARDSTOP="$TMPD/neutral-override-hardstop.json"
  printf '{"percent":99}\n' > "$NEUTRAL_OVERRIDE_HARDSTOP"
  NEUTRAL_OVERRIDE_TOKEN="$TMPD/neutral-override-token.txt"
  printf 'neutral-fake-token\n' > "$NEUTRAL_OVERRIDE_TOKEN"
  NEUTRAL_OVERRIDE_STATE="$TMPD/neutral-override-state.json"
  NEUTRAL_OVERRIDE_LOG="$TMPD/neutral-override-log.txt"
  rm -f "$NEUTRAL_OVERRIDE_STATE" "$NEUTRAL_OVERRIDE_LOG" \
        "$NEUTRAL_STORE/quota-shutdown-guard-state.json" "$NEUTRAL_STORE/quota-shutdown-guard.log"

  timeout 3 env _QSG_STATE_OVERRIDE="$NEUTRAL_OVERRIDE_STATE" _QSG_LOG_OVERRIDE="$NEUTRAL_OVERRIDE_LOG" \
    _QSG_HARDSTOP_OVERRIDE="$NEUTRAL_OVERRIDE_HARDSTOP" _QSG_TOKEN_FILE_OVERRIDE="$NEUTRAL_OVERRIDE_TOKEN" \
    _QSG_API_OVERRIDE="http://127.0.0.1:$EMPTY_API_PORT" ISOLATED=1 SELFTEST=1 \
    bash "$NEUTRAL_COPY" >/dev/null 2>&1
  t "F-RH-A2 no-flag: hardstop override IGNORED without the flag (neutral default log shows percent=0, not 99)" \
    "$(grep -q 'percent=0' "$NEUTRAL_STORE/quota-shutdown-guard.log" 2>/dev/null && echo YES || echo NO)" "YES"
  t "F-RH-A2 no-flag: override STATE file NOT created (the override path was never used)" \
    "$([ -f "$NEUTRAL_OVERRIDE_STATE" ] && echo YES || echo NO)" "NO"
  t "F-RH-A2 no-flag: override LOG file NOT created (log went to the neutral default path instead)" \
    "$([ -f "$NEUTRAL_OVERRIDE_LOG" ] && echo YES || echo NO)" "NO"

  NEUTRAL_CTRL_STATE="$TMPD/neutral-ctrl-state.json"
  NEUTRAL_CTRL_LOG="$TMPD/neutral-ctrl-log.txt"
  NEUTRAL_CTRL_MARKER="$TMPD/neutral-ctrl-marker.txt"
  NEUTRAL_CTRL_SHUTDOWN="$TMPD/neutral-ctrl-shutdown.sh"
  printf '#!/bin/bash\ntouch "%s"\nexit 0\n' "$NEUTRAL_CTRL_MARKER" > "$NEUTRAL_CTRL_SHUTDOWN"
  chmod +x "$NEUTRAL_CTRL_SHUTDOWN"
  rm -f "$NEUTRAL_CTRL_STATE" "$NEUTRAL_CTRL_LOG" "$NEUTRAL_CTRL_MARKER"
  timeout 3 env SHUTDOWN_EXE="$NEUTRAL_CTRL_SHUTDOWN" _QSG_NO_TELEGRAM=1 \
    _QSG_STATE_OVERRIDE="$NEUTRAL_CTRL_STATE" _QSG_LOG_OVERRIDE="$NEUTRAL_CTRL_LOG" \
    _QSG_HARDSTOP_OVERRIDE="$NEUTRAL_OVERRIDE_HARDSTOP" _QSG_TOKEN_FILE_OVERRIDE="$NEUTRAL_OVERRIDE_TOKEN" \
    _QSG_API_OVERRIDE="http://127.0.0.1:$EMPTY_API_PORT" \
    bash "$NEUTRAL_COPY" --selftest-subprocess 2>/dev/null
  t "F-RH-A2 control: the SAME overrides DO take effect WITH --selftest-subprocess (test is sensitive)" \
    "$([ -f "$NEUTRAL_CTRL_MARKER" ] && echo YES || echo NO)" "YES"
  t "F-RH-A2 control: isolated STATE IS written" "$([ -f "$NEUTRAL_CTRL_STATE" ] && echo YES || echo NO)" "YES"

  kill "$EMPTY_API_PID" 2>/dev/null
  wait "$EMPTY_API_PID" 2>/dev/null

  # Cases 19-20 (card 73b500f9): WSL-interop-resolve wiring. A fake shutdown.exe that only
  # succeeds for ONE specific WSL_INTEROP value, mirroring the real measured shape (empty/
  # dead WSL_INTEROP, but a live socket exists) -- no real cmd.exe or /run/WSL touched.
  FAKE_NEEDS_INTEROP="$TMPD/fake-needs-interop.sh"
  printf '#!/usr/bin/env bash\n[ "$WSL_INTEROP" = "/run/WSL/742_interop" ] || { echo "shutdown.exe: Invalid argument" >&2; exit 1; }\nexit 0\n' > "$FAKE_NEEDS_INTEROP"
  chmod +x "$FAKE_NEEDS_INTEROP"
  RESOLVE_FINDS="$TMPD/resolve-finds.sh"
  printf '#!/usr/bin/env bash\nprintf %%s "/run/WSL/742_interop"\n' > "$RESOLVE_FINDS"
  chmod +x "$RESOLVE_FINDS"

  WSL_INTEROP=""
  WSL_INTEROP_RESOLVE_SH="$RESOLVE_FINDS"
  STATE="$TMPD/state-resolve-ok.json"
  LOG="$TMPD/log-resolve-ok.txt"
  SHUTDOWN_EXE="$FAKE_NEEDS_INTEROP"
  : > "$LOG"
  trigger_shutdown "selftest-resolve-ok"
  rc=$?
  t "Case 19: resolver finds a live socket -- trigger_shutdown returns 0 despite empty WSL_INTEROP" "$rc" "0"
  t "Case 19: resolver finds a live socket -- STATE file IS written" "$([ -f "$STATE" ] && echo YES || echo NO)" "YES"

  WSL_INTEROP=""
  WSL_INTEROP_RESOLVE_SH="$NOOP_RESOLVE"
  STATE="$TMPD/state-resolve-none.json"
  LOG="$TMPD/log-resolve-none.txt"
  : > "$LOG"
  trigger_shutdown "selftest-resolve-none"
  rc=$?
  t "Case 20: resolver finds nothing -- stays fail-closed, trigger_shutdown returns non-zero" "$([ "$rc" -ne 0 ] && echo NONZERO || echo ZERO)" "NONZERO"
  t "Case 20: resolver finds nothing -- STATE file NOT written" "$([ -f "$STATE" ] && echo YES || echo NO)" "NO"

  # Case 21 (card 73b500f9 merge delta, MikroB msg 13155): WSL_INTEROP_RESOLVE_SH's own
  # override (QUOTA_SHUTDOWN_GUARD_WSL_INTEROP_RESOLVE) is the SAME override class as
  # TOKEN_FILE/API/HARDSTOP/STATE/LOG above (ccbfece8/1b08cf10 F3) -- it must be gated behind
  # ISOLATED/SELFTEST too, or a bare production invocation could have its resolver swapped.
  # Same neutralized-copy technique as Case 18/B1: a sed'd copy of this script, with the live
  # STORE/API/shutdown.exe literals rewritten to scratch locations, run WITHOUT any --selftest
  # flag. A positive control with --selftest-subprocess proves the test is actually sensitive.
  RH21_RESOLVE_FINDS="$TMPD/rh21-resolve-finds.sh"
  printf '#!/usr/bin/env bash\nprintf %%s "/run/WSL/742_interop"\n' > "$RH21_RESOLVE_FINDS"
  chmod +x "$RH21_RESOLVE_FINDS"
  RH21_MARKER="$TMPD/rh21-marker.txt"
  RH21_FAKE_NEEDS_INTEROP="$TMPD/rh21-fake-needs-interop.sh"
  printf '#!/usr/bin/env bash\n[ "$WSL_INTEROP" = "/run/WSL/742_interop" ] || exit 1\ntouch "%s"\nexit 0\n' "$RH21_MARKER" > "$RH21_FAKE_NEEDS_INTEROP"
  chmod +x "$RH21_FAKE_NEEDS_INTEROP"

  RH21_NEUTRAL_COPY="$TMPD/rh21-neutral-copy.sh"
  RH21_NEUTRAL_STORE="$TMPD/rh21-neutral-store"
  mkdir -p "$RH21_NEUTRAL_STORE"
  printf 'rh21-neutral-default-token-not-a-real-credential\n' > "$RH21_NEUTRAL_STORE/.dashboard-token"
  cp "$0" "$RH21_NEUTRAL_COPY"
  sed -i "s#/home/neon/marveen/store#$RH21_NEUTRAL_STORE#g; s#/mnt/c/Windows/System32/shutdown.exe#$RH21_FAKE_NEEDS_INTEROP#g; s#http://localhost:3420#http://127.0.0.1:1#g" "$RH21_NEUTRAL_COPY"
  chmod +x "$RH21_NEUTRAL_COPY"
  if grep -q '/home/neon/marveen/store\|/mnt/c/Windows/System32/shutdown.exe' "$RH21_NEUTRAL_COPY"; then
    echo "quota-shutdown-guard selftest: Case 21 neutral-copy sed substitution left a LIVE path in place -- refusing to run it" >&2
    exit 1
  fi

  rm -f "$RH21_MARKER"
  timeout 3 env QUOTA_SHUTDOWN_GUARD_WSL_INTEROP_RESOLVE="$RH21_RESOLVE_FINDS" WSL_INTEROP="" \
    "$RH21_NEUTRAL_COPY" --force-reason "case21-no-flag" >/dev/null 2>&1
  t "Case 21 no-flag: WSL_INTEROP_RESOLVE_SH override IGNORED without the flag (shutdown marker NOT created)" \
    "$([ -f "$RH21_MARKER" ] && echo YES || echo NO)" "NO"

  rm -f "$RH21_MARKER"
  timeout 3 env QUOTA_SHUTDOWN_GUARD_WSL_INTEROP_RESOLVE="$RH21_RESOLVE_FINDS" WSL_INTEROP="" \
    "$RH21_NEUTRAL_COPY" --selftest-subprocess --force-reason "case21-control" >/dev/null 2>&1
  t "Case 21 control: the SAME override DOES take effect WITH --selftest-subprocess (test is sensitive, shutdown marker IS created)" \
    "$([ -f "$RH21_MARKER" ] && echo YES || echo NO)" "YES"

  echo "selftest: $n case(s), $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
  exit $fail
fi

# --- FELTETEL 1: 99% heti kvota ES minden flotta-ugynok leallt ---
percent="$(python3 -c 'import json;print(json.load(open("'"$HARDSTOP"'")).get("percent",0))' 2>/dev/null || echo 0)"

# Card 548a92ee (RedHat N3, 19814): -1 = ISMERETLEN allapot alapertelmezesben (fail-closed).
# Hianyzo/olvashatatlan token-fajl vagy sikertelen API-lekerdezes SOHA nem egyezik a "0"-val
# lejjebb, tehat nem ertelmezodik "minden agens leallt"-kent.
#
# Card 1b08cf10 F2 (WhiteHat 19791): a force-ut (FORCE_REASON) nem hasznalja running_flotta-t
# (FELTETEL 1 ilyenkor ugyis irrelevans, lasd lejjebb az "exit $?" a force-agban), tehat a
# lekerdezes csak akkor fut, ha nincs FORCE_REASON -- korabban minden force/dry-run eset is
# meghivta az elo /api/agents-et, es egy lassu API hamis pirosat okozott a selftestben (timeout 3
# a wrapperben vs. --max-time 10 a curl-ban).
running_flotta=-1
# Card ccbfece8 F-RH-T1: token_unreadable jelzi, hogy a ISMERETLEN allapot oka a token hianya
# volt (nem pl. egy sikertelen curl) -- a riasztas ugyanerrol a tokenrol probal kimenni, tehat
# pont ebben az esetben nemasan elmaradhat (lasd lejjebb a fuggo "exit 1"-et).
token_unreadable=0
# Card 1b08cf10 F2 (WhiteHat 19791): a force-ut nem hasznalja running_flotta-t, tehat a
# lekerdezes (es a hozza tartozo token-fajl-ellenorzes) csak akkor fut, ha nincs FORCE_REASON.
if [ -z "$FORCE_REASON" ]; then
  if { [ "$SELFTEST" = "1" ] || [ "$ISOLATED" = "1" ]; } && [ -n "${_QSG_AGENTS_JSON_OVERRIDE:-}" ]; then
    # Selftest-only injekcios pont F-RH-T2 (malformed API-alak) tesztelesere -- a production cron
    # ezt SOHA nem allitja, mindig a valodi curl-agon megy at. CYBERED B1 (delta-gate NO-GO,
    # komment 20091): a felulirast magat is a tobbi _QSG_*_OVERRIDE-dal azonos ISOLATED/SELFTEST
    # kapu moge kell tenni, kulonben flag nelkul, env-bol is eljut a TRIGGER agig.
    running_flotta="$(printf '%s' "$_QSG_AGENTS_JSON_OVERRIDE" | _qsg_parse_agents 2>/dev/null || echo -1)"
  elif [ -f "$TOKEN_FILE" ] && [ -r "$TOKEN_FILE" ]; then
    running_flotta="$(printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" | curl -H @- -s --max-time 10 "$API/api/agents" | _qsg_parse_agents 2>/dev/null || echo -1)"
  else
    token_unreadable=1
    log "WARN: token-fajl hianyzik vagy olvashatatlan ($TOKEN_FILE) -- flotta-allapot ISMERETLEN, a kvota-alapu automatikus leallitas (FELTETEL 1) ebben a korben SKIP."
    send_telegram "Flotta: quota-shutdown-guard nem tudja leolvasni a token-fajlt ($TOKEN_FILE) -- a flotta-allapot ISMERETLEN, a kvota-alapu automatikus leallitas ezert kimaradt ebben a korben. Kezi ellenorzes ajanlott."
  fi
fi

# Card 58e8cd74 F-1 (RedHat CYBERED NO-GO 37718): under `set -o pipefail`, a curl TRANSPORT
# failure (connection refused, the --max-time 10 timeout) makes the whole
# `curl | _qsg_parse_agents` pipeline exit non-zero even though _qsg_parse_agents ALREADY printed
# "-1" for the empty/invalid stdin it got -- the `|| echo -1` fallback then APPENDS a second "-1"
# line instead of replacing anything, so running_flotta becomes a two-line value and every later
# `[ "$running_flotta" = "-1" ]` string check is silently false, falling through to a plain OK at
# 99%. Normalise unconditionally, right after the value is set, instead of relying on string
# equality of a possibly multi-line value: anything that is not exactly "-1" or a plain
# non-negative integer collapses to -1, whatever produced it.
if ! [[ "$running_flotta" =~ ^(-1|[0-9]+)$ ]]; then
  running_flotta=-1
fi

# --- FELTETEL 2: legkesobb ma este 20:00 (Europe/Budapest, ez a rendszer lokal ideje) ---
hour="$(TZ=Europe/Budapest date '+%H')"

if [ "$already_today" = "1" ] && [ -z "$FORCE_REASON" ]; then
  log "SKIP: ma mar el volt sulve (idempotencia)."
  exit 0
fi

if [ -n "$FORCE_REASON" ]; then
  send_telegram "Flotta: quota-shutdown-guard manualis force -- $FORCE_REASON"
  # Card 0daf0033: exit code = trigger_shutdown sajat sikeressege, nem feltetlen 0 -- a
  # scheduled-task runner failThreshold-ja (task-config.json, failThreshold:2) csak igy latja
  # meg, ha a shutdown.exe hivas rendszeresen hibazik; eddig a mindig-0 exit code miatt ez a
  # jelzo soha nem tudott kioldani.
  trigger_shutdown "manualis force: $FORCE_REASON"
  exit $?
fi

if [ "$percent" -ge 99 ] 2>/dev/null && [ "$running_flotta" = "0" ]; then
  send_telegram "Flotta: heti kvota ${percent}%, minden flotta-ugynok leallt -- Peti keresere (2026-08-27) automatikus gep-leallitas indul, 5 perces megszakithato ablakkal."
  trigger_shutdown "heti kvota ${percent}%, minden flotta-ugynok leallt"
  exit $?
fi

# A napi 20:00-as, kvotatol fuggetlen hatarido-szabaly TOROLVE (Peti 2026-09-02, Telegram --
# visszavonta a 2026-08-27-i keresset, mert aktiv munka kozben zavaro volt). A 99%-os
# heti-kvota-alapu leallitas fentebb valtozatlanul all.

# Card ccbfece8 F-RH-T1 (RedHat javitasi iranya, 548a92ee komment 19867): ha a token hianya
# miatt nem tudtuk megallapitani a flotta-allapotot, ez NEM "OK, nincs feltetel teljesitve" --
# nemzero kilepessel jelezzuk (a scheduled-task failThreshold mintaja, 0daf0033), mert a
# Telegram-riasztas pont ebben az esetben nemasan elmaradhat (send_telegram ugyanarrol a
# tokenrol olvas, amit itt nem tudtunk beolvasni).
if [ "$token_unreadable" = "1" ]; then
  log "SKIP (degradalt): token-fajl hianyzik/olvashatatlan, a kvota-allapot ISMERETLEN marad -- ez nem OK, kezi ellenorzes ajanlott."
  exit 1
fi

# Card 58e8cd74 W1 (RedHat CYBERED GO ccbfece8, komment 19944): a token_unreadable ag fentebb
# csak a token HIANYAT/olvashatatlansagat kezeli. Ha a token OLVASHATO volt, de a flotta-allapot
# MEGIS ismeretlen maradt (401, hibas API-alak, nem-JSON valasz) ES a heti sav mar 99%, a REGI
# kod ide esett le "OK, nincs feltetel teljesitve" exit 0-val -- ugyanaz a hibaosztaly, mint a
# token-hianynal: a leallitas jogosan kimaradt, de senki nem tud rola. Ez a token_unreadable-tol
# FUGGETLEN minden tobbi ISMERETLEN-okot (running_flotta=-1) lefedi ugyanazzal a nem-nulla
# kilepessel es SKIP-sorral.
if [ "$percent" -ge 99 ] 2>/dev/null && [ "$running_flotta" = "-1" ]; then
  log "SKIP (degradalt): flotta-allapot ISMERETLEN (API hiba vagy rossz valasz-alak) heti kvota ${percent}%-nal -- ez nem OK, kezi ellenorzes ajanlott."
  send_telegram "Flotta: quota-shutdown-guard flotta-allapota ISMERETLEN (API hiba/rossz alak) heti kvota ${percent}%-nal -- a kvota-alapu automatikus leallitas ezert kimaradt ebben a korben. Kezi ellenorzes ajanlott."
  exit 1
fi

log "OK: nincs feltetel teljesitve (percent=$percent running_flotta=$running_flotta hour=$hour)."
exit 0
