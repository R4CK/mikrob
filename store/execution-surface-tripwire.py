#!/usr/bin/env python3
"""execution-surface-tripwire.py -- sha256 tripwire over the fleet's own execution surface, with
an off-box anchor (card 08f024cd, RedHat 8eca67f0 mitigation #3).

WHY THIS EXISTS. 8eca67f0 measured that every agent runs under one shared UID: a hijacked agent
can write any other agent's hooks, any agent's settings.json, any skill, the built dist/, the
operational store/*.sh scripts, or a .git/hooks entry -- and nothing watches for that today. A
local-only check is not enough: the SAME attacker who can edit the protected files can also edit
a local "last known good" record to hide the edit. This closes that gap with the two-layer
pattern from the tamper-evident-worm-chain skill:
  1. SELF-VERIFY: --check rebuilds the manifest and compares it to the last recorded link. It
     NEVER advances the baseline itself -- only --rebaseline does that (see below), so a one-byte
     edit anywhere in the watched surface is a mismatch until something explicitly re-baselines.
     Both --check and --digest also WALK AND RECOMPUTE THE ENTIRE CHAIN (verify_chain), not just
     compare the tail's manifestHash -- round 1 claimed "detectable by re-walk" with no code that
     actually re-walked; CYBERSEC NO-GO 43516 F-2 caught that nothing ever verified an OLD link,
     so a hand-edited link with its own hash left intact would read as clean forever.
  2. EXTERNAL ANCHOR: --digest prints the chain head for a DAILY message that leaves the box
     (Telegram, via the existing scheduled-task path -- this script sends nothing itself). A
     same-UID attacker who rewrites the manifest, the chain file, AND the hashes to make all
     three agree locally still cannot un-send yesterday's already-delivered digest.

A TRUSTED REBASELINE MUST NOT SILENTLY ABSORB A PRIOR TAMPER (CYBERSEC NO-GO 43516 F-1). Before
round 2's fix, a hook edit --check had already flagged simply vanished from the record the moment
the next legitimate rebaseline ran -- the new baseline just became the new truth, with no trace of
what it had just overwritten. --rebaseline now computes what it is about to absorb and records it
on the new link as `drift` (part of the hashed content, so it cannot be scrubbed afterward either):
every changed path under a GIT-TRACKED surface (scripts/hooks/**, store/*.sh) that `git diff` does
NOT attribute to the commit range since the previous rebaseline is "unexplained" -- a real anomaly,
since a legitimate land/update always explains its own changes via its own commit range. Everything
else that changed (dist/, .git/hooks, settings.json, skill roots) is "unverified-other" or
"unverified-dist" (split so a dist/ rebuild's large file count can never crowd a higher-value
non-dist path out of the recorded/hashed string -- CYBERSEC 43521 R-2/HC-2: a single capped
"unverified" bucket let a legitimate dist rebuild of 30+ files push settings/skill/.git-hooks
paths out of the string entirely, with no trace left anywhere); none of those are git-tracked
(dist/ is build output; a diff can never explain them either way), so lumping them in with the
real signal would drown it in noise exactly the way F-5's dropped HEAD-MISMATCH flag did (see
below). --digest flags DRIFT-UNEXPLAINED whenever a link's drift field is non-empty on the
unexplained side, and DRIFT-UNVERIFIED-NONDIST whenever it names a non-dist unverified path.

THE DRIFT BASELINE ITSELF IS AUTHENTICATED AGAINST THE CHAIN (CYBERSEC 43521 R-1/HC-1). The file
`drift` is computed against (store/.execution-surface-last-manifest.json) is a plain, same-UID-
writable file, not part of the WORM chain -- a same-UID attacker could forge it to already equal
the tampered live state, making the diff empty and the drift computation report nothing at all
(probe PB: edit a hook, overwrite the last-manifest file with the post-edit manifest, then a
trusted rebaseline said "drift=none"). --rebaseline now trusts that file only when its OWN hash
equals the chain tail's manifestHash; when it does not, every git-tracked-prefix path counts as
unexplained regardless of what git diff says (fail toward suspicion, same stance as an unresolvable
git ref), and the link records "baseline-untrusted=1" even when the forged diff would otherwise
look empty. --digest flags DRIFT-BASELINE-UNTRUSTED whenever a link carries that marker.

WHO MAY ADVANCE THE BASELINE. --rebaseline is the only way the chain moves forward, and it is
called from exactly two places: inside marveen-land.sh's sync_live_install(), gated on that
function's own fast-forward actually having succeeded (NOT unconditionally after every push --
a push whose live install was dirty/diverged never touched the live tree, so rebaselining there
would be re-baselining a tree that did not move), and the end of a successful `update.sh` run
(card f1b3f2f0's sibling steps are the model: non-fatal, best-effort, appended after the fact).
Nothing else is trusted to call it. (MikroB correction, msg 29308: the first version of this
card wired the hook unconditionally after marveen-land.sh's push step, which only moves
origin/develop -- the live install's git tree and dist/ are what sync_live_install/
rebuild_live_install inside that same script actually advance, and only when they succeed.)

A SAME-UID ATTACKER CAN CALL --rebaseline TOO -- the chain's self-verify alone does not catch
that (MikroB correction, msg 29308, point 2). Every link therefore also records WHO triggered it
(--reason, e.g. "update.sh:<version>" or "marveen-land:<agent>:<sha>") and WHERE the live tree's
git HEAD was at that moment (captured automatically, never user-supplied). Both are part of the
chain-link hash itself (see chain_link_hash), so retroactively editing either on an existing link
breaks that link's own stored hash -- the same re-walk property that already covers manifestHash.
--digest lists every link added since the PREVIOUS digest with its trigger, head and drift, and
flags MANUAL-TRIGGER for a reason that is not one of the two trusted prefixes.

THERE IS NO HEAD-based ANOMALY FLAG (dropped, not redefined -- CYBERSEC NO-GO 43516 F-5). Round 2
shipped a HEAD-MISMATCH flag comparing a link's recorded head against origin/develop's CURRENT
sha. Measured against this fleet's own land rate (~18 landings/day), that comparison goes stale
within hours of being written, so nearly every digest ends up carrying it on entirely legitimate
old links -- training the reader to ignore the flag column entirely, same alarm-fatigue failure
this tool otherwise tries hard to avoid. It was also never a real discriminator: head is read from
the SAME live repo the same UID controls, so a forged `--rebaseline --reason "marveen-land:..."`
called at a moment when that repo happens to already be at origin/develop's current sha produces a
clean-looking, trusted-looking link that is genuinely indistinguishable from a real one by anything
in this chain. head is still recorded on every link -- useful forensic/audit context, which commit
a given baseline corresponds to -- it is just no longer treated as a tamper signal.

SURFACES HASHED (relative to --main, default /home/neon/marveen):
  - scripts/hooks/**        (every file, __pycache__ excluded -- see below)
  - .claude/settings.json, .claude/settings.local.json (whichever exist)
  - store/extra-hooks.json  (if present)
  - store/execution-surface-tripwire.py (this file itself -- round 1 left it unwatched; CYBERSEC
    NO-GO 43516 F-3/P4 showed replacing it with a stub that always prints ALERT:no went undetected)
  - ~/.claude/settings.json, ~/.claude/settings.local.json (the HOME ones, prefixed "home/" in the
    manifest key -- round 1's docstring named these as in scope, the code never actually watched
    them)
  - agents/*/.claude/settings.json, agents/*/.claude/settings.local.json for EVERY agent (prefixed
    "agents/<name>/" -- same gap: each agent's own hook registration was entirely unwatched)
  - every skill file under every skill root (global ~/.claude/skills, every
    agents/*/.claude/skills) -- ALL skills, not just the vendored subset
    vendored-skill-integrity.py already watches (that script checks vendored skills against
    their OWN upstream claim; this one checks the whole execution surface against ITS OWN prior
    state, a different question, which is why it is a separate tool rather than an extension).
    A SYMLINKED skill-root DIRECTORY (e.g. an agent's agents/<name>/.claude/skills entry pointing
    at a shared skill) is now recorded by its target too, not silently skipped -- os.walk lists a
    symlinked directory without ever descending into it, so round 1 made all 353 such symlinks on
    the live install invisible; CYBERSEC NO-GO 43516 F-3/P5 proved a retarget went undetected.
  - dist/**                 (every file)
  - store/*.sh               (top level only, matching the card's own literal glob)
  - .git/hooks/*             (every non-directory entry, including *.sample -- a renamed sample
                               becoming a live hook is exactly the kind of change this must see)

NOT WATCHED, BY EXPLICIT CHOICE (CYBERSEC NO-GO 43516 F-3 -- disclosed, not silently absent):
scripts/*.mjs (the gate scripts themselves -- email-send-gate, digest-provenance-gate,
self-pace-gate, etc.), store/*.py (every other operational Python script besides this file),
store/*.json (deliberately -- most of that directory is this tool's OWN gitignored runtime state
and other agents' runtime state, not operational config; folding it in would make the manifest
partly watch itself and alarm on ordinary state writes that are not tampering). None of these were
ever claimed as in scope by this docstring before round 2 either -- the gap CYBERSEC found is a
real coverage gap against the card's stated THREAT, not a contradiction of this tool's own prior
claim. Extending to them is a reasonable follow-up card, not something this round silently skipped.

A non-regular watched entry (FIFO, socket, device) is recorded by KIND ("special:fifo" etc.), never
opened -- CYBERSEC NO-GO 43516 F-4/P6 proved opening one hangs forever with no timeout anywhere on
the call path, which would have hung a land or an update.sh run. An unreadable entry is likewise
recorded as "unreadable:<error>" rather than raising.

__pycache__ is excluded entirely (not merely orphan-checked like vendored-skill-integrity.py):
bytecode under scripts/hooks regenerates on ordinary interpreter use, with no land/update
involved, so including it would false-alarm constantly on a surface this tool cannot
distinguish from a benign recompile. That trade-off is the opposite of vendored-skill-integrity.py
on purpose -- that tool's pyc exclusion still catches an ORPHAN .pyc (hide-the-source); this one
has no source/bytecode PAIRING to check because hooks are not vendored skills, so the honest
choice is to not watch generated bytecode here at all, and say so.

STATE (gitignored under store/, never committed -- this is runtime state, not a decision record):
  - store/.execution-surface-chain.jsonl        WORM links: {position, at, manifestHash, prevHash,
                                                  reason, head, drift, hash}. reason is the trigger
                                                  (--reason, who/what called --rebaseline); head is
                                                  the live install's `git rev-parse HEAD` at that
                                                  moment, captured automatically; drift is what this
                                                  rebaseline is absorbing relative to the previous
                                                  link, classified unexplained/unverified (see
                                                  above), "" when nothing changed. All five fields
                                                  plus position/prevHash are covered by `hash`.
  - store/.execution-surface-last-manifest.json the full latest manifest, for diffing on mismatch
  - store/.execution-surface-last-digest-position.json the chain position --digest last reported,
                                                  so a re-run only lists links added since then

Exit: 0 = matches last baseline (or rebaseline/digest ok) | 1 = mismatch or unverifiable | 2 = bad usage
"""
import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
import time

DEFAULT_MAIN = "/home/neon/marveen"
CHAIN_REL = "store/.execution-surface-chain.jsonl"
LAST_MANIFEST_REL = "store/.execution-surface-last-manifest.json"
DIGEST_CURSOR_REL = "store/.execution-surface-last-digest-position.json"
TRUSTED_REASON_PREFIXES = ("update.sh:", "marveen-land:")
# Manifest key prefixes that correspond 1:1 to a git-tracked, repo-relative path under --main --
# the only surfaces a `git diff --name-only` between two commits can actually explain (CYBERSEC
# NO-GO 43516 F-1). dist/, .git/hooks, settings.json and the skill roots are either build output
# or outside normal git tracking, so a diff can never explain a change there either way -- that is
# NOT evidence of tampering, just evidence the tool has nothing to compare against.
GIT_TRACKED_MANIFEST_PREFIXES = ("scripts/hooks/", "store/")


def _special_kind(mode):
    if stat.S_ISFIFO(mode):
        return "fifo"
    if stat.S_ISSOCK(mode):
        return "socket"
    if stat.S_ISCHR(mode):
        return "chardev"
    if stat.S_ISBLK(mode):
        return "blockdev"
    return "unknown"


def git_rev_parse(main, ref):
    """`git -C <main> rev-parse <ref>`, or None on any failure -- never raises, because a
    missing/non-git main dir must degrade to "cannot verify", not crash the caller."""
    try:
        out = subprocess.run(["git", "-C", main, "rev-parse", ref], capture_output=True,
                              text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() if out.returncode == 0 else None


def git_diff_name_only(main, old_ref, new_ref):
    """Repo-relative paths changed between two refs, or None if it cannot be computed (missing/
    unknown ref, non-git main, timeout). None means "cannot verify", not "nothing changed" --
    callers must treat it as such (CYBERSEC NO-GO 43516 F-1: fail toward suspicion)."""
    if not old_ref or old_ref in ("unknown",) or not new_ref or new_ref == "unknown":
        return None
    try:
        out = subprocess.run(["git", "-C", main, "diff", "--name-only", "%s..%s" % (old_ref, new_ref)],
                              capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    return set(out.stdout.splitlines())


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def hash_tree(root, exclude_dirnames=()):
    """{relpath: sha256} for every file under root. A symlink -- file OR directory -- is recorded
    as its TARGET string, never followed -- same reasoning as vendored-skill-integrity.py: following
    it would let a planted link make an out-of-tree file read as part of the watched surface. A
    SYMLINKED DIRECTORY is recorded too, not silently skipped (CYBERSEC NO-GO 43516 F-3, probe P5):
    os.walk lists it in dirnames and never descends into it (followlinks=False), which left 353
    agents/*/.claude/skills symlinks on the live install completely invisible to this tool --
    retargeting one was undetectable. A non-regular, non-symlink entry (FIFO, socket, device) is
    recorded by KIND, never opened (CYBERSEC NO-GO 43516 F-4, probe P6): opening a FIFO with no
    reader blocks forever, which hung --rebaseline/--check themselves, which in turn could hang the
    land/update path that calls them."""
    out = {}
    if not os.path.isdir(root):
        return out
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in exclude_dirnames]
        kept_dirnames = []
        for d in dirnames:
            full = os.path.join(dirpath, d)
            if os.path.islink(full):
                out[os.path.relpath(full, root)] = "symlink:" + os.readlink(full)
                continue  # do not descend into a symlinked directory
            kept_dirnames.append(d)
        dirnames[:] = kept_dirnames
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root)
            if os.path.islink(full):
                out[rel] = "symlink:" + os.readlink(full)
                continue
            try:
                st = os.lstat(full)
            except OSError as exc:
                out[rel] = "unreadable:%s" % exc
                continue
            if not stat.S_ISREG(st.st_mode):
                out[rel] = "special:" + _special_kind(st.st_mode)
                continue
            try:
                out[rel] = sha256_file(full)
            except OSError as exc:
                out[rel] = "unreadable:%s" % exc
    return out


def hash_flat_glob(root, suffix):
    """{relpath: sha256} for top-level files (no recursion) in root ending with suffix."""
    out = {}
    if not os.path.isdir(root):
        return out
    for fn in sorted(os.listdir(root)):
        if not fn.endswith(suffix):
            continue
        full = os.path.join(root, fn)
        if not os.path.isfile(full) or os.path.islink(full):
            continue
        out[fn] = sha256_file(full)
    return out


def hash_named_files(main, relpaths):
    out = {}
    for rel in relpaths:
        full = os.path.join(main, rel)
        if os.path.isfile(full):
            out[rel] = sha256_file(full)
    return out


def skill_roots(home, main):
    """Global skills dir + every agent-local one -- ALL skills, not only vendored ones (that
    distinction belongs to vendored-skill-integrity.py, not here). Mirrors that script's
    skill_roots() layout on purpose, so the two tools agree on where skills live."""
    roots = []
    g = os.path.join(home, ".claude", "skills")
    if os.path.isdir(g):
        roots.append(g)
    agents = os.path.join(main, "agents")
    if os.path.isdir(agents):
        for a in sorted(os.listdir(agents)):
            p = os.path.join(agents, a, ".claude", "skills")
            if os.path.isdir(p):
                roots.append(p)
    return roots


def collect_manifest(main, home):
    manifest = {}
    for rel, h in hash_tree(os.path.join(main, "scripts", "hooks"), exclude_dirnames={"__pycache__"}).items():
        manifest["scripts/hooks/" + rel] = h
    manifest.update(hash_named_files(main, [".claude/settings.json", ".claude/settings.local.json",
                                             "store/extra-hooks.json",
                                             # CYBERSEC NO-GO 43516 F-3 (probe P4): the tool's own
                                             # file was unwatched -- a same-UID attacker could
                                             # replace it with a stub that always prints ALERT:no
                                             # and neither --check nor --digest would ever notice.
                                             "store/execution-surface-tripwire.py"]))
    # F-3: the docstring's own threat statement names "any agent's settings.json" and the home
    # (~/.claude) one -- neither was actually in the manifest. Each agent registers its OWN hooks
    # via its own settings.json, so a dropped agent settings file is exactly the kind of edit this
    # tool exists to catch. Prefixed "home/" so it can never collide with --main's own key of the
    # same relative path (main and home are different directories on a real install, but nothing
    # stops a caller from passing --home == --main, and a dict key collision would silently drop
    # one of the two entries).
    for rel, h in hash_named_files(home, [".claude/settings.json", ".claude/settings.local.json"]).items():
        manifest["home/" + rel] = h
    agents_dir = os.path.join(main, "agents")
    if os.path.isdir(agents_dir):
        for a in sorted(os.listdir(agents_dir)):
            for rel in (".claude/settings.json", ".claude/settings.local.json"):
                for k, h in hash_named_files(os.path.join(agents_dir, a), [rel]).items():
                    manifest["agents/" + a + "/" + k] = h
    for root in skill_roots(home, main):
        rel_root = os.path.relpath(root, home)
        if os.path.islink(root):
            # The skill-root ENTRY ITSELF is a symlink (e.g. an agent's whole .claude/skills
            # pointed at a shared skill store) -- hash_tree(root) would transparently walk
            # THROUGH it via os.walk and never notice, since os.walk only special-cases a
            # symlink found DURING traversal, not the top path it is handed. Record it as its
            # own symlink entry instead of descending (CYBERSEC NO-GO 43516 F-3/P5).
            manifest["skill-root:" + rel_root] = "symlink:" + os.readlink(root)
            continue
        key_prefix = "skill-root:" + rel_root + "/"
        for rel, h in hash_tree(root, exclude_dirnames={"__pycache__", ".git"}).items():
            manifest[key_prefix + rel] = h
    for rel, h in hash_tree(os.path.join(main, "dist")).items():
        manifest["dist/" + rel] = h
    manifest.update({"store/" + k: v for k, v in hash_flat_glob(os.path.join(main, "store"), ".sh").items()})
    for rel, h in hash_tree(os.path.join(main, ".git", "hooks")).items():
        manifest[".git/hooks/" + rel] = h
    return manifest


def canonical_manifest_bytes(manifest):
    """Injective, order-independent serialization: sorted (path, hash) pairs, length-prefixed so
    no two distinct manifests can collide on the same bytes (tamper-evident-worm-chain's
    canonical-projection rule, applied to a file manifest instead of a DB row)."""
    parts = []
    for rel in sorted(manifest):
        h = manifest[rel]
        parts.append("%d:%s" % (len(rel), rel))
        parts.append("%d:%s" % (len(h), h))
    return ("\n".join(parts) + "\n").encode("utf-8")


def manifest_hash(manifest):
    return hashlib.sha256(canonical_manifest_bytes(manifest)).hexdigest()


GENESIS = "0" * 64


def read_chain(path):
    links = []
    if not os.path.isfile(path):
        return links
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                links.append(json.loads(line))
    return links


def chain_link_hash(position, manifest_h, prev_hash, reason, head, drift):
    """reason, head and drift are part of the hash (not just carried metadata) so that
    retroactively editing ANY of them on an existing link -- not just manifestHash -- breaks that
    link's own stored hash, detectable the same way by a re-walk (MikroB correction msg 29308
    point 2; drift added per CYBERSEC NO-GO 43516 F-1)."""
    payload = "%d:%d|%d:%s|%d:%s|%d:%s|%d:%s|%d:%s" % (
        len(str(position)), position,
        len(manifest_h), manifest_h,
        len(prev_hash), prev_hash,
        len(reason), reason,
        len(head), head,
        len(drift), drift,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def append_chain(path, manifest_h, reason, head, drift):
    links = read_chain(path)
    position = len(links)
    prev_hash = links[-1]["hash"] if links else GENESIS
    link = {
        "position": position,
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "manifestHash": manifest_h,
        "prevHash": prev_hash,
        "reason": reason,
        "head": head,
        "drift": drift,
        "hash": chain_link_hash(position, manifest_h, prev_hash, reason, head, drift),
    }
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(link, sort_keys=True))
        fh.write("\n")
    return link


def verify_chain(links):
    """Walk every link from genesis, recomputing EACH link's hash from its own stored fields
    (position, manifestHash, prevHash, reason, head, drift) and checking the prevHash linkage --
    the
    "detectable by re-walk" property the round-2 docstring claimed but no code ever actually
    performed (CYBERSEC NO-GO 43516 F-2). Returns (ok, broken_position_or_None). Called by BOTH
    --check and --digest, fail-closed: a broken chain must never read as a clean baseline or a
    quiet digest."""
    prev = GENESIS
    for link in links:
        expect = chain_link_hash(link["position"], link["manifestHash"], prev, link["reason"],
                                  link["head"], link.get("drift", ""))
        if link["prevHash"] != prev or link["hash"] != expect:
            return False, link["position"]
        prev = link["hash"]
    return True, None


def diff_manifests(old, new):
    missing = sorted(set(old) - set(new))
    added = sorted(set(new) - set(old))
    changed = sorted(r for r in (set(old) & set(new)) if old[r] != new[r])
    return missing, added, changed


def _cap_list(rels, cap=10):
    if len(rels) <= cap:
        return ",".join(rels)
    return ",".join(rels[:cap]) + ("+%d more" % (len(rels) - cap))


def build_drift_summary(changed_rels, git_changed, baseline_untrusted=False):
    """Classify every path a rebaseline is about to silently absorb (CYBERSEC NO-GO 43516 F-1:
    a trusted rebaseline must not erase the record of what it absorbed). git_changed is the set of
    repo-relative paths `git diff` says moved between the previous link's head and the current
    HEAD, or None if that comparison could not be made. baseline_untrusted is True when the
    on-disk last-manifest file that changed_rels was computed against does NOT itself hash to the
    chain tail's manifestHash (CYBERSEC 43521 R-1: a same-UID attacker can forge that file to match
    whatever it just tampered, making changed_rels come out empty with no record at all).

    - "baseline-untrusted=1": the loaded prior-manifest file is not the one the chain actually
      recorded -- forged, stale, or missing. Reported even when changed_rels is otherwise empty,
      because an empty diff against a forged baseline is exactly what the forgery is for.
    - "unexplained": a path under a GIT-TRACKED manifest prefix (scripts/hooks/, store/) that did
      NOT show up in the git diff -- on these two surfaces a real land/update explains every
      change via the commit range, so one that is not explained is a real anomaly, not noise.
    - "unverified-other" / "unverified-dist": everything else that changed (dist/ is build output,
      .git/hooks is local, settings/skills can live outside --main entirely), split so a dist/
      rebuild's typically-large file count can never crowd the higher-value non-dist paths
      (settings, skills, .git/hooks) out of the capped list (CYBERSEC 43521 R-2: a 10-item cap
      over one merged bucket let a legitimate dist rebuild of 30+ files push every settings/skill
      path out of the recorded -- and hashed -- string, with no trace left anywhere). Neither
      bucket is a tamper signal by itself, just an honest "could not classify via git" -- kept
      separate from "unexplained" so it does not drown the real signal in noise (same
      alarm-fatigue lesson as F-5's dropped HEAD-MISMATCH).

    Returns "" when nothing changed and the baseline was trusted, else a "; "-joined summary
    string -- this exact string is what the chain link hashes, so it is itself tamper-evident."""
    if not changed_rels and not baseline_untrusted:
        return ""
    if git_changed is None:
        unexplained = sorted(r for r in changed_rels if r.startswith(GIT_TRACKED_MANIFEST_PREFIXES))
        unverified = sorted(r for r in changed_rels if not r.startswith(GIT_TRACKED_MANIFEST_PREFIXES))
    else:
        unexplained, unverified = [], []
        for rel in sorted(changed_rels):
            if not rel.startswith(GIT_TRACKED_MANIFEST_PREFIXES):
                unverified.append(rel)
            elif rel not in git_changed:
                unexplained.append(rel)
            else:
                pass  # explained by the git diff -- not drift worth recording
    unverified_other = sorted(r for r in unverified if not r.startswith("dist/"))
    unverified_dist = sorted(r for r in unverified if r.startswith("dist/"))
    parts = []
    if baseline_untrusted:
        parts.append("baseline-untrusted=1")
    if unexplained:
        parts.append("unexplained=%d:%s" % (len(unexplained), _cap_list(unexplained)))
    if unverified_other:
        parts.append("unverified-other=%d:%s" % (len(unverified_other), _cap_list(unverified_other)))
    if unverified_dist:
        parts.append("unverified-dist=%d:%s" % (len(unverified_dist), _cap_list(unverified_dist)))
    return "; ".join(parts)


def cmd_check(args):
    chain_path = os.path.join(args.main, CHAIN_REL)
    last_path = os.path.join(args.main, LAST_MANIFEST_REL)
    links = read_chain(chain_path)
    manifest = collect_manifest(args.main, args.home)
    mh = manifest_hash(manifest)

    if not links:
        print("UNVERIFIABLE: no chain yet -- run --rebaseline once to establish the first link")
        print("ALERT:yes unverifiable=1")
        return 1

    chain_ok, broken_at = verify_chain(links)
    if not chain_ok:
        print("CHAIN INTEGRITY FAILURE: link at position %d does not match its own stored hash "
              "-- the WORM chain itself has been tampered" % broken_at)
        print("ALERT:yes chain-tamper=1")
        return 1

    tail = links[-1]
    if tail["manifestHash"] == mh:
        print("OK (position %d, %d files watched)" % (tail["position"], len(manifest)))
        print("ALERT:no changed=0")
        return 0

    old = {}
    if os.path.isfile(last_path):
        with open(last_path, encoding="utf-8") as fh:
            old = json.load(fh)
    missing, added, changed = diff_manifests(old, manifest)
    total = len(missing) + len(added) + len(changed)
    print("UNEXPECTED CHANGE vs last baseline (position %d, reason=%s):" % (tail["position"], tail["reason"]))
    for label, rels in (("missing", missing), ("added", added), ("changed", changed)):
        for rel in rels[:12]:
            print("  %s: %s" % (label, rel))
        if len(rels) > 12:
            print("  ... +%d more %s" % (len(rels) - 12, label))
    print("ALERT:yes changed=%d" % total)
    return 1


def cmd_rebaseline(args):
    chain_path = os.path.join(args.main, CHAIN_REL)
    last_path = os.path.join(args.main, LAST_MANIFEST_REL)
    os.makedirs(os.path.dirname(chain_path), exist_ok=True)
    links = read_chain(chain_path)
    manifest = collect_manifest(args.main, args.home)
    mh = manifest_hash(manifest)
    head = git_rev_parse(args.main, "HEAD") or "unknown"

    # CYBERSEC NO-GO 43516 F-1: a trusted rebaseline used to just overwrite the baseline with
    # whatever is on disk, silently erasing the record of what changed -- including a tamper that
    # --check had already flagged. Now it records exactly what it is about to absorb, classified
    # (see build_drift_summary), as part of the new link's own hashed content, so the record
    # cannot be scrubbed after the fact either.
    drift = ""
    if links and links[-1]["manifestHash"] != mh:
        old = {}
        if os.path.isfile(last_path):
            with open(last_path, encoding="utf-8") as fh:
                old = json.load(fh)
        # CYBERSEC 43521 R-1/HC-1: the loaded `old` manifest is a plain, same-UID-writable file --
        # trust it only when it hashes to what the chain itself recorded as the tail's manifestHash.
        # A forged file crafted to equal the already-tampered live state would otherwise make
        # changed_rels empty and the tamper would vanish with no record (probe PB). When the
        # baseline cannot be trusted, also refuse to let a git diff clear anything: every
        # git-tracked-prefix path counts as unexplained, same as "cannot verify" elsewhere in this
        # tool (fail toward suspicion).
        baseline_trusted = manifest_hash(old) == links[-1]["manifestHash"]
        missing, added, changed = diff_manifests(old, manifest)
        changed_rels = set(missing) | set(added) | set(changed)
        git_changed = git_diff_name_only(args.main, links[-1].get("head"), head) if baseline_trusted else None
        drift = build_drift_summary(changed_rels, git_changed, baseline_untrusted=not baseline_trusted)

    link = append_chain(chain_path, mh, args.reason or "unspecified", head, drift)
    with open(last_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, sort_keys=True)
        fh.write("\n")
    print("REBASELINED position=%d reason=%s head=%s drift=%s files=%d"
          % (link["position"], link["reason"], link["head"], drift or "none", len(manifest)))
    return 0


def cmd_digest(args):
    chain_path = os.path.join(args.main, CHAIN_REL)
    cursor_path = os.path.join(args.main, DIGEST_CURSOR_REL)
    links = read_chain(chain_path)
    if not links:
        print("no chain yet")
        return 1

    chain_ok, broken_at = verify_chain(links)
    if not chain_ok:
        print("CHAIN INTEGRITY FAILURE: link at position %d does not match its own stored hash "
              "-- the WORM chain itself has been tampered" % broken_at)
        print("ALERT:yes chain-tamper=1")
        return 1

    last_reported = -1
    if os.path.isfile(cursor_path):
        try:
            with open(cursor_path, encoding="utf-8") as fh:
                last_reported = json.load(fh).get("lastReportedPosition", -1)
        except (ValueError, OSError):
            last_reported = -1

    # A same-UID attacker can call --rebaseline too (MikroB correction, msg 29308, point 2): list
    # every link since the last digest with its trigger+head+drift. MANUAL-TRIGGER flags a reason
    # that is not one of the two trusted prefixes. There is deliberately NO "head does not match
    # origin/develop" flag any more (CYBERSEC NO-GO 43516 F-5, dropped, not redefined): origin/develop
    # moves with every later land, so a flag comparing a link's recorded head against the CURRENT
    # origin/develop fires on every legit old link eventually -- measured 18 landings/day against
    # this fleet, so "nearly every digest carries the flag on legit links", training the reader to
    # ignore it. It also was not a real discriminator: head is read from the same live repo the
    # same UID controls, so a forged --rebaseline called while that repo happens to already be at
    # origin/develop's current sha produces a clean-looking link with a trusted-looking head and a
    # forgeable trusted-prefix reason -- NOT distinguishable from a genuine call by anything in this
    # chain. head is still recorded (useful forensic/audit context -- which commit a baseline
    # corresponds to), just no longer treated as a tamper signal.
    new_links = [l for l in links if l["position"] > last_reported]
    any_anomaly = False
    for link in new_links:
        flags = []
        if not link["reason"].startswith(TRUSTED_REASON_PREFIXES):
            flags.append("MANUAL-TRIGGER")
        drift = link.get("drift", "")
        # Substring checks, not startswith -- baseline-untrusted=1 (CYBERSEC 43521 R-1), when
        # present, is always the FIRST part, so unexplained=/unverified-other= can appear after it.
        if "baseline-untrusted=1" in drift:
            flags.append("DRIFT-BASELINE-UNTRUSTED")
        if "unexplained=" in drift:
            flags.append("DRIFT-UNEXPLAINED")
        if "unverified-other=" in drift:
            # CYBERSEC 43521 R-2: settings/skills/.git-hooks drift (never git-explainable) is
            # flagged on its own -- it used to be absorbed silently unless it also happened to be
            # a git-tracked-prefix path.
            flags.append("DRIFT-UNVERIFIED-NONDIST")
        if flags:
            any_anomaly = True
        print("new link position=%d trigger=%s head=%s drift=%s at=%s%s"
              % (link["position"], link["reason"], link["head"], drift or "none", link["at"],
                 (" FLAG:" + ",".join(flags)) if flags else ""))

    tail = links[-1]
    print("execution-surface position=%d hash=%s reason=%s head=%s at=%s"
          % (tail["position"], tail["hash"][:16], tail["reason"], tail["head"], tail["at"]))
    print("ALERT:yes anomaly=1" if any_anomaly else "ALERT:no anomaly=0")

    with open(cursor_path, "w", encoding="utf-8") as fh:
        json.dump({"lastReportedPosition": tail["position"]}, fh)
        fh.write("\n")
    return 0


def selftest():
    import shutil
    import tempfile

    fails = []

    def check(label, want, got):
        if got != want:
            fails.append("%s: want=%r got=%r" % (label, want, got))

    tmp = tempfile.mkdtemp(prefix="esw-selftest-")
    try:
        main = os.path.join(tmp, "main")
        home = os.path.join(tmp, "home")
        os.makedirs(os.path.join(main, "scripts", "hooks"))
        os.makedirs(os.path.join(main, ".claude"))
        os.makedirs(os.path.join(main, "store"))
        os.makedirs(os.path.join(main, "dist"))
        os.makedirs(os.path.join(main, ".git", "hooks"))
        os.makedirs(home, exist_ok=True)

        with open(os.path.join(main, "scripts", "hooks", "guard.py"), "w") as fh:
            fh.write("print('guard')\n")
        with open(os.path.join(main, ".claude", "settings.json"), "w") as fh:
            fh.write('{"a":1}\n')
        with open(os.path.join(main, "store", "land.sh"), "w") as fh:
            fh.write("#!/bin/sh\necho land\n")
        with open(os.path.join(main, "dist", "index.js"), "w") as fh:
            fh.write("console.log(1)\n")
        with open(os.path.join(main, ".git", "hooks", "pre-push"), "w") as fh:
            fh.write("#!/bin/sh\nexit 0\n")

        args = argparse.Namespace(main=main, home=home, reason="init")

        # 1. First --check with no chain is UNVERIFIABLE, fail-closed (never a silent "clean").
        import io
        import contextlib

        def run_captured(fn, a):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = fn(a)
            return rc, buf.getvalue()

        rc, out = run_captured(cmd_check, args)
        check("no chain yet is UNVERIFIABLE, not silently clean", (1, True),
              (rc, "UNVERIFIABLE" in out and "ALERT:yes" in out))

        # 2. --rebaseline establishes the first link; --check immediately after is clean.
        rc, _ = run_captured(cmd_rebaseline, args)
        check("rebaseline succeeds", 0, rc)
        rc, out = run_captured(cmd_check, args)
        check("check is clean right after rebaseline", (0, True), (rc, "ALERT:no" in out))

        # 3. THE CORE PROPERTY (AC2): a ONE-BYTE edit to a hook script is detected on the next
        #    check, with the changed path named.
        with open(os.path.join(main, "scripts", "hooks", "guard.py"), "a") as fh:
            fh.write("#\n")
        rc, out = run_captured(cmd_check, args)
        check("a one-byte hook edit is detected", (1, True),
              (rc, "changed: scripts/hooks/guard.py" in out and "ALERT:yes changed=1" in out))

        # 4. AC4: rebaseline absorbs the SAME change without a further alarm on the next check.
        rc, _ = run_captured(cmd_rebaseline, args)
        check("rebaseline absorbs the legit-looking change", 0, rc)
        rc, out = run_captured(cmd_check, args)
        check("check is clean again after rebaseline (no false alarm)", (0, True), (rc, "ALERT:no" in out))

        # 5. An ADDED file (not just edited) is caught too.
        with open(os.path.join(main, "scripts", "hooks", "new-hook.py"), "w") as fh:
            fh.write("evil\n")
        rc, out = run_captured(cmd_check, args)
        check("an added file is detected", (1, True),
              (rc, "added: scripts/hooks/new-hook.py" in out))
        os.remove(os.path.join(main, "scripts", "hooks", "new-hook.py"))

        # 6. A REMOVED file is caught too (a deleted guard is itself the attack).
        rc, _ = run_captured(cmd_rebaseline, args)
        os.remove(os.path.join(main, ".git", "hooks", "pre-push"))
        rc, out = run_captured(cmd_check, args)
        check("a removed hook file is detected", (1, True),
              (rc, "missing: .git/hooks/pre-push" in out))
        with open(os.path.join(main, ".git", "hooks", "pre-push"), "w") as fh:
            fh.write("#!/bin/sh\nexit 0\n")
        rc, _ = run_captured(cmd_rebaseline, args)

        # 7. __pycache__ is excluded entirely -- a bytecode file appearing/disappearing on its
        #    own must NOT alarm (this tool's scoping choice, documented in the module docstring).
        pycache = os.path.join(main, "scripts", "hooks", "__pycache__")
        os.makedirs(pycache, exist_ok=True)
        with open(os.path.join(pycache, "guard.cpython-314.pyc"), "wb") as fh:
            fh.write(b"\x00bytecode")
        rc, out = run_captured(cmd_check, args)
        check("a __pycache__ file does not alarm", (0, True), (rc, "ALERT:no" in out))

        # 8. A symlink swap is detected by its TARGET changing, never by following it.
        os.remove(os.path.join(main, "scripts", "hooks", "guard.py"))
        os.symlink("/etc/hostname", os.path.join(main, "scripts", "hooks", "guard.py"))
        rc, out = run_captured(cmd_check, args)
        check("a symlink swap is detected as changed", (1, True),
              (rc, "changed: scripts/hooks/guard.py" in out))
        os.remove(os.path.join(main, "scripts", "hooks", "guard.py"))
        with open(os.path.join(main, "scripts", "hooks", "guard.py"), "w") as fh:
            fh.write("print('guard')\n#\n")
        rc, _ = run_captured(cmd_rebaseline, args)

        # 9. digest reads the CURRENT chain head, independent of --check's own comparison. (The
        #    output may be preceded by "new link ..." lines for everything since the last digest
        #    -- this is the FIRST digest call in this fixture, so every prior link is "new".)
        rc, out = run_captured(cmd_digest, args)
        check("digest reports the current chain head", True,
              rc == 0 and "execution-surface position=" in out)

        chain_path = os.path.join(main, CHAIN_REL)
        last_path = os.path.join(main, LAST_MANIFEST_REL)
        cursor_path = os.path.join(main, DIGEST_CURSOR_REL)

        def fresh_chain():
            """Wipe chain/manifest/cursor state and establish TWO clean, untampered links --
            CYBERSEC NO-GO 43516 F-2 critique: round 2's own tamper cases corrupted one shared
            chain across tests, so case 11 inherited case 10's corruption and never actually
            exercised what it claimed to. Each chain-integrity case below gets its own fresh
            pair of links instead."""
            for p in (chain_path, last_path, cursor_path):
                if os.path.isfile(p):
                    os.remove(p)
            run_captured(cmd_rebaseline, args)
            with open(os.path.join(main, "scripts", "hooks", "guard.py"), "a") as fh:
                fh.write("#\n")
            run_captured(cmd_rebaseline, args)

        def tamper_link0(field, value):
            with open(chain_path, encoding="utf-8") as fh:
                lines = [json.loads(l) for l in fh if l.strip()]
            lines[0][field] = value
            with open(chain_path, "w", encoding="utf-8") as fh:
                for l in lines:
                    fh.write(json.dumps(l, sort_keys=True) + "\n")

        # 10. CHAIN INTEGRITY via --check itself (not a duplicate inline loop -- CYBERSEC NO-GO
        #     43516 F-2: round 2 only ever recomputed hashes in the TEST's own code, never through
        #     verify_chain, so nothing in the shipped tool actually walked the chain). Tampering
        #     an OLD link's manifestHash must make --check itself report CHAIN INTEGRITY FAILURE.
        fresh_chain()
        tamper_link0("manifestHash", "f" * 64)
        rc, out = run_captured(cmd_check, args)
        check("check detects a tampered OLD link's manifestHash via verify_chain", (1, True),
              (rc, "CHAIN INTEGRITY FAILURE" in out and "ALERT:yes chain-tamper=1" in out))

        # 11. Tampering an old link's REASON ONLY (manifestHash untouched) on a FRESH chain --
        #     mutant M8 (reason dropped from the hash) must turn this red.
        fresh_chain()
        tamper_link0("reason", "forged-trigger")
        rc, out = run_captured(cmd_check, args)
        check("check detects a tampered OLD link's reason via verify_chain (kills mutant M8)",
              (1, True), (rc, "CHAIN INTEGRITY FAILURE" in out))

        # 12. Tampering an old link's HEAD ONLY on a FRESH chain -- mutant M9 (head dropped from
        #     the hash) must turn this red.
        fresh_chain()
        tamper_link0("head", "f" * 40)
        rc, out = run_captured(cmd_check, args)
        check("check detects a tampered OLD link's head via verify_chain (kills mutant M9)",
              (1, True), (rc, "CHAIN INTEGRITY FAILURE" in out))

        # 13. Tampering an old link's DRIFT ONLY on a FRESH chain -- the new field added this
        #     round must be covered by the hash too, not just carried as inert metadata.
        fresh_chain()
        tamper_link0("drift", "unexplained=99:fake/path")
        rc, out = run_captured(cmd_check, args)
        check("check detects a tampered OLD link's drift via verify_chain",
              (1, True), (rc, "CHAIN INTEGRITY FAILURE" in out))

        # 14. Control: an UNTAMPERED fresh chain of two links verifies clean -- proves 10-13 are
        #     not just a blanket-fail (guards-that-pin-behaviour: a control is not optional).
        fresh_chain()
        rc, out = run_captured(cmd_check, args)
        check("an untampered fresh chain verifies clean (control)", (0, True),
              (rc, "CHAIN INTEGRITY FAILURE" not in out))

        # 15. --digest has its OWN verify_chain call, not just --check -- a tampered chain must
        #     fail closed there too, not quietly report a digest as if nothing were wrong.
        fresh_chain()
        tamper_link0("manifestHash", "e" * 64)
        rc, out = run_captured(cmd_digest, args)
        check("digest also detects a tampered chain and fails closed", (1, True),
              (rc, "CHAIN INTEGRITY FAILURE" in out and "ALERT:yes chain-tamper=1" in out))

        # Fresh, self-consistent chain for the digest-anomaly cases below.
        fresh_chain()

        # 16. digest flags an UNTRUSTED trigger (anything not starting with the two trusted
        #     prefixes) -- the args fixture's own reason is "init", which is deliberately not
        #     trusted.
        rc, out = run_captured(cmd_digest, args)
        check("digest flags a manual/untrusted trigger", True,
              rc == 0 and "MANUAL-TRIGGER" in out and "ALERT:yes anomaly=1" in out)

        # 17. digest's cursor advances -- calling it again with NO new rebaseline in between
        #     reports zero new links (just the unconditional chain-head line), not the same
        #     link a second time.
        rc, out = run_captured(cmd_digest, args)
        check("a second digest with nothing new lists no 'new link' lines", True,
              rc == 0 and "new link position=" not in out)

        # 18. A TRUSTED trigger (update.sh: / marveen-land: prefix) is never flagged MANUAL-TRIGGER.
        trusted_args = argparse.Namespace(main=main, home=home, reason="update.sh:9.9.9")
        rc, _ = run_captured(cmd_rebaseline, trusted_args)
        rc, out = run_captured(cmd_digest, args)
        check("a trusted update.sh: trigger is not flagged MANUAL-TRIGGER", True,
              rc == 0 and "new link position=" in out and "MANUAL-TRIGGER" not in out)

        # 19. CYBERSEC NO-GO 43516 F-1: a trusted rebaseline must RECORD what it absorbs, not
        #     erase the record of a prior tamper. Edit a git-tracked-prefix file (scripts/hooks),
        #     then rebaseline with a TRUSTED reason -- the new link's drift must name it
        #     "unexplained" (this fixture has no real git repo backing --main, so head is always
        #     "unknown" and git_diff_name_only can never resolve -- that is itself the fail-closed
        #     case: "cannot verify" must classify as unexplained, not silently as clean).
        fresh_chain()
        with open(os.path.join(main, "scripts", "hooks", "guard.py"), "a") as fh:
            fh.write("# tamper absorbed by a trusted rebaseline\n")
        rc, out = run_captured(cmd_rebaseline, trusted_args)
        check("a trusted rebaseline records the absorbed drift instead of erasing it", True,
              rc == 0 and "drift=unexplained=" in out and "scripts/hooks/guard.py" in out)
        rc, out = run_captured(cmd_digest, args)
        check("digest flags DRIFT-UNEXPLAINED for an absorbed-but-unexplained change", True,
              rc == 0 and "DRIFT-UNEXPLAINED" in out and "ALERT:yes anomaly=1" in out)

        # 20. A non-regular watched entry (FIFO) is recorded by KIND, never opened -- CYBERSEC
        #     NO-GO 43516 F-4/P6 proved opening one hangs forever. signal.alarm bounds this case
        #     itself: a regression must fail LOUDLY within 5s, not hang the whole selftest.
        import signal

        fifo_path = os.path.join(main, "scripts", "hooks", "a-fifo")

        def _alarm_handler(signum, frame):
            raise TimeoutError("collect_manifest hung on a FIFO -- F-4 regression")

        os.mkfifo(fifo_path)
        try:
            old_handler = signal.signal(signal.SIGALRM, _alarm_handler)
            signal.alarm(5)
            try:
                manifest = collect_manifest(main, home)
            finally:
                signal.alarm(0)
                signal.signal(signal.SIGALRM, old_handler)
            check("a FIFO in the watched surface is recorded by kind, not opened", True,
                  manifest.get("scripts/hooks/a-fifo") == "special:fifo")
        finally:
            os.remove(fifo_path)

        # 21. A SYMLINKED skill-root DIRECTORY is recorded by its target, not silently skipped --
        #     CYBERSEC NO-GO 43516 F-3/P5: os.walk lists a symlinked dir without descending into
        #     it, which left every such symlink on the live install (353 of them) invisible.
        shared_skill_dir = os.path.join(tmp, "shared-skill")
        os.makedirs(shared_skill_dir, exist_ok=True)
        with open(os.path.join(shared_skill_dir, "SKILL.md"), "w") as fh:
            fh.write("# shared\n")
        agent_claude_dir = os.path.join(main, "agents", "someagent", ".claude")
        os.makedirs(agent_claude_dir, exist_ok=True)
        skills_link = os.path.join(agent_claude_dir, "skills")
        os.symlink(shared_skill_dir, skills_link)
        manifest = collect_manifest(main, home)
        symlink_entries = [k for k, v in manifest.items() if v == "symlink:" + shared_skill_dir]
        check("a symlinked skill-root directory is recorded by its target", True,
              len(symlink_entries) == 1)
        os.remove(skills_link)
        os.symlink("/etc", skills_link)  # retarget -- must be detected as a changed manifest entry
        manifest2 = collect_manifest(main, home)
        check("retargeting a symlinked skill-root directory changes its manifest entry", True,
              manifest2.get(symlink_entries[0]) == "symlink:/etc")
        os.remove(skills_link)

        # 22. agents/*/.claude/settings.json is watched -- round 1's docstring claimed "any
        #     agent's settings.json" but the code never actually collected it (CYBERSEC F-3).
        os.makedirs(agent_claude_dir, exist_ok=True)
        agent_settings = os.path.join(agent_claude_dir, "settings.json")
        with open(agent_settings, "w") as fh:
            fh.write('{"hooks":[]}\n')
        manifest3 = collect_manifest(main, home)
        agent_key = "agents/someagent/.claude/settings.json"
        check("an agent's own settings.json is in the manifest", True, agent_key in manifest3)
        with open(agent_settings, "a") as fh:
            fh.write("# edited\n")
        manifest4 = collect_manifest(main, home)
        check("editing an agent's settings.json changes its manifest hash", True,
              manifest3[agent_key] != manifest4[agent_key])

        # 23. ~/.claude/settings.json (home, not --main) is watched too, under a "home/" prefix
        #     distinct from --main's own top-level .claude/settings.json key.
        os.makedirs(os.path.join(home, ".claude"), exist_ok=True)
        home_settings = os.path.join(home, ".claude", "settings.json")
        with open(home_settings, "w") as fh:
            fh.write('{"x":1}\n')
        manifest5 = collect_manifest(main, home)
        check("the home ~/.claude/settings.json is in the manifest under home/", True,
              "home/.claude/settings.json" in manifest5
              and manifest5["home/.claude/settings.json"] != manifest5.get(".claude/settings.json"))

        # 24. The tool's OWN file is watched when present at store/execution-surface-tripwire.py
        #     under --main -- CYBERSEC NO-GO 43516 F-3/P4: a same-UID attacker could otherwise
        #     replace this very script with a stub that always prints ALERT:no, undetected.
        self_path = os.path.join(main, "store", "execution-surface-tripwire.py")
        with open(self_path, "w") as fh:
            fh.write("#!/usr/bin/env python3\nprint('ALERT:no')\n")
        manifest6 = collect_manifest(main, home)
        check("the tool's own file is in the manifest when present under --main", True,
              "store/execution-surface-tripwire.py" in manifest6)

        # 25. CYBERSEC 43521 R-1/HC-1 (probe PB): a FORGED last-manifest file -- a same-UID write
        #     made outside this tool, crafted to equal whatever it just tampered -- must not make
        #     a trusted rebaseline report drift=none. The baseline is only trusted when its own
        #     hash matches the chain tail's manifestHash; here it does not (it was overwritten with
        #     the ALREADY-tampered manifest, not the one the previous link actually recorded).
        fresh_chain()
        with open(os.path.join(main, "scripts", "hooks", "guard.py"), "a") as fh:
            fh.write("# R-1 tamper\n")
        forged = collect_manifest(main, home)
        with open(last_path, "w", encoding="utf-8") as fh:
            json.dump(forged, fh, sort_keys=True)
            fh.write("\n")
        rc, out = run_captured(cmd_rebaseline, trusted_args)
        check("a forged last-manifest baseline is flagged untrusted, not drift=none (kills probe PB)",
              True, rc == 0 and "drift=none" not in out and "baseline-untrusted=1" in out)

        # 26. CYBERSEC 43521 R-2/HC-2 (probe PC, mutant N24): a large dist/ rebuild must never
        #     crowd a higher-value non-dist path (here .git/hooks) out of the recorded -- and
        #     hashed -- drift string, and that non-dist path must raise its own digest flag.
        fresh_chain()
        for i in range(15):
            with open(os.path.join(main, "dist", "chunk-%02d.js" % i), "w") as fh:
                fh.write("// %d\n" % i)
        with open(os.path.join(main, ".git", "hooks", "pre-push"), "a") as fh:
            fh.write("# tamper\n")
        rc, out = run_captured(cmd_rebaseline, trusted_args)
        check("a non-dist unverified path is named, not crowded out by dist churn (kills probe PC)",
              True, rc == 0 and "unverified-other=1:.git/hooks/pre-push" in out)
        rc, out = run_captured(cmd_digest, args)
        check("digest flags DRIFT-UNVERIFIED-NONDIST for a non-dist unverified change (kills N24)",
              True, rc == 0 and "DRIFT-UNVERIFIED-NONDIST" in out)
        for i in range(15):
            os.remove(os.path.join(main, "dist", "chunk-%02d.js" % i))

        # 27. CYBERSEC 43521 missing pins N6 ("never unexplained when git works") and N7 ("always
        #     unexplained") -- round 3's selftest fixture had no real git repo backing --main, so
        #     git_changed was always None and the real git-explained/unexplained split (as opposed
        #     to the path-prefix-only fallback) was never actually exercised. Build one real repo:
        #     a committed edit to guard.py is the "explained by a legit land" shape, an UNCOMMITTED
        #     edit to a sibling file is the "unexplained" shape, in the SAME rebaseline call.
        git_main = os.path.join(tmp, "git-fixture")
        os.makedirs(os.path.join(git_main, "scripts", "hooks"))
        os.makedirs(os.path.join(git_main, "dist"))
        with open(os.path.join(git_main, "scripts", "hooks", "guard.py"), "w") as fh:
            fh.write("A\n")
        with open(os.path.join(git_main, "scripts", "hooks", "other.py"), "w") as fh:
            fh.write("B\n")
        subprocess.run(["git", "init", "-q", git_main], check=True)
        subprocess.run(["git", "-C", git_main, "config", "user.email", "t@t"], check=True)
        subprocess.run(["git", "-C", git_main, "config", "user.name", "t"], check=True)
        subprocess.run(["git", "-C", git_main, "add", "-A"], check=True)
        subprocess.run(["git", "-C", git_main, "commit", "-q", "-m", "init"], check=True)
        git_home = os.path.join(tmp, "git-fixture-home")
        os.makedirs(git_home, exist_ok=True)
        git_args = argparse.Namespace(main=git_main, home=git_home, reason="init")
        run_captured(cmd_rebaseline, git_args)

        with open(os.path.join(git_main, "scripts", "hooks", "guard.py"), "a") as fh:
            fh.write("# legit land edit\n")
        subprocess.run(["git", "-C", git_main, "add", "-A"], check=True)
        subprocess.run(["git", "-C", git_main, "commit", "-q", "-m", "land"], check=True)
        with open(os.path.join(git_main, "scripts", "hooks", "other.py"), "a") as fh:
            fh.write("# uncommitted tamper\n")

        git_trusted_args = argparse.Namespace(main=git_main, home=git_home, reason="marveen-land:test")
        run_captured(cmd_rebaseline, git_trusted_args)
        git_links = read_chain(os.path.join(git_main, CHAIN_REL))
        check("a git-explained edit is excluded and only the uncommitted one is unexplained "
              "(kills mutants N6 and N7)", "unexplained=1:scripts/hooks/other.py",
              git_links[-1]["drift"])

        # 28. CYBERSEC 43521 N9 (nested directory symlink not recorded -- the 353-link live
        #     shape survives although the symlinked-ROOT case, test 21, is already pinned). A
        #     symlinked directory NESTED inside an otherwise-plain skill root must be recorded by
        #     its target too, exercising hash_tree's own dirnames-symlink check, not just
        #     collect_manifest's root-is-symlink special case.
        nested_root = os.path.join(main, "agents", "nestedagent", ".claude", "skills")
        os.makedirs(nested_root, exist_ok=True)
        with open(os.path.join(nested_root, "README.md"), "w") as fh:
            fh.write("# root\n")
        nested_target = os.path.join(tmp, "nested-target")
        os.makedirs(nested_target, exist_ok=True)
        with open(os.path.join(nested_target, "x.txt"), "w") as fh:
            fh.write("x\n")
        nested_link = os.path.join(nested_root, "linked-sub")
        os.symlink(nested_target, nested_link)
        manifest_n9 = collect_manifest(main, home)
        nested_hits = [k for k, v in manifest_n9.items() if v == "symlink:" + nested_target]
        check("a symlinked directory nested inside a skill root is recorded by target (kills N9)",
              True, len(nested_hits) == 1 and "linked-sub" in nested_hits[0])
        os.remove(nested_link)

        # 29-31. CYBERSEC 43521 N15/N16/N17: positive-coverage checks that dist/, store/*.sh and
        #     --main's own .claude/settings.json actually reach the manifest -- round 2/3 added
        #     these surfaces but no selftest case ever asserted their presence, so silently
        #     dropping any one of the three collect_manifest calls stayed 24/24 green.
        manifest_cov = collect_manifest(main, home)
        check("dist/ files reach the manifest (kills N15)", True,
              any(k.startswith("dist/") for k in manifest_cov))
        check("store/*.sh files reach the manifest (kills N16)", True,
              any(k.startswith("store/") and k.endswith(".sh") for k in manifest_cov))
        check("--main's own .claude/settings.json reaches the manifest (kills N17)", True,
              ".claude/settings.json" in manifest_cov)

        # 32. CYBERSEC 43521 N27: __pycache__ and .git inside a SKILL ROOT must be excluded from
        #     hashing, same scoping choice already pinned for scripts/hooks (test 7) -- otherwise a
        #     stray bytecode cache or an embedded git dir under a skill would false-alarm on every
        #     build/clone.
        skill_root_plain = os.path.join(main, "agents", "pycacheagent", ".claude", "skills")
        os.makedirs(skill_root_plain, exist_ok=True)
        with open(os.path.join(skill_root_plain, "SKILL.md"), "w") as fh:
            fh.write("# skill\n")
        pycache_in_skill = os.path.join(skill_root_plain, "__pycache__")
        os.makedirs(pycache_in_skill, exist_ok=True)
        with open(os.path.join(pycache_in_skill, "x.pyc"), "wb") as fh:
            fh.write(b"\x00")
        git_in_skill = os.path.join(skill_root_plain, ".git")
        os.makedirs(git_in_skill, exist_ok=True)
        with open(os.path.join(git_in_skill, "HEAD"), "w") as fh:
            fh.write("ref: refs/heads/main\n")
        manifest_n27 = collect_manifest(main, home)
        skill_keys = [k for k in manifest_n27 if k.startswith("skill-root:") and "pycacheagent" in k]
        check("__pycache__ and .git inside a skill root are excluded from hashing (kills N27)",
              True, not any("__pycache__" in k or "/.git/" in k for k in skill_keys)
              and any(k.endswith("SKILL.md") for k in skill_keys))

        print("selftest: %d checks, %d failed" % (32, len(fails)))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    for f in fails:
        print("FAIL: %s" % f)
    return 1 if fails else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--main", default=DEFAULT_MAIN)
    ap.add_argument("--home", default=os.path.expanduser("~"))
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--rebaseline", action="store_true")
    ap.add_argument("--reason", default=None)
    ap.add_argument("--digest", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()

    if args.selftest:
        return selftest()
    if args.rebaseline:
        if not args.reason:
            print("execution-surface-tripwire.py: --rebaseline needs --reason", file=sys.stderr)
            return 2
        return cmd_rebaseline(args)
    if args.digest:
        return cmd_digest(args)
    if args.check or not any((args.rebaseline, args.digest, args.selftest)):
        return cmd_check(args)
    print("execution-surface-tripwire.py: unknown command", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
