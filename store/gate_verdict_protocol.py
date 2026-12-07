"""Single source of truth: would ANY real consumer that reads a kanban comment as fleet protocol
(a round-opening REVIEW, a Gate-SHA citation, a Fix-Direction line, a Supersedes line, a
VISSZAVONVA/RETRACTED marker, a MikroB GATE-KIJELOLES designation, or a QA/CYBERSEC/CYBERED
PASS/FAIL/GO/NO-GO verdict) read this text that way?

Card 2e10de7c, MikroB's stop-rule decision after three rounds of src/web/kanban-gate-completeness-
guard.ts's own TS regex classifier drifting from the real Python readers it was supposed to mirror
(CYBERED NO-GO 42713/42731, CYBERSEC NO-GO 42729 -- each round fixed the shapes the gate found and
the next gate found three more). Rather than attempt a fourth re-synced copy, this module answers
the question ONCE, by calling the real readers' own regex objects -- never by retyping them -- so
there is nothing left to drift.

Composed from:
  - gate_verdict_tokens.VERDICT_RE / FIX_DIRECTION_LINE_RE (the shared vocabulary module both
    gate-closure-check.py and this file import).
  - gate-closure-check.py's own `_LEAD_SKIP`, `_REVIEW_OPEN`, `_GATE_SHA_LINE`,
    `_RETRACTION_LINE`, `_GATE_DESIGNATION_LINE` (loaded via importlib, same pattern
    landing-review-gate-sha-parse.py already uses for this exact hyphenated-filename problem).
  - landing-gate-verdict-parse.py's own `PASS`, `FAIL`, `SUPERSEDES_LINE` (loaded the same way).

TS ingress (src/web/auth-gate.ts, via the CLI wrapper gate-verdict-protocol-check.py in this same
directory) calls `looks_like_protocol()` instead of maintaining a parallel classifier.
"""
import importlib.util
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)  # gate-closure-check.py's own `import gate_author_role` needs this

from gate_verdict_tokens import VERDICT_RE, FIX_DIRECTION_LINE_RE  # noqa: E402


def _load(module_name, filename):
    spec = importlib.util.spec_from_file_location(module_name, os.path.join(_HERE, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_gcc = _load("gate_closure_check", "gate-closure-check.py")
_lgvp = _load("landing_gate_verdict_parse", "landing-gate-verdict-parse.py")


def looks_like_protocol(text):
    """True if any real consumer would read `text` as fleet protocol -- a round-opening REVIEW, a
    Gate-SHA line, a Fix-Direction line, a Supersedes line, a RETRACTED/VISSZAVONVA marker, a
    GATE-KIJELOLES designation, or a PASS/FAIL/GO/NO-GO verdict (by either of the two readers that
    each recognise a slightly different verdict shape -- gate-closure-check.py's VERDICT_RE, which
    tolerates an optional `GATE`/`VERDICT` word and `Gate-SHA:`/`Skills:` lead-skip, and
    landing-gate-verdict-parse.py's PASS/FAIL, which is first-line-only but also recognises the
    WHITEHAT/REDHAT `GO`/`NO-GO` display aliases). Non-string input is never protocol (nothing to
    classify)."""
    if not isinstance(text, str):
        return False

    # CYBERED NO-GO 43733 (MEDIUM): kanban-verdicts.ts:111 and every `^.../im` regex this module
    # relies on are matched against text where JS's `^`/`$` (multiline) treat LF, CR, U+2028 LINE
    # SEPARATOR and U+2029 PARAGRAPH SEPARATOR all as line breaks (the ECMAScript LineTerminator
    # set). Python's `re.MULTILINE` only ever treats `\n` as a line break -- measured: for
    # "... Fix-Direction: ...", JS's `^Fix-Direction` matches right after the U+2028, Python's
    # does not. Normalising every JS LineTerminator to `\n` up front makes every `^`/`$`/MULTILINE
    # check below agree with the real consumers, instead of patching each regex separately.
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace(" ", "\n").replace(" ", "\n")

    skip_end = _gcc._LEAD_SKIP.match(text).end()
    body = text[skip_end:]

    if _gcc._REVIEW_OPEN.match(body):
        return True
    if VERDICT_RE.match(body):
        return True
    if _gcc._GATE_SHA_LINE.search(text):
        return True
    if FIX_DIRECTION_LINE_RE.search(text):
        return True
    if _gcc._RETRACTION_LINE.search(text):
        return True
    if _gcc._GATE_DESIGNATION_LINE.search(text):
        return True

    first_line = text.strip().split("\n", 1)[0].strip()
    if _lgvp.PASS.match(first_line) or _lgvp.FAIL.match(first_line):
        return True
    if _lgvp.SUPERSEDES_LINE.search(text):
        return True

    return False
