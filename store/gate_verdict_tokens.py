"""THE verdict-token vocabulary -- one source, so gate-closure-check.py and any future importer
cannot drift apart on what counts as a gate verdict word (card ec34c025, rescope point 5 of
ed332869's shared-contract scope).

This module owns exactly what rule 4c of the root CLAUDE.md fixes: the gate NAMES (QA, CYBERSEC,
WHITEHAT, CYBERED, REDHAT -- the last two are display-name aliases, card cf0a8c0b), the OUTCOME
words (PASS, FAIL, GO, NO-GO), and which outcomes PASS. gate-closure-check.py previously defined
its own copy of the regex and the PASSING set; this card moves that copy here and gate-closure-
check.py now imports it. Migrating the OTHER files that carry their own copy of this vocabulary
(kanban-gate-completeness-guard.ts, landing-gate-verdict-parse.py, nmr-rederive.py,
gate-pretriage-candidates.py, gate-dispatch-check.sh, heartbeat-scriptfirst.sh) is explicitly out
of scope here -- MikroB's rescope names them as later cards (F5/F7/F8) precisely so no single card
has to touch every consumer at once.

The verdict must be the comment's OPENING word (rule 4c), with an optional `Gate-SHA:`/`Skills:`
header line allowed first -- the caller applies that lead-skip itself (gate-closure-check.py's
own `_LEAD_SKIP`), because that convention is about COMMENT STRUCTURE, not the token vocabulary
this module owns.

`(?![-\\w])` rather than `\\b`: `\\b` matches between the S of PASS and the hyphen of
"QA PASS-eligible", so a builder's own "QA PASS-eligible" line would parse as a QA verdict.

CYBERED NO-GO 43733 (R-1/F-1, HIGH): the trailing `\\w` in that lookahead must be ASCII-only, NOT
Python's default Unicode `\\w`. The real consumers this vocabulary feeds -- JS/TS code
(kanban-gate-completeness-guard.ts's ANCHORED_VERDICT_RX, called directly on raw, uncanonicalised
comment content from kanban-card-landings-guard.ts, kanban-gate-bounce-guard.ts and this file's own
`latestCommentVerdict`) -- use JavaScript's native `\\w`, which is ALWAYS `[A-Za-z0-9_]`, regardless
of what character follows. Measured: for raw text "QA PASS\\uff21" (fullwidth Latin A right after
PASS, no separating space), the JS regex `(?![-\\w])` sees `\\uff21` as a NON-word character (JS
`\\w` cannot see it at all) and matches -- JS reads the comment as a genuine "QA PASS" verdict. The
OLD version of this regex, with Python's Unicode-aware `\\w`, saw the SAME `\\uff21` as A word
character (it is a Letter in Unicode) and refused to match -- this module said "not a verdict" for
text the real consumer already treats as one. A shared-token forger exploiting exactly this gap
(1062 code points NFKC-fold to an ASCII `\\w` char, 4248 shape-variants measured by CYBERED) could
post a comment that reads as a real PASS/GO/NO-GO to every downstream consumer while this module's
own classifier (gate_verdict_protocol.py, which answers "would ANY consumer read this as protocol")
said no, letting the forgery bypass the per-agent-key requirement meant to protect exactly this
content category. Fix: spell the ASCII word-character class out explicitly, so this regex's
boundary semantics are IDENTICAL to the JS one it mirrors, not merely similarly-named.

CYBERSEC NO-GO 43746 (R-1b/F-1b, HIGH, round 4): spelling the class as `[A-Za-z0-9_]` was not
enough on its own, because this whole pattern compiles with `re.IGNORECASE`, and Python's
Unicode-aware case folding under `IGNORECASE` makes that *literal ASCII* class also match U+017F
LATIN SMALL LETTER LONG S (case-folds to "s") and U+212A KELVIN SIGN (case-folds to "k") -- both
outside the class's own alphabet, but still recognised by the IGNORECASE-aware matcher as
case-variants of "s"/"k". The TS pre-filter's NFKC canonicalisation *also* folds both of those
characters down to plain ASCII "s"/"k" before classifying, so both Python and TS say "not a word
character here, not a verdict" for "QA PASS\\u017f" -- while the real JS consumer's `\\w`, being
ASCII-only and NOT Unicode-case-aware the same way, still does not see `\\u017f` or `\\u212a` as a
`[A-Za-z0-9_]` character (JS `\\w` is literally `[A-Za-z0-9_]`, no case-folding reinterpretation
applies to code points outside that set) and reads the comment as a real verdict. Measured:
`(?![\\-A-Za-z0-9_])(?i)` lets `PASS\\u017f` and `PASS\\u212a` both fail to match the base pattern
(lookahead says "yes, word char, no boundary"), where the real JS boundary says there IS one. Fix:
scope the lookahead's character class OFF from `IGNORECASE` with `(?-i:...)`, so it is matched as
literal ASCII bytes only, with no case-folding reinterpretation -- identical to what `\\w` means in
JS, where no such reinterpretation exists for any code point.
"""
import re

GATE_NAMES = ("QA", "CYBERSEC", "WHITEHAT", "CYBERED", "REDHAT")
OUTCOME_WORDS = ("PASS", "FAIL", "GO", "NO-GO")
PASSING = frozenset({"PASS", "GO"})

# `(?!(?-i:[\\-A-Za-z0-9_]))`, not `(?![\\-A-Za-z0-9_])` or `(?![-\\w])`: see the module docstring
# (CYBERED NO-GO 43733 R-1/F-1, CYBERSEC NO-GO 43746 R-1b/F-1b). The `(?-i:...)` scope turns OFF
# this whole pattern's `re.IGNORECASE` for just the lookahead's class, so it matches only the
# literal ASCII bytes A-Za-z0-9_- with no Unicode case-folding reinterpretation (which is what let
# U+017F/U+212A slip through when the class was merely spelled out but still IGNORECASE-scoped).
VERDICT_RE = re.compile(
    r"^\s*(QA|CYBERSEC|WHITEHAT|CYBERED|REDHAT)(\d*)(?:[ \t]*(?:GATE|VERDICT))?[ \t]*(?::[ \t]*)?(PASS|FAIL|GO|NO-GO)(?!(?-i:[\-A-Za-z0-9_]))",
    re.IGNORECASE,
)

# FIX_DIRECTION_LINE_RE (card 2e10de7c, MikroB's stop-rule architecture decision): until now this
# line had only a TS-side definition (kanban-verdicts.ts's FIX_DIRECTION_LINE_RX,
# authorStatedFixDirection), so a Python reader asking "is this line protocol-shaped" had nothing
# to import for it -- exactly the kind of second-copy risk this module exists to avoid for the
# verdict vocabulary above. Promoted here, same pattern (`re.MULTILINE`, case-insensitive, `.`
# matches no newline so it only ever captures one line), so gate_verdict_protocol.py (and any
# future Python reader) uses the SAME regex the TS side does, not a redrawn one. Unicode-aware by
# construction, same as VERDICT_RE: Python's `\s` already matches the confusable-space class the
# TS side's canonicalisation step had to add by hand.
#
# CYBERSEC NO-GO 43734/43746 (F-2/F-2b, MEDIUM): the WORD-TO-COLON gap (between "Fix-Direction" and
# ":") was `[ \t]*` here -- only horizontal whitespace -- but the real consumer
# (kanban-verdicts.ts:111, `/^\s*Fix-Direction\s*:\s*(.+)$/im`) uses `\s*` there too, which in JS
# also matches LF, CR, U+2028 and U+2029. gate_verdict_protocol.looks_like_protocol() normalises
# every JS LineTerminator to `\n` before calling this regex (closing the LINE-START `^\s*` gap),
# but a LineTerminator sitting BETWEEN "Fix-Direction" and the colon becomes a literal `\n`, which
# `[ \t]*` does not match -- so "Fix-Direction<LF>: pin" was read as a Fix-Direction line by the
# real JS consumer but not by this regex. Changed the word-to-colon gap to `\s*` (which, after the
# LineTerminator normalisation upstream, also matches the now-literal `\n`), mirroring the real
# consumer's gap exactly instead of only its line-start whitespace.
FIX_DIRECTION_LINE_RE = re.compile(r"^[ \t]*Fix-Direction\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE)
