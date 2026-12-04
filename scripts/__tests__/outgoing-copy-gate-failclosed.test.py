#!/usr/bin/env python3
"""Exit-code contract of scripts/hooks/outgoing-copy-gate.py on malformed input.

Regression guard: a non-dict tool_input crashed the gate with an unhandled
AttributeError -> exit 1. PreToolUse treats exit 1 as NON-blocking, so the
send ran UNCHECKED -- the exact opposite of the email path's fail-closed
contract. The fix is a top-level fail-closed net: any unexpected crash on the
email/Bash send paths exits 2 (block), and non-send tools stay untouched.

Card 789bd586 req 1 (2026-12-01, self-audit 1e1ba781 round 2): the Telegram
branch used to keep its OWN deliberate fail-open handling on a parse error
(exit 0) -- measured 5194 silent FAIL-OPEN lines in 30 days, almost all a
bare int tool_input. That design is now reversed: Telegram fails CLOSED on
any internal parse error (exit 2), one case per observed/plausible shape.
Discord is UNCHANGED (still fail-open) -- this card names only Telegram.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")

# F-3 (CYBERSEC NO-GO 41286 / cybered 41025 N-3): this file used to run the gate with
# no OUTGOING_COPY_GATE_RULES override, so every exercised case wrote its FAIL-OPEN/
# FAIL-CLOSED log line into the LIVE store log -- the "5194 unaudited sends" figure in
# the original card measurement was itself mostly this kind of test pollution. A
# session-scoped scratch rules file keeps every run of this suite hermetic.
_RULES_DIR = tempfile.TemporaryDirectory()
_RULES_PATH = os.path.join(_RULES_DIR.name, "rules.json")
with open(_RULES_PATH, "w", encoding="utf-8") as _fh:
    json.dump({"bad_name_patterns": []}, _fh)
_GATE_ENV = dict(os.environ, OUTGOING_COPY_GATE_RULES=_RULES_PATH)


def run_gate(payload) -> int:
    data = payload if isinstance(payload, str) else json.dumps(payload)
    proc = subprocess.run(
        [sys.executable, GATE], input=data.encode(), capture_output=True, env=_GATE_ENV,
    )
    return proc.returncode


CASES = [
    ("email with non-dict tool_input BLOCKS (was: crash, exit 1, send ran unchecked)",
     {"tool_name": "mcp__x__send_email", "tool_input": ["x"]}, 2),
    ("Bash with non-dict tool_input BLOCKS (command is uninspectable)",
     {"tool_name": "Bash", "tool_input": "not-a-dict"}, 2),
    # Card 789bd586 req 1: the measured real shape (int, ~5194/30d) plus every other
    # non-dict shape a malformed/truncated tool call could plausibly produce -- each
    # must now BLOCK (exit 2) on the Telegram reply/edit_message path, not pass silently.
    ("telegram reply with int tool_input BLOCKS (the measured real shape, was fail-open)",
     {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": 42}, 2),
    ("telegram edit_message with int tool_input BLOCKS (same branch, other matcher arm)",
     {"tool_name": "mcp__plugin_telegram_telegram__edit_message", "tool_input": 42}, 2),
    ("telegram reply with string tool_input BLOCKS",
     {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": "not-a-dict"}, 2),
    ("telegram reply with list tool_input BLOCKS",
     {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": ["x"]}, 2),
    ("telegram reply with bool tool_input BLOCKS",
     {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": True}, 2),
    ("telegram reply with a dict tool_input and real text still passes clean (control)",
     {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": "rendben"}}, 0),
    ("discord reply with non-dict tool_input stays FAIL-OPEN (out of this card's scope)",
     {"tool_name": "mcp__plugin_discord_discord__reply", "tool_input": 42}, 0),
    ("non-send tool with malformed input passes (the net never widens the gate)",
     {"tool_name": "Read", "tool_input": ["x"]}, 0),
    ("unparseable stdin still exits 0 (must not wedge the session)",
     "this is not json", 0),
]

failed = []
for name, payload, want in CASES:
    got = run_gate(payload)
    ok = got == want
    if not ok:
        failed.append(name)
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: exit={got} want={want}")

# FIFOTIMEOUT924 (card 0dab76a3, Cybered C1 HIGH on 087e4418): this gate's own
# collect_bash_body copy keeps the `<` redirect open()+read() -- same bug class
# as email_extract.py's, pre-dating the batch-8 GATEBINVAK916 @file forms (the
# parent already had it). A FIFO with no writer must FAIL FAST, not hang past
# this hook's real timeout (a timed-out PreToolUse hook does not block the
# call). Bounded subprocess timeout so a regression fails loud instead of
# eating the wrapper's budget.
with tempfile.TemporaryDirectory() as td:
    fifo_path = os.path.join(td, "body.fifo")
    os.mkfifo(fifo_path)  # no writer ever opens it
    name = "sendmail < fifo: denied fast, not hung past the real hook timeout"
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            [sys.executable, GATE],
            input=json.dumps({"tool_name": "Bash", "tool_input": {
                "command": f"sendmail a@b.hu < {fifo_path}"}}).encode(),
            capture_output=True, timeout=3, env=_GATE_ENV,
        )
        got, elapsed = proc.returncode, time.monotonic() - t0
    except subprocess.TimeoutExpired:
        got, elapsed = None, time.monotonic() - t0
    ok = got == 2 and elapsed < 3
    if not ok:
        failed.append(name)
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: exit={got} elapsed={elapsed:.2f}s")

# F-3 (CYBERSEC NO-GO 41286/41021, cybered 41025 N-3): the log line for a BLOCKED
# Telegram send still said "FAIL-OPEN atengedes" even though the branch now exits 2
# -- a reader of the log would conclude the opposite of what happened. Discord stays
# worded as fail-open since it genuinely still is one.
_log_path = os.path.join(_RULES_DIR.name, "outgoing-copy-gate.log")
proc = subprocess.run(
    [sys.executable, GATE],
    input=json.dumps({"tool_name": "mcp__plugin_telegram_telegram__reply",
                       "tool_input": 42}).encode(),
    capture_output=True, env=_GATE_ENV,
)
log_text = ""
if os.path.exists(_log_path):
    with open(_log_path, encoding="utf-8") as fh:
        log_text = fh.read()
combined = proc.stderr.decode() + log_text
name = "F-3: a blocked Telegram send is logged as FAIL-CLOSED, not FAIL-OPEN"
ok = "FAIL-CLOSED" in combined and "TELEGRAM-ag belso hiba, FAIL-OPEN" not in combined
if not ok:
    failed.append(name)
print(f"  [{'PASS' if ok else 'FAIL'}] {name}: {combined!r}")

# F-4 (MikroB decision 41024, from the now-removed var-cache-hardening test, preserved here
# since it is unrelated to the removed cache): an internal-error FAIL line names the real
# tool_name, hook_event_name and a session-id HASH (never the raw id), so the origin is
# readable from the log alone without leaking the raw session id.
import hashlib  # noqa: E402

proc = subprocess.run(
    [sys.executable, GATE],
    input=json.dumps({
        "tool_name": "mcp__plugin_telegram_telegram__reply",
        "hook_event_name": "PreToolUse",
        "session_id": "sess-f4-abcdef",
        "tool_input": 12345,
    }).encode(),
    capture_output=True, env=_GATE_ENV,
)
log_text = ""
if os.path.exists(_log_path):
    with open(_log_path, encoding="utf-8") as fh:
        log_text = fh.read()
combined = proc.stderr.decode() + log_text
session_hash = hashlib.sha256(b"sess-f4-abcdef").hexdigest()[:12]
for name, ok in [
    ("F-4: the FAIL line names the real tool_name",
     "mcp__plugin_telegram_telegram__reply" in combined),
    ("F-4: the FAIL line names the hook_event_name", "PreToolUse" in combined),
    ("F-4: the FAIL line carries a session-id HASH, not the raw id",
     session_hash in combined and "sess-f4-abcdef" not in combined),
]:
    if not ok:
        failed.append(name)
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: {combined!r}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate fail-closed tests passed.")
