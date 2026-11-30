#!/usr/bin/env python3
"""Selects planned leaf children with an assignee under a parent card (card 13cb4963 req 1).

Usage: card-fanout-select.py <board.json> <parentId>

<board.json> is the full GET /api/kanban response (a JSON array), saved to a file by the caller --
kept as its own file, not stdin, so the caller never has to fight the heredoc-replaces-stdin trap
(same reasoning as kg-for-card-block-render.py's own docstring).

Prints one JSON object to stdout:
  {
    "parent": {...parent card fields, or null if parentId was not found...},
    "selected": [ {...child card fields...}, ... ],   # planned + leaf + has an assignee
    "skipped": [ {"id":..., "title":..., "reason": "not-planned|no-assignee|not-leaf"}, ... ]
  }

LEAF = no OTHER card in the board has parent_id == this child's id (13cb4963's own "Nincs benne":
fanout does not recurse into a non-leaf child's own breakdown -- that would be model-driven task
splitting, explicitly out of scope).
"""
import json
import sys


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: card-fanout-select.py <board.json> <parentId>", file=sys.stderr)
        return 2
    board_path, parent_id = sys.argv[1], sys.argv[2]
    try:
        with open(board_path, encoding="utf-8") as f:
            board = json.load(f)
    except Exception as e:
        print(f"card-fanout-select: could not read/parse {board_path}: {e}", file=sys.stderr)
        return 2
    if not isinstance(board, list):
        print("card-fanout-select: board.json is not a JSON array", file=sys.stderr)
        return 2

    by_id = {c["id"]: c for c in board if isinstance(c, dict) and c.get("id")}
    parent = by_id.get(parent_id)
    children = []
    parent_ids_in_use = set()
    for c in board:
        if not isinstance(c, dict):
            continue
        pid = c.get("parent_id")
        if pid:
            parent_ids_in_use.add(pid)
        if pid == parent_id:
            children.append(c)

    if parent is not None:
        # Topmost ancestor phase id: walk parent_id until it runs out (or loops -- a cycle in the
        # board is not this script's problem to fix, just not to hang on).
        phase_id = parent_id
        seen = {parent_id}
        cur = parent
        while cur.get("parent_id") and cur["parent_id"] not in seen:
            nxt_id = cur["parent_id"]
            nxt = by_id.get(nxt_id)
            if nxt is None:
                break
            seen.add(nxt_id)
            phase_id = nxt_id
            cur = nxt
        parent = dict(parent)
        parent["phase_id"] = phase_id

    selected = []
    skipped = []
    for c in children:
        cid = c.get("id")
        title = c.get("title") or ""
        if c.get("status") != "planned":
            skipped.append({"id": cid, "title": title, "reason": "not-planned"})
            continue
        if not (c.get("assignee") or "").strip():
            skipped.append({"id": cid, "title": title, "reason": "no-assignee"})
            continue
        if cid in parent_ids_in_use:
            skipped.append({"id": cid, "title": title, "reason": "not-leaf"})
            continue
        selected.append(c)

    json.dump({"parent": parent, "selected": selected, "skipped": skipped}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
