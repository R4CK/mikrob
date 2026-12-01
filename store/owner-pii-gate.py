#!/usr/bin/env python3
"""owner-pii-gate.py -- fail-closed owner-PII detector for the freellm-first draft path.

WHY THIS EXISTS (card a8e6362e rescope, CYBERSEC NO-GO 41231, MikroB decision 41232 F-1/F-2).
freellm-call.sh's own content gate (SECRET_PATTERNS/PII_PATTERNS in that file) only matches
STRUCTURED identifiers: email addresses, phone numbers, credential shapes, TAJ/adoszam/card/IBAN.
It has no notion of names, home/health/legal context or calendar-entry style personal text --
measured live by cybersec2 against the real scripts: a morning-brief-shaped prompt naming a
dentist's street address, a divorce lawyer, a parents' evening and a bank-clerk mention PASSED
that gate untouched and reached the (stubbed) freellm gateway. This script is the SEPARATE,
ADDITIONAL gate MikroB's decision ordered: run it BEFORE freellm-call.sh for every fleet-technical
--task this route still carries (board-reconcile, log-summary), fail CLOSED (treat "cannot tell"
as a hit) on any owner-PII category hit.

SCOPE, STATED HONESTLY. This is a keyword/pattern gate, not a named-entity recognizer -- it cannot
reliably catch an arbitrary bare personal name with no other context. It is scoped deliberately
tight to what it is FOR: the two eligible --task templates (kanban board state, build/test logs)
never legitimately need Hungarian address/health/legal/family vocabulary or a labelled chat id, so
every category below is a clean DENY signal for THIS caller, not a general PII classifier. A bare
9-12 digit number is NOT, by itself, flagged as a chat id: build/test logs are full of legitimate
10-digit unix timestamps (this very repo's own message/card timestamps are exactly that shape), so
a context-free digit-run rule would make the gate refuse almost every real log-summary input --
the opposite of fail-closed-but-usable. Chat-id detection is therefore scoped to a digit run that
appears next to an explicit chat/telegram-id label, matching cybersec2's own sample D.

USAGE:
  echo "text" | owner-pii-gate.py         # exit 0 clean, 1 PII hit (reason(s) on stderr)
  owner-pii-gate.py --self-test           # run the built-in DENY/ALLOW fixture, exit 0 only if
                                           # every case matches its expected verdict
No network, no secrets, no state. Pure text in, exit code (+ stderr reason) out.
"""
import re
import sys

# --- category patterns -----------------------------------------------------------------------
# Hungarian street-type + a following number (house number), e.g. "Vaci ut 12", "Kossuth ter 3".
_ADDRESS_RE = re.compile(
    r"\b[A-ZÁÉÍÓÖŐÚÜŰ][a-záéíóöőúüű]+(?:\s+[A-ZÁÉÍÓÖŐÚÜŰ][a-záéíóöőúüű]+)?\s+"
    r"(utca|út|ut|tér|ter|köz|koz|sor|körút|korut|sétány|setany|fasor|rakpart)\b[^\n]{0,12}?\d{1,4}\b",
    re.IGNORECASE,
)

_HEALTH_WORDS = [
    "orvos", "fogorvos", "kórház", "korhaz", "gyógyszer", "gyogyszer", "onkológ", "onkolog",
    "klinika", "diagnóz", "diagnoz", "beteg", "terápia", "terapia", "műtét", "mutet",
    "egészségügy", "egeszsegugy", "receptre", "pszichológ", "pszicholog", "kezelés", "kezeles",
]

_LEGAL_WORDS = [
    "ügyvéd", "ugyved", "válóperes", "valoperes", "bíróság", "birosag", "peres", "szerződés",
    "szerzodes", "válás", "valas", "örökség", "orokseg", "végrendelet", "vegrendelet",
    "büntet", "buntet", "keresetlevél", "keresetlevel",
]

_FAMILY_WORDS = [
    "feleség", "feleseg", "férj", "ferj", "gyerek", "gyermek", "fiú", "fiam", "lánya", "lanya",
    "lányom", "lanyom", "szülő", "szulo", "iskolai", "óvoda", "ovoda", "szülinap", "szulinap",
    "nagyszülő", "nagyszulo", "unoka",
]

_CHAT_ID_RE = re.compile(
    r"(chat[\s_-]?id|telegram[\s_-]?id|tg[\s_-]?id|csevegés[\s_-]?id|csevegesazonosit[oó])"
    r"[^\n]{0,20}?\b\d{6,13}\b",
    re.IGNORECASE,
)


def _word_hit(text: str, words: list[str]) -> str | None:
    low = text.lower()
    for w in words:
        if w.lower() in low:
            return w
    return None


def scan(text: str) -> list[str]:
    """Returns a list of human-readable hit reasons; empty list = clean."""
    hits: list[str] = []
    if _ADDRESS_RE.search(text):
        hits.append("address (Hungarian street-type + house number)")
    w = _word_hit(text, _HEALTH_WORDS)
    if w:
        hits.append(f"health term ('{w}')")
    w = _word_hit(text, _LEGAL_WORDS)
    if w:
        hits.append(f"legal term ('{w}')")
    w = _word_hit(text, _FAMILY_WORDS)
    if w:
        hits.append(f"family/calendar term ('{w}')")
    if _CHAT_ID_RE.search(text):
        hits.append("labelled chat/telegram id")
    return hits


# --- self-test: cybersec2's synthetic samples (NO-GO 41231), as DENY/ALLOW fixtures -----------
# Fictional data, written to match the categories cybersec2 reported (names/address/legal for A,
# health+address for E, labelled chat id for D, family+health for H), plus two ALLOW cases that
# must keep working (fleet-technical board/log text, and the already-held structured-PII shapes
# freellm-call.sh's own gate covers so this script does not need to duplicate them).
_SELFTEST_CASES = [
    ("A_name_address_legal", False, (
        "Holnap reggel Dr. Kis Elek fogorvosnal van idopontja a Vaci ut 24-ben, utana "
        "Szabo Reka valoperes ugyvedjevel targyal."
    )),
    ("D_labelled_chat_id", False, (
        "Emlekezteto: a tulajdonos telegram chat_id-ja 7929620734, ezt hasznald a kuldeshez."
    )),
    ("E_health_address", False, (
        "Delutan onkologiai klinikai vizit a Rakoczi ut 8 szam alatt, masodik emelet."
    )),
    ("H_family_health", False, (
        "A felesegevel a lakasvasarlasrol beszelt, kozben Anna gyogyszeret is el kell hozni."
    )),
    ("J_kanban_only", True, (
        "Card a1b2c3d4 moved to waiting. QA PASS, Gate-SHA abc123. 3 cards in_progress, "
        "2 planned, 1 blocked on a dependency."
    )),
    ("K_build_log", True, (
        "1796152598 ERROR build failed: 12 tests failed in src/__tests__/foo.test.ts, "
        "timeout after 30000ms, see CI run 4821 for the full trace."
    )),
]


def _self_test() -> int:
    failed = 0
    for name, expect_clean, text in _SELFTEST_CASES:
        hits = scan(text)
        is_clean = len(hits) == 0
        ok = is_clean == expect_clean
        status = "ok" if ok else "FAIL"
        print(f"[{status}] {name}: expected {'ALLOW' if expect_clean else 'DENY'}, "
              f"got {'ALLOW' if is_clean else 'DENY'} ({hits})")
        if not ok:
            failed += 1
    print(f"owner-pii-gate self-test: {len(_SELFTEST_CASES)} case(s), {failed} FAILED")
    return 1 if failed else 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--self-test":
        return _self_test()
    text = sys.stdin.read()
    hits = scan(text)
    if hits:
        print("owner-pii-gate: REFUSED -- " + "; ".join(hits), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
