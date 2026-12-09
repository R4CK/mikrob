#!/usr/bin/env bash
# hook-global-copy-drift-check.sh -- cheap, repeatable drift check for hooks that exist as a
# GLOBAL copy under ~/.claude/hooks/ in addition to their tracked, landed counterpart under
# scripts/hooks/ in this repo (card 21d81109).
#
# WHY. channel-image-resize.sh's global copy (~/.claude/hooks/channel-image-resize.sh,
# registered in ~/.claude/settings.json) was found stale: it still had the broken pre-#1565
# jq/sips version while scripts/hooks/channel-image-resize.sh had long since been rewritten.
# A GLOBAL hook copy never heals via `update.sh`'s git pull (that only touches the repo); nothing
# previously re-synced it, so a landed fix can sit unapplied indefinitely while every agent's
# session keeps running the broken registered copy. The fix for channel-image-resize.sh itself is
# to point its global registration directly at the repo path, which cannot drift again -- but
# other global copies (telegram_progress.py, telegram_progress_clear.py, telegram_progress_reply_
# clear.py, telegram_fallback_send.py, telegram_progress_watchdog.py) still exist as separate
# files, so this check exists to make that drift VISIBLE and re-checkable instead of relying on
# someone noticing by hand again.
#
# WHAT IT CHECKS. Every regular file directly under ~/.claude/hooks/ that has a same-named
# counterpart under $MARVEEN_MAIN/scripts/hooks/ is byte-compared (cmp). A file with no repo
# counterpart is reported separately (ORPHAN) -- not a failure, just visibility; it may be managed
# by a different mechanism entirely (not every global hook has to come from this repo).
#
# Usage:
#   hook-global-copy-drift-check.sh                 # report + exit 1 if any DRIFT found
#   hook-global-copy-drift-check.sh --quiet          # only print the verdict line
#   MARVEEN_MAIN=/path/to/repo HOOKS_HOME=/path hook-global-copy-drift-check.sh   # override for tests
#
# Verdict line (always last, grep this, not the counts above it):
#   DRIFT:no  compared=<N> orphans=<N>
#   DRIFT:yes compared=<N> drifted=<N> orphans=<N> files=<comma-list>
#
# Non-vacuity (guards-that-pin-behaviour point 8): if `compared` is 0, that is NOT a clean pass --
# it means the check found nothing to compare, which on this host is itself wrong (there is always
# at least one global hook with a repo counterpart). Exits 2 in that case, distinct from DRIFT:yes
# (exit 1) and DRIFT:no (exit 0), so a caller cannot mistake "found nothing" for "found no drift".

set -u

MARVEEN_MAIN="${MARVEEN_MAIN:-/home/neon/marveen}"
HOOKS_HOME="${HOOKS_HOME:-$HOME/.claude/hooks}"
REPO_HOOKS="$MARVEEN_MAIN/scripts/hooks"
QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

say() { [ "$QUIET" -eq 1 ] || echo "$@"; }

if [ ! -d "$HOOKS_HOME" ]; then
  echo "DRIFT:error hooks-home-missing path=$HOOKS_HOME" >&2
  exit 3
fi
if [ ! -d "$REPO_HOOKS" ]; then
  echo "DRIFT:error repo-hooks-missing path=$REPO_HOOKS" >&2
  exit 3
fi

compared=0
drifted_files=""
orphans=0

for f in "$HOOKS_HOME"/*; do
  [ -f "$f" ] || continue
  name="$(basename "$f")"
  repo_f="$REPO_HOOKS/$name"
  if [ ! -f "$repo_f" ]; then
    orphans=$((orphans + 1))
    say "ORPHAN: $name (no counterpart in $REPO_HOOKS)"
    continue
  fi
  compared=$((compared + 1))
  if cmp -s "$f" "$repo_f"; then
    say "SAME:   $name"
  else
    drifted_files="${drifted_files:+$drifted_files,}$name"
    say "DRIFT:  $name ($(wc -c < "$f")B global vs $(wc -c < "$repo_f")B repo)"
  fi
done

if [ "$compared" -eq 0 ]; then
  echo "DRIFT:error no-counterpart-pairs-found compared=0 orphans=$orphans -- check MARVEEN_MAIN/HOOKS_HOME" >&2
  exit 2
fi

if [ -n "$drifted_files" ]; then
  ndrift=$(( $(printf '%s' "$drifted_files" | tr ',' '\n' | wc -l) ))
  echo "DRIFT:yes compared=$compared drifted=$ndrift orphans=$orphans files=$drifted_files"
  exit 1
fi

echo "DRIFT:no  compared=$compared orphans=$orphans"
exit 0
