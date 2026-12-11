#!/bin/bash
# OLLAMACURLTIMEOUT: upstream's version of this test guarded `curl --max-time` on install-linux.sh's
# automatic Ollama install-and-pull block (service-up check, wait loop, ollama_pull()'s /api/tags probe).
#
# KEEP FORK (install-linux.sh, "ollama-whisper" step, card e30b6a0a Hullam 29-31 part 2/3): that whole
# automatic install-and-pull block was deliberately cut per Peti's 2026-08-13 directive (EPIC ebc7b4dd) --
# the user now picks a model after boot via store/first-run-llm.sh, which fetches the embedding model
# itself. Upstream re-added the block in the same merge hunk this test came from; HEAD declined it
# wholesale. There is therefore no service-up block and no ollama_pull() left in install-linux.sh to
# curl-timeout-guard, and the guard does not apply transitively to first-run-llm.sh (out of scope for
# this file -- a separate script, not touched by the upstream hunk this test was written against).
#
# This file now pins the absence instead of testing dead code: if a future merge re-adds an unguarded
# curl to an Ollama API inside install-linux.sh, this fails loudly rather than silently reintroducing
# the 30-minute hang the original test was written to catch.
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
INST="$REPO/install-linux.sh"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

if grep -q '^ollama_pull() {' "$INST"; then
  fail "ollama_pull() is back in install-linux.sh -- re-run the curl --max-time guard the upstream test intended (EPIC ebc7b4dd was declined, or reversed; check which)"
else
  pass "install-linux.sh still has no ollama_pull(): the automatic install-and-pull block stays cut (EPIC ebc7b4dd)"
fi

if grep -qE '\bcurl\b[^|&;]*\bollama\b|\bcurl\b[^|&;]*/api/(version|tags)\b' "$INST"; then
  fail "install-linux.sh calls curl against an Ollama API again -- it must carry --max-time (the dropped-packet case hung for 30 minutes before OLLAMACURLTIMEOUT)"
else
  pass "install-linux.sh makes no curl call against an Ollama API"
fi

echo ""
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
