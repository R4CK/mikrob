#!/usr/bin/env python3
"""Parity guard: fron-ted's .claude/settings.json is the template; fron-teddy
and teszter must carry the same permission/hook posture (card 1a111210,
MikroB comments 40971/27249). Both were found running an older generation
(missing deny entries, a narrower self-pace-gate + db-write-guard matcher,
a missing child-claude-channel-guard.mjs PreToolUse hook).

Compares the FULL permissions (allow/deny/ask) sets and the FULL PreToolUse
hook-tuple multiset -- (matcher, command with the agent's own name
normalised out) -- across ALL hook events, not just PreToolUse matcher
strings. CYBERSEC GO 40989 L-1: a matcher-only comparison survives three
real mutants (a neutered hook command, permissions.allow gaining Bash(*),
one non-PreToolUse hook silently dropped) -- this version is built to kill
all three (see the mutation canaries below).

HC-1 (CYBERSEC GO 40989): this file reads agents/<x>/.claude/settings.json,
and agents/ is gitignored (.gitignore:160) -- a tree without live agent
files (a fresh card worktree, a gate's `fleet-test --ref`) must not go red
just because those files are absent. SKIPs with exit 77 and a
"SKIP (control unmet)" line (the project's autotools-style skip convention,
scripts/__tests__/wait-for.test.sh; read by script-tests-runner.test.ts via
suite-outcome.ts's SKIP_REASON) when any of the compared files is missing --
that is not a pass and not a failure, nothing was measured here.

Run: python3 <thisfile>   Exit 0 = all pass, 77 = skipped (files absent).
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
TED_PATH = os.path.join(ROOT, "agents", "fron-ted", ".claude", "settings.json")

# (agent name, settings path) for every agent compared against the template.
TARGETS = [
    ("fron-teddy", os.path.join(ROOT, "agents", "fron-teddy", ".claude", "settings.json")),
    ("teszter", os.path.join(ROOT, "agents", "teszter", ".claude", "settings.json")),
]

missing = [p for p in [TED_PATH] + [p for _, p in TARGETS] if not os.path.exists(p)]
if missing:
    print(f"SKIP (control unmet): {len(missing)} of {1 + len(TARGETS)} compared settings.json "
          f"files are absent (agents/ is gitignored -- expected on a tree with no live agent "
          f"files, e.g. a fresh worktree or a gate's fleet-test --ref run): {missing}")
    print("  Everything below would be vacuous here, so this suite makes NO CLAIM on this tree.")
    print("  This is not a pass and not a failure: nothing was measured.")
    sys.exit(77)

failed = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {detail}" if not ok and detail else ""))
    if not ok:
        failed.append(name)


def perm_sets(settings):
    perms = settings.get("permissions", {})
    return {k: set(perms.get(k, []) or []) for k in ("allow", "deny", "ask")}


def normalize_command(cmd, agent_name):
    """Strip the one agent-name-dependent substring (the agent's own name,
    e.g. inside a path or an error prefix) so two otherwise-identical hook
    commands for different agents compare equal. Everything else in the
    command -- the actual guard script invoked, its flags, the fail-closed
    exit-code logic -- must still match verbatim."""
    if not isinstance(cmd, str):
        return cmd
    return cmd.replace(agent_name, "<agent>")


def hook_tuple_multiset(settings, agent_name):
    """Every (event, matcher, normalized command) tuple across every hook
    event, as a sorted list (a list, not a set, so a hook silently DUPLICATED
    or DROPPED changes the multiset even if no distinct tuple is lost --
    CYBERSEC GO 40989 L-1's M3 mutant, one PostToolUse hook dropped)."""
    out = []
    for event, entries in settings.get("hooks", {}).items():
        for entry in entries:
            matcher = entry.get("matcher")
            for hook in entry.get("hooks", []):
                cmd = normalize_command(hook.get("command"), agent_name)
                prompt = hook.get("prompt")
                out.append((event, matcher, hook.get("type"), cmd, bool(prompt)))
    return sorted(out, key=repr)


ted = json.load(open(TED_PATH))
ted_perms = perm_sets(ted)
ted_hooks = hook_tuple_multiset(ted, "fron-ted")

check("non-vacuous: fron-ted's deny set is non-empty", len(ted_perms["deny"]) > 0,
      f"got {len(ted_perms['deny'])}")
check("non-vacuous: fron-ted's hook-tuple multiset is non-empty", len(ted_hooks) > 0,
      f"got {len(ted_hooks)}")

for agent, path in TARGETS:
    other = json.load(open(path))
    other_perms = perm_sets(other)
    other_hooks = hook_tuple_multiset(other, agent)

    for kind in ("allow", "deny", "ask"):
        check(f"{agent}: permissions.{kind} parity with fron-ted",
              ted_perms[kind] == other_perms[kind],
              f"missing: {ted_perms[kind] - other_perms[kind]}; "
              f"extra: {other_perms[kind] - ted_perms[kind]}")

    check(f"{agent}: hook-tuple multiset parity with fron-ted (every event, matcher, "
          f"command and hook count)",
          ted_hooks == other_hooks,
          f"missing: {[t for t in ted_hooks if t not in other_hooks]}; "
          f"extra: {[t for t in other_hooks if t not in ted_hooks]}")

# --- Mutation canaries -------------------------------------------------------
# Each proves the comparison above is NOT vacuous by constructing the exact
# shape of a mutant that CYBERSEC GO 40989 found surviving the OLD
# (matcher-string-only) version of this test, and checking it would now fail.

teddy = json.load(open(TARGETS[0][1]))

# M1: a guard's hook COMMAND is neutered (replaced with a no-op) while its
# matcher stays untouched -- the old test only ever looked at matchers.
mutant1 = json.loads(json.dumps(teddy))
for entry in mutant1["hooks"]["PreToolUse"]:
    for hook in entry.get("hooks", []):
        if "self-pace-gate.mjs" in (hook.get("command") or ""):
            hook["command"] = "true"
mutant1_hooks = hook_tuple_multiset(mutant1, "fron-teddy")
check("mutation canary M1: neutering a hook's command (matcher unchanged) now fails parity",
      mutant1_hooks != ted_hooks)

# M2: permissions.allow gains an entry (Bash(*)) -- the old test never
# compared allow at all.
mutant2 = json.loads(json.dumps(teddy))
mutant2.setdefault("permissions", {}).setdefault("allow", []).append("Bash(*)")
mutant2_perms = perm_sets(mutant2)
check("mutation canary M2: permissions.allow widened with Bash(*) now fails parity",
      mutant2_perms["allow"] != ted_perms["allow"])

# M3: one PostToolUse hook entry is dropped entirely -- the old test only
# ever looked at the PreToolUse event.
mutant3 = json.loads(json.dumps(teddy))
if mutant3["hooks"].get("PostToolUse"):
    mutant3["hooks"]["PostToolUse"].pop(0)
mutant3_hooks = hook_tuple_multiset(mutant3, "fron-teddy")
check("mutation canary M3: dropping one PostToolUse hook entry now fails parity",
      mutant3_hooks != ted_hooks)

# M4 (kept from the prior revision): one deny entry dropped.
mutant4_perms = dict(perm_sets(teddy))
mutant4_perms["deny"] = set(mutant4_perms["deny"])
mutant4_perms["deny"].discard(next(iter(ted_perms["deny"])))
check("mutation canary M4: dropping one deny entry now fails parity",
      mutant4_perms["deny"] != ted_perms["deny"])

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All fron-ted settings parity tests passed (fron-teddy, teszter).")
