#!/usr/bin/env python3
"""Test the ledger-live-drain hook (scripts/hooks/ledger-live-drain.py) and
the open_question_with_age() query it relies on (scripts/hooks/ledger_lib.py).

Card fbeea522: a self-audit INFERRED that the scheduler's busy/skipIfBusy drop
consumes the drain's one-shot "surface once" marker, permanently losing the
message. Reproduced directly: it does not -- the marker is only written in the
drain's REAL (non --precheck) run, which never executes while the tick is
busy-dropped (schedule-runner.ts drops BEFORE injecting any prompt). A
busy-loop with a single open question keeps answering "run it" on every
precheck forever (see `busy loop, single question` below).

The REAL bug: the drain used open_question_with_age(), which looks only at the
single MOST RECENT inbound row (`ORDER BY created_at DESC ... LIMIT 1`). If a
NEWER message arrives and gets answered (by any means, not necessarily this
drain), that newer+answered row masks an OLDER, still-unanswered one: the
function reports "all answered" even though the older message never got a
reply. This is what actually drops 16 of 17 owner messages over 30 days. Fix:
the drain now calls a new ledger_lib.oldest_open_question_with_age(), which
scans a bounded window of recent inbound rows oldest-first instead of only
the latest (open_question_with_age() itself is UNCHANGED -- telegram-reply-
guard and other callers still want "is the latest message answered").

Drives the real hook as a subprocess against an isolated ledger DB
(LEDGER_DB_PATH). Run: python3 <thisfile>. Exit 0 = all pass; non-zero = fail.
"""
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
HOOKS = os.path.join(ROOT, "hooks")
HOOK = os.path.join(HOOKS, "ledger-live-drain.py")
sys.path.insert(0, HOOKS)

failed = []

# The hook derives its agent_id from os.getcwd() (agent_id_from_cwd), not from
# an env var that only applies OUTSIDE the install tree -- so, like the real
# scheduler (ledger-live-drain-precheck.sh cd's into the install root first),
# the subprocess must run with cwd=ROOT and the agent pinned via MAIN_AGENT_ID.
AGENT = "tester"


def check(name, ok):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}")
    if not ok:
        failed.append(name)


def run_precheck(env):
    r = subprocess.run([sys.executable, HOOK, "--precheck"],
                        capture_output=True, text=True, env=env, cwd=ROOT, timeout=10)
    return r.stdout.strip(), r.returncode


def run_real(env):
    r = subprocess.run([sys.executable, HOOK],
                        capture_output=True, text=True, env=env, cwd=ROOT, timeout=10)
    return r.stdout.strip(), r.returncode


def env_for(tmp):
    env = dict(os.environ)
    env["LEDGER_DB_PATH"] = os.path.join(tmp, "claudeclaw.db")
    env["MAIN_AGENT_ID"] = AGENT
    env.pop("MARVEEN_AGENT_ID", None)
    return env


def set_created_at(db_path, message_id, created_at):
    import sqlite3
    con = sqlite3.connect(db_path)
    con.execute("UPDATE conversation_log SET created_at=? WHERE message_id=?",
                (created_at, message_id))
    con.commit()
    con.close()


print("ledger-live-drain: busy-drop does not consume the marker (single question)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for(tmp)
    os.environ["LEDGER_DB_PATH"] = env["LEDGER_DB_PATH"]
    import ledger_lib
    now = int(time.time())
    ledger_lib.log_inbound("tester", "100", "1", "message A, unanswered", "ts-A")
    set_created_at(env["LEDGER_DB_PATH"], "1", now - 200)  # past the 60s grace

    # Simulate 3 scheduler ticks where the session stays busy: the scheduler
    # calls ONLY the precheck (that is all it does before the busy-drop), the
    # real (non-precheck) script is never invoked because schedule-runner.ts
    # detects 'busy' BEFORE injecting any prompt.
    outs = [run_precheck(env)[0] for _ in range(3)]
    check("every busy tick still says 'run it' (empty stdout), not SKIP",
          all(o == "" for o in outs))

print("ledger-live-drain: a newer answered message must not mask an older unanswered one")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for(tmp)
    os.environ["LEDGER_DB_PATH"] = env["LEDGER_DB_PATH"]
    import importlib
    import ledger_lib
    importlib.reload(ledger_lib)
    now = int(time.time())

    # Message A: old, still unanswered, past the grace window.
    ledger_lib.log_inbound("tester", "100", "1", "message A, old, unanswered", "ts-A")
    set_created_at(env["LEDGER_DB_PATH"], "1", now - 300)

    before = run_precheck(env)[0]
    check("CONTROL: with only A pending, precheck says run it", before == "")

    # Message B arrives later and gets answered through some OTHER path (not
    # this drain) -- e.g. mikrob replies live to the newest message while A,
    # sent earlier in the same busy window, is still unanswered.
    ledger_lib.log_inbound("tester", "100", "2", "message B, newer", "ts-B")
    set_created_at(env["LEDGER_DB_PATH"], "2", now - 70)
    ledger_lib.log_outbound("tester", "100", "reply to B only")
    import sqlite3
    con = sqlite3.connect(env["LEDGER_DB_PATH"])
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out'", (now - 65,))
    con.commit()
    con.close()

    after, rc = run_precheck(env)
    check("exit 0", rc == 0)
    check("A is still unanswered -- precheck must still say run it, not SKIP",
          after == "")

    # The real (non-precheck) run must surface A, not silently report nothing.
    real_out, real_rc = run_real(env)
    check("real run exits 0", real_rc == 0)
    check("real run surfaces message A (chat_id=100 message_id=1)",
          "chat_id=100" in real_out and "message_id=1" in real_out)
    check("real run does NOT surface message B instead",
          "message_id=2" not in real_out)

if failed:
    print(f"FAIL: {len(failed)} check(s): {failed}", file=sys.stderr)
    sys.exit(1)
print("ALL PASS")
