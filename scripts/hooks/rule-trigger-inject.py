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
"""
import json
import os
import re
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
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return [], "rule-triggers.json hiányzik (%s) -- nincs injektálás, de a hívás fut." % path
    except Exception as e:
        return [], "rule-triggers.json nem olvasható/nem JSON (%s): %s -- nincs injektálás, de a hívás fut." % (path, e)

    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return [], "rule-triggers.json alakja hibás (hiányzó/rossz 'entries' tömb, %s) -- nincs injektálás, de a hívás fut." % path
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


def _already_injected(session, rule_id):
    marker = os.path.join(MARKER_ROOT, session or "nosession", rule_id)
    try:
        age_sec = time.time() - os.path.getmtime(marker)
        return age_sec < DEDUPE_MINUTES * 60
    except OSError:
        return False


def _mark_injected(session, rule_id):
    d = os.path.join(MARKER_ROOT, session or "nosession")
    try:
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, rule_id), "w"):
            pass
    except Exception:
        pass  # fail-open: worst case is re-injecting the same excerpt again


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
        except re.error:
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

    try:
        hits = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            rid = entry.get("id")
            if not rid or not entry.get("rule_file") or not entry.get("excerpt"):
                continue
            if not _applies_to_agent(entry, agent):
                continue
            if not _matching_tool_triggers(entry, matcher_tool, haystack):
                continue
            if _already_injected(session, rid):
                continue
            hits.append(entry)

        if not hits:
            sys.exit(0)

        for entry in hits:
            _mark_injected(session, entry["id"])

        _emit(hook_event_name, _format_block(hits))
    except Exception:
        sys.exit(0)  # any mechanism error -> fail open, no injection, call still runs

    sys.exit(0)


if __name__ == "__main__":
    main()
