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

CYBERSEC NO-GO (comment 40935, Gate-SHA 4bdfa998e): the oldest-first scan
paired with a SINGLE-id dedup statefile reintroduced the card's own failure
in a new shape. A row that never gets a later outbound inside its bounded
window (a pure ack with no reply owed, or an older message in a cluster that
a single later reply answers only for the newest member) is returned by
oldest_open_question_with_age() on EVERY call forever, since nothing about it
ever changes -- and the old single-id dedup then suppressed that SAME
unchanging row every time, never advancing to anything newer. Fix (this
revision): the statefile now holds a BOUNDED SET of every already-surfaced id
(ledger_lib.oldest_open_question_with_age gained an `exclude` parameter), so a
stuck row is skipped once surfaced and the scan reaches the next genuinely
open one. The S2/S3/S5 cases below are cybersec2's own probe shapes, red
against the exclude-less revision (4bdfa998e), green after this fix.

Drives the real hook as a subprocess against an isolated tmp install: no
environment variable picks the ledger DB path anymore (ENVRELAXGATE1104,
commit 7647af5f2 -- it is always <install>/store/claudeclaw.db, derived from
the hook's own file location), so each case gets its own tmp install with
scripts/ symlinked to the repo's, the same pattern as
ledger-replay-reply-tool.test.py. Run: python3 <thisfile>. Exit 0 = all pass;
non-zero = fail.
"""
import importlib.util
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
HOOKS = os.path.join(ROOT, "hooks")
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


def run_precheck(env, hook):
    r = subprocess.run([sys.executable, hook, "--precheck"],
                        capture_output=True, text=True, env=env, cwd=ROOT, timeout=10)
    return r.stdout.strip(), r.returncode


def run_real(env, hook):
    r = subprocess.run([sys.executable, hook],
                        capture_output=True, text=True, env=env, cwd=ROOT, timeout=10)
    return r.stdout.strip(), r.returncode


def env_for():
    env = dict(os.environ)
    env["MAIN_AGENT_ID"] = AGENT
    env.pop("MARVEEN_AGENT_ID", None)
    env.pop("LEDGER_DB_PATH", None)  # no env override exists anymore (ENVRELAXGATE1104)
    return env


def tmp_install(tmp):
    """A tmp install (<tmp>/scripts linked to the repo's): the hooks' ledger DB
    is <tmp>/store/claudeclaw.db; no environment variable picks it
    (ENVRELAXGATE1104). Returns (hooks_dir, hook_path, db_path)."""
    os.makedirs(os.path.join(tmp, "store"))
    os.symlink(os.path.dirname(HOOKS), os.path.join(tmp, "scripts"))
    hooks_dir = os.path.join(tmp, "scripts", "hooks")
    hook = os.path.join(hooks_dir, "ledger-live-drain.py")
    db = os.path.join(tmp, "store", "claudeclaw.db")
    return hooks_dir, hook, db


def load_ledger_lib(hooks_dir):
    """A fresh module object bound to THIS tmp install's hooks_dir, so its
    db_path() (derived from its own __file__) resolves to this tmp install,
    not whatever path a previously-loaded copy was bound to."""
    spec = importlib.util.spec_from_file_location("ledger_lib", os.path.join(hooks_dir, "ledger_lib.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def set_created_at(db_path, message_id, created_at):
    import sqlite3
    con = sqlite3.connect(db_path)
    con.execute("UPDATE conversation_log SET created_at=? WHERE message_id=?",
                (created_at, message_id))
    con.commit()
    con.close()


print("ledger-live-drain: busy-drop does not consume the marker (single question)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    ledger_lib.log_inbound("tester", "100", "1", "message A, unanswered", "ts-A")
    set_created_at(db, "1", now - 200)  # past the 60s grace

    # Simulate 3 scheduler ticks where the session stays busy: the scheduler
    # calls ONLY the precheck (that is all it does before the busy-drop), the
    # real (non-precheck) script is never invoked because schedule-runner.ts
    # detects 'busy' BEFORE injecting any prompt.
    outs = [run_precheck(env, hook)[0] for _ in range(3)]
    check("every busy tick still says 'run it' (empty stdout), not SKIP",
          all(o == "" for o in outs))

print("ledger-live-drain: a newer answered message must not mask an older unanswered one")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    # Message A: old, still unanswered, past the grace window.
    ledger_lib.log_inbound("tester", "100", "1", "message A, old, unanswered", "ts-A")
    set_created_at(db, "1", now - 500)

    before = run_precheck(env, hook)[0]
    check("CONTROL: with only A pending, precheck says run it", before == "")

    # Message B arrives later (outside BURST_GAP_SECONDS of A, so each keeps
    # its own bounded window) and gets answered through some OTHER path (not
    # this drain) -- e.g. mikrob replies live to the newest message while A,
    # sent long before in the same busy window, is still unanswered.
    ledger_lib.log_inbound("tester", "100", "2", "message B, newer", "ts-B")
    set_created_at(db, "2", now - 150)
    ledger_lib.log_outbound("tester", "100", "reply to B only")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out'", (now - 100,))
    con.commit()
    con.close()

    after, rc = run_precheck(env, hook)
    check("exit 0", rc == 0)
    check("A is still unanswered -- precheck must still say run it, not SKIP",
          after == "")

    # The real (non-precheck) run must surface A, not silently report nothing.
    real_out, real_rc = run_real(env, hook)
    check("real run exits 0", real_rc == 0)
    check("real run surfaces message A (chat_id=100 message_id=1)",
          "chat_id=100" in real_out and "message_id=1" in real_out)
    check("real run does NOT surface message B instead",
          "message_id=2" not in real_out)

def _mid(out):
    """Extract message_id=<id> from a surfaced OPEN_QUESTION block, or None."""
    for part in out.split():
        if part.startswith("message_id="):
            return part.split("=", 1)[1]
    return None


print("ledger-live-drain: S2 (burst closed by one reply, then a new unanswered C) -- C must surface")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    # A and B are inside BURST_GAP_SECONDS of each other (card fbeea522
    # Cybersec GO 40961 C-2): a single reply after the whole burst now
    # correctly closes BOTH, not just the latest -- so tick1 surfaces
    # NOTHING (0 stale), the behavior cybersec2's burst-gap fix exists for.
    ledger_lib.log_inbound("tester", "100", "1", "A", "ts-A")
    set_created_at(db, "1", now - 1000)
    ledger_lib.log_inbound("tester", "100", "2", "B", "ts-B")
    set_created_at(db, "2", now - 950)
    ledger_lib.log_outbound("tester", "100", "one reply after both landed")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 900, "one reply after both landed"))
    con.commit()
    con.close()

    r1 = _mid(run_real(env, hook)[0])
    check("S2 tick1: the A+B burst is closed by the one reply, 0 stale", r1 is None)

    # C arrives much later, outside the burst gap from B -- an independent,
    # genuinely new and unanswered question.
    ledger_lib.log_inbound("tester", "100", "3", "C, new and unanswered", "ts-C")
    set_created_at(db, "3", now - 500)

    r2 = _mid(run_real(env, hook)[0])
    check("S2 tick2: surfaces C, a real new question outside the burst", r2 == "3")

print("ledger-live-drain: S3 (unanswered ack, then unanswered real question) -- both surface, none twice")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    ledger_lib.log_inbound("tester", "100", "1", "köszi 👍", "ts-ack")
    set_created_at(db, "1", now - 300)
    ledger_lib.log_inbound("tester", "100", "2", "és mikor jössz?", "ts-q")
    set_created_at(db, "2", now - 200)

    r1 = _mid(run_real(env, hook)[0])
    check("S3 tick1: surfaces the ack first (oldest, no content-based skip)", r1 == "1")

    r2 = _mid(run_real(env, hook)[0])
    check("S3 tick2: the real question surfaces next, not masked by the stuck ack", r2 == "2")

print("ledger-live-drain: S5 (C answered, then D, then E arrive) -- D and E both eventually surface")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    import sqlite3

    ledger_lib.log_inbound("tester", "100", "1", "A", "ts-A")
    set_created_at(db, "1", now - 500)
    ledger_lib.log_inbound("tester", "100", "2", "B", "ts-B")
    set_created_at(db, "2", now - 450)
    ledger_lib.log_outbound("tester", "100", "reply1")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 400, "reply1"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])  # surfaces A (stuck row), same shape as S2

    ledger_lib.log_inbound("tester", "100", "3", "C", "ts-C")
    set_created_at(db, "3", now - 350)
    ledger_lib.log_outbound("tester", "100", "reply2")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 300, "reply2"))
    con.commit()
    con.close()
    r2 = _mid(run_real(env, hook)[0])  # C now answered by reply2; nothing new yet

    ledger_lib.log_inbound("tester", "100", "4", "D", "ts-D")
    set_created_at(db, "4", now - 250)
    r3 = _mid(run_real(env, hook)[0])
    check("S5: D surfaces", r3 == "4")

    ledger_lib.log_inbound("tester", "100", "5", "E", "ts-E")
    set_created_at(db, "5", now - 200)
    r4 = _mid(run_real(env, hook)[0])
    check("S5: E surfaces too (not stuck after D)", r4 == "5")

print("ledger-live-drain: no message_id is ever surfaced twice across a run of ticks")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    for i in range(1, 6):
        ledger_lib.log_inbound("tester", "100", str(i), f"message {i}", f"ts-{i}")
        set_created_at(db, str(i), now - (500 - i * 10))

    surfaced = [_mid(run_real(env, hook)[0]) for _ in range(8)]
    seen = [s for s in surfaced if s is not None]
    check("at most once per id across 8 ticks", len(seen) == len(set(seen)))
    check("every message surfaced exactly once (none left behind, none stuck)",
          set(seen) == {"1", "2", "3", "4", "5"})

print("ledger-live-drain: a K=5 cluster closed by one later reply, all OLDER than the age cap, surfaces 0 stale rows")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    AGE_CAP = 6 * 3600

    # 5 messages, all well past the age cap, closed by one later reply --
    # cybersec2's measured shape: this used to surface K-1=4 stale rows.
    for i in range(1, 6):
        ledger_lib.log_inbound("tester", "100", str(i), f"old message {i}", f"ts-{i}")
        set_created_at(db, str(i), now - AGE_CAP - 3600 + i * 60)
    ledger_lib.log_outbound("tester", "100", "one old reply")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out'",
                (now - AGE_CAP - 1000,))
    con.commit()
    con.close()

    surfaced = [_mid(run_real(env, hook)[0]) for _ in range(6)]
    stale = [s for s in surfaced if s is not None]
    check("K=5 old cluster closed by one reply: 0 stale rows surfaced", stale == [])

print("ledger-live-drain: a FRESH K=5 burst (well under the age cap) closed by one reply surfaces 0 stale rows")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    base = now - 600  # 10 min ago: well past GRACE, nowhere near the 6h age cap

    # 5 messages fired 30s apart (all inside BURST_GAP_SECONDS=300 of each
    # other), one reply right after the last one -- the ordinary way an
    # owner's quick burst of texts gets answered.
    for i in range(5):
        ledger_lib.log_inbound("tester", "100", str(i + 1), f"burst {i + 1}", f"ts-{i + 1}")
        set_created_at(db, str(i + 1), base + i * 30)
    ledger_lib.log_outbound("tester", "100", "one reply right after the burst")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out'", (base + 150,))
    con.commit()
    con.close()

    surfaced = [_mid(run_real(env, hook)[0]) for _ in range(6)]
    stale = [s for s in surfaced if s is not None]
    check("fresh K=5 burst closed by one reply: 0 stale rows surfaced", stale == [])

print("ledger-live-drain: a lone old NEVER-answered message stays capped even WITH a pre-existing (legacy) statefile -- pins the cap at the call site")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    AGE_CAP = 6 * 3600

    # A pre-existing statefile (as a live agent that has run before this fix
    # would already have) means the first-run seed never fires -- the age
    # cap at the oldest_open_question_with_age() call site is the ONLY thing
    # that can still protect this agent (card fbeea522 Cybersec GO 40961 L-3:
    # without passing max_age_seconds through, this case stays stale). NO
    # outbound exists at all, so (unlike the burst tests above) nothing but
    # the cap itself can keep this from surfacing -- burst-merging has
    # nothing to answer it WITH. The statefile sits beside the DB (store/),
    # per _statefile()'s own path (dirname of ledger_lib.db_path()).
    statefile = os.path.join(os.path.dirname(db), ".ledger-drain-tester")
    with open(statefile, "w") as f:
        f.write("999\n")  # an unrelated, already-surfaced id from a prior run

    ledger_lib.log_inbound("tester", "100", "1", "old, never answered", "ts-1")
    set_created_at(db, "1", now - AGE_CAP - 3600)

    surfaced = [_mid(run_real(env, hook)[0]) for _ in range(3)]
    stale = [s for s in surfaced if s is not None]
    check("lone old unanswered message with a pre-existing statefile: still capped (never surfaces)",
          stale == [])

print("ledger-live-drain: first run (no statefile yet) with pre-existing old open rows replays 0 messages")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    AGE_CAP = 6 * 3600

    # Simulate a pre-existing backlog from BEFORE this fix shipped: old,
    # never-answered messages already sitting in the ledger, no statefile.
    for i in range(1, 4):
        ledger_lib.log_inbound("tester", "100", str(i), f"pre-existing {i}", f"ts-{i}")
        set_created_at(db, str(i), now - AGE_CAP - 7200 + i * 60)

    statefile_before = os.path.join(os.path.dirname(db), ".ledger-drain-tester")
    check("CONTROL: no statefile exists yet (this really is the first run)",
          not os.path.exists(statefile_before))

    out1, rc1 = run_real(env, hook)
    check("first run exits 0", rc1 == 0)
    check("first run: 0 of the pre-existing backlog replays", _mid(out1) is None)
    check("first run creates the statefile (seeded)", os.path.exists(statefile_before))

    out2, _ = run_real(env, hook)
    check("second run: still nothing (seed persists, not re-evaluated every tick)",
          _mid(out2) is None)

    # A brand-new message arriving AFTER the deploy moment must still surface
    # normally -- the seed must not swallow genuinely new traffic.
    ledger_lib.log_inbound("tester", "100", "4", "brand new after deploy", "ts-4")
    set_created_at(db, "4", now - 200)
    out3 = _mid(run_real(env, hook)[0])
    check("a genuinely new message after the seed still surfaces", out3 == "4")

print("ledger-live-drain: an unreadable ledger on a first run (no statefile) exits 0 silently, not a traceback")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    # A corrupt (non-sqlite) file at the DB path, and no statefile yet --
    # the exact combination that drives _seed_first_run() to touch the
    # ledger before the existing try around oldest_open_question_with_age()
    # (card fbeea522 Cybersec GO 40961 L-4).
    with open(db, "w") as f:
        f.write("not a sqlite database")

    out, rc = run_real(env, hook)
    check("exits 0", rc == 0)
    check("prints nothing (silent, no traceback on stdout)", out == "")

    out_pc, rc_pc = run_precheck(env, hook)
    check("precheck also exits 0 on the same corrupt ledger", rc_pc == 0)
    check("precheck prints SKIP, not a traceback", out_pc == "SKIP")

print("ledger-live-drain: L-5 BURST_GAP_SECONDS boundary -- exactly 300s merges, 301s does not (card d0b3f234)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    # A and B exactly BURST_GAP_SECONDS (300s) apart -- inclusive boundary,
    # so they are ONE burst: a reply after B closes both.
    ledger_lib.log_inbound("tester", "100", "1", "A", "ts-A")
    set_created_at(db, "1", now - 1000)
    ledger_lib.log_inbound("tester", "100", "2", "B", "ts-B")
    set_created_at(db, "2", now - (1000 - ledger_lib.BURST_GAP_SECONDS))
    ledger_lib.log_outbound("tester", "100", "reply after B")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 600, "reply after B"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])
    check("exactly 300s apart: one burst, 0 stale surfaced", r1 is None)

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())

    # A and B exactly BURST_GAP_SECONDS + 1 (301s) apart -- just OUTSIDE the
    # gap, so they are two independent questions: a reply after B must NOT
    # close A.
    ledger_lib.log_inbound("tester", "100", "1", "A", "ts-A")
    set_created_at(db, "1", now - 1000)
    ledger_lib.log_inbound("tester", "100", "2", "B", "ts-B")
    set_created_at(db, "2", now - (1000 - (ledger_lib.BURST_GAP_SECONDS + 1)))
    ledger_lib.log_outbound("tester", "100", "reply after B")
    import sqlite3
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 600, "reply after B"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])
    check("301s apart: two bursts, A still surfaces (not closed by B's reply)", r1 == "1")

print("ledger-live-drain: R-1 burst total-span cap -- a long chain of close-together messages must not "
      "collapse into one unbounded burst (Cybersec GO 40984 on fbeea522, card d0b3f234)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    import sqlite3

    # 25 messages, each 280s after the previous (inside BURST_GAP_SECONDS=300
    # of its immediate neighbour), spanning a 2-hour chain (24 * 280s = 6720s
    # ~= 1h52m). One reply arrives after the LAST message only. Without a
    # span cap, the whole chain is one burst and the reply closes all 25 --
    # the exact noise R-1 reports (0 surfaced instead of the early messages
    # getting their own answer).
    N = 25
    GAP = 280
    START = now - (N - 1) * GAP - 300
    for i in range(1, N + 1):
        ledger_lib.log_inbound("tester", "100", str(i), f"msg {i}", f"ts-{i}")
        set_created_at(db, str(i), START + (i - 1) * GAP)
    ledger_lib.log_outbound("tester", "100", "one reply after the whole chain")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (START + (N - 1) * GAP + 60, "one reply after the whole chain"))
    con.commit()
    con.close()

    surfaced = []
    for _ in range(N + 2):
        mid = _mid(run_real(env, hook)[0])
        if mid is None:
            break
        surfaced.append(mid)
    check("R-1: the span-capped chain surfaces more than just the masked-to-0 result "
          "(early messages are not all swallowed by the one late reply)",
          len(surfaced) > 0)
    check("R-1: the FIRST (oldest) message in the chain is among the surfaced ones",
          "1" in surfaced)

print("ledger-live-drain: R-1 span-cap boundary -- a fresh burst entirely inside the cap still "
      "collapses to 0 stale (additive, not a regression on the existing burst-gap fix)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    import sqlite3

    # 5 messages 30s apart (150s total span, well inside any reasonable
    # span cap), one reply after the last -- must still fully collapse, same
    # as the pre-R-1 "fresh K=5 burst" behaviour.
    for i in range(1, 6):
        ledger_lib.log_inbound("tester", "100", str(i), f"msg {i}", f"ts-{i}")
        set_created_at(db, str(i), now - 600 + (i - 1) * 30)
    ledger_lib.log_outbound("tester", "100", "reply after all 5")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (now - 600 + 5 * 30 + 10, "reply after all 5"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])
    check("a short burst well inside the span cap still surfaces 0 stale", r1 is None)

print("ledger-live-drain: R-1 span-cap boundary -- exactly BURST_SPAN_CAP_SECONDS still merges, "
      "+1 does not (pins the <= at the cap itself, not just the per-gap <=)")

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    import sqlite3

    # 7 points, 100s steps (well under BURST_GAP_SECONDS=300 each), total
    # span from the first to the last = exactly BURST_SPAN_CAP_SECONDS
    # (600s) -- isolates the SPAN cap's own boundary from the per-gap one.
    cap = ledger_lib.BURST_SPAN_CAP_SECONDS
    step = cap // 6
    assert step * 6 == cap and step <= ledger_lib.BURST_GAP_SECONDS
    base = now - 2000
    for i in range(7):
        ledger_lib.log_inbound("tester", "100", str(i + 1), f"msg {i + 1}", f"ts-{i}")
        set_created_at(db, str(i + 1), base + i * step)
    ledger_lib.log_outbound("tester", "100", "reply after all 7")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (base + 6 * step + 10, "reply after all 7"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])
    check("span exactly at the cap (600s, each step 100s): still one burst, 0 stale", r1 is None)

with tempfile.TemporaryDirectory() as tmp:
    env = env_for()
    hooks_dir, hook, db = tmp_install(tmp)
    ledger_lib = load_ledger_lib(hooks_dir)
    now = int(time.time())
    import sqlite3

    # Same shape, but the LAST step is step+1 instead of step -- total span
    # is now cap+1 (601s), each individual gap still well under
    # BURST_GAP_SECONDS. The span cap must now split the chain: the first
    # message falls outside the sub-burst that reaches the final reply, and
    # must surface on its own.
    cap = ledger_lib.BURST_SPAN_CAP_SECONDS
    step = cap // 6
    base = now - 2000
    for i in range(6):
        ledger_lib.log_inbound("tester", "100", str(i + 1), f"msg {i + 1}", f"ts-{i}")
        set_created_at(db, str(i + 1), base + i * step)
    ledger_lib.log_inbound("tester", "100", "7", "msg 7", "ts-6")
    set_created_at(db, "7", base + 5 * step + (step + 1))
    ledger_lib.log_outbound("tester", "100", "reply after all 7")
    con = sqlite3.connect(db)
    con.execute("UPDATE conversation_log SET created_at=? WHERE direction='out' AND text=?",
                (base + 5 * step + (step + 1) + 10, "reply after all 7"))
    con.commit()
    con.close()
    r1 = _mid(run_real(env, hook)[0])
    check("span one second over the cap (601s): the first message splits off, surfaces separately",
          r1 == "1")

if failed:
    print(f"FAIL: {len(failed)} check(s): {failed}", file=sys.stderr)
    sys.exit(1)
print("ALL PASS")
