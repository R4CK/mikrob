#!/usr/bin/env bash
# Self-test for landing-gate-verdict-check.sh + landing-gate-verdict-parse.py (card 9081d02d).
#
# Run:  bash store/landing-gate-verdict-check.selftest.sh
# Exit: 0 = all pass, 1 = at least one case wrong.
#
# The parser cases run on fixture JSON, so they need no dashboard and no network -- which is the
# point: this control decides whether a landing happens, and a check that can only be exercised
# against a live board is one nobody runs.
#
# The REFUSAL cases matter most. This gate sits in front of every CleanCore landing, so an
# over-eager refusal blocks real work and a lax one recreates the 08dcc153 incident it exists to
# prevent. Both directions are listed on purpose.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PARSER="$HERE/landing-gate-verdict-parse.py"
fail=0
n=0

t() { # $1 = label, $2 = expected KIND, $3 = sha, stdin = comments JSON
  n=$((n + 1))
  local got kind
  got="$(python3 "$PARSER" "$3")"
  kind="${got%%|*}"
  if [ "$kind" = "$2" ]; then
    echo "  ok   $1"
  else
    echo "  FAIL $1 -> expected $2, got $got"
    fail=1
  fi
}

j() { # build a comments payload from author/content pairs
  python3 -c '
import json, sys
out = []
args = sys.argv[1:]
for i in range(0, len(args), 2):
    out.append({"author": args[i], "content": args[i + 1]})
print(json.dumps({"comments": out}))' "$@"
}

jid() { # like j, but author/content/id TRIPLES -- needed for Supersedes, which targets a comment id
  python3 -c '
import json, sys
out = []
args = sys.argv[1:]
for i in range(0, len(args), 3):
    out.append({"author": args[i], "content": args[i + 1], "id": int(args[i + 2])})
print(json.dumps({"comments": out}))' "$@"
}

echo "landing-gate-verdict-check selftest"

t "a QA PASS naming the sha satisfies the gate" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234

looks good')"

t "a SHORT sha in the comment still matches a long one being landed" OK abc1234def5678 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234')"

t "...and the other way round, a long sha in the comment vs a short one landed" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234def5678')"

t "several shas on one Gate-SHA line, one of them ours" OK bbb2222 \
  <<<"$(j qa 'QA PASS
Gate-SHA: aaa1111, bbb2222')"

t "a QA PASS for a DIFFERENT sha does not cover this landing" OTHERSHA zzz9999 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234')"

t "a QA FAIL naming the sha refuses, even alongside a pass" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' qa 'QA FAIL
Gate-SHA: abc1234
the fix was never re-gated')"

# Card c52e2823: a gate ROLE may be staffed by more than one agent (rule 4 load-balances QA/QA2), so
# a sibling's verdict is that role's verdict. Both directions are pinned: the PASS half unblocks the
# landings that refused with "QA did not pass" while QA2's verdict sat on the card, and the FAIL half
# is the one that matters more -- a refusal the parser cannot see is a refusal that vanishes.
t "a QA2 PASS satisfies the mandatory QA role" OK abc1234 \
  <<<"$(j qa2 'QA2 PASS
Gate-SHA: abc1234')"

t "a QA2 FAIL naming the sha refuses, even after a QA PASS on the same sha" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' qa2 'QA2 FAIL
Gate-SHA: abc1234
the sibling re-checked and it is broken')"

# CONTROL, so the two cases above cannot pass by the digit being ignored everywhere: an unrelated
# trailing digit is NOT a sibling role. "QA3" is nobody today, and inventing gates out of arbitrary
# digits is the permissive direction of this pattern.
t "CONTROL: an unknown QA3 is not a recognised gate" NONE abc1234 \
  <<<"$(j qa3 'QA3 PASS
Gate-SHA: abc1234')"

# Rule 4: QA runs on EVERY card; a security gate is risk-tiered on top of it. So a lone security
# GO means half the gate ran, not that the card was gated.
t "a lone CYBERSEC GO is reported but does NOT satisfy the check" NOQA abc1234 \
  <<<"$(j cybersec 'CYBERSEC GO
Gate-SHA: abc1234')"

# WHITEHAT/REDHAT (card cf0a8c0b): display-name aliases for CYBERSEC/CYBERED. The gate author id
# stays 'cybersec'/'cybered'; only the verdict WORD the parser matches may use the new name.
t "a WHITEHAT GO is read as the cybersec gate and reported, but still does NOT satisfy QA" NOQA abc1234 \
  <<<"$(j cybersec 'WHITEHAT GO
Gate-SHA: abc1234')"
t "a QA PASS plus a WHITEHAT GO on the same sha is OK" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec 'WHITEHAT GO
Gate-SHA: abc1234')"
t "a REDHAT NO-GO naming the sha refuses, same as CYBERED NO-GO" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybered 'REDHAT NO-GO
Gate-SHA: abc1234')"
# F2 (WhiteHat, card cf0a8c0b landing round 1): the WHITEHAT-side FAIL case had no case of its own
# -- only REDHAT NO-GO above did -- so deleting 'WHITEHAT' from the FAIL regex's alternation stayed
# mutation-invisible (40/40 green on the mutant too).
t "a WHITEHAT NO-GO naming the sha refuses, same as CYBERSEC NO-GO" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec 'WHITEHAT NO-GO
Gate-SHA: abc1234')"
t "WHITEHAT is still author-checked: a non-cybersec author writing it does not count" UNVERIFIED-AUTHOR abc1234 \
  <<<"$(j qa 'WHITEHAT GO
Gate-SHA: abc1234')"

# CYBERSEC2 / WhiteHat2 (card 21abfe0b): the cybersec/cybersec2 sibling relationship, same pattern
# as QA/QA2 above -- cybersec2 is the trailing-sibling-digit author, author_role() folds it to the
# CYBERSEC role (gate_author_role.py), so its GO/NO-GO is that role's verdict.
t "a CYBERSEC2-authored GO satisfies the Cybersec role, same as cybersec itself" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec2 'CYBERSEC GO
Gate-SHA: abc1234')"
t "a CYBERSEC2-authored NO-GO naming the sha refuses, same as cybersec's own NO-GO" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec2 'CYBERSEC NO-GO
Gate-SHA: abc1234
the sibling re-checked and it is broken')"
t "a non-gate author writing CYBERSEC GO is still UNVERIFIED-AUTHOR, cybersec2 included in the gate set or not" UNVERIFIED-AUTHOR abc1234 \
  <<<"$(j backend 'CYBERSEC GO
Gate-SHA: abc1234')"

# F2, QA NO-GO comment 16214 (card 21abfe0b): cybered2/RedHat2 does NOT exist (unlike cybersec2),
# so CYBERED/REDHAT must NOT get the same `2?` sibling-digit tolerance CYBERSEC/WHITEHAT got.
# Before the fix, "CYBERED2 GO" both PASS-matched and claimed_role()=="CYBERED", and
# author_role("cybered2") (an earlier, unrelated rule) also answered "CYBERED" -- so a forged
# cybered2 comment slipped into `other_passes` looking like a real sibling verdict. Now the
# comment matches no verdict regex at all, so on its own it reports NONE, same as any other
# unrecognised text.
t "a lone CYBERED2 GO is not recognised as any verdict -- cybered2 does not exist" NONE abc1234 \
  <<<"$(j cybered2 'CYBERED2 GO
Gate-SHA: abc1234')"
t "a QA PASS plus a fake CYBERED2 GO is still OK (QA alone satisfies it), not a RedHat claim" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybered2 'CYBERED2 GO
Gate-SHA: abc1234')"

# RedHat delta-gate on this same card (comment 16360, M12/M13/M14/M15): mutants that (a) removed
# the `2?` from CYBERSEC/WHITEHAT's PASS token, or (b) ADDED a `2?` to CYBERED/REDHAT's FAIL/CLAIMS
# branch, both survived GREEN -- every case above exercises the sibling-AUTHOR writing the bare
# word ("cybersec2" author writing "CYBERSEC GO"), never the literal "2" DIGIT inside the verdict
# TOKEN itself ("CYBERSEC2 GO"), and never the FAIL/CLAIMS side of the CYBERED/REDHAT asymmetry at
# all (only its GO/PASS side, above). These four close that gap directly against the token text.
#   main()'s OK verdict only ever depends on qa_passes (a security-gate GO alone lands in
#   other_passes -> NOQA, never OK) -- pairing this with a QA PASS would make the assertion
#   VACUOUS, since OK would hold whether or not the CYBERSEC2 token matched anything at all.
#   NOQA vs NONE is the only observable difference that depends on PASS matching the literal
#   token: NOQA means "a security gate's GO was recognised, but QA is still missing", NONE means
#   "nothing on this card was recognised as a verdict at all".
t "the literal token CYBERSEC2 GO (not just a cybersec2 AUTHOR) is recognised as a security-gate PASS" NOQA abc1234 \
  <<<"$(j cybersec2 'CYBERSEC2 GO
Gate-SHA: abc1234')"
t "the literal token WHITEHAT2 GO is recognised as a security-gate PASS, same as CYBERSEC2 GO" NOQA abc1234 \
  <<<"$(j cybersec2 'WHITEHAT2 GO
Gate-SHA: abc1234')"
t "the literal token CYBERSEC2 NO-GO refuses, symmetric with the PASS token above" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec2 'CYBERSEC2 NO-GO
Gate-SHA: abc1234')"
t "a lone CYBERED2 NO-GO is not recognised as any verdict -- cybered2 does not exist (FAIL side of the GO-only case above)" NONE abc1234 \
  <<<"$(j cybered2 'CYBERED2 NO-GO
Gate-SHA: abc1234')"
t "a lone REDHAT2 GO is not recognised as any verdict -- redhat2/cybered2 does not exist" NONE abc1234 \
  <<<"$(j cybered2 'REDHAT2 GO
Gate-SHA: abc1234')"
t "a lone REDHAT2 NO-GO is not recognised as any verdict either" NONE abc1234 \
  <<<"$(j cybered2 'REDHAT2 NO-GO
Gate-SHA: abc1234')"

t "a card with no verdict at all -- the 08dcc153 shape" NONE abc1234 \
  <<<"$(j backend 'REVIEW: done
Gate-SHA: abc1234')"

# Rule 4c: the verdict word must be the comment's FIRST line. Pinned because the fleet's own
# scanners key on it, and a comment that buries the verdict is invisible to all of them alike.
t "a verdict below the Gate-SHA line is not recognised (rule 4c)" NONE abc1234 \
  <<<"$(j qa 'Gate-SHA: abc1234
QA PASS')"

t "a QA PASS with NO Gate-SHA line names no sha, so it covers none" OTHERSHA abc1234 \
  <<<"$(j qa 'QA PASS

I checked the branch')"

t "an empty Gate-SHA line names no sha, so it covers nothing" OTHERSHA abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA:')"

# THE MISPLACED GUARD, kept as two cases because a mutation is what found it. The original guard
# defended the wrong operand: an entry in the comment can never be empty (the sha pattern needs 7+
# characters), so deleting that guard changed nothing. The live hole was the sha being LANDED --
# with an empty one, `f.startswith("")` is true for every verdict on the card, so the check passed
# on a completely unrelated commit.
t "an EMPTY sha to check must never match a verdict" UNREADABLE "" \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234')"

t "...and a sha too short to identify a commit is refused, not prefix-matched" UNREADABLE abc \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234')"

t "prose merely mentioning a verdict mid-sentence is not a verdict" NONE abc1234 \
  <<<"$(j backend 'I will ask for a QA PASS next
Gate-SHA: abc1234')"

t "malformed JSON is UNREADABLE, not silently empty" UNREADABLE abc1234 <<<'not json at all'
t "an empty comment list is NONE" NONE abc1234 <<<'[]'
t "an unexpected response shape is UNREADABLE" UNREADABLE abc1234 <<<'{"error":"nope"}'

# --- WHO WROTE THE VERDICT (card 48b0dd36, Cybersec) -----------------------------------------
#
# This tool permits or refuses the push, and it used to authenticate a verdict by its TEXT SHAPE
# alone -- the `author` field was read for the message and never for the decision. So a maker could
# satisfy the mandatory QA requirement by writing `QA PASS` plus a Gate-SHA line on their own card.
#
# Reachability was ZERO the day this was measured (639 verdict-shaped first lines on the board, 18
# from an author who does not hold that gate's role, and not one of those 18 carried a Gate-SHA
# line), which is why it was a MEDIUM and why every case above still answers exactly as it did.
# These pin the direction, not a bug fixed in the live corpus.
t "the MAKER cannot pass their own card by writing the words" UNVERIFIED-AUTHOR abc1234 \
  <<<"$(j backend 'QA PASS
Gate-SHA: abc1234

I checked it myself')"

t "the subagent alias qa-engineer IS the QA role" OK abc1234 \
  <<<"$(j qa-engineer 'QA PASS
Gate-SHA: abc1234')"

t "the subagent alias cybersecurity-redteam IS the Cybersec role" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersecurity-redteam 'CYBERSEC GO
Gate-SHA: abc1234')"

# A ROLE-HOLDER SPEAKING FOR THE OTHER GATE is still unattributable. QA is a real gate author, but
# not of THIS verdict -- the check is author-role == the role the verdict CLAIMS, not "is a gate".
t "a gate author signing off a DIFFERENT gate does not count" UNVERIFIED-AUTHOR abc1234 \
  <<<"$(j qa 'CYBERSEC GO
Gate-SHA: abc1234')"

# PRECEDENCE, both directions.
t "a real QA PASS stands even when an unattributable one sits beside it" OK abc1234 \
  <<<"$(j backend 'QA PASS
Gate-SHA: abc1234' qa 'QA PASS
Gate-SHA: abc1234')"

t "an unattributable QA PASS is named, not silently downgraded to 'QA missing'" UNVERIFIED-AUTHOR abc1234 \
  <<<"$(j backend 'QA PASS
Gate-SHA: abc1234' cybersec 'CYBERSEC GO
Gate-SHA: abc1234')"

# THE ASYMMETRY, and it is the case that decides whether this change is safe at all. An
# unattributable PASS is not a pass; an unattributable REFUSAL is still a refusal. MikroB's
# "<GATE> <VERDICT> ELFOGADVA" restatement is the routine relay shape on this board, and if the
# author check applied to refusals too, a landing would proceed over a stated NO-GO -- strictly
# worse than the hole being closed.
t "a RELAYED refusal still refuses, author check or not" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' mikrob 'QA FAIL ELFOGADVA, vissza in_progress-be
Gate-SHA: abc1234')"

# THE LIVE CORPUS, unchanged: the relay comments that exist today carry no Gate-SHA line, so they
# name no sha and never reached the decision in the first place. This is the case that says the
# change costs nothing on the board as it stands.
t "a relay with no Gate-SHA line does not disturb a real QA PASS" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' mikrob 'QA PASS ELFOGADVA -- zarom a kartyat')"

# --- GENERATED (local-llm/gate-pretriage) COMMENTS ARE NOT A VERDICT (card 60aeca01, F3/F4) ----
#
# e7f91eb9 closed this same hole for kanban-landed-guard.ts and kanban-gate-completeness-guard.ts
# (a local-llm draft's unescaped output can carry a line that LOOKS like a declaration nobody
# actually made) -- this file was the one reader of comment text left uncovered. The FAIL branch
# above is DELIBERATELY not author-role-checked (a human relay like "QA FAIL ELFOGADVA" must still
# refuse), so before this fix nothing stopped a machine-generated comment whose raw text happened
# to open with a verdict-shaped line, and name a Gate-SHA line for the sha being landed, from
# blocking a landing nobody actually refused.
t "a local-llm-authored comment shaped like a NO-GO does not block the landing" NONE abc1234 \
  <<<"$(j local-llm 'CYBERSEC NO-GO
Gate-SHA: abc1234

pelda egy draft valaszban, nem valodi verdikt')"

t "a gate-pretriage-authored comment shaped like a FAIL also does not block" NONE abc1234 \
  <<<"$(j gate-pretriage 'QA FAIL
Gate-SHA: abc1234')"

t "case-insensitive, same as the Python side's own convention elsewhere in this file" NONE abc1234 \
  <<<"$(j Local-LLM 'QA FAIL
Gate-SHA: abc1234')"

# CYBERSEC NO-GO 43680 F-3 (card 7b200ed4): the live case -- card 7fccc700's freellm-handoff
# draft opened with "QA PASS" and cited "Gate-SHA: 7fccc700" (the card's own id as a fake sha),
# an invented verdict for guard-selftest suites it never ran.
t "a freellm-handoff-authored comment shaped like a PASS does not count as a verdict" NONE abc1234 \
  <<<"$(j freellm-handoff 'QA PASS
Gate-SHA: abc1234

fabricated pass, never actually ran anything')"

# CONTROL: beside a REAL QA PASS, the generated FAIL-shaped text must not override it to FAILED --
# proves the exclusion, not just an absence of any other verdict on the card.
t "CONTROL: a real QA PASS still stands beside a generated NO-GO-shaped comment for the same sha" OK abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' local-llm 'CYBERSEC NO-GO
Gate-SHA: abc1234')"

# CONTROL: a REAL human FAIL for the same sha must still refuse -- this exclusion is by AUTHOR,
# not by making the FAIL branch toothless.
t "CONTROL: a real human NO-GO for the same sha still refuses" FAILED abc1234 \
  <<<"$(j qa 'QA PASS
Gate-SHA: abc1234' cybersec 'CYBERSEC NO-GO
Gate-SHA: abc1234
valodi lelet')"

# --- SUPERSEDES (card 22c4c31f, MikroB Fix-Direction) ----------------------------------------
#
# A config-only re-gate (rule 4e) keeps the same Gate-SHA, so an old FAIL on that sha would
# otherwise outrank a later PASS forever, and --allow-ungated cannot reach a FAILED verdict by
# design. The opt-in: a PASS carrying `Supersedes: <comment-id>` lifts exactly that FAIL, only if
# it is the SAME author (literal, not the QA/QA2 role-fold used everywhere else), on the same sha,
# and the FAIL comes BEFORE the PASS in the comment list.

t "a same-sha FAIL then a same-AUTHOR PASS with Supersedes clears it -> OK" OK abc1234 \
  <<<"$(jid qa 'QA FAIL
Gate-SHA: abc1234
broken, config drifted' 10 qa 'QA PASS
Gate-SHA: abc1234
Supersedes: 10' 11)"

t "the identical FAIL/PASS pair WITHOUT the Supersedes line stays FAILED (today's behaviour pinned)" FAILED abc1234 \
  <<<"$(jid qa 'QA FAIL
Gate-SHA: abc1234
broken, config drifted' 10 qa 'QA PASS
Gate-SHA: abc1234' 11)"

# "never cross-role": qa2's verdict counts as QA's everywhere else (rule 4 load-balancing), but
# NOT here -- the agent lifting a FAIL must be the literal same author that wrote it.
t "cross-author Supersedes (qa2 PASS naming a qa FAIL's id) does NOT clear it -- stays FAILED" FAILED abc1234 \
  <<<"$(jid qa 'QA FAIL
Gate-SHA: abc1234
broken' 10 qa2 'QA2 PASS
Gate-SHA: abc1234
Supersedes: 10' 11)"

t "Supersedes naming a comment that is not a FAIL at all leaves the real FAIL untouched -- stays FAILED" FAILED abc1234 \
  <<<"$(jid backend 'REVIEW: done
Gate-SHA: abc1234' 10 qa 'QA FAIL
Gate-SHA: abc1234
broken' 11 qa 'QA PASS
Gate-SHA: abc1234
Supersedes: 10' 12)"

t "Supersedes naming an EARLIER PASS's id (not a FAIL) leaves the real FAIL untouched -- stays FAILED" FAILED abc1234 \
  <<<"$(jid qa 'QA PASS
Gate-SHA: abc1234' 10 qa 'QA FAIL
Gate-SHA: abc1234
broken' 11 qa 'QA PASS
Gate-SHA: abc1234
Supersedes: 10' 12)"

# Relayed FAILs (MikroB's "ELFOGADVA" restatement) are not supersedable by this line -- their
# author is never a real gate author, so condition (b) can never match, by construction.
t "a relayed MikroB FAIL cannot be superseded even by the real gate's own PASS -- stays FAILED" FAILED abc1234 \
  <<<"$(jid mikrob 'QA FAIL ELFOGADVA, vissza in_progress-be
Gate-SHA: abc1234' 10 qa 'QA PASS
Gate-SHA: abc1234
Supersedes: 10' 11)"

# ORDERING (condition (c)), mutation target: the FAIL must come BEFORE the PASS in the list. If
# the FAIL is appended AFTER a PASS that happens to name its id in advance, it must still refuse.
t "MUTATION-PIN: a Supersedes line naming a FAIL that comes AFTER it in the list does not clear it" FAILED abc1234 \
  <<<"$(jid qa 'QA PASS
Gate-SHA: abc1234
Supersedes: 10' 9 qa 'QA FAIL
Gate-SHA: abc1234
broken' 10)"

# --- the shell wrapper: fail-closed vs report ------------------------------------------------
# shellcheck source=./landing-gate-verdict-check.sh
. "$HERE/landing-gate-verdict-check.sh"

n=$((n + 1))
if GATE_CHECK_TOKEN_FILE=/nonexistent/token gate_verdict_check c1 abc1234 refuse >/dev/null 2>&1; then
  echo "  FAIL an unreadable token in REFUSE mode must fail closed"; fail=1
else
  echo "  ok   an unreadable token in REFUSE mode fails CLOSED"
fi

n=$((n + 1))
if GATE_CHECK_TOKEN_FILE=/nonexistent/token gate_verdict_check c1 abc1234 report >/dev/null 2>&1; then
  echo "  ok   ...and the same in REPORT mode does not block a marveen landing"
else
  echo "  FAIL report mode must never block"; fail=1
fi

# --- THE RETURN-CODE CONTRACT AND THE LANDER'S FLAG PATH (card 171c9f42) -----------------------
#
# These are BEHAVIOUR cases, deliberately, and they exist because the source-text ones did not do
# the job. Cybersec mutated `return 1` -> `return 0` in this helper and the wiring test stayed
# GREEN, because it asserted on the helper's echo strings rather than on what the lander DOES. A
# test that cannot fail when the control is removed is not evidence.
#
# The interaction below was the actual hole: --allow-ungated did not override the DECISION, it
# skipped the CALL, so the FAILED branch never ran. Three separate places -- this helper's message,
# cleancore-land.sh's comment and the card's QA verdict -- claimed a failing verdict could never be
# waved through, and none of them was true.
stub_pid=""
stub_port=""
# THE PORT IS CHOSEN BY THE KERNEL, not written here. It used to be five hardcoded numbers
# (8801-8805), and this script runs in TWO vitest files -- its own wrapper and the store selftest
# discovery -- which vitest executes in PARALLEL. Two overlapping runs then bound the same port and
# the second died with "OSError: [Errno 98] Address already in use", failing a landing whose diff
# had nothing to do with it. Nothing about the test needs a known number: the caller is handed the
# port the kernel gave out. Waiting for the port FILE also replaces a fixed `sleep 0.6` with actual
# readiness -- HTTPServer() has already bound and listened by the time it writes.
stub_up() { # $1 = json file; sets $stub_port
  local portfile="$SELFTEST_TMP/stub.port"
  rm -f "$portfile"
  python3 - "$1" "$portfile" <<'PYSTUB' &
import http.server, json, sys
BODY = json.loads(open(sys.argv[1]).read())
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = json.dumps(BODY).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
srv = http.server.HTTPServer(('127.0.0.1', 0), H)
with open(sys.argv[2], 'w') as f:
    f.write(str(srv.server_address[1]))
srv.serve_forever()
PYSTUB
  stub_pid=$!
  stub_port=""
  local i
  for i in $(seq 1 200); do
    if [ -s "$portfile" ]; then stub_port="$(cat "$portfile")"; break; fi
    sleep 0.05
  done
  if [ -z "$stub_port" ]; then
    echo "  FAIL stub server never reported a port"; fail=1
  fi
}
stub_down() { [ -n "$stub_pid" ] && kill "$stub_pid" 2>/dev/null; wait "$stub_pid" 2>/dev/null; stub_pid=""; }

rc_case() { # $1 label, $2 expected rc, $3 json file
  n=$((n + 1))
  stub_up "$3"
  local got
  GATE_CHECK_API="http://127.0.0.1:$stub_port" GATE_CHECK_TOKEN_FILE="$TOKEN_TMP" \
    gate_verdict_check selftest-card abc1234 refuse >/dev/null 2>&1
  got=$?
  stub_down
  if [ "$got" = "$2" ]; then echo "  ok   $1"; else echo "  FAIL $1 -> expected rc $2, got $got"; fail=1; fi
}

SELFTEST_TMP="$(mktemp -d)"
TOKEN_TMP="$SELFTEST_TMP/token"; echo tok > "$TOKEN_TMP"
printf '%s' '{"comments":[{"author":"qa","content":"QA PASS\nGate-SHA: abc1234"}]}' > "$SELFTEST_TMP/ok.json"
printf '%s' '{"comments":[]}' > "$SELFTEST_TMP/none.json"
printf '%s' '{"comments":[{"author":"qa","content":"QA FAIL\nGate-SHA: abc1234\n\nbroken"}]}' > "$SELFTEST_TMP/failed.json"
printf '%s' '{"comments":[{"author":"backend","content":"QA PASS\nGate-SHA: abc1234"}]}' > "$SELFTEST_TMP/unattributed.json"

source "$HERE/landing-gate-verdict-check.sh"
rc_case "a passing verdict returns 0" 0 "$SELFTEST_TMP/ok.json"
rc_case "NO usable verdict returns 1 -- overridable by an explicit flag" 1 "$SELFTEST_TMP/none.json"
rc_case "a FAILING verdict returns 2 -- its OWN code, so a caller can refuse only this one" 2 "$SELFTEST_TMP/failed.json"
# A NEW ANSWER WORD MUST REFUSE, not fall through to "proceed". The wrapper decides on the prefix
# alone and only OK returns 0, so UNVERIFIED-AUTHOR is fail-closed by construction -- pinned here
# because "by construction" is exactly the kind of claim that stops being true after an edit.
rc_case "an unattributable PASS refuses the landing (rc 1, overridable by an explicit flag)" 1 "$SELFTEST_TMP/unattributed.json"

# ...and now through the REAL lander, on its real flag path.
# args: label, json fixture, and 1 = must refuse at the gate / 0 = must get past it
land_case() {
  n=$((n + 1))
  stub_up "$2"
  local out rc
  out="$(GATE_CHECK_API="http://127.0.0.1:$stub_port" GATE_CHECK_TOKEN_FILE="$TOKEN_TMP" \
        timeout 40 bash "$HERE/cleancore-land.sh" selftest-card abc1234 --dry-run --allow-ungated 2>&1)"
  rc=$?
  stub_down
  local ok=0
  if [ "$3" = 1 ]; then
    # Must stop AT the gate: exit 3 and say why.
    [ "$rc" = 3 ] && printf '%s' "$out" | grep -q 'FAILING verdict is never overridden' && ok=1
  else
    # Must get PAST the gate. It then fails on a later precondition (the sha is not a real commit),
    # and that is the proof it went further -- the gate is not what stopped it.
    printf '%s' "$out" | grep -q 'TOLERATED by --allow-ungated' && ok=1
  fi
  if [ "$ok" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1 -> rc=$rc, output did not show the expected outcome"; fail=1; fi
}
land_case "--allow-ungated does NOT wave through a FAILING verdict (the hole this card closed)" \
  "$SELFTEST_TMP/failed.json" 1
land_case "--allow-ungated DOES tolerate a merely-missing verdict, and says so out loud" \
  "$SELFTEST_TMP/none.json" 0

rm -rf "$SELFTEST_TMP"

echo "

selftest: $n case(s), $([ $fail -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
