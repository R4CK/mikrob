#!/usr/bin/env python3
"""Card 789bd586 (MikroB decision 41288's binding fallback, triggered by CYBERSEC NO-GO
41876): a cross-call variable cache lived here across three fix rounds. Every round closed
the reassignment shapes it knew about and CYBERSEC kept finding more it didn't -- 13 of 13
unlisted shapes (computed names, quote-split eval/source, the dot builtin after a keyword)
still made the cache answer SILENTLY instead of the loud "not inspectable" warning develop
gives without any cache. No allow-list or inversion rule closes this, because the thing being
inverted (is this command's only mention of NAME a plain literal assignment?) cannot see a
NAME computed at runtime. MikroB's decision was binding: the cache is removed entirely.

This test now pins the OPPOSITE of what the old cache test proved: cross-call resolution of
$VAR/${VAR} is SAME-COMMAND ONLY again, exactly develop's behaviour before any of this card's
cache rounds. No cache file or directory is ever created, and a $VAR set in one Bash call is
unresolved (loud "not inspectable" warning) in a later, separate call -- never silently
answered from memory, regardless of session_id.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")

BASH = "Bash"
CLEAN_BODY = '{"content":"Szia! Koszonom szepen a munkat."}'

failed = []


def check(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}{'' if cond else ': ' + detail}")
    if not cond:
        failed.append(name)


def run(session_id, command, cache_dir=None, extra_env=None):
    payload = {"session_id": session_id, "tool_name": BASH, "tool_input": {"command": command}}
    env = dict(os.environ)
    if cache_dir is not None:
        # A legacy/stray OUTGOING_COPY_GATE_VAR_CACHE_DIR env var must have no effect at
        # all now -- the gate no longer reads or writes it.
        env["OUTGOING_COPY_GATE_VAR_CACHE_DIR"] = cache_dir
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, GATE], input=json.dumps(payload).encode(),
        capture_output=True, env=env,
    )
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    scratch = os.path.join(root, "scratchpad")
    os.makedirs(scratch)
    with open(os.path.join(scratch, "msg.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)

    # Call 1: an ordinary Bash call that assigns D= (no send). Re-gate bar (i): this must
    # run clean AND must never create the legacy cache directory or any file in it.
    rc1, _, _ = run("sess-a", f'D={scratch}; mkdir -p "$D"', cache_dir)
    check("plain var-assigning call (no send) passes clean", rc1 == 0, f"exit={rc1}")
    check("re-gate bar (i): the legacy cache directory is never created",
          not os.path.isdir(cache_dir), f"cache_dir exists: {os.listdir(cache_dir) if os.path.isdir(cache_dir) else None}")

    # Call 2: a SEPARATE later Bash call, SAME session, references @$D/msg.json with no
    # assignment of D in this command's own text. Re-gate bar (i): this must now be LOUD
    # ("not inspectable") -- develop's pre-cache behaviour, not a silent cross-call resolve.
    rc2, out2, err2 = run("sess-a", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json",
                           cache_dir)
    check("later call, same session: $D is unresolved (cross-call memory removed)",
          rc2 == 0, f"exit={rc2} err={err2!r}")
    check("...and the hook says so (loud, not silent)",
          "NEM vizsgalhato" in out2 or "NEM vizsgalhato" in err2, out2 + err2)
    check("re-gate bar (i): still no cache directory after the resolve attempt",
          not os.path.isdir(cache_dir), f"cache_dir exists: {os.listdir(cache_dir) if os.path.isdir(cache_dir) else None}")

    # Control: the SAME-command case must still resolve (this was never part of the removed
    # cache -- it is the pre-existing, same-command-only _IA_ASSIGN literal match).
    rc3, out3, err3 = run(
        "sess-a",
        f'D={scratch}; curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json',
        cache_dir)
    check("same-command literal assignment still resolves (unrelated to the removed cache)",
          rc3 == 0 and "NEM vizsgalhato" not in out3 and "NEM vizsgalhato" not in err3,
          f"exit={rc3} out={out3!r} err={err3!r}")

    # Control: a different session_id behaves identically -- there is no session-scoping
    # left to test, because there is no cross-call state of any kind.
    rc4, out4, _ = run("sess-b", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json",
                        cache_dir)
    check("different session_id: $D also stays unresolved (no cross-call state at all)",
          rc4 == 0 and "NEM vizsgalhato" in out4, f"exit={rc4} out={out4!r}")

    # Re-gate bar (ii), one shape class per the NO-GO's 13-of-13 list: a computed variable
    # name. Must be LOUD both same-session and in isolation -- proves no cache file could
    # have smuggled this through even if one existed.
    rc5, out5, _ = run(
        "sess-a",
        'N=D; printf -v "$N" "%s" ' + scratch + '; '
        'curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json',
        cache_dir)
    check("computed-name reassignment shape: still LOUD (no cache exists to be bypassed)",
          rc5 == 0 and "NEM vizsgalhato" in out5, f"exit={rc5} out={out5!r}")

    # Control: with no session_id at all, behaviour is unchanged -- never a crash.
    payload = {"tool_name": BASH, "tool_input": {
        "command": "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json"}}
    env = dict(os.environ, OUTGOING_COPY_GATE_VAR_CACHE_DIR=cache_dir)
    proc = subprocess.run([sys.executable, GATE], input=json.dumps(payload).encode(),
                           capture_output=True, env=env)
    check("missing session_id: no crash, stays unreadable (control)",
          proc.returncode == 0 and b"NEM vizsgalhato" in proc.stdout, proc.stdout.decode())
    check("re-gate bar (i): no cache directory exists at the very end either",
          not os.path.isdir(cache_dir), f"cache_dir exists: {os.listdir(cache_dir) if os.path.isdir(cache_dir) else None}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate inter-agent var-cache-removal tests passed.")
