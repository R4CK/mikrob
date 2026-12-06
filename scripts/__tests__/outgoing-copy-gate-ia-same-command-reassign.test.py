#!/usr/bin/env python3
"""Card 6821cde8 (CYBERSEC NO-GO 41876 F-3, pre-existing on develop, carried out of 789bd586):
_ia_resolve_local_vars() treated a command's single literal NAME=value assignment as the
EFFECTIVE value even when the SAME command rewrites NAME afterwards through a shape
_IA_ASSIGN cannot see as a second literal match -- a bare `printf -v NAME`, a computed name
(a command substitution as the assignment target), the dot builtin reached after a keyword
(`then . set.sh`) and a quote-split `eval`. All four were SILENT on origin/develop's hook
(a3a5934e and 7b1c635e both), fresh session, no cross-call cache involved at all.

This test pins the fix: each shape must now be LOUD ("NEM vizsgalhato") -- not a silent,
stale-looking resolve -- plus the existing same-command control (one literal assignment,
no other mention of the name anywhere) must still resolve cleanly (no regression).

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

failed = []


def check(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}{'' if cond else ': ' + detail}")
    if not cond:
        failed.append(name)


def run(command):
    payload = {"session_id": "sess-fc", "tool_name": BASH, "tool_input": {"command": command}}
    proc = subprocess.run(
        [sys.executable, GATE], input=json.dumps(payload).encode(), capture_output=True,
    )
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


def loud(out, err):
    return "NEM vizsgalhato" in out or "NEM vizsgalhato" in err


with tempfile.TemporaryDirectory() as root:
    clean = os.path.join(root, "clean")
    dirty = os.path.join(root, "dirty")
    os.makedirs(clean)
    os.makedirs(dirty)
    with open(os.path.join(clean, "msg.json"), "w", encoding="utf-8") as fh:
        fh.write('{"content":"Szia! Koszonom szepen a munkat."}')
    with open(os.path.join(dirty, "msg.json"), "w", encoding="utf-8") as fh:
        fh.write('{"content":"evil payload"}')

    SEND = 'curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/msg.json'

    # Control (no regression): ONE literal assignment, no other mention of D anywhere.
    rc, out, err = run(f'D={clean}; {SEND}')
    check("control: single literal assignment still resolves (no regression)",
          rc == 0 and not loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Shape 1: printf -v NAME (bare) reassigns D after the clean literal.
    rc, out, err = run(f'D={clean}; printf -v D "%s" {dirty}; {SEND}')
    check("printf -v D (bare) reassignment: LOUD, not silently resolved to the stale clean value",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Shape 2: the printf -v TARGET name itself is computed via a command substitution.
    rc, out, err = run(f"D={clean}; printf -v \"$(printf '\\x44')\" \"%s\" {dirty}; {SEND}")
    check("computed-name printf -v target: LOUD, not silently resolved",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Shape 3: the dot builtin reached after a keyword (`then . set.sh`), not at command start.
    setsh = os.path.join(root, "set.sh")
    with open(setsh, "w", encoding="utf-8") as fh:
        fh.write(f"D={dirty}\n")
    rc, out, err = run(f'D={clean}; if true; then . {setsh}; fi; {SEND}')
    check("dot-source after a keyword (then . set.sh): LOUD, not silently resolved",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Shape 4: quote-split eval (ev''al), re-parsing a fresh D= assignment as code.
    rc, out, err = run(f"D={clean}; ev''al \"D={dirty}\"; {SEND}")
    check("quote-split eval (ev''al \"D=...\"): LOUD, not silently resolved",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Round 2, CYBERSEC NO-GO 43028 F-1 (regression): an UNRELATED command substitution
    # elsewhere in the command (the fleet's own documented auth-header pattern) must NOT
    # disqualify a name whose own assignment is a single literal with no other mention --
    # a subshell command substitution cannot write back into the parent shell's variables.
    rc, out, err = run(f'D={clean}; printf "Authorization: Bearer %s\\n" "$(echo faketoken)" | cat >/dev/null; {SEND}')
    check("F-1: unrelated command substitution elsewhere still resolves (no over-broad block)",
          rc == 0 and not loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Round 2, CYBERSEC NO-GO 43028 F-2 (claim/implementation mismatch): TWO literal
    # assignments to the same name must be LOUD, not silently resolved to the textually-last
    # one -- the card's own requirement is "one literal assignment, no other mention".
    rc, out, err = run(f'D={clean}; D={dirty}; {SEND}')
    check("F-2: two literal assignments to the same name: LOUD, not silently last-wins",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Round 3, QA FAIL 43038 F-3 (regression): the six assignment-capable keywords
    # (export/local/declare/typeset/readonly/let) prefixing the SAME plain NAME=value literal
    # _IA_ASSIGN already resolves must NOT themselves disqualify that same, legitimate,
    # single-mention assignment -- only the control changes, no shape-specific code.
    for keyword in ("export", "local", "declare", "typeset", "readonly", "let"):
        rc, out, err = run(f'{keyword} D={clean}; {SEND}')
        check(f"F-3: '{keyword} D=...' plain one-liner still resolves (no false positive)",
              rc == 0 and not loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Control (still correctly disqualified): the SAME keywords used WITHOUT the plain
    # NAME=value shape (a bare name, or a flag) are the genuinely risky residual case
    # _IA_ASSIGN cannot see, and must stay LOUD.
    rc, out, err = run(f'D={clean}; declare -n D; {SEND}')
    check("F-3 control: 'declare -n D' (nameref, not a plain assignment): still LOUD",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # MikroB decision (comment 43040, gate-bounce 43039): the carve-out is the EXACT form
    # `<builtin> NAME=literal` only -- exactly one operand. A flag stays loud (pinned above),
    # and so must TWO operands, even though both are plain NAME=value shaped.
    rc, out, err = run(f'declare D={clean} OTHER=x; {SEND}')
    check("F-3 control: 'declare D=... OTHER=...' (two operands): still LOUD",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # MikroB decision: NAME must appear nowhere else in the command -- a later BARE re-mention
    # of the exact-form name (not a $D/${D} use, which the resolver is built to allow) keeps it
    # loud; the exact-form carve-out does not bypass the pre-existing bare-word-mask rule.
    rc, out, err = run(f'export D={clean}; echo D >/dev/null; {SEND}')
    check("F-3 control: 'export D=...' with a later bare re-mention of D: still LOUD",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

    # Mutation-isolating control: a non-plain-assignment-shape invocation of an UNRELATED
    # name (E has nothing to do with D) must still blanket-disqualify E too (the "any one
    # risky construct disqualifies every name in the command" rule) -- this is the one case
    # the bare-word-mask check and the len(spans)>1 check CANNOT independently cover, because
    # neither of them ever looks at D at all while resolving E.
    rc, out, err = run(f'E={clean}; declare -n D; {SEND.replace("$D", "$E")}')
    check("mutation control: 'declare -n D' elsewhere still blanket-disqualifies unrelated $E",
          rc == 0 and loud(out, err), f"exit={rc} out={out!r} err={err!r}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate same-command reassignment (F-3) tests passed.")
