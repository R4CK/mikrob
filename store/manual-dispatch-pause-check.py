#!/usr/bin/env python3
"""manual-dispatch-pause-check.py -- the ONE pause predicate every agent-start path must use
(card fa57aa48, WhiteHat CYBERSEC GO comment 22347 on a4689243, Gate-SHA bba55036).

Prints exactly "active" or "inactive" to stdout, always exits 0.

Fail-closed direction (the only thing this script exists to pin): a MISSING pause file is the
normal, no-pause state ("inactive") -- but anything else that is not a clean, schema-valid
{"active": true|false, ...} JSON OBJECT is "active":
  - present but unparseable JSON (truncated, not JSON at all) -- pre-existing behaviour
  - parseable but not a JSON object (array, string, number, null)
  - a JSON object that lacks the "active" key entirely (F1: {} or {"reason": "..."} with no
    "active" field is schema-invalid, not the same claim as an explicit {"active": false})
  - a directory sitting at the path instead of a file (F2)
  - a dangling symlink, i.e. one whose target does not exist (F2)

Usage: manual-dispatch-pause-check.py <pause-file-path>
"""
import json
import os
import sys


def check(path: str) -> str:
    if not path:
        return "inactive"
    if os.path.islink(path) and not os.path.exists(path):
        return "active"  # F2: dangling symlink
    if not os.path.exists(path):
        return "inactive"  # the normal, no-pause state
    if not os.path.isfile(path):
        return "active"  # F2: a directory (or other non-regular-file) at the path
    try:
        with open(path) as fh:
            data = json.load(fh)
    except Exception:
        return "active"  # unparseable -- corrupt
    if not isinstance(data, dict):
        return "active"  # valid JSON, wrong shape
    if "active" not in data:
        return "active"  # F1: schema-invalid, missing key -- not the same as active:false
    return "active" if data.get("active") else "inactive"


if __name__ == "__main__":
    print(check(sys.argv[1] if len(sys.argv) > 1 else ""))
