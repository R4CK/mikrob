#!/usr/bin/env bash
# MT-09 (card 9e2c33c2): re-checks knowledge-graph anchors on the files a landing touched,
# marking fresh/drifted/gone (EK-MT-8). Called from marveen-land.sh (and, when wired, a product
# land script) right after a successful push.
#
# BEHIND KG_ENABLED, now reading the SAME effective setting (registry default 1, override 0 still
# disables) store/kg-for-card-block.sh already reads for KG_INJECT_ENABLED (card a400e65f,
# follow-up of 70973ca7, Peti 13239, 2026-11-07): an explicit process-env value is a fast,
# zero-network override in EITHER direction; with nothing set locally, the platform setting is
# consulted via GET /api/settings, so after 70973ca7 flipped the registry default to ON, this
# anchor re-check actually RUNS instead of going permanently stale (the bug this card fixes --
# previously this script hardcoded "off" as the unset-default, ignoring the registry entirely).
# FAIL SILENT-CLOSED, same posture as kg-for-card-block.sh: a missing token, unreachable API, or
# unparseable response is treated as OFF, never guessed ON.
#
# Shared across repos on purpose: the knowledge-graph database and its dist/ live in the marveen
# checkout (--main-dist), but --repo-dir is whatever repo was actually landed (marveen's own
# worktree for a marveen card, the mopsion main clone for a mopsion card) -- the anchors table
# itself carries a `repo` column precisely so one store can hold anchors into several repos.
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Same allowlist kg-for-card-block.sh's _kg_inject_is_on uses for KG_INJECT_ENABLED (WhiteHat
# NO-GO 28859 F1): trim + lowercase, only 1/true/on count as on, everything else is off.
_kg_enabled_is_on() {
  local v
  v="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  case "$v" in
    1|true|on) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "${KG_ENABLED+set}" = "set" ]; then
  _kg_enabled_is_on "$KG_ENABLED" || exit 0
else
  KG_API="${KG_CHECK_LANDING_API:-http://localhost:3420}"
  TOKEN_FILE="$HERE/.dashboard-token"
  EFFECTIVE_ENABLED=""
  # CYBERSEC GO 42582 L-1 / CYBERSEC2 NO-GO 42589 L-1: kg-for-card-block.sh pins its own API base
  # to localhost/127.0.0.1 before sending the shared dashboard token anywhere -- this script did
  # not, so an env-chosen KG_CHECK_LANDING_API could send the real token to an arbitrary host.
  # Same guard, same convention: a non-matching value exits the settings lookup silently (the
  # fail-closed KG_ENABLED default still applies below).
  if ! [[ "$KG_API" =~ ^https?://(localhost|127\.0\.0\.1)(:[0-9]+)?$ ]]; then
    KG_API=""
  fi
  if [ -n "$KG_API" ] && [ -f "$TOKEN_FILE" ]; then
    SETTINGS_RESPONSE="$(printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" \
      | curl -s -H @- --max-time 5 "$KG_API/api/settings" 2>/dev/null)" || SETTINGS_RESPONSE=""
    EFFECTIVE_ENABLED="$(printf '%s' "$SETTINGS_RESPONSE" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    for s in data.get("settings", []):
        if s.get("key") == "KG_ENABLED":
            print(s.get("value", ""))
            break
except Exception:
    pass
' 2>/dev/null)"
  fi
  [ -n "$EFFECTIVE_ENABLED" ] || exit 0
  _kg_enabled_is_on "$EFFECTIVE_ENABLED" || exit 0
fi

usage() {
  echo "usage: kg-check-landing.sh --repo <name> --repo-dir <path> --base <sha> --sha <sha> [--actor <actor>] [--main-dist <dist-dir>]" >&2
  exit 2
}

REPO=""
REPO_DIR=""
BASE=""
SHA=""
ACTOR="kg-check-landing"
MAIN_DIST="$(cd "$HERE/.." && pwd)/dist"
KG_DB_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --repo-dir) REPO_DIR="$2"; shift 2 ;;
    --base) BASE="$2"; shift 2 ;;
    --sha) SHA="$2"; shift 2 ;;
    --actor) ACTOR="$2"; shift 2 ;;
    --main-dist) MAIN_DIST="$2"; shift 2 ;;
    # Test-only override: kgDbPath() in src/kg/store.ts defaults to the production STORE_DIR with
    # no env-var hook, so a selftest that wants its own disposable db file MUST have an explicit
    # way to point this script at one -- otherwise "testing the landing hook" means writing real
    # rows into the live knowledge-graph.db. Left empty (the default), the real store is used.
    --kg-db-dir) KG_DB_DIR="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$REPO" ] && [ -n "$REPO_DIR" ] && [ -n "$BASE" ] && [ -n "$SHA" ] || usage

# Non-fatal by construction, same as the blast-radius/graphify steps this runs alongside: a
# staleness-check problem must never fail a landing that already passed its real gates.
if [ ! -f "$MAIN_DIST/kg/anchor-staleness.js" ] || [ ! -f "$MAIN_DIST/kg/store.js" ]; then
  echo "kg-check-landing: $MAIN_DIST/kg not built yet -- skipping (non-fatal)"
  exit 0
fi

CHANGED="$(git -C "$REPO_DIR" diff --name-only "$BASE..$SHA" -- || true)"
if [ -z "$CHANGED" ]; then
  exit 0
fi

REPO="$REPO" REPO_DIR="$REPO_DIR" SHA="$SHA" ACTOR="$ACTOR" MAIN_DIST="$MAIN_DIST" CHANGED="$CHANGED" \
  KG_DB_DIR="$KG_DB_DIR" \
  node - <<'NODE'
const { execFileSync } = await import('node:child_process')

const { openKgDb, kgDbPath } = await import(process.env.MAIN_DIST + '/kg/store.js')
const { checkLandingAnchors } = await import(process.env.MAIN_DIST + '/kg/anchor-staleness.js')
const kgDbDirOverride = process.env.KG_DB_DIR || undefined

const changedPaths = (process.env.CHANGED || '').split('\n').filter(Boolean)

function gitShow(sha, path) {
  try {
    return execFileSync('git', ['-C', process.env.REPO_DIR, 'show', `${sha}:${path}`], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 50,
    })
  } catch {
    return null
  }
}

const db = openKgDb(kgDbPath(kgDbDirOverride))
try {
  const report = checkLandingAnchors(db, {
    repo: process.env.REPO,
    changedPaths,
    sha: process.env.SHA,
    gitShow,
    actor: process.env.ACTOR,
  })
  console.log(
    `kg-check-landing: checked=${report.checked} unchanged=${report.unchanged} ` +
      `drifted=${report.drifted} gone=${report.gone} stale-nodes=${report.nodesMarkedStale}`,
  )
} finally {
  db.close()
}
NODE
