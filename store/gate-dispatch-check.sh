#!/usr/bin/env bash
# gate-dispatch-check.sh -- suppress a gate dispatch that has ALREADY been answered.
#
# WHY (Cybersec 2026-08-07, approved by MikroB): four times in one afternoon a gate
# dispatch arrived for a card whose verdict was already on the card -- once by 5 minutes,
# once by 60. Each one costs a full gate re-load (the agent re-reads the card, the commit,
# the diff and the surrounding code) for an answer that was already published. The fix is
# one cheap read before the dispatch, not more discipline.
#
# THE RULE, and why it is NOT "has the agent commented":
#   A gate agent SHOULD be re-dispatched when new work has landed since its verdict --
#   that is a legitimate re-gate (e.g. NO-GO -> fix -> re-gate). What is wasteful is a
#   dispatch when the agent's own verdict is the LATEST word on the card.
#   So: ADVISE-SKIP only when the agent's most recent comment is NEWER than the most recent
#   REVIEW comment. A REVIEW that postdates the verdict means there is something new to
#   look at, and the dispatch goes through.
#
# CONTRACT:
#   gate-dispatch-check.sh check <cardId> <agent>
#       -> "ALLOW"                          exit 0  (nothing known; dispatch it)
#       -> "ALLOW:no-verdict"               exit 0  (agent has never commented)
#       -> "ALLOW:stale-verdict"            exit 0  (a REVIEW landed after the verdict)
#       -> "ADVISE-SKIP:already-gated:<ts>" exit 8  (the verdict is the newest word)
#       -> "ADVISE-SKIP:no-review"          exit 8  (nothing was submitted for a gate to answer)
#       -> "ADVISE-SKIP:not-designated"     exit 8  (the card names OTHER gates, not this one)
#       -> "ADVISE-SKIP:done-or-archived"   exit 8  (the card itself is already done/archived)
#   gate-dispatch-check.sh decide <agent>   -> same verdict, comments JSON on STDIN, no API call
#       optional env: GATE_LABELS="qa,cybersec" (comma list of gate-agent names from the card's
#       OWN kanban labels) and/or GATE_LINE="QA + Cybersec ..." (the card's free-text "Gate: ..."
#       line, if any) -- see DESIGNATION below. Also CARD_STATUS="done" and/or CARD_ARCHIVED="1" if
#       the caller has the card's own status to hand (see DONE/ARCHIVED below); `check` always has
#       this, `decide` only if its caller passes it. Env, not CLI flags, so a caller never has to
#       shell-quote free-text card content.
#   gate-dispatch-check.sh selftest         -> offline self-test, no API calls, no side effects
#   gate-dispatch-check.sh round-check <cardId> <agent>  -> rule 4h round cap (card 98cd429e):
#       -> "ROUND:<n>" / "PREV-BLOCKING:<n>" (+ one "  BLOKKOLO: ..." line per finding) /
#          "PREV-ADVISORY:<n>" (+ one "  JAVASLAT: ..." line per finding) / "ESCALATE:yes|no"
#       exit 9 when ESCALATE:yes (this would be the agent's 4th verdict on this card), else 0.
#   gate-dispatch-check.sh round-decide <agent>  -> same, comments JSON on STDIN, no API call
#

# THE ONE THING AN AUTHOR CAN DO TO MAKE THIS EXACT (card f910eabd): put a line
#
#     Gate-SHA: <sha>[, <sha>...]
#
# in the REVIEW comment (a gate verdict may declare the sha it reviewed the same way). When that
# line is present it REPLACES the prose scrape for that comment: no keyword guessing, no card-id
# collisions, no "does this hex token mean a commit". Everything below is heuristics reading prose,
# and prose has produced four documented false-positive classes here; one declared line removes the
# guesswork for the comment that carries it. It is OPTIONAL and stays optional -- no line means the
# old heuristics run unchanged, which is what every card written before this convention relies on.
#
# A SECOND declared line (card ec0e64b4) rescues the opposite failure: `Submitted-by: <agent>`,
# present anywhere in a comment, counts that comment as a submission EVEN IF its actual author is a
# NON_SUBMITTER (a gate identity or mikrob) -- see is_submission() below for why that identity
# exclusion can otherwise make a card permanently un-reviewable when every comment on it happens to
# be posted by a non-submitter identity.
#
# `decide` exists for a caller that must ask about MANY (card, agent) pairs at once -- the fleet
# nudger asks 4 gate agents about every non-blocked waiting card. Going through `check` would refetch
# the same card's comments once per agent; `decide` lets the caller fetch each card once and ask four
# times offline. It is the SAME _decide function the live path and the selftest use, so there is no
# second copy of the rule to drift.
#
# ADVISORY, NOT A BLOCK -- and this is the important part, measured rather than assumed.
# Replayed against the six real gate dispatches of 2026-08-07 it returns:
#     74ba7c78 -> ALLOW:stale-verdict   (the fix landed after the NO-GO: a correct re-gate)
#     the other five -> ADVISE-SKIP
# but THREE of those five carried a NEW QUESTION from the dispatcher (sweep the shadow
# class / prove the bypass and the XSS reasoning / show the two rows open no oracle), and
# each produced findings the original verdict did not contain. Only two were true replays.
# So a hard block would have suppressed three useful dispatches to save two wasteful ones.
# "Is there a new question" is not something this script can read. Therefore the caller
# must treat ADVISE-SKIP as a PROMPT -- skip a pure re-request, or dispatch anyway and say
# in the message what is new -- never as an automatic refusal.
#
# FAIL-OPEN BY DESIGN: any API/parse/network failure prints ALLOW and exits 0. This is a
# COST guard, not a security control -- a broken check must never silence a real dispatch.
# (The opposite direction would be a monitor that stops dispatching when the dashboard
# hiccups, which is how a fleet quietly stops gating.)
#
# NOT WIRED ANYWHERE YET. It changes when a gate agent is woken, so it goes live only
# after MikroB's review (a gate agent must not silently edit its own dispatch path).
#
# DESIGNATION (card 5bc10089, follow-up to 14acfadd; Cybered's proposals 1+3, MikroB decision
# msg 9850): "has no verdict" and "owes a verdict" are not the same fact. Rule 4 has MikroB
# pick which gates a card needs by risk; a card that never named a gate is not that gate's
# debt, and dispatching it there was Cybered's measured false-positive (4 of their apparent
# hits on the live board were cards whose OWN text designated other gates).
#
# TWO SOURCES, in priority order:
#   1. GATE_LABELS -- the card's own kanban labels (@qa/@qa2/@cybersec/@cybersec2/@cybered). Durable,
#      because it takes a deliberate act by MikroB to attach one (rule 2's own convention,
#      just not yet used for gate designation). Authoritative when present.
#   2. GATE_LINE -- the card's free-text "Gate: ..." line, when no labels exist yet. Weaker
#      (prose, easy to under-specify), used as a fallback until labels are the norm.
# Neither present -> no exclusion, unchanged pre-existing behavior (only ~4 of 27 waiting
# cards carry a Gate: line at all today, so most of the board is unaffected either way).
#
# WHY EXCLUSION IS SAFE DESPITE A REAL COUNTER-EXAMPLE (fullstack measured it, card 14acfadd
# comment 10118): 6d46c7d3's own Gate line named QA + a Cybersec re-check, not Cybered -- yet
# Cybered is exactly who found the blocking finding there. Excluding Cybered from the passive
# NUDGE for that card would not have stopped that finding: Cybered reached it through their
# own initiative, not because a reminder fired, and said so on the card in the same breath
# ("NEM verdikt... en vagyok az egyik erintett"). MikroB's own close of 14acfadd made the same
# distinction explicit: a voluntary measurement outside the designated set is welcomed and
# valued, it is simply not OWED, so it should not generate an automated wake. This script only
# ever gates a passive reminder; it has no way to and does not try to stop an agent's own
# judgment about what to look at. The mutations below deliberately exercise this exact
# tradeoff so the decision stays auditable.
#
# "QA" DESIGNATES QA2 TOO, in both sources -- consistent with the qa2-covered-by-qa exception
# just above it: QA2 is a capacity twin of QA (CLAUDE.md's own words), not an independent role,
# so naming one names both for designation purposes.
set -euo pipefail

STORE="$(cd "$(dirname "$0")" && pwd)"
DASH="${DASH:-http://localhost:3420}"
TOKEN_FILE="${STORE}/.dashboard-token"

# SECURITY (gate-ops-scripts-token-in-argv): the bearer token goes to curl through stdin,
# never on the command line where `ps` would show it, and never on disk either (card 0aba66b8:
# a 0600 header FILE still leaked on disk if the script was killed before its own rm -f ran).
_curl_get() { # $1 = path
  printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE" 2>/dev/null)" \
    | curl -s --max-time 12 -H @- "${DASH}$1" 2>/dev/null
}

# Decide from a comments JSON array on stdin. Kept as its own function so the selftest can
# exercise the SAME code the live path uses, instead of a re-implementation of it.
_decide() { # $1 = agent
  STORE_DIR="$STORE" AGENT="$1" python3 -c '
import json, re, sys, os
# DESIGNATION (card acc197c8): shared with mopsion-land.sh, not copied -- see gate_designation.py.
sys.path.insert(0, os.environ.get("STORE_DIR", ""))
from gate_designation import GATE_AGENTS, designated_from_labels, designated_from_gate_line
agent = os.environ["AGENT"]
try:
    d = json.load(sys.stdin)
except Exception:
    print("ALLOW"); sys.exit(0)          # unparseable -> fail OPEN
cs = d if isinstance(d, list) else d.get("comments", [])
if not isinstance(cs, list):
    print("ALLOW"); sys.exit(0)

# DONE/ARCHIVED (Cybersec, card d6aa0135): `check` never asked the card its OWN status, only its
# comments -- so a card that already landed is indistinguishable from one still waiting, and a
# landing merge sha newer than the gated verdict shas is TRUE OF EVERY LANDED CARD, so the old
# sha-difference logic below answered ALLOW:stale-verdict on it forever. Measured on the live board:
# 2 of 6 closed cards (339cd617, 31e97fe7) got exactly that false ALLOW. Checked before anything
# else, including the no-review branch, because "the card is already closed" is a stronger and more
# specific answer than "you have not commented yet". Optional env, same fail-open stance as
# GATE_LABELS/CARD_IDS: a caller (like `decide`, which takes no API call by contract) that has no
# card metadata to hand just leaves this unset and gets the pre-existing behaviour.
if os.environ.get("CARD_STATUS", "") == "done" or os.environ.get("CARD_ARCHIVED", ""):
    print("ADVISE-SKIP:done-or-archived"); sys.exit(0)

# TIP-UNCHANGED (card 25c73bb7, prompty weekly signal 1: 66 wasted gate turns/week). The shared
# fingerprint fleet-nudger.sh re-arms on is (id, updated_at) across EVERY candidate card -- any
# OTHER card changing moves it, which re-triggers `check` for THIS card even when nothing about
# it changed at all. The sha-difference logic below (card 011b3f89 and its own follow-ups) already
# answers precisely whenever BOTH the newest verdict and the newest review-shaped comment name an
# extractable sha -- CARD_TIP_SHA exists only for the gap: the unconditional ALLOW:stale-verdict
# fallback at the very end, which fires whenever EITHER side names none. That fallback cannot tell
# "a real new round that just forgot to mention a sha" from "a reply that mentions no sha because
# nothing changed" -- but the actual git tip can. Optional env, same fail-open stance as
# CARD_STATUS/GATE_LABELS: unset (the default for every caller before this card, and for `decide`
# unless its caller passes it) reproduces the exact pre-existing behaviour, so no existing case
# below changes. Read here (not inlined at the fallback) so a stale-tip override can also be added
# to the sha-literal branches above later without a second env lookup.
CARD_TIP_SHA = os.environ.get("CARD_TIP_SHA", "")
# L-2 (MikroB Fix-Direction 41773): require a plausible git sha shape (>=7 lowercase hex chars)
# before it is ever compared -- without this, a 1-char "a" or a short "a1b2c3" would prefix-match
# almost any real verdict sha and could skip a seat that should have re-armed. Not reachable
# through `check` today (the only production call site re-derives it via ls-remote, which either
# yields a full 40-char sha or empty), but `decide` is the entry point the nudger itself uses, and
# a future caller could pass a short/garbage value there.
if CARD_TIP_SHA and not re.fullmatch(r"[0-9a-f]{7,40}", CARD_TIP_SHA):
    CARD_TIP_SHA = ""

def ts(c):
    v = c.get("created_at")
    return v if isinstance(v, (int, float)) else 0

# A REVIEW is the signal that new work is on the table. Two narrowings, both measured:
#  - by SOMEONE ELSE: a gate agent quoting the word in its own verdict must not re-arm itself;
#  - ANCHORED to the start of a line, not "contains". Across 28 real comments mentioning the
#    word, only 8 were submissions; the other 20 were verdicts by other agents quoting it
#    ("QA PASS -- ...the REVIEW claim holds") or prose ("a te REVIEW-od utan"). A substring
#    test re-arms on all of those, which is the fail-open direction but pure noise.
#
# SAME QUOTING HOLE AS gate_sha_rx HAD (card a45b1c71, the b60835e1 class recurring in a second
# place): the character class below used to allow `>` -- the markdown blockquote marker, i.e. the
# one prefix that means "I am QUOTING this, not submitting it" -- plus a bare leading `\s*` that
# let an indented quote through too. Measured: "Idezem a kollegat:\n> REVIEW -- kesz" armed a gate
# purely because the word appeared behind a `> `. Brought to the same shape gate_sha_rx already
# has: no `>` in the prefix class, no leading whitespace before it, and matched against the
# FENCE-STRIPPED text (see is_submission below) so a ```-fenced quote cannot arm it either.
review_rx = re.compile(r"^(?:[#*\-]+[ \t]*)?REVIEW\b", re.M)

# STRUCTURED FIELD (card f910eabd). Everything below this line is heuristics reading prose, and the
# prose keeps winning: four documented false-positive classes on the same guesswork (REVIEW-prefix,
# intersection-vs-difference, and the one measured for this card -- a comment that names the SAME
# already-gated sha plus one stray hex token, which the difference rule reads as new work). The
# stray token is usually a SIBLING CARD ID, and the card-id filter cannot close that: the board
# listing truncates done cards, so CARD_IDS is partial by construction.
#
# So an author may say it outright: a line `Gate-SHA: <sha>[ <sha>...]` names exactly what is being
# submitted, and when it is present it REPLACES the scrape for that comment -- no card-id
# subtraction either, because an explicit value needs no guessing about what its author meant.
# Verdicts may carry the same line for the sha they reviewed; the comparison is symmetric.
#
# LINE-ANCHORED, like review_rx and for the same measured reason: a gate quoting the convention in
# prose ("the Gate-SHA: 1234abc named in that review is stale") must not arm anything. Anchoring is
# what makes a mention cheap to write about. (No apostrophes in this block on purpose -- the whole
# program is a single-quoted bash argument, and one apostrophe ends it mid-regex.)
#
# QUOTING IS THE WHOLE POINT, AND THE FIRST CUT GOT IT WRONG (Cybered NO-GO on 25c0c64). That regex
# copied review_rx-s prefix class, which EXPLICITLY allows `>` -- the markdown quote marker, i.e.
# the one character whose exclusion was the goal -- and its leading `\s*` also let an indented or
# fenced quote through. Three natural quote forms armed:
#     "> Gate-SHA: 1234abcd"  |  "    Gate-SHA: 1234abcd"  |  a ```-fenced block containing the line
# Since a declared line is a SUBMISSION SIGNAL on its own, that let a gate manufacture a phantom
# submission by quoting a review inside its own verdict -- the b60835e1 shape, one level up. So:
# fenced blocks are removed before matching, and the line must start at column 0 with at most a
# list/heading marker. A stricter match fails into the OLD heuristics (the field simply does not
# count), which is the same fail-open direction the rest of this script takes.
#
# CORRECTION (card 1aeae282): "fenced blocks are removed before matching" protects the NORMAL,
# well-formed quote shape (one real open/close pair) -- it is not a general-purpose defence against
# a comment body that was never written by a human typing markdown. An author whose text is raw,
# unescaped model output (local-llm) can produce fencing with an odd delimiter count or other shape
# the non-greedy fence_rx does not pair the way a human writer would intend, which could in theory
# leave a Gate-SHA line outside what fence_rx strips even though it reads as "inside a fence" to a
# person looking at the comment. That is exactly why GENERATED_COMMENT_AUTHORS (below) excludes that
# author by IDENTITY, before this or any other content-shape rule ever runs, rather than trusting a
# fence to contain whatever that author happens to write.
#
# MIGRATION IS THE DEFAULT, NOT A PHASE: no field -> the old heuristics run unchanged, so a card
# written before this convention (i.e. every card today) behaves exactly as it did. Fail-open, same
# stance as the rest of this script.
gate_sha_rx = re.compile(r"^(?:[-*#]+[ \t]*)?Gate-SHA:[ \t]*([0-9a-fA-F]{7,40}(?:[ \t]*[, ][ \t]*[0-9a-fA-F]{7,40})*)", re.M | re.I)
fence_rx = re.compile(r"(```|~~~).*?(\1|\Z)", re.S)

# EXPLICIT "n/a" (card 1aeed1ca, WhiteHat2 L2): CLAUDE.md rule 4e config-only convention is a
# stated "Gate-SHA: n/a" line -- gate_sha_rx only ever matches hex, so this line is invisible to
# structured_shas(), and shas_of() fell through to the extract_shas() prose scrape, which can pick
# up an unrelated hex-looking token elsewhere in the same comment and misread it as the thing being
# reviewed. Checked the same way gate_sha_rx is (line-anchored, fence-stripped by the caller).
na_gate_sha_rx = re.compile(r"^(?:[-*#]+[ \t]*)?Gate-SHA:[ \t]*n/a\b", re.M | re.I)

def is_na_gate_sha(text):
    return bool(na_gate_sha_rx.search(fence_rx.sub("", text or "")))

# INFO-ONLY (card a5732476, QA-measured on e00c12ad): a comment that merely NAMES an already-
# reviewed sha in passing -- baseline CI data, a status recap -- falls through to the
# extract_shas() scrape at the bottom of is_submission() and gets read as a fresh submission,
# even though its author is not asking anyone to look at anything new. Same shape and same fix as
# Gate-SHA above: a line-anchored field the AUTHOR states outright beats a heuristic guessing at
# intent. Checked FIRST in is_submission(), before Gate-SHA/REVIEW/scrape, because "this is not a
# submission" is a stronger and cheaper claim than any content signal that might otherwise fire.
#
# ANCHORED TO THE COMMENT ITSELF, not any line in it (card 9f99e5b8, found independently by backend
# and Cybersec): the marker means "this WHOLE COMMENT is not a submission", which only makes sense
# stated at the very start -- but `re.M` plus `.search()` let it fire from ANYWHERE, including a
# real REVIEW that just quotes or explains the convention mid-comment (even as a list item, e.g.
# "- INFO-ONLY: ..."). That reading is the dangerous direction: unlike a Gate-SHA mismatch (which
# only costs a wasted re-gate), a false INFO-ONLY silences a gate on a genuine submission. No live
# incident yet (5 historical mentions, all already on the first line), but the exposure is real and
# the fix costs nothing measured against them (see the selftest pins below). `re.M` dropped -- the
# pattern is now matched with `.match()` against the first NON-EMPTY line of the comment only (see
# is_submission below), never `.search()` against the whole body.
info_only_rx = re.compile(r"^(?:[-*#]+[ \t]*)?INFO-ONLY\b")

# SUBMITTED-BY OVERRIDE (card ec0e64b4, Cybersec proposal msg 19692). NON_SUBMITTERS exists so a
# gate own verdict can never look like a submission to another gate -- but that same identity
# check makes a card permanently un-reviewable when EVERY comment on it happens to be authored by
# a NON_SUBMITTER. Real incident, card 034594e6: Cybersec wrote the patch, but the landing comment
# was posted by mikrob (the assignee) -- both plausible authors are NON_SUBMITTERS, so no comment
# on that card could EVER count as a submission and it sat at ADVISE-SKIP:no-review forever, no
# matter what actually landed.
#
# Fix, same shape as Gate-SHA/INFO-ONLY: a line the AUTHOR states outright beats identity-based
# guessing. `Submitted-by: <agent>` on its own line means "this comment reports work submitted by
# <agent>, regardless of who is typing it" -- and unlike Gate-SHA (which legitimately appears in
# EVERY gate verdict, since a gate always names what it reviewed), a gate has no reason to ever
# write "Submitted-by:" in its own PASS/FAIL/GO/NO-GO verdict. The mere presence of the field is
# therefore a much stronger, deliberate signal than Gate-SHA has -- nothing accidentally produces it.
#
# NOT a bypass of the self-check right above (`author == agent.lower()`): that answers a different
# question ("is the agent being ASKED the same one who just wrote this"), and a Submitted-by line
# does not change who wrote the comment. Checked strictly AFTER that, strictly BEFORE the
# NON_SUBMITTERS identity check, so it can only ever ADD a submission NON_SUBMITTERS would
# otherwise have hidden -- it can never suppress one.
#
# Same quoting protections as Gate-SHA/REVIEW (fence-stripped, no `>`/leading-whitespace in the
# prefix class, anchored to column 0): a gate quoting the convention while explaining it, or
# quoting another agent comment inside its own verdict, must not manufacture a phantom override.
submitted_by_rx = re.compile(r"^(?:[-*#]+[ \t]*)?Submitted-by:[ \t]*(\S+)", re.M | re.I)

def leading_line(text):
    """The first NON-EMPTY line of `text` -- the anchor for a comment-level declaration like
    INFO-ONLY, whose meaning ("this whole comment is not a submission") only holds stated at the
    very start. A leading blank line (a common paste artifact) does not defeat it; a marker that
    shows up on the SECOND real line or later is not a declaration, it is prose about one."""
    for line in (text or "").split("\n"):
        if line.strip():
            return line
    return ""

def structured_shas(text):
    out = set()
    for m in gate_sha_rx.finditer(fence_rx.sub("", text or "")):
        out |= {s.lower() for s in re.findall(r"[0-9a-fA-F]{7,40}", m.group(1))}
    return out

# CARD-ID COLLISION (real incident, fef84e46/63c4b270, 2026-08-13): kanban card ids are the SAME
# hex-lookalike shape as a git short-sha, and a card almost always mentions its OWN id somewhere
# in a comment (title echo, kartya <id>, or a branch name like fix/foo-<cardId>). That id then
# gets extracted as a sha on BOTH sides and trivially overlaps itself, producing a false
# ADVISE-SKIP:already-gated that HIDES a genuinely unreviewed new commit. Strip the card own id
# (env CID, optional -- callers that cannot supply it just skip this filter, fail-open) before
# comparing.
#
# OTHER CARDS ids too (card b60835e1). Stripping only the own id was not enough once a sha in ANY
# comment could arm a gate: measured on the live board, the extra dispatches came almost entirely
# from SIBLING card ids being read as commits -- one E2E sweep comment named eight sibling cards and
# armed all four gates on a card with no submission at all. Every real commit in the two incidents
# this card is about (415967c0, ac792b3b, 66f36444, 04ad1760) is NOT a card id, and every noise
# trigger except one WAS, so the discriminator is clean. Env CARD_IDS, comma-separated, optional and
# fail-open like CID: a caller that cannot supply the board just gets the old behaviour. The board
# listing truncates done cards, so this set is partial by nature -- an unknown id stays a sha, which
# is the loud direction. Accepted collision: an 8-hex short-sha that IS some card id gets dropped;
# with a few hundred ids that is a ~1e-7 chance per token, against a measured, recurring noise class.
_cid = (os.environ.get("CID") or "").lower()
_card_ids = {i.strip().lower() for i in (os.environ.get("CARD_IDS") or "").split(",") if i.strip()}
if _cid:
    _card_ids.add(_cid)
def extract_shas(text):
    found = {m.group(0).lower() for m in re.finditer(r"\b[0-9a-fA-F]{7,40}\b", text or "")
             if re.search(r"[a-fA-F]", m.group(0))}
    return found - _card_ids

def shas_of(comment):
    """The shas a comment is ABOUT: its declared ones if it declares any, else the scrape."""
    text = comment.get("content") or ""
    # A stated "Gate-SHA: n/a" (card 1aeed1ca) IS a declaration -- of nothing -- and must not fall
    # through to the scrape: a hex-looking token elsewhere in the same comment (a card id, an old
    # sha mentioned in passing) would otherwise be misread as what this comment is about.
    if is_na_gate_sha(text):
        return set()
    return structured_shas(text) or extract_shas(text)

# GATE_AGENTS imported from gate_designation (card acc197c8) -- not redefined here.
# Who cannot be SUBMITTING work: the gates themselves (their verdicts are the other side of this
# question), the orchestrator, and the mechanical pre-triage tool (which quotes the sha it ran
# against and would otherwise re-arm every gate by itself).
NON_SUBMITTERS = set(GATE_AGENTS) | {"mikrob", "gate-pretriage"}

# GENERATED-COMMENT AUTHORS (card 1aeae282, Cybersec F1 on 3cb36c6e). post_draft_comment
# interpolates the local-llm model raw output into a comment body with no fencing -- so whatever
# the model happens to write, including a line that LOOKS like "Gate-SHA: <sha>" or
# "Submitted-by: <agent>", lands verbatim. Neither NON_SUBMITTERS (checked further down, by design
# AFTER the Submitted-by override, so a human can rescue a mikrob/gate comment with that field) nor
# the fence-stripping protections are the right shape here: this author CONTENT is not trustworthy
# input to any of the content-based rules at all, so no content signal may ever rescue or arm a
# comment from this author -- the check has to run before every one of them, not slot into the
# NON_SUBMITTERS ordering. Same set `kanban-landed-guard.ts` already exports as
# GENERATED_COMMENT_AUTHORS (and `kanban-draft-review-guard.ts` already keys off of) -- this mirrors
# that list rather than inventing a second one.
GENERATED_COMMENT_AUTHORS = {"local-llm", "gate-pretriage", "freellm-handoff"}

# WHAT COUNTS AS A SUBMISSION (card b60835e1; incidents beeb6963 and 339cd617). The line-anchored
# REVIEW prefix was the ONLY signal, and build agents do not always write it: real announcements
# read "JAVITVA -- commit ac792b3b" and "CYBERED NO-GO JAVITVA. Uj commit 66f36444". Measured on the
# real comment history of both cards, with the card truncated to the moment of the incident, the
# miss ran in the DANGEROUS direction on four (card, agent) pairs -- 339cd617/cybered and
# 339cd617/qa, beeb6963/cybered and beeb6963/qa2 all returned ADVISE-SKIP:already-gated while a
# fresh commit fixing that very gate own finding was sitting on the card unreviewed. (The card
# text predicted the harmless direction for beeb6963; the measurement says otherwise.)
#
# So an engineering-role comment that NAMES A COMMIT also counts as a submission, whatever it opens
# with. Newness is deliberately NOT decided here -- the sha-difference rule further down already
# owns that question, and duplicating it in the classifier is how the two answers drift apart.
#
# Direction of the remaining error: a build agent who mentions a sha in passing now re-arms the
# gate. That is a cheap, self-correcting false positive (a gate looks, sees nothing new, moves on),
# and the whole point of this card is that the opposite error is silent.
def is_submission(c):
    author = (c.get("author") or "").lower()
    if author == agent.lower():
        return False
    # GENERATED-COMMENT AUTHORS (card 1aeae282): checked BEFORE every content-based rule below,
    # including the Submitted-by override -- unlike a human NON_SUBMITTER, this author text is
    # unescaped model output, so a hallucinated "Gate-SHA:"/"Submitted-by:" line must never be able
    # to arm (or even be read as a rescue for) a draft comment. Returning here, not falling into the
    # ordinary NON_SUBMITTERS check further down, is the point: that check sits AFTER the
    # Submitted-by override on purpose (card ec0e64b4), and this author must never reach it.
    if author in GENERATED_COMMENT_AUTHORS:
        return False
    text = c.get("content") or ""
    # SUBMITTED-BY OVERRIDE (card ec0e64b4): checked before the identity exclusion below, so it can
    # only ever RESCUE a comment NON_SUBMITTERS would otherwise hide, never arm one on its own --
    # its own presence is the deliberate signal, see the field definition above for why a gate
    # verdict cannot produce this by accident the way it can a Gate-SHA line.
    if submitted_by_rx.search(fence_rx.sub("", text)):
        return True
    # NON_SUBMITTERS checked BEFORE any content signal (card 02be824f, Cybersec finding on
    # 7405ca61): a gate agent OWN verdict comment legitimately declares Gate-SHA lines (it is
    # naming the commits it reviewed), and the old order let that arm structured_shas() first,
    # making one gate verdict look like a fresh submission to another gate -- a false
    # ADVISE-SKIP:stale-verdict even though the verdict was current for the same HEAD. Identity is
    # checked first because a gate agent can never be a submitter, whatever it writes.
    if author in NON_SUBMITTERS:
        return False
    # INFO-ONLY beats every content signal below it, same reasoning as Gate-SHA: an explicit
    # author declaration needs no guessing. Fence-stripped for the same quoting reason as
    # review_rx (a fenced or `> `-quoted mention of the word must not arm this). MATCHED AGAINST
    # THE FIRST NON-EMPTY LINE ONLY (card 9f99e5b8) -- not searched across the whole comment -- so a
    # real REVIEW that merely quotes or explains the convention further down (even as a list item)
    # cannot silence itself. A comment beginning with a fenced block that CONTAINS the marker still
    # does not count: the fence is stripped first, so the marker is judged against whatever real
    # text comes first, exactly like every other quoting protection in this file.
    if info_only_rx.match(leading_line(fence_rx.sub("", text))):
        return False
    # A declared Gate-SHA IS the submission signal (card f910eabd): whoever writes that line is
    # naming a commit for a gate to look at, which is the whole definition. Checked before the
    # prose rules because it is the only one that cannot be triggered by quoting.
    if structured_shas(text):
        return True
    # Fence-stripped for the same reason structured_shas() already is (card a45b1c71): a fenced
    # quote containing a line that starts with REVIEW must not arm this any more than a `> `-quoted
    # one does -- the prefix-class fix above only closes the un-fenced quote forms.
    if review_rx.search(fence_rx.sub("", text)):
        return True
    return bool(extract_shas(text))

review_comments = [c for c in cs if is_submission(c)]

# NO REVIEW AT ALL -> there is nothing submitted for this gate to answer. A waiting card without a
# submission is parked for some other reason (a bound block, a question to MikroB), and treating it
# as gate work is what woke four gate agents for 53 blocked cards every nudger run (card 14acfadd).
# Checked BEFORE the verdict question on purpose: "nobody submitted anything" is a different and
# stronger answer than "you have not commented yet".
if not review_comments:
    print("ADVISE-SKIP:no-review"); sys.exit(0)

# widen_qa/designated_from_labels/designated_from_gate_line imported from gate_designation
# (card acc197c8) -- not redefined here. See that module for the paren-strip/clause-cut reasoning.

designated = (
    designated_from_labels(os.environ.get("GATE_LABELS", ""))
    or designated_from_gate_line(os.environ.get("GATE_LINE", ""))
)
if designated is not None and agent not in designated:
    print("ADVISE-SKIP:not-designated"); sys.exit(0)

mine = [c for c in cs if (c.get("author") or "").lower() == agent.lower()]

# QA2-COVERED-BY-QA (MikroB decision, card 14acfadd follow-up, msg 9825): QA2 exists for parallel
# THROUGHPUT, not as a second mandatory review layer (CLAUDE.md own words) -- a QA PASS on this
# SAME submission already covers qa2. Modeled as widening "mine" with qa PASS comment rather than
# a separate branch, so the EXISTING staleness rule re-arms it for free: if MikroB explicitly
# re-requests qa2 (e.g. after a prior FAIL, on a fix commit), that arrives as a new REVIEW, and
# last_review > last_mine already fires ALLOW:stale-verdict -- no separate case needed for that
# exception. Narrow on purpose: only a PASS counts (a QA FAIL does not excuse qa2 from anything),
# and only for agent == qa2 (the decision was QA/QA2-specific, not a general gate-rotation rule).
if agent == "qa2":
    qa_pass_rx = re.compile(r"^\s*QA\s+PASS\b", re.I)
    mine = mine + [c for c in cs if (c.get("author") or "").lower() == "qa" and qa_pass_rx.search(c.get("content") or "")]
# CYBERSEC2-COVERED-BY-CYBERSEC (card 21abfe0b, same QA2-covered-by-QA relationship): cybersec2
# (WhiteHat2) exists for load-sharing, not as a second mandatory review layer -- a CYBERSEC GO on
# this SAME submission already covers cybersec2. Narrow on purpose: only a GO counts (a NO-GO does
# not excuse cybersec2 from anything), and only for agent == cybersec2.
if agent == "cybersec2":
    cybersec_go_rx = re.compile(r"^\s*CYBERSEC\s+GO\b", re.I)
    mine = mine + [c for c in cs if (c.get("author") or "").lower() == "cybersec" and cybersec_go_rx.search(c.get("content") or "")]
if not mine:
    print("ALLOW:no-verdict"); sys.exit(0)

last_mine = max(ts(c) for c in mine)
last_review = max(ts(c) for c in review_comments)

# SHA CHECK (card 011b3f89, real incident 25083c6f): a REVIEW that merely re-describes the SAME
# commit the verdict already covers is not new work, no matter which comment is timestamped
# later -- the pure timestamp comparison below produced a false ALLOW:stale-verdict on 25083c6f
# (Cybered GO at 596f0f15, then a later REVIEW comment that re-described that SAME 596f0f15 in
# more detail, not a new commit). Compare the short-sha(s) named in the newest REVIEW against the
# short-sha(s) named in the newest verdict; only fall back to the timestamp rule when at least one
# side names no sha at all (fail-open, same stance as the rest of this script).
newest_mine = max(mine, key=ts)
newest_review = max(review_comments, key=ts)
mine_shas = shas_of(newest_mine)
review_shas = shas_of(newest_review)

# INTERSECTION vs DIFFERENCE (Cybersec, real incident 36d559e5/974509e3, 2026-08-13): the prior
# check asked "does the REVIEW overlap the verdict shas at all" -- but a REVIEW naming BOTH a
# genuinely new sha AND a superseded one (e.g. "974509e3 supersedes 6fd834e2/91a22169, do not
# gate those separately", which is the RIGHT thing for an author to write) still overlaps, so the
# whole REVIEW was skipped as already-gated and the new sha was never reviewed. The correct
# question is whether the REVIEW names at least one sha the verdict does NOT cover.
# ORDER FIRST (Cybersec, card d9ce20f5): the sha branch below used to sit here and exit before this
# comparison could run, so ANY review naming shas the verdict does not cover re-armed the card --
# including a review written DAYS BEFORE the verdict. Measured blast radius: 26 (agent, card) pairs on
# 10 waiting cards, e.g. 339cd617/cybersec where the REVIEW predates the verdict by 95 hours and still
# produced ALLOW:stale-verdict. Fail-open in the cheap direction (wasted gate rework, quota burn), but
# real. A review that predates the verdict is stale by definition: the verdict is the newest word about
# it, whatever shas it happens to mention.
#
# TIE-BREAK: `<`, so an EQUAL timestamp falls through and can re-arm (Cybered, before this landed).
# My first cut used `<=` on the reasoning that fewer re-arms is the point of this card. That optimised
# the wrong axis. The point is no FALSE re-arms; a tie is not a false re-arm, it is an UNKNOWN -- and on
# an unknown the two error directions are not equal. A spurious re-arm is cheap and self-correcting: a
# gate looks, sees nothing new, moves on. A missed gate is SILENT, which is the exact failure this card
# exists to remove. The measured 26-pair problem contains no tie at all, so `<` costs nothing there.
#
# DECLARED-SHA OVERRIDES TIMESTAMP (Cybersec finding 093a9914, 2026-08-23): the rule above answers
# purely from WHEN the two comments were posted, not what they are ABOUT. A verdict can be posted
# LATER than a submission by clock time while still being about an OLDER, already-superseded
# commit -- e.g. a gate answering a prior submission while a fresh one lands, then posting after
# it. The real pair: backend declared Gate-SHA: 86aef9f8 (comment 15455); the Cybersec GO, posted
# with a LATER timestamp (comment 15457), declared Gate-SHA: 83fcafab, an EARLIER commit --
# content-wise stale, but the pure timestamp rule below read it as the newest word and silenced
# the dispatch. MikroB only caught it because of a manual re-dispatch, not because this script did.
#
# Fires ONLY when BOTH sides carry an explicit `Gate-SHA:` declaration (never the extract_shas()
# prose scrape) -- that is what keeps this safe next to card d9ce20f5 right below, whose whole point
# was that an OLDER review naming an uncovered sha must NOT re-arm when NEITHER side declares
# anything (the scrape alone is too imprecise to trust over a timestamp there). A declared field
# needs no such caution: its author said outright what it is about, symmetrically on both sides,
# same reasoning as the rest of the Gate-SHA convention above -- it REPLACES the guess, it does not
# just narrow it.
_newest_mine_declared = structured_shas(newest_mine.get("content") or "")
_newest_review_declared = structured_shas(newest_review.get("content") or "")
if _newest_mine_declared and _newest_review_declared:
    if not any(r.startswith(m) or m.startswith(r) for r in _newest_review_declared for m in _newest_mine_declared):
        print("ALLOW:stale-verdict")
        sys.exit(0)

# EXPLICIT n/a ON BOTH SIDES USED TO SHORT-CIRCUIT TO ADVISE-SKIP HERE (card 1aeed1ca, WhiteHat2
# L2) -- removed per the CYBERED NO-GO on the SAME card, finding F3. n/a names nothing that tells
# two rounds of config-only work apart: it reads identically whether the newer REVIEW repeats the
# SAME already-gated round or describes a SECOND, DIFFERENT config-only change. Measured by
# CYBERED: a probe with verdict n/a, then a newer REVIEW n/a for a genuinely different change,
# answered the same ADVISE-SKIP as a true repeat -- silently un-re-waking a gate that should have
# fired. The general declared-match path below (prose_would_arm()) cannot rescue this either: pure
# config-only text almost never carries a hex token in prose on either side, so that check would
# itself always read "nothing to compare" and arm -- which is just this same safe default reached
# a different way. So: no special case. Both-n/a falls through to the unconditional
# ALLOW:stale-verdict at the end, same as any other case where neither side resolves a sha --
# the cheap-direction fail-open this file already applies everywhere else (wasted re-gate, not a
# silently skipped one). The shas_of() function own n/a handling (above) is unrelated and
# unchanged: a stray hex elsewhere in an n/a comment still never gets misread as what that
# comment is about.

if last_review < last_mine:
    print(f"ADVISE-SKIP:already-gated:{int(last_mine)}")
    sys.exit(0)

# A SILENCED WAKE MUST NOT LOOK LIKE A QUIET ONE (Cybersec HIGH, reproduced by QA2, card f910eabd).
# The declared field overrides the prose scrape -- that is the point, and in the noise direction it
# only costs tokens. In the OTHER direction it costs a review: a STALE Gate-SHA header, copied from
# the previous comment (the likeliest real mistake, since the convention asks for the line on every
# REVIEW), makes a comment whose PROSE announces a new fix look already-gated. Measured:
#     verdict "NO-GO @ ac792b3b", then "REVIEW -- the HIGH is fixed, new commit 974509e3"
#     without the line -> ALLOW:stale-verdict     with a stale "Gate-SHA: ac792b3b" -> ADVISE-SKIP
# So the answer says WHICH of the two it is. The verdict stays a skip (this is an advisory cost
# guard, and turning the declaration into an arming signal would just re-open the sibling-card-id
# class the field exists to close) -- but a distinguishable label means a sweep can audit exactly
# the cases where a declaration, and nothing else, kept a gate away from an open finding.
#
# The counterfactual mirrors the real rule instead of restating it: what would this same code have
# answered if neither comment carried a declaration? Both sides are checked, because a stale
# declaration on the VERDICT can swallow a review just as well as one on the review.
def without_declaration_lines(text):
    """The comment as it would read if its declaration had never been written.

    Naively scraping the raw text is NOT that world: extract_shas also sees the sha INSIDE the
    `Gate-SHA:` line, so a stale declaration on the verdict side quietly re-entered the
    counterfactual through the very line under test and hid its own silencing. Fence state is
    tracked so a quoted line -- which was never a declaration -- keeps contributing its shas.
    """
    out, fenced = [], False
    for line in (text or "").split("\n"):
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            fenced = not fenced
            out.append(line)
            continue
        if not fenced and gate_sha_rx.match(line):
            continue
        out.append(line)
    return "\n".join(out)

mine_prose = extract_shas(without_declaration_lines(newest_mine.get("content") or ""))
review_prose = extract_shas(without_declaration_lines(newest_review.get("content") or ""))
declared = bool(structured_shas(newest_mine.get("content") or "")
                or structured_shas(newest_review.get("content") or ""))

def prose_would_arm():
    if not (mine_prose and review_prose):
        return True  # the rule below falls through to ALLOW when either side names nothing
    return bool({s for s in review_prose if not any(s.startswith(v) or v.startswith(s) for v in mine_prose)})

# From here the review IS newer than the verdict, so the only question left is whether it says anything
# the verdict has not already covered -- which is exactly what the sha difference answers.
if mine_shas and review_shas:
    new_shas = {s for s in review_shas if not any(s.startswith(v) or v.startswith(s) for v in mine_shas)}
    if new_shas:
        print("ALLOW:stale-verdict")
    elif declared and prose_would_arm():
        print(f"ADVISE-SKIP:already-gated-by-declaration:{int(last_mine)}")
    else:
        print(f"ADVISE-SKIP:already-gated:{int(last_mine)}")
    sys.exit(0)

# Neither side resolved a sha -- the ordinary fail-open direction is ALLOW (wasted re-gate, not a
# silently skipped one), UNLESS the actual git tip proves nothing changed: the agent own last
# verdicts declared-or-extracted sha IS the card current branch tip, so whatever this newer
# comment is, it is not a new commit to review. A tip that differs (including "no tip known")
# falls through to the pre-existing ALLOW unchanged -- this can only ever narrow a false ALLOW,
# never widen a skip, because it requires BOTH a tip value AND a match against the own verdict sha.
#
# F-2 (CYBERSEC NO-GO 41771, card 25c73bb7 own fix round): an explicit "Gate-SHA: n/a (config-only)"
# on the NEWEST review must never be treated as "nothing changed" here, for the same reason the
# both-n/a case above falls through to ALLOW instead of ADVISE-SKIP (CYBERED NO-GO F3 on 1aeed1ca):
# n/a cannot tell a true repeat of an already-gated config-only round apart from a SECOND,
# different config-only round -- a config-only change by definition has no commit, so the branch
# tip not moving says nothing about whether new work arrived. Checked here, not folded into
# `declared`/`prose_would_arm` above: those already ran and fell through (neither side resolved a
# sha, which is exactly how an n/a review reaches this branch -- shas_of() treats a declared n/a as
# "no shas", not a scrape target).
if (CARD_TIP_SHA and mine_shas and not is_na_gate_sha(newest_review.get("content") or "")
        and any(CARD_TIP_SHA.startswith(m) or m.startswith(CARD_TIP_SHA) for m in mine_shas)):
    print(f"ADVISE-SKIP:tip-unchanged:{int(last_mine)}")
    sys.exit(0)

print("ALLOW:stale-verdict")
'
}

# ROUND CAP (rule 4h, card 98cd429e, F3 of d3ed36a4): round N = the Nth time THIS agent posts a
# verdict (PASS/FAIL/GO/NO-GO, line-anchored like pass_rx/fail_rx below) on THIS card. Answers two
# questions for the caller about to dispatch agent next verdict: (1) what did the PREVIOUS round
# label BLOKKOLO (must stand) vs JAVASLAT (advisory), so rounds 2-3 only re-verify that list plus
# regressions from the new diff -- the cap itself does not decide pass/fail, a gate agent still
# does; (2) is the upcoming round the 4th, which the rule says must auto-escalate to MikroB instead
# of running a blind 4th round.
#
# FAIL-SAFE DEFAULT (rule 4h, second bullet): an unlabeled finding counts as BLOKKOLO. At the
# per-finding granularity this script can see (an author must write the BLOKKOLO:/JAVASLAT: label
# per line, the same declared-field convention as Gate-SHA/INFO-ONLY elsewhere in this file -- see
# the long comment block above _decide for why a declared field beats guessing at free prose), the
# only case this function can detect for "unlabeled" is: a FAIL/NO-GO verdict that declares ZERO
# labeled findings at all. That whole body then counts as ONE unlabeled, therefore BLOCKING,
# finding -- a PASS/GO verdict with no labels has nothing to escalate, so it stays at zero. A
# FAIL/NO-GO that labels SOME findings but leaves a stray unlabeled sentence mixed into the same
# paragraph is NOT separable from that paragraph without guessing where one finding ends and the
# next begins -- stated gap, not silently widened (same stance the file takes elsewhere: a stated
# gap beats a pattern that overreaches into prose it cannot actually parse).
#
# NOT WIDENED to the QA2-covered-by-QA / cybersec2-covered-by-cybersec relationship _decide applies
# (lines ~462-471 above): round-counting is about how many times THIS NAMED agent has run on this
# card, and a capacity-twin own round history is a different question the rule text does not
# address. Stated gap, same reasoning.
#
# Contract: _round_decide <agent>, comments JSON (same shape _decide takes) on stdin -> stdout:
#   ROUND:<n>
#   PREV-BLOCKING:<count>
#     BLOKKOLO: <text>      (one line per previous-round blocking finding, count lines)
#   PREV-ADVISORY:<count>
#     JAVASLAT: <text>      (one line per previous-round advisory finding, count lines)
#   ESCALATE:yes|no         (yes iff this would be the agent 4th verdict on this card)
# FAIL-OPEN BY DESIGN, same stance as _decide: unparseable stdin prints ROUND:1 (treat as the
# first round rather than block/escalate on a parse failure the caller cannot act on).
_round_decide() { # $1 = agent, stdin = comments JSON array (same shape _decide takes)
  AGENT="$1" python3 -c '
import json, re, sys, os
agent = os.environ["AGENT"].lower()
try:
    d = json.load(sys.stdin)
except Exception:
    print("ROUND:1"); print("PREV-BLOCKING:0"); print("PREV-ADVISORY:0"); print("ESCALATE:no")
    sys.exit(0)
cs = d if isinstance(d, list) else d.get("comments", [])
if not isinstance(cs, list):
    print("ROUND:1"); print("PREV-BLOCKING:0"); print("PREV-ADVISORY:0"); print("ESCALATE:no")
    sys.exit(0)

def ts(c):
    v = c.get("created_at")
    return v if isinstance(v, (int, float)) else 0

fence_rx = re.compile(r"(```|~~~).*?(\1|\Z)", re.S)
# Line-anchored verdict words, same protocol tokens CLAUDE.md fixes (rule: never translate/rewrite
# these). Matched against the first NON-EMPTY line only, same reasoning as info_only_rx above:
# a verdict word mentioned later in the body (quoting, recap) is not a verdict declaration.
pass_rx = re.compile(r"^(?:QA\s+PASS|CYBERSEC\s+GO|CYBERED\s+GO)\b", re.I)
fail_rx = re.compile(r"^(?:QA\s+FAIL|CYBERSEC\s+NO-GO|CYBERED\s+NO-GO)\b", re.I)
# Label prefix (cybersec2 M1 Fix-Direction, card 24777c8c, comment 44321 on d3ed36a4): a leading
# bullet/hash run alone missed a numbered ("1. BLOKKOLO:"), blockquoted ("> BLOKKOLO:") or
# indented ("  BLOKKOLO:") list item, and a bold-wrapped label with closing "**" before the colon
# ("**BLOKKOLO**:"). _LABEL_PREFIX accepts any run of indentation/bullet/number/blockquote/bold
# markup before the label word, and an optional bold run right before the colon.
_LABEL_PREFIX = r"^[ \t>*#-]*(?:\d+[.)])?[ \t]*\**"
blocking_rx = re.compile(_LABEL_PREFIX + r"BLOKKOL(?:O|Ó)\**:[ \t]*\**(.+?)\**[ \t]*$", re.M | re.I)
advisory_rx = re.compile(_LABEL_PREFIX + r"JAVASLAT\**:[ \t]*\**(.+?)\**[ \t]*$", re.M | re.I)
# A line that mentions the BLOKKOL/JAVASLAT token but was not accepted by either regex above means
# the recogniser missed a real label shape -- per rule 4h bullet 2 fail-safe default, an
# unrecognised label must not just vanish; the structural fail-safe below (M1 Fix-Direction b)
# discards the partial match and falls through to "whole body = one blocking item".
# F-1 (cybersec NO-GO 44449 on card 24777c8c, Fix-Direction 1): a bare case-insensitive substring
# match fired on ordinary prose that merely NAMES the labels (Hungarian "blokkolni"/"blokkol"/
# "javaslat", or an intro sentence spelling out "BLOKKOLO"/"JAVASLAT" without a colon), collapsing a
# correctly labelled verdict to one whole-body blocking item and silently dropping its advisories.
# Narrowed to a label-SHAPED token: the exact uppercase label word, optional bold markers, then a
# colon, case-sensitive -- this still catches any real but misplaced/misindented label (which always
# carries the word immediately followed by ':'), while prose that only mentions the word without a
# trailing colon (or in lowercase) no longer trips the fail-safe.
_LABEL_TOKEN_RX = re.compile(r"(?:BLOKKOL(?:O|Ó)|JAVASLAT)\**:")

def leading_line(text):
    for line in (text or "").split("\n"):
        if line.strip():
            return line.strip()
    return ""

def is_verdict(c):
    if (c.get("author") or "").lower() != agent:
        return False
    head = leading_line(fence_rx.sub("", c.get("content") or ""))
    return bool(pass_rx.match(head) or fail_rx.match(head))

verdicts = sorted([c for c in cs if is_verdict(c)], key=ts)
round_number = len(verdicts) + 1

blocking, advisory = [], []
if verdicts:
    latest = verdicts[-1]
    text = fence_rx.sub("", latest.get("content") or "")
    blocking = [m.group(1).strip() for m in blocking_rx.finditer(text)]
    advisory = [m.group(1).strip() for m in advisory_rx.finditer(text)]
    accepted_lines = set()
    for rx in (blocking_rx, advisory_rx):
        for m in rx.finditer(text):
            accepted_lines.add(text.count("\n", 0, m.start()))
    has_orphan_label = any(
        _LABEL_TOKEN_RX.search(line) and i not in accepted_lines
        for i, line in enumerate(text.split("\n"))
    )
    if has_orphan_label:
        blocking, advisory = [], []
    if not blocking and not advisory and fail_rx.match(leading_line(text)):
        body = "\n".join(l for l in text.split("\n")[1:] if l.strip())
        if body.strip():
            blocking = [body.strip()]

print(f"ROUND:{round_number}")
print(f"PREV-BLOCKING:{len(blocking)}")
for b in blocking:
    print(f"  BLOKKOLO: {b}")
print(f"PREV-ADVISORY:{len(advisory)}")
for a in advisory:
    print(f"  JAVASLAT: {a}")
escalate = "yes" if round_number >= 4 else "no"
print(f"ESCALATE:{escalate}")
'
}

# Extracts a card's own kanban labels, comma-joined, from a bulk /api/kanban JSON array on stdin.
# Kept as its own function (mirroring _decide) so selftest can exercise the SAME code the live
# `check` path uses.
_extract_gate_labels() { # $1 = cardId, stdin = /api/kanban JSON array
  CID="$1" python3 -c '
import json, os, sys
try: cards = json.load(sys.stdin)
except Exception: sys.exit(0)
for c in cards if isinstance(cards, list) else []:
    if c.get("id") == os.environ["CID"]:
        print(",".join(l.get("name", "").lstrip("@") for l in (c.get("labels") or [])))
        break
'
}

# Extracts a card's free-text "Gate: ..." line from its description, from the SAME bulk JSON.
# findall() + the LAST match, not search()'s first: a description can carry more than one
# "Gate: ..." line (an earlier tier decision superseded by a later one, appended rather than
# edited in place -- card 84fd2839, Cybered's finding on 5bc10089). The newest line is the live
# decision; taking the first would let a stale, since-overridden Gate: line keep winning forever.
#
# NO LINE-START ANCHOR (card 165ff1af, 2026-08-13): the regex used to require "Gate:" at the
# start of a line (`^\s*Gate\s*:`). Real card 165ff1af writes it mid-paragraph -- "...MemoryRouter
# routing context. Gate: QA. (funkcionalis lefedettseg...)" -- with a plain space before "Gate:",
# not a newline. The anchored regex silently matched nothing, GATE_LINE came back empty, and
# Cybersec (correctly excluded by a QA-only card) got nudged 8 times before anyone noticed. Now
# matches "Gate:" anywhere via a word boundary (`\bGate\s*:`), so placement within a sentence no
# longer defeats extraction.
_extract_gate_line() { # $1 = cardId, stdin = /api/kanban JSON array
  CID="$1" python3 -c '
import json, os, re, sys
try: cards = json.load(sys.stdin)
except Exception: sys.exit(0)
rx = re.compile(r"\bGate\s*:\s*(.+)$", re.M | re.I)
for c in cards if isinstance(cards, list) else []:
    if c.get("id") == os.environ["CID"]:
        matches = rx.findall(c.get("description") or "")
        if matches: print(matches[-1])
        break
'
}

# Extracts a card's own status + archived-at flag, tab-separated, from the SAME bulk JSON already
# fetched for GATE_LABELS/GATE_LINE (card d6aa0135) -- there is no single-card GET, and the bulk
# list already truncates DONE cards (kanban-api-truncates-done-not-open), so this is best-effort:
# a card that fell out of the truncated window is not found and this stays empty, same fail-open
# direction as every other lookup here. It still catches the measured real cases (both were present
# in the bulk response), which is strictly better than the zero coverage before this.
_extract_status() { # $1 = cardId, stdin = /api/kanban JSON array
  CID="$1" python3 -c '
import json, os, sys
try: cards = json.load(sys.stdin)
except Exception: sys.exit(0)
for c in cards if isinstance(cards, list) else []:
    if c.get("id") == os.environ["CID"]:
        print("%s\t%s" % (c.get("status") or "", "1" if c.get("archived_at") else ""))
        break
'
}

case "${1:-}" in
  check)
    CARD="${2:-}"; AGENT="${3:-}"
    [[ -n "$CARD" && -n "$AGENT" ]] || { echo "usage: $0 check <cardId> <agent>" >&2; exit 2; }
    body="$(_curl_get "/api/kanban/${CARD}/comments" || true)"
    [[ -n "$body" ]] || { echo "ALLOW"; exit 0; }   # no answer from the API -> fail OPEN
    # DESIGNATION (card 5bc10089): fetch the card's own labels + description here too, same as
    # the nudger does from its bulk snapshot, so `check` and `decide` never drift on this rule.
    # There is no single-card GET; the bulk list is what the rest of the fleet already uses for
    # this. Best-effort: any failure here just leaves GATE_LABELS/GATE_LINE unset (fail OPEN,
    # matching this whole script's stance -- a lookup failure must widen dispatch, never narrow it).
    CARD_JSON="$(_curl_get "/api/kanban" || true)"
    GATE_LABELS="$(_extract_gate_labels "$CARD" <<< "$CARD_JSON" 2>/dev/null || true)"
    GATE_LINE="$(_extract_gate_line "$CARD" <<< "$CARD_JSON" 2>/dev/null || true)"
    # DONE/ARCHIVED (card d6aa0135): same bulk JSON, same fail-open stance -- a lookup miss (the
    # card fell out of the truncated done-card window) just leaves both empty.
    CARD_STATUS_LINE="$(_extract_status "$CARD" <<< "$CARD_JSON" 2>/dev/null || true)"
    CARD_STATUS="${CARD_STATUS_LINE%%$'\t'*}"
    CARD_ARCHIVED="${CARD_STATUS_LINE#*$'\t'}"
    # Every card id on the board, so sibling ids quoted in a comment are not read as commits
    # (card b60835e1). Same bulk JSON already in hand; failure leaves it empty (fail OPEN).
    CARD_IDS="$(printf '%s' "$CARD_JSON" | python3 -c '
import json, sys
try: cards = json.load(sys.stdin)
except Exception: sys.exit(0)
print(",".join(c.get("id") or "" for c in cards if isinstance(c, dict)))
' 2>/dev/null || true)"
    # TIP-UNCHANGED (card 25c73bb7): the card's own branch tip, read-only, so _decide can tell a
    # real new round from a reply that merely moved the shared fingerprint. `ls-remote` never
    # touches local repo state (no fetch, no ref write) -- same reasoning as every other
    # best-effort lookup here: any failure (no network, no such branch, timeout) just leaves this
    # empty, which reproduces the pre-existing behaviour exactly (see _decide's own comment).
    CARD_TIP_SHA="$(timeout 10 git -C "$(dirname "$STORE")" ls-remote origin "refs/heads/card/${CARD}" 2>/dev/null | cut -f1 || true)"
    verdict="$(printf '%s' "$body" | GATE_LABELS="$GATE_LABELS" GATE_LINE="$GATE_LINE" CID="$CARD" CARD_IDS="$CARD_IDS" CARD_STATUS="$CARD_STATUS" CARD_ARCHIVED="$CARD_ARCHIVED" CARD_TIP_SHA="$CARD_TIP_SHA" _decide "$AGENT" || echo ALLOW)"
    echo "$verdict"
    [[ "$verdict" == ADVISE-SKIP:* ]] && exit 8 || exit 0
    ;;

  decide)
    AGENT="${2:-}"
    [[ -n "$AGENT" ]] || { echo "usage: $0 decide <agent>  (comments JSON on stdin)" >&2; exit 2; }
    verdict="$(_decide "$AGENT" || echo ALLOW)"
    echo "$verdict"
    [[ "$verdict" == ADVISE-SKIP:* ]] && exit 8 || exit 0
    ;;

  round-decide)
    # Offline variant of round-check, same relationship decide has to check: comments JSON on
    # stdin, no API call -- this is what the selftest exercises, and what a caller already holding
    # a card's comments (the fleet nudger, a gate dispatcher looping over many cards) should use
    # instead of round-check's own per-call fetch.
    AGENT="${2:-}"
    [[ -n "$AGENT" ]] || { echo "usage: $0 round-decide <agent>  (comments JSON on stdin)" >&2; exit 2; }
    out="$(_round_decide "$AGENT")"
    echo "$out"
    echo "$out" | grep -q '^ESCALATE:yes$' && exit 9 || exit 0
    ;;

  round-check)
    # Rule 4h / card 98cd429e: live entry point -- fetches the card's own comments, same call
    # `check` makes, then runs the SAME _round_decide code round-decide exercises offline.
    CARD="${2:-}"; AGENT="${3:-}"
    [[ -n "$CARD" && -n "$AGENT" ]] || { echo "usage: $0 round-check <cardId> <agent>" >&2; exit 2; }
    body="$(_curl_get "/api/kanban/${CARD}/comments" || true)"
    [[ -n "$body" ]] || { echo "ROUND:1"; echo "PREV-BLOCKING:0"; echo "PREV-ADVISORY:0"; echo "ESCALATE:no"; exit 0; }  # fail OPEN, same stance as check
    out="$(printf '%s' "$body" | _round_decide "$AGENT")"
    echo "$out"
    echo "$out" | grep -q '^ESCALATE:yes$' && exit 9 || exit 0
    ;;

  extract-gate-line)
    # Card a8b94a18: this is the SINGLE SOURCE for the "Gate:" line extraction, so a caller that
    # needs GATE_LINE ahead of a `decide` call (fleet-nudger.sh, which decides for 4 agents per
    # card from one cached bulk fetch and cannot afford a `check`-style live fetch per agent) gets
    # it from here instead of carrying its own copy of the regex. Before this subcommand existed,
    # fleet-nudger.sh's Python re-implemented the exact same pattern independently, and the two
    # copies had ALREADY drifted once (card 165ff1af: the nudger's copy kept a line-start anchor
    # after check's copy dropped it, so a mid-paragraph "Gate:" silently woke Cybersec 6+ times
    # before anyone noticed the two files disagreed). Fixing the regex text in both places again
    # is not a structural fix -- the next edit to just one file reopens the same class of bug. A
    # shared subcommand is: there is no second copy left to drift.
    CARD="${2:-}"
    [[ -n "$CARD" ]] || { echo "usage: $0 extract-gate-line <cardId>  (kanban JSON array on stdin)" >&2; exit 2; }
    _extract_gate_line "$CARD"
    exit 0
    ;;

  selftest)
    fail=0
    # PREFIX matching, which is fine until two verdicts SHARE a prefix -- and since card f910eabd
    # two do: "already-gated" is a prefix of "already-gated-by-declaration", so a case expecting the
    # plain one passes on either. `tno` is the other half: assert a verdict does NOT start with a
    # prefix, so the two answers can actually be told apart in a test.
    tno() { # $1 = label, $2 = FORBIDDEN prefix, $3 = agent, stdin = comments json
      local got; got="$(_decide "$3")"
      if [[ "$got" != "$2"* ]]; then echo "  ok   $1 -> $got"
      else echo "  FAIL $1 -> got '$got', which must NOT start with '$2'"; fail=1; fi
    }
    t() { # $1 = label, $2 = expected prefix, $3 = agent, stdin = comments json
      local got; got="$(_decide "$3")"
      if [[ "$got" == "$2"* ]]; then echo "  ok   $1 -> $got"
      else echo "  FAIL $1 -> got '$got', expected '$2'*"; fail=1; fi
    }
    echo "gate-dispatch-check selftest"
    # CONTRACT CHANGE (card 14acfadd): a card with no submission is no longer "dispatch it" -- see
    # the no-review branch in _decide. The two cases below expected ALLOW before that.
    t "no comments at all"            "ADVISE-SKIP:no-review" cybersec <<< '[]'
    t "a comment, but no REVIEW"      "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"mikrob","created_at":100,"content":"kotott blokk, a 2a37a4df landolasara var"}]'
    t "only someone else's REVIEW"    "ALLOW:no-verdict"   cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- done"}]'
    t "verdict is the newest word"    "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO"}]'
    t "new REVIEW after the verdict"  "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":200,"content":"NO-GO"},{"author":"backend2","created_at":300,"content":"REVIEW -- fixed"}]'
    t "another gate commented later"  "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO"},{"author":"qa","created_at":300,"content":"QA PASS"}]'
    t "own comment says REVIEW"       "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO -- the REVIEW claim holds"}]'
    # --- Gate-SHA: the declared field beats the prose scrape (card f910eabd) ------------------
    # THE MEASURED CASE. A comment newer than the verdict that names the SAME already-gated sha
    # plus ONE stray hex token (here a sibling card id) -- the difference rule reads the stray as
    # new work and wakes the gate for nothing. The card-id filter cannot close this: the board
    # listing truncates done cards, so CARD_IDS is partial by construction. The pair below is the
    # point of the card: identical text, one line added.
    t "stray hex token re-arms without the field" "ALLOW:stale-verdict" cybered <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- kesz, commit ac792b3b"},{"author":"cybered","created_at":200,"content":"CYBERED GO -- @ ac792b3b"},{"author":"backend2","created_at":300,"content":"Valasz: az ac792b3b valtozatlan, a testver-kartya 63c4b270 mar landolt."}]'
    t "declared Gate-SHA suppresses it"           "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- kesz, commit ac792b3b"},{"author":"cybered","created_at":200,"content":"CYBERED GO -- @ ac792b3b"},{"author":"backend2","created_at":300,"content":"Gate-SHA: ac792b3b\nValasz: az ac792b3b valtozatlan, a testver-kartya 63c4b270 mar landolt."}]'
    # NO REGRESSION of the difference rule (cards e76c1b7e/2737207): a review that supersedes older
    # shas still re-arms, and now says so exactly instead of being inferred from the sentence.
    t "declared NEW sha still re-arms"            "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- 6fd834e2"},{"author":"cybersec","created_at":200,"content":"NO-GO @ 6fd834e2"},{"author":"backend","created_at":300,"content":"Gate-SHA: 974509e3\nREVIEW -- 974509e3 supersedes 6fd834e2/91a22169."}]'
    # ANCHORING is what makes the convention safe to talk about: a gate quoting it mid-sentence
    # must not arm anything -- the same failure shape as the quoted REVIEW word (card b60835e1).
    t "quoted Gate-SHA mid-line does not arm"     "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Megjegyzes: a review-bol hianyzik a Gate-SHA: 1234abcd sor, kerem potolni."}]'
    # The field is a submission signal on its own -- an author who declares a sha has submitted it,
    # whatever the comment opens with (the "JAVITVA -- commit X" shape that b60835e1 measured).
    t "Gate-SHA alone counts as a submission"     "ALLOW:no-verdict" cybersec <<< '[{"author":"backend2","created_at":100,"content":"Gate-SHA: ac792b3b\nJAVITVA, ugyanaz az ag."}]'
    # SYMMETRIC: a verdict may declare what it reviewed, and that side is read the same way. Here
    # the verdict declares the new sha, so the later review naming it is NOT new work.
    t "verdict declares what it gated"            "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- 6fd834e2"},{"author":"cybersec","created_at":300,"content":"Gate-SHA: 974509e3\nCYBERSEC GO"},{"author":"backend","created_at":200,"content":"REVIEW -- 974509e3"}]'
    # MIGRATION IS THE DEFAULT: without the field, every pre-convention card behaves exactly as
    # before. Pinned so a later "cleanup" cannot make the field mandatory by accident.
    t "no field at all -> old behaviour"          "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"}]'
    # SILENCED vs QUIET (Cybersec HIGH on 780f024, reproduced by QA2). A stale Gate-SHA header --
    # the likeliest real mistake, since the convention asks for the line on every REVIEW -- can make
    # a comment whose PROSE announces a new fix look already-gated. The verdict stays a skip, but it
    # SAYS that a declaration is what silenced it, so a sweep can audit exactly those cases.
    #
    # The pair is the test: identical text, one line added. Without the line the same input arms.
    t "stale declaration is a VISIBLE silencing"  "ADVISE-SKIP:already-gated-by-declaration" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO @ac792b3b -- one HIGH open"},{"author":"backend","created_at":200,"content":"Gate-SHA: ac792b3b\nREVIEW -- the HIGH is fixed, new commit 974509e3 pushed."}]'
    t "...and without the line the same text arms" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO @ac792b3b -- one HIGH open"},{"author":"backend","created_at":200,"content":"REVIEW -- the HIGH is fixed, new commit 974509e3 pushed."}]'
    # SYMMETRIC: a stale declaration on the VERDICT swallows a review just as well as one on the
    # review, so the counterfactual checks both sides.
    t "stale declaration on the VERDICT side too"  "ADVISE-SKIP:already-gated-by-declaration" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"Gate-SHA: 974509e3\nCYBERSEC NO-GO @ac792b3b"},{"author":"backend","created_at":200,"content":"REVIEW -- fixed in 974509e3"}]'
    # An HONEST skip must keep the plain label -- otherwise the new one means nothing. `tno` because
    # "already-gated" is a PREFIX of "already-gated-by-declaration": a plain prefix assertion here
    # would pass on either answer and prove nothing.
    tno "an honest skip is NOT labelled a silencing" "ADVISE-SKIP:already-gated-by-declaration" cybered <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybered","created_at":200,"content":"CYBERED GO -- @ ac792b3b"},{"author":"backend2","created_at":300,"content":"Gate-SHA: ac792b3b\nAnswer to the question: ac792b3b is unchanged."}]'
    # The measured coincidence of this card (a stray sibling-card id) IS a silencing by declaration --
    # a correct one, and now an auditable one. Same verdict family as the stale-header case, which is
    # the honest reading: the declaration, and nothing else, kept the gate away.
    t "the stray-token case is auditable too"     "ADVISE-SKIP:already-gated-by-declaration" cybered <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- kesz, commit ac792b3b"},{"author":"cybered","created_at":200,"content":"CYBERED GO -- @ ac792b3b"},{"author":"backend2","created_at":300,"content":"Gate-SHA: ac792b3b\nValasz: valtozatlan, a testver 63c4b270 landolt."}]'

    # QUOTE FORMS (Cybered NO-GO on 25c0c64). The first cut reused review_rx-s prefix class, which
    # allows `>` -- the markdown quote marker, the one character that had to be excluded -- and its
    # leading \s* also passed indented and fenced quotes. Each of the three forms Cybered measured
    # gets its own case, because a declared line is a submission signal on its own: a gate quoting a
    # review inside its own verdict could otherwise manufacture a phantom submission.
    t "markdown-quoted Gate-SHA does not arm"     "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem a reviewt:\n> Gate-SHA: 1234abcd\nennyi volt."}]'
    t "indented Gate-SHA does not arm"            "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem a reviewt:\n    Gate-SHA: 1234abcd\nennyi volt."}]'
    t "fenced Gate-SHA does not arm"              "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem:\n```\nGate-SHA: 1234abcd\n```\nennyi volt."}]'
    # An UNCLOSED fence must swallow to the end too -- a truncated paste is the likeliest real form.
    t "unclosed fence swallows the line"          "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Pelda:\n```\nGate-SHA: 1234abcd"}]'
    # ...and the stricter match must not swallow a REAL declaration that follows a quoted one.
    t "quoted then really declared -> arms"       "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- 6fd834e2"},{"author":"cybersec","created_at":200,"content":"NO-GO @ 6fd834e2"},{"author":"backend","created_at":300,"content":"A regi sor:\n```\nGate-SHA: 6fd834e2\n```\nAz uj:\nGate-SHA: 974509e3"}]'
    # A list marker is formatting, not quoting: a bulleted declaration still counts.
    t "list-marker declaration still arms"        "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybered","created_at":200,"content":"CYBERED GO -- @ ac792b3b"},{"author":"backend2","created_at":300,"content":"- Gate-SHA: ac792b3b\nValasz: valtozatlan, a testver 63c4b270 landolt."}]'
    # Multiple shas on one line (a review that submits two commits together).
    t "two declared shas, one still new"          "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- 6fd834e2"},{"author":"cybersec","created_at":200,"content":"Gate-SHA: 6fd834e2\nNO-GO"},{"author":"backend","created_at":300,"content":"Gate-SHA: 6fd834e2, 974509e3\nREVIEW -- fix + follow-up."}]'
    # DECLARED-SHA OVERRIDES TIMESTAMP (card e461cfb7, Cybersec finding 093a9914). The real pair:
    # backend declared Gate-SHA: 86aef9f8 first; Cybersec's GO landed with a LATER timestamp but
    # declared Gate-SHA: 83fcafab, an EARLIER, unrelated commit -- content-wise stale despite being
    # the chronologically newest comment. The pure timestamp rule alone answers already-gated here;
    # this is exactly the false negative the card reports.
    t "093a9914 real incident: later verdict declares an OLDER sha -- must re-arm" "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","created_at":15455,"content":"REVIEW -- kesz\nGate-SHA: 86aef9f8"},{"author":"cybersec","created_at":15457,"content":"CYBERSEC GO\nGate-SHA: 83fcafab"}]'
    # Regression control: when the two DECLARED shas actually agree, a later verdict timestamp must
    # still skip as before -- the fix compares content, it must not just re-arm on timestamp order.
    t "declared shas MATCH despite the later verdict timestamp -- stays already-gated" "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz\nGate-SHA: 86aef9f8"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO\nGate-SHA: 86aef9f8"}]'

    # review_rx QUOTE FORMS (card a45b1c71 -- the b60835e1/25c0c64 class recurring in a second regex
    # in this same file). The measured repro: "Idezem a kollegat:\n> REVIEW -- kesz" armed a gate
    # purely because REVIEW appeared behind a `> ` quote marker. Same three forms as the Gate-SHA
    # fix above, applied to the word itself this time.
    t "markdown-quoted REVIEW does not arm"       "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem a kollegat:\n> REVIEW -- kesz"}]'
    t "indented REVIEW does not arm"              "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem a kollegat:\n    REVIEW -- kesz"}]'
    t "fenced REVIEW does not arm"                "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem:\n```\nREVIEW -- kesz\n```\nennyi volt."}]'
    # A list marker is formatting, not quoting -- consistent with the same rule for Gate-SHA above.
    t "list-marker REVIEW still arms"             "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":200,"content":"GO"},{"author":"backend","created_at":300,"content":"- REVIEW -- kesz, commit abc1234"}]'
    # ...and a REAL submission after a quoted false one must still arm -- the stricter match must
    # not swallow genuine work just because a quote appears earlier in the same comment.
    t "quoted then really submitted REVIEW -> arms" "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- 6fd834e2"},{"author":"cybersec","created_at":200,"content":"NO-GO @ 6fd834e2"},{"author":"backend","created_at":300,"content":"Regi szoveg:\n> REVIEW -- 6fd834e2\nREVIEW -- 974509e3"}]'

    t "malformed json"                "ALLOW"              cybersec <<< 'not json'
    t "object-wrapped comments"       "ADVISE-SKIP:already-gated" cybersec <<< '{"comments":[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO"}]}'
    # ts() robustness: a comment with no created_at must not crash the max(). Needs a REVIEW present
    # now, otherwise the no-review branch answers first and the ts() path is never reached.
    # Expectation FLIPPED with the tie-break change (card d9ce20f5, Cybered): with no timestamps at all
    # both sides read equal, which is a tie -- and a tie now takes the LOUD direction. That is the same
    # reasoning applied to its most extreme case: if an equal pair of real timestamps is an unknown
    # ordering, an ABSENT pair is maximally unknown, and a cheap re-arm beats a silent skip. Measured
    # before flipping it: the live API returned created_at on 48/48 comments across two cards, so this
    # case is defensive-only and the extra re-arm costs nothing in practice.
    t "missing created_at -> tie -> re-arm" "ALLOW:stale-verdict" cybersec <<< '[{"author":"backend","content":"REVIEW"},{"author":"cybersec","content":"GO"}]'
    # Anchoring: a later comment that only MENTIONS the word must not re-arm the dispatch.
    t "later peer QUOTES the word"    "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO"},{"author":"mikrob","created_at":300,"content":"bontsd fel, a te REVIEW-od utan nyitom a gyerekkartyat"}]'
    t "later peer SUBMITS a review"   "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":200,"content":"GO"},{"author":"backend","created_at":300,"content":"REVIEW -- kesz, commit abc1234"}]'
    t "submission behind a md bullet" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":200,"content":"GO"},{"author":"backend","created_at":300,"content":"## REVIEW\nkesz"}]'
    # SHA CHECK (card 011b3f89). The real 25083c6f incident: Cybered's GO named 596f0f15
    # (comment 8825, ts 1786108474); backend's LATER REVIEW (comment 9999, ts 1786140913) just
    # re-described that SAME commit in more detail, not a new one -- the pure timestamp rule alone
    # would say ALLOW:stale-verdict here (last_review > last_mine), which is the false positive this
    # card fixes.
    t "25083c6f real incident: later REVIEW repeats the SAME sha" "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"cybered","created_at":1786108474,"content":"CYBERED GO -- 25083c6f @ `596f0f15`. Es lezarom a CustodyAuthzError-vitat."},{"author":"backend","created_at":1786140913,"content":"REVIEW -- RESZLEGES TELJESITES, MikroB dontese szerint. Ag fix/error-mapping-25083c6f, 2 commit, pusholva. Az 5 lekepezes kesz (596f0f15)."}]'
    # Contrast case: a REVIEW naming a DIFFERENT sha is genuinely new work -- must still re-arm.
    t "a REVIEW naming a DIFFERENT sha still re-arms" "ALLOW:stale-verdict" cybered <<< '[{"author":"cybered","created_at":100,"content":"GO -- 596f0f15"},{"author":"backend","created_at":200,"content":"REVIEW -- new fix, commit a1b2c3d4"}]'

    # Card d9ce20f5: the case the sha branch answered WRONG while it ran first. Same shape as the test
    # directly above -- review names a sha the verdict does not cover -- but the review is OLDER. It must
    # NOT re-arm: the verdict came after it and is the newest word. Mutation check: putting the sha
    # branch back ahead of the order check turns this red and leaves the three above green, which is
    # precisely why the earlier controls did not catch the regression.
    t "an OLDER review naming a different sha does NOT re-arm" "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- older submission, commit a1b2c3d4"},{"author":"cybered","created_at":200,"content":"GO -- 596f0f15"}]'
    # The 95-hour real pair from the incident, in the shape the measurement found it.
    t "339cd617 real pair: REVIEW 95h older than the verdict" "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":1786000000,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":1786342000,"content":"CYBERSEC GO -- 339cd617 @ 596f0f15"}]'
    # Pins the tie-break itself (Cybered): SAME timestamp, review names a sha the verdict does not
    # cover -> it must RE-ARM, not skip. With `<=` this returns ADVISE-SKIP and a gate silently never
    # looks; the loud direction is the safe one when the ordering is genuinely unknown.
    t "equal timestamps re-arm rather than skip silently" "ALLOW:stale-verdict" cybered <<< '[{"author":"cybered","created_at":500,"content":"GO -- 596f0f15"},{"author":"backend","created_at":500,"content":"REVIEW -- new fix, commit a1b2c3d4"}]'
    # Short-shas for the same commit can differ in length (7 vs 8+ hex chars) -- prefix match, not
    # exact-string match, so this must NOT re-arm either.
    t "same commit, different short-sha LENGTH still matches" "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"cybered","created_at":100,"content":"GO -- 596f0f1"},{"author":"backend","created_at":200,"content":"REVIEW -- same fix, commit 596f0f15"}]'
    # INTERSECTION vs DIFFERENCE (Cybersec, real incident 36d559e5/974509e3, 2026-08-13). A REVIEW
    # that names BOTH a new sha AND a superseded one (the author explicitly saying "X supersedes Y,
    # do not gate Y separately") used to overlap on the superseded sha and get skipped whole -- the
    # new sha was never reviewed. Three controls: (a) review repeats only the verdict's sha -> skip;
    # (b) review adds one new sha alongside the old one -> must re-arm; (c) review names only a new
    # sha -> must re-arm (already covered above, kept here for the family).
    t "review repeats ONLY the verdict sha" "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"NO-GO -- abc1111"},{"author":"backend","created_at":200,"content":"REVIEW -- same fix, commit abc1111"}]'
    t "review names verdict sha PLUS a new one -- must re-arm" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"NO-GO -- abc1111"},{"author":"backend","created_at":200,"content":"REVIEW -- fixed, new commit def2222 supersedes abc1111, dont gate that one separately"}]'
    t "review names ONLY a new sha -- must re-arm" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"NO-GO -- abc1111"},{"author":"backend","created_at":200,"content":"REVIEW -- fixed, commit def2222"}]'
    # No sha on either side -> unchanged, falls back to the pre-existing timestamp rule (fail-open).
    t "no sha anywhere falls back to the timestamp rule" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"NO-GO"},{"author":"backend","created_at":200,"content":"REVIEW -- fixed, no commit mentioned"}]'

    # EXPLICIT n/a (card 1aeed1ca, WhiteHat2 L2, then CYBERED NO-GO F3). CLAUDE.md rule 4e's
    # config-only convention: the REVIEW and the verdict that gated it both declare "Gate-SHA: n/a"
    # (no commit exists to name). An earlier version of this fix special-cased both-sides-n/a to
    # ADVISE-SKIP (treating it as "a stated match"); CYBERED's F3 showed n/a cannot tell a true
    # repeat apart from a SECOND, different config-only round, so that special case is gone --
    # both-n/a now falls through to the ordinary unconditional ALLOW:stale-verdict at the end, the
    # safe default (occasionally re-gates an honest repeat; never silently swallows a real one).
    t "both sides declare n/a -- re-arms (n/a cannot tell two config-only rounds apart, CYBERED F3)" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nGate-SHA: n/a (config-only)"},{"author":"backend","created_at":200,"content":"REVIEW -- meg egyszer leirva, ugyanaz a config-only valtozas\nGate-SHA: n/a (config-only)"}]'
    # The exact probe CYBERED measured: verdict n/a, then a newer REVIEW n/a describing a
    # DIFFERENT config-only change. Before the F3 fix this read as the same "stated match" as a
    # true repeat and silently stayed skipped; it must re-arm so a human actually looks at it.
    t "F3: a SECOND, different config-only round (still n/a) must still re-arm" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nGate-SHA: n/a (config-only)"},{"author":"backend","created_at":200,"content":"REVIEW -- masik config-only valtozas, nem az elozo\nGate-SHA: n/a (config-only)"}]'
    # A stray hex token elsewhere in an n/a REVIEW must still not leak through the prose scrape and
    # be misread as what the comment is about -- shas_of()'s own n/a handling (unchanged by F3)
    # is what closes this, independent of the ADVISE-SKIP branch removed above.
    t "n/a review does not let a stray hex token re-arm via the scrape" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nGate-SHA: n/a (config-only)"},{"author":"backend","created_at":200,"content":"REVIEW -- config-only, lasd a testver-kartyat 63c4b270\nGate-SHA: n/a (config-only)"}]'
    # Regression control: n/a on the REVIEW side only, verdict names a real sha -- not a declared
    # match, must not be swallowed by the n/a branch (falls through to the ordinary rule below).
    t "n/a on one side only is not treated as a match" "ALLOW:stale-verdict" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nGate-SHA: abc1111"},{"author":"backend","created_at":200,"content":"REVIEW -- kulon config-only follow-up, nincs commit\nGate-SHA: n/a (config-only)"}]'

    # SUBMISSION WITHOUT THE REVIEW PREFIX (card b60835e1). Both cases are the real comment shapes,
    # and both were measured against the live comment history truncated to the moment of the
    # incident: the old rule answered ADVISE-SKIP:already-gated on all four (card, agent) pairs
    # while a fresh commit fixing that gate own finding sat on the card unreviewed. Mutation check:
    # drop the sha arm of is_submission and these two go red while every case above stays green --
    # which is exactly why 40+ existing controls did not catch this.
    t "339cd617 real shape: JAVITVA (no REVIEW prefix) names a new commit" "ALLOW:stale-verdict" cybered <<< '[{"author":"backend2","created_at":1786212647,"content":"REVIEW -- kesz, commit 415967c0, ag feat/settings-calendar-write"},{"author":"cybered","created_at":1786213071,"content":"CYBERED GO -- @ 415967c0 (backend2, settings/calendar write-oldal + RBAC-dontes)"},{"author":"backend2","created_at":1786213391,"content":"JAVITVA -- commit ac792b3b (ugyanaz az ag, origin-ra pusholva, a korabbi 415967c0 folott)"}]'
    t "beeb6963 real shape: NO-GO JAVITVA names the fix commit" "ALLOW:stale-verdict" cybered <<< '[{"author":"backend","created_at":1786168835,"content":"REVIEW: kesz. Branch feat/precommit-declared-paths, commit 04ad1760, pusholva."},{"author":"cybered","created_at":1786170631,"content":"CYBERED NO-GO -- @ 04ad1760 (a negyedik megkerulesi ut nyitva)"},{"author":"backend","created_at":1786177051,"content":"CYBERED NO-GO JAVITVA. Uj commit 66f36444 a tipjen (a 04ad1760 folott), pusholva."}]'
    # ...and the same shape must still SKIP when the announced commit is the one already gated.
    t "a JAVITVA repeating the gated sha does NOT re-arm" "ADVISE-SKIP:already-gated" cybered <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- commit 04ad1760"},{"author":"cybered","created_at":200,"content":"GO -- 04ad1760"},{"author":"backend","created_at":300,"content":"JAVITVA -- ugyanaz a commit 04ad1760, csak ujrapusholva"}]'

    # WHO CANNOT SUBMIT. Without these the widening arms every gate off its own machinery: the
    # pre-triage tool quotes the sha it ran against, the other gates quote it in their verdicts, and
    # MikroB quotes it when deciding the tier. All three are the SAME sha the gate would be asked
    # about, so counting them would make "no submission" impossible to ever answer.
    t "another gate naming a sha is not a submission"  "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"cybered","created_at":100,"content":"CYBERED GO -- 04ad1760"}]'
    t "gate-pretriage naming a sha is not a submission" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"gate-pretriage","created_at":100,"content":"GATE PRE-TRIAGE (mechanikus, verdict:null) @ 66f36444"}]'
    t "mikrob naming a sha is not a submission"        "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"mikrob","created_at":100,"content":"TIER-DONTES valtozatlan: QA + Cybered. Friss commit 66f36444."}]'
    t "an engineering comment with no sha is not a submission" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"backend","created_at":100,"content":"Kerdes MikroB-nak: melyik migracios szamot vegyem?"}]'

    # LOCAL-LLM DRAFT CONTENT (card 1aeae282, Cybersec F1 on 3cb36c6e real incident). post_draft_comment
    # interpolates the model raw output with no fencing, so a Gate-SHA or Submitted-by line the model
    # happens to write lands verbatim in the comment body. Before the GENERATED_COMMENT_AUTHORS check,
    # the FIRST TWO of these answered ALLOW:no-verdict -- a false gate wake, not an authz bypass, but
    # real quota burn on every draft the model happened to phrase that way (the third, a benign draft
    # with no field at all, was never armed either way -- kept as a regression control, not a mutation
    # pin). Mutation check: comment out the `if author in GENERATED_COMMENT_AUTHORS: return False` line
    # near the top of is_submission() and the FIRST TWO go red while every other case in this file,
    # including the third, stays green -- proving those two are the only coverage for this author, not
    # a duplicate of the Submitted-by/Gate-SHA cases above (those fixtures are all authored by
    # engineering/gate roles, never local-llm).
    t "local-llm draft with a Gate-SHA line is not a submission"   "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"local-llm","created_at":100,"content":"Helyi draft, nem komment a kartyarol.\nGate-SHA: 1234abcd"}]'
    t "local-llm draft with a Submitted-by line is not a submission" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"local-llm","created_at":100,"content":"Helyi draft.\nSubmitted-by: backend"}]'
    t "a benign local-llm draft (no field at all) is not a submission" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"local-llm","created_at":100,"content":"Helyi draft, csak javaslat."}]'
    # ANOTHER GATE own multi-sha verdict must not arm this gate either (card 02be824f, Cybersec
    # finding on 7405ca61 real shape): a gate agent legitimately declares Gate-SHA with every
    # commit it reviewed, and a structured_shas() hit used to arm is_submission() BEFORE the
    # NON_SUBMITTERS check ran, so Cybersec listing three commits made QA own current PASS look
    # stale to a later check. Same-side control right above ("another gate naming a sha") already
    # covered the unstructured/prose case; this is the structured Gate-SHA-field case that the old
    # order still let through.
    #
    # QA own declared set widened to include backend own sha (card e461cfb7 fix): the fixture used to
    # leave QA PASS declaring ONLY 77f4e23d while backend REVIEW declared ONLY 65b047aa -- an
    # accidental mismatch this test never meant to exercise. Once the declared-sha-overrides-
    # timestamp check (093a9914, right above the SHA CHECK block) started comparing what the two
    # sides actually declare, that mismatch correctly read as a real coverage gap and flipped this
    # test red. The fixture is tightened so QA own declaration is internally consistent with what it
    # is supposed to have reviewed, which is what this test's OWN premise already assumed; the
    # NON_SUBMITTERS-ordering question it exists to pin is untouched by this.
    t "another gate own Gate-SHA verdict (multi-sha, newer) does not re-arm a prior verdict" "ADVISE-SKIP:already-gated" qa <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz\nGate-SHA: 65b047aa"},{"author":"qa","created_at":200,"content":"QA PASS\nGate-SHA: 65b047aa, 77f4e23d"},{"author":"cybersec","created_at":300,"content":"CYBERSEC GO\nGate-SHA: 65b047aa, 6ffb017d, 77f4e23d"}]'

    # SUBMITTED-BY OVERRIDE (card ec0e64b4). Real shape: 034594e6, where Cybersec wrote the patch
    # and mikrob (the assignee) posted the landing comment -- both NON_SUBMITTERS, so nothing on
    # that card could ever count as a submission under the old rule.
    t "034594e6 real shape: mikrob landing comment with Submitted-by counts" "ALLOW:no-verdict" cybersec <<< '[{"author":"mikrob","created_at":100,"content":"Landolva.\nSubmitted-by: cybersec\nGate-SHA: 415967c0"}]'
    # REGRESSION CONTROL: the SAME comment WITHOUT the field must stay excluded -- proves the field
    # is what changed the answer, not some other difference in the fixture.
    t "...and without the field the same shape stays excluded" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"mikrob","created_at":100,"content":"Landolva.\nGate-SHA: 415967c0"}]'
    # A gate own comment (not just mikrob) is rescued the same way -- the field does not care WHICH
    # non-submitter identity is typing.
    t "a gate own comment with Submitted-by also counts" "ALLOW:no-verdict" qa <<< '[{"author":"cybered","created_at":100,"content":"En irtam a patchet, backend nem tudott vele foglalkozni.\nSubmitted-by: backend"}]'
    # QUOTING PROTECTION, same shape as Gate-SHA/REVIEW: a gate explaining or quoting the convention
    # inside its own verdict must not manufacture a phantom override.
    t "a fenced Submitted-by does not arm" "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Pelda:\n```\nSubmitted-by: backend\n```\nennyi volt."}]'
    t "a markdown-quoted Submitted-by does not arm" "ADVISE-SKIP:already-gated" cybersec <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- ac792b3b"},{"author":"cybersec","created_at":200,"content":"GO @ ac792b3b"},{"author":"cybered","created_at":300,"content":"Idezem:\n> Submitted-by: backend\nennyi volt."}]'
    # The self-check still wins: an agent asking about ITSELF cannot be armed by its own comment,
    # Submitted-by or not -- a different question than identity exclusion (who wrote it, not
    # whether the writer's ROLE can submit), and the field does not touch it.
    t "Submitted-by does not defeat the self-check" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"cybersec","created_at":100,"content":"Sajat magamnak irom.\nSubmitted-by: backend"}]'

    # SIBLING CARD IDS (card b60835e1, measured on the live board). Card ids are the same hex shape
    # as a short sha, and cards quote each other constantly -- one real E2E sweep comment named eight
    # sibling cards and armed all four gates on a card with no submission at all. tc() is t() plus
    # CARD_IDS, which is how `check` and the nudger both call this.
    tc() { # $1 = label, $2 = expected prefix, $3 = agent, $4 = CARD_IDS, stdin = comments json
      local got; got="$(CARD_IDS="$4" _decide "$3")"
      if [[ "$got" == "$2"* ]]; then echo "  ok   $1 -> $got"
      else echo "  FAIL $1 -> got '$got', expected '$2'*"; fail=1; fi
    }
    tc "sibling card ids are not commits" "ADVISE-SKIP:no-review" cybered "564df813,ac7d5530,90ad1000" <<< '[{"author":"teszter","created_at":100,"content":"E2E Sweep kesz. Erintett kartyak: 564df813, ac7d5530, 90ad1000."}]'
    tc "a real commit alongside sibling ids still counts" "ALLOW:no-verdict" cybered "564df813,ac7d5530" <<< '[{"author":"backend2","created_at":100,"content":"JAVITVA -- commit ac792b3b (a 564df813 es ac7d5530 kartyakat is erinti)"}]'
    tc "an unknown id stays a sha (partial board, fail-open)" "ALLOW:no-verdict" cybered "564df813" <<< '[{"author":"backend2","created_at":100,"content":"JAVITVA -- commit ac792b3b"}]'

    # DONE/ARCHIVED (card d6aa0135, real incident: 339cd617/31e97fe7). The sha-difference rule below
    # answers ALLOW:stale-verdict on EVERY landed card forever -- the landing merge sha is always
    # newer than the gated verdict sha, that is what "landed" means. The card's own status must
    # short-circuit before that logic ever runs.
    tst() { # $1=label $2=expected-prefix $3=agent $4=CARD_STATUS $5=CARD_ARCHIVED, stdin=comments json
      local got; got="$(CARD_STATUS="$4" CARD_ARCHIVED="$5" _decide "$3")"
      if [[ "$got" == "$2"* ]]; then echo "  ok   $1 -> $got"
      else echo "  FAIL $1 -> got '$got', expected '$2'*"; fail=1; fi
    }
    # The exact measured shape: a REVIEW, a verdict, and a later comment about the SAME landed commit
    # -- without the status check this reads as new work forever.
    tst "339cd617-shape: a done card does not re-arm despite a newer-looking comment" "ADVISE-SKIP:done-or-archived" cybersec "done" "" <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"Merge commit 33cc44dd landolt."}]'
    tst "archived does not re-arm even when status alone would not say done" "ADVISE-SKIP:done-or-archived" cybersec "waiting" "1" <<< '[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO"}]'
    tst "waiting, not archived -> unaffected" "ALLOW:stale-verdict" cybersec "waiting" "" <<< '[{"author":"cybersec","created_at":200,"content":"NO-GO"},{"author":"backend2","created_at":300,"content":"REVIEW -- fixed"}]'
    tst "empty CARD_STATUS (lookup miss, fail-open) -> unaffected" "ALLOW:stale-verdict" cybersec "" "" <<< '[{"author":"cybersec","created_at":200,"content":"NO-GO"},{"author":"backend2","created_at":300,"content":"REVIEW -- fixed"}]'
    # Checked BEFORE no-review too: a done card with no submission at all must read as
    # done-or-archived, the more specific answer, not the also-true-but-vaguer no-review.
    tst "done card with no submission -> done-or-archived, not no-review" "ADVISE-SKIP:done-or-archived" cybersec "done" "" <<< '[]'

    # TIP-UNCHANGED (card 25c73bb7): the exact reproduction from the Kesz-ha criteria -- a
    # fingerprint move re-triggers `check` on a card whose own tip has not moved since the gate
    # last verdicted on it, and a later comment that names no sha must not treat that as new work.
    ttip() { # $1=label $2=expected-prefix $3=agent $4=CARD_TIP_SHA, stdin=comments json
      local got; got="$(CARD_TIP_SHA="$4" _decide "$3")"
      if [[ "$got" == "$2"* ]]; then echo "  ok   $1 -> $got"
      else echo "  FAIL $1 -> got '$got', expected '$2'*"; fail=1; fi
    }
    # Verdict on sha 11aa22bb; a LATER comment that still counts as a submission (starts with
    # REVIEW, per review_rx) but names no sha -- a status reply, not a new round. The branch tip
    # IS 11aa22bb (the fingerprint moved for some OTHER card, not this one) -> DENY.
    ttip "fingerprint moves, tip unchanged, seat has a verdict on tip -> DENY (no wake)" \
      "ADVISE-SKIP:tip-unchanged" cybersec "11aa22bb" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi, Petinek valaszoltam a kerdeset."}]'
    # Same shape, but the tip DID move to a genuinely new commit since the verdict -> no
    # regression, still ALLOW (there is nothing to compare it against, same as before this card).
    ttip "tip moves -> still ALLOW (no regression on real new rounds)" \
      "ALLOW:stale-verdict" cybersec "99zz88yy" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi, Petinek valaszoltam a kerdeset."}]'
    # No CARD_TIP_SHA at all (every caller before this card, and `decide` unless its own caller
    # passes it) -> byte-identical to the pre-existing behaviour.
    ttip "no CARD_TIP_SHA set -> unchanged pre-existing ALLOW:stale-verdict" \
      "ALLOW:stale-verdict" cybersec "" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi, Petinek valaszoltam a kerdeset."}]'
    # A genuinely new sha mentioned in the review must still arm, even if CARD_TIP_SHA happens to
    # equal the OLD verdict sha (a lagging/misreported tip must never suppress real new work).
    ttip "a new sha in the review still arms despite a lagging CARD_TIP_SHA" \
      "ALLOW:stale-verdict" cybersec "11aa22bb" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"Uj commit 974509e3 a NO-GO-ra."}]'

    # F-2 (CYBERSEC NO-GO 41771, this card's own fix round): a newest REVIEW that explicitly
    # declares "Gate-SHA: n/a (config-only)" must not be read as tip-unchanged -- n/a cannot tell
    # a true repeat of an already-gated config-only round apart from a SECOND, different one, same
    # reasoning as the both-n/a-falls-through-to-ALLOW case above. Before the fix this reproduced
    # CYBERSEC's exact probe: tip equal to the verdict sha, newest review n/a -> wrongly skipped.
    ttip "F-2: newest review declares Gate-SHA n/a (config-only) -- must NOT skip despite tip match" \
      "ALLOW:stale-verdict" cybersec "11aa22bb" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"REVIEW -- live konfig bekapcsolva.\nGate-SHA: n/a (config-only)"}]'

    # L-2 (MikroB Fix-Direction 41773): a short/implausible CARD_TIP_SHA must not skip even though
    # it string-prefix-matches the verdict sha -- "a" and "a1b2c3" (6 chars) are both rejected by
    # the >=7-lowercase-hex shape check added above, so this falls through to the unchanged ALLOW.
    ttip "L-2: a 1-char CARD_TIP_SHA never skips, even though it is a literal prefix of the verdict sha" \
      "ALLOW:stale-verdict" cybersec "1" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi."}]'
    ttip "L-2: a 6-char CARD_TIP_SHA (below the 7-char floor) never skips either" \
      "ALLOW:stale-verdict" cybersec "a1b2c3" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit a1b2c3d4"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ a1b2c3d4"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi."}]'

    # Both prefix DIRECTIONS (CYBERSEC's own mutant list: "one of the two prefix directions
    # dropped" survived 135/135 green -- every existing ttip case above uses an EXACT match, which
    # satisfies both `a.startswith(b)` and `b.startswith(a)` at once and so cannot tell either one
    # apart from a broken single-direction check). These two cases differ in LENGTH on purpose.
    ttip "prefix direction 1: full 40-char CARD_TIP_SHA, verdict declared a short 7-char prefix" \
      "ADVISE-SKIP:tip-unchanged" cybersec "11aa22b33344556677889900aabbccddeeff001" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22b"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22b"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi."}]'
    ttip "prefix direction 2: short 7-char CARD_TIP_SHA, verdict declared the full 40-char sha" \
      "ADVISE-SKIP:tip-unchanged" cybersec "11aa22b" \
      <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22b33344556677889900aabbccddeeff001"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22b33344556677889900aabbccddeeff001"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi."}]'

    # L-1 (MikroB Fix-Direction 41773): pin the check() WIRING itself, not just _decide -- every
    # case above drives _decide directly with CARD_TIP_SHA set by hand, so the only place the
    # feature is actually live in production (check's own ls-remote call + passing the result
    # through) stayed unpinned (CYBERSEC's own mutants: dropping the pass-through, or asking
    # ls-remote for the wrong ref, both survived 135/135 green). Stub `git` and `curl` ahead of
    # PATH so this runs with no network and no real dashboard -- `curl`'s fake replies by matching
    # the requested path (its own last argument), `git`'s fake asserts it was asked for exactly
    # `refs/heads/card/<id>` before replying with a controlled sha.
    L1_STUB="$(mktemp -d)"
    cat > "$L1_STUB/curl" <<'STUBEOF'
#!/bin/bash
url="${@: -1}"
case "$url" in
  */api/kanban/l1card/comments)
    cat <<'JSON'
[{"author":"backend","created_at":100,"content":"REVIEW -- kesz, commit 11aa22bb3334455667788990aabbccddeeff0011"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- @ 11aa22bb3334455667788990aabbccddeeff0011"},{"author":"backend","created_at":300,"content":"REVIEW -- nem valtozott semmi."}]
JSON
    ;;
  */api/kanban) echo '[]' ;;
  *) echo '[]' ;;
esac
STUBEOF
    cat > "$L1_STUB/git" <<'STUBEOF'
#!/bin/bash
# Assert the production call site asks ls-remote for exactly this ref -- a wrong ref here is
# exactly the CYBERSEC SURVIVE mutant ("ls-remote asking for the wrong ref"). Real invocation is
# `git -C <path> ls-remote origin refs/heads/card/<id>`, so -C/<path> are args 1-2.
if [[ "$1" == "-C" ]] && [[ "$3" == "ls-remote" ]] && [[ "$5" == "refs/heads/card/l1card" ]]; then
  echo -e "11aa22bb3334455667788990aabbccddeeff0011\trefs/heads/card/l1card"
else
  echo "git: unexpected args: $*" >&2
  exit 1
fi
STUBEOF
    chmod +x "$L1_STUB/curl" "$L1_STUB/git"
    l1_out="$(PATH="$L1_STUB:$PATH" DASH="http://fake-dash.invalid" "$SHELL" "$0" check l1card cybersec 2>/dev/null)" && l1_rc=0 || l1_rc=$?
    if [[ "$l1_out" == "ADVISE-SKIP:tip-unchanged"* ]]; then
      echo "  ok   L-1: check() wiring end-to-end (stubbed git+curl) -- tip matches verdict sha -> skip ($l1_out)"
    else
      echo "  FAIL L-1: check() wiring end-to-end -- got '$l1_out', expected 'ADVISE-SKIP:tip-unchanged'*"; fail=1
    fi
    if [[ "$l1_rc" == "8" ]]; then
      echo "  ok   L-1: check() wiring -- exit code is 8 (the nudger's own skip signal)"
    else
      echo "  FAIL L-1: check() wiring -- exit code was $l1_rc, expected 8"; fail=1
    fi
    rm -rf "$L1_STUB"

    # `decide` must be the same answer as the internal function, and must carry the exit code the
    # nudger branches on -- a subcommand that printed the right word with the wrong status would
    # make every card look like work.
    d() { # $1 = label, $2 = expected verdict prefix, $3 = expected exit, $4 = agent
      local got st
      got="$(bash "$0" decide "$4" <<< "$SELFTEST_JSON")" && st=0 || st=$?
      if [[ "$got" == "$2"* && "$st" == "$3" ]]; then echo "  ok   $1 -> $got (exit $st)"
      else echo "  FAIL $1 -> got '$got' exit $st, expected '$2'* exit $3"; fail=1; fi
    }
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"}]'
    d "decide: agent has no verdict"  "ALLOW:no-verdict"          0 cybersec
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"GO"}]'
    d "decide: already gated"         "ADVISE-SKIP:already-gated" 8 cybersec

    # QA2-covered-by-QA (MikroB decision, msg 9825).
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"qa","created_at":200,"content":"QA PASS -- commit abc1234"}]'
    d "decide: QA PASS covers qa2"                "ADVISE-SKIP:already-gated" 8 qa2
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"qa","created_at":200,"content":"QA FAIL -- 3 broken assertions"}]'
    d "decide: a QA FAIL does NOT cover qa2"       "ALLOW:no-verdict"          0 qa2
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"qa","created_at":200,"content":"QA PASS -- commit abc1234"},{"author":"backend","created_at":300,"content":"REVIEW -- fix for the FAIL, commit def5678"}]'
    d "decide: a re-request after QA PASS re-arms" "ALLOW:stale-verdict"       0 qa2
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"qa","created_at":200,"content":"QA PASS -- commit abc1234"}]'
    d "decide: the QA-covers-qa2 exception is qa2-only" "ALLOW:no-verdict"     0 cybersec

    # CYBERSEC2-covered-by-CYBERSEC (card 21abfe0b, same relationship as QA2-covered-by-QA).
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- commit abc1234"}]'
    d "decide: CYBERSEC GO covers cybersec2"                "ADVISE-SKIP:already-gated" 8 cybersec2
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"CYBERSEC NO-GO -- unpinned mutant"}]'
    d "decide: a CYBERSEC NO-GO does NOT cover cybersec2"   "ALLOW:no-verdict"          0 cybersec2
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"},{"author":"cybersec","created_at":200,"content":"CYBERSEC GO -- commit abc1234"}]'
    d "decide: the CYBERSEC-covers-cybersec2 exception is cybersec2-only" "ALLOW:no-verdict" 0 cybered

    # INFO-ONLY (card a5732476, e00c12ad-shape): a later comment carrying a stray hex-looking
    # token that is NOT the gated commit -- a CI run id, a coverage hash, baseline data -- falls
    # through to the extract_shas() scrape and re-arms the gate as if it named new work, unless
    # its author declares it is not a submission. Same shape as the "stray hex token re-arms
    # without the field" case above, but for INFO-ONLY instead of Gate-SHA.
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW -- commit abc1234"},{"author":"qa","created_at":200,"content":"QA PASS -- commit abc1234"},{"author":"backend","created_at":300,"content":"baseline CI adat, mar lezart kerdeshez: futas-azonosito ffff9999"}]'
    d "decide: an unmarked stray hex token still re-arms (unchanged, fail-open default)" "ALLOW:stale-verdict" 0 qa
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW -- commit abc1234"},{"author":"qa","created_at":200,"content":"QA PASS -- commit abc1234"},{"author":"backend","created_at":300,"content":"INFO-ONLY: baseline CI adat, mar lezart kerdeshez, nem verdikt-keres. Futas-azonosito ffff9999"}]'
    d "decide: the SAME stray token marked INFO-ONLY does not re-arm" "ADVISE-SKIP:already-gated" 8 qa

    # ANCHORED TO THE FIRST LINE ONLY (card 9f99e5b8, found independently by backend and Cybersec):
    # the marker used to fire from ANYWHERE in the comment (`re.M` + `.search()`), so a genuine
    # REVIEW that merely explains or quotes the convention further down -- even as a list item --
    # silenced itself. This is the dangerous direction (a real submission going unseen), unlike a
    # false ARM which just costs a wasted look.
    t "INFO-ONLY on a LATER line (explaining the convention) does NOT silence a real REVIEW" "ALLOW:no-verdict" cybersec <<< '[{"author":"backend2","created_at":100,"content":"REVIEW -- kesz, commit ac792b3b.\nINFO-ONLY: ez csak pelda arra, hogyan kell jelolni egy tenyleg info-only kommentet."}]'
    t "INFO-ONLY as a later list item still does NOT silence" "ALLOW:no-verdict" cybersec <<< '[{"author":"backend2","created_at":100,"content":"Frissites a kartyahoz, uj commit 974509e3.\n- INFO-ONLY: ez csak egy pelda a szabalyra, nem sajat allitas."}]'
    # REGRESSION: a genuine INFO-ONLY comment on its OWN first line is unaffected by the anchor --
    # same fixture as the pinned case right above, re-asserted directly against is_submission.
    t "a genuine INFO-ONLY comment (first line) is still not a submission" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"backend","created_at":100,"content":"INFO-ONLY: baseline CI adat, futas-azonosito ffff9999"}]'
    # A leading BLANK line (a common paste artifact) must not defeat the anchor -- the declaration is
    # still the first REAL content in the comment, just not on line 1 literally.
    t "a leading blank line before INFO-ONLY still counts as the first line" "ADVISE-SKIP:no-review" cybersec <<< '[{"author":"backend","created_at":100,"content":"\nINFO-ONLY: baseline CI adat, futas-azonosito ffff9999"}]'
    # A fenced block containing the marker as its very first line, ahead of the REAL comment text,
    # must not swallow the real REVIEW that follows -- same quoting protection review_rx/gate_sha_rx
    # already have, now exercised for INFO-ONLY too.
    t "a fenced INFO-ONLY ahead of a real REVIEW does not silence it" "ALLOW:no-verdict" cybersec <<< '[{"author":"backend2","created_at":100,"content":"```\nINFO-ONLY: pelda a formatumra\n```\nREVIEW -- kesz, commit ac792b3b."}]'

    # DESIGNATION (card 5bc10089). dd() is d() plus GATE_LABELS/GATE_LINE, since designation is
    # per-card context the plain d() has no way to pass.
    dd() { # $1=label $2=expected-prefix $3=expected-exit $4=agent $5=GATE_LABELS $6=GATE_LINE
      local got st
      got="$(GATE_LABELS="$5" GATE_LINE="$6" bash "$0" decide "$4" <<< "$SELFTEST_JSON")" && st=0 || st=$?
      if [[ "$got" == "$2"* && "$st" == "$3" ]]; then echo "  ok   $1 -> $got (exit $st)"
      else echo "  FAIL $1 -> got '$got' exit $st, expected '$2'* exit $3"; fail=1; fi
    }
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"}]'
    dd "designation: labels name the agent -> unaffected"      "ALLOW:no-verdict"      0 cybersec "qa,cybersec" ""
    dd "designation: labels name OTHER agents -> excluded"     "ADVISE-SKIP:not-designated" 8 cybered "qa,cybersec" ""
    dd "designation: gate-line names the agent -> unaffected"  "ALLOW:no-verdict"      0 cybersec "" "QA + Cybersec (RBAC-akciok)"
    dd "designation: gate-line names OTHER agents -> excluded" "ADVISE-SKIP:not-designated" 8 cybered "" "QA + Cybersec (RBAC-akciok)"
    dd "designation: no labels, no gate-line -> unaffected"    "ALLOW:no-verdict"      0 cybered "" ""
    # Real case, card 2b7fe8ee: "Gate: QA." names only QA -> cybered excluded.
    dd "designation: 2b7fe8ee-shape, Gate: QA. excludes cybered" "ADVISE-SKIP:not-designated" 8 cybered "" "QA."
    dd "designation: 2b7fe8ee-shape, QA itself is unaffected"    "ALLOW:no-verdict"      0 qa "" "QA."
    # Real case, card 6d46c7d3: names QA + a Cybersec re-check, not Cybered. This is the counter-
    # example fullstack measured (comment 10118): Cybered found the blocking finding on this exact
    # card despite not being named. MikroB decided anyway (msg 9850) -- exclusion only silences the
    # passive NUDGE, it does not and cannot stop an agent's own initiative, which is what actually
    # happened here. Encoded as a test, not a footnote, so a reader hits the tradeoff on purpose.
    dd "designation: 6d46c7d3-shape EXCLUDES cybered (known, accepted tradeoff)" "ADVISE-SKIP:not-designated" 8 cybered "" "QA (a blokkolo ketto), Cybersec ujra-nezi telepites elott."
    # Labels take priority over a conflicting gate-line.
    dd "designation: labels override a conflicting gate-line"  "ALLOW:no-verdict"      0 cybered "cybered" "QA only, nothing else"
    # QA/QA2 symmetry: naming either designates both.
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"}]'
    dd "designation: Gate: QA. also designates qa2 (twin)"     "ALLOW:no-verdict"      0 qa2 "" "QA."
    dd "designation: a QA2-only label also designates qa"      "ALLOW:no-verdict"      0 qa "qa2" ""
    # CYBERSEC/CYBERSEC2 symmetry (card 21abfe0b): naming either designates both.
    dd "designation: Gate: WhiteHat. also designates cybersec2 (twin)" "ALLOW:no-verdict" 0 cybersec2 "" "QA + WhiteHat."
    dd "designation: a cybersec2-only label also designates cybersec" "ALLOW:no-verdict"  0 cybersec "cybersec2" ""
    # Unrecognized free text (no gate keyword at all) must not accidentally exclude everyone.
    dd "designation: unparseable gate-line -> no exclusion"    "ALLOW:no-verdict"      0 cybered "" "see the linked design doc"

    # CLAUSE-SCOPED DESIGNATION (card 55af560d): the excluded gate is named BY NAME inside its
    # own exclusion reasoning, which a whole-line scan reads as a designation. Real cases.
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"}]'
    dd "designation: 241532d8-shape, excluded gate named in its own parenthetical reasoning -> still excluded" \
       "ADVISE-SKIP:not-designated" 8 cybered "" \
       "QA + Cybersec (a kartya uj UNAUTH statikus route-ot vezet be, ami fajlnevet vesz at az URL-bol -- trust boundary, ezert Cybersec, nem Cybered)."
    dd "designation: 241532d8-shape, the ACTUALLY-designated gate is unaffected" \
       "ALLOW:no-verdict" 0 cybersec "" \
       "QA + Cybersec (a kartya uj UNAUTH statikus route-ot vezet be, ami fajlnevet vesz at az URL-bol -- trust boundary, ezert Cybersec, nem Cybered)."
    dd "designation: 35533cca-shape, excluded gate named in a trailing exclusion sentence -> still excluded" \
       "ADVISE-SKIP:not-designated" 8 cybersec "" \
       "QA + Cybered (Cybered a 9f74a0da 8232-es kommentjeben EXPLICIT utokort kert magara az ELESITESRE -- a dry-run-ra kapott GO nem fedi az elo hatast). Cybersec kimarad: az elesites nem nyit uj tamadasi feluletet, a beadasi utat (POST /api/agents/<agent>/compact, panel-mutex, token headerfile-bol) mar lefedte a 9f74a0da-n."
    dd "designation: 35533cca-shape, the ACTUALLY-designated gate is unaffected" \
       "ALLOW:no-verdict" 0 cybered "" \
       "QA + Cybered (Cybered a 9f74a0da 8232-es kommentjeben EXPLICIT utokort kert magara az ELESITESRE -- a dry-run-ra kapott GO nem fedi az elo hatast). Cybersec kimarad: az elesites nem nyit uj tamadasi feluletet, a beadasi utat (POST /api/agents/<agent>/compact, panel-mutex, token headerfile-bol) mar lefedte a 9f74a0da-n."

    # MULTI-AGENT GATE LINE (card aa837c5b, Cybersec msg 18949). Truncating at the first "(" threw
    # away every name after it, so the SECOND designated gate read as not-designated -- and that is
    # the one verdict which leaves no skip comment, so the card would vanish from the sweep with
    # nothing to show. Both named gates must be designated, and an unnamed one must still not be.
    SELFTEST_JSON='[{"author":"backend","created_at":100,"content":"REVIEW"}]'
    dd "aa837c5b: multi-agent gate line designates the FIRST named gate" \
       "ALLOW:no-verdict" 0 qa "" \
       "QA (funkcionalis lefedettseg, regresszio), Cybersec (uj unauth endpoint, trust boundary)"
    dd "aa837c5b: THE DEFECT -- it also designates the SECOND, after the first parenthetical" \
       "ALLOW:no-verdict" 0 cybersec "" \
       "QA (funkcionalis lefedettseg, regresszio), Cybersec (uj unauth endpoint, trust boundary)"
    dd "aa837c5b: a gate named NOWHERE on that line is still excluded" \
       "ADVISE-SKIP:not-designated" 8 cybered "" \
       "QA (funkcionalis lefedettseg, regresszio), Cybersec (uj unauth endpoint, trust boundary)"
    # The control that keeps the two halves of the fix honest: paren removal alone would reopen the
    # trailing-sentence exclusion, and the sentence cut alone is the bug above. This line has BOTH
    # shapes at once -- a name after a parenthetical, and an exclusion in a trailing sentence.
    dd "aa837c5b: name after a parenthetical AND a trailing exclusion sentence, together" \
       "ALLOW:no-verdict" 0 cybersec "" \
       "QA (funkcionalis), Cybersec (trust boundary). Cybered kimarad: nincs publikus write path."
    dd "aa837c5b: ...and the trailing-sentence exclusion still excludes" \
       "ADVISE-SKIP:not-designated" 8 cybered "" \
       "QA (funkcionalis), Cybersec (trust boundary). Cybered kimarad: nincs publikus write path."

    # GATE_LINE EXTRACTION (card 84fd2839, Cybered's finding on 5bc10089): a description can carry
    # MORE THAN ONE "Gate: ..." line -- an earlier tier decision superseded by a later one, appended
    # rather than edited in place. _extract_gate_line must return the LAST one, not the first. These
    # exercise the SAME function `check` calls against a real /api/kanban array, not a re-implementation.
    e() { # $1=label $2=expected-output $3=cardId, stdin=cards JSON array
      local got
      got="$(_extract_gate_line "$3")"
      if [[ "$got" == "$2" ]]; then echo "  ok   $1 -> '$got'"
      else echo "  FAIL $1 -> got '$got', expected '$2'"; fail=1; fi
    }
    e "single Gate: line -> that line" "QA + Cybersec" c1 <<< '[{"id":"c1","description":"intro text\nGate: QA + Cybersec\nmore text"}]'
    e "two Gate: lines -> the LAST (newest), not the first" "QA + Cybersec + Cybered (current)" c1 <<< '[{"id":"c1","description":"Gate: QA only\n\nFRISSITVE (MikroB): a scope bovult.\nGate: QA + Cybersec + Cybered (current)"}]'
    e "no Gate: line at all -> empty" "" c1 <<< '[{"id":"c1","description":"no gate line here"}]'
    e "card id not found in the array -> empty" "" c2 <<< '[{"id":"c1","description":"Gate: QA"}]'
    e "case-insensitive and indented Gate: line" "Cybered" c1 <<< '[{"id":"c1","description":"  gate:   Cybered"}]'
    # Real incident, card 165ff1af (2026-08-13): "Gate:" embedded mid-paragraph, preceded by a
    # space not a newline. A line-start-anchored regex used to miss this entirely (empty GATE_LINE
    # -> no designation exclusion -> Cybersec nudged 8x on a QA-only card).
    e "mid-paragraph Gate: (no preceding newline)" "QA. (funkcionalis lefedettseg, nincs trust-boundary erintes)" c1 <<< '[{"id":"c1","description":"MemoryRouter routing context. Gate: QA. (funkcionalis lefedettseg, nincs trust-boundary erintes)"}]'

    # SINGLE-SOURCE SUBCOMMAND (card a8b94a18): exercises the actual `extract-gate-line` CLI path
    # a caller like fleet-nudger.sh uses -- not `_extract_gate_line` called in-process like every
    # `e` case above, but a real subprocess invocation of this script, so a wiring mistake in the
    # case-statement branch itself (wrong var, missing exit, swallowed stdin) would show up here
    # even though it never would in the in-process calls above.
    ecmd() { # $1=label $2=expected-output $3=cardId, stdin=cards JSON array
      local got
      got="$(bash "$0" extract-gate-line "$3")"
      if [[ "$got" == "$2" ]]; then echo "  ok   $1 -> '$got'"
      else echo "  FAIL $1 -> got '$got', expected '$2'"; fail=1; fi
    }
    ecmd "extract-gate-line subcommand, single Gate: line" "QA + Cybersec" c1 <<< '[{"id":"c1","description":"Gate: QA + Cybersec"}]'
    # Real incident, card a8b94a18 (2026-08-14): 51e8532e's Gate line names only QA + Cybersec,
    # Cybered is not mentioned anywhere -- yet the nudger woke Cybered on it twice. The root cause
    # was designated_from_gate_line's whole-line scan (fixed by card 55af560d, same session as this
    # subcommand), not the extraction regex itself -- but pin the FULL real card text end to end
    # here too, through the same subcommand fleet-nudger.sh now calls, so a future regression in
    # either half of the pipeline is caught by the one case shaped like the actual incident.
    ecmd "51e8532e-shape: extract-gate-line returns the real Gate line" \
      "QA + Cybersec (ar-modositas penz-erinto muvelet; ha (c), akkor audit-naplo is kell hozza)" c1 <<< \
      '[{"id":"c1","description":"Az efb16033-bol kihagyva.\n\nGate: QA + Cybersec (ar-modositas penz-erinto muvelet; ha (c), akkor audit-naplo is kell hozza)"}]'
    dd "51e8532e-shape: cybered is excluded end to end (card a8b94a18)" "ADVISE-SKIP:not-designated" 8 cybered "" \
      "QA + Cybersec (ar-modositas penz-erinto muvelet; ha (c), akkor audit-naplo is kell hozza)"
    dd "51e8532e-shape: cybersec (the actually-designated gate) is unaffected" "ALLOW:no-verdict" 0 cybersec "" \
      "QA + Cybersec (ar-modositas penz-erinto muvelet; ha (c), akkor audit-naplo is kell hozza)"

    # _extract_status (card d6aa0135): the function `check` calls to answer "is this card already
    # done/archived", exercised directly against a real bulk /api/kanban shape.
    es() { # $1=label $2=expected-status $3=expected-archived $4=cardId, stdin=cards JSON array
      local got got_status got_archived
      got="$(_extract_status "$4")"
      got_status="${got%%$'\t'*}"; got_archived="${got#*$'\t'}"
      if [[ "$got_status" == "$2" && "$got_archived" == "$3" ]]; then
        echo "  ok   $1 -> status='$got_status' archived='$got_archived'"
      else
        echo "  FAIL $1 -> got status='$got_status' archived='$got_archived', expected status='$2' archived='$3'"; fail=1
      fi
    }
    es "a done card reports its status" "done" "" c1 <<< '[{"id":"c1","status":"done"}]'
    es "an archived card also reports archived=1" "done" "1" c1 <<< '[{"id":"c1","status":"done","archived_at":1786000000}]'
    es "a waiting card reports status, no archived flag" "waiting" "" c1 <<< '[{"id":"c1","status":"waiting"}]'
    es "card id not found in the array -> both empty (fail-open)" "" "" c2 <<< '[{"id":"c1","status":"done"}]'

    # --- ROUND CAP, _round_decide (rule 4h, card 98cd429e, F3 of d3ed36a4) -------------------
    rline() { printf '%s\n' "$1" | grep -m1 "^$2:" | cut -d: -f2-; }  # $1=full output $2=key
    r() { # $1=label $2=agent $3=ROUND $4=PREV-BLOCKING $5=PREV-ADVISORY $6=ESCALATE, stdin=comments json
      local out got_round got_blk got_adv got_esc
      out="$(_round_decide "$2")"
      got_round="$(rline "$out" ROUND)"; got_blk="$(rline "$out" PREV-BLOCKING)"
      got_adv="$(rline "$out" PREV-ADVISORY)"; got_esc="$(rline "$out" ESCALATE)"
      if [[ "$got_round" == "$3" && "$got_blk" == "$4" && "$got_adv" == "$5" && "$got_esc" == "$6" ]]; then
        echo "  ok   $1 -> round=$got_round blocking=$got_blk advisory=$got_adv escalate=$got_esc"
      else
        echo "  FAIL $1 -> got round=$got_round blocking=$got_blk advisory=$got_adv escalate=$got_esc, expected round=$3 blocking=$4 advisory=$5 escalate=$6"; fail=1
      fi
    }
    r "no prior verdict at all -> round 1, nothing to carry" cybersec 1 0 0 no <<< '[]'
    r "a REVIEW (not a verdict) does not count as a round" cybersec 1 0 0 no <<< '[{"author":"backend","created_at":100,"content":"REVIEW -- kesz"}]'
    r "a verdict by ANOTHER agent does not count toward this agent round" cybersec 1 0 0 no <<< '[{"author":"qa","created_at":100,"content":"QA PASS"}]'
    r "one prior verdict -> round 2, a clean GO carries nothing" cybersec 2 0 0 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO"}]'
    r "labeled BLOKKOLO + JAVASLAT both extracted from the latest NO-GO" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nBLOKKOLO: injekcio lehetoseg a login mezoben\nJAVASLAT: logoljuk a sikertelen probalkozast is"}]'
    # FAIL-SAFE DEFAULT (rule 4h): a NO-GO/FAIL that labels NOTHING still names a problem -- the
    # whole body counts as one unlabeled, therefore BLOCKING, finding.
    r "unlabeled NO-GO -> fail-safe: whole body is ONE blocking finding" cybersec 2 1 0 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nvan egy nem jelolt sql injekcio a login vegponton"}]'
    r "unlabeled GO -> nothing to escalate (no problem named)" cybersec 2 0 0 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nmindent lattam, tiszta."}]'
    # Each paired with a JAVASLAT line (advisory>0) so the fail-safe branch (zero labels at all)
    # cannot vacuously produce the same blocking=1 count -- blocking_rx itself must match the label.
    r "accented BLOKKOLO (O-acute) recognized" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nBLOKKOLÓ: ekezetes jeloles is mukodik\nJAVASLAT: a masik lelet csak javaslat"}]'
    r "non-accented ascii BLOKKOLO recognized too" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nBLOKKOLO: ekezet nelkuli jeloles is mukodik\nJAVASLAT: a masik lelet csak javaslat"}]'
    r "a list-marker prefix on the label still counts" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\n- BLOKKOLO: listajel is szamit\nJAVASLAT: a masik lelet csak javaslat"}]'
    # M1 (cybersec2 44321 on d3ed36a4, card 24777c8c): P4 regression -- numbered blockers plus a
    # plain advisory used to vanish entirely (PREV-BLOCKING:0) because one recognized label
    # elsewhere switched the old fail-safe off without actually counting the numbered lines.
    r "P4 regression: numbered BLOKKOLO lines + plain JAVASLAT -> both numbered blockers counted" cybersec 2 2 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\n1. BLOKKOLO: exploitable path A\n2. BLOKKOLO: exploitable path B\nJAVASLAT: rename a variable"}]'
    # J-1 (cybersec NO-GO 44449, pin gap): a single blocker gives blocking=1 whether recognized by
    # blocking_rx or collapsed by the whole-body fallback, so a lone-blocker case cannot distinguish
    # the two paths and survives a mutant that breaks recognition (P3). Paired with a plain JAVASLAT
    # line: recognition gives advisory=1, the fallback (which clears both lists before rebuilding
    # blocking from the whole body) gives advisory=0 -- the two paths now diverge.
    r "indented BLOKKOLO (two leading spaces) still counts" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\n  BLOKKOLO: behuzott sor\nJAVASLAT: egy javaslat is van"}]'
    r "blockquoted JAVASLAT (> prefix) still counts" cybersec 2 0 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\n> JAVASLAT: idezett javaslat"}]'
    r "bold-wrapped BLOKKOLO (closing ** before colon) still counts" cybersec 2 1 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\n**BLOKKOLO**: felkover jeloles\nJAVASLAT: meg egy javaslat"}]'
    # Structural fail-safe control (M1 Fix-Direction b): a mid-line label ("Severity HIGH BLOKKOLO:
    # ...", not at the start of the line) is not accepted by the strict line-anchored regex, but it
    # DOES carry the BLOKKOL token -- it must not just vanish while a sibling recognised JAVASLAT
    # line keeps the old per-finding fail-safe from firing. The whole body falls back to ONE
    # blocking item instead of silently losing the orphan line's finding.
    r "a mid-line BLOKKOLO (not line-anchored) alongside a real JAVASLAT falls back to whole-body blocking" cybersec 2 1 0 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nSeverity HIGH BLOKKOLO: nem sor elejen van a jeloles\nJAVASLAT: ez felismert"}]'
    # F-1 (cybersec NO-GO 44449 on card 24777c8c): an intro sentence that merely NAMES the labels
    # in prose, without a trailing colon, must NOT trip the orphan-token fail-safe -- a correctly
    # labelled verdict keeps its real blocking/advisory count. Proven red on the pre-fix bare
    # substring token (BLOKKOL|JAVASLAT, case-insensitive): "BLOKKOLO)" and "JAVASLAT." on the intro
    # line both matched, collapsing blocking=2/advisory=1 to blocking=0/advisory=0.
    r "F-1: prose intro naming the labels (no colon) does not collapse real blockers+advisory" cybersec 2 2 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nRule 4h round 1 of 3: every blocking finding is listed below (BLOKKOLO), the rest is JAVASLAT.\nBLOKKOLO: first real blocker\nBLOKKOLO: second real blocker\nJAVASLAT: one real advisory"}]'
    # Only the LATEST verdict feeds PREV-BLOCKING/PREV-ADVISORY -- an older round's list is not
    # re-carried forward by this function (the caller, per the rule text, only re-verifies the
    # immediately preceding round's list, not every round ever posted).
    r "only the LATEST verdict's labels are reported, not an older one" cybersec 3 0 1 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nBLOKKOLO: regi lelet, mar nem a legfrissebb kor"},{"author":"cybersec","created_at":200,"content":"CYBERSEC NO-GO\nJAVASLAT: csak ez az uj kor szamit"}]'
    r "fenced BLOKKOLO inside own verdict is stripped before counting" cybersec 2 0 0 no <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO\nPelda a konvenciora:\n```\nBLOKKOLO: ez csak pelda a szoveg kozepen\n```"}]'
    r "three prior verdicts on this card -> the 4th run must escalate" cybersec 4 0 0 yes <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO\nBLOKKOLO: elso kor"},{"author":"cybersec","created_at":200,"content":"CYBERSEC NO-GO\nBLOKKOLO: masodik kor"},{"author":"cybersec","created_at":300,"content":"CYBERSEC GO"}]'
    r "unparseable stdin fails open to round 1, no escalation" cybersec 1 0 0 no <<< 'not json at all'

    # SUBCOMMAND WIRING (same reasoning as ecmd above): exercise the real round-decide CLI path,
    # not just _round_decide called in-process, so a mistake in the case-statement branch itself
    # (wrong exit code, swallowed stdin) is caught here too.
    rdcmd() { # $1=label $2=agent $3=expected exit code, stdin=comments json
      local rc
      bash "$0" round-decide "$2" > /dev/null && rc=0 || rc=$?
      if [[ "$rc" == "$3" ]]; then echo "  ok   $1 -> exit $rc"
      else echo "  FAIL $1 -> exit $rc, expected $3"; fail=1; fi
    }
    rdcmd "round-decide subcommand: ESCALATE:no exits 0" cybersec 0 <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC GO"}]'
    rdcmd "round-decide subcommand: ESCALATE:yes exits 9" cybersec 9 <<< '[{"author":"cybersec","created_at":100,"content":"CYBERSEC NO-GO"},{"author":"cybersec","created_at":200,"content":"CYBERSEC NO-GO"},{"author":"cybersec","created_at":300,"content":"CYBERSEC NO-GO"}]'

    [[ $fail -eq 0 ]] && { echo "selftest: PASS"; exit 0; } || { echo "selftest: FAIL"; exit 1; }
    ;;

  *)
    echo "usage: $0 {check <cardId> <agent>|decide <agent>|round-check <cardId> <agent>|round-decide <agent>|extract-gate-line <cardId>|selftest}" >&2; exit 2 ;;
esac
