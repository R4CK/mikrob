#!/bin/bash
# Card 363339b4: channel-outage-alarm.sh's send_alarm() already rejects a bot
# token containing a quote/backslash/newline before the `-K -` curl config
# line is built (added together with the token-in-argv fix, commit
# 6131887b1, "fix(telegram): keep the bot token out of curl's argv (#2108)").
# That guard had no dedicated test of its own -- send-honesty-round2.test.ts
# only covers the equivalent guard in lib/send-telegram.sh's telegram_api_call,
# a SEPARATE copy used by the other senders, not by this standalone alarm
# unit. fork-upstream-conflict-guard.test.ts's UNANCHORED_BACKLOG even still
# listed this file as "never adopted either way" -- stale as of this card,
# since the code-side guard predates that comment. This test pins the actual
# OPERATION (a malicious token never reaches curl) rather than grepping the
# source, per guards-that-pin-behaviour.
#
# The functions under test are extracted from the SHIPPED script (not a
# copy), so this measures the code the real cron/timer runs.
#
# Run: bash scripts/__tests__/channel-outage-alarm-token-guard.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- expected: $2, got: $3"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
ALARM_SRC="${ALARM_SRC:-$INSTALL_DIR/scripts/channel-outage-alarm.sh}"

echo "channel-outage-alarm.sh send_alarm() token guard"
echo "  source under test: $ALARM_SRC"

if [ ! -f "$ALARM_SRC" ]; then
  fail "alarm script present" "the shipped file" "absent"
  echo; echo "  $PASS passed, $FAIL failed"; exit 1
fi

BOX="$(mktemp -d "${TMPDIR:-/tmp}/channel-outage-alarm-guard.XXXXXX")"
trap 'case "$BOX" in *channel-outage-alarm-guard*) rm -rf "$BOX" ;; esac' EXIT

FUNCS="$BOX/funcs.sh"
: > "$FUNCS"
grep '^log() ' "$ALARM_SRC" >> "$FUNCS"
echo >> "$FUNCS"
for fn in read_token read_chat_id send_alarm; do
  awk "/^${fn}\\(\\)/,/^}/" "$ALARM_SRC" >> "$FUNCS"
  echo >> "$FUNCS"
done

if ! grep -q '^send_alarm() {' "$FUNCS"; then
  fail "send_alarm extracted from the shipped file" "a function body" "[$(head -1 "$FUNCS")]"
  echo; echo "  $PASS passed, $FAIL failed"; exit 1
fi
pass "the four helper functions extracted from the shipped file"

LOG_FILE="$BOX/channel-outage-alarm.log"

CURL_BIN="$BOX/bin"
mkdir -p "$CURL_BIN"
CURL_CALLED_LOG="$BOX/curl-called.log"
cat > "$CURL_BIN/curl" <<'EOF'
#!/bin/bash
echo "CALLED" >> "${CURL_CALLED_LOG:?}"
cat >> "${CURL_CALLED_LOG:?}.stdin" 2>/dev/null
printf '200'
EOF
chmod +x "$CURL_BIN/curl"

# send_alarm() normally gets its token through read_token(), but read_token()
# strips quotes/spaces/CR as an UNRELATED side effect of trimming a value read
# from a key=value file (its `tr -d '"'"'"' \r'` deletes '"', "'", space and
# CR -- confirmed by direct measurement, NOT backslash or the letter r, despite
# how the quoting looks). Going through a real .env fixture would therefore
# test read_token's incidental sanitizing, not send_alarm's own guard (the one
# this card is about, lines ~113-118 of the shipped script, added together
# with the token-in-argv fix). Override read_token here to hand send_alarm the
# malicious value DIRECTLY, isolating the guard under test. read_chat_id is
# stubbed too so a fixture-less run can still reach the guard.
run_send_alarm() {
  local token="$1" text="$2"
  rm -f "$LOG_FILE" "$CURL_CALLED_LOG" "$CURL_CALLED_LOG.stdin"
  PATH="$CURL_BIN:/usr/bin:/bin" CURL_CALLED_LOG="$CURL_CALLED_LOG" LOG_FILE="$LOG_FILE" TEST_TOKEN="$token" \
    bash -c '
      source "'"$FUNCS"'"
      read_token() { printf "%s\n" "$TEST_TOKEN"; }
      read_chat_id() { printf "42\n"; }
      send_alarm "$1"
    ' -- "$text" 2>&1
  return $?
}

# --- positive control: a well-formed token DOES reach curl --------------------
# Without this, the rejection cases below could pass just because the whole
# path is broken (nothing ever calls curl, guard or no guard).
rc=0
run_send_alarm '1234567890:GOODTOKENGOODTOKEN' 'hello' || rc=$?
if [ "$rc" -eq 0 ] && [ -f "$CURL_CALLED_LOG" ]; then
  pass "POSITIVE CONTROL: a well-formed token reaches curl and send_alarm succeeds"
else
  fail "POSITIVE CONTROL: a well-formed token reaches curl and send_alarm succeeds" \
       "exit 0, curl called" "exit=$rc curl_called=$([ -f "$CURL_CALLED_LOG" ] && echo yes || echo no)"
fi

# --- a token containing a double quote is refused before curl is reached ------
rc=0
out="$(run_send_alarm 'bad"token' 'hello' 2>&1)" || rc=$?
if [ "$rc" -ne 0 ] && [ ! -f "$CURL_CALLED_LOG" ]; then
  pass "a token with a double quote is refused, curl never called"
else
  fail "a token with a double quote is refused, curl never called" \
       "exit!=0, curl NOT called" "exit=$rc curl_called=$([ -f "$CURL_CALLED_LOG" ] && echo yes || echo no)"
fi
if grep -q 'bot token has an unsupported character' "$LOG_FILE" 2>/dev/null; then
  pass "the quote-token rejection is logged with the stated reason"
else
  fail "the quote-token rejection is logged with the stated reason" \
       "'bot token has an unsupported character' in $LOG_FILE" "[$(cat "$LOG_FILE" 2>/dev/null)]"
fi

# --- a token containing a backslash is refused before curl is reached ---------
rc=0
run_send_alarm 'bad\token' 'hello' >/dev/null 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && [ ! -f "$CURL_CALLED_LOG" ]; then
  pass "a token with a backslash is refused, curl never called"
else
  fail "a token with a backslash is refused, curl never called" \
       "exit!=0, curl NOT called" "exit=$rc curl_called=$([ -f "$CURL_CALLED_LOG" ] && echo yes || echo no)"
fi

# --- the rejected token is never written to curl's stdin config line ----------
# Guards against a narrower bug: rejecting the SEND but still building and
# discarding a config line that briefly held the raw token on disk.
if [ ! -f "$CURL_CALLED_LOG.stdin" ]; then
  pass "the rejected token never reaches a curl -K config line"
else
  fail "the rejected token never reaches a curl -K config line" \
       "no stdin log written" "[$(cat "$CURL_CALLED_LOG.stdin" 2>/dev/null)]"
fi

echo
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
