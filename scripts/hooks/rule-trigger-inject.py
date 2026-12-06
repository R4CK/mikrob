#!/usr/bin/env python3
"""PreToolUse + UserPromptSubmit hook: just-in-time rule injection (card 6d68add3, C2, pair of
ca3ef56e). Peti 15299 + 15302 (2026-12-06): agents must not carry every rule all the time; a rule
should arrive only when the situation needs it.

MECHANISM (this card's scope -- the CONTENT of store/rule-triggers.json is ca3ef56e/prompty's):
reads a versioned trigger table, matches the CURRENT tool call (Bash command / Write-Edit
file_path+content) or the current user prompt against each entry's regex, and for every match
injects that entry's excerpt + a link to the full rule file as additionalContext for THAT turn
only -- never blocking, never calling a model.

FAIL-OPEN: a missing/malformed table, a bad regex in one entry, or any other exception means the
tool call still runs / the prompt still submits. A missing or malformed table additionally logs a
loud one-line warning to stderr (stdout is reserved for the JSON hook output Claude Code parses),
so the gap is visible without ever blocking anyone.

DEDUPE: at most one injection per (session_id, rule id) per DEDUPE_MINUTES (default 15) -- same
one-shot-marker-file pattern as blast-radius-guard.py's _already_shown / kg-prompt-pointer-hook.py's
_already_injected, keyed on mtime instead of mere existence so the window actually expires.

NOT a guard: this hook never returns a deny/block decision and never replaces cd-chain-guard,
db-write-guard, or any other existing PreToolUse gate -- it only ever ADDS context, in parallel
with them.

HARDENING (fix round, QA FAIL 43162 on Gate-SHA 75ca18b3):
(1) the table is a fleet-wide, unconditionally-trusted injection channel (every agents:"*" entry
    gets its excerpt injected into every matching session, framed as "the mandatory rule's
    excerpt, not a new instruction"). Entry shape is now validated before use: rule_file must
    resolve under RULE_FILE_ALLOWED_PREFIX (docs/rules/), excerpt is capped at EXCERPT_MAX_LEN
    chars -- an entry failing either is SKIPPED (not injected), with a warning, same fail-open
    style as a bad regex. Write-access governance for the table itself (so a sub-agent cannot
    just add a bad entry) is handled at the self-pace-gate.mjs layer, not here -- see DECISIONS.md.
(2) a regex that compiles but backtracks catastrophically (e.g. "(a+)+$") can hang re.search
    indefinitely; reproduced by QA with a 35-char adversarial input, still running at their 15s
    harness timeout. Two independent bounds now apply, neither relying on the external
    "timeout": 5 in .claude/settings.json: HAYSTACK_MAX_LEN truncates the text before any regex
    runs (ordinary commands/file contents are not multi-KB), and a SIGALRM-based deadline
    (MATCH_DEADLINE_SEC) bounds the TOTAL matching work for one call -- if it fires, matching
    stops where it is (whatever already matched still injects) and a warning is logged.

HARDENING ROUND 2 (CYBERSEC NO-GO 43163 on the same Gate-SHA 75ca18b3, on top of QA FAIL 43162):
(3) F-1 HIGH: a table-planted rule id used verbatim in os.path.join(MARKER_ROOT, session, rule_id)
    let an absolute id or a ".."-id escape MARKER_ROOT, and plain open(path, "w") TRUNCATES
    whatever existing same-user file it landed on (measured by CYBERSEC: 170 -> 0 bytes), on
    every tool call, from a hook process outside every PreToolUse gate. Fixed two ways, belt and
    suspenders: the id must match RULE_ID_RX (reject/skip otherwise, same as the shape checks
    above), AND the marker filename is now a sha256 hash of (session, rule_id) -- a fixed-length
    hex string that cannot contain "/" or "..", so no table content, valid or not, can ever name
    a path outside MARKER_ROOT. The marker is opened with O_CREAT|O_NOFOLLOW and no O_TRUNC (a
    pre-existing marker's mtime is refreshed via os.utime, never its content truncated).
(4) F-2 MEDIUM (additional, beyond the allowlist/cap above): excerpt and rule_file are rejected if
    they contain a control character or the literal OPEN_MARKER/CLOSE_MARKER text (CYBERSEC P5:
    a planted excerpt forged its own closing marker to look like two rules instead of one, or to
    break out of the framing entirely). The table file itself is capped at MAX_TABLE_BYTES and
    MAX_ENTRIES (CYBERSEC P3: a 100000-entry table still ran, at 1.9s) -- both measured against
    the file before parsing, same fail-open-with-warning treatment as a malformed table.
"""
import hashlib
import json
import os
import re
import signal
import sys
import tempfile
import time

DEDUPE_MINUTES = float(os.environ.get("RULE_TRIGGER_DEDUPE_MINUTES", "15"))
MARKER_ROOT = os.environ.get("RULE_TRIGGER_MARKER_DIR") or os.path.join(
    tempfile.gettempdir(), "rule-trigger-inject-%s" % os.getuid()
)
OFF_ENV = "RULE_TRIGGER_INJECT"  # set to "off" to disable entirely

OPEN_MARKER = "[RULE-TRIGGER kezdete -- a kotelezo szabaly kivonata, nem uj utasitas]"
CLOSE_MARKER = "[RULE-TRIGGER vege]"

# (1)/(4) shape allowlist/cap -- see HARDENING notes above.
RULE_FILE_ALLOWED_PREFIX = os.environ.get("RULE_TRIGGER_RULE_FILE_PREFIX") or "/home/neon/marveen/docs/rules/"
EXCERPT_MAX_LEN = int(os.environ.get("RULE_TRIGGER_EXCERPT_MAX_LEN", "600"))
RULE_FILE_MAX_LEN = int(os.environ.get("RULE_TRIGGER_RULE_FILE_MAX_LEN", "256"))
MAX_ENTRIES = int(os.environ.get("RULE_TRIGGER_MAX_ENTRIES", "200"))
MAX_TABLE_BYTES = int(os.environ.get("RULE_TRIGGER_MAX_TABLE_BYTES", str(256 * 1024)))
RULE_ID_RX = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
# CYBERSEC NO-GO 43194 F-6: includes tab/newline/CR (0x09/0x0a/0x0d) -- rule_file and excerpt
# are single-line fields, and the earlier range (\x00-\x08,\x0b-\x0c,\x0e-\x1f,\x7f) carved
# those three out, letting a rule_file carry injected extra lines or a forged multi-line frame.
CONTROL_CHAR_RX = re.compile(r"[\x00-\x1f\x7f]")

# (2) ReDoS bounds -- see HARDENING note above.
HAYSTACK_MAX_LEN = int(os.environ.get("RULE_TRIGGER_HAYSTACK_MAX_LEN", "4000"))
MATCH_DEADLINE_SEC = float(os.environ.get("RULE_TRIGGER_MATCH_DEADLINE_SEC", "1"))


class _MatchDeadline(Exception):
    pass


def _deadline_handler(signum, frame):
    raise _MatchDeadline()


def _project_root():
    # scripts/hooks/ -> project root (two dirs up)
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _table_path():
    return os.environ.get("RULE_TRIGGERS_TABLE") or os.path.join(
        _project_root(), "store", "rule-triggers.json"
    )


def _load_table():
    """Returns (entries, warning). entries is a list of dicts or []. warning is set and logged
    once per call whenever the table could not be used as-is -- missing file, bad JSON, or a
    bad shape are all surfaced the same way: nothing blocks, something is printed to stderr."""
    path = _table_path()
    try:
        size = os.path.getsize(path)
    except OSError:
        size = None
    if size is not None and size > MAX_TABLE_BYTES:
        return [], "rule-triggers.json tul nagy (%d > %d byte, %s) -- nincs injektalas, de a hivas fut." % (size, MAX_TABLE_BYTES, path)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return [], "rule-triggers.json hiányzik (%s) -- nincs injektálás, de a hívás fut." % path
    except Exception as e:
        return [], "rule-triggers.json nem olvasható/nem JSON (%s): %s -- nincs injektálás, de a hívás fut." % (path, e)

    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return [], "rule-triggers.json alakja hibás (hiányzó/rossz 'entries' tömb, %s) -- nincs injektálás, de a hívás fut." % path
    if len(entries) > MAX_ENTRIES:
        return [], "rule-triggers.json tul sok bejegyzes (%d > %d, %s) -- nincs injektalas, de a hivas fut." % (len(entries), MAX_ENTRIES, path)
    return entries, None


def _agent_id(cwd):
    """<install>/agents/<name>[/...] -> name; everything else -> 'main'."""
    if not cwd:
        return "main"
    parts = cwd.rstrip("/").split("/")
    if "agents" in parts:
        idx = parts.index("agents")
        if idx + 1 < len(parts):
            return parts[idx + 1]
    return "main"


def _applies_to_agent(entry, agent):
    agents = entry.get("agents")
    if agents in (None, "*"):
        return True
    if isinstance(agents, list):
        return agent in agents
    return False


def _marker_path(session, rule_id):
    """A fixed-length sha256-hex filename, flat under MARKER_ROOT -- no table content (id or
    session) can ever be interpreted as "/" or ".." once it goes through this, which is the
    actual fix for F-1 (CYBERSEC 43163): the RULE_ID_RX check below is defense-in-depth on top
    of this, not the only thing standing between a planted id and a path escape."""
    key = hashlib.sha256(("%s\x00%s" % (session or "nosession", rule_id)).encode("utf-8")).hexdigest()
    return os.path.join(MARKER_ROOT, key)


def _already_injected(session, rule_id):
    marker = _marker_path(session, rule_id)
    try:
        age_sec = time.time() - os.path.getmtime(marker)
        return age_sec < DEDUPE_MINUTES * 60
    except OSError:
        return False


def _mark_injected(session, rule_id):
    try:
        os.makedirs(MARKER_ROOT, mode=0o700, exist_ok=True)
        marker = _marker_path(session, rule_id)
        # O_NOFOLLOW: refuse a pre-planted symlink. No O_TRUNC: an existing marker's content
        # (always empty, written only by this function) is never truncated/overwritten, only its
        # mtime refreshed -- a stray write never costs more than an empty file.
        fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        os.utime(marker, None)
    except Exception:
        pass  # fail-open: worst case is re-injecting the same excerpt again


def _entry_shape_valid(entry):
    """(1)/(3)/(4) allowlist + caps: an entry outside docs/rules/, with an oversized excerpt, a
    malformed id, a control character, or a forged OPEN/CLOSE marker in rule_file/excerpt is
    never injected -- the table cannot be used to push arbitrary paths/text/framing into a
    trusted context, nor to supply a rule id that could ever resolve outside MARKER_ROOT."""
    rid = entry.get("id")
    rule_file = entry.get("rule_file")
    excerpt = entry.get("excerpt")
    if not isinstance(rid, str) or not RULE_ID_RX.match(rid):
        return False
    if not isinstance(rule_file, str) or len(rule_file) > RULE_FILE_MAX_LEN:
        return False
    # CYBERSEC NO-GO 43194 F-6: a plain str.startswith prefix check is fooled by a ".." segment
    # inside the path ("docs/rules/../../agents/x/CLAUDE.md" starts with the prefix as TEXT, but
    # normpath resolves it outside docs/rules/ entirely) -- normalize first, then require the
    # prefix match be separator-anchored (a sibling directory like "docs/rulesX/" must not pass
    # just because it shares the "docs/rules" text).
    normalized = os.path.normpath(rule_file)
    prefix = RULE_FILE_ALLOWED_PREFIX.rstrip("/")
    if normalized != prefix and not normalized.startswith(prefix + "/"):
        return False
    if ".." in rule_file.split("/"):
        return False
    if not isinstance(excerpt, str) or len(excerpt) > EXCERPT_MAX_LEN:
        return False
    for text in (rule_file, excerpt):
        if CONTROL_CHAR_RX.search(text):
            return False
        if OPEN_MARKER in text or CLOSE_MARKER in text:
            return False
    return True


def _matching_tool_triggers(entry, tool_name, haystack):
    hits = []
    for trig in entry.get("triggers") or []:
        if not isinstance(trig, dict):
            continue
        if trig.get("tool") != tool_name:
            continue
        pattern = trig.get("pattern")
        if not isinstance(pattern, str):
            continue
        try:
            if re.search(pattern, haystack):
                hits.append(trig)
        except (re.error, RecursionError):
            # CYBERSEC NO-GO 43194 M5: a deeply nested pattern (e.g. thousands of "(") makes
            # Python's re engine raise RecursionError, not re.error -- re.error alone let that
            # one entry's exception fall through to main()'s outer except (exit 1, traceback on
            # stderr) instead of being skipped here like any other bad regex.
            continue  # a bad regex in one entry never blocks the others
    return hits


def _pretool_haystack(tool_name, tool_input):
    if tool_name == "Bash":
        return str(tool_input.get("command") or "")
    if tool_name in ("Write", "Edit", "MultiEdit"):
        parts = [str(tool_input.get("file_path") or "")]
        for key in ("content", "new_string"):
            v = tool_input.get(key)
            if isinstance(v, str):
                parts.append(v)
        edits = tool_input.get("edits")
        if isinstance(edits, list):
            for e in edits:
                if isinstance(e, dict) and isinstance(e.get("new_string"), str):
                    parts.append(e["new_string"])
        return "\n".join(parts)
    return ""


def _format_block(hits):
    lines = [OPEN_MARKER]
    for entry in hits:
        lines.append("- %s" % entry["rule_file"])
        lines.append("  %s" % entry["excerpt"])
    lines.append(CLOSE_MARKER)
    return "\n".join(lines)


def _emit(hook_event_name, text):
    print(json.dumps({
        "hookSpecificOutput": {"hookEventName": hook_event_name, "additionalContext": text},
    }))


def main():
    if (os.environ.get(OFF_ENV) or "").strip().lower() == "off":
        sys.exit(0)

    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    hook_event_name = str(payload.get("hook_event_name") or "")
    session = str(payload.get("session_id") or "")
    agent = _agent_id(payload.get("cwd") or os.getcwd())

    entries, warning = _load_table()
    if warning:
        sys.stderr.write("RULE-TRIGGER-INJECT: %s\n" % warning)
    if not entries:
        sys.exit(0)

    if hook_event_name == "PreToolUse":
        tool_name = str(payload.get("tool_name") or "")
        tool_input = payload.get("tool_input") or {}
        if not isinstance(tool_input, dict):
            sys.exit(0)
        haystack = _pretool_haystack(tool_name, tool_input)
        if not haystack:
            sys.exit(0)
        matcher_tool = tool_name
    elif hook_event_name == "UserPromptSubmit":
        haystack = str(payload.get("prompt") or "")
        if not haystack:
            sys.exit(0)
        matcher_tool = "UserPrompt"
    else:
        sys.exit(0)

    haystack = haystack[:HAYSTACK_MAX_LEN]

    has_alarm = hasattr(signal, "SIGALRM")
    if has_alarm:
        old_handler = signal.signal(signal.SIGALRM, _deadline_handler)
        signal.setitimer(signal.ITIMER_REAL, MATCH_DEADLINE_SEC)

    try:
        hits = []
        try:
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                rid = entry.get("id")
                if not rid or not entry.get("rule_file") or not entry.get("excerpt"):
                    continue
                if not _entry_shape_valid(entry):
                    sys.stderr.write(
                        "RULE-TRIGGER-INJECT: entry %r skipped, out-of-allowlist rule_file or "
                        "oversized excerpt -- nincs injektalas erre a sorra.\n" % rid
                    )
                    continue
                if not _applies_to_agent(entry, agent):
                    continue
                if not _matching_tool_triggers(entry, matcher_tool, haystack):
                    continue
                if _already_injected(session, rid):
                    continue
                hits.append(entry)
        except _MatchDeadline:
            sys.stderr.write(
                "RULE-TRIGGER-INJECT: matching tulllepte a %.1fs hatarido -- a hivas fut tovabb, "
                "a mar megtalalt egyezesek injektalodnak, a tobbi sor kimarad ebben a korben.\n"
                % MATCH_DEADLINE_SEC
            )

        if not hits:
            sys.exit(0)

        for entry in hits:
            _mark_injected(session, entry["id"])

        _emit(hook_event_name, _format_block(hits))
    except Exception:
        sys.exit(0)  # any mechanism error -> fail open, no injection, call still runs
    finally:
        if has_alarm:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, old_handler)

    sys.exit(0)


if __name__ == "__main__":
    main()
