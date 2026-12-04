#!/usr/bin/env python3
"""Token Diet for the fleet (card 53edf98d).

Read-only. Calls no model. Reads only local Claude Code transcripts
(~/.claude/projects/<slug>/*.jsonl) and reports, per agent, which loaded
tools/MCP servers were never invoked in the last N days, with an estimated
per-request token cost for each. Changes nothing. Never prints transcript
conversation text, system-prompt text, or tool arguments -- only tool
names, counts and schema-derived size estimates.

Own implementation, not a copy of forge-agent-tree's plugin (not installed,
per the card). Approach reviewed against docs/TOKEN_DIET.md there.
"""
import json
import os
import sys
import time
from collections import defaultdict

AGENTS = [
    "mikrob", "backend", "backend2", "backend3", "cybered", "cybersec",
    "cybersec2", "elemzo", "fron-ted", "fron-teddy", "fullstack", "jogasz",
    "marketing", "penzugy", "prompty", "qa", "qa2", "teszter", "videooo",
]
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_PROJECTS_ROOT = os.path.expanduser("~/.claude/projects")
DAYS = int(sys.argv[1]) if len(sys.argv) > 1 else 7
CUTOFF = time.time() - DAYS * 86400

# Never proposed for removal, whatever the evidence (forge-agent-tree's own
# list, docs/TOKEN_DIET.md "When a tool is proposed") -- reported here too,
# but flagged, not hidden: MikroB decides per the card, this script does not.
NEVER_REMOVE = {
    "Bash", "PowerShell", "Read", "Edit", "MultiEdit", "Write", "Grep", "Glob",
    "NotebookRead", "NotebookEdit", "AskUserQuestion", "ExitPlanMode",
    "EnterPlanMode", "TaskGet", "TaskCreate", "Agent", "Skill", "ToolSearch",
    "Monitor", "SendMessage", "ListAgents", "WebFetch", "WebSearch",
}


def agent_projects_root(agent: str) -> str:
    # F-1 (MikroB, card 53edf98d comment 41802): an agent's real config root is NOT always the
    # shared ~/.claude/projects -- cybersec2/elemzo/prompty have their own .claude-config/projects
    # as a REAL directory, not a symlink to the shared one (measured 2026-12-04). Resolve each
    # agent's own root via its actual config path, same as the fleet's own skill/memory-path
    # convention (CLAUDE_CONFIG_DIR / agents/<agent>/.claude-config, main agent /.channels-config).
    # realpath() follows a symlinked root to the shared tree transparently for the common case.
    base = os.path.join(REPO_ROOT, ".channels-config") if agent == "mikrob" \
        else os.path.join(REPO_ROOT, "agents", agent, ".claude-config")
    resolved = os.path.realpath(os.path.join(base, "projects"))
    return resolved if os.path.isdir(resolved) else DEFAULT_PROJECTS_ROOT


def agent_slug_dir(agent: str) -> str | None:
    slug = "-home-neon-marveen" if agent == "mikrob" else f"-home-neon-marveen-agents-{agent}"
    # Join with the agent's OWN slug only (never list the resolved root's siblings): a shared or
    # symlinked root still exposes only this agent's own subdirectory, nothing else reachable
    # through the same symlink.
    path = os.path.join(agent_projects_root(agent), slug)
    return path if os.path.isdir(path) else None


def schema_token_estimate(tool: dict) -> int:
    # Rough estimate matching what the request actually carries: the tool's
    # name + description + input_schema serialized, ~4 chars/token.
    payload = json.dumps(
        {"name": tool.get("name"), "description": tool.get("description"), "input_schema": tool.get("input_schema")},
        ensure_ascii=False,
    )
    return max(1, len(payload) // 4)


def scan_session(path: str) -> tuple[set[str], set[str], dict[str, int]]:
    """Returns (loaded_tool_names, used_tool_names, {tool_name: token_estimate})."""
    loaded: set[str] = set()
    used: set[str] = set()
    sizes: dict[str, int] = {}
    last_shape_tools = None
    last_tools_used = None
    with open(path, "r", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except json.JSONDecodeError:
                continue
            t = d.get("type")
            if t == "api-request-shape":
                tools = d.get("shape", {}).get("tools")
                if isinstance(tools, list):
                    last_shape_tools = tools
            elif t == "tools-used":
                tools = d.get("tools")
                if isinstance(tools, list):
                    last_tools_used = tools
    if last_shape_tools:
        for tool in last_shape_tools:
            name = tool.get("name") if isinstance(tool, dict) else tool
            if not name:
                continue
            loaded.add(name)
            if isinstance(tool, dict) and name not in sizes:
                sizes[name] = schema_token_estimate(tool)
    if last_tools_used:
        used.update(n for n in last_tools_used if n)
    return loaded, used, sizes


def mcp_server_of(tool_name: str) -> str | None:
    if tool_name.startswith("mcp__"):
        parts = tool_name.split("__")
        if len(parts) >= 2:
            return parts[1]
    return None


def report_for_agent(agent: str) -> dict:
    d = agent_slug_dir(agent)
    if d is None:
        return {"agent": agent, "status": "no transcripts (not run, or different config root)"}

    sessions = 0
    loaded_ever: set[str] = set()
    used_ever: set[str] = set()
    sizes: dict[str, int] = {}

    for name in os.listdir(d):
        if not name.endswith(".jsonl"):
            continue
        path = os.path.join(d, name)
        try:
            if os.path.getmtime(path) < CUTOFF:
                continue
        except OSError:
            continue
        try:
            loaded, used, sess_sizes = scan_session(path)
        except OSError:
            continue
        if not loaded and not used:
            continue
        sessions += 1
        loaded_ever |= loaded
        used_ever |= used
        for k, v in sess_sizes.items():
            sizes.setdefault(k, v)

    if sessions == 0:
        return {"agent": agent, "status": f"no sessions touched in the last {DAYS} days"}

    unused = sorted(loaded_ever - used_ever, key=lambda n: -sizes.get(n, 0))

    mcp_groups: dict[str, list[str]] = defaultdict(list)
    builtin_unused = []
    for name in unused:
        server = mcp_server_of(name)
        if server:
            mcp_groups[server].append(name)
        else:
            builtin_unused.append(name)

    mcp_server_unused = []
    for server, tools in mcp_groups.items():
        server_all_tools = {n for n in loaded_ever if mcp_server_of(n) == server}
        server_used = server_all_tools & used_ever
        if not server_used:
            est = sum(sizes.get(n, 0) for n in server_all_tools)
            mcp_server_unused.append((server, sorted(server_all_tools), est))

    total_loaded_est = sum(sizes.get(n, 0) for n in loaded_ever)
    builtin_unused_est = sum(sizes.get(n, 0) for n in builtin_unused)
    mcp_unused_est = sum(e for _, _, e in mcp_server_unused)

    return {
        "agent": agent,
        "status": "ok",
        "sessions_in_window": sessions,
        "days": DAYS,
        "loaded_tool_count": len(loaded_ever),
        "used_tool_count": len(used_ever),
        "total_loaded_est_tokens": total_loaded_est,
        "unused_builtin_tools": [
            {"name": n, "est_tokens": sizes.get(n, 0), "never_remove": n in NEVER_REMOVE}
            for n in builtin_unused
        ],
        "unused_builtin_est_tokens": builtin_unused_est,
        "unused_mcp_servers": [
            {"server": s, "tools": ts, "est_tokens": e} for s, ts, e in sorted(mcp_server_unused, key=lambda x: -x[2])
        ],
        "unused_mcp_est_tokens": mcp_unused_est,
    }


def main():
    results = [report_for_agent(a) for a in AGENTS]
    print(json.dumps({"days": DAYS, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "agents": results}, indent=2))


if __name__ == "__main__":
    main()
