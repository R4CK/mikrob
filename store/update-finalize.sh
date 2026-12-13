#!/usr/bin/env bash
# Detached update finalizer. Args:
#   $1 INSTALL_DIR  $2 OLD_FULL_SHA  $3 OLD_SHORT  $4 PORT
#   $5 RESULT_FILE  $6 BUILT_COMMIT_FILE  $7 NEW_SHORT  $8 NODE_PIN_DIR
#   $9 NOTIFY (1 = also send a channel report after the outcome; used by the
#             unattended auto-update task, silent for a dashboard-triggered run)
#   $10 WARN (ANETTUPDATESTASH1102: non-empty = the update applied but needs a
#             human -- stash conflict or settings.json gate; verdict "warning")
INSTALL_DIR="$1"; OLD_FULL="$2"; OLD_SHORT="$3"; PORT="$4"
RESULT_FILE="$5"; BUILT="$6"; NEW_SHORT="$7"; NODE_PIN_DIR="$8"; NOTIFY="${9:-0}"; WARN="${10:-}"
# cf8d047a (MEDIUM F1, 3caa7e9f): the very first thing we do, before anything
# that could fail, is prove we actually started -- the launcher's fallback
# below reads this to tell "systemd-run itself never ran us" apart from "we
# ran and then exited non-zero" (a legitimate rolled-back/failed outcome).
touch "$RESULT_FILE.started" 2>/dev/null || true
[ -n "$NODE_PIN_DIR" ] && export PATH="$NODE_PIN_DIR:$PATH"
cd "$INSTALL_DIR" 2>/dev/null || true

# FINSTAGE930: the verdict has gone missing on installs where the finalizer
# reaches the restart and then simply is not there any more, so nothing told
# "died" apart from "never got to _write". These stage marks cost two echoes
# and turn the next occurrence into a location.
# The trap is deliberately NON-FATAL: a TERM/HUP/INT is logged with the stage
# and the finalizer carries on, so a stray reaper TERM no longer costs the
# verdict (measured: one still arrives in the field, source unknown). This
# includes the rollback branch, git reset --hard included. The flip side: a
# deliberate stop of a running finalizer needs SIGKILL, which leaves the last
# stage= line as the marker.
STAGE="boot"
_stage() { STAGE="$1"; echo "[finalize] stage=$1 $(date '+%H:%M:%S')" >&2; }
# Same check as update.sh's native_module_loads (#950): this script runs on its own.
native_module_loads() { node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1; }
trap 'echo "[finalize] SIGNAL caught in stage=${STAGE} $(date +%H:%M:%S)" >&2' TERM HUP INT

_esc() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "$1"; }
_write() { # status phase code message
  printf '{"status":%s,"phase":%s,"code":%s,"old":%s,"new":%s,"message":%s,"ts":%s}\n' \
    "$(_esc "$1")" "$(_esc "$2")" "$3" "$(_esc "$OLD_SHORT")" "$(_esc "$NEW_SHORT")" \
    "$(_esc "$4")" "$(date +%s)" > "$RESULT_FILE" 2>/dev/null || true
}
# Channel report for the unattended auto-update. Plugin-independent (Bot API via
# notify.sh), because at 4am the Telegram plugin may be down and the finalizer
# runs detached with no tmux session. Silent (NOTIFY!=1) for manual runs, where
# the dashboard UI already polls /api/updates/status.
_notify() { # status [message]
  [ "$NOTIFY" = "1" ] || return 0
  [ -x "$INSTALL_DIR/scripts/notify.sh" ] || [ -f "$INSTALL_DIR/scripts/notify.sh" ] || return 0
  local msg
  case "$1" in
    warning)     msg="⚠️ Auto-update lement (${OLD_SHORT} -> ${NEW_SHORT}), a dashboard válaszol, DE kézi figyelem kell: $2" ;;
    success)     msg="✅ Auto-update kész: ${OLD_SHORT} -> ${NEW_SHORT}. A dashboard újraindult, és válaszol (health OK)." ;;
    rolled-back) msg="⚠️ Auto-update: a frissítés nem sikerült (a dashboard nem indult), visszaálltunk a korábbi működő verzióra (${OLD_SHORT}). Részletek: store/update.log" ;;
    *)           msg="🔴 Auto-update SIKERTELEN: a dashboard a frissítés ÉS a rollback után sem válaszol a ${PORT} porton. Kézi beavatkozás kell. Részletek: store/update.log" ;;
  esac
  bash "$INSTALL_DIR/scripts/notify.sh" "$msg" >/dev/null 2>&1 || true
}
_finish() { _write "$1" "$2" "$3" "$4"; _notify "$1" "$4"; exit "$3"; }
_health() { local i=0; while [ "$i" -lt 20 ]; do
  curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${PORT}/" 2>/dev/null && return 0
  sleep 1; i=$(( i + 1 )); done; return 1; }
_restart() { "$INSTALL_DIR/scripts/stop.sh"; "$INSTALL_DIR/scripts/start.sh"; }

# ZAKARFELUGY921: THE PORT ANSWERING IS NOT PROOF THAT THE SERVICES ARE UNDER
# THEIR UNITS. That is exactly how the reported install looked for two days: the
# dashboard answered, the channel answered, and both units were `inactive`, so
# Restart= and OnFailure= no longer applied to anything. _health cannot see this
# -- it only asks the port. This check asks systemd instead, and it reports
# rather than fails: a unit drift is not fixed by a rollback, so turning it into
# a failed update would swap a silent problem for a destructive one.
# The SLUG is derived the same way start.sh/stop.sh derive it.
_unit_drift() {
  command -v systemctl >/dev/null 2>&1 || return 0
  pidof systemd >/dev/null 2>&1 || return 0
  local slug drift="" u scope=""
  slug="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
  slug="${slug:-marveen}"
  if systemctl cat "${slug}-dashboard.service" >/dev/null 2>&1; then scope=""
  elif systemctl --user cat "${slug}-dashboard.service" >/dev/null 2>&1; then scope="--user"
  else return 0
  fi
  for u in "${slug}-dashboard" "${slug}-channels"; do
    # Only enabled units are a promise; a deliberately disabled one is not drift.
    systemctl $scope is-enabled --quiet "$u" 2>/dev/null || continue
    systemctl $scope is-active --quiet "$u" 2>/dev/null || drift="${drift} ${u}"
  done
  [ -n "$drift" ] && printf '%s' "${drift# }"
  return 0
}

_stage restart
_restart
_stage unit-drift
UNIT_DRIFT="$(_unit_drift)"
if [ -n "$UNIT_DRIFT" ]; then
  echo "FIGYELEM: enabled, de NEM active unit(ok) a restart utan: ${UNIT_DRIFT}" >&2
  echo "          A szolgaltatas valaszolhat a portjan, de a unitjan KIVUL fut:" >&2
  echo "          a Restart= es az OnFailure= ilyenkor NEM vonatkozik ra." >&2
fi
_stage health
if _health; then
  _stage write-verdict
  # Card 08f024cd: this is a VERIFIED successful update (service restarted and answering), so
  # it re-baselines the execution-surface tripwire -- same trusted-write-path reasoning as
  # marveen-land.sh's gated sync_live_install rebaseline. Non-fatal by construction: a failure
  # here must not turn a real, confirmed update success into a reported failure.
  # NEW_SHORT (not NEW_VERSION -- this finalizer runs in its own scope, where NEW_VERSION is
  # never defined, only NEW_SHORT/$7; CYBERSEC NO-GO 43516 F-6 caught this -- every update.sh:
  # link was silently recording an empty version). `timeout` is defense-in-depth on top of the
  # tripwire's own lstat regular-file check (F-4): the lstat fix is what actually prevents a
  # FIFO/socket from hanging the open() call, this just bounds anything else unforeseen.
  # Run BEFORE the WARN-exit check below: a warning (e.g. unit drift) does not mean the update
  # itself failed, so the rebaseline must still happen even on that branch.
  timeout 60 "$INSTALL_DIR/store/execution-surface-tripwire.py" --main "$INSTALL_DIR" --rebaseline \
    --reason "update.sh:${NEW_SHORT}" >>"$INSTALL_DIR/store/update.log" 2>&1 || true
  # ANETTUPDATESTASH1102: an applied update that left something for a human is
  # never a plain "success" -- the UI and the channel report must say so.
  if [ -n "$WARN" ]; then
    if [ -n "$UNIT_DRIFT" ]; then
      WARN="${WARN} Ezen felul enabled unit(ok) nem active: ${UNIT_DRIFT}."
    fi
    _finish warning restart 0 "$WARN"
  fi
  if [ -n "$UNIT_DRIFT" ]; then
    _finish success restart 0 "A frissites lement es a dashboard valaszol, DE enabled unit(ok) nem active: ${UNIT_DRIFT}. A szolgaltatas a unitjan kivul fut, tehat a Restart=/OnFailure= felugyelet nem ervenyes ra."
  fi
  _finish success restart 0 ""
fi

# Restart did not bring the dashboard back -> auto-rollback. Walks UP TO 5
# candidates, newest first, health-checking after each, and stops at the first
# one that comes back healthy (card 3fda34bc, Peti Telegram 15641): OLD_FULL
# (the authoritative immediate-pre-update version for THIS run) first, then the
# rest of the last 5 distinct versions recorded in store/.update-history, so a
# bad version two updates ago doesn't strand the install just because the most
# recent pre-update point also happens to be bad.
# Every candidate still goes through the SAME rollback distance-guard (card
# 980454f7). Incident 2026-08-06: a stale target sent the live install back 529
# commits, three times, each run reported as a successful rollback. A refused
# candidate is simply skipped (next one tried); a refused rollback is always
# the safer failure than a wrong one.
ROLLED_BACK=0
ROLLBACK_LANDED_SHA=""
ORIG_HEAD="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
_stage rollback
if [ -n "$OLD_FULL" ]; then
  if [ -r "$INSTALL_DIR/store/rollback-guard.sh" ]; then
    . "$INSTALL_DIR/store/rollback-guard.sh"
  else
    rollback_guard_check() { echo "[rollback-guard] MEGTAGADVA: store/rollback-guard.sh hianyzik, a rollback-cel nem ellenorizheto" >&2; return 1; }
    rollback_guard_recent_versions() { :; }
  fi

  # Build the candidate list: OLD_FULL first, then up to 5 distinct recorded
  # versions (store/.update-history), excluding the currently-checked-out
  # (broken) HEAD and any duplicate, capped at 5 attempts total.
  # rollback_guard_recent_versions now orders by ancestry and excludes a plain
  # (unhealthy-until-proven) rollback row itself (fix round 1, card 3fda34bc) --
  # this candidate build only needs to drop ORIG_HEAD and dedupe.
  CANDIDATES=""
  _rf_add_candidate() {
    local s="$1"
    [ -n "$s" ] && [ "$s" != "$ORIG_HEAD" ] || return 0
    case " $CANDIDATES " in *" $s "*) return 0 ;; esac
    CANDIDATES="$CANDIDATES $s"
  }
  _rf_add_candidate "$OLD_FULL"
  while IFS= read -r _rf_s; do _rf_add_candidate "$_rf_s"; done \
    < <(rollback_guard_recent_versions "$INSTALL_DIR" 5)
  CANDIDATES="$(printf '%s\n' $CANDIDATES | head -n 5)"

  # Fix round 1 JAVASLAT 2 (CYBERSEC NO-GO 44397): one guard refusal per
  # candidate used to notify the operator up to 4 times for a single failed
  # update. The per-candidate refusal is still logged and recorded in
  # .update-history -- only the operator PING is deferred to the single
  # end-of-walk summary _finish() already sends.
  export ROLLBACK_GUARD_NOTIFY=0
  ATTEMPTED=0
  for CAND in $CANDIDATES; do
    ATTEMPTED=1
    _stage "rollback-try-${CAND:0:9}"
    if ! rollback_guard_check "$INSTALL_DIR" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$CAND" "update-health-check"; then
      continue
    fi
    CAND_EXEMPTED="$ROLLBACK_GUARD_LAST_EXEMPTED"
    git reset --hard "$CAND" >/dev/null 2>&1 || continue
    # --include=dev: same reason as the main npm ci above, and it matters MORE here.
    # Without it the rollback re-creates the very pruned tree it is trying to escape,
    # and it does so silently (`|| true`), so the recovery path would report success on
    # a build that never ran. The fork's rollback_guard_check wrapper around this block
    # stays as it is -- upstream has no equivalent.
    # #950 (Koteg 26, upstream): rebuild only when the installed prebuild does not
    # load, never --build-from-source -- a failing source build deletes the working
    # binary this rollback is trying to restore.
    npm ci --silent --include=dev 2>/dev/null || true
    native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
    npm run build --silent 2>/dev/null || true
    [ -d "$INSTALL_DIR/dist" ] && echo "$CAND" > "$BUILT"
    _restart
    if _health; then
      ROLLED_BACK=1
      ROLLBACK_LANDED_SHA="$CAND"
      ROLLBACK_LANDED_EXEMPTED="$CAND_EXEMPTED"
      break
    fi
  done

  if [ "$ROLLED_BACK" = "0" ]; then
    _stage rollback-walk-exhausted
    if [ "$ATTEMPTED" = "1" ]; then
      # None of the (up to 5) candidates came back healthy. Landing on whichever
      # one the walk happened to stop at would regress the install further with
      # no proven benefit, so the LEAST harmful end state is defined here as the
      # ORIGINAL post-update commit: an operator inspecting the box then sees
      # exactly what the update produced, not a leftover of a failed walk.
      # (Documented decision, card 3fda34bc -- open to revisiting if Peti wants
      # a different definition.) The note deliberately does NOT start with
      # "auto-walk landed, healthy" -- rollback_guard_recent_versions excludes
      # it on purpose (fix round 1): ORIG_HEAD is exactly the state that just
      # failed, and must not be offered as a recorded candidate on the NEXT run.
      printf '%s\trollback\tauto-walk-finalize\t%s\t%s\texhausted after %s candidate(s), none healthy -- restored original post-update state\n' \
        "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ORIG_HEAD" "$(printf '%s\n' $CANDIDATES | sed -n '$=')" \
        >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
      git reset --hard "$ORIG_HEAD" >/dev/null 2>&1 || true
      npm ci --silent --include=dev 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      npm run build --silent 2>/dev/null || true
      _restart
    else
      # Fix round 1 JAVASLAT 2: no candidate existed to try (empty history,
      # nothing recorded yet) -- the install is already sitting on ORIG_HEAD,
      # so reset/npm ci/build/restart would repeat work for no reason.
      printf '%s\trollback\tauto-walk-finalize\t%s\t%s\tno recorded candidates to try -- staying on current state\n' \
        "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ORIG_HEAD" \
        >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
    fi
  else
    # Fix round 1 JAVASLAT 1 (CYBERSEC NO-GO 44397): mark the history note
    # itself when the landed candidate only passed via the distance exemption
    # -- rollback_guard_recent_versions matches on an "auto-walk landed,
    # healthy" PREFIX, so appending here still keeps this row eligible as a
    # future recorded candidate.
    ROLLBACK_NOTE="auto-walk landed, healthy"
    [ "${ROLLBACK_LANDED_EXEMPTED:-0}" = "1" ] && ROLLBACK_NOTE="auto-walk landed, healthy, distance-exempt"
    printf '%s\trollback\tauto-walk-finalize\t%s\t%s\t%s\n' \
      "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$ORIG_HEAD" "$ROLLBACK_LANDED_SHA" "$ROLLBACK_NOTE" \
      >>"$INSTALL_DIR/store/.update-history" 2>/dev/null || true
  fi
fi
if [ "$ROLLED_BACK" = "0" ]; then
  _finish failed health-check 1 "A dashboard a frissites utan nem valaszol a ${PORT} porton. Automatikus visszaallas vegigprobalta az utolso rogzitett verziokat (max 5), mind sikertelen volt vagy a rollback-guard megtagadta -- a rendszer visszaallt az eredeti, frissites utani allapotra. Kezi dontes kell: ./recovery-prev-version.sh --list"
elif _health; then
  _finish rolled-back health-check 6 "A frissites utan a dashboard nem indult el; automatikus visszaallas egy korabbi, egeszseges verziot talalt (${ROLLBACK_LANDED_SHA}) a rogzitett pontok kozul. A frissites nem ment ki."
else
  _finish failed health-check 1 "A dashboard a frissites es a visszaallitasi probalkozasok utan sem valaszol a ${PORT} porton. Kezi beavatkozas szukseges."
fi
