#!/usr/bin/env python3
"""Card 789bd586 LAST fix round (MikroB decision 41288, on CYBERSEC NO-GO 41286 and QA
FAIL 41290 against Gate-SHA d734b9c10). Pins the five items of that decision:

1. F-2: the old reassignment guard (_cmd_reassigns_name) was an ALLOW-LIST of known
   shapes (D=$(...), read D, declare/typeset/local D, for D in, ${D:=}). CYBERSEC found
   8 MORE shapes that still answered SILENTLY from a stale cache: printf -v D,
   mapfile/readarray D, D+=, D[0]=, getopts ... D, select D in, eval, source/the dot
   builtin. This file pins that the replacement (_name_cache_disqualified, an
   INVERSION -- "no mention of NAME anywhere but one plain assignment" instead of a
   shape list) closes every one of them, not just the five originally named.
2. F-1: the non-dict-cache-file crash fix (N-1, previous round) only guarded the READ
   side (_cached_session_vars). QA FAIL 41290 found the RECORD side
   (_record_session_vars) still crashed on a planted non-dict file, for any command
   that assigns a path-like literal. Pinned here on the record side specifically.
3. F-4: a credential embedded as URL userinfo in an otherwise path-shaped value (e.g.
   "//user:hunter2@db/x") is never persisted, even under an innocent-looking name.
4. F-4: the secret-name filter (M2), the 0700/0600 modes (M6/M7) and the read-side TTL
   check (M9) must be pinned independent of the invoking shell's own umask -- the
   previous round's pins for M6/M7 only killed those mutants under umask 022 (CYBERSEC
   41286 F-4), because the real umask of the test process happened to be 077. Here the
   child's umask is forced explicitly via preexec_fn so the pin holds regardless of
   what umask this suite itself runs under.
5. F-5: covered separately by the DECISIONS.md tail-append guard (store/
   decisions-tail-append-guard.sh) and the merge onto the current origin/develop --
   not a hook-behaviour pin, not repeated here.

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


def run(payload, cache_dir, extra_env=None, umask=None):
    env = dict(os.environ, OUTGOING_COPY_GATE_VAR_CACHE_DIR=cache_dir)
    if extra_env:
        env.update(extra_env)
    preexec = (lambda: os.umask(umask)) if umask is not None else None
    proc = subprocess.run(
        [sys.executable, GATE], input=json.dumps(payload).encode(),
        capture_output=True, env=env, preexec_fn=preexec,
    )
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


def bash_payload(session_id, command):
    p = {"tool_name": BASH, "tool_input": {"command": command}}
    if session_id is not None:
        p["session_id"] = session_id
    return p


# ---------------------------------------------------------------------------
# F-2 (item 1): shapes CYBERSEC found silently answered by the OLD allow-list
# guard, now closed by the inversion-based check. Same probe pattern as the
# previous round's F-1 cases: cache D from a CLEAN dir, then a later command
# in the SAME session reassigns D (in one of these shapes) to a dir holding a
# HOMOGLYPH body. A silent pass (exit 0, no warning) would be the false-clean;
# the cache must instead be skipped (exit 2, or the loud "unresolvable"
# warning) for every one of these.
# ---------------------------------------------------------------------------
REASSIGN_SHAPES = [
    ("printf -v", 'printf -v D "%s" {new}'),
    ("mapfile", 'mapfile -t D <<< "{new}"'),
    ("+=", 'D+=""'),
    ("index-assign", 'D[0]=x'),
    ("getopts", 'getopts "d:" D -d {new}'),
    ("select", 'select D in {new}; do break; done'),
]
for label, shape_tmpl in REASSIGN_SHAPES:
    with tempfile.TemporaryDirectory() as root:
        cache_dir = os.path.join(root, "cache")
        old_dir = os.path.join(root, "old")
        new_dir = os.path.join(root, "new")
        os.makedirs(old_dir)
        os.makedirs(new_dir)
        with open(os.path.join(old_dir, "m.json"), "w", encoding="utf-8") as fh:
            fh.write(CLEAN_BODY)
        with open(os.path.join(new_dir, "m.json"), "w", encoding="utf-8") as fh:
            fh.write(HOMOGLYPH_BODY)

        rc1, _, _ = run(bash_payload(f"sess-{label}", f'D={old_dir}; mkdir -p "$D"'), cache_dir)
        check(f"F-2 [{label}] setup: call 1 caches D=<clean dir>", rc1 == 0, f"exit={rc1}")

        shape = shape_tmpl.format(new=new_dir)
        cmd = f'{shape}; curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json'
        rc2, out2, err2 = run(bash_payload(f"sess-{label}", cmd), cache_dir)
        check(f"F-2 [{label}]: reassignment is never silently answered by the stale cache",
              rc2 == 2 or "NEM vizsgalhato" in out2 or "NEM vizsgalhato" in err2,
              f"exit={rc2} out={out2!r} err={err2!r}")

# eval / source / the dot builtin: these can rewrite ANY variable without textually
# naming it, so they disqualify the cache for the WHOLE command, not just for D.
for label, shape in [
    ("eval", 'X="D=' + "/tmp/zz" + '"; eval "$X"'),
    ("source", "source /tmp/does-not-exist.sh"),
    ("dot-builtin", ". /tmp/does-not-exist.sh"),
]:
    with tempfile.TemporaryDirectory() as root:
        cache_dir = os.path.join(root, "cache")
        old_dir = os.path.join(root, "old")
        os.makedirs(old_dir)
        with open(os.path.join(old_dir, "m.json"), "w", encoding="utf-8") as fh:
            fh.write(CLEAN_BODY)
        run(bash_payload(f"sess-{label}", f'D={old_dir}; mkdir -p "$D"'), cache_dir)
        cmd = f'{shape}; curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json'
        rc, out, err = run(bash_payload(f"sess-{label}", cmd), cache_dir)
        check(f"F-2 [{label}]: an unsafe construct anywhere disqualifies the cache entirely",
              rc == 2 or "NEM vizsgalhato" in out or "NEM vizsgalhato" in err,
              f"exit={rc} out={out!r} err={err!r}")

# Control: the common cross-call case (NO mention of D at all in the later command
# besides the $D read) must still resolve from the cache -- the inversion must not
# over-block the everyday pattern the whole cache exists for.
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    clean_dir = os.path.join(root, "clean")
    os.makedirs(clean_dir)
    with open(os.path.join(clean_dir, "m.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)
    run(bash_payload("sess-control", f'D={clean_dir}; mkdir -p "$D"'), cache_dir)
    rc, out, err = run(bash_payload(
        "sess-control", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json"),
        cache_dir)
    check("F-2 control: the everyday cross-call case (no reassignment at all) still resolves via cache",
          rc == 0 and "NEM vizsgalhato" not in out and "NEM vizsgalhato" not in err,
          f"exit={rc} out={out!r} err={err!r}")

# ---------------------------------------------------------------------------
# F-1 (item 2): the record side must not crash on a planted non-dict cache
# file either -- QA FAIL 41290's finding against Gate-SHA d734b9c10.
# ---------------------------------------------------------------------------
for shape, bad_value in (("list", []), ("string", "x"), ("int", 5), ("null", None), ("bool", True)):
    with tempfile.TemporaryDirectory() as root:
        cache_dir = os.path.join(root, "cache")
        os.makedirs(cache_dir)
        key = hashlib.sha256(f"sess-rec-{shape}".encode()).hexdigest()[:32]
        with open(os.path.join(cache_dir, f"{key}.json"), "w", encoding="utf-8") as fh:
            json.dump(bad_value, fh)
        # a PLAIN literal path assignment -- exactly the shape _record_session_vars
        # tries to persist, which is what reaches existing.update(found) on the
        # read-back (corrupt) dict.
        rc, out, err = run(bash_payload(f"sess-rec-{shape}", 'D=/tmp/x; echo hi'), cache_dir)
        check(f"F-1 record-side: a non-dict ({shape}) cache file never crashes a path-assigning call",
              rc == 0, f"exit={rc} out={out!r} err={err!r}")

# ---------------------------------------------------------------------------
# F-4 (item 3): a credential embedded as URL userinfo in a path-shaped value
# is never persisted, even under a name that isn't KEY/TOKEN/SECRET/PASS/AUTH.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(
        "sess-f4cred", 'DBU=//user:hunter2@db/x; D=/tmp/scratch; mkdir -p "$D"'), cache_dir)
    check("F-4 setup: a call with a credential-shaped DSN plus a real path assignment runs clean",
          rc == 0, f"exit={rc}")
    cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
    if cache_files:
        fp = os.path.join(cache_dir, cache_files[0])
        with open(fp, encoding="utf-8") as fh:
            raw = fh.read()
            data = json.loads(raw)
        check("F-4: the credential value is never persisted, anywhere in the file",
              "hunter2" not in raw, raw)
        check("F-4: the DBU key is not present at all (name alone didn't look secret)",
              "DBU" not in data, data)
        check("F-4: the unrelated path-like D assignment IS still cached", data.get("D") == "/tmp/scratch", data)
    else:
        check("F-4: a cache file was written at all (D should have been cached)", False, "no cache file")

# ---------------------------------------------------------------------------
# F-4 delta re-gate (QA FAIL 41831): the "//" prefix requirement missed a
# single-slash DSN variant with the byte-identical credential.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(
        "sess-f4cred-singleslash", 'DBU=/user:hunter2@db/x; D=/tmp/scratch; mkdir -p "$D"'), cache_dir)
    check("F-4 single-slash setup: a call with a credential-shaped single-slash DSN plus a real path assignment runs clean",
          rc == 0, f"exit={rc}")
    cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
    if cache_files:
        fp = os.path.join(cache_dir, cache_files[0])
        with open(fp, encoding="utf-8") as fh:
            raw = fh.read()
            data = json.loads(raw)
        check("F-4 single-slash: the credential value is never persisted, anywhere in the file",
              "hunter2" not in raw, raw)
        check("F-4 single-slash: the DBU key is not present at all", "DBU" not in data, data)
        check("F-4 single-slash: the unrelated path-like D assignment IS still cached", data.get("D") == "/tmp/scratch", data)
    else:
        check("F-4 single-slash: a cache file was written at all (D should have been cached)", False, "no cache file")

# ---------------------------------------------------------------------------
# F-4 delta re-gate, false-positive control (QA FAIL 41831's own ask): a
# path-like value with a literal ":" and no credential intent (a timestamp in
# a filename) must NOT be excluded by the widened regex, because it never
# has an "@" after the colon-containing run.
# ---------------------------------------------------------------------------
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(
        "sess-f4nocred", 'REPORT=/tmp/report-12:30:00.log; D=/tmp/scratch; mkdir -p "$D"'), cache_dir)
    check("F-4 control setup: a timestamp-in-path value plus a real path assignment runs clean",
          rc == 0, f"exit={rc}")
    cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
    if cache_files:
        fp = os.path.join(cache_dir, cache_files[0])
        with open(fp, encoding="utf-8") as fh:
            data = json.loads(fh.read())
        check("F-4 control: a colon-only path value with no credential intent IS still cached (no false positive)",
              data.get("REPORT") == "/tmp/report-12:30:00.log", data)
    else:
        check("F-4 control: a cache file was written at all", False, "no cache file")

# CYBERSEC's second concrete example: a secret-looking NAME ("CREDS") whose VALUE is
# path-like (starts with "/") but does not itself match the URL-userinfo shape above --
# caught only by widening the secret-NAME filter to include "CRED".
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    rc, _, _ = run(bash_payload(
        "sess-f4name", 'CREDS=/Ab3xYz9Q==; D=/tmp/scratch; mkdir -p "$D"'), cache_dir)
    check("F-4 name setup: a call with a CREDS= literal plus a real path assignment runs clean",
          rc == 0, f"exit={rc}")
    cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
    if cache_files:
        fp = os.path.join(cache_dir, cache_files[0])
        with open(fp, encoding="utf-8") as fh:
            raw = fh.read()
            data = json.loads(raw)
        check("F-4 name: the CREDS value is never persisted, anywhere in the file",
              "Ab3xYz9Q" not in raw, raw)
        check("F-4 name: the CREDS key is not present at all (secret-NAME filter, M2)",
              "CREDS" not in data, data)
    else:
        check("F-4 name: a cache file was written at all (D should have been cached)", False, "no cache file")

# ---------------------------------------------------------------------------
# F-4 (item 4): secret-name filter (M2), dir/file modes (M6/M7) and the
# read-side TTL (M9) pinned under an EXPLICIT umask, independent of whatever
# umask this test process itself inherited.
# ---------------------------------------------------------------------------
for umask_val in (0o022, 0o077):
    with tempfile.TemporaryDirectory() as root:
        cache_dir = os.path.join(root, "cache")
        rc, _, _ = run(bash_payload(
            "sess-modes", 'API_TOKEN=sk-synthetic-xyz; D=/tmp/scratch; mkdir -p "$D"'),
            cache_dir, umask=umask_val)
        check(f"F-4 modes (umask {oct(umask_val)}): the call runs clean", rc == 0, f"exit={rc}")
        cache_files = [f for f in os.listdir(cache_dir) if f.endswith(".json")] if os.path.isdir(cache_dir) else []
        if cache_files:
            fp = os.path.join(cache_dir, cache_files[0])
            dir_mode = oct(os.stat(cache_dir).st_mode & 0o777)
            file_mode = oct(os.stat(fp).st_mode & 0o777)
            check(f"F-4 modes (umask {oct(umask_val)}): cache dir mode is 0700 regardless of umask",
                  dir_mode == "0o700", dir_mode)
            check(f"F-4 modes (umask {oct(umask_val)}): cache file mode is 0600 regardless of umask",
                  file_mode == "0o600", file_mode)
            with open(fp, encoding="utf-8") as fh:
                data = json.load(fh)
            check(f"F-4 modes (umask {oct(umask_val)}): the secret-looking name is still filtered (M2)",
                  "API_TOKEN" not in data, data)
        else:
            check(f"F-4 modes (umask {oct(umask_val)}): a cache file was written", False, "no cache file")

# M9: the read-side TTL check must still reject an expired entry.
with tempfile.TemporaryDirectory() as root:
    cache_dir = os.path.join(root, "cache")
    os.makedirs(cache_dir)
    scratch = os.path.join(root, "scratch")
    os.makedirs(scratch)
    with open(os.path.join(scratch, "m.json"), "w", encoding="utf-8") as fh:
        fh.write(CLEAN_BODY)
    key = hashlib.sha256(b"sess-ttl").hexdigest()[:32]
    with open(os.path.join(cache_dir, f"{key}.json"), "w", encoding="utf-8") as fh:
        json.dump({"D": scratch, "_ts": time.time() - 3600}, fh)  # 1h old
    rc, out, err = run(bash_payload(
        "sess-ttl", "curl -s -X POST http://localhost:3420/api/messages --data-binary @$D/m.json"),
        cache_dir, extra_env={"OUTGOING_COPY_GATE_VAR_CACHE_TTL_S": "60"})
    check("M9: an expired cache entry (read-side TTL) is not used -- falls back to unresolvable",
          "NEM vizsgalhato" in out, f"exit={rc} out={out!r} err={err!r}")

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All outgoing-copy-gate var-cache LAST-round tests passed.")
