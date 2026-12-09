#!/usr/bin/env python3
"""Replay delivered-but-unfinished inter-agent messages into a freshly
restarted agent session (extracted from watchdog.sh so it is testable).

MSGSZIVARGAS826: this is a RECORD-LESS injection path -- raw tmux send-keys
with no delivery row anywhere, which made a leaked message impossible to
attribute. Every replayed message now writes a dated marker line into the
dashboard log (argv[5]) so transcript-side detectors have an anchor. The
marker carries a FULL DATE deliberately: dashboard.log lines are time-only,
and hour-based filtering across days has already produced a false backlog
reading once.

Card eac1aef6 F-1 (cybersec2 44043, MikroB-DONTES 44044): this path used to
type the RAW stored content straight into tmux, bypassing every wrap
function's neutralizeAtPathMentions() -- a message whose body held an at-sign
followed by an absolute or home path was neutralised on first delivery, but a
replay after a restart sent the harness-dangerous token raw. Every replayed
message's content is now passed through the SAME neutraliser (reused via a
tiny tsx CLI, scripts/neutralize-at-path-mentions.ts -- never re-implemented
as a second regex) before it is typed. Fail-closed: if the neutraliser cannot
run, that message is skipped (left pending for the next watchdog cycle)
rather than typed raw.

argv: session_name agent_id cutoff_epoch data_file log_target [install_dir]
install_dir defaults to the repo root two levels above this file -- a test
harness that stages this script into an isolated tmp tree passes the real
repo root explicitly so the neutraliser CLI (which needs node_modules) still
resolves.
"""
import json
import os
import subprocess
import sys
import time

args = sys.argv[1:]
session_name, agent_id, cutoff_str, data_file, log_target = args[:5]
install_dir = args[5] if len(args) > 5 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NEUTRALIZE_SCRIPT = os.path.join(install_dir, 'scripts', 'neutralize-at-path-mentions.ts')
cutoff = int(cutoff_str)


def neutralize(text: str):
    """Shell out to neutralizeAtPathMentions() (src/prompt-safety.ts) via the
    tsx CLI wrapper. Returns the neutralised text, or None on any failure
    (fail-closed -- the caller must not fall back to the raw content)."""
    try:
        proc = subprocess.run(
            ['npx', '--no-install', 'tsx', NEUTRALIZE_SCRIPT],
            input=text, capture_output=True, text=True, timeout=15, cwd=install_dir,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[watchdog] neutraliser invocation failed: {exc}", file=sys.stderr, flush=True)
        return None
    if proc.returncode != 0:
        print(f"[watchdog] neutraliser exited {proc.returncode}: {proc.stderr.strip()}", file=sys.stderr, flush=True)
        return None
    return proc.stdout

with open(data_file) as f:
    msgs = json.load(f)

pending = [
    m for m in msgs
    if m.get('to_agent') == agent_id
       and m.get('status') == 'delivered'
       and m.get('completed_at') is None
       and m.get('created_at', 0) >= cutoff
]

if not pending:
    sys.exit(0)

print(f"[watchdog] {agent_id}: replaying {len(pending)} unfinished message(s)", flush=True)
time.sleep(15)  # let claude boot up and reach the prompt


def mark(msg_id: object, note: str) -> None:
    # Marker for transcript-side delivery detectors (MSGSZIVARGAS826): the
    # ONLY durable record this injection path produces, so it must never be
    # skipped on the injected branch. Best-effort: a marker failure must not
    # stop the replay itself.
    line = json.dumps({
        'time': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'msg': 'watchdog-replay injected',
        'id': msg_id,
        'agent': agent_id,
        'session': session_name,
        'note': note,
    }, ensure_ascii=False)
    try:
        with open(log_target, 'a') as lf:
            lf.write(line + '\n')
    except Exception as exc:  # noqa: BLE001
        print(f"[watchdog] marker write failed for msg {msg_id}: {exc}", file=sys.stderr, flush=True)


for m in pending:
    content = m.get('content', '')
    safe_content = neutralize(content)
    if safe_content is None:
        print(f"[watchdog] skipping replay of msg {m.get('id')}: neutraliser unavailable", file=sys.stderr, flush=True)
        continue
    full_msg = f"[Újraküldés - feladat elveszett restart előtt]: {safe_content}"
    chunk_size = 990
    for i in range(0, len(full_msg), chunk_size):
        chunk = full_msg[i:i + chunk_size]
        subprocess.run(['tmux', 'send-keys', '-t', session_name, '-l', chunk],
                       timeout=5, capture_output=True)
    subprocess.run(['tmux', 'send-keys', '-t', session_name, 'Enter'],
                   timeout=5, capture_output=True)
    mark(m.get('id'), 'replayed-after-restart')
    time.sleep(2)
