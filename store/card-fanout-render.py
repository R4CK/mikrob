#!/usr/bin/env python3
"""Renders the Goal/Context/Tools/Constraints dispatch message for one fanned-out leaf child
(card 13cb4963/4d28f01e/678e7d41). Rule 12 (root CLAUDE.md, "Ellenorizheto munka" 12. pont):
every delegating message carries exactly these four blocks, in this order.

Usage: card-fanout-render.py <input.json>

<input.json> (its own file, same stdin-heredoc-avoidance reasoning as card-fanout-select.py):
  {
    "child": {...card fields: id, title, description, assignee...},
    "parent": {...card fields: id, title, description...},
    "worktree_path": "<abs path>",
    "route_verdict": "LOCAL" | "ONLINE" | "route-check-failed",
    "route_reason": "<reason string, or '' if none>",
    "draft_posted": true | false
  }

Prints the rendered message text to stdout.
"""
import json
import re
import sys

KESZHA_RE = re.compile(r"K[eé]sz,?\s*ha:\s*\n?", re.IGNORECASE)
GATE_LINE_RE = re.compile(r"^Gate:.*$", re.MULTILINE)
PAIRFE_LINE_RE = re.compile(r"^Pair-FE:.*$", re.MULTILINE)
SKILLS_LINE_RE = re.compile(r"^Skills:\s*(.+)$", re.MULTILINE)
# A "section end" for the Kesz-ha extraction: the next ALL-CAPS-ish Hungarian spec heading, or a
# markdown heading, whichever comes first. Keeps the extraction from running to the end of a long
# description when the card *does* have further sections after Kesz-ha (project-workflow's own
# spec template: Kontextus/Kovetelmenyek/Kesz-ha/Nincs-benne/Feltetelezesek/Gate).
NEXT_SECTION_RE = re.compile(
    r"\n(?:Nincs benne|Feltetelezesek|Feltételezések|Gate|Kontextus|Kovetelmenyek|Követelmények)\s*:",
    re.IGNORECASE,
)


def extract_done_when(description: str) -> str:
    m = KESZHA_RE.search(description)
    if not m:
        return "see the card's own acceptance criteria"
    rest = description[m.end():]
    end = NEXT_SECTION_RE.search(rest)
    block = rest[: end.start()] if end else rest
    block = block.strip()
    return block if block else "see the card's own acceptance criteria"


def extract_line(regex: "re.Pattern[str]", text: str) -> str:
    m = regex.search(text)
    return m.group(0).strip() if m else ""


def extract_skills(child_desc: str, parent_desc: str) -> str:
    for text in (child_desc, parent_desc):
        m = SKILLS_LINE_RE.search(text)
        if m and m.group(1).strip():
            return m.group(1).strip()
    return "karpathy-guidelines"


def short_context(parent_desc: str, limit: int = 400) -> str:
    # First paragraph (up to the first blank line) of the parent's own Kontextus, capped -- a long
    # parent description does not get copied in full, it gets pointed at.
    m = re.search(r"Kontextus:\s*\n?(.*?)(?:\n\n|\Z)", parent_desc, re.IGNORECASE | re.DOTALL)
    excerpt = (m.group(1).strip() if m else "").replace("\n", " ")
    if not excerpt:
        return ""
    if len(excerpt) > limit:
        excerpt = excerpt[:limit].rstrip() + "..."
    return excerpt


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: card-fanout-render.py <input.json>", file=sys.stderr)
        return 2
    with open(sys.argv[1], encoding="utf-8") as f:
        data = json.load(f)

    child = data["child"]
    parent = data.get("parent") or {}
    worktree_path = data["worktree_path"]
    route_verdict = data.get("route_verdict", "route-check-failed")
    route_reason = data.get("route_reason", "")
    draft_posted = bool(data.get("draft_posted", False))

    child_id = child["id"]
    parent_id = parent.get("id", "?")
    child_desc = child.get("description") or ""
    parent_desc = parent.get("description") or ""

    done_when = extract_done_when(child_desc)
    gate_line = extract_line(GATE_LINE_RE, child_desc) or extract_line(GATE_LINE_RE, parent_desc)
    pairfe_line = extract_line(PAIRFE_LINE_RE, child_desc)
    skills = extract_skills(child_desc, parent_desc)
    ctx_excerpt = short_context(parent_desc)

    # Topmost ancestor phase, if it differs from the immediate parent (walk parent_id until None --
    # the caller already resolved this once via the board, passed through as parent["phase_id"]).
    phase_id = parent.get("phase_id")
    phase_note = f" (phase {phase_id})" if phase_id and phase_id != parent_id else ""

    if draft_posted:
        draft_note = "a LOCAL-LLM/FREELLM draft was posted on this card -- review it FIRST, then build/integrate based on your review."
    elif route_verdict == "route-check-failed":
        draft_note = f"Router verdict ONLINE (route-check-failed{': ' + route_reason if route_reason else ''}); no local draft available, full independent online review mandatory."
    else:
        reason_part = f" ({route_reason})" if route_reason else ""
        draft_note = f"Router verdict {route_verdict}{reason_part}; no local draft available, full independent online review mandatory."

    context_parts = [f"Fan-out child of {parent_id}{phase_note}."]
    if ctx_excerpt:
        context_parts.append(ctx_excerpt)
    else:
        context_parts.append(f"see card {parent_id} for full context.")
    context_parts.append(f"Card worktree: {worktree_path}. Branch: card/{child_id}.")
    if gate_line:
        context_parts.append(gate_line)
    if pairfe_line:
        context_parts.append(pairfe_line)
    context_parts.append(draft_note)
    context_parts.append(
        "FIRST STEP: re-read this card's current status and comments "
        "(rule 3b -- this dispatch may be stale by the time you read it)."
    )

    tools = (
        f"your own card worktree (card mode) at {worktree_path}; finish with status waiting + "
        "a REVIEW comment carrying the full 40-char Gate-SHA from `git rev-parse` (or "
        "\"Gate-SHA: n/a (config-only)\" if the card made no commit, rule 4e). Do not touch "
        "other cards' branches. No npm/pnpm install from a worktree (card 0b23ec28) -- run "
        f"`agent-worktree-deps.sh --card {child_id}` yourself first if you need a real "
        "node_modules. Full fleet-test only via the semaphore script."
    )

    constraints = (
        f"scope never broader than {parent_id}'s own stated permissions (13cb4963 req 3: "
        "\"A child dispatch never carries more permissions/scope than the parent card states\") -- "
        "if the task seems to need something the parent card did not grant, stop and ask, do not "
        f"assume it. Skills: {skills}."
    )

    msg = (
        f"Goal: {child.get('title', child_id)}. Done when: {done_when}\n"
        f"Context: {' '.join(context_parts)}\n"
        f"Tools: {tools}\n"
        f"Constraints: {constraints}"
    )
    print(msg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
