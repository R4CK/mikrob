#!/usr/bin/env bash
# Sourceable (card a8022881 round 2, CYBERSEC NO-GO 44387 F-1/F-2, QA FAIL 44395): shared
# reset-phrase extraction + staleness decision for a Claude usage-limit banner, used by both
# store/pre-dispatch-check.sh and store/quota-check.sh so the SAME two bugs cannot drift back in
# independently in one script while fixed in the other (cybersec2's JAVASLAT 5).
#
# WHY A BOUNDED WINDOW, NOT A BARE "epoch <= now" CHECK: GNU `date -d` resolves a bare
# time-of-day or weekday-only phrase relative to the CURRENT calendar day, and never rolls to the
# next occurrence merely because the literal result would otherwise be in the past (measured:
# `date -d "2am"` evaluated at 23:30 returns TODAY's 2am, 21.5h in the PAST -- even though the
# only sane real-world reading of a banner seen at 23:30 saying "resets 2am" is TOMORROW 2am,
# 2.5h in the FUTURE). A bare "epoch <= now" staleness check therefore misreads a genuinely
# future reset as long-past and clears it (CYBERSEC F-1 -- fail-open, the one direction this fix
# must never create). Bounding the stale verdict to a short trailing window keeps the real
# incident's case (a banner seen 47 minutes after its own stated reset) correctly stale, while a
# mis-resolved "today" reading that is actually many hours off is instead treated as live/HOLD --
# the safe, fail-closed direction, exactly like an unparseable string has always been.
LIMIT_BANNER_STALE_WINDOW_SEC="${LIMIT_BANNER_STALE_WINDOW_SEC:-21600}" # 6h, cybersec2's own example

# Allow-listed reset-phrase SHAPES only (CYBERSEC F-2): a bare clock time with optional am/pm, a
# weekday plus clock, or a month+day plus clock (year omitted on purpose -- the client never
# prints one). Anything else -- "now", "today", "yesterday", an "@"-epoch, "soonish", a
# comma-separated form -- is REJECTED before it ever reaches `date -d`, so a relative or special
# word can never be misread as a concrete time.
LIMIT_BANNER_RESET_SHAPE_RX='^[0-9]{1,2}(:[0-9]{2})?[[:space:]]*(am|pm)?$|^(mon|tue|wed|thu|fri|sat|sun)[a-z]*[[:space:]]+[0-9]{1,2}(:[0-9]{2})?[[:space:]]*(am|pm)?$|^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[[:space:]]+[0-9]{1,2}[[:space:]]+[0-9]{1,2}(:[0-9]{2})?[[:space:]]*(am|pm)?$'

# Extract the reset phrase from the LAST line that matched $2 (the limit regex), not from
# anywhere in the whole pane window (CYBERSEC F-2): a junk line like "scheduler resets now" or
# "resets @1" never matches the limit regex on its own, so it is excluded by construction, not by
# ordering -- it can no longer win just by appearing earlier in the pane.
# $1 = pane text, $2 = limit regex (ERE). Echoes the phrase (lowercase-preserving) or "".
limit_banner_reset_phrase() {
  printf '%s\n' "$1" | grep -iE "$2" | tail -1 | grep -oiE 'resets [^()]+' | sed -E 's/^[Rr]esets[[:space:]]+//; s/[[:space:]]+$//'
}

# $1 = reset phrase (may be empty/out-of-shape). Echoes an epoch, or "" if empty, out of the
# allow-listed shape, or unparseable by `date -d` even once allow-listed.
limit_banner_reset_epoch() {
  local rt="$1" lc
  [ -z "$rt" ] && { echo ""; return; }
  lc="$(printf '%s' "$rt" | tr '[:upper:]' '[:lower:]')"
  if ! [[ "$lc" =~ $LIMIT_BANNER_RESET_SHAPE_RX ]]; then
    echo ""
    return
  fi
  TZ=Europe/Budapest date -d "$rt" +%s 2>/dev/null || echo ""
}

# $1 = epoch (may be empty), $2 = now epoch (defaults to the real clock). Echoes "1" (stale --
# the reset passed, recently enough to trust) or "0" (live -- holds; covers the future case AND
# every ambiguous/empty/unparseable case: fail-closed).
limit_banner_is_stale_epoch() {
  local ep="$1" now="${2:-$(date +%s)}"
  [ -z "$ep" ] && { echo 0; return; }
  if [ "$ep" -le "$now" ] && [ $((now - ep)) -le "$LIMIT_BANNER_STALE_WINDOW_SEC" ]; then
    echo 1
  else
    echo 0
  fi
}
