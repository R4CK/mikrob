#!/usr/bin/env python3
"""Self-test for token-diet-report.py (card 53edf98d, Fix-Direction F-1).

THE BUG F-1 FIXED: the script hardcoded ~/.claude/projects as every agent's transcript root.
Most agents DO symlink there, but cybersec2, elemzo and prompty have their own
agents/<agent>/.claude-config/projects as a REAL directory (measured 2026-12-04, not a symlink)
-- those agents' sessions were silently reported as "no transcripts", which is wrong, not absent.

This pins agent_projects_root()/agent_slug_dir() against synthetic repo layouts: an isolated-
config agent (own real projects dir), a symlinked-config agent (points at a shared root), and an
agent with no config dir at all (falls back to the default root). Each case builds its own
REPO_ROOT and DEFAULT_PROJECTS_ROOT under tempfile so it never touches the real fleet layout.
"""
import importlib.util
import json
import os
import sys
import tempfile
import time

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "token-diet-report.py")

failures = []
n = 0


def load_module():
    spec = importlib.util.spec_from_file_location("token_diet_report", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_session(path: str, tools: list[str]):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    shape_tools = [{"name": t, "description": "d", "input_schema": {}} for t in tools]
    lines = [
        json.dumps({"type": "api-request-shape", "shape": {"tools": shape_tools}}),
        json.dumps({"type": "tools-used", "tools": tools[:1]}),  # first tool used, rest unused
    ]
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")


def check(label, cond, detail=""):
    global n
    n += 1
    print("%s %s%s" % ("OK  " if cond else "FAIL", label, ("" if not detail else " -- " + detail)))
    if not cond:
        failures.append((label, detail))


with tempfile.TemporaryDirectory() as tmp:
    repo_root = os.path.join(tmp, "repo")
    shared_root = os.path.join(tmp, "shared-claude-projects")
    os.makedirs(repo_root)
    os.makedirs(shared_root)

    # Case A: isolated-config agent -- own REAL projects dir, never symlinked.
    isolated_slug_dir = os.path.join(repo_root, "agents", "isoagent", ".claude-config", "projects",
                                      "-home-neon-marveen-agents-isoagent")
    isolated_jsonl = os.path.join(isolated_slug_dir, "session1.jsonl")
    write_session(isolated_jsonl, ["Read", "Edit", "mcp__never_used__thing"])

    # Case B: symlinked-config agent -- agents/<agent>/.claude-config/projects -> shared_root,
    # and the agent's slug dir lives inside the shared root (mirrors the real fleet layout).
    symlinked_base = os.path.join(repo_root, "agents", "symagent", ".claude-config")
    os.makedirs(symlinked_base)
    os.symlink(shared_root, os.path.join(symlinked_base, "projects"))
    shared_slug_dir = os.path.join(shared_root, "-home-neon-marveen-agents-symagent")
    write_session(os.path.join(shared_slug_dir, "session1.jsonl"), ["Bash", "Grep"])

    # Case C: agent with NO .claude-config dir at all (never touched the isolated path). Its
    # session lives directly under the default/shared root, same as Case B, no symlink needed.
    noconfig_slug_dir = os.path.join(shared_root, "-home-neon-marveen-agents-noconfig")
    write_session(os.path.join(noconfig_slug_dir, "session1.jsonl"), ["Write"])

    mod = load_module()
    mod.REPO_ROOT = repo_root
    mod.DEFAULT_PROJECTS_ROOT = shared_root
    mod.CUTOFF = time.time() - 7 * 86400
    for p in (isolated_jsonl, os.path.join(shared_slug_dir, "session1.jsonl"),
              os.path.join(noconfig_slug_dir, "session1.jsonl")):
        os.utime(p, None)  # ensure mtime is "now", inside the 7-day window regardless of tmpfs clock skew

    # --- Case A: isolated root must resolve to the agent's OWN directory, not the shared one. ---
    resolved_a = mod.agent_projects_root("isoagent")
    check("isolated-config agent resolves to its own real projects dir",
          os.path.realpath(resolved_a) == os.path.realpath(os.path.dirname(isolated_slug_dir)),
          resolved_a)

    report_a = mod.report_for_agent("isoagent")
    # This is the F-1 regression itself: with the old hardcoded ~/.claude/projects lookup, this
    # agent's session is invisible and status would be "no transcripts" / "no sessions touched".
    check("isolated-config agent's session IS found (F-1 regression)",
          report_a.get("status") == "ok" and report_a.get("sessions_in_window") == 1,
          json.dumps(report_a))
    check("isolated-config agent: unused tool/server detected (mcp__never_used)",
          report_a.get("status") == "ok"
          and any(s["server"] == "never_used" for s in report_a.get("unused_mcp_servers", [])),
          json.dumps(report_a.get("unused_mcp_servers")))

    # --- Case B: symlinked root must still resolve (no regression on the common case). ---
    resolved_b = mod.agent_projects_root("symagent")
    check("symlinked-config agent resolves through the symlink to the shared root",
          os.path.realpath(resolved_b) == os.path.realpath(shared_root), resolved_b)
    report_b = mod.report_for_agent("symagent")
    check("symlinked-config agent's session is found", report_b.get("status") == "ok", json.dumps(report_b))

    # --- Case C: agent with no .claude-config dir falls back to the default root. ---
    resolved_c = mod.agent_projects_root("noconfig")
    check("agent with no .claude-config falls back to DEFAULT_PROJECTS_ROOT",
          os.path.realpath(resolved_c) == os.path.realpath(shared_root), resolved_c)
    report_c = mod.report_for_agent("noconfig")
    check("fallback-root agent's session is found", report_c.get("status") == "ok", json.dumps(report_c))

    # --- Scope check: resolving isoagent's root must not expose symagent's/noconfig's slug dir. ---
    isoagent_root = mod.agent_projects_root("isoagent")
    check("isoagent's resolved root does not contain sibling agents' slug dirs",
          not os.path.isdir(os.path.join(isoagent_root, "-home-neon-marveen-agents-symagent")),
          isoagent_root)

print()
print("selftest: %d case(s), %s" % (n, "PASS" if not failures else "FAIL"))
for label, detail in failures:
    print("  - %s: %s" % (label, detail))
sys.exit(1 if failures else 0)
