#!/usr/bin/env python3
"""Card 789bd586 req 2 (self-audit 1e1ba781 round 2): ~10/day inter-agent
@file bodies came through 'NEM vizsgalhato' (not inspectable), one for every
MikroB dispatch on the day measured. Root cause: the fleet's everyday
pattern sets a scratchpad variable (D=/abs/path) in ONE Bash tool call, then
sends --data-binary @$D/msg.json in a LATER, SEPARATE Bash call. Each hook
invocation only ever sees its own command string, so $D was unresolvable by
construction -- not a bug in the resolver regex, a missing cross-call memory.

This pins the fix: scripts/hooks/outgoing-copy-gate.py now persists literal
VAR=value assignments per session_id (see _record_session_vars/
_cached_session_vars), so a LATER call's @$VAR/file.json can still resolve
$VAR and the body actually gets inspected, not skipped.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")

BASH = "Bash"
CLEAN_BODY = '{"content":"Szia! Koszonom szepen a munkat."}'
# "koszonom" with a Cyrillic 'o' (U+043E) riding inside an otherwise-Latin word --
# the SAME homoglyph shape outgoing-copy-gate-log.test.py / outgoing-copy-gate.test.py
# already pin as a real, end-to-end finding, so this proves the body was actually
# READ and AUDITED, not merely "resolved" on paper.
HOMOGLYPH_BODY = '{"content":"Szia! kоszonom szepen a munkat."}'

failed = []


def check(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}{'' if cond else ': ' + detail}")
    if not cond:
        failed.append(name)


def run(session_id, command, cache_dir, cwd=None):
    payload = {"session_id": session_id, "tool_name": BASH, "tool_input": {"command": command}}
    env = dict(os.environ, OUTGOING_COPY_GATE_VAR_CACHE_DIR=cache_dir)
    proc = subprocess.run(
        [sys.executable, GATE], input=json.dumps(payload).encode(),
        capture_output=True, env=env, cwd=cwd,
    )
    # The "unreadable, atengedem" warning is a stdout systemMessage (loud in-session
    # note, exit 0); a real finding's block message is on stderr (exit 2). Callers
    # that need either text check both combined.
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    scratch = os.path.join(root, "scratchpad")
    os.makedirs(scratch)
    with open(os.path.join(scratch, "msg.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)

    # Call 1: an ordinary, unrelated Bash call that happens to assign D= (no send
    # at all -- this must still record the var, since it is not opt-in).
    rc1, _, _ = run("sess-a", f'D={scratch}; mkdir -p "$D"', cache_dir)
    check("plain var-assigning call (no send) passes clean", rc1 == 0, f"exit={rc1}")

    # Call 2: a SEPARATE later Bash call, SAME session, references @$D/msg.json
    # with NO assignment of D in this command's own text. Must resolve via the
    # cache and actually inspect a clean body -> exit 0.
    rc2, out2, err2 = run("sess-a", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json",
                           cache_dir)
    check("later call, same session: clean @$D body passes (resolved via cache)", rc2 == 0, f"exit={rc2} err={err2!r}")
    check("...and the unreadable warning is gone (it was actually read)",
          "NEM vizsgalhato" not in out2 and "NEM vizsgalhato" not in err2, out2 + err2)

    # Call 3: swap in the homoglyph body and repeat -- must now BLOCK, proving
    # the content was genuinely read and audited, not just "resolved" on paper.
    with open(os.path.join(scratch, "msg.json"), "w", encoding="utf-8") as fh:
        fh.write(HOMOGLYPH_BODY)
    rc3, _, err3 = run("sess-a", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json",
                        cache_dir)
    check("later call, same session: homoglyph @$D body BLOCKS (end-to-end proof of inspection)",
          rc3 == 2, f"exit={rc3} err={err3!r}")
    check("...stderr names the real finding", "VEGYES IRASRENDSZERU" in err3, err3)

    # Control: a DIFFERENT session_id must NOT see sess-a's cached vars (the
    # cache is session-scoped, not a global shared store).
    rc4, out4, err4 = run("sess-b", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json",
                           cache_dir)
    check("different session_id: $D stays unresolved (session-scoped, control)",
          rc4 == 0 and "NEM vizsgalhato" in out4, f"exit={rc4} out={out4!r} err={err4!r}")

    # Control: with no session_id at all (payload omits it), behaviour is the
    # pre-existing fail-open-with-warning -- never a crash.
    payload = {"tool_name": BASH, "tool_input": {
        "command": "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json"}}
    env = dict(os.environ, OUTGOING_COPY_GATE_VAR_CACHE_DIR=cache_dir)
    proc = subprocess.run([sys.executable, GATE], input=json.dumps(payload).encode(),
                           capture_output=True, env=env)
    check("missing session_id: no crash, stays unreadable (control)",
          proc.returncode == 0 and b"NEM vizsgalhato" in proc.stdout, proc.stdout.decode())

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate inter-agent var-cache tests passed.")
