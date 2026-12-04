#!/usr/bin/env python3
"""Self-test for npm-protect-guard.py (card 0e135261).

Run:  python3 scripts/hooks/npm-protect-guard.selftest.py
Exit: 0 = all pass, 1 = at least one case wrong.

The ALLOW half is the half that decides whether this guard survives. A guard that blocks
`npm run build`, or a legitimate install in an agent's OWN worktree, gets switched off within a day
and then protects nothing. Every ALLOW case below is a command the fleet really runs.

WHY A FAKE ROOT
The guard derives the protected checkout from its own location, so the honest way to test it is to
put a COPY of it in a throwaway root and build real directories underneath: a real node_modules, a
worktree that symlinks at it (the fleet's pattern, and the dangerous case), and an independent
project with its own modules. Testing against the live checkout instead would measure this machine's
layout -- and it did: an earlier version of this file "passed" only because the worktree it ran from
happened to symlink node_modules at ANOTHER install, which is exactly the confusion the rule is
about.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REAL_GUARD = Path(__file__).with_name("npm-protect-guard.py")
REAL_ROOT = Path(__file__).resolve().parents[2]

BLOCK = "block"
ALLOW = "allow"


def verdict(guard, cmd, cwd):
    payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": str(cwd)})
    p = subprocess.run([sys.executable, str(guard)], input=payload, capture_output=True, text=True)
    return (BLOCK if p.returncode == 2 else ALLOW), (p.stderr or "").strip()


def build_world(tmp):
    """A self-contained stand-in for the fleet's layout."""
    root = tmp / "fake-root"
    (root / "scripts" / "hooks").mkdir(parents=True)
    guard = root / "scripts" / "hooks" / "npm-protect-guard.py"
    shutil.copy2(REAL_GUARD, guard)
    (root / "package.json").write_text("{}")
    (root / "node_modules").mkdir()
    (root / "src").mkdir()

    linked = tmp / "worktree-symlinked"
    linked.mkdir()
    (linked / "package.json").write_text("{}")
    os.symlink(root / "node_modules", linked / "node_modules")

    private = tmp / "worktree-own-modules"
    private.mkdir()
    (private / "package.json").write_text("{}")
    (private / "node_modules").mkdir()

    outside = tmp / "unrelated-project"
    outside.mkdir()
    (outside / "package.json").write_text("{}")

    return guard, root, linked, private, outside


def main():
    tmp = Path(tempfile.mkdtemp(prefix="npm-guard-selftest-"))
    try:
        guard, root, linked, private, outside = build_world(tmp)
        cases = [
            # ---- the incident: a mutating package-manager command in the shared checkout --------
            (BLOCK, "npm ci", root),
            (BLOCK, "npm install", root),
            (BLOCK, "npm i", root),
            (BLOCK, "npm install --save-dev vitest", root),
            (BLOCK, "pnpm install", root),
            (BLOCK, "yarn install", root),
            (BLOCK, "npm ci --omit=dev", root),
            (BLOCK, "npm update", root),
            # a subdirectory counts: npm walks up to the root package.json
            (BLOCK, "npm ci", root / "src"),
            # one level of wrapper is phrasing, not evasion
            (BLOCK, 'bash -c "npm ci"', root),
            # reaching the shared tree from OUTSIDE it
            (BLOCK, f"cd {root} && npm ci", tmp),
            (BLOCK, f"npm install --prefix {root}", tmp),
            # the delete half
            (BLOCK, "rm -rf node_modules", root),
            (BLOCK, "rm -fr ./node_modules", root),
            (BLOCK, f"rm -rf {root}/node_modules", tmp),
            # ---- the case a cwd-only check would MISS -------------------------------------------
            # A "private" worktree whose node_modules is a SYMLINK into the shared tree. npm follows
            # the link, so this wipes the shared install exactly like running it in the root.
            (BLOCK, "npm ci", linked),
            (BLOCK, "npm install", linked),
            # ---- ALLOW: builds and tests, which the fleet runs constantly -----------------------
            (ALLOW, "npm run build", root),
            (ALLOW, "npm run typecheck", root),
            (ALLOW, "npm test", root),
            (ALLOW, "npx vitest run src/__tests__/x.test.ts", root),
            (ALLOW, "npm ls --depth=0", root),
            (ALLOW, "npm --version", root),
            # ---- ALLOW: an agent installing into its OWN real node_modules ---------------------
            (ALLOW, "npm ci", private),
            (ALLOW, "npm install", private),
            (ALLOW, "rm -rf node_modules", private),
            # ---- ALLOW: an unrelated project with no modules yet -------------------------------
            (ALLOW, "npm install", outside),
            # ---- ALLOW: removing a SYMLINK is not removing the shared tree ---------------------
            (ALLOW, "rm -rf node_modules", linked),
            # ---- ALLOW: the explicit, deliberate escape hatch ----------------------------------
            (ALLOW, "MARVEEN_ALLOW_NPM_WRITE=1 npm ci", root),
            (ALLOW, "MARVEEN_ALLOW_NPM_WRITE=1 rm -rf node_modules", root),
            # ---- ALLOW: the command quoted as DATA, not run ------------------------------------
            (ALLOW, "curl -d '{\"note\":\"never run npm ci in the shared checkout\"}' http://x", root),
            (ALLOW, "echo 'npm install is blocked here'", root),
            (ALLOW, "cat > doc.md <<'EOF'\nNe futtass npm ci-t a kozos fan!\nEOF", root),
            # ...but a real command after a heredoc still blocks
            (BLOCK, "cat > doc.md <<'EOF'\nharmless\nEOF\nnpm ci", root),
            # ---- ALLOW: unrelated commands that merely contain the word ------------------------
            (ALLOW, "grep -rn node_modules .gitignore", root),
            (ALLOW, "ls node_modules | head", root),
            (ALLOW, "rm -rf dist", root),
            (ALLOW, "rm -rf /tmp/some-scratch-dir", root),

            # ---- layer 2 (card 5a7e32e1): wrapper/decoy shapes layer 1's regex cannot see --------
            (BLOCK, "sudo npm ci", root),
            (BLOCK, "env NODE_ENV=production npm ci", root),
            (BLOCK, "/usr/bin/env bash -c 'npm ci'", root),
            (BLOCK, "/bin/bash -c 'npm ci'", root),
            (BLOCK, "dash -c 'npm ci'", root),
            (BLOCK, "ksh -c 'npm ci'", root),
            (BLOCK, "bash -c \"sh -c 'npm ci'\"", root),  # nested -c, two levels
            (BLOCK, "timeout 30 npm ci", root),
            (BLOCK, "timeout -k 5 30 npm ci", root),
            (BLOCK, "nice -n 10 npm ci", root),
            (BLOCK, "nohup npm ci", root),
            (BLOCK, "bash <<'EOF'\nnpm ci\nEOF", root),  # heredoc fed to a bare shell
            (BLOCK, "bun install", root),
            (BLOCK, "bun add left-pad", root),
            (BLOCK, "deno install", root),
            (BLOCK, "echo decoy; npm ci", root),  # decoy first segment (;)
            (BLOCK, "echo decoy && npm ci", root),  # decoy first segment (&&)
            (BLOCK, "(npm ci)", root),  # subshell
            (BLOCK, "{ npm ci; }", root),  # brace group
            (BLOCK, "`npm ci`", root),  # backtick substitution
            (BLOCK, "x=$(npm ci)", root),  # $() substitution
            (BLOCK, "if true; then npm ci; fi", root),  # if/then decoy
            (BLOCK, "for i in 1; do npm ci; done", root),  # for/do decoy
            (BLOCK, "! npm ci", root),  # leading negation
            (BLOCK, f"cd {tmp} && (cd {root} && npm ci)", tmp),  # cd leaks only inside its own subshell
            # ---- layer 2 ALLOW: the same wrapper shapes, but targeting a PRIVATE node_modules ----
            (ALLOW, "sudo npm ci", private),
            (ALLOW, "timeout 30 npm ci", private),
            (ALLOW, "bash -c 'npm ci'", private),
            (ALLOW, "bun install", private),
            # ---- layer 2 ALLOW: benign real-world uses of the SAME wrapper words -----------------
            (ALLOW, "sudo apt-get update", root),
            (ALLOW, "timeout 30 npm test", root),
            (ALLOW, "timeout 30 npm run build", root),
            (ALLOW, "env NODE_ENV=production npm run build", root),
            (ALLOW, "nice -n 10 npx vitest run", root),
            (ALLOW, "bash -c 'npm run build'", root),
            (ALLOW, "bunx cowsay hello", root),  # bunx ~ npx: a runner, not an installer -- scoped out
            (ALLOW, "deno run --allow-net script.ts", root),
            (ALLOW, "echo hi && npm run build", root),
            (ALLOW, "if true; then npm test; fi", root),
            (ALLOW, "(npm run build)", root),
            (ALLOW, f"pnpm -C {private} test", root),  # named FP example, card 5a7e32e1
            (ALLOW, f"cd {private} && ls", root),  # named FP example, card 5a7e32e1
            (ALLOW, "MARVEEN_ALLOW_NPM_WRITE=1 sudo npm ci", root),  # escape hatch covers layer 2 too
            # ---- layer 2 ALLOW: cd leaking OUT of an already-closed subshell must not count -------
            (ALLOW, f"(cd {root}) && npm ci", tmp),
            # ---- layer 2 fail-closed: malformed/unparseable input blocks with a descriptive msg --
            # cwd=private so layer 1 ALLOWs this (the pm-write target it sees is not shared) --
            # isolates layer 2's own fail-closed behaviour on a command it cannot tokenize. Must
            # still contain an npm/pnpm/... token to pass the cheap pre-filter in main().
            (BLOCK, "npm ci 'unterminated", private),

            # ---- CYBERED 41791 fix round: F-1 a '#' must not swallow what follows it -------------
            (BLOCK, "echo x#y; timeout 60 npm ci", root),  # hash mid-word, no newline
            (BLOCK, "true # c\ntimeout 60 npm ci", root),  # hash on its own line
            (BLOCK, "env NODE_ENV=x npm ci # trailing comment", root),  # trailing comment, own ALLOW below
            (ALLOW, "echo just a # comment, nothing else", root),

            # ---- CYBERED 41791 fix round: F-2 compact (no-space) group/separator spellings -------
            (BLOCK, "(true); env X=1 npm ci", root),
            (BLOCK, "true;(env X=1 npm ci)", root),
            (BLOCK, "true&&(env X=1 npm ci)", root),
            (BLOCK, "true||(env X=1 npm ci)", root),
            (BLOCK, "{ true; }; env X=1 npm ci", root),
            (BLOCK, "(cd /tmp); timeout 5 npm ci", root),

            # ---- CYBERED 41791 fix round: F-3 wrapper flags beyond the bare no-option form --------
            (BLOCK, "sudo -n npm ci", root),
            (BLOCK, "sudo -E npm ci", root),
            (BLOCK, "sudo -u root npm ci", root),
            (BLOCK, "env -u FOO npm ci", root),
            (BLOCK, "env -C . npm ci", root),
            (BLOCK, "bash -lc 'npm ci'", root),
            (BLOCK, "bash -ec 'npm ci'", root),
            (BLOCK, "sh -xc 'npm ci'", root),
            (BLOCK, "sudo -H -u root bash -lc 'npm ci'", root),

            # ---- CYBERED 41791 fix round: F-4 a split/escaped name must still reach the tokenizer -
            (BLOCK, "n''pm ci", root),
            (BLOCK, 'n""pm ci', root),
            (BLOCK, "n\\pm ci", root),

            # ---- CYBERED 41791 fix round: F-6 depth guard fails CLOSED past the limit, not open ---
            (BLOCK, ("env " * 8) + "npm ci", root),  # at the boundary, resolves normally
            (BLOCK, ("env " * 10) + "npm ci", root),  # past the boundary, fails closed

            # ---- CYBERED 41930 fix round: R-1 layer-1 regression from the F-5 side-fix -------------
            # Dropping-the-rest-of-the-command bug: an unterminated heredoc used to make
            # _strip_heredoc_bodies swallow everything after it, hiding the real command entirely.
            (BLOCK, "bash <<EOF\nnpm ci\n", root),  # unterminated heredoc, no closing tag at all
            (BLOCK, "cat <<EOF\nnpm ci\n", root),  # same shape, different leading word
            # Here-string confusion bug: "<<<" was parsed as a plain "<<TAG" heredoc marker (the
            # regex's own search() retried starting at the SECOND "<"), swallowing the here-string's
            # word as a fake "tag" and hiding the real command after it.
            (BLOCK, "cat <<< hi\nnpm ci\n", root),
            # same bug, but with a literal standalone "hi" line later in the command -- this is the
            # shape that actually distinguishes the lookbehind fix from the separate R-1a fix (R-1a's
            # own "no closing tag found -> keep the line" safeguard happens to mask the bug above
            # too, since there is no real "hi"-only line for the mis-parsed tag to coincidentally
            # close on; here there is, so without the lookbehind the mis-parsed heredoc swallows the
            # "npm ci" line as if it were body text between the fake opener and that real "hi" line).
            (BLOCK, "cat <<< hi\nnpm ci\nhi", root),
            # Control: a REAL, properly-terminated heredoc must still have its body treated as inert
            # (this is the thing _strip_heredoc_bodies exists to do -- must not regress the other way).
            (ALLOW, "cat > doc.md <<'EOF'\nnpm ci inside body\nEOF", root),

            # cybersec (41945), independent re-measurement: R-1's root cause is not heredoc- or
            # here-string-specific at all -- ANY line containing something that LOOKS like a "<<TAG"
            # marker, with no matching bare closing line anywhere after it, drops every following
            # line the same way. None of these are real heredocs; the marker regex still matches
            # them as one.
            (BLOCK, "echo $((1<<4))\nnpm ci", root),  # arithmetic left-shift, not a heredoc
            (BLOCK, 'echo "x <<EOF"\nnpm ci', root),  # quoted text containing "<<EOF"
            (BLOCK, "echo '<<EOF'\nnpm ci", root),  # same, single-quoted
            (BLOCK, "grep 'a <<TAG' f\nnpm ci", root),  # grep pattern containing "<<TAG"
            (BLOCK, "echo '<<EOF'\nrm -rf node_modules", root),  # same shape, the delete half

            # ---- CYBERED 41930 fix round: R-2 layer-2 regressions from the F-5/F-3 rewrites --------
            # a) heredoc-to-shell detection only fired at the literal start of the line, missing a
            #    shell word that starts a new command after a same-line separator.
            (BLOCK, "echo x; bash <<EOF\nnpm ci\nEOF", root),
            (BLOCK, "cd /tmp && bash <<'EOF'\nnpm ci\nEOF", root),
            # b) a value-taking shell option (-o/-O) before -c stopped the flag scan before it ever
            #    reached -c, because the scan did not know that option's value is a SEPARATE token.
            (BLOCK, "bash -o pipefail -c 'npm ci'", root),
            (BLOCK, "bash -O extglob -c 'npm ci'", root),
            # still-working forms from the same family, unaffected by either regression:
            (BLOCK, "bash --norc -c 'npm ci'", root),
            (BLOCK, "bash -e -c 'npm ci'", root),
        ]

        failures = []
        for expected, cmd, cwd in cases:
            got, msg = verdict(guard, cmd, cwd)
            ok = got == expected
            if not ok:
                failures.append((cmd, str(cwd), expected, got, msg))
            print(f"  [{'ok ' if ok else 'FAIL'}] {expected:5} {cmd!r}")

        # The REAL install must be protected too -- the fake root proves the logic, this proves the
        # wiring (that the shipped copy derives the checkout it actually lives in).
        for expected, cmd in ((BLOCK, "npm ci"), (ALLOW, "npm run build")):
            got, msg = verdict(REAL_GUARD, cmd, REAL_ROOT)
            ok = got == expected
            if not ok:
                failures.append((cmd, str(REAL_ROOT), expected, got, msg))
            print(f"  [{'ok ' if ok else 'FAIL'}] {expected:5} {cmd!r} (live checkout)")

        print()
        if failures:
            print(f"{len(failures)} FAILED:")
            for cmd, cwd, exp, got, msg in failures:
                print(f"  - {cmd!r} (cwd={cwd}): expected {exp}, got {got}. stderr={msg[:140]}")
            return 1
        print(f"All {len(cases) + 2} cases pass.")

        # ---- mutation check (card 5a7e32e1 "Kész, ha: mutants on the tokenizer layer are killed") -
        # Each mutation removes ONE specific piece of layer-2 logic and re-runs the ONE case that
        # logic exists for. A mutant that stays green means that case was never really exercised.
        mutant_src = REAL_GUARD.read_text()
        mutants = [
            (
                "timeout's own duration-skip (not just its flags)",
                "        if j < len(rest):\n            j += 1  # the duration value itself (timeout's own positional, not a flag)\n",
                "        if j < len(rest):\n            pass  # MUTANT: duration no longer skipped\n",
                "timeout -k 5 30 npm ci",
            ),
            (
                "backtick substitution extraction",
                "    extra = [m.group(1).replace(\"\\\\`\", \"`\") for m in _BACKTICK_RX.finditer(cmd)]",
                "    extra = []  # MUTANT: backtick bodies no longer extracted",
                "`npm ci`",
            ),
            (
                "shell -c recursion (nested shell invocation)",
                "    if head in _SHELL_C_BINS:",
                "    if False and head in _SHELL_C_BINS:  # MUTANT: -c never recursed",
                "bash -c \"sh -c 'npm ci'\"",
            ),
            (
                "F-1 fix: shlex comment handling disabled",
                '        lex.commenters = ""\n',
                "",  # MUTANT: leave shlex's default '#'-starts-a-comment behaviour in place
                "echo x#y; timeout 60 npm ci",
            ),
            (
                "F-2 fix: mixed punctuation-run expansion",
                "        return _expand_punctuation_runs(list(lex))",
                "        return list(lex)  # MUTANT: compact \");\"/\"&&(\" runs stay one token",
                "(true); env X=1 npm ci",
            ),
            (
                "F-3 fix: sudo value-flag skip (-u/-g/-p/...)",
                '        if head == "sudo":\n            rest = rest[_skip_flags(rest, _SUDO_VALUE_FLAGS) :]\n',
                "",  # MUTANT: sudo's own flags no longer skipped
                "sudo -u root npm ci",
            ),
            (
                "F-3 fix: env value-flag skip (-u/-C/-S)",
                '            if rest[j] in _ENV_VALUE_FLAGS and "=" not in rest[j]:\n                j += 2\n            else:\n                j += 1\n',
                "            j += 1\n",  # MUTANT: env's value-taking flags no longer skip their value
                "env -u FOO npm ci",
            ),
            (
                "F-3 fix: combined shell -c flags (-lc/-ec/-xc)",
                "            if _SHELL_C_FLAG_RX.match(rest[j]):",
                '            if rest[j] == "-c":  # MUTANT: combined -lc/-ec/-xc no longer recognized',
                "bash -lc 'npm ci'",
            ),
            (
                "F-4 fix: de-quoted pre-filter scan",
                '        dequoted = re.sub(r"[\\"\'\\\\]", "", raw)',
                "        dequoted = raw  # MUTANT: split names never reach the tokenizer",
                "n''pm ci",
            ),
            (
                "F-5 fix: linear heredoc-to-shell scan still detects the shape",
                "        m = _HEREDOC_START_LINE_RX.search(lines[i])",
                "        m = None  # MUTANT: heredoc-fed-to-bare-shell never detected",
                "bash <<'EOF'\nnpm ci\nEOF",
            ),
            (
                "F-6 fix: depth guard fails closed, not open",
                '        raise _TooDeep("wrapper/-c nesting exceeds 8 levels")',
                "        return []  # MUTANT: silently stops instead of failing closed",
                ("env " * 10) + "npm ci",
            ),
            (
                "same-class fix: _strip_heredoc_bodies still finds the REAL closing tag",
                "        j = candidates[pos]\n",
                "        j = i + 1  # MUTANT: assumes the next line is the closing tag, ignores the index\n",
                "cat > doc.md <<'EOF'\nsomething\nnpm ci inside body\nEOF",
                BLOCK,
            ),
            (
                "CYBERED 41930 R-1a fix: unterminated heredoc keeps scanning instead of dropping lines",
                '            out.append(lines[i])\n            i += 1\n            continue\n        j = candidates[pos]',
                '            i = n  # MUTANT: unterminated heredoc drops every remaining line again\n        j = candidates[pos]',
                "bash <<EOF\nnpm ci\n",
            ),
            (
                "CYBERED 41930 R-1b fix: here-string marker no longer confused with a heredoc tag",
                "_HEREDOC_MARKER_RX = re.compile(r\"(?<!<)<<-?",
                "_HEREDOC_MARKER_RX = re.compile(r\"<<-?",
                "cat <<< hi\nnpm ci\nhi",
            ),
            (
                "CYBERED 41930 R-2a fix: heredoc-to-shell detected after a same-line separator",
                "_HEREDOC_START_LINE_RX = re.compile(r\"(?:^|[;&|(])\\s*([\\w./]+)",
                "_HEREDOC_START_LINE_RX = re.compile(r\"^\\s*([\\w./]+)",
                "echo x; bash <<EOF\nnpm ci\nEOF",
            ),
            (
                "CYBERED 41930 R-2b fix: a value-taking shell option before -c is skipped (not just flags)",
                "            if rest[j] in _SHELL_VALUE_FLAGS:\n                j += 2\n            else:\n                j += 1\n",
                "            j += 1\n",  # MUTANT: -o/-O's value token no longer skipped
                "bash -o pipefail -c 'npm ci'",
            ),
        ]
        mutant_failures = []
        for entry in mutants:
            # Most mutants weaken a block into a miss (expected broken verdict: ALLOW); a few (the
            # heredoc-body-stripping correctness one) weaken an allow into a false block instead --
            # those name their own expected-broken verdict as a 5th tuple element.
            label, needle, replacement, mutant_cmd = entry[:4]
            broken_expect = entry[4] if len(entry) > 4 else ALLOW
            if needle not in mutant_src:
                mutant_failures.append((label, "needle not found in source -- mutation test is stale"))
                continue
            mutated = mutant_src.replace(needle, replacement, 1)
            guard.write_text(mutated)
            got, _msg = verdict(guard, mutant_cmd, root)
            guard.write_text(mutant_src)  # restore before the next mutant or any later use of `guard`
            if got != broken_expect:
                mutant_failures.append((label, f"mutant still got {got!r} (expected it to break to {broken_expect!r})"))
            print(f"  [{'killed' if got == broken_expect else 'SURVIVED'}] mutant: {label} ({mutant_cmd!r})")

        if mutant_failures:
            print()
            print(f"{len(mutant_failures)} SURVIVING MUTANT(S) (test gap):")
            for label, why in mutant_failures:
                print(f"  - {label}: {why}")
            return 1
        print(f"All {len(mutants)} mutants killed.")

        # ---- CYBERED 41791 F-5: the heredoc-to-shell scan must stay LINEAR, not superlinear -------
        # The original `.*?...$` regex re-scanned from every candidate start; a ~50 KB decoy of this
        # shape blew past the hook's own 10s timeout (measured: 12.1s at 55 KB). The fixed, single
        # forward-pass scan must handle a much larger decoy in a small fraction of that budget.
        decoy_lines = ["bash <<EOF", "timeout 5 npm ci"] * 10000  # repeated, unclosed heredoc starts
        decoy_cmd = "\n".join(decoy_lines)
        t0 = time.monotonic()
        got, _msg = verdict(guard, decoy_cmd, root)
        decoy_elapsed = time.monotonic() - t0
        print(f"  heredoc-to-shell decoy (20000 lines): {decoy_elapsed:.3f}s, verdict={got}")
        if decoy_elapsed > 2.0:
            print(f"FAIL: decoy took {decoy_elapsed:.3f}s (> 2.0s budget) -- F-5 regression (superlinear scan back)")
            return 1

        # Same class, a DIFFERENT pre-existing regex found while building the check above (not
        # itself a CYBERED-named finding): _strip_heredoc_bodies used the same `.*?...$` shape for
        # the ordinary "heredoc bodies are inert" stripping layer 1 relies on. A plain heredoc (no
        # shell-fed semantics) repeated and never closed hit the exact same O(n^2) regex-rescan.
        plain_decoy_lines = ["cat > doc.md <<EOF", "filler"] * 10000
        plain_decoy_cmd = "\n".join(plain_decoy_lines)
        t0 = time.monotonic()
        got, _msg = verdict(guard, plain_decoy_cmd, root)
        plain_decoy_elapsed = time.monotonic() - t0
        print(f"  plain heredoc decoy (20000 lines): {plain_decoy_elapsed:.3f}s, verdict={got}")
        if plain_decoy_elapsed > 2.0:
            print(f"FAIL: plain decoy took {plain_decoy_elapsed:.3f}s (> 2.0s budget) -- _strip_heredoc_bodies regression")
            return 1

        # cybersec (41945): 20000 DISTINCT unterminated tags is a different shape from the two
        # decoys above (one repeated tag) -- the per-tag index groups by exact tag text, so many
        # distinct tags means many size-1 groups instead of one big one. Confirms the R-1a fix
        # (CYBERED 41930, "keep the line when no closing tag is found") stays fast either way.
        distinct_tag_lines = [f"bash <<TAG{i}" for i in range(10000)] + ["timeout 5 npm ci"]
        distinct_tag_cmd = "\n".join(distinct_tag_lines)
        t0 = time.monotonic()
        got, _msg = verdict(guard, distinct_tag_cmd, root)
        distinct_tag_elapsed = time.monotonic() - t0
        print(f"  distinct-tag heredoc decoy (10000 lines): {distinct_tag_elapsed:.3f}s, verdict={got}")
        if distinct_tag_elapsed > 2.0:
            print(f"FAIL: distinct-tag decoy took {distinct_tag_elapsed:.3f}s (> 2.0s budget) -- R-1a fix regression")
            return 1

        # ---- latency (card 5a7e32e1 "Kész, ha: latency per call measured") -----------------------
        # The hook runs on EVERY Bash tool call, so its cost is a tax on every agent, every command.
        n = 20
        t0 = time.monotonic()
        for _ in range(n):
            verdict(guard, "npm run build", root)
        elapsed_ms = (time.monotonic() - t0) / n * 1000
        print(f"Layer 1+2 latency: {elapsed_ms:.1f} ms/call avg over {n} calls (subprocess startup included).")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
