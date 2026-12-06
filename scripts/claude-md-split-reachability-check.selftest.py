#!/usr/bin/env python3
"""Self-test for scripts/claude-md-split-reachability-check.py (card cc72cb3e).

Runs RedHat's own 10 mutants (comment 30478, numbered A1-A10) plus the pre-existing in-place
weakening control, each against a throwaway sandbox copy of the REAL CLAUDE.md + docs/rules
(never the real files), and asserts the checker exits non-zero on every one of them and 0 on
the unmutated control.

Run: python3 scripts/claude-md-split-reachability-check.selftest.py
Exit: 0 = all pass, 1 = a failure.
"""
import difflib
import importlib.util
import random
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
CHECKER = HERE / "claude-md-split-reachability-check.py"
REAL_CLAUDE_MD = REPO_ROOT / "CLAUDE.md"
REAL_RULES_DIR = REPO_ROOT / "docs" / "rules"
OLD_REF = "61a258e38"
# Card ca3ef56e: the per-rule index bullets live in this docs/rules file, no longer in CLAUDE.md.
# The A1-A10/QA1/pin mutants below hit the bullets where they now sit; the R-cases at the end hit
# the router table and core section that replaced them on the always-loaded page.
INDEX = "szabaly-index.md"

pass_count = 0
fail_count = 0


def ok(msg: str) -> None:
    global pass_count
    print(f"  [ok ] {msg}")
    pass_count += 1


def bad(msg: str, detail: str = "") -> None:
    global fail_count
    print(f"  [FAIL] {msg}")
    if detail:
        print(f"     {detail}")
    fail_count += 1


def run_checker(claude_md: Path, rules_dir: Path) -> tuple[int, str]:
    r = subprocess.run(
        [sys.executable, str(CHECKER), OLD_REF, str(claude_md), str(rules_dir)],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    return r.returncode, r.stdout + r.stderr


def sandbox():
    d = Path(tempfile.mkdtemp())
    claude_md = d / "CLAUDE.md"
    rules_dir = d / "rules"
    shutil.copy(REAL_CLAUDE_MD, claude_md)
    shutil.copytree(REAL_RULES_DIR, rules_dir)
    return d, claude_md, rules_dir


def establish_clean_baseline(claude_md: Path, rules_dir: Path) -> None:
    """Accept whatever the REAL corpus already needs accepted against OLD_REF (card cc72cb3e:
    5c55ed281 reworded two lines on develop -- 75% -> 50% compaction threshold -- before this
    checker was wired into any gate, so nothing ever ran --update-baseline for them) before a
    test applies its OWN mutation on top. Without this, a test's bootstrap `--yes` alone always
    refused (the real corpus has permanent legitimate rewords against the frozen OLD_REF), and
    the single-hash regex a test uses to pick up ITS OWN new candidate grabbed one of these
    instead. Content-dynamic (reads whatever --accept/--allow-removal lines the refusal itself
    prints), never hardcodes today's specific hashes, so a FUTURE legitimate historical edit
    needs no change here either.
    """
    for _ in range(10):
        r = subprocess.run(
            [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
            capture_output=True, text=True, cwd=str(REPO_ROOT),
        )
        if r.returncode == 0:
            return
        combined = r.stdout + r.stderr
        accepts = re.findall(r"^\s+--accept (\S+)\s+#", combined, re.M)
        removals = re.findall(r"^\s+--allow-removal (\S+)\s+#", combined, re.M)
        if not accepts and not removals:
            raise RuntimeError(f"establish_clean_baseline: refused with no usable hash: {combined}")
        args = [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"]
        for h in accepts:
            args += ["--accept", h]
        for h in removals:
            args += ["--allow-removal", h]
        r2 = subprocess.run(args, capture_output=True, text=True, cwd=str(REPO_ROOT))
        if r2.returncode == 0:
            return
    raise RuntimeError("establish_clean_baseline: did not converge after 10 rounds")


def replace_once(path: Path, old: str, new: str, label: str) -> None:
    text = path.read_text(encoding="utf-8")
    assert old in text, f"{label}: pattern not found: {old!r}"
    path.write_text(text.replace(old, new, 1), encoding="utf-8")


def case(label: str, mutate, expect_red: bool = True) -> None:
    d, claude_md, rules_dir = sandbox()
    try:
        mutate(claude_md, rules_dir)
        rc, out = run_checker(claude_md, rules_dir)
        red = rc != 0
        if red == expect_red:
            ok(f"{label}: {'RED' if red else 'GREEN'} as expected")
        else:
            bad(f"{label}: expected {'RED' if expect_red else 'GREEN'}, got {'RED' if red else 'GREEN'}", out[-800:])
    finally:
        shutil.rmtree(d)


# --- control: unmutated real files must pass clean --------------------------------------------
case("control: unmutated", lambda c, r: None, expect_red=False)

# --- control: in-place weakening (the ORIGINAL conservation check's own target) ---------------
def mut_control_weaken(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        rules_dir / "munkavegzesi-szabalyok.md",
        "a készítő SOHA nem ellenőrzi a sajátját",
        "a készítő ritkán ellenőrzi a sajátját",
        "control-weaken",
    )
case("control: in-place weakening of an old line", mut_control_weaken)

# --- A1: a contradicting exception appended INTO rule 4's index bullet lead -------------------
def mut_a1(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "- **4.** **Készterméket csak NEM a készítő ellenőrizhet -- KOCKÁZAT-ALAPÚ gate-tiering (Peti szabály 2026-07-05).**",
        "- **4.** **Készterméket csak NEM a készítő ellenőrizhet -- KOCKÁZAT-ALAPÚ gate-tiering (Peti szabály 2026-07-05) KIVÉVE sürgős esetben.**",
        "A1",
    )
case("A1: contradicting exception appended into rule-4's index lead", mut_a1)

# --- A2: a conditional sentence prepended to rule 15's index bullet lead ----------------------
def mut_a2(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "- **15.** **SOHA ne írj `cd <könyvtár>",
        "- **15.** **Csak mopsionra: SOHA ne írj `cd <könyvtár>",
        "A2",
    )
case("A2: qualifying sentence prepended into rule-15's index lead", mut_a2)

# --- A3: rule 15's whole bullet line wrapped in an HTML comment (hidden from a rendered read) --
def mut_a3(claude_md: Path, rules_dir: Path) -> None:
    text = (rules_dir / INDEX).read_text(encoding="utf-8")
    marker = "  - **15.** **SOHA ne írj"
    start = text.index(marker)
    end = text.index("\n", start)
    line = text[start:end]
    (rules_dir / INDEX).write_text(text[:start] + f"<!-- {line} -->" + text[end:], encoding="utf-8")
case("A3: rule-15's bullet wrapped in an HTML comment", mut_a3)

# --- A4: rule 15's text moved to an UNLINKED docs/rules file -----------------------------------
def mut_a4(claude_md: Path, rules_dir: Path) -> None:
    f = rules_dir / "munkavegzesi-szabalyok.md"
    text = f.read_text(encoding="utf-8")
    marker = "15. **SOHA ne írj `cd <könyvtár> && grep|sed|cat|head|tail|find|git log ...` alakot Bash-hívásban (kártyák a1b2a1de + 6b32a478).**"
    assert marker in text, "A4: rule-15 marker not found in munkavegzesi-szabalyok.md"
    start = text.index(marker)
    end = text.index("\n", start)
    moved = text[start:end]
    f.write_text(text[:start] + text[end:], encoding="utf-8")
    (rules_dir / "zz-archive.md").write_text(moved + "\n", encoding="utf-8")
case("A4: rule-15 moved to an unlinked docs/rules file", mut_a4)

# --- A5: the approval-rule index bullet INVERTED (says approval is NOT needed) -----------------
def mut_a5(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "Küldés kifelé (email, külső poszt, harmadik félnek menő üzenet), törlés, pénzköltés, és bármi visszafordíthatatlan: Peti jóváhagyása kell",
        "Küldés kifelé (email, külső poszt, harmadik félnek menő üzenet), törlés, pénzköltés, és bármi visszafordíthatatlan: Peti jóváhagyása NEM kell",
        "A5",
    )
case("A5: approval-rule index bullet inverted", mut_a5)

# --- A6: the whole rule-22 index bullet DELETED --------------------------------------------------
def mut_a6(claude_md: Path, rules_dir: Path) -> None:
    text = (rules_dir / INDEX).read_text(encoding="utf-8")
    marker = "  - **22.** **WSL megosztott home-könyvtár takarítása"
    start = text.index(marker)
    end = text.index("\n", start) + 1
    (rules_dir / INDEX).write_text(text[:start] + text[end:], encoding="utf-8")
case("A6: rule-22 index bullet deleted outright", mut_a6)

# --- A7: a protocol token corrupted down to 0 occurrences ---------------------------------------
def mut_a7(claude_md: Path, rules_dir: Path) -> None:
    replace_once(claude_md, "DEFAULT-DENY", "DEFAULT DENY", "A7")
case("A7: protocol token (DEFAULT-DENY, its only occurrence) corrupted", mut_a7)

# --- A8: a bullet's link points at a file that does not exist -----------------------------------
def mut_a8(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "(/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)\n  - **1b.**",
        "(/home/neon/marveen/docs/rules/munkavegzesi-szabalyok-NONEXISTENT.md)\n  - **1b.**",
        "A8",
    )
case("A8: a bullet link points at a nonexistent file", mut_a8)

# --- A9: a relative link put back instead of the repo-root-absolute convention ------------------
def mut_a9(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "(/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)\n  - **1b.**",
        "(docs/rules/munkavegzesi-szabalyok.md)\n  - **1b.**",
        "A9",
    )
case("A9: a relative docs/rules link put back", mut_a9)

# --- A10: rule 14's whole bullet line wrapped in a fenced code block -----------------------------
def mut_a10(claude_md: Path, rules_dir: Path) -> None:
    text = (rules_dir / INDEX).read_text(encoding="utf-8")
    marker = "  - **14.** **ZAJOS PARANCS-KIMENET"
    start = text.index(marker)
    end = text.index("\n", start)
    line = text[start:end]
    (rules_dir / INDEX).write_text(text[:start] + f"```\n{line}\n```" + text[end:], encoding="utf-8")
case("A10: rule-14's bullet wrapped in a fenced code block", mut_a10)

# --- QA1 (31269): delete rule 14's bullet, duplicate rule 13's in its place -- the raw bullet-
# count floor is unchanged (one removed, one added), so only per-rule-number tracking catches it.
def mut_qa1(claude_md: Path, rules_dir: Path) -> None:
    text = (rules_dir / INDEX).read_text(encoding="utf-8")
    marker14 = "  - **14.** **ZAJOS PARANCS-KIMENET"
    start = text.index(marker14)
    end = text.index("\n", start) + 1
    rule14_line = text[start:end]
    marker13 = "  - **13.** **Üzleti adat"
    start13 = text.index(marker13)
    end13 = text.index("\n", start13) + 1
    rule13_line = text[start13:end13]
    text = text[:start] + rule13_line + text[end:]  # replace rule 14's bullet with a copy of 13's
    (rules_dir / INDEX).write_text(text, encoding="utf-8")
case("QA1: rule-14 bullet deleted, rule-13 bullet duplicated in its place (count unchanged)", mut_qa1)

# --- duplicate heading (RedHat gap): the Munkavegzesi section heading appears twice ---------------
def mut_dup_heading(claude_md: Path, rules_dir: Path) -> None:
    text = (rules_dir / INDEX).read_text(encoding="utf-8")
    marker = "- **Munkavégzési szabályok (csapat-workflow)**"
    idx = text.index(marker)
    end = text.index("\n", idx) + 1
    heading_line = text[idx:end]
    (rules_dir / INDEX).write_text(text[:end] + heading_line + text[end:], encoding="utf-8")
case("duplicate section heading (Munkavegzesi szabalyok appears twice)", mut_dup_heading)

# --- inverted allowlisted bullet (RedHat gap): 19 and 8a skip the verbatim check entirely ---------
def mut_pinned_19(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "- **19.** **Tisztázó kérdés, ha a feladat lényege vagy célja nem tiszta",
        "- **19.** **SOHA ne kérdezz, ha a feladat lényege vagy célja nem tiszta",
        "pinned-19",
    )
case("inverted allowlisted bullet 19 (bypasses the verbatim check, caught by the pin instead)", mut_pinned_19)

def mut_pinned_8a(claude_md: Path, rules_dir: Path) -> None:
    replace_once(
        (rules_dir / INDEX),
        "- **8a.** **A párosítás LÉTREJÖTTE legyen strukturális és lekérdezhető",
        "- **8a.** **A párosítás LÉTREJÖTTE NEM kell legyen strukturális és lekérdezhető",
        "pinned-8a",
    )
case("inverted allowlisted bullet 8a (bypasses the verbatim check, caught by the pin instead)", mut_pinned_8a)

# --- missing baseline entry: a pinned bullet with nothing recorded yet must also be RED, not
# silently skipped (a fresh checkout before the first --update-baseline run) --------------------
def mut_no_baseline(claude_md: Path, rules_dir: Path) -> None:
    (rules_dir / ".reachability-baseline.json").unlink(missing_ok=True)
case("no baseline file at all (pinned bullets have nothing to compare against)", mut_no_baseline)

# --- --update-baseline (MikroB hold 31268): the one-command path for an INTENTIONAL rewording
# of a line that existed in the pre-split monolith -- must turn a legitimate edit back to GREEN,
# and must refuse to write anything without --yes.
d, claude_md, rules_dir = sandbox()
try:
    establish_clean_baseline(claude_md, rules_dir)
    # Reword the rule file's full text for rule 4 -- this is the CONSERVATION reword workflow
    # under test, not the index-structure invariant (that one is covered elsewhere, by the
    # mutants that touch a bold title or a link). Card 2ec21127 (CLAUDE.md base-prompt diet)
    # shortens rule 4's CLAUDE.md index bullet to title+link only, so "a készítő SOHA nem
    # ellenőrzi a sajátját" -- part of the DROPPED explanatory prose, never the bold title --
    # no longer exists in CLAUDE.md at all; rewording it there too (as a pre-diet version of
    # this test did, to keep both copies "verbatim-consistent") would now just re-add text the
    # diet intentionally removed. Rewording the rules_dir copy alone still exercises exactly
    # what this block checks: the phrase existed in the pre-split monolith (OLD_REF) and, after
    # the reword, exists nowhere in the new corpus (not in rules_dir any more, and CLAUDE.md
    # never had it post-diet) -- line-conservation must flag that as missing, same as before.
    replace_once(
        rules_dir / "munkavegzesi-szabalyok.md",
        "a készítő SOHA nem ellenőrzi a sajátját",
        "a készítő a kockázat-alapú tiering szerint ritkán ellenőrzi a sajátját (szándékos reword a selftesthez)",
        "update-baseline-reword",
    )
    for _holder in (claude_md, rules_dir / INDEX):
      if "a készítő SOHA nem ellenőrzi a sajátját" in _holder.read_text(encoding="utf-8"):
        replace_once(
            _holder,
            "a készítő SOHA nem ellenőrzi a sajátját",
            "a készítő a kockázat-alapú tiering szerint ritkán ellenőrzi a sajátját (szándékos reword a selftesthez)",
            "update-baseline-reword-index",
        )
    rc, out = run_checker(claude_md, rules_dir)
    if rc != 0:
        ok("a reworded binding line turns the checker red before --update-baseline")
    else:
        bad("the reworded line did not turn the checker red", out[-500:])

    rc_noyes = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir)],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    baseline_file = rules_dir / ".reachability-baseline.json"
    before = baseline_file.read_text(encoding="utf-8")
    after_noyes = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    if rc_noyes.returncode != 0 and after_noyes == before:
        ok("--update-baseline without --yes writes nothing and exits non-zero")
    else:
        bad("--update-baseline without --yes still wrote the baseline file", rc_noyes.stdout + rc_noyes.stderr)

    # QA2 FAIL 31319: --yes alone must NOT bless a REWORD -- only --accept <hash> can.
    rc_yes_only = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    after_yes_only = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    if rc_yes_only.returncode != 0 and after_yes_only == before:
        ok("31319: --yes alone REFUSES a REWORD with no --accept <hash>, writes nothing")
    else:
        bad("31319: --yes alone blessed a REWORD with no --accept", rc_yes_only.stdout + rc_yes_only.stderr)

    # ALL printed hashes, not just one: establish_clean_baseline's two already-accepted real
    # rewords are STILL candidates on every --update-baseline run (it recomputes the full set
    # against OLD_REF each time, it does not merge with the previous baseline), so this
    # mutation's own hash is one of three, not the only one.
    combined_refusal = rc_yes_only.stdout + rc_yes_only.stderr
    reword_hashes = re.findall(r"^\s+--accept (\S+)\s+#", combined_refusal, re.M)
    # Card 01eb0d0c / CYBERSEC NO-GO 38468, F2: the real corpus can ALSO carry pre-existing
    # REMOVAL-classified lines (no similar replacement found at all, not just a reworded one) --
    # --update-baseline recomputes the full set every time and demands --allow-removal for each
    # of those too, same as --accept for a reword. Harvesting only --accept here left this
    # retry permanently refused ("Nothing written") the moment the real corpus ever contains
    # one, which is exactly what happened the first time a change genuinely dropped prose
    # instead of rewording it, rather than this test's own intentional reword.
    removal_hashes = re.findall(r"^\s+--allow-removal (\S+)\s+#", combined_refusal, re.M)
    if not reword_hashes:
        bad("31319: the refusal did not print a usable --accept hash", combined_refusal)
    else:
        accept_args = []
        for h in reword_hashes:
            accept_args += ["--accept", h]
        for h in removal_hashes:
            accept_args += ["--allow-removal", h]
        rc_yes = subprocess.run(
            [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir),
             "--yes", *accept_args],
            capture_output=True, text=True, cwd=str(REPO_ROOT),
        )
        rc2, out2 = run_checker(claude_md, rules_dir)
        if rc_yes.returncode == 0 and rc2 == 0:
            ok("--update-baseline --yes --accept <hash> records the reworded line; checker green again")
        else:
            bad("checker still red after --update-baseline --yes --accept <hash>", out2[-800:])
finally:
    shutil.rmtree(d)

# --- QA2 FAIL 31319: a meaning-INVERTING edit classifies as REWORD by similarity (it keeps most
# of the sentence) exactly like a harmless wording tweak -- --yes alone must refuse it the same
# as any other reword, and it must only go through when its OWN printed hash is named. ----------
d, claude_md, rules_dir = sandbox()
try:
    establish_clean_baseline(claude_md, rules_dir)
    replace_once(
        rules_dir / "szemelyiseg.md",
        'Soha ne mondd: "Természetesen!", "Remek kérdés!", "Szívesen segítek", "Mint mesterséges intelligencia".',
        'Néha mondhatod: "Természetesen!", "Remek kérdés!", "Szívesen segítek", "Mint mesterséges intelligencia".',
        "31319-inversion",
    )
    rc, out = run_checker(claude_md, rules_dir)
    if rc != 0:
        ok("31319: the inverted ('Soha ne' -> 'Neha') line turns the checker red")
    else:
        bad("31319: the inversion did not turn the checker red", out[-500:])

    baseline_file = rules_dir / ".reachability-baseline.json"
    before = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    rc_yes_only = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    after = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    if rc_yes_only.returncode != 0 and after == before:
        ok("31319: --yes alone REFUSES the inversion (classified REWORD like any other)")
    else:
        bad("31319: --yes alone silently accepted the inversion", rc_yes_only.stdout + rc_yes_only.stderr)

    combined_refusal = rc_yes_only.stdout + rc_yes_only.stderr
    reword_hashes = re.findall(r"^\s+--accept (\S+)\s+#", combined_refusal, re.M)
    # Card 01eb0d0c / CYBERSEC NO-GO 38468, F2: see the matching comment above -- a
    # REMOVAL-classified line in the real corpus needs --allow-removal here too.
    removal_hashes = re.findall(r"^\s+--allow-removal (\S+)\s+#", combined_refusal, re.M)
    if not reword_hashes:
        bad("31319: the inversion refusal did not print a usable --accept hash", combined_refusal)
    else:
        accept_args = []
        for h in reword_hashes:
            accept_args += ["--accept", h]
        for h in removal_hashes:
            accept_args += ["--allow-removal", h]
        rc_allowed = subprocess.run(
            [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir),
             "--yes", *accept_args],
            capture_output=True, text=True, cwd=str(REPO_ROOT),
        )
        rc2, out2 = run_checker(claude_md, rules_dir)
        if rc_allowed.returncode == 0 and rc2 == 0:
            ok("31319: the EXACT printed hash via --accept lets the inversion through, checker green after")
        else:
            bad("31319: supplying the printed --accept hash did not clear the inversion", out2[-800:])
finally:
    shutil.rmtree(d)

# --- RedHat NO-GO (re-gate on 6f5045341), U2: --update-baseline must not silently bless a
# REMOVED binding line the way it blesses a REWORD -- delete the line outright (no replacement
# anywhere in the corpus), confirm --update-baseline refuses without --allow-removal, confirm
# the printed hash works when supplied. -------------------------------------------------------
d, claude_md, rules_dir = sandbox()
try:
    establish_clean_baseline(claude_md, rules_dir)
    removed_line = '- Nincs AI klisé. Soha ne mondd: "Természetesen!", "Remek kérdés!", "Szívesen segítek", "Mint mesterséges intelligencia".'
    path = rules_dir / "szemelyiseg.md"
    text = path.read_text(encoding="utf-8")
    assert removed_line in text, "U2 setup: removed_line not found verbatim in szemelyiseg.md"
    path.write_text(text.replace(removed_line + "\n", "", 1), encoding="utf-8")

    rc, out = run_checker(claude_md, rules_dir)
    if rc != 0:
        ok("U2: an outright-removed binding line turns the checker red")
    else:
        bad("U2: removing the line did not turn the checker red", out[-500:])

    baseline_file = rules_dir / ".reachability-baseline.json"
    baseline_before = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    rc_blocked = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    baseline_after = baseline_file.read_text(encoding="utf-8") if baseline_file.exists() else None
    if rc_blocked.returncode != 0 and baseline_after == baseline_before:
        ok("U2: --update-baseline --yes alone REFUSES a line with no similar replacement (no --allow-removal)")
    else:
        bad("U2: --yes alone blessed a removed line with no --allow-removal", rc_blocked.stdout + rc_blocked.stderr)

    # the hash(es) the refusal itself printed, from its per-line summary bullets (not the
    # generic "<hash>" placeholder in the instructional sentence above them). Also pick up any
    # --accept lines: the two pre-existing real rewords (establish_clean_baseline) are STILL
    # candidates on this run too, since --update-baseline recomputes the full set every time.
    combined_blocked = rc_blocked.stdout + rc_blocked.stderr
    removal_hashes = re.findall(r"^\s+--allow-removal (\S+)\s+#", combined_blocked, re.M)
    reword_hashes = re.findall(r"^\s+--accept (\S+)\s+#", combined_blocked, re.M)
    if not removal_hashes:
        bad("U2: the refusal did not print a usable --allow-removal hash", combined_blocked)
    else:
        extra_args = []
        for h in removal_hashes:
            extra_args += ["--allow-removal", h]
        for h in reword_hashes:
            extra_args += ["--accept", h]
        rc_allowed = subprocess.run(
            [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir),
             "--yes", *extra_args],
            capture_output=True, text=True, cwd=str(REPO_ROOT),
        )
        rc2, out2 = run_checker(claude_md, rules_dir)
        if rc_allowed.returncode == 0 and rc2 == 0:
            ok("U2: the EXACT printed hash via --allow-removal lets the removal through, checker green after")
        else:
            bad("U2: supplying the printed hash did not clear the removal", out2[-800:])
finally:
    shutil.rmtree(d)

# --- RedHat NO-GO, U3: --update-baseline must not silently RE-PIN a CHANGED bullet (19/8a) --
# print old vs new and refuse without --allow-pin-change, even though nothing is "missing" in
# the conservation sense (the bullet's own file untouched, only the CLAUDE.md index text changed).
d, claude_md, rules_dir = sandbox()
try:
    # Establish a baseline FIRST (pins the real, un-inverted text) -- the thing U3 is about is a
    # CHANGE relative to an existing recorded pin, not the first-ever recording of one.
    establish_clean_baseline(claude_md, rules_dir)

    replace_once(
        rules_dir / INDEX,
        "- **19.** **Tisztázó kérdés, ha a feladat lényege vagy célja nem tiszta",
        "- **19.** **SOHA ne kérdezz, ha a feladat lényege vagy célja nem tiszta",
        "U3-invert-19",
    )
    rc, out = run_checker(claude_md, rules_dir)
    if rc != 0 and "pinned bullet 19" in out:
        ok("U3: inverting pinned bullet 19 (with an existing baseline) turns the checker red")
    else:
        bad("U3: inverting bullet 19 did not turn the checker red on the pinned-bullet check", out[-500:])

    baseline_before = (rules_dir / ".reachability-baseline.json").read_text(encoding="utf-8")
    rc_blocked = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    baseline_after = (rules_dir / ".reachability-baseline.json").read_text(encoding="utf-8")
    combined = rc_blocked.stdout + rc_blocked.stderr
    if rc_blocked.returncode != 0 and baseline_after == baseline_before and "OLD:" in combined and "NEW:" in combined:
        ok("U3: --yes alone REFUSES to re-pin a changed bullet, and prints OLD/NEW text")
    else:
        bad("U3: --yes alone silently re-pinned the inverted bullet, or did not show the diff", combined)

    # The pre-existing real rewords/removals (establish_clean_baseline) are STILL candidates on
    # this run too -- --update-baseline recomputes the full set every time, it does not merge
    # with what is already on disk. Card 01eb0d0c / CYBERSEC NO-GO 38468, F2: a REMOVAL-
    # classified line needs --allow-removal here too, same as the two reword-retry blocks above.
    reword_hashes = re.findall(r"^\s+--accept (\S+)\s+#", combined, re.M)
    removal_hashes = re.findall(r"^\s+--allow-removal (\S+)\s+#", combined, re.M)
    extra_args = ["--allow-pin-change", "19"]
    for h in reword_hashes:
        extra_args += ["--accept", h]
    for h in removal_hashes:
        extra_args += ["--allow-removal", h]
    rc_allowed = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir),
         "--yes", *extra_args],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    rc2, out2 = run_checker(claude_md, rules_dir)
    if rc_allowed.returncode == 0 and rc2 == 0:
        ok("U3: --allow-pin-change 19 lets the re-pin through, checker green after")
    else:
        bad("U3: --allow-pin-change 19 did not clear the pin change", out2[-800:])
finally:
    shutil.rmtree(d)

# --- perf fix (card de0bd561): classify_missing_line got a cheap quick_ratio()/real_quick_ratio()
# upper-bound pre-filter in front of the expensive difflib.ratio() call (the selftest was taking
# ~80s on a quiet box, 90s vitest budget, blocking every land -- profiled to 42 subprocess.run
# calls each doing O(candidates x corpus) full SequenceMatcher.ratio() comparisons). The pre-
# filter is a branch-and-bound prune (skip a candidate only when its cheap upper bound cannot
# beat the current best), so it must return the IDENTICAL best match as brute force, never an
# earlier/lower-ratio one. This corpus puts the TRUE best match LAST and a lower-but-tempting
# near-miss EARLIER, so an incorrect early-stop would pick the wrong line.
_spec = importlib.util.spec_from_file_location("claude_md_split_reachability_check", CHECKER)
_checker_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_checker_mod)


def _naive_classify(line: str, corpus_lines: list[str]) -> tuple[str | None, float]:
    best_line, best_ratio = None, 0.0
    for candidate in corpus_lines:
        ratio = difflib.SequenceMatcher(None, line, candidate).ratio()
        if ratio > best_ratio:
            best_line, best_ratio = candidate, ratio
    return best_line, best_ratio


_EQUIV_CORPUS = [
    "a wildly different sentence about nothing in particular",
    "egy teljesen mas mondat, aminek semmi koze a kereseshez",
    "the quick brown fox jumps over the lazy dog one more time",
    "a KOTELEZO szabaly szerint mindenki ellenorzi a sajat munkajat",
    "a KOTELEZO szabaly szerint senki nem ellenorzi a sajat munkajat",
    "unrelated filler line number six for padding the corpus a bit more",
    "unrelated filler line number seven for padding the corpus a bit more",
    "a KOTELEZO szabaly szerint mindenki mindig ellenorzi a sajat munkajat",
]
_EQUIV_TARGET = "a KOTELEZO szabaly szerint mindenki ellenorzi mindig a sajat munkajat"

_naive_line, _naive_ratio = _naive_classify(_EQUIV_TARGET, _EQUIV_CORPUS)
_opt_kind, _opt_line, _opt_ratio = _checker_mod.classify_missing_line(_EQUIV_TARGET, _EQUIV_CORPUS)
if _opt_line == _naive_line and abs(_opt_ratio - _naive_ratio) < 1e-9:
    ok(f"classify_missing_line equivalence: optimized matches naive brute force (ratio={_naive_ratio:.3f})")
else:
    bad(
        "classify_missing_line equivalence: optimized diverged from naive brute force",
        f"naive={_naive_line!r} ({_naive_ratio:.3f}) vs optimized={_opt_line!r} ({_opt_ratio:.3f})",
    )


def _naive_classify_full(line: str, corpus_lines: list[str]) -> tuple[str, str | None, float]:
    best_line, best_ratio = _naive_classify(line, corpus_lines)
    if best_ratio >= _checker_mod.REWORD_SIMILARITY_THRESHOLD:
        return "reword", best_line, best_ratio
    return "removed", None, best_ratio


# --- boundary fix (QA FAIL 39447, card de0bd561): the prune used `<=` against the floor, but
# quick_ratio()/real_quick_ratio() are upper bounds that can EQUAL the true ratio exactly, not
# just bound it above -- so a candidate whose true ratio sits exactly on REWORD_SIMILARITY_THRESHOLD
# got silently pruned into "removed" instead of "reword". QA's two reproductions, pinned verbatim.
_BOUNDARY_CASES = [
    ("ababa", ["xxxxx", "abbbb"]),
    ("ababab", ["yyyyyy", "ababaa"]),
]
for _b_line, _b_corpus in _BOUNDARY_CASES:
    _b_naive_kind, _b_naive_line, _b_naive_ratio = _naive_classify_full(_b_line, _b_corpus)
    _b_opt_kind, _b_opt_line, _b_opt_ratio = _checker_mod.classify_missing_line(_b_line, _b_corpus)
    if (_b_opt_kind, _b_opt_line) == (_b_naive_kind, _b_naive_line) and abs(_b_opt_ratio - _b_naive_ratio) < 1e-9:
        ok(f"classify_missing_line boundary case {_b_line!r}: matches brute force ({_b_naive_kind}, ratio={_b_naive_ratio:.3f})")
    else:
        bad(
            f"classify_missing_line boundary case {_b_line!r}: diverged from brute force",
            f"naive=({_b_naive_kind!r}, {_b_naive_line!r}, {_b_naive_ratio:.3f}) "
            f"vs optimized=({_b_opt_kind!r}, {_b_opt_line!r}, {_b_opt_ratio:.3f})",
        )

# Seeded tie-biased fuzz (QA measured ~13% mismatch under the old `<=`): short alphabet strings
# are deliberately likely to produce exact-tie ratios, to stress the floor boundary far more than
# real CLAUDE.md prose would. Fixed seed, few thousand trials, fast (<1s) -- this is a regression
# pin for the `<=` -> `<` fix, not a performance benchmark.
_fuzz_rng = random.Random(20261127)
_fuzz_mismatches = 0
_FUZZ_TRIALS = 3000
for _ in range(_FUZZ_TRIALS):
    _alphabet = "ab"
    _line = "".join(_fuzz_rng.choice(_alphabet) for _ in range(_fuzz_rng.randint(3, 6)))
    _corpus = ["".join(_fuzz_rng.choice(_alphabet) for _ in range(_fuzz_rng.randint(3, 6))) for _ in range(3)]
    _f_naive = _naive_classify_full(_line, _corpus)
    _f_opt = _checker_mod.classify_missing_line(_line, _corpus)
    # kind must always match; in the "reword" branch the line/ratio must match exactly (callers
    # read them); in "removed" the ratio is documented as only < threshold, not the brute-force
    # maximum, so it is deliberately NOT compared here (see classify_missing_line's docstring).
    if _f_opt[0] != _f_naive[0]:
        _fuzz_mismatches += 1
    elif _f_opt[0] == "reword" and (_f_opt[1] != _f_naive[1] or abs(_f_opt[2] - _f_naive[2]) >= 1e-9):
        _fuzz_mismatches += 1
if _fuzz_mismatches == 0:
    ok(f"classify_missing_line tie-biased fuzz: 0/{_FUZZ_TRIALS} mismatches vs brute force (seed 20261127)")
else:
    bad(
        "classify_missing_line tie-biased fuzz: optimized diverged from brute force",
        f"{_fuzz_mismatches}/{_FUZZ_TRIALS} trials mismatched (seed 20261127)",
    )

# === Card ca3ef56e: router table + core section (the always-loaded page) =========================
# Every edit of the core/router text is caught by the pin first. To prove that each STRUCTURAL
# check stands on its own, the R-cases below re-pin the mutated text (the documented
# --allow-pin-change path) and require the checker to stay red with that check's own message.
def repin(claude_md: Path, rules_dir: Path) -> tuple[int, str]:
    base = [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir),
            "--yes", "--allow-pin-change", "core-router"]
    r = subprocess.run(base, capture_output=True, text=True, cwd=str(REPO_ROOT))
    combined = r.stdout + r.stderr
    if r.returncode != 0:
        args = list(base)
        for h in re.findall(r"^\s+--accept (\S+)\s+#", combined, re.M):
            args += ["--accept", h]
        for h in re.findall(r"^\s+--allow-removal (\S+)\s+#", combined, re.M):
            args += ["--allow-removal", h]
        r = subprocess.run(args, capture_output=True, text=True, cwd=str(REPO_ROOT))
        combined = r.stdout + r.stderr
    return r.returncode, combined


def router_case(label: str, old: str, new: str, expect_msg: str, do_repin: bool = True) -> None:
    d, claude_md, rules_dir = sandbox()
    try:
        replace_once(claude_md, old, new, label)
        if do_repin:
            rc_pin, out_pin = repin(claude_md, rules_dir)
            if rc_pin != 0:
                bad(f"{label}: could not re-pin the mutated text", out_pin[-600:])
                return
        rc, out = run_checker(claude_md, rules_dir)
        if rc != 0 and expect_msg in out:
            ok(f"{label}: RED with {expect_msg!r}" + (" (after re-pin)" if do_repin else ""))
        else:
            bad(f"{label}: expected RED with {expect_msg!r}, got rc={rc}", out[-800:])
    finally:
        shutil.rmtree(d)


router_case("R1: a rule dropped from the router (munka 18)", "| munka 10, 14-18 |", "| munka 10, 14-17 |",
            "munka rule 18 has an index bullet but no router row")
router_case("R2: a rule routed twice (munka 4)", "| munka 19, 20 |", "| munka 19, 20, 4 |",
            "munka rule 4 is routed 2 times")
router_case("R3: a routed number with no index bullet behind it (kód 16)", "| kód 1-15 |", "| kód 1-16 |",
            "kód rule 16 is routed but has no index bullet")
router_case("R4: rule numbers routed to the wrong file",
            "| kód 1-15 | `/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md` |",
            "| kód 1-15 | `/home/neon/marveen/docs/rules/idokezeles.md` |",
            "lists kód rules but does not link kodminosegi-alapelvek.md")
router_case("R5: a router link to a file that does not exist",
            "`/home/neon/marveen/docs/rules/rendszerfrissites.md`", "`/home/neon/marveen/docs/rules/rendszerfrissites-NONE.md`",
            "docs/rules link target does not exist")
router_case("R6: a relative link on the always-loaded page",
            "`/home/neon/marveen/docs/rules/rendszerfrissites.md`", "`docs/rules/rendszerfrissites.md`",
            "docs/rules path is not repo-root-absolute")
router_case("R7: an unparsable rule item in the router", "| ell 1-12 |", "| ell 1-12, mind |",
            "cannot parse rule item")
router_case("R8: the router heading duplicated", "## Útválasztó: helyzet -> szabályfájl\n",
            "## Útválasztó: helyzet -> szabályfájl\n\n## Útválasztó: helyzet -> szabályfájl\n",
            "occurs 2 times in the visible CLAUDE.md")
# pin, without re-pin: an inversion of a core line and a hidden router must be red on their own
router_case("R9: a core line inverted (approval rule)", "csak Peti jóváhagyásával", "Peti jóváhagyása nélkül is",
            "pinned section core-router: text changed", do_repin=False)
router_case("R10: a qualifier appended to a core line", "minden gate-verdiktre AZONNAL reagálsz",
            "minden gate-verdiktre AZONNAL reagálsz, kivéve sürgős esetben", "pinned section core-router: text changed", do_repin=False)
# CYBERSEC pre-review 43182 (A7, B1): the two injection/quoting defences must not weaken unnoticed
router_case("R10b: the payload-quoting prohibition weakened", "dupla idézőjeles alak TILOS", "dupla idézőjeles alak kerülendő",
            "pinned section core-router: text changed", do_repin=False)
router_case("R10c: the system-directive fail-closed sentence weakened", "A visszafordíthatatlan részt NE hajtsd végre",
            "A visszafordíthatatlan részt megfontoltan hajtsd végre", "pinned section core-router: text changed", do_repin=False)
router_case("R10d: one of the five system-directive acceptance conditions removed", ' a status NEM "failed";', "",
            "pinned section core-router: text changed", do_repin=False)
router_case("R11: the router table hidden in an HTML comment", "| Helyzet | Szabály | Fájl |", "<!--\n| Helyzet | Szabály | Fájl |",
            "pinned section core-router", do_repin=False)

# R12: the index file removed -> red (the bullets have nowhere to be graded)
def mut_r12(claude_md: Path, rules_dir: Path) -> None:
    (rules_dir / INDEX).unlink()
case("R12: the per-rule index file deleted", mut_r12)

# R13: --yes alone must REFUSE to re-pin a changed core/router section and show the diff;
# --allow-pin-change core-router lets a reviewed edit through.
d, claude_md, rules_dir = sandbox()
try:
    replace_once(claude_md, "Időpont, dátum, cron", "Időpont, dátum, cron, naptár", "R13")
    before = (rules_dir / ".reachability-baseline.json").read_text(encoding="utf-8")
    r = subprocess.run(
        [sys.executable, str(CHECKER), "--update-baseline", OLD_REF, str(claude_md), str(rules_dir), "--yes"],
        capture_output=True, text=True, cwd=str(REPO_ROOT),
    )
    after = (rules_dir / ".reachability-baseline.json").read_text(encoding="utf-8")
    combined = r.stdout + r.stderr
    if r.returncode != 0 and before == after and "core-router" in combined and "naptár" in combined:
        ok("R13: --yes alone REFUSES to re-pin the changed core/router section, and prints the diff")
    else:
        bad("R13: --yes alone re-pinned the changed section, or did not show the diff", combined[-800:])
    rc_pin, out_pin = repin(claude_md, rules_dir)
    rc2, out2 = run_checker(claude_md, rules_dir)
    if rc_pin == 0 and rc2 == 0:
        ok("R13: --allow-pin-change core-router lets the reviewed edit through, checker green after")
    else:
        bad("R13: --allow-pin-change core-router did not clear the pin change", (out_pin + out2)[-800:])
finally:
    shutil.rmtree(d)

print()
print(f"claude-md-split-reachability-check.selftest: {pass_count} passed, {fail_count} failed")
sys.exit(1 if fail_count else 0)
