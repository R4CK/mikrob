#!/usr/bin/env python3
"""PreToolUse hook: stop an agent from wiping the SHARED node_modules (card 0e135261).

THE INCIDENT (twice in one day, both near-outages). An agent ran `npm ci` in the shared
/home/neon/marveen checkout to verify a dependency, and a context-restart landed mid-run. `npm ci`
DELETES node_modules first and installs second, so the interrupted run left node_modules EMPTY. The
running dashboard survived only because its modules were already resident in memory; the next
restart -- or the watchdog's health loop -- would have found an unbootable install, which is exactly
the hours-long crash loop the fleet already lived through once (see the update-dirty-build-crashloop
and oneshot-deploy-script-is-a-rerun-landmine memories).

WHAT THIS BLOCKS
  `npm ci`, `npm install`/`i`/`add`/`update`/`dedupe`/`prune`, `pnpm install`/`add`, `yarn install`
  /`add`, and `rm -rf node_modules` -- but ONLY when the node_modules they would touch resolves
  INTO the shared checkout.

WHY THE TEST IS "WHICH node_modules", NOT "WHICH DIRECTORY"
A private worktree is not automatically safe. Every worktree here symlinks node_modules at the
shared one (that is how the fleet avoids a second 1 GB install), so `npm ci` inside a worktree
follows the symlink and wipes the SHARED tree just the same. Conversely an agent that made itself a
REAL node_modules in its own worktree is doing the right thing and must not be blocked. So the guard
resolves the target directory's node_modules and asks where it actually lands. A directory INSIDE
the shared root counts too, because npm walks up to the nearest package.json -- `npm ci` from
agents/backend2 operates on the root install.

THE ESCAPE HATCH
`MARVEEN_ALLOW_NPM_WRITE=1 npm ci` is allowed, in that inline form only. Deliberately explicit and
greppable: the deploy path (update.sh) does not run through the Bash tool at all and is therefore
never affected, so this exists purely for a human-authorized, deliberate one-off.

WHAT THIS IS NOT. Like its sibling git-protect-guard.py the LAYER-1 check above is a regex over the
command STRING: a seatbelt for tired agents, not a security boundary. It does not survive variable
indirection (`n=npm; $n ci`), string splitting, a command written to a file and then executed, or two
levels of wrapper nesting. Any guard error in layer 1 FAILS OPEN -- wedging the fleet on a guard bug
would be worse than the footgun.

LAYER 2 (card 5a7e32e1, following f39ce778's stop rule and f7202e9b's NOT-ADOPTED rewrite): an
ADDITIONAL, structural check using a real shell tokenizer (stdlib shlex in punctuation-char mode,
not a regex), covering the wrapper/decoy shapes layer 1 cannot see: sudo/env/timeout/nice prefixes,
bash/sh/zsh/dash/ksh -c (nested any depth), a heredoc fed to a bare shell, bun/bunx/deno, a decoy
leading segment of any shape (;, &&, subshell, brace group, backtick, $(...), if/for/while, leading
`!`). Layer 1 is UNCHANGED by this card -- the final verdict is BLOCK if EITHER layer blocks, so by
construction nothing layer 1 used to catch can become a MISS (the exact failure mode that sank
f7202e9b). Layer 2 is additive: it can only turn a layer-1 MISS into a HIT, never the reverse.
Malformed input (a command shlex cannot tokenize, e.g. an unbalanced quote) FAILS CLOSED in layer 2
with a descriptive message -- unlike layer 1's fail-open, an unparseable command is itself the kind
of thing this layer exists to catch, so silently waving it through would defeat the point.

Stated gap (documented, not fixed here -- out of this card's named scope): a `cd` inside a brace
group `{ ...; }` is modeled the same as a subshell `(...)` (does not leak to sibling commands after
the group closes). Real bash's `{ }` does NOT start a subshell, so a `cd` inside one DOES leak to
later commands in real bash. This guard's brace-group handling is therefore conservative in the
wrong direction for that one combination (cd-inside-brace-group followed by a sibling pm command) --
the named gap classes for this card are decoy-shape detection, not cd-leak semantics inside `{ }`.
"""
import bisect
import json
import os
import re
import shlex
import sys
from pathlib import Path

# The shared checkout is derived from this file's own location (<root>/scripts/hooks/<this>), never
# hardcoded: the fleet ships these scripts to other installs, and a baked-in /home/neon path would
# make the guard silently inert there.
SHARED_ROOT = Path(__file__).resolve().parents[2]

ALLOW_ENV = "MARVEEN_ALLOW_NPM_WRITE"

# --- command-shape helpers -----------------------------------------------------------------------
# Deliberately duplicated from git-protect-guard.py rather than extracted into a shared module: that
# guard is a live security control with its own gate history, and refactoring it to import from here
# would put it back through review for no behavioural gain. The duplication is small and the two
# copies are pinned by their own selftests; consolidating them is a separate, gateable change.

_ENV_PREFIX = r"(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*\s+)*"
_CMD = r"(?:^|[\n;&|(])\s*" + _ENV_PREFIX + r"(?:sudo\s+)?(?:time\s+)?"

# npm/pnpm/yarn subcommands that MUTATE node_modules. `npm run`, `npm test`, `npm ls`, `npx` and
# friends are untouched -- agents build and test in the shared tree all day and must keep doing so.
_MUTATING_NPM = r"(?:ci|install|i|add|update|up|upgrade|dedupe|prune|rebuild|link)"
NPM_WRITE_RX = re.compile(_CMD + r"(?:npm|pnpm|yarn)\s+(?:[-\w]+\s+)*?" + _MUTATING_NPM + r"\b")

# `rm -rf node_modules`, `rm -fr ./node_modules`, `rm -r -f some/path/node_modules`.
RM_NODE_MODULES_RX = re.compile(
    _CMD + r"rm\b(?=[^\n&|;]*(?:-[a-zA-Z]*r|--recursive))[^\n&|;]*?(?<![\w./-])([^\s;&|]*node_modules)/?(?:\s|$)"
)

_WRAPPER_RX = re.compile(
    r"(?:^|[\n;&|(])\s*(?:bash|sh|zsh)\s+-c\s+(['\"])(.*?)\1|(?:^|[\n;&|(])\s*eval\s+(['\"])(.*?)\3",
    re.S,
)
# Line-anchored marker search only (same O(n^2)-regex-rescan shape as CYBERED 41791 F-5, found
# while verifying that fix's own performance test, not itself a named finding): the old
# `<<TAG.*?^TAG$` form re-scanned from every "<<" occurrence. _strip_heredoc_bodies below finds
# the matching end tag with a single forward line scan instead.
# (?<!<) excludes a here-string "<<<WORD": without it, the regex's own search() retries starting
# at the SECOND "<" of "<<<", sees that as a plain "<<TAG" heredoc marker, and swallows "WORD" as
# the tag (CYBERED 41930 R-1b: "cat <<< hi" turned the whole rest of the command invisible).
_HEREDOC_MARKER_RX = re.compile(r"(?<!<)<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
_QUOTED_RX = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"", re.S)


def _unwrapped_variants(cmd):
    out = [cmd]
    for m in _WRAPPER_RX.finditer(cmd):
        inner = m.group(2) if m.group(2) is not None else m.group(4)
        if inner:
            out.append(inner)
    return out


def _strip_heredoc_bodies(cmd):
    """Replace every heredoc's body (and its closing tag line) with an inert placeholder, one
    forward pass over lines -- see _HEREDOC_MARKER_RX's comment.

    Finding each opener's closing tag via a per-tag index (built once, O(n)) plus a bisect lookup
    (O(log n) each), rather than a fresh linear scan from every opener, matters specifically for an
    UNTERMINATED heredoc (CYBERED 41930 R-1a): a naive "scan to end, give up, keep going one line at
    a time" still re-scans to the end from every one of N repeated unterminated openers, which is
    the exact O(n^2) shape CYBERED 41791 F-5 fixed elsewhere in this module -- a fix for the
    drop-the-rest-of-the-command bug must not reopen that."""
    lines = cmd.split("\n")
    n = len(lines)
    tag_lines = {}
    for idx, line in enumerate(lines):
        tag_lines.setdefault(line.strip(), []).append(idx)

    out = []
    i = 0
    while i < n:
        m = _HEREDOC_MARKER_RX.search(lines[i])
        if not m:
            out.append(lines[i])
            i += 1
            continue
        tag = m.group(2)
        candidates = tag_lines.get(tag, [])
        pos = bisect.bisect_right(candidates, i)
        if pos >= len(candidates):
            # No closing tag anywhere in the rest of the command: a real shell still runs an
            # unterminated heredoc (with a stderr warning), so keep this line as-is and look at the
            # next one instead of discarding the remainder.
            out.append(lines[i])
            i += 1
            continue
        j = candidates[pos]
        out.append(lines[i][: m.start()] + "<<HEREDOC-BODY-STRIPPED" + lines[i][m.end() :])
        i = j + 1
    return "\n".join(out)


def _strip_quoted_literals(cmd):
    return _QUOTED_RX.sub(lambda m: "''" if m.group(0)[0] == "'" else '""', cmd)


# --- where would this command's node_modules land? -----------------------------------------------

_PREFIX_RX = re.compile(r"--prefix(?:=|\s+)([^\s;&|]+)")
_CD_RX = re.compile(r"(?:^|[\n;&|(])\s*cd\s+([^\s;&|]+)")


def _target_dir(cmd, cwd):
    """The directory the package manager would operate in: an explicit --prefix, else a leading
    `cd`, else the tool call's cwd."""
    m = _PREFIX_RX.search(cmd)
    if m:
        return Path(os.path.expanduser(m.group(1)))
    m = _CD_RX.search(cmd)
    if m:
        base = Path(os.path.expanduser(m.group(1)))
        return base if base.is_absolute() else Path(cwd or ".") / base
    return Path(cwd or ".")


def _resolves_into_shared(path):
    """True if `path` (after following symlinks) lies inside the shared checkout."""
    try:
        resolved = path.resolve()
    except OSError:
        return False
    return resolved == SHARED_ROOT or SHARED_ROOT in resolved.parents


def _hits_shared_node_modules(target_dir):
    """True when a package-manager write in `target_dir` would touch the shared install.

    Three ways it can:
      - the directory itself is inside the shared checkout (npm walks up to the root package.json);
      - its node_modules is a symlink pointing back into the shared checkout (the fleet's worktree
        pattern) -- this is the case a naive cwd check misses entirely;
      - neither exists yet, in which case npm would create it wherever the nearest package.json is,
        and we only block if that search lands in the shared tree.
    """
    if _resolves_into_shared(target_dir):
        return True
    nm = target_dir / "node_modules"
    if nm.exists() or nm.is_symlink():
        return _resolves_into_shared(nm)
    # No node_modules yet: follow the package.json search upward, as npm does.
    try:
        cur = target_dir.resolve()
    except OSError:
        return False
    for d in [cur, *cur.parents]:
        if (d / "package.json").exists():
            return _resolves_into_shared(d)
    return False


# --- layer 2: a real shell tokenizer, additional to the layer-1 regex above -----------------------

_SEPARATOR_CHARS = set("<>&|;")
_GROUP_OPEN = {"(", "{"}
_GROUP_CLOSE = {")", "}"}
_PUNCT_CHARS = ";&|(){}<>"

_LEADING_NOOP_WORDS = {
    "if", "then", "else", "elif", "fi", "do", "done", "while", "until",
    "for", "select", "case", "esac", "function", "in",
}
_WRAPPER_PREFIX_BINS = {"sudo", "time", "nohup"}
_TIMEOUT_BINS = {"timeout"}
_NICE_BINS = {"nice"}
_SHELL_C_BINS = {"bash", "sh", "zsh", "dash", "ksh", "ksh93", "mksh"}
# Flags that take a SEPARATE following token as their value (so skipping "a flag" must skip two
# tokens, not one) -- timeout's -k/--kill-after and -s/--signal, nice's -n/--adjustment.
_VALUE_FLAGS = {"-k", "--kill-after", "-s", "--signal", "-n", "--adjustment"}
# sudo's own value-taking flags (CYBERED 41791 F-3): without this, "sudo -u root npm ci" walked
# past "-u" and treated "root" as the command head, which is not a known wrapper/pm -> MISS.
_SUDO_VALUE_FLAGS = {
    "-u", "--user", "-g", "--group", "-p", "--prompt", "-U", "--other-user",
    "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-r", "--role", "-t", "--type",
}
# env's own value-taking flags (CYBERED 41791 F-3): "env -u FOO npm ci" / "env -C . npm ci" walked
# past the flag and treated its value ("FOO" / ".") as the command head -> MISS.
_ENV_VALUE_FLAGS = {"-u", "--unset", "-C", "--chdir", "-S", "--split-string"}
_SHELL_C_FLAG_RX = re.compile(r"^-[A-Za-z]*c$")
# bash/zsh/ksh -o/-O take a SEPARATE following token as their value (set -o pipefail, shopt -O
# extglob via the invocation flag) -- without skipping that value too, the scan below stopped at
# the option's value token (which does not start with "-") and never reached the real "-c"
# (CYBERED 41930 R-2b: "bash -o pipefail -c 'npm ci'" / "bash -O extglob -c 'npm ci'" both missed).
_SHELL_VALUE_FLAGS = {"-o", "-O"}


def _skip_flags(words, value_flags=_VALUE_FLAGS):
    """Index just past a leading run of `-x`/`--long` flags, accounting for the handful that take a
    separate value token (both `-k 5` and `-k5`/`--kill-after=5` forms)."""
    j = 0
    while j < len(words) and words[j].startswith("-"):
        flag = words[j].split("=", 1)[0]
        if flag in value_flags and "=" not in words[j]:
            j += 2
        else:
            j += 1
    return j

_PM_MUTATING_SUBCOMMANDS = {
    "npm": {"ci", "install", "i", "add", "update", "up", "upgrade", "dedupe", "prune", "rebuild", "link"},
    "pnpm": {"ci", "install", "i", "add", "update", "up", "upgrade", "dedupe", "prune", "rebuild", "link"},
    "yarn": {"install", "add", "up", "upgrade", "dedupe"},
    "bun": {"install", "i", "add", "update", "up", "upgrade", "remove", "rm"},
    "deno": {"install", "add", "upgrade"},
}
# Scoping decision: `bunx <pkg>` (like `npx <pkg>`, already allowed by layer 1) runs a package from
# bun's own cache, not the project's node_modules -- it is a RUNNER, not an installer, so it is
# deliberately not flagged here, same policy as npx.

_BACKTICK_RX = re.compile(r"`((?:[^`\\]|\\.)*)`")
# Line-anchored start marker only (CYBERED 41791 F-5): the matching end tag is then found by a
# single forward scan, never by re-scanning from every candidate start the way a `.*?...$` regex
# does. That regex was O(n^2) on adversarial input (a decoy of ~50 KB blew past the hook's own
# 10s timeout); this is O(n) in the number of lines, always.
# (?:^|[;&|(]) allows the shell word to start a NEW command after a separator on the same line
# ("echo x; bash <<EOF", "cd /tmp && bash <<EOF"), not only at the literal start of the line
# (CYBERED 41930 R-2a: the line-start-only anchor missed every heredoc-to-shell preceded by
# anything on the same line).
_HEREDOC_START_LINE_RX = re.compile(r"(?:^|[;&|(])\s*([\w./]+)\s+<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*$")


class _Unparseable(Exception):
    pass


class _TooDeep(Exception):
    pass


def _basename(word):
    return word.rsplit("/", 1)[-1]


def _is_env_assignment(word):
    return re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", word) is not None


def _is_separator(tok):
    return bool(tok) and set(tok) <= _SEPARATOR_CHARS


def _nested_strings(cmd):
    """Every ADDITIONAL command string bash would also execute that the main tokenizer below cannot
    walk directly: backtick substitutions (shlex has no notion of them) and the body of a heredoc fed
    to a bare shell invocation (layer 1 strips heredoc bodies as inert; a shell reading its script
    from one is the opposite of inert). Single forward pass over lines, no regex re-scan (see
    _HEREDOC_START_LINE_RX's comment)."""
    extra = [m.group(1).replace("\\`", "`") for m in _BACKTICK_RX.finditer(cmd)]
    lines = cmd.split("\n")
    i, n = 0, len(lines)
    while i < n:
        m = _HEREDOC_START_LINE_RX.search(lines[i])
        if not m:
            i += 1
            continue
        shell_word, _q, tag = m.group(1), m.group(2), m.group(3)
        j = i + 1
        while j < n and lines[j].strip() != tag:
            j += 1
        if j < n and _basename(shell_word) in _SHELL_C_BINS:
            extra.append("\n".join(lines[i + 1 : j]))
        i = j + 1
    return extra


def _expand_punctuation_runs(tokens):
    """shlex's punctuation_chars mode merges a run of ADJACENT punctuation chars into one token
    (it has to, to recognize real multi-char operators like `&&`/`||`). But a MIXED run such as
    `");"` (subshell-close immediately followed by a separator, no space) comes back as a single
    token that is neither a bare `_GROUP_CLOSE` char nor all-`_SEPARATOR_CHARS`, so `_split_segments`
    fell through and treated it as an ordinary word -- CYBERED 41791 F-2: every compact spelling of
    a subshell/brace-group/decoy ("(true);", "{ true; };", "true&&(...)") was missed while the
    spaced form blocked. Splitting every punctuation-only token into single characters makes each
    boundary explicit; a pure separator run like `&&` still closes the same (empty) segment twice,
    which is a no-op, so this changes nothing for the forms that already worked."""
    out = []
    for tok in tokens:
        if tok and set(tok) <= set(_PUNCT_CHARS):
            out.extend(tok)
        else:
            out.append(tok)
    return out


def _tokenize(cmd):
    """Real tokenization (quote/escape-aware), not a regex: stdlib shlex in punctuation-char mode,
    the same primitive named as the regex-segmentation replacement in MikroB decision 40214. Raises
    _Unparseable on an unbalanced quote/escape -- the caller fails CLOSED on that, see module
    docstring."""
    # Heredoc bodies are newline-sensitive and already handled by _nested_strings; collapse any
    # remaining real newline to a `;` so shlex (which treats \n as ordinary whitespace, not a
    # separator) still sees a command boundary there.
    flat = _strip_heredoc_bodies(cmd).replace("\n", ";")
    try:
        lex = shlex.shlex(flat, posix=True, punctuation_chars=_PUNCT_CHARS)
        lex.whitespace_split = True
        # shlex's default commenters=['#'] starts a comment on '#' even mid-word (CYBERED 41791
        # F-1: "echo x#y; timeout 60 npm ci" truncated tokenization right after "x", hiding
        # everything after it). Bash only starts a comment on an UNQUOTED '#' that begins a new
        # word, not mid-word -- but this layer doesn't need that precision, it only needs to never
        # let '#' hide a real command. Disabling comments entirely means '#' is just an ordinary
        # character; the expanded _PUNCT_CHARS/separator decomposition below still finds every
        # boundary that follows it.
        lex.commenters = ""
        return _expand_punctuation_runs(list(lex))
    except ValueError as exc:
        raise _Unparseable(str(exc))


def _split_segments(tokens):
    """Flat token stream -> list of (depth, words) simple commands, depth tracking subshell/brace
    nesting (() and {} both open a new depth -- see the stated gap in the module docstring about
    {} vs real bash semantics)."""
    segments = []
    depth = 0
    cur = []
    for tok in tokens:
        if tok in _GROUP_OPEN:
            if cur:
                segments.append((depth, cur))
                cur = []
            depth += 1
            continue
        if tok in _GROUP_CLOSE:
            if cur:
                segments.append((depth, cur))
                cur = []
            depth = max(0, depth - 1)
            continue
        if _is_separator(tok):
            if cur:
                segments.append((depth, cur))
                cur = []
            continue
        cur.append(tok)
    if cur:
        segments.append((depth, cur))
    return segments


def _strip_leading_noise(words):
    """Strip leading env-assignments, shell keywords (if/then/for/...) and a leading `!` negation --
    none of these are the command itself."""
    i = 0
    while i < len(words):
        w = words[i]
        if w == "!" or w in _LEADING_NOOP_WORDS or _is_env_assignment(w):
            i += 1
            continue
        break
    return words[i:]


def _segment_prefix_target(words, cwd):
    """An explicit --prefix on THIS segment's own words, else None (fall back to the tracked cwd)."""
    for idx, w in enumerate(words):
        if w.startswith("--prefix="):
            return Path(os.path.expanduser(w.split("=", 1)[1]))
        if w == "--prefix" and idx + 1 < len(words):
            return Path(os.path.expanduser(words[idx + 1]))
    return None


def _unwrap_terminal_commands(words, cwd, depth_guard=0):
    """Strip wrapper prefixes (sudo/time/nohup, nice+flags, timeout+flags+duration,
    env+flags/assignments) and recurse into `<shell> -c STR` (any nesting depth). Returns a list of
    (words, cwd) pairs: every terminal command this segment could actually run -- ALWAYS this shape,
    even through the `-c` recursion, so the caller never has to special-case where a result came
    from."""
    if depth_guard > 8:
        # CYBERED 41791 F-6: returning [] here is a silent MISS past the depth limit, not a
        # refusal -- it just stops looking and reports nothing to check. Fail CLOSED instead, same
        # policy as an unparseable command: this depth of wrapper nesting is itself suspicious.
        raise _TooDeep("wrapper/-c nesting exceeds 8 levels")
    words = _strip_leading_noise(words)
    if not words:
        return []
    head = _basename(words[0])
    rest = words[1:]

    if head in _WRAPPER_PREFIX_BINS:
        if head == "sudo":
            rest = rest[_skip_flags(rest, _SUDO_VALUE_FLAGS) :]
        return _unwrap_terminal_commands(rest, cwd, depth_guard + 1)

    if head in _NICE_BINS:
        return _unwrap_terminal_commands(rest[_skip_flags(rest) :], cwd, depth_guard + 1)

    if head in _TIMEOUT_BINS:
        j = _skip_flags(rest)
        if j < len(rest):
            j += 1  # the duration value itself (timeout's own positional, not a flag)
        return _unwrap_terminal_commands(rest[j:], cwd, depth_guard + 1)

    if head == "env":
        j = 0
        while j < len(rest) and (rest[j].startswith("-") or _is_env_assignment(rest[j])):
            if rest[j] in _ENV_VALUE_FLAGS and "=" not in rest[j]:
                j += 2
            else:
                j += 1
        return _unwrap_terminal_commands(rest[j:], cwd, depth_guard + 1)

    if head in _SHELL_C_BINS:
        j = 0
        while j < len(rest) and rest[j].startswith("-"):
            if _SHELL_C_FLAG_RX.match(rest[j]):
                if j + 1 < len(rest):
                    inner = rest[j + 1]
                    return _collect_terminal_commands(inner, cwd, depth_guard + 1)
                return []
            if rest[j] in _SHELL_VALUE_FLAGS:
                j += 2
            else:
                j += 1

    return [(words, cwd)]


def _collect_terminal_commands(cmd, cwd, depth_guard=0):
    """Full pipeline for one command string: tokenize, split into segments, unwrap each, and track
    the EFFECTIVE cwd per nesting depth (a `cd` affects later segments at the same or deeper depth
    until that depth closes; see the stated {} gap in the module docstring). Returns a list of
    (words, effective_cwd) for every terminal command reachable from `cmd`, plus the terminal
    commands of every nested string (backtick / heredoc-to-shell)."""
    out = []
    tokens = _tokenize(cmd)
    segments = _split_segments(tokens)
    cwd_stack = [Path(cwd or ".")]
    for seg_depth, words in segments:
        while len(cwd_stack) <= seg_depth:
            cwd_stack.append(cwd_stack[-1])
        del cwd_stack[seg_depth + 1 :]
        stripped = _strip_leading_noise(words)
        if stripped and _basename(stripped[0]) == "cd" and len(stripped) > 1:
            target = Path(os.path.expanduser(stripped[1]))
            base = cwd_stack[seg_depth]
            cwd_stack[seg_depth] = target if target.is_absolute() else base / target
            continue
        out.extend(_unwrap_terminal_commands(words, cwd_stack[seg_depth], depth_guard))
    for nested in _nested_strings(cmd):
        out.extend(_collect_terminal_commands(nested, cwd, depth_guard + 1))
    return out


def _pm_write_target(words, cwd):
    """If `words` is a mutating package-manager invocation, the directory it would operate in --
    else None."""
    if not words:
        return None
    head = _basename(words[0])
    subs = _PM_MUTATING_SUBCOMMANDS.get(head)
    if not subs:
        return None
    hit = False
    for w in words[1:]:
        if w.startswith("-"):
            continue
        hit = w in subs
        break
    if not hit:
        return None
    explicit = _segment_prefix_target(words, cwd)
    return explicit if explicit is not None else Path(cwd or ".")


def _layer2_block_reason(raw, cwd):
    """None if layer 2 has no objection, else a ready-to-print block reason. Raises _Unparseable on
    malformed input -- the caller decides whether that fails closed."""
    if f"{ALLOW_ENV}=1" in raw:
        return None
    for variant in _unwrapped_variants(raw):
        for words, eff_cwd in _collect_terminal_commands(variant, cwd):
            target = _pm_write_target(words, eff_cwd)
            if target is not None and _hits_shared_node_modules(target):
                return (
                    "NPM-PROTECT-GUARD (layer 2, shell tokenizer): `"
                    + " ".join(words)
                    + "` blokkolva -- ez a KOZOS checkout "
                    f"({SHARED_ROOT}) node_modules-at irna egy wrapper/decoy alakon keresztul "
                    "(sudo/env/timeout/nice, bash/sh/zsh/dash/ksh -c, bun/bunx/deno, heredoc egy "
                    "shellnek, vagy egy decoy elso szegmens), amit az 1. retegi regex nem lat at. "
                    f"Tudatos egyszeri futashoz: `{ALLOW_ENV}=1 ...`."
                )
    return None


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    if (payload.get("tool_name") or "") != "Bash":
        sys.exit(0)

    ti = payload.get("tool_input") or {}
    raw = ti.get("command") if isinstance(ti, dict) else None
    if not isinstance(raw, str):
        sys.exit(0)
    # Cheap pre-filter: nothing here can match without one of these tokens. CYBERED 41791 F-4: a
    # split name like `n''pm ci` or `n\pm ci` does NOT contain the literal substring "npm" (the
    # quote/backslash chars sit in between), so this check exited before layer 2's tokenizer ever
    # ran -- even though shlex (posix mode) resolves the split back to "npm" just fine once it
    # gets the chance. Also scan a de-quoted copy (quotes/backslashes stripped) so the pre-filter
    # can't be defeated by exactly the obfuscation layer 2 exists to catch.
    _PREFILTER_TOKENS = ("npm", "pnpm", "yarn", "node_modules", "bun", "deno")
    if not any(tok in raw for tok in _PREFILTER_TOKENS):
        dequoted = re.sub(r"[\"'\\]", "", raw)
        if dequoted == raw or not any(tok in dequoted for tok in _PREFILTER_TOKENS):
            sys.exit(0)

    cwd = payload.get("cwd") or os.getcwd()

    try:
        cmd = _strip_heredoc_bodies(raw)
        for variant in (_strip_quoted_literals(v) for v in _unwrapped_variants(cmd)):
            if f"{ALLOW_ENV}=1" in variant:
                continue

            rm_match = RM_NODE_MODULES_RX.search(variant)
            if rm_match:
                nm_arg = Path(os.path.expanduser(rm_match.group(1)))
                nm_path = nm_arg if nm_arg.is_absolute() else Path(cwd) / nm_arg
                # A symlinked node_modules is the fleet's worktree pattern: deleting the LINK is
                # harmless and sometimes necessary, so only a resolve into the shared tree blocks --
                # and `rm -rf` on the link itself (no trailing slash) does not follow it.
                if nm_path.is_symlink() and not rm_match.group(1).endswith("/"):
                    continue
                if _resolves_into_shared(nm_path):
                    sys.stderr.write(
                        "NPM-PROTECT-GUARD: `rm -rf node_modules` blokkolva -- ez a KOZOS "
                        f"checkout ({SHARED_ROOT}) fuggosegeit torolne, amin az ELO dashboard fut. "
                        "Egy felbeszakadt torles/ujratelepites unbootable installt hagy (ma "
                        "ketszer volt majdnem outage ebbol). Ha tenyleg kell, MikroB deploy-utjan "
                        f"menjen, vagy egyszeri, tudatos futashoz: `{ALLOW_ENV}=1 rm -rf ...`."
                    )
                    sys.exit(2)

            if NPM_WRITE_RX.search(variant):
                target = _target_dir(variant, cwd)
                if _hits_shared_node_modules(target):
                    sys.stderr.write(
                        "NPM-PROTECT-GUARD: `npm/pnpm/yarn install|ci|add` blokkolva -- ez a KOZOS "
                        f"checkout ({SHARED_ROOT}) node_modules-at irna, amin az ELO dashboard fut. "
                        "Az `npm ci` ELOSZOR TOROL: ha a futas felbeszakad (context-restart, "
                        "timeout), ures node_modules marad es a kovetkezo restart unbootable -- ma "
                        "ketszer volt majdnem outage ebbol. Fuggoseg-verifikaciohoz hasznalj PRIVAT "
                        "worktree-t SAJAT node_modules-szal. Buildhez/teszthez nem kell install: "
                        f"`npm run build`, `npx vitest` engedelyezett. Tudatos egyszeri futas: "
                        f"`{ALLOW_ENV}=1 npm ci`."
                    )
                    sys.exit(2)
    except Exception:
        sys.exit(0)  # layer 1: any guard error -> fail open

    # Layer 2 (card 5a7e32e1): additional, never a replacement -- layer 1 above has already had its
    # say. A layer-2 crash on well-formed input still fails open, same policy as layer 1 (a bug in
    # the newer, more complex code must not be able to wedge every agent's Bash tool). An input
    # layer 2 cannot even TOKENIZE is different: that is itself suspicious, not a guard bug, so it
    # fails CLOSED with a descriptive message (rule 12) instead of silently passing through.
    try:
        reason = _layer2_block_reason(raw, cwd)
    except _Unparseable as exc:
        sys.stderr.write(
            "NPM-PROTECT-GUARD (layer 2, fail-closed): a parancs nem tokenizalhato tisztan "
            f"({exc}) -- ez tobbnyire egy paratlan idezojel/escape. Mivel ez a reteg pont az ilyen, "
            "nehezen-elemezheto alakokat figyeli, nem enged at ellenorzes nelkul. Javitsd az "
            "idezojelezest, vagy ha tudatosan kell igy futnia: "
            f"`{ALLOW_ENV}=1 ...`."
        )
        sys.exit(2)
    except _TooDeep as exc:
        sys.stderr.write(
            "NPM-PROTECT-GUARD (layer 2, fail-closed): a wrapper/-c beagyazas tul mely "
            f"({exc}) -- ez a melyseg maga gyanus, nem engedem at ellenorzes nelkul. Ha tudatosan "
            f"kell igy futnia: `{ALLOW_ENV}=1 ...`."
        )
        sys.exit(2)
    except Exception:
        reason = None  # layer 2 bug on parseable input -> fail open, same as layer 1

    if reason:
        sys.stderr.write(reason)
        sys.exit(2)

    sys.exit(0)


if __name__ == "__main__":
    main()
