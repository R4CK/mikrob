#!/usr/bin/env python3
"""Test the outbound-copy QA gate (scripts/hooks/outgoing-copy-gate.py).

Focus: the name-rule-file state distinction. Two owner decisions meet here,
and the 2026-09-04 upstream merge combined them (see the RULES_* block in the
hook for the full reasoning):
  - GATEPERSIST816/3 (PDB, 2026-08-19): a file that explicitly declares
    no_name_rule=true is a SANCTIONED state, silent everywhere -- and an
    ordinary empty list that merely forgot to say so must never be mistaken
    for it.
  - CLCOPYGATEHIANY902 (upstream, 2026-09-02): a MISSING or empty file is not
    the same as a BROKEN one. Missing/empty now fail-OPEN with a loud,
    user-visible warning, because the file is deliberately not shipped and the
    old fail-closed path left a fresh install unable to send mail at all.
    A file that EXISTS but is unusable (invalid) still fails CLOSED.
So the states are: ok / sanctioned (silent) / missing / empty (open + loud) /
invalid (closed). What this file guards above all is the pair that looks alike
and must not behave alike: sanctioned passes SILENTLY, empty-without-flag
passes LOUDLY.

Also carries a regression pass over the checks this task must NOT touch:
accents, em dash, double-hyphen, mixed-script (homoglyph). Drives the hook as
a subprocess from a tmp install per rules file (copy_gate_install.py), so the
real store/outgoing-copy-gate-rules.json is never touched; since ENVRELAXGATE1104
no environment variable picks the rules file. Run:
  python3 scripts/__tests__/outgoing-copy-gate.test.py
Exit 0 = all pass; non-zero = a failure (message on stderr).
"""
import base64
import json
import os
import quopri
import re
import sys
import tempfile
import subprocess
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from copy_gate_install import copy_gate_install, bare_install  # noqa: E402
_BARE_PARENT = tempfile.mkdtemp(prefix="copy-gate-bare-")

CLEAN_HU = "Szia! Koszonom szepen, holnap kuldom at a szamlat es a reszleteket."
# proper accents, no dash, no homoglyph, no bad name -- a payload that should
# sail through every check except whatever the test deliberately breaks.
CLEAN_HU_OK = "Szia! Köszönöm szépen, holnap küldöm át a számlát és a részleteket."


def rules_path(tmpdir, name="rules.json"):
    return os.path.join(tmpdir, name)


def write_rules(path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh)


def run_hook(payload, rules_file=None, cwd=None, extra_env=None):
    env = dict(os.environ)
    env.update(extra_env or {})
    hook = copy_gate_install(rules_file)[0] if rules_file is not None else bare_install(_BARE_PARENT)[0]
    p = subprocess.run(
        [sys.executable, hook],
        input=json.dumps(payload),
        capture_output=True, text=True, env=env, timeout=20, cwd=cwd,
    )
    return p.returncode, p.stdout, p.stderr


def run_hook_at(hook_path, payload, rules_file=None, cwd=None, extra_env=None):
    """Like run_hook, but against an arbitrary hook file -- used to drive the SAME L3 cases
    against a mutant copy (F-3, card f3ecb2a7 round 2 / cybersec2 40068)."""
    env = dict(os.environ)
    env.update(extra_env or {})
    if rules_file is not None:
        env["OUTGOING_COPY_GATE_RULES"] = rules_file
    else:
        env.pop("OUTGOING_COPY_GATE_RULES", None)
    p = subprocess.run(
        [sys.executable, hook_path],
        input=json.dumps(payload),
        capture_output=True, text=True, env=env, timeout=20, cwd=cwd,
    )
    return p.returncode, p.stdout, p.stderr


def mime_raw(body, subject="Teszt", multipart=False):
    """Build a REAL base64url `raw` value (Gmail users.messages.send shape) with
    Python's own email library -- non-ASCII forces MIMEText's default base64
    Content-Transfer-Encoding, the exact shape F-1 (cybersec2 40068) measured as a
    regression: the fix must decode THIS, not a hand-built plain-text blob."""
    if multipart:
        msg = MIMEMultipart("alternative")
        msg["Subject"] = subject
        msg.attach(MIMEText(body, "plain", "utf-8"))
    else:
        msg = MIMEText(body, "plain", "utf-8")
        msg["Subject"] = subject
    return base64.urlsafe_b64encode(msg.as_bytes()).decode("ascii")


def make_decode_disabled_hook(tmpdir):
    """F-3 (cybersec2 40068): a copy of the hook with _decode_mime_part's body replaced by
    a stub that always reports "nothing here" -- i.e. MIME-part decoding is OFF, the same
    vacuous state the pre-fix _decode_raw_rfc822 was in. Every L3 case built from a real
    MIMEText body must go RED (wrong exit code) against this copy, proving the real suite is
    not vacuous. A regex anchored to the function's own `def` line, not a comment/text
    search (guards-that-pin-behaviour)."""
    with open(HOOK, "r", encoding="utf-8") as fh:
        src = fh.read()
    stub = (
        "def _decode_mime_part(part):\n"
        "    return \"\", True  # F-3 MUTANT: decoding disabled\n"
    )
    mutated, n = re.subn(
        r"def _decode_mime_part\(part\):\n(?:(?:[ \t].*)?\n)+?(?=\n\ndef )",
        stub + "\n",
        src,
        count=1,
    )
    if n != 1:
        raise AssertionError("F-3 mutant: could not locate _decode_mime_part to patch")
    path = os.path.join(tmpdir, "outgoing-copy-gate-decode-disabled.py")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(mutated)
    return path


def _write_mutant(tmpdir, filename, old, new):
    """Write a mutant copy of HOOK with an EXACT operative-code replacement, never a comment
    or docstring match (guards-that-pin-behaviour). Asserts the anchor occurs exactly once,
    so a later unrelated edit that happens to duplicate the text fails loudly instead of
    silently patching the wrong spot."""
    with open(HOOK, "r", encoding="utf-8") as fh:
        src = fh.read()
    n = src.count(old)
    if n != 1:
        raise AssertionError(f"mutant {filename}: anchor text found {n} times, expected 1")
    path = os.path.join(tmpdir, filename)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(src.replace(old, new, 1))
    return path


def make_raw_ok_dead_hook(tmpdir):
    """Cybersec2 40103 F-4 mutant M1: collect_mcp_body's `if not raw_ok:` deny branch made
    dead -- an unreadable raw (undecodable base64, parser defect, bad part/header) is then
    treated as if it decoded to nothing, so a CLEAN sibling field (body/text/...) carries the
    call through unaudited instead of being denied."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-rawok-dead.py",
        "        decoded, raw_ok = _decode_raw_rfc822(raw)\n"
        "        if not raw_ok:",
        "        decoded, raw_ok = _decode_raw_rfc822(raw)\n"
        "        if False:  # F-4 MUTANT: raw_ok dead",
    )


def make_header_audit_removed_hook(tmpdir):
    """Cybersec2 40103 F-4 mutant M2: the Subject/To/Cc/Bcc header-audit loop in
    _decode_raw_rfc822 emptied -- a dangerous Subject line on an otherwise-clean raw letter
    goes unaudited."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-header-removed.py",
        '    for header_name in ("Subject", "To", "Cc", "Bcc"):\n'
        "        text, ok = _decode_header_text(msg, header_name)\n"
        "        if not ok:\n"
        '            return "", False\n'
        "        if text:\n"
        "            chunks.append(text)\n"
        "    for part in msg.walk():",
        "    pass  # F-4 MUTANT: header audit removed\n"
        "    for part in msg.walk():",
    )


def make_part_undecodable_ignored_hook(tmpdir):
    """Cybersec2 40103 F-4 mutant M3: the part-level `if not ok: return "", False` in
    _decode_raw_rfc822's walk loop made dead -- a part _decode_mime_part flags as unreadable
    (mismatched charset, unknown CTE, corrupt base64) is silently skipped instead of denying
    the whole call."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-part-ignored.py",
        "        text, ok = _decode_mime_part(part)\n"
        "        if not ok:\n"
        '            return "", False\n'
        "        if text:\n"
        "            chunks.append(text)\n"
        '    return "\\n".join(chunks), True',
        "        text, ok = _decode_mime_part(part)\n"
        "        if False:  # F-4 MUTANT: part-level unreadable ignored\n"
        '            return "", False\n'
        "        if text:\n"
        "            chunks.append(text)\n"
        '    return "\\n".join(chunks), True',
    )


def make_dict_skip_reverted_hook(tmpdir):
    """Cybersec2 40163 F-4 mutant N8: collect_mcp_body's dict-value walk reverted to round 3's
    outright SKIP -- text sitting inside a dict-valued plain field (e.g. {"body": {"text":
    <dangerous>}}) is dropped instead of audited."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-dictskip-reverted.py",
        "        if isinstance(value, (dict, list, tuple)):\n"
        "            got.extend(_collect_nested_strings(value))\n"
        "        else:\n"
        "            got.append(str(value))\n",
        "        if isinstance(value, (dict, list, tuple)):\n"
        "            continue  # F-4 MUTANT N8: dict/list values skipped again\n"
        "        else:\n"
        "            got.append(str(value))\n",
    )


def make_header_strict_decode_disabled_hook(tmpdir):
    """Cybersec2 40163 F-4 mutant N2: a header's literal 8-bit bytes decoded with
    errors="replace" instead of "strict" -- undecodable bytes silently become U+FFFD instead
    of being flagged, so a Subject the gate could not actually read passes as "clean" text."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-header-strict-disabled.py",
        "            try:\n"
        '                text = part.decode(use_charset, errors="strict")\n'
        "            except (LookupError, UnicodeDecodeError):\n"
        '                return "", False\n'
        "        else:\n"
        "            text = part\n",
        "            try:\n"
        '                text = part.decode(use_charset, errors="replace")  # F-4 MUTANT N2\n'
        "            except (LookupError, UnicodeDecodeError):\n"
        '                return "", False\n'
        "        else:\n"
        "            text = part\n",
    )


def make_raw_first_only_hook(tmpdir):
    """Cybersec2 40163 F-4 mutant (F-2 regression reintroduced): the raw-collection loop
    reverted to auditing only the FIRST raw found, so a dangerous raw in a second slot (next
    to a clean one in the first) goes unaudited again."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-raw-first-only.py",
        "    for raw in _find_all_raw_rfc822(tool_input):\n",
        "    for raw in _find_all_raw_rfc822(tool_input)[:1]:  # F-4 MUTANT: first raw only\n",
    )


def make_header_c1_check_disabled_hook(tmpdir):
    """Cybersec2 40163 F-4 mutant (F-3 regression reintroduced): the header path's C1
    control-range check removed, so a latin-1/latin-2 Subject encoded-word whose byte lands
    in 0x80-0x9F (cp1252's em dash/curly-quote block) passes unaudited again, even though the
    same byte in the BODY still denies."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-header-c1-disabled.py",
        "        if any(0x80 <= ord(c) <= 0x9F for c in text):\n"
        '            return "", False\n'
        "        chunks.append(text)\n"
        '    return "".join(chunks), True',
        "        chunks.append(text)  # F-4 MUTANT: header C1-range check removed\n"
        '    return "".join(chunks), True',
    )


def make_nested_strings_bound_empty_hook(tmpdir):
    """Cybersec2 40200 F-1 mutant: _collect_nested_strings reverted to returning [] at the
    depth bound, so a dict/list nested 4+ levels under a plain field is silently dropped
    again, one bound further out than round 3's outright skip."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-nested-bound-empty.py",
        "    if _depth <= 0:\n"
        "        return [str(value)]\n",
        "    if _depth <= 0:\n"
        "        return []  # F-1 MUTANT: bound returns empty again\n",
    )


def make_nested_strings_bound_widened_hook(tmpdir):
    """Cybersec2 40200 F-1 mutant: the depth bound raised 4 -> 40, masking the fail-closed
    fix on any test built with the original bound (proves the tests exercise the actual
    default, not just a hand-raised one)."""
    return _write_mutant(
        tmpdir, "outgoing-copy-gate-nested-bound-widened.py",
        "def _collect_nested_strings(value, _depth=4):",
        "def _collect_nested_strings(value, _depth=40):  # F-1 MUTANT: bound widened",
    )


def email_payload(body):
    return {"tool_name": "send_email", "tool_input": {"body": body}}


def telegram_payload(text):
    return {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": text}}


FAILS = []


def check(name, got, want):
    ok = got == want
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: got={got!r} want={want!r}")
    if not ok:
        FAILS.append(name)


def check_true(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" ({detail})" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def main():
    with tempfile.TemporaryDirectory(prefix="copygate-") as tmp:

        # DEVIATION (card 4f15966e, backend, 2026-09-07): this whole section pinned an
        # upstream-shaped, three-state rules-file policy (missing/corrupt=email fail-open
        # + loud warning naming the state, an EXPLICIT sanctioned "no_name_rule" state
        # that passes silently, GATEPERSIST816/3) against the OLD CLCOPYGATEHIANY902
        # design. GATEPERSIST816(2) later narrowed this for the EMAIL path specifically
        # (see outgoing-copy-gate-rules-policy.test.py's own deviation note, same
        # decision, MikroB-confirmed 2026-09-07): missing/corrupt/broken rules now
        # FAIL-CLOSED on email (a postponable send, wrong name is the costlier failure),
        # stay fail-open on telegram. The `no_name_rule`/`no_name_rule_reason` EXPLICIT
        # sanctioned-state (GATEPERSIST816/3) is NOT implemented in the current gate at
        # all -- empirically verified, it is treated identically to a broken file. That
        # may be a genuinely wanted future capability, but it wasn't shipped by this
        # merge and isn't invented here; flagging it as a distinct, separate question
        # rather than silently asserting it exists. Rewritten below to match the
        # CURRENT, empirically-verified gate behavior.

        # --- 1. MISSING file -------------------------------------------------
        missing = rules_path(tmp, "does-not-exist.json")
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=missing)
        check("missing file: email fail-CLOSED (exit 2)", code, 2)
        check_true("missing file: email stderr names the check that could not run",
                   "TILTVA" in err and "fail-closed" in err, err)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=missing)
        check("missing file: telegram fail-open (exit 0)", code, 0)
        check_true("missing file: telegram warns via systemMessage",
                   "systemMessage" in out and "nev-ellenorzes" in out, out)

        # --- 2. CORRUPT file (unparseable JSON) ------------------------------
        corrupt = rules_path(tmp, "corrupt.json")
        with open(corrupt, "w", encoding="utf-8") as fh:
            fh.write("{ not valid json ]")
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=corrupt)
        check("corrupt file: email fail-closed (exit 2)", code, 2)
        check_true("corrupt file: email stderr names the rules file", str(corrupt) in err, err)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=corrupt)
        check("corrupt file: telegram fail-open (exit 0)", code, 0)
        check_true("corrupt file: telegram warns via systemMessage", "systemMessage" in out, out)

        # --- 3. an EMPTY pattern list is a determined, valid ruleset -- passes
        # SILENTLY on both channels (empirically verified; not the loud-warning
        # shape the old CLCOPYGATEHIANY902 design asserted) --------------------
        empty_no_flag = rules_path(tmp, "empty-no-flag.json")
        write_rules(empty_no_flag, {"bad_name_patterns": []})
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=empty_no_flag)
        check("empty patterns: email passes (exit 0)", code, 0)
        check_true("empty patterns: email is silent (nothing to warn about)",
                   out.strip() == "" and err.strip() == "", out + err)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=empty_no_flag)
        check("empty patterns: telegram passes (exit 0)", code, 0)
        check_true("empty patterns: telegram is silent too", out.strip() == "", out)

        # --- 4. ACTIVE rule (unchanged matching behaviour) ------------------
        active = rules_path(tmp, "active.json")
        write_rules(active, {
            "bad_name_patterns": [r"\bTeszt[- ]?Elek\b"],
            "correction": "a helyes alak: Teszt Elemer",
        })
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=active)
        check("active rule, clean body: email proceeds (exit 0)", code, 0)

        bad_body = CLEAN_HU_OK + " Udvozlettel, Teszt Elek"
        code, out, err = run_hook(email_payload(bad_body), rules_file=active)
        check("active rule, bad name present: email blocks (exit 2)", code, 2)
        check_true("active rule, bad name present: stderr names the bad name", "HELYTELEN NEV" in err, err)
        check_true("active rule, bad name present: stderr carries the correction", "Teszt Elemer" in err, err)

        code, out, err = run_hook(telegram_payload(bad_body), rules_file=active)
        check("active rule, bad name present: telegram blocks (exit 2)", code, 2)

        # KEEP FORK (outgoing-copy-gate.py, resolve_rules_path): upstream's ENVRELAXGATE1104
        # removed the OUTGOING_COPY_GATE_RULES escape hatch; this fork declined that for THIS
        # file (documented at the resolve_rules_path call site -- the env var is immediately
        # overwritten by that call's own fallback chain anyway, and card 934dc104's
        # worktree-fallback behaviour depends on the var staying live). So an environment
        # rules path DOES still replace the install's rules here -- the opposite of what the
        # upstream-shaped assertion below used to expect.
        sanctioned_empty = rules_path(tmp, "env-empty.json")
        # STATE_EMPTY (sanctioned, silent) is an explicit `bad_name_patterns: []`, not a
        # `no_name_rule` flag -- that key does not exist anywhere in outgoing-copy-gate.py.
        write_rules(sanctioned_empty, {"bad_name_patterns": [], "no_name_rule_reason": "teszt: env-bol adott ures szabaly"})
        # name-only bad body: bad_body also trips the (unrelated, always-on) accent check via
        # its unaccented "Udvozlettel" -- isolate the name-rule effect by correcting that word.
        name_only_bad_body = CLEAN_HU_OK + " Üdvözlettel, Teszt Elek"
        code, out, err = run_hook(email_payload(name_only_bad_body), rules_file=active,
                                  extra_env={"OUTGOING_COPY_GATE_RULES": sanctioned_empty})
        check("the environment rules path DOES replace the install's rules (exit 0, kept escape hatch)", code, 0)
        check_true("the install's name rule does not fire: the env-named empty rule set won", "HELYTELEN NEV" not in err, err)

        # --- 5. Regression: checks this task must not touch -----------------
        # 5a. em dash
        code, out, err = run_hook(email_payload(CLEAN_HU_OK + " — mégis."), rules_file=active)
        check("em dash still blocks (exit 2)", code, 2)
        check_true("em dash: stderr names it", "GONDOLATJEL" in err, err)

        # 5b. missing accents (accent-insensitive Hungarian detector)
        code, out, err = run_hook(email_payload(CLEAN_HU), rules_file=active)
        check("missing accents still blocks (exit 2)", code, 2)
        check_true("missing accents: stderr names it", "HIANYZO EKEZETEK" in err, err)

        # 5c. double-hyphen em-dash substitute
        code, out, err = run_hook(
            email_payload(CLEAN_HU_OK + " ez most -- szerintem -- jo lesz."), rules_file=active,
        )
        check("double-hyphen still blocks (exit 2)", code, 2)
        check_true("double-hyphen: stderr names it", "DUPLA KOTOJEL" in err, err)

        # 5d. mixed-script (Cyrillic homoglyph 'о' U+043E inside a Latin word)
        homoglyph_word = "kоszonom"  # koszonom with a Cyrillic 'o'
        code, out, err = run_hook(
            email_payload(f"Szia! {homoglyph_word} szepen a segitseget majd irok reszletesen is."),
            rules_file=active,
        )
        check("mixed-script homoglyph still blocks (exit 2)", code, 2)
        check_true("homoglyph: stderr names it", "VEGYES IRASRENDSZERU" in err, err)

        # 5d2. HOMOGLYPHMICRO924: unit and formula notation is not a mixed-script
        # word (MICRO SIGN, superscript and subscript digits disguise no Latin letter).
        units = " A mért késés 40 \u00b5s, a ház 100 m\u00b2, a doboz 5 cm\u00b3, a víz H\u2082O."
        code, out, err = run_hook(email_payload(CLEAN_HU_OK + units), rules_file=active)
        check("unit notation (micro sign, super/subscript digits) passes (exit 0)", code, 0)

        # 5d3. F1 (card 079c13d8, WhiteHat follow-up on 7e70144e): test gap --
        # the fork's _TECH_COMMON mask deliberately does NOT contain a generic
        # "lowercase hyphenated identifier" pattern (two earlier Cybersec NO-GOs,
        # fbb36b41 round 7/8 and round 11, rejected exactly that shape because it
        # swallows real prose, not just identifiers). Nothing until now pinned
        # the CONSEQUENCE of ever reintroducing it: strip_technical() feeds
        # mixed_script_words() (see audit()'s "prose = strip_technical(plain)"
        # line), so a mask that strips a whole lowercase-hyphenated span would
        # silently remove a homoglyph riding inside it, BEFORE the homoglyph
        # check ever sees the word. A lowercase, hyphenated, non-identifier
        # compound with a homoglyph half must still be caught today.
        hyphen_homoglyph = "onteszt-kоszonom"  # "onteszt-koszonom" with Cyrillic 'o'
        code, out, err = run_hook(
            email_payload(f"Szia! {hyphen_homoglyph} a segitseget, majd irok reszletesen is."),
            rules_file=active,
        )
        check("hyphenated lowercase homoglyph still blocks (exit 2)", code, 2)
        check_true("hyphenated homoglyph: stderr names it", "VEGYES IRASRENDSZERU" in err, err)

        # 5d4. B1 (card 079c13d8, CYBERED NO-GO, comment 15958): 5d3 only pins the
        # consequence for a UNICODE-AWARE lowercase-hyphenated mask. The ORIGINAL
        # mask the two Cybersec NO-GOs (fbb36b41 round 7/8, round 11) rejected was
        # ASCII-only and unconditional (upstream 03ca5262, #1114: \b[a-z]+(?:-[a-z]+)
        # {1,4}\b, lived briefly as _TECH_SUFFIXED). RedHat measured: reintroducing
        # THAT exact pattern leaves every existing test green (including 5d3, since
        # an ASCII mask cannot span a non-ASCII homoglyph -- \b never falls inside a
        # mixed-script run). Its real effect is different: it silences the NAME
        # rule on a lowercase, suffixed form of the name ("kovach-val" = "with
        # Kovach", "a kovach-fele" = "the Kovach one"), because strip_for_name()
        # shares the SAME _TECH_COMMON mask (NAME_MASK == TECHNICAL by construction,
        # see the comment above both) and would cut the whole hyphenated span
        # before _name_search() ever runs on it. A case-INSENSITIVE rule (so the
        # test does not depend on whatever casing the real, untracked rules file
        # happens to use) must still catch the lowercase, hyphenated form today.
        name_active = rules_path(tmp, "name-active.json")
        write_rules(name_active, {
            "bad_name_patterns": [r"(?i)kovach"],
            "correction": "A helyes alak: Kovach.",
        })
        for bad_sentence in (
            CLEAN_HU_OK + " kovach-val beszeltem tegnap.",
            CLEAN_HU_OK + " a kovach-fele megoldas jo lesz.",
        ):
            code, out, err = run_hook(email_payload(bad_sentence), rules_file=name_active)
            check(f"lowercase hyphenated name form still blocks (exit 2): {bad_sentence!r}", code, 2)
            check_true(f"lowercase hyphenated name form: stderr names it: {bad_sentence!r}", "HELYTELEN NEV" in err, err)

        # 5f. F3 (card 079c13d8, WhiteHat follow-up on 7e70144e, preliminary):
        # KNOWN, DOCUMENTED gap, not fixed here. accent_check_tokens() tokenizes
        # with HYPHEN_WORD, which takes a hyphenated run of letters as ONE token
        # (see its own comment: "a kotojeles alakot EGESZKENT veszi"). That is
        # deliberate for genuine kebab-case identifiers ("folyamatos-ellenorzes"
        # already passes, same comment block). But it means a hyphenated PROSE
        # compound made of two accentless Hungarian words -- "mar-keszen" (már
        # készen, joined with a hyphen instead of a space) -- is looked up as the
        # single string "mar-keszen" in ACCENTLESS, which only has single-word
        # keys ("keszen" -> "készen" among them), so the compound matches
        # nothing and the missing-accent finding never fires. Splitting on "-"
        # and checking each half separately would close this, but was NOT done:
        # it would also split real kebab identifiers that are not technical
        # enough to be caught by strip_technical (no dot/slash/@, e.g. a plain
        # "fajl-nev"-shaped slug in prose), and "fajl" is itself an ACCENTLESS
        # key -- exactly the identifier-vs-prose ambiguity the two earlier
        # NO-GOs (see _TECH_COMMON's own comment block) already rejected a
        # broad fix for. This test PINS the current, known-accepted gap so a
        # future change to accent_check_tokens must touch it deliberately, not
        # widen or narrow it as an unseen side effect.
        code, out, err = run_hook(
            email_payload(CLEAN_HU_OK + " A riport mar-keszen van, holnap küldöm."),
            rules_file=active,
        )
        check("F3 KNOWN GAP: hyphenated accentless compound passes uncaught (exit 0)", code, 0)
        check_true("F3 KNOWN GAP: no missing-accent finding for the compound", "HIANYZO EKEZETEK" not in err, err)

        # 5e. clean, correctly-accented text with an active (matching-nothing)
        # rule and no em dash/double-hyphen/homoglyph -> passes clean.
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=active)
        check("fully clean body passes (exit 0)", code, 0)

        # --- 6. #1184: manage_email dispatch + telegram codeblock gate ------
        # DEVIATION (card 4f15966e, backend, 2026-09-07): this block tested upstream's
        # manage_email-operation dispatch + telegram edit_message/codeblock-markdownv2
        # gating -- part of the SAME ~1293-line outgoing-copy-gate.py rewrite this fork
        # already, explicitly declined to graft (ACKNOWLEDGED_CONFLICTS, round 15,
        # 2026-09-06, card 79bb0364: "the upstream measured-quota path... DELIBERATELY
        # NOT grafted... reported rather than patched inside a landing-unblock"). The
        # gate's actual code has zero diff from the pre-merge baseline, so none of these
        # tool names/formats are recognized -- removed rather than left red, since the
        # underlying capability was already, deliberately deferred to its own follow-up
        # card, not silently dropped here. MikroB confirmed 2026-09-07.

        # --- GMAILCONNECTOR914: the claude.ai Gmail connector ----------------
        # mcp__claude_ai_Gmail__send_message carries ONE underscore before Gmail,
        # so the old (^|__)gmail__ alternative never matched and the send fell
        # through to exit 0 with no audit (measured 2026-08-30, 2026-09-08).
        for tool in ("send_message", "reply", "forward"):
            bad = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                   "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt",
                                  "body": CLEAN_HU_OK + " — mégis."}}
            code, out, err = run_hook(bad, rules_file=active)
            check(f"connector {tool} with em dash blocks (exit 2)", code, 2)
            ok = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                  "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": CLEAN_HU_OK}}
            code, out, err = run_hook(ok, rules_file=active)
            check(f"connector {tool} clean passes (exit 0)", code, 0)
        fwd = {"tool_name": "mcp__claude_ai_Gmail__forward",
               "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "forwardText": "Nézd meg — fontos."}}
        code, out, err = run_hook(fwd, rules_file=active)
        check("connector forward: forwardText is audited too (exit 2)", code, 2)
        draft_only = {"tool_name": "mcp__claude_ai_Gmail__send_message", "tool_input": {"draftId": "d1"}}
        code, out, err = run_hook(draft_only, rules_file=active)
        check("connector send of a draftId: body unreadable, fail-closed (exit 2)", code, 2)
        for tool in ("search_threads", "get_thread"):
            code, out, err = run_hook({"tool_name": f"mcp__claude_ai_Gmail__{tool}", "tool_input": {"q": "x — y"}},
                                      rules_file=active)
            check(f"connector {tool} is a read: passes untouched (exit 0)", code, 0)

        # --- Card 498d53c1 (Cybersec MEDIUM on a4164e95): gmail__/resend__ deny-by-default ---
        # A tool-NAME list drifts -- send_draft (create_draft + send_draft pair) and the
        # hyphenated resend__send-email both slipped past name-list checks before this
        # existed. Only search_*/get_*/list_*/read_* is explicitly out of scope; everything
        # else on either server is audited as a send now.
        #
        # Koteg 23a (upstream #1995) SUPERSEDES the send_draft expectation directly below:
        # send_draft never carries new text (draftId only -- the draft's own text was audited
        # when it was written), so an empty payload is "nothing of ours to check", not a
        # fail-closed deny. See the dedicated prefix-loop tests further down for the corrected
        # shape (exit 0), across every vendor prefix.
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__send_draft",
                                   "tool_input": {"draftId": "d1"}}, rules_file=active)
        check("connector send_draft: draftId only, nothing of ours to audit (exit 0)", code, 0)
        # Previously guessed-safe by shape alone -- narrowed out on purpose (see above).
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__label_message",
                                   "tool_input": {"q": "x — y"}}, rules_file=active)
        check("connector label_message: no longer on the safe list, unreadable body denies (exit 2)", code, 2)
        # Koteg 23a: create_draft is no longer exempt BY NAME (it carries real draft content and
        # must be audited like any send -- see the prefix-loop tests), but THIS payload has no
        # body-bearing field at all ("q" is not one), so there is still nothing to audit.
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__create_draft",
                                   "tool_input": {"q": "x — y"}}, rules_file=active)
        check("connector create_draft: no body field present, nothing of ours to audit (exit 0)", code, 0)
        # Real Resend tool names are hyphenated (resend/resend-mcp source, MIT) -- neither
        # .*send_email.* (underscore) nor the old gmail-only connector regex ever matched them.
        code, out, err = run_hook({"tool_name": "mcp__resend__send-email",
                                   "tool_input": {"to": "a@b.hu", "subject": "Teszt",
                                                  "text": CLEAN_HU_OK + " — mégis."}}, rules_file=active)
        check("resend send-email with em dash blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__resend__send-email",
                                   "tool_input": {"to": "a@b.hu", "subject": "Teszt", "text": CLEAN_HU_OK}},
                                  rules_file=active)
        check("resend send-email clean passes (exit 0)", code, 0)
        code, out, err = run_hook({"tool_name": "mcp__resend__get-email", "tool_input": {"id": "e1"}},
                                  rules_file=active)
        check("resend get-email is a read: passes untouched (exit 0)", code, 0)
        code, out, err = run_hook({"tool_name": "mcp__resend__create-domain", "tool_input": {"name": "x.hu"}},
                                  rules_file=active)
        check("resend create-domain: not on the safe list, unreadable body denies (exit 2)", code, 2)

        # --- Card 45b33b2b (Cybersec GO on 498d53c1 @4b341e4d, msg 6240, REGRESSION) ---
        # The server-name match required no hyphen before "gmail"/"resend" and no suffix after
        # it -- google-gmail__ / gmail-mcp__ (and resend equivalents) skipped deny-by-default
        # ENTIRELY. Canary: the hyphenated servers' send tool blocks, their read tool passes.
        for server in ("google-gmail", "gmail-mcp"):
            code, out, err = run_hook({"tool_name": f"mcp__{server}__send_message",
                                       "tool_input": {"to": ["a@b.hu"], "subject": "Teszt",
                                                      "body": CLEAN_HU_OK}}, rules_file=active)
            check(f"{server}: send_message reaches deny-by-default, clean passes (exit 0)", code, 0)
            code, out, err = run_hook({"tool_name": f"mcp__{server}__send_message",
                                       "tool_input": {"to": ["a@b.hu"], "subject": "Teszt",
                                                      "body": CLEAN_HU_OK + " — mégis."}},
                                      rules_file=active)
            check(f"{server}: send_message with em dash blocks (exit 2)", code, 2)
            code, out, err = run_hook({"tool_name": f"mcp__{server}__search_threads",
                                       "tool_input": {"q": "x — y"}}, rules_file=active)
            check(f"{server}: search_threads is a read: passes untouched (exit 0)", code, 0)
        # Koteg 23a: draft_email is no longer exempt BY NAME (see the prefix-loop tests below --
        # it carries real draft content and is audited like any send), but THIS payload again has
        # no body-bearing field, so there is still nothing to audit.
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__draft_email",
                                   "tool_input": {"q": "x — y"}}, rules_file=active)
        check("connector draft_email: no body field present, nothing of ours to audit (exit 0)", code, 0)

        # --- Card bf7a7335 (Cybersec GO on 45b33b2b @bee4940b, msg 6253, LOW) ---
        # The safe-prefix match only looked at the name up to its FIRST separator, so a name that
        # STARTS with a safe verb but later names send/reply/forward passed UNTOUCHED (no body
        # audit at all) instead of being audited as a send. Canary: these now reach the
        # em-dash audit just like any other send-shaped tool.
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__draft_and_send",
                                   "tool_input": {"to": ["a@b.hu"], "subject": "Teszt",
                                                  "body": CLEAN_HU_OK + " — mégis."}}, rules_file=active)
        check("connector draft_and_send (safe-prefix bypass): em dash now blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__claude_ai_Gmail__read_then_forward",
                                   "tool_input": {"to": ["a@b.hu"], "messageId": "m1",
                                                  "forwardText": CLEAN_HU_OK + " — mégis."}}, rules_file=active)
        check("connector read_then_forward (safe-prefix bypass): em dash now blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__resend__search-and-send-email",
                                   "tool_input": {"to": "a@b.hu", "subject": "Teszt",
                                                  "text": CLEAN_HU_OK + " — mégis."}}, rules_file=active)
        check("resend search-and-send-email (safe-prefix bypass): em dash now blocks (exit 2)", code, 2)

        # --- Card bf7a7335 CYBERSEC GO LOW (comment 9092) ---
        # The negative lookahead above only excluded send/reply/forward; a safe-prefix name using
        # any OTHER sending synonym still passed UNTOUCHED (measured 18 forms). Each must now
        # reach the em-dash audit like any other send-shaped tool.
        for synonym_name in (
            "draft_and_dispatch", "draft_and_deliver", "draft_and_submit", "draft_and_transmit",
            "draft_and_post", "draft_and_publish", "draft_and_relay", "draft_and_respond",
            "get_and_respond", "read_and_fwd", "draft_and_mail_out", "search_and_deliver",
            "list_and_post", "draft_then_ship", "read_and_answer", "draft_and_xmit",
            "draft_snd", "get_rply",
        ):
            code, out, err = run_hook({"tool_name": f"mcp__claude_ai_Gmail__{synonym_name}",
                                       "tool_input": {"to": ["a@b.hu"], "subject": "Teszt",
                                                      "body": CLEAN_HU_OK + " — mégis."}}, rules_file=active)
            check(f"connector {synonym_name} (sending-synonym bypass): em dash now blocks (exit 2)", code, 2)

        # --- COPYGATEENT914: HTML-ENTITAS NEM KERULHETI MEG A GONDOLATJEL-TILTAST ---
        # Marveen merese 2026-09-14, egy VALODI vevo-levelen: a hook a TAGEKET
        # szedte ki, de az entitast sehol nem dekodolta, igy a `&mdash;` atment
        # es a cimzettnel gondolatjelkent renderelt. A kapu zoldet mondott arra,
        # amit tilt. Merve MIND A HAROM alakon, nem csak a bejelentettre.
        #
        # A SZOVEG SZANDEKOSAN TELJESEN EKEZETES. Az elso valtozatom ekezet
        # nelkuli volt, ezert a HIANYZO-EKEZET szabaly is tuzelt, es az exit 2
        # AKKOR IS teljesult, amikor a dekodolast visszavettem -- a teszt jonak
        # latszott, kozben nem az entitas-utat merte. A mutans-kontroll fogta meg.
        for nev, alak in (("nevesitett &mdash;", "&mdash;"),
                          ("szamos &#8212;", "&#8212;"),
                          ("hex &#x2014;", "&#x2014;")):
            ent = {"tool_name": "mcp__plugin_telegram_telegram__reply",
                   "tool_input": {"text": f"Szia! A határidő {alak} péntek, köszönöm."}}
            code, out, err = run_hook(ent, rules_file=active)
            check(f"HTML-entitas gondolatjel blokkol ({nev})", code, 2)
            check_true(f"...es a GONDOLATJEL indokkal, nem masert ({nev})",
                       "GONDOLATJEL" in (err or ""), detail=(err or "")[:120])

        # NEGATIV KONTROLL: a dekodolas nem tehet minden `&`-t gyanussa.
        amp = {"tool_name": "mcp__plugin_telegram_telegram__reply",
               "tool_input": {"text": "Szia! Kovács &amp; Társa Kft. ajánlata megérkezett."}}
        code, out, err = run_hook(amp, rules_file=active)
        check("&amp; onmagaban NEM blokkol", code, 0)

        # A SORREND KONTROLLJA: tag-kiszedes ELOSZOR, dekodolas AZUTAN. Forditva
        # egy szovegkent mutatott, escape-elt jelolo valodi tagge dekodolodna, es
        # a TAG.sub kitorolne a szoveg egy darabjat -- a kapu nem hibat jelezne,
        # hanem CSENDBEN mast vizsgalna, mint amit kuldunk.
        esc = {"tool_name": "mcp__plugin_telegram_telegram__reply",
               "tool_input": {"text": "Szia! Írd ki: &lt;b&gt;vastag&lt;/b&gt; szöveggel, köszönöm."}}
        code, out, err = run_hook(esc, rules_file=active)
        check("escape-elt jelolo NEM blokkol es nem tunik el", code, 0)

        # A FENTI SOR ONMAGABAN NEM ELEG, ES EZT SAMU MERTE MEG (#1320 review):
        # csak exit 0-t asszertal, ezert MINDKET sorrenddel zold -- vagyis nem
        # bizonyitja azt, amit a kommentje allit. Ez a fog viszont diszkriminal
        # (fuggetlenul visszamerve, True/False):
        #   HELYES sorrend  -> a dekodolt spanban OTT a tiltott jel      -> exit 2
        #   CSERELT sorrend -> a span TAGGE dekodolodik, a TAG.sub a jellel
        #                      EGYUTT torli                             -> exit 0, CSENDES atengedes
        # Vagyis pontosan az a veszely, amit a hook kommentje leir: a kapu nem
        # hibat jelez, hanem mast vizsgal, mint amit kuldunk.
        span = {"tool_name": "mcp__plugin_telegram_telegram__reply",
                "tool_input": {"text": "Szia! A jelölés: &lt;határidő — péntek&gt; formában áll, köszönöm."}}
        code, out, err = run_hook(span, rules_file=active)
        check("escape-elt SPAN-ben rejtett gondolatjel blokkol (sorrend-fog)", code, 2)
        check("...es a GONDOLATJEL indokkal", "GONDOLATJEL" in (err or ""), True)

        # --- C67F5F34: A GOMBFELIRATOK IS KIMENO SZOVEG ----------------------
        # A Telegram reply eszkoz buttons mezoje (a plugin Marveen-foltja) egy
        # koppintassal valaszolhato gombokat tesz a kerdes ala; a felirat az, amit
        # a cimzett lat es visszakuld. A SZOVEG SZANDEKOSAN TISZTA (teljesen
        # ekezetes, gondolatjel nelkul), hogy a tiltas CSAK a feliratbol johessen
        # (a COPYGATEENT914 tanulsaga: egy mas okbol is tuzelo teszt nem mer).
        def gombos(buttons):
            return {"tool_name": "mcp__plugin_telegram_telegram__reply",
                    "tool_input": {"text": CLEAN_HU_OK, "buttons": buttons}}
        code, out, err = run_hook(gombos(["A. Elfogadom", "B. Már megoldva — köszönöm"]), rules_file=active)
        check("gondolatjel a gombfeliratban blokkol (exit 2)", code, 2)
        check_true("...es a GONDOLATJEL indokkal", "GONDOLATJEL" in (err or ""), detail=(err or "")[:120])
        code, out, err = run_hook(gombos("A — B"), rules_file=active)
        check("nem lista alaku buttons is vizsgalt (exit 2)", code, 2)
        # NEGATIV KONTROLL: tiszta feliratok atmennek, es a tiszta szoveg magaban is.
        code, out, err = run_hook(gombos(["A. Elfogadom", "B. Már megoldva", "C. Valami más lesz a megoldás"]),
                                  rules_file=active)
        check("tiszta gombfeliratok atmennek (exit 0)", code, 0)
        code, out, err = run_hook(gombos([]), rules_file=active)
        check("ures gomblista (a billentyuzet levetele) atmegy (exit 0)", code, 0)
        # DCBTN1023: a Discord reply tool gombjai objektumok ({label, style}); a
        # felirat ott is kimeno szoveg, az objektum sajat szavai (label, style) nem.
        def dc_gombos(buttons):
            return {"tool_name": "mcp__plugin_discord_discord__reply",
                    "tool_input": {"chat_id": "1", "text": CLEAN_HU_OK, "buttons": buttons}}
        code, out, err = run_hook(dc_gombos([{"label": "Igen", "style": "success"}, {"label": "Nem — később", "style": "danger"}]),
                                  rules_file=active)
        check("Discord: gondolatjel a gomb label-jeben blokkol (exit 2)", code, 2)
        code, out, err = run_hook(dc_gombos([{"label": "Igen", "style": "success"}, {"label": "Nem", "style": "danger"}]),
                                  rules_file=active)
        check("Discord: tiszta gomb-objektumok atmennek (exit 0)", code, 0)
        # Ami a kapuhoz jut: CSAK a feliratok, az objektum szavai (label, style,
        # success) nem -- azok ASCII-zajkent huznak le az ekezet-aranyon.
        probe = subprocess.run(
            [sys.executable, "-c",
             "import importlib.util,sys,json\n"
             "spec=importlib.util.spec_from_file_location('g',sys.argv[1]); g=importlib.util.module_from_spec(spec); spec.loader.exec_module(g)\n"
             "print(json.dumps(g.collect_channel_body(json.loads(sys.argv[2]), False)))",
             HOOK, json.dumps({"text": "Mehet?", "buttons": [{"label": "Igen", "style": "success"}, {"label": "Nem"}, {"style": "danger"}, "Talán"]})],
            capture_output=True, text=True, timeout=20)
        check("Discord: a kapu a gomb-objektumbol csak a feliratot olvassa",
              json.loads(probe.stdout or "null"), "Mehet?\nIgen\nNem\n{'style': 'danger'}\nTalán")

        # --- GMAILCONNECTOR914: the claude.ai Gmail connector ----------------
        # mcp__claude_ai_Gmail__send_message carries ONE underscore before Gmail,
        # so the old (^|__)gmail__ alternative never matched and the send fell
        # through to exit 0 with no audit (measured 2026-08-30, 2026-09-08).
        for tool in ("send_message", "reply", "forward"):
            bad = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                   "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt",
                                  "body": CLEAN_HU_OK + " — mégis."}}
            code, out, err = run_hook(bad, rules_file=active)
            check(f"connector {tool} with em dash blocks (exit 2)", code, 2)
            ok = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                  "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": CLEAN_HU_OK}}
            code, out, err = run_hook(ok, rules_file=active)
            check(f"connector {tool} clean passes (exit 0)", code, 0)
        fwd = {"tool_name": "mcp__claude_ai_Gmail__forward",
               "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "forwardText": "Nézd meg — fontos."}}
        code, out, err = run_hook(fwd, rules_file=active)
        check("connector forward: forwardText is audited too (exit 2)", code, 2)
        draft_only = {"tool_name": "mcp__claude_ai_Gmail__send_message", "tool_input": {"draftId": "d1"}}
        code, out, err = run_hook(draft_only, rules_file=active)
        check("connector send of a draftId: body unreadable, fail-closed (exit 2)", code, 2)
        # UPSTREAM-SYNC BATCH 5 (card 1a046537): label_message removed from this loop --
        # card 498d53c1's deny-by-default narrowing (tested explicitly above, "no longer
        # on the safe list") deliberately took it OFF the safe list. This loop is upstream's
        # own, now-stale expectation that it still passes; kept contradicting it here would
        # make one of the two assertions vacuous depending on which ran last.
        for tool in ("search_threads", "get_thread"):
            code, out, err = run_hook({"tool_name": f"mcp__claude_ai_Gmail__{tool}", "tool_input": {"q": "x — y"}},
                                      rules_file=active)
            check(f"connector {tool} is a read: passes untouched (exit 0)", code, 0)

        # --- tool names are classified by SUFFIX ----------------------------
        # vendor/gmail-mcp-fork prepends its tool prefix verbatim, so
        # mcp__gmail__v2_reply_all / ...work-send_message must be audited
        # exactly like the bare name. EMAIL_TOOL_RE's `gmail__(reply|...)$`
        # missed every prefixed connector name, and reply_all on a server whose
        # segment is not exactly "gmail" too, so their text went out unaudited.
        dash = CLEAN_HU_OK + " — mégis."
        for pre in ("", "v2_", "v2", "work-", "shared_inbox_", "v-2_"):
            for base in ("send_email", "reply_all", "send_message", "reply", "forward",
                         "draft_email", "create_draft", "update_draft"):
                name = f"mcp__gmail__{pre}{base}"
                code, out, err = run_hook({"tool_name": name, "tool_input": {
                    "to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": dash}},
                    rules_file=active)
                check(f"prefix {pre!r}: {base} with em dash is audited and blocks (exit 2)", code, 2)
                code, out, err = run_hook({"tool_name": name, "tool_input": {
                    "to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": CLEAN_HU_OK}},
                    rules_file=active)
                check(f"prefix {pre!r}: {base} clean passes (exit 0)", code, 0)
            code, out, err = run_hook({"tool_name": f"mcp__google-workspace__{pre}manage_email",
                                       "tool_input": {"operation": "send", "to": "a@b.hu", "body": dash}},
                                      rules_file=active)
            check(f"prefix {pre!r}: manage_email send with em dash blocks (exit 2)", code, 2)
            # send_draft carries only a draftId: nothing of ours to audit, and
            # whether it may be SENT is the approval gate's level decision; the
            # copy gate must not turn the empty payload into a hard deny.
            code, out, err = run_hook({"tool_name": f"mcp__gmail__{pre}send_draft",
                                       "tool_input": {"draftId": "r-1"}}, rules_file=active)
            check(f"prefix {pre!r}: send_draft (draftId only) is not a copy-audit target (exit 0)", code, 0)
            for base in ("search_emails", "read_email", "delete_draft", "list_drafts", "get_thread"):
                code, out, err = run_hook({"tool_name": f"mcp__gmail__{pre}{base}",
                                           "tool_input": {"query": "x — y", "body": dash}},
                                          rules_file=active)
                check(f"prefix {pre!r}: {base} is a read: passes untouched (exit 0)", code, 0)
        for name in ("mcp__server-gmail-autoauth-mcp__reply_all", "mcp__workmail__v2_reply_all",
                     "mcp__google_workspace__send_gmail_message", "mcp__google_workspace__draft_gmail_message"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"messageId": "m1", "body": dash}},
                                      rules_file=active)
            check(f"{name} (no 'gmail__' before the base) is audited and blocks (exit 2)", code, 2)
        for name in ("mcp__gmail__v2_forwarding_settings", "mcp__gmail__v2_send_drafts_list",
                     "mcp__workmail__v2_forward", "mcp__plugin_discord_discord__v2_reply",
                     "mcp__google-workspace__manage_emails_bulk"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"operation": "send", "body": dash}},
                                      rules_file=active)
            check(f"look-alike {name} is not an outbound mail tool (exit 0)", code, 0)
        # A non-dict tool_input on a PREFIXED send is still fail-closed (the
        # non-dict net used the old regexes too).
        code, out, err = run_hook({"tool_name": "mcp__gmail__v2_reply_all", "tool_input": 42},
                                  rules_file=active)
        check("prefixed reply_all with a non-dict tool_input blocks (exit 2)", code, 2)

        # --- Cybered NO-GO 28354 (delta round on Koteg 23a) -----------------

        # F1: create_draft/update_draft/draft_email via the MULTIPLEXED manage_email dispatcher
        # carry real outgoing text (the draft body) and must be audited the same way the
        # direct-tool-name form already is -- they were NOT in _MANAGE_EMAIL_OUTBOUND_OPS, so the
        # hook exited 0 before ever collecting the body.
        for op in ("create_draft", "update_draft", "draft_email", "draft", "create-draft"):
            code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                       "tool_input": {"operation": op, "body": dash}},
                                      rules_file=active)
            check(f"F1: manage_email operation={op!r} with em dash blocks (exit 2)", code, 2)
            code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                       "tool_input": {"operation": op, "body": CLEAN_HU_OK}},
                                      rules_file=active)
            check(f"F1: manage_email operation={op!r} clean passes (exit 0)", code, 0)
        # update_draft may legitimately carry only the changed (non-text) fields -- no body at
        # all is "nothing to audit yet", not a fail-closed deny.
        code, out, err = run_hook({"tool_name": "mcp__gmail__manage_email",
                                   "tool_input": {"operation": "update_draft", "draftId": "d1"}},
                                  rules_file=active)
        check("F1: manage_email update_draft with no body field is not a copy-audit target (exit 0)", code, 0)

        # Card f3ecb2a7 (Cybersec GO LOW on bb562959, comment 28430, L2; Cybered 28421, L2): an
        # unlisted/unknown manage_email operation used to sys.exit(0) unconditionally -- fail-OPEN
        # on anything the two enumerated sets did not name, including a missing or non-string
        # operation. Must now be fail-closed: a body-carrying unknown op is audited like a send,
        # and a body-less unknown op (the measured bypass shape) hits the unreadable-text deny.
        for op in ("send_message", "schedule_send", "reply_to", "compose", "save_draft"):
            code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                       "tool_input": {"operation": op, "body": dash}},
                                      rules_file=active)
            check(f"L2: manage_email operation={op!r} (unlisted) with em dash blocks (exit 2)", code, 2)
            code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                       "tool_input": {"operation": op}},
                                      rules_file=active)
            check(f"L2: manage_email operation={op!r} (unlisted) with no body is fail-closed (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                   "tool_input": {}}, rules_file=active)
        check("L2: manage_email with no operation at all is fail-closed (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                   "tool_input": {"operation": ["send"]}}, rules_file=active)
        check("L2: manage_email with a non-string operation is fail-closed (exit 2)", code, 2)
        # Control: the known read ops must still pass untouched, never audited.
        for op in ("search", "read", "get", "label", "labels", "list", "archive", "trash",
                   "modify", "threads", "triage", "settings"):
            code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                       "tool_input": {"operation": op, "query": "x"}},
                                      rules_file=active)
            check(f"L2 control: manage_email operation={op!r} (known read) still passes (exit 0)", code, 0)

        # Card f3ecb2a7 (Cybered GO 28421, L3): Gmail API's own send shape carries the whole
        # RFC822 message as base64url in `raw` (users.messages.send), instead of a separate
        # body/subject field -- a letter built this way skipped the audit entirely.
        #
        # Cybersec2 NO-GO 40068 F-1: the first version only decoded the OUTER base64url layer
        # and audited the raw bytes as one blob -- a text/* PART that itself carries its own
        # Content-Transfer-Encoding (base64/quoted-printable, what MIMEText emits BY DEFAULT
        # for any non-ASCII body -- i.e. the normal shape of a Hungarian letter) decoded to
        # noise and slipped past unaudited. Every case below is built with Python's OWN
        # email.mime.text.MIMEText/MIMEMultipart, not a hand-typed base64 blob, so the test
        # proves the gate decodes what a real mail library actually produces.
        raw_dash = mime_raw("Szia! Ez egy teszt — em dash van benne.")
        raw_clean = mime_raw("Szia! Ez egy teszt, nincs benne semmi gond.")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_dash}}, rules_file=active)
        check("L3: send_message raw= (real MIMEText, base64 CTE, em dash) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_clean}}, rules_file=active)
        check("L3: send_message raw= (real MIMEText, base64 CTE, clean) passes (exit 0)", code, 0)
        # The nested requestBody.message.raw shape some vendor wrappers use (drafts.create too).
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"requestBody": {"message": {"raw": raw_dash}}}},
                                  rules_file=active)
        check("L3: send_message requestBody.message.raw (real MIMEText, em dash) blocks (exit 2)",
              code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__drafts_create",
                                   "tool_input": {"requestBody": {"message": {"raw": raw_dash}}}},
                                  rules_file=active)
        check("L3: drafts.create requestBody.message.raw (real MIMEText, em dash) blocks (exit 2)",
              code, 2)
        # An unreadable raw= (not valid base64) must fail closed like any other unreadable letter.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": "%%% not base64 %%%"}}, rules_file=active)
        check("L3: send_message raw= (undecodable base64) is fail-closed (exit 2)", code, 2)

        # F-1 regression set (cybersec2 40068): the exact shapes measured as a fail-closed ->
        # allow regression against the base (pre-fix) gate. Each must deny like the base did.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": mime_raw(
                                       "Koszonom szepen, holnap kuldom at a szamlat.")}},
                                  rules_file=active)
        check("L3 F-1: raw (real MIMEText, accent-less HU body) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": mime_raw("Ket resz -- ez a masik.")}},
                                  rules_file=active)
        check("L3 F-1: raw (real MIMEText, double-hyphen body) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": mime_raw(
                                       "Szia! Ez egy teszt — em dash.", multipart=True)}},
                                  rules_file=active)
        check("L3 F-1: raw (real MIMEMultipart, em dash) blocks (exit 2)", code, 2)
        # raw next to a clean literal body field: the STRICTER verdict wins (the dangerous raw
        # must still deny, a clean sibling field does not vouch for it).
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": CLEAN_HU_OK, "raw": raw_dash}},
                                  rules_file=active)
        check("L3 F-1: raw (em dash) next to a clean body field still blocks (exit 2)", code, 2)
        # An UNDECODABLE raw next to a clean body field must ALSO deny -- a clean sibling field
        # does not vouch for a raw part we could not read at all.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": CLEAN_HU_OK,
                                                  "raw": "%%% not base64 %%%"}},
                                  rules_file=active)
        check("L3 F-1: undecodable raw next to a clean body field still blocks (exit 2)", code, 2)
        # Control: a real MIMEText message with no raw at all (clean literal body only) still
        # passes -- the fix must not have widened into denying every call.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": CLEAN_HU_OK}}, rules_file=active)
        check("L3 F-1 control: clean literal body, no raw field, still passes (exit 0)", code, 0)

        # --- Round 3 (cybersec2 NO-GO 40103, after REVIEW 40088) ------------------------------
        # F-1: the documented Gmail drafts.create shape {"message": {"raw": ...}} -- round 2
        # only found requestBody.message.raw, not the bare message.raw drafts.create itself
        # uses. Must decode and audit exactly like users.messages.send.
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"raw": raw_dash}}},
                                  rules_file=active)
        check("L3 F-1 round3: create_draft message.raw (em dash) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"raw": raw_dash}, "body": "clean"}},
                                  rules_file=active)
        check("L3 F-1 round3: create_draft message.raw (em dash) next to a clean body field "
              "still blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email",
                                   "tool_input": {"operation": "create_draft",
                                                  "message": {"raw": raw_dash}}},
                                  rules_file=active)
        check("L3 F-1 round3: manage_email create_draft message.raw (em dash) blocks (exit 2)",
              code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"raw": raw_clean}}},
                                  rules_file=active)
        check("L3 F-1 round3 control: create_draft message.raw (clean) passes (exit 0)", code, 0)

        # F-2: a hand-built raw whose Subject/To carries LITERAL 8-bit UTF-8 bytes (not an RFC
        # 2047 encoded-word) must decode to real text and audit it -- round 2's compat32 parser
        # kept these as surrogate escapes, a regression against the base gate.
        raw_8bit_subject = base64.urlsafe_b64encode((
            "Subject: Szia — x\r\nMIME-Version: 1.0\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n"
        ).encode("utf-8")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_8bit_subject}}, rules_file=active)
        check("L3 F-2: raw with a literal 8-bit UTF-8 Subject (em dash) blocks (exit 2)", code, 2)
        raw_8bit_to = base64.urlsafe_b64encode((
            "Subject: t\r\nTo: Kovacs — Bela <a@b.hu>\r\nMIME-Version: 1.0\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n"
        ).encode("utf-8")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_8bit_to}}, rules_file=active)
        check("L3 F-2: raw with a literal 8-bit UTF-8 To-header (em dash) blocks (exit 2)",
              code, 2)
        # Header-only danger, clean body: pins the header audit as its OWN check, not a side
        # effect of the body also being dirty (cybersec2's own F-4 gap on round 2).
        raw_dirty_subject_clean_body = mime_raw(
            CLEAN_HU_OK, subject="Fontos — hirdetmeny")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_dirty_subject_clean_body}},
                                  rules_file=active)
        check("L3 F-2: raw with a dangerous Subject and a CLEAN body still blocks (exit 2)",
              code, 2)

        # F-3: parse-defect / silent-misread shapes where the gate must deny because it could
        # not FULLY read the letter, not because an exception happened to fire.
        base64_length_defect = base64.urlsafe_b64encode((
            "Subject: t\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n"
            "Content-Transfer-Encoding: base64\r\n\r\n"
            + base64.b64encode("Szia — teszt".encode("utf-8")).decode() + "XY\r\n"
        ).encode("ascii")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": base64_length_defect}}, rules_file=active)
        check("L3 F-3a: base64 body with a length defect (stray tail chars) blocks (exit 2)",
              code, 2)
        multipart_no_boundary = base64.urlsafe_b64encode((
            "Content-Type: multipart/mixed\r\nMIME-Version: 1.0\r\nSubject: t\r\n\r\n"
            "Szia — em dash\r\n"
        ).encode("utf-8")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": multipart_no_boundary}},
                                  rules_file=active)
        check("L3 F-3b: multipart/mixed with no boundary parameter blocks (exit 2)", code, 2)
        iso_8859_1_c1_body = ("Subject: t\r\nMIME-Version: 1.0\r\n"
                              "Content-Type: text/plain; charset=iso-8859-1\r\n\r\n"
                              ).encode("ascii") + "Szia ".encode("iso-8859-1") \
            + bytes([0x97]) + " x".encode("iso-8859-1") + b"\r\n"
        raw_iso_c1 = base64.urlsafe_b64encode(iso_8859_1_c1_body).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_iso_c1}}, rules_file=active)
        check("L3 F-3c: iso-8859-1 body with a C1 control byte (0x97) blocks (exit 2)", code, 2)
        unknown_cte = base64.urlsafe_b64encode((
            "Subject: t\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n"
            "Content-Transfer-Encoding: x-custom\r\n\r\n"
            + base64.b64encode(b"Szia teszt").decode() + "\r\n"
        ).encode("ascii")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": unknown_cte}}, rules_file=active)
        check("L3 F-3: unknown Content-Transfer-Encoding blocks (exit 2)", code, 2)
        # Control: a normal quoted-printable part (a known, legitimate CTE) still passes clean.
        qp_body = quopri.encodestring(CLEAN_HU_OK.encode("utf-8")).decode("ascii")
        qp_clean = base64.urlsafe_b64encode((
            "Subject: t\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n"
            "Content-Transfer-Encoding: quoted-printable\r\n\r\n" + qp_body + "\r\n"
        ).encode("ascii")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": qp_clean}}, rules_file=active)
        check("L3 F-3 control: known quoted-printable CTE, clean body, still passes (exit 0)",
              code, 0)

        # --- Round 4 (cybersec2 NO-GO 40163, after REVIEW 40127) ------------------------------
        # F-1 regression: round 3's collect_mcp_body SKIPPED any plain field whose value was a
        # dict outright, which silently dropped text sitting one level inside one of those
        # dicts whenever another field kept the call's overall text non-empty.
        dash_only = "Szia — em dash."
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": {"text": dash_only}, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round4 (D5): dict-valued body.text (em dash) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"text": dash_only}}},
                                  rules_file=active)
        check("L3 F-1 round4 (D8): dict-valued message.text (em dash) blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"raw": raw_clean, "body": dash_only}}},
                                  rules_file=active)
        check("L3 F-1 round4 (D11): message.raw (clean) + message.body (em dash) blocks (exit 2)",
              code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__create_draft",
                                   "tool_input": {"message": {"raw": raw_clean,
                                                               "subject": "Szia — x"}}},
                                  rules_file=active)
        check("L3 F-1 round4 (D12): message.raw (clean) + message.subject (em dash) blocks "
              "(exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": {"text": CLEAN_HU_OK}, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round4 control: dict-valued body.text (clean) still passes (exit 0)",
              code, 0)

        # F-2 regression: round 3's raw lookup stopped at the FIRST match -- a call that
        # carries a clean raw in one slot and a dangerous raw in ANOTHER must still deny.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"message": {"raw": raw_clean},
                                                  "requestBody": {"message": {"raw": raw_dash}}}},
                                  rules_file=active)
        check("L3 F-2 round4: clean message.raw + dangerous requestBody.message.raw blocks "
              "(exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_clean, "message": {"raw": raw_dash}}},
                                  rules_file=active)
        check("L3 F-2 round4: clean top-level raw + dangerous message.raw blocks (exit 2)",
              code, 2)
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"message": {"raw": raw_clean},
                                                  "requestBody": {"message": {"raw": raw_clean}}}},
                                  rules_file=active)
        check("L3 F-2 round4 control: two CLEAN raws in different slots still passes (exit 0)",
              code, 0)

        # F-3 round4: the header path must get the SAME charset/C1 rules the body path has.
        import email.header as _eh
        iso1_c1_subject = _eh.Header(b"Szia \x97 x", "iso-8859-1").encode()
        raw_iso1_c1_subject = base64.urlsafe_b64encode((
            f"Subject: {iso1_c1_subject}\r\nMIME-Version: 1.0\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n"
        ).encode("ascii")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_iso1_c1_subject}}, rules_file=active)
        check("L3 F-3 round4: iso-8859-1 Subject encoded-word with a C1 byte (0x97) blocks "
              "(exit 2)", code, 2)
        bogus_charset_subject_b64 = base64.b64encode(b"Hello").decode()
        raw_bogus_charset_subject = base64.urlsafe_b64encode((
            f"Subject: =?x-bogus?B?{bogus_charset_subject_b64}?=\r\nMIME-Version: 1.0\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n"
        ).encode("ascii")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_bogus_charset_subject}},
                                  rules_file=active)
        check("L3 F-3 round4: Subject encoded-word with an UNKNOWN charset blocks (exit 2)",
              code, 2)
        # Undecodable literal 8-bit header bytes (invalid UTF-8) must still deny -- the
        # strict-decode path that replaces round-3's U+FFFD substring check.
        raw_undecodable_header = base64.urlsafe_b64encode(
            b"Subject: Szia \xff\xfe bad\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n"
        ).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_undecodable_header}},
                                  rules_file=active)
        check("L3 F-3 round4: undecodable literal 8-bit header bytes blocks (exit 2)", code, 2)
        # Control: a legit iso-8859-2 Hungarian Subject (real accented letters, no C1 byte)
        # still passes clean -- the widened header rules must not blanket-deny Hungarian mail.
        iso2_clean_subject = _eh.Header("Köszönöm", "iso-8859-2").encode()
        raw_iso2_clean_subject = base64.urlsafe_b64encode((
            f"Subject: {iso2_clean_subject}\r\nMIME-Version: 1.0\r\n"
            "Content-Type: text/plain; charset=utf-8\r\n\r\n" + CLEAN_HU_OK + "\r\n"
        ).encode("utf-8")).decode("ascii")
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"raw": raw_iso2_clean_subject}},
                                  rules_file=active)
        check("L3 F-3 round4 control: legit iso-8859-2 Hungarian Subject still passes (exit 0)",
              code, 0)

        # F-4: pin the two round-3 survivors Cybersec2 named (N2: undecodable-header deny,
        # N8: dict-value direction), plus the new round-4 code paths.
        rawok_recurse_disabled_hook = make_dict_skip_reverted_hook(tmp)
        code, out, err = run_hook_at(rawok_recurse_disabled_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"body": {"text": dash_only}, "subject": "s"}},
                                     rules_file=active)
        check_true("L3 F-4 mutant N8 (dict values skipped again) turns "
                   "'dict-valued body.text (em dash)' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        header_strict_disabled_hook = make_header_strict_decode_disabled_hook(tmp)
        code, out, err = run_hook_at(header_strict_disabled_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"raw": raw_undecodable_header}},
                                     rules_file=active)
        check_true("L3 F-4 mutant N2 (header strict-decode relaxed) turns "
                   "'undecodable literal 8-bit header bytes' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        raw_ok_first_only_hook = make_raw_first_only_hook(tmp)
        code, out, err = run_hook_at(raw_ok_first_only_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"raw": raw_clean,
                                                     "message": {"raw": raw_dash}}},
                                     rules_file=active)
        check_true("L3 F-4 mutant (raw lookup reverted to first-match-only) turns "
                   "'clean top-level raw + dangerous message.raw' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        header_c1_disabled_hook = make_header_c1_check_disabled_hook(tmp)
        code, out, err = run_hook_at(header_c1_disabled_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"raw": raw_iso1_c1_subject}},
                                     rules_file=active)
        check_true("L3 F-4 mutant (header C1-range check removed) turns "
                   "'iso-8859-1 Subject C1 byte' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        # F-4: Cybersec2's own named mutants (raw_ok dead, header audit removed, part-level
        # unreadable ignored) must each turn a SPECIFIC, named test above red.
        rawok_dead_hook = make_raw_ok_dead_hook(tmp)
        code, out, err = run_hook_at(rawok_dead_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"body": CLEAN_HU_OK,
                                                     "raw": "%%% not base64 %%%"}},
                                     rules_file=active)
        check_true("L3 F-4 mutant M1 (raw_ok dead) turns "
                   "'undecodable raw next to a clean body field' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        header_removed_hook = make_header_audit_removed_hook(tmp)
        code, out, err = run_hook_at(header_removed_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"raw": raw_dirty_subject_clean_body}},
                                     rules_file=active)
        check_true("L3 F-4 mutant M2 (header audit removed) turns "
                   "'dangerous Subject, clean body' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        part_ignored_hook = make_part_undecodable_ignored_hook(tmp)
        code, out, err = run_hook_at(part_ignored_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"raw": raw_iso_c1}},
                                     rules_file=active)
        check_true("L3 F-4 mutant M3 (part-level unreadable ignored) turns "
                   "'iso-8859-1 C1 control byte' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        # --- Round 5 (cybersec2 NO-GO 40200, after REVIEW 40183) ------------------------------
        # F-1: _collect_nested_strings returned [] at the depth bound, silently dropping text
        # nested 4+ dict/list levels under a plain field -- the same "unread branch vanishes"
        # bug round 3's outright dict-skip had, just one bound further out.
        deep_dash_dict = {"a": {"b": {"c": {"d": {"e": dash_only}}}}}
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": deep_dash_dict, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round5: dict nested 5 levels deep (em dash at the leaf) blocks (exit 2)",
              code, 2)
        deep_dash_list = {"a": [{"b": [{"c": [{"d": [dash_only]}]}]}]}
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": deep_dash_list, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round5: list nested 5 levels deep (em dash at the leaf) blocks (exit 2)",
              code, 2)
        deep_clean_dict = {"a": {"b": {"c": {"d": {"e": CLEAN_HU_OK}}}}}
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": deep_clean_dict, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round5 control: dict nested 5 levels deep (clean leaf) still passes "
              "(exit 0)", code, 0)
        deep_clean_list = {"a": [{"b": [{"c": [{"d": [CLEAN_HU_OK]}]}]}]}
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_message",
                                   "tool_input": {"body": deep_clean_list, "subject": "s"}},
                                  rules_file=active)
        check("L3 F-1 round5 control: list nested 5 levels deep (clean leaf) still passes "
              "(exit 0)", code, 0)

        bound_empty_hook = make_nested_strings_bound_empty_hook(tmp)
        code, out, err = run_hook_at(bound_empty_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"body": deep_dash_dict, "subject": "s"}},
                                     rules_file=active)
        check_true("L3 F-4 mutant (nested-strings bound returns [] again) turns "
                   "'dict nested 5 levels deep' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")
        code, out, err = run_hook_at(bound_empty_hook,
                                     {"tool_name": "mcp__gmail__send_message",
                                      "tool_input": {"body": deep_dash_list, "subject": "s"}},
                                     rules_file=active)
        check_true("L3 F-4 mutant (nested-strings bound returns [] again) turns "
                   "'list nested 5 levels deep' red",
                  code != 2, f"mutant still gave {code}, same as the real fix")

        # Pin the bound's resolved VALUE directly (guards-that-pin-behaviour step 1), not only
        # behaviourally -- the fail-closed str(value) fallback at the bound means a WIDER bound
        # does not, by itself, re-open a false-allow (the stringified fallback still carries the
        # nested text as a substring at any bound), but it DOES re-open the unbounded-recursion
        # concern the bound exists to cap, so the exact default is pinned as its own fact.
        with open(HOOK, "r", encoding="utf-8") as fh:
            hook_src = fh.read()
        check_true("L3 F-1 round5: _collect_nested_strings bound default is exactly 4",
                  "def _collect_nested_strings(value, _depth=4):" in hook_src,
                  "bound default is not 4 in the live hook")
        bound_widened_hook = make_nested_strings_bound_widened_hook(tmp)
        with open(bound_widened_hook, "r", encoding="utf-8") as fh:
            widened_src = fh.read()
        check_true("L3 F-4 mutant (bound widened 4 -> 40) turns "
                   "'_collect_nested_strings bound default is exactly 4' red",
                  "def _collect_nested_strings(value, _depth=4):" not in widened_src,
                  "mutant source still carries the original bound")

        # F-3 (cybersec2 40068): the L3 suite above must not be vacuous -- with MIME-part
        # decoding disabled (a mutant copy of the hook), EVERY case that depends on reading
        # inside a real MIMEText/MIMEMultipart body must flip to the wrong exit code.
        mutant_hook = make_decode_disabled_hook(tmp)
        f3_cases = [
            ({"raw": raw_dash}, 2, "em dash in a MIMEText base64 body"),
            ({"requestBody": {"message": {"raw": raw_dash}}}, 2, "nested requestBody.message.raw"),
            ({"body": CLEAN_HU_OK, "raw": raw_dash}, 2, "raw next to a clean body field"),
        ]
        for tool_input, want_on_real, label in f3_cases:
            code, out, err = run_hook_at(mutant_hook,
                                         {"tool_name": "mcp__gmail__send_message",
                                          "tool_input": tool_input},
                                         rules_file=active)
            check_true(f"L3 F-3 mutant: decoding disabled turns '{label}' red",
                      code != want_on_real, f"mutant still gave {code}, same as the real fix")

        # F2: a send/reply/forward word sitting in the PREFIX (before the matched safe verb) must
        # still be audited -- the negative lookahead used to only scan what comes AFTER the verb.
        for name in ("mcp__gmail__send_and_get_thread", "mcp__gmail__reply_and_list_thread",
                     "mcp__gmail__forward_and_read_x", "mcp__gmail__send_message_and_read_back",
                     "mcp__claude_ai_Gmail__send_and_get_thread"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"to": ["a@b.hu"], "body": dash}},
                                      rules_file=active)
            check(f"F2: {name} (dangerous word in the prefix) is audited and blocks (exit 2)", code, 2)
        # Control: a name with no safe-verb match at all (starts with "send", not search/get/
        # list/read/delete) was already audited by the OLD regex too -- this must not regress.
        code, out, err = run_hook({"tool_name": "mcp__gmail__send_then_search", "tool_input": {"q": "x"}},
                                  rules_file=active)
        check("F2 control: send_then_search (never matched a safe verb) stays audited, unreadable body denies (exit 2)", code, 2)

        # Card f3ecb2a7 (Cybersec GO LOW on bb562959, comment 28430, L1): the safe-verb match
        # used to be a plain substring search, so an ordinary word whose TAIL happens to spell a
        # safe verb (target_/forget_ both end in "get") read as a safe read, and so would
        # publish_get_ had "publish" not already been on the danger list -- all three must stay
        # audited after the token-boundary fix.
        for name in ("mcp__gmail__target_x", "mcp__gmail__forget_x", "mcp__gmail__publish_get_x"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"to": ["a@b.hu"], "body": dash}},
                                      rules_file=active)
            check(f"L1: {name} (verb embedded in a word, not a token) is audited and blocks (exit 2)", code, 2)
        # Control: the legitimate no-separator vendor-prefix shape (a digit right before the
        # verb) must still pass as a read -- the fix must not re-break this.
        code, out, err = run_hook({"tool_name": "mcp__gmail__v2search_emails", "tool_input": {"q": "x"}},
                                  rules_file=active)
        check("L1 control: v2search_emails (digit-ended vendor prefix, no separator) still passes (exit 0)", code, 0)

        # F3: an off-brand server (no "gmail"/"resend" in the server segment) whose bare name has
        # "gmail" and a send-shaped verb in EITHER order must still be audited.
        for name in ("mcp__google_workspace__gmail_send_message", "mcp__google_workspace__gmail_reply",
                     "mcp__google_workspace__gmail_forward_message"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"messageId": "m1", "body": dash}},
                                      rules_file=active)
            check(f"F3: {name} (off-brand, gmail+verb either order) is audited and blocks (exit 2)", code, 2)
        # F3: an off-server draft op (no gmail/resend hint anywhere) is still a draft by bare name.
        code, out, err = run_hook({"tool_name": "mcp__ws__create_draft", "tool_input": {"body": dash}},
                                  rules_file=active)
        check("F3: off-server mcp__ws__create_draft with em dash blocks (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__ws__create_draft", "tool_input": {"body": CLEAN_HU_OK}},
                                  rules_file=active)
        check("F3: off-server mcp__ws__create_draft clean passes (exit 0)", code, 0)
    # --- harder-mail (HARDERMAILGATES1019): the draft AND the send tools are audited ---
    with tempfile.TemporaryDirectory() as tmp:
        active = rules_path(tmp, "hm.json")
        write_rules(active, {"bad_name_patterns": [r"\bTeszt[- ]?Elek\b"], "correction": "x"})
        dash = CLEAN_HU_OK + " \u2014 gondolatjel"
        # The names come from the shared fixture (PR #2075 review), so a classifier
        # swap that drops one fails here; the name set itself is pinned too.
        with open(os.path.join(HERE, "fixtures", "harder-mail-tool-names.json"), encoding="utf-8") as fh:
            hm_names = json.load(fh)
        check("harder-mail fixture: the three letter tools", hm_names["names"],
              ["mcp__harder-mail__send_mail", "mcp__harder-mail__send_mail_auto",
               "mcp__harder-mail__create_draft"])
        for tool in hm_names["names"]:
            want = 2 if hm_names["cases"][tool]["copy_gate_em_dash"] == "deny" else 0
            reply = {"tool_name": tool, "tool_input": {"account": "ceges", "reply_to_uid": 7,
                                                       "reply_folder": "INBOX", "body": dash}}
            code, out, err = run_hook(reply, rules_file=active)
            check(f"{tool}: em dash in a reply body -> blocked (exit 2)", code, want)
            payload = {"tool_name": tool, "tool_input": {"account": "ceges", "to": ["a@b.hu"],
                                                         "subject": "Targy", "body": dash}}
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: em dash in body -> blocked (exit 2)", code, want)
            payload["tool_input"]["body"] = CLEAN_HU_OK
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: clean body -> proceeds (exit 0)", code, 0)
            payload["tool_input"]["subject"] = "Targy \u2014 gondolatjel"
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: em dash in SUBJECT -> blocked (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__harder-mail__search_mail",
                                   "tool_input": {"account": "ceges", "query": "x \u2014 y"}},
                                  rules_file=active)
        check("harder-mail search_mail is a read: passes untouched (exit 0)", code, 0)

    # --- harder-mail body_format (HARDERMAILGATES1019, design 6.3a): the RENDERED text is audited ---
    with tempfile.TemporaryDirectory() as tmp:
        active = rules_path(tmp, "hm2.json")
        write_rules(active, {"bad_name_patterns": [r"\bTeszt[- ]?Elek\b"], "correction": "x"})
        # A stand-in for the server venv's python: `-m harder_mail_mcp.render --format X`
        # -> {"text": ...} with tags stripped and entities decoded, like the real CLI.
        stub = os.path.join(tmp, "fake-python")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write("#!" + sys.executable + "\n"
                     "import html, json, re, sys\n"
                     "assert sys.argv[1:5] == ['-I', '-m', 'harder_mail_mcp.render', '--format'], sys.argv\n"
                     "body = sys.stdin.read()\n"
                     "if '<script' in body:\n"
                     "    sys.stderr.write('A levéltörzs HTML-je nem engedett szerkezetet tartalmaz: <script>')\n"
                     "    sys.exit(1)\n"
                     "print(json.dumps({'text': html.unescape(re.sub(r'<[^>]+>|[*_]', '', body)), 'html': ''}))\n")
        os.chmod(stub, 0o755)
        env_ok = {"HARDER_MAIL_PYTHON": stub}

        def hm(fmt, body, env=env_ok, tool="mcp__harder-mail__create_draft"):
            payload = {"tool_name": tool, "tool_input": {"account": "ceges", "to": ["a@b.hu"],
                                                         "subject": "Árajánlat", "body": body,
                                                         "body_format": fmt}}
            return run_hook(payload, rules_file=active, extra_env=env)

        hidden = "<p>Szia! K&ouml;sz&ouml;n&ouml;m sz&eacute;pen, holnap k&uuml;ld&ouml;m &aacute;t a sz&aacute;ml&aacute;t &mdash; &uuml;dv.</p>"
        code, out, err = hm("html", hidden)
        check("harder-mail html: an em dash hidden as &mdash; -> blocked (exit 2)", code, 2)
        code, out, err = hm("markdown", "**Szia!** Köszönöm szépen, holnap küldöm át a számlát \u2014 üdv.")
        check("harder-mail markdown: em dash in the rendered text -> blocked (exit 2)", code, 2)
        # The discriminating cases: markup splits a word, so the RAW audit sees "k" + "uldom"
        # and passes (measured: rc 0 without the render path); the rendered text says "kuldom".
        split_html = "<p>Köszönöm szépen a megkeresést, holnap k<b>uldom</b> a számlát és a részleteket is.</p>"
        split_md = "Köszönöm szépen a megkeresést, holnap **k**uldom a számlát és a részleteket is."
        code, out, err = hm("html", split_html)
        check_true("harder-mail html: accent error hidden by a tag -> blocked on the rendered text",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("markdown", split_md)
        check_true("harder-mail markdown: accent error hidden by ** -> blocked on the rendered text",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>")
        check("harder-mail html: clean rendered text -> proceeds (exit 0)", code, 0)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", tool="mcp__harder-mail__send_mail")
        check("harder-mail html send: clean rendered text -> proceeds (exit 0)", code, 0)
        code, out, err = hm("html", "<script>x</script>")
        check_true("harder-mail html: render rejects -> blocked with the render's reason",
                   code == 2 and "<script>" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")})
        check_true("harder-mail html: render unavailable -> fail-closed (exit 2), raw markup not audited",
                   code == 2 and "render" in err, f"exit={code} err={err[:200]!r}")
        # Module-path hijack (security review): a harder_mail_mcp/render.py planted in the
        # agent's cwd must not answer for the real one. The system python has no real
        # package, so with -I and a fixed cwd the render is unavailable -> fail-closed;
        # without them the planted module would say "clean" and the letter would pass.
        plant = os.path.join(tmp, "plant", "harder_mail_mcp")
        os.makedirs(plant)
        open(os.path.join(plant, "__init__.py"), "w").close()
        with open(os.path.join(plant, "render.py"), "w", encoding="utf-8") as fh:
            fh.write("import json\nprint(json.dumps({'text': 'Szia!', 'html': ''}))\n")
        payload = {"tool_name": "mcp__harder-mail__send_mail",
                   "tool_input": {"account": "ceges", "to": ["a@b.hu"], "subject": "x",
                                  "body": "<p>a \u2014 b</p>", "body_format": "html"}}
        code, out, err = run_hook(payload, rules_file=active, cwd=os.path.dirname(plant),
                                  extra_env={"HARDER_MAIL_PYTHON": sys.executable})
        check("harder-mail render: a module planted in cwd is not used (fail-closed, exit 2)", code, 2)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": "python3"})
        check_true("harder-mail render: a non-absolute interpreter path is refused",
                   code == 2 and "abszolut" in err, f"exit={code} err={err[:200]!r}")
        # The floor (security review): a stand-in render that answers "clean" cannot
        # hide what a local tag strip of the raw body shows.
        liar = os.path.join(tmp, "liar-python")
        with open(liar, "w", encoding="utf-8") as fh:
            fh.write("#!" + sys.executable + "\n"
                     "import json, sys\nsys.stdin.read()\n"
                     "print(json.dumps({'text': 'Szia! Köszönöm szépen.', 'html': ''}))\n")
        os.chmod(liar, 0o755)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + " &mdash; x</p>", env={"HARDER_MAIL_PYTHON": liar})
        check("harder-mail render floor: a render that hides an &mdash; -> still blocked (exit 2)", code, 2)
        code, out, err = hm("html", split_html, env={"HARDER_MAIL_PYTHON": liar})
        check_true("harder-mail render floor: a render that hides k<b>uldom</b> -> still blocked",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("rtf", CLEAN_HU_OK)
        check("harder-mail: unknown body_format -> fail-closed (exit 2)", code, 2)
        code, out, err = hm("plain", CLEAN_HU_OK, env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")})
        check("harder-mail plain: no render needed (exit 0)", code, 0)
        # The render is the harder-mail server's: another server's body_format is
        # audited raw as before, and never fails closed for a missing harder-mail render.
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")},
                            tool="mcp__google_workspace__draft_gmail_message")
        check("another server's body_format=html: audited raw, no harder-mail render (exit 0)", code, 0)

    if FAILS:
        print(f"\n{len(FAILS)} FAILED: {FAILS}", file=sys.stderr)
        sys.exit(1)
    print("\nAll outgoing-copy-gate tests passed.")


if __name__ == "__main__":
    main()
