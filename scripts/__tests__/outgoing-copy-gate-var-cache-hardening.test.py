#!/usr/bin/env python3
"""Card 789bd586 fix round (MikroB decision 41024, on CYBERSEC NO-GO 41020/41021 of the
first var-cache REVIEW 41018). Pins the five fixes ordered in that decision:

F-1: a cached value for NAME must never answer for a command that reassigns NAME itself,
     in ANY form (not only the literal `_IA_ASSIGN` can parse) -- a `D=$(...)` or `read D`
     in the LATER command must not be silently answered by an EARLIER call's stale D.
F-2: the cache must never hold a secret-looking name or a non-path value, and the cache
     dir/file must have explicit, umask-independent modes.
F-5: no session_id means no record AND no read -- never a shared "nosession" bucket.
F-4 (partial, log-visible half): an internal-error FAIL line names tool_name,
     hook_event_name and a session-id HASH, so the origin is readable from the log alone.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")

BASH = "Bash"
CLEAN_BODY = '{"content":"Szia! Koszonom szepen a munkat."}'
HOMOGLYPH_BODY = '{"content":"Szia! kоszonom szepen a munkat."}'  # Cyrillic 'o'

failed = []


def check(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}{'' if cond else ': ' + str(detail)}")
    if not cond:
        failed.append(name)


def run(payload, cache_dir, extra_env=None, cwd=None):
    env = dict(os.environ, OUTGOING_COPY_GATE_VAR_CACHE_DIR=cache_dir)
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, GATE], input=json.dumps(payload).encode(),
        capture_output=True, env=env, cwd=cwd,
    )
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


def bash_payload(session_id, command):
    p = {"tool_name": BASH, "tool_input": {"command": command}}
    if session_id is not None:
        p["session_id"] = session_id
    return p


# ---------------------------------------------------------------------------
# F-1: a later command that reassigns the cached name, in a shape _IA_ASSIGN
# cannot parse, must NOT be answered from the stale cache.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    scratch_old = os.path.join(root, "old")
    scratch_new = os.path.join(root, "new")
    os.makedirs(scratch_old)
    os.makedirs(scratch_new)
    with open(os.path.join(scratch_old, "m.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)
    with open(os.path.join(scratch_new, "m.json"), "w", encoding="utf-8") as fh:
        fh.write(HOMOGLYPH_BODY)

    rc1, _, _ = run(bash_payload("sess-f1", f'D={scratch_old}; mkdir -p "$D"'), cache_dir)
    check("F-1 setup: call 1 caches D=<old clean dir>", rc1 == 0, f"exit={rc1}")

    # Call 2, same session: D is reassigned via `$(...)`, a shape _IA_ASSIGN cannot
    # parse as a literal. The cache must be IGNORED for D here -- not answered from
    # the stale (clean) value -- so the real (homoglyph) body is either inspected
    # (BLOCK) or at worst falls back to the old "unresolvable, said so" warning.
    # Silently resolving to the STALE clean dir (exit 0, no warning) is the exact
    # false-clean CYBERSEC/CYBERSEC2 found and is what this pins against.
    cmd2 = f'D=$(echo {scratch_new}); curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json'
    rc2, out2, err2 = run(bash_payload("sess-f1", cmd2), cache_dir)
    check("F-1: `D=$(...)` reassignment is never silently answered by the stale cache",
          rc2 == 2 or "NEM vizsgalhato" in out2 or "NEM vizsgalhato" in err2,
          f"exit={rc2} out={out2!r} err={err2!r}")

    # Same probe with `read D` instead of a substitution.
    cmd3 = f'echo {scratch_new} | read D; curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json'
    rc3, out3, err3 = run(bash_payload("sess-f1", cmd3), cache_dir)
    check("F-1: `read D` reassignment is never silently answered by the stale cache",
          rc3 == 2 or "NEM vizsgalhato" in out3 or "NEM vizsgalhato" in err3,
          f"exit={rc3} out={out3!r} err={err3!r}")

    # Control: a LITERAL same-command reassignment must still win outright (this is
    # the pre-existing, already-tested behaviour -- must not regress).
    cmd4 = f'D={scratch_new}; curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json'
    rc4, out4, err4 = run(bash_payload("sess-f1", cmd4), cache_dir)
    check("F-1 control: a literal same-command reassignment still resolves and BLOCKs",
          rc4 == 2, f"exit={rc4} out={out4!r} err={err4!r}")

    # Control: an unrelated variable name in the same command must not trip the guard.
    rc5, _, _ = run(bash_payload("sess-f1", 'OTHER=1; mkdir -p "$D"'), cache_dir)
    check("F-1 control: mentioning an unrelated name does not block the real command",
          rc5 == 0, f"exit={rc5}")

# ---------------------------------------------------------------------------
# F-2: secret-looking names and non-path values are never written to disk;
# the cache dir/file get explicit, umask-independent modes.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(
        "sess-f2", 'API_TOKEN=sk-synthetic-0000000000; D=/tmp/scratch; mkdir -p "$D"'), cache_dir)
    check("F-2 setup: a call with a TOKEN= literal plus a real path assignment runs clean",
          rc == 0, f"exit={rc}")

    cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
    check("F-2: exactly one cache file was written", len(cache_files) == 1, cache_files)
    if cache_files:
        fp = os.path.join(cache_dir, cache_files[0])
        with open(fp, encoding="utf-8") as fh:
            raw = fh.read()
            data = json.loads(raw)
        check("F-2: the TOKEN value is never persisted, anywhere in the file",
              "sk-synthetic-0000000000" not in raw, raw)
        check("F-2: the API_TOKEN key is not present at all", "API_TOKEN" not in data, data)
        check("F-2: the path-like D assignment IS still cached", data.get("D") == "/tmp/scratch", data)
        dir_mode = oct(os.stat(cache_dir).st_mode & 0o777)
        file_mode = oct(os.stat(fp).st_mode & 0o777)
        check("F-2: cache dir mode is 0700", dir_mode == "0o700", dir_mode)
        check("F-2: cache file mode is 0600", file_mode == "0o600", file_mode)

    # A non-path-like plain value (no secret-sounding name) is also not cached --
    # the cache is for @$VAR/file PATHS, nothing else needs to survive here.
    with tempfile.TemporaryDirectory() as root2:
        cache_dir2 = os.path.join(root2, "cache")
        run(bash_payload("sess-f2b", 'MODE=production'), cache_dir2)
        files2 = [f for f in os.listdir(cache_dir2) if f.endswith(".json")] if os.path.isdir(cache_dir2) else []
        if files2:
            with open(os.path.join(cache_dir2, files2[0]), encoding="utf-8") as fh:
                data2 = json.load(fh)
            check("F-2: a non-path-like value (MODE=production) is not cached", "MODE" not in data2, data2)
        else:
            check("F-2: a non-path-like-only call writes no cache file at all", True)

    # TTL cleanup on write: an old file (for a DIFFERENT session) must be purged
    # when a new write happens, not just left to rot in /tmp.
    with tempfile.TemporaryDirectory() as root3:
        cache_dir3 = os.path.join(root3, "cache")
        os.makedirs(cache_dir3)
        stale_key = hashlib.sha256(b"sess-stale").hexdigest()[:32]
        stale_path = os.path.join(cache_dir3, f"{stale_key}.json")
        with open(stale_path, "w", encoding="utf-8") as fh:
            json.dump({"D": "/tmp/x", "_ts": time.time()}, fh)
        old_time = time.time() - 3600
        os.utime(stale_path, (old_time, old_time))
        run(bash_payload("sess-fresh", 'E=/tmp/fresh; mkdir -p "$E"'), cache_dir3,
            extra_env={"OUTGOING_COPY_GATE_VAR_CACHE_TTL_S": "60"})
        check("F-2: a stale file (older than the TTL) is purged on the next write",
              not os.path.exists(stale_path), os.listdir(cache_dir3))

# ---------------------------------------------------------------------------
# F-5: no session_id -> no record, no read. No shared "nosession" bucket.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(None, 'D=/tmp/x; mkdir -p "$D"'), cache_dir)
    check("F-5 setup: a call with NO session_id at all runs clean (no crash)", rc == 0, f"exit={rc}")
    check("F-5: no cache file is created when session_id is absent",
          not os.path.isdir(cache_dir) or not os.listdir(cache_dir),
          os.listdir(cache_dir) if os.path.isdir(cache_dir) else None)

    # Even if some OTHER write created the cache dir, an empty-string session_id
    # must not read back anything (no fallback bucket to collide into). Point the
    # planted bucket at a REAL, CLEAN, readable file: if the bucket were read, the
    # call would resolve $D and pass clean (no warning at all) -- a much stronger
    # discriminator than an ENOENT, which would look "unreadable" either way.
    os.makedirs(cache_dir, exist_ok=True)
    planted_dir = os.path.join(root, "planted")
    os.makedirs(planted_dir, exist_ok=True)
    with open(os.path.join(planted_dir, "m.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)
    nosession_key = hashlib.sha256(b"nosession").hexdigest()[:32]
    with open(os.path.join(cache_dir, f"{nosession_key}.json"), "w", encoding="utf-8") as fh:
        json.dump({"D": planted_dir, "_ts": time.time()}, fh)
    rc2, out2, err2 = run({"tool_name": BASH, "tool_input": {
        "command": "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json"}},
        cache_dir)
    check("F-5: a planted 'nosession' bucket file is never read back for an id-less call",
          "NEM vizsgalhato" in out2, f"out={out2!r} err={err2!r}")

# ---------------------------------------------------------------------------
# F-4 (log-visible half): an internal-error FAIL line carries tool_name,
# hook_event_name and a session-id hash, not just the exception text.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    rules_path = os.path.join(root, "rules.json")
    log_path = os.path.join(root, "outgoing-copy-gate.log")
    with open(rules_path, "w", encoding="utf-8") as fh:
        json.dump({"bad_name_patterns": []}, fh)
    payload = {
        "tool_name": "mcp__plugin_telegram_telegram__reply",
        "hook_event_name": "PreToolUse",
        "session_id": "sess-f4-abcdef",
        "tool_input": 12345,
    }
    env = dict(os.environ, OUTGOING_COPY_GATE_RULES=rules_path)
    proc = subprocess.run([sys.executable, GATE], input=json.dumps(payload).encode(),
                          capture_output=True, env=env)
    log_text = ""
    if os.path.exists(log_path):
        with open(log_path, encoding="utf-8") as fh:
            log_text = fh.read()
    combined = proc.stderr.decode() + log_text
    check("F-4: the FAIL line names the real tool_name",
          "mcp__plugin_telegram_telegram__reply" in combined, combined)
    check("F-4: the FAIL line names the hook_event_name", "PreToolUse" in combined, combined)
    session_hash = hashlib.sha256(b"sess-f4-abcdef").hexdigest()[:12]
    check("F-4: the FAIL line carries a session-id HASH, not the raw id",
          session_hash in combined and "sess-f4-abcdef" not in combined, combined)

# ---------------------------------------------------------------------------
# N-1 (cybered NO-GO 41025, cybersec 41021 F-1): a non-dict cache file (planted,
# corrupted, or from a future format) must never crash the hook. Before the fix,
# data.pop("_ts", 0) on a list/str/int raised an uncaught TypeError/AttributeError,
# fail-closing an ORDINARY Bash call that never even mentions the cached name --
# a cross-session DoS against the victim's every Bash call.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    os.makedirs(cache_dir)
    for shape, bad_value in (("list", []), ("string", "x"), ("int", 5), ("bool", True)):
        key = hashlib.sha256(f"sess-n1-{shape}".encode()).hexdigest()[:32]
        with open(os.path.join(cache_dir, f"{key}.json"), "w", encoding="utf-8") as fh:
            json.dump(bad_value, fh)
        rc, out, err = run(bash_payload(f"sess-n1-{shape}", "echo hi"), cache_dir)
        check(f"N-1: a non-dict ({shape}) cache file never crashes an unrelated Bash call",
              rc == 0, f"exit={rc} out={out!r} err={err!r}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate var-cache hardening tests passed.")
