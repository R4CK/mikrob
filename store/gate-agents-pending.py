#!/usr/bin/env python3
"""Which PRIMARY gate agents (qa/cybersec/cybered) are designated on a card but have not yet
posted their own verdict -- card 481b6aed (Restart protocol F2), the narrowest slice of the F1
plan (comment 41735 on 2658f4f8): agent-boot-reconcile.sh's existing "qualifying work" selector
only ever looks at a card's `assignee` field, and a gate agent is essentially never the assignee
of a card (it reads waiting+REVIEW cards and posts verdict comments) -- so the selector
structurally cannot ever decide "a gate agent should start", independent of how much gate work is
actually queued. This is a small, standalone, testable primitive the shell script calls per card,
not logic re-derived inline in a `python3 -c` block.

TWIN ROLES COLLAPSE TO ONE AGENT NAME (card 481b6aed scope note). gate_designation.designated_gates()
widens qa/qa2 and cybersec/cybersec2 together (rule 4's "capacity twins, only one reviews"), but
starting BOTH twins to cover one pending role would waste quota for no benefit -- only one of them
needs to answer. This script therefore only ever names the PRIMARY agent id per role (qa, cybersec,
cybered), never the *2 twin, regardless of which twin's name the card's labels/Gate: line uses.

A ROLE COUNTS AS ANSWERED IF *ANY* VERDICT-SHAPED COMMENT FOR IT EXISTS, author unchecked. This is
deliberately looser than gate-closure-check.py's own attribution rules (UNVERIFIED-AUTHOR,
sha-matching, etc.) -- this script answers a narrower question ("should boot-reconcile start this
agent again") not "is this card safe to close", and a FAIL counts as answered too: a FAILed gate's
own next step is the card going back to in_progress, not a restart loop here.

Input:  stdin = the card's comments JSON (`/api/kanban/<id>/comments` shape).
        argv[1] = GATE_LABELS (comma list, may be empty)
        argv[2] = GATE_LINE (free text, may be empty)
Output: comma-joined primary agent names still pending, "" if none or no designation. Always one
        line, exit 0 (a readout, not a gate on the gate -- same contract as gate-closure-check.py).
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gate_designation import designated_gates  # noqa: E402
from gate_verdict_tokens import VERDICT_RE  # noqa: E402
from gate_author_role import canonical_gate  # noqa: E402

_LEAD_SKIP = re.compile(r"^(?:\s*Gate-SHA:[^\n]*\n|\s*Skills:[^\n]*\n|\s*\n)*", re.IGNORECASE)
_SIBLING_SUFFIX = re.compile(r"\d+$")
_ROLE_TO_PRIMARY = {"QA": "qa", "CYBERSEC": "cybersec", "CYBERED": "cybered"}


def _role_of(designated_name):
    """Fold a GATE_AGENTS-shaped name (qa/qa2/cybersec/cybersec2/cybered) to its role (QA/
    CYBERSEC/CYBERED), the same fold gate_author_role.author_role applies to a comment's author."""
    return canonical_gate(_SIBLING_SUFFIX.sub("", designated_name).upper())


def voted_roles(comments):
    """Every gate ROLE with at least one verdict-opening comment, any author, any outcome."""
    roles = set()
    for c in comments or []:
        content = (c or {}).get("content")
        if not isinstance(content, str):
            continue
        body = content[_LEAD_SKIP.match(content).end():]
        m = VERDICT_RE.match(body)
        if m:
            roles.add(canonical_gate(m.group(1).upper()))
    return roles


def pending_agents(comments, gate_labels, gate_line):
    designated = designated_gates(gate_labels or "", gate_line or "")
    if not designated:
        return []
    designated_roles = {_role_of(n) for n in designated}
    missing_roles = designated_roles - voted_roles(comments)
    return sorted(_ROLE_TO_PRIMARY[r] for r in missing_roles if r in _ROLE_TO_PRIMARY)


def main():
    argv = sys.argv[1:]
    gate_labels = argv[0] if len(argv) > 0 else ""
    gate_line = argv[1] if len(argv) > 1 else ""
    if argv and argv[0] == "selftest":
        return _selftest()
    try:
        comments = json.load(sys.stdin)
    except Exception:
        print("")
        return
    comments = comments if isinstance(comments, list) else (comments or {}).get("comments") or []
    print(",".join(pending_agents(comments, gate_labels, gate_line)))


def _selftest():
    fail = 0

    def check(name, got, want):
        nonlocal fail
        if got == want:
            print("  ok   %s" % name)
        else:
            print("  FAIL %s -> got %r want %r" % (name, got, want))
            fail = 1

    # 1. designated QA+CYBERSEC, no verdicts yet -> both pending.
    check("no verdicts, both pending",
          pending_agents([], "", "Gate: QA + Cybersec"), ["cybersec", "qa"])

    # 2. cybersec already voted (NO-GO, any author) -> only qa pending.
    check("cybersec voted NO-GO, qa still pending",
          pending_agents([{"author": "cybersec", "content": "CYBERSEC NO-GO\nGate-SHA: abc1234"}],
                          "", "Gate: QA + Cybersec"),
          ["qa"])

    # 3. qa2 (the sibling) voted -> QA role satisfied, cybersec still pending. Twin collapse.
    check("qa2 (sibling) covers QA role",
          pending_agents([{"author": "qa2", "content": "QA2 PASS\nGate-SHA: abc1234"}],
                          "", "Gate: QA + Cybersec"),
          ["cybersec"])

    # 4. both voted -> nothing pending.
    check("both voted, nothing pending",
          pending_agents(
              [{"author": "qa", "content": "QA PASS\nGate-SHA: abc1234"},
               {"author": "cybersec", "content": "CYBERSEC GO\nGate-SHA: abc1234"}],
              "", "Gate: QA + Cybersec"),
          [])

    # 5. no designation at all (no labels, no Gate: line) -> nothing pending, not an exception.
    check("no designation -> empty, no crash", pending_agents([], "", ""), [])

    # 6. malformed Gate: line (no recognisable name at all) -> designated_gates() returns None,
    #    this must stay empty, not raise (the single most-likely failure named in the grilled
    #    plan on 2658f4f8, comment 41735's GRILLING VERDICT section).
    check("malformed Gate line -> empty, no crash",
          pending_agents([], "", "Gate: (see the linked card for details)"), [])

    # 7. labels take precedence over the line (gate_designation's own rule) -- a stale Gate:
    #    line naming RedHat must not add cybered when the LABELS say QA only.
    check("labels outrank a stale Gate: line",
          pending_agents([], "@qa", "Gate: QA + Cybered (stale prose)"), ["qa"])

    print("gate-agents-pending selftest: %s" % ("FAIL" if fail else "PASS"))
    sys.exit(fail)


if __name__ == "__main__":
    main()
