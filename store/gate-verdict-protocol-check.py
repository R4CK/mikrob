#!/usr/bin/env python3
"""CLI wrapper around gate_verdict_protocol.looks_like_protocol(), for a non-Python caller (the
TS auth-gate ingress, src/web/auth-gate.ts) to call via execFileSync -- card 2e10de7c.

Reads the comment body as raw bytes from STDIN (decoded UTF-8). Reports the verdict via EXIT CODE
ONLY (no stdout/stderr contract -- the caller is expected to discard both):

  0 = NOT protocol-shaped. Safe to allow under the shared dashboard token.
  1 = IS protocol-shaped. Refuse: requires an authenticated per-agent key.
  2 = body exceeded --max-bytes. FAIL CLOSED: caller must treat this exactly like exit 1.
  3 = internal error (bad UTF-8, import failure, anything unexpected). FAIL CLOSED: same as 1/2.

The caller fails closed on anything other than a clean exit 0 -- a timeout, a non-zero-but-
unexpected exit, or a spawn error all read as "yes, protocol-shaped" on the caller side, so this
script does not need its own timeout logic; it only needs to actually exit promptly on honest
input, which a bounded read + no I/O beyond stdin already guarantees.

Usage: gate-verdict-protocol-check.py [--max-bytes N]   (stdin: raw comment body, UTF-8)
"""
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# CYBERSEC NO-GO 43746 (F-3b, MEDIUM, round 4): shrunk from 64 KiB to 16 KiB, matching the TS
# caller's GATE_VERDICT_PROTOCOL_MAX_BYTES (kanban-gate-completeness-guard.ts) -- see that
# constant's comment for the measurement. The caller always passes --max-bytes explicitly, so this
# default only matters for a direct/manual invocation of this CLI.
_DEFAULT_MAX_BYTES = 16 * 1024  # dashboard comment bodies are short prose; this is already generous


def main():
    max_bytes = _DEFAULT_MAX_BYTES
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "--max-bytes":
        try:
            max_bytes = int(args[1])
        except ValueError:
            return 3

    raw = sys.stdin.buffer.read(max_bytes + 1)
    if len(raw) > max_bytes:
        return 2  # oversized -- fail closed, same caller action as "yes"

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return 3

    try:
        from gate_verdict_protocol import looks_like_protocol
    except Exception:
        return 3

    try:
        return 1 if looks_like_protocol(text) else 0
    except Exception:
        return 3


if __name__ == "__main__":
    sys.exit(main())
