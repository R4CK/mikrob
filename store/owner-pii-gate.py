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

# English street address: a house number (optional unit-letter suffix, e.g. "221B") followed by
# one or two capitalized words and a street-type suffix, e.g. "221B Baker Street", "42 Elm Avenue".
_ADDRESS_EN_RE = re.compile(
    r"\b\d{1,5}[A-Za-z]?\s+([A-Z][a-zA-Z]+\s+){1,2}"
    r"(Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Lane|Ln\.?|Drive|Dr\.?|Court|Ct\.?|Place|Pl\.?)\b"
)

# CYBERSEC NO-GO 41558 F-2 extended these lists with English equivalents and additional Hungarian
# inflected stems cybersec2 measured as NOT caught by the original Hungarian-only lists.
_HEALTH_WORDS = [
    "orvos", "fogorvos", "kórház", "korhaz", "gyógyszer", "gyogyszer", "onkológ", "onkolog",
    "klinika", "diagnóz", "diagnoz", "beteg", "terápia", "terapia", "műtét", "mutet",
    "egészségügy", "egeszsegugy", "receptre", "pszichológ", "pszicholog", "kezelés", "kezeles",
    "injekció", "injekcio", "szakorvos", "vérvétel", "vervetel", "ambulancia", "kemoterápia",
    "kemoterapia",
]
_HEALTH_WORDS_EN = [
    "dentist", "oncology", "oncologist", "chemo", "chemotherapy", "biopsy", "surgeon", "surgery",
    "therapist", "therapy", "diagnosis", "physician",
]

_LEGAL_WORDS = [
    "ügyvéd", "ugyved", "válóperes", "valoperes", "bíróság", "birosag", "peres", "szerződés",
    "szerzodes", "válás", "valas", "örökség", "orokseg", "végrendelet", "vegrendelet",
    "büntet", "buntet", "keresetlevél", "keresetlevel",
]
_LEGAL_WORDS_EN = [
    "divorce", "lawyer", "attorney", "custody", "alimony", "lawsuit", "litigation", "plaintiff",
    "defendant",
]

_FAMILY_WORDS = [
    "feleség", "feleseg", "férj", "ferj", "gyerek", "gyermek", "fiú", "fiam", "lánya", "lanya",
    "lányom", "lanyom", "szülő", "szulo", "iskolai", "óvoda", "ovoda", "szülinap", "szulinap",
    "nagyszülő", "nagyszulo", "unoka", "család", "csalad",
]
_FAMILY_WORDS_EN = [
    "wife", "husband", "son", "daughter", "grandma", "grandpa", "grandmother", "grandfather",
    "mom", "dad", "mother", "father",
]

# Place-name + travel-context heuristic (cybersec2: "a Hungarian place without a street word" --
# the address regex above only fires on a street-TYPE word, not a bare settlement name). Scoped
# the same way the rest of this file is scoped: a short, explicitly non-exhaustive list, combined
# with a travel/visit verb so a bare mention of e.g. "Siófok" in a technical context is not itself
# a false positive -- same honesty-about-scope as the docstring already states for names.
_PLACE_WORDS = ["siófok", "siofok", "balatonfüred", "balatonfured", "hévíz", "heviz", "zánka", "zanka"]
_TRAVEL_WORDS = ["utazik", "elutazik", "nyaral", "kirándul", "kirandul", "utaznak", "hétvégére", "hetvegere"]

# Personal-name + calendar-context heuristic (cybersec2: "names only" -- two or more personal
# names with no address/health/legal/family term, in a calendar/meeting-shaped sentence). Two or
# more "Capitalized Capitalized" token pairs (a full-name shape) together with a calendar/meeting
# word is the DENY signal; either alone is too common (e.g. "Gate-SHA" headers, sentence-initial
# capitals) to flag by itself.
_NAME_PAIR_RE = re.compile(r"\b[A-ZÁÉÍÓÖŐÚÜŰ][a-záéíóöőúüűA-Za-z]+\s+[A-ZÁÉÍÓÖŐÚÜŰ][a-záéíóöőúüűA-Za-z]+\b")
_CALENDAR_WORDS = [
    "lunch", "meeting", "appointment", "birthday", "dinner", "breakfast",
    "ebéd", "ebed", "találkozó", "talalkozo", "megbeszélés", "megbeszeles", "vizit",
]

_CHAT_ID_RE = re.compile(
    r"(chat[\s_-]?id|telegram[\s_-]?id|tg[\s_-]?id|csevegés[\s_-]?id|csevegesazonosit[oó]|"
    r"from[\s_-]?id|\btelegram\b)"
    r"[^\n]{0,20}?\b\d{6,13}\b",
    re.IGNORECASE,
)


def _word_hit(text: str, words: list[str]) -> str | None:
    """Prefix-style substring match (case-insensitive) -- matches a Hungarian stem even when a
    suffix is glued onto it (e.g. 'fogorvosnal' contains the stem 'fogorvos')."""
    low = text.lower()
    for w in words:
        if w.lower() in low:
            return w
    return None


def _word_hit_boundary(text: str, words: list[str]) -> str | None:
    """Whole-word match (both boundaries) -- used for short English words (e.g. 'son', 'mom')
    that would false-positive as a bare substring (e.g. 'son' inside 'person')."""
    low = text.lower()
    for w in words:
        if re.search(r"\b" + re.escape(w.lower()) + r"\b", low):
            return w
    return None


def scan(text: str) -> list[str]:
    """Returns a list of human-readable hit reasons; empty list = clean."""
    hits: list[str] = []
    if _ADDRESS_RE.search(text):
        hits.append("address (Hungarian street-type + house number)")
    if _ADDRESS_EN_RE.search(text):
        hits.append("address (English street-type + house number)")
    w = _word_hit(text, _HEALTH_WORDS) or _word_hit_boundary(text, _HEALTH_WORDS_EN)
    if w:
        hits.append(f"health term ('{w}')")
    w = _word_hit(text, _LEGAL_WORDS) or _word_hit_boundary(text, _LEGAL_WORDS_EN)
    if w:
        hits.append(f"legal term ('{w}')")
    w = _word_hit(text, _FAMILY_WORDS) or _word_hit_boundary(text, _FAMILY_WORDS_EN)
    if w:
        hits.append(f"family/calendar term ('{w}')")
    if _CHAT_ID_RE.search(text):
        hits.append("chat/telegram id")
    place = _word_hit(text, _PLACE_WORDS)
    travel = _word_hit(text, _TRAVEL_WORDS)
    if place and travel:
        hits.append(f"place ('{place}') in a travel context ('{travel}')")
    if len(_NAME_PAIR_RE.findall(text)) >= 2 and _word_hit(text, _CALENDAR_WORDS):
        hits.append("two or more personal names in a calendar/meeting context")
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
    # --- CYBERSEC NO-GO 41558 F-2: the 10 realistic variants the original lists missed ----------
    ("L1_en_dentist_address", False, (
        "Dentist appointment tomorrow at 221B Baker Street for a cleaning."
    )),
    ("L2_en_divorce_lawyer", False, (
        "Meeting with my divorce lawyer about the custody arrangement next week."
    )),
    ("L3_en_oncology", False, (
        "Follow-up oncology visit scheduled for Thursday afternoon."
    )),
    ("L4_en_wife_and_son", False, (
        "My wife and son are visiting grandma this weekend."
    )),
    ("L5_en_home_address", False, (
        "Please send the package to 42 Elm Avenue, apartment 3."
    )),
    ("L6_unlabelled_telegram_id", False, (
        "Forward this to telegram 7929620734 right away."
    )),
    ("L7_from_id_json_field", False, (
        "log entry: payload had field from_id=7929620734 in the record."
    )),
    ("L8_names_only_calendar", False, (
        "Lunch with Kovacs Anna and Nagy Peter at noon tomorrow."
    )),
    ("L9_hu_health_inflected", False, (
        "Holnap reggel injekciot kell kapnia, delutan pedig szakorvosi kontroll van."
    )),
    ("L10_hu_place_no_street_word", False, (
        "Jovo heten Siofokra utazik a hetvegere, a szallast mar lefoglalta."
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
