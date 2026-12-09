#!/usr/bin/env bash
# Selftest for scripts/hooks/channel-image-resize.sh (card 21d81109).
#
# Regression guard for the WhiteHat finding (msg 13178, komment 20569 on card f3dd0c65 / 0ee12e3e):
# the */channels/*/inbox/*.ext case patterns let `*` match "..", so a file_path like
# .../channels/x/inbox/../../../secret.jpg passed the glob while actually naming a file OUTSIDE
# the inbox. The fix canonicalizes the path (realpath -e) and requires the RESOLVED dirname to be
# a literal .../channels/<provider>/inbox, so a traversal is rejected after resolution regardless
# of how it was spelled -- and a filename that merely CONTAINS ".." (not a real ".." segment) is not
# falsely rejected, which a naive substring-ban would get wrong.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$SCRIPT_DIR/channel-image-resize.sh"

WORKDIR="$(mktemp -d)"
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

PASS=0
FAIL=0
ok()   { PASS=$((PASS+1)); echo "OK:   $1"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL: $1"; }

mkdir -p "$WORKDIR/channels/acme/inbox"

# A real, decodable image comfortably over the 500KB threshold so ffmpeg can actually resize it.
BIG_IMG="$WORKDIR/big.png"
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=2400x2400" -frames:v 1 -pix_fmt rgb24 "$BIG_IMG" >/dev/null 2>&1
BIG_SIZE=$(stat -c%s "$BIG_IMG")
if [ "$BIG_SIZE" -le 524288 ]; then
  echo "SETUP FAILED: generated fixture image is only ${BIG_SIZE}B, need >524288B -- aborting" >&2
  exit 1
fi

run_hook() {
  local file_path="$1"
  printf '{"tool_name":"Read","tool_input":{"file_path":"%s"}}' "$file_path" | "$HOOK"
}

# --- Case 1: legitimate in-bounds file -- must NOT be rejected by the new boundary check --------
LEGIT="$WORKDIR/channels/acme/inbox/legit.jpg"
cp "$BIG_IMG" "$LEGIT"
set +e
OUT=$(run_hook "$LEGIT" 2>/tmp/channel-image-resize-selftest-legit.err); RC=$?
set -e
NEW_SIZE=$(stat -c%s "$LEGIT")
if [ "$RC" -eq 0 ] && [ -n "$OUT" ] && [ "$NEW_SIZE" -lt "$BIG_SIZE" ]; then
  ok "legit in-bounds inbox file is resized (rc=0, ${BIG_SIZE}B -> ${NEW_SIZE}B), JSON emitted"
else
  bad "legit in-bounds inbox file: rc=$RC new_size=$NEW_SIZE out_empty=$([ -z "$OUT" ] && echo yes || echo no) -- $(cat /tmp/channel-image-resize-selftest-legit.err)"
fi

# --- Case 2: path-traversal escape -- the glob matches, but the canonical path is OUTSIDE inbox --
SECRET="$WORKDIR/secret.jpg"
cp "$BIG_IMG" "$SECRET"
SECRET_BEFORE=$(sha256sum "$SECRET" | cut -d' ' -f1)
ESCAPE_PATH="$WORKDIR/channels/acme/inbox/../../../secret.jpg"
set +e
OUT=$(run_hook "$ESCAPE_PATH" 2>/tmp/channel-image-resize-selftest-escape.err); RC=$?
set -e
SECRET_AFTER=$(sha256sum "$SECRET" | cut -d' ' -f1)
if [ "$RC" -eq 0 ] && [ -z "$OUT" ] && [ "$SECRET_BEFORE" = "$SECRET_AFTER" ]; then
  ok "traversal escape (.../inbox/../../../secret.jpg) rejected: rc=0, no output, file untouched"
else
  bad "traversal escape NOT rejected: rc=$RC out='$OUT' hash_before=$SECRET_BEFORE hash_after=$SECRET_AFTER"
fi

# --- Case 3: filename merely CONTAINS ".." (no real path-traversal segment) -- must still work ---
DOTTY="$WORKDIR/channels/acme/inbox/weird..name.jpg"
cp "$BIG_IMG" "$DOTTY"
set +e
OUT=$(run_hook "$DOTTY" 2>/tmp/channel-image-resize-selftest-dotty.err); RC=$?
set -e
DOTTY_NEW_SIZE=$(stat -c%s "$DOTTY")
if [ "$RC" -eq 0 ] && [ -n "$OUT" ] && [ "$DOTTY_NEW_SIZE" -lt "$BIG_SIZE" ]; then
  ok "filename containing literal '..' (not a path segment) is NOT falsely rejected"
else
  bad "filename containing literal '..' was wrongly rejected: rc=$RC out_empty=$([ -z "$OUT" ] && echo yes || echo no) -- $(cat /tmp/channel-image-resize-selftest-dotty.err)"
fi

# --- Case 4: a DEEPER directory between channels/ and inbox/ must be rejected (cybersec2 LOW-1, --
# -- komment 44016): a case-glob `*/channels/*/inbox` also matches x/channels/a/b/inbox/deep.png,
# -- an extra directory level the pattern was never meant to allow.
mkdir -p "$WORKDIR/channels/acme/extra/inbox"
DEEP="$WORKDIR/channels/acme/extra/inbox/deep.jpg"
cp "$BIG_IMG" "$DEEP"
DEEP_BEFORE=$(sha256sum "$DEEP" | cut -d' ' -f1)
set +e
OUT=$(run_hook "$DEEP" 2>/tmp/channel-image-resize-selftest-deep.err); RC=$?
set -e
DEEP_AFTER=$(sha256sum "$DEEP" | cut -d' ' -f1)
if [ "$RC" -eq 0 ] && [ -z "$OUT" ] && [ "$DEEP_BEFORE" = "$DEEP_AFTER" ]; then
  ok "extra directory between channels/ and inbox/ (.../acme/extra/inbox/) rejected"
else
  bad "deeper-nested inbox NOT rejected: rc=$RC out='$OUT' hash_before=$DEEP_BEFORE hash_after=$DEEP_AFTER"
fi

rm -f /tmp/channel-image-resize-selftest-legit.err /tmp/channel-image-resize-selftest-escape.err /tmp/channel-image-resize-selftest-dotty.err /tmp/channel-image-resize-selftest-deep.err

echo "---"
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
