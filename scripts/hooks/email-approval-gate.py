#!/usr/bin/env python3
"""Level-aware email approval gate for the MAIN agent (EMAILKAPU901 PR2).

Wired in the repo's .claude/settings.json (PreToolUse: Bash + *send_email* +
*manage_email*), i.e. for sessions rooted at PROJECT_ROOT -- the main agent.
Sub-agents keep their unconditional hard-deny (scripts/email-send-gate.mjs in
their own settings); a sub-agent session that also loads this hook is still
blocked by that one, so this gate can never widen sub-agent rights.

The `email_send.level` in store/autonomy-config.json becomes a real switch:
  level 1  -> hard deny (signal-only autonomy).
  level 2  -> CHECK-BEFORE-SEND: the send is allowed only against an APPROVED,
              UNCONSUMED, IN-WINDOW approval whose content_hash equals the
              sha256 anchor of THIS letter's envelope (to + cc + bcc + subject +
              body). A body+subject hash alone would let an approved letter be
              re-sent to a different recipient -- hence every recipient field, bcc included (msg 17936, EMAILBCCHORGONY903).
  level 3  -> allow (autonomous; the outgoing-copy-gate still audits copy).

Tool scope comes from the shared name classifier
(email_extract.classify_mail_tool), which keys on the base-name suffix, so a
tool prefix (mcp__gmail__v2_reply_all) or a server of any name
(mcp__server-gmail-autoauth-mcp__reply_all) is in scope like the bare name.
send_draft carries only a draftId, so no envelope can be anchored: level 1
deny, level 2 deny with a pointer to send_email with the full envelope (which
the anchor CAN pin), level 3 allow. A draft tool puts nothing on the wire and
stays out of scope.

At level 2 there is ONE narrow bypass, the standing recipient list
(store/email-standing-recipients.json, EMAILALLANDOCIMZETT926): a letter whose
sole recipient is on that list, with no cc and no bcc, is allowed without an
approval. It exists because the owner wants notifications to his own address
without clicking, and the alternative he was about to reach for -- raising the
level to 3 -- is far wider: the level knows nothing about WHO the letter goes
to, so it would also release every supplier letter. The list is checked only at
level 2; level 1 stays a hard deny, so "signal only" keeps meaning that.
Because that path authorises with no human deciding on THAT letter, it carries
two obligations the rest of the gate does not (review of #1608): it LEAVES A
TRACE the owner can read -- an append-only local log plus an entry in the
dashboard's daily log, and an unrecordable send is denied -- and the level-2
DENY MESSAGE does not name the list file or the way onto it. The old wording
did, and since the agent can write store/ itself, the gate's own refusal was
the manual for getting around it. The right to send still comes from the
owner; the route to it is no longer handed out by the thing doing the
refusing.
The list alone no longer grants anything (the review's third ask): an entry makes
an address a CANDIDATE, and a one-time, owner-resolved approval
(category email_standing_recipient, content_hash = sha256 of the normalised
address) makes it live. That approval is neither consumed nor time-windowed --
a standing right that expires or dies on first use is just a per-letter approval
under another name -- and the owner's LAST resolved decision wins, so a later
rejection revokes the right without anyone editing the file. Whoever can write
the list still cannot grant themselves the right; that separation is the whole
point, and it only holds where the approvals path is out of the agent's reach.

Anchor semantics (Marveen msg 17900, 5+1 conditions):
  1. the hash is computed from the SAME extraction the copy gate audits
     (email_extract.collect_email_envelope -- single implementation);
  2. an approval is ONE-SHOT: consumed atomically on allow;
  3. a TIME WINDOW (~30 min from approval) bounds the hash match;
  4. FAIL-CLOSED: unreadable letter, unrecoverable recipient, missing config,
     or unreachable approvals DB all DENY -- "cannot decide" never means
     "allowed";
  5. the deny message hands the agent the exact hash + a readable summary, so
     the approval's action_description is human-readable and the resend can
     only succeed with byte-identical content.

Exit codes (PreToolUse contract): 0 = allow, 2 = block. A crash must never
exit 1 (non-blocking) -- the __main__ net converts it to 2 on send paths.
The net only covers main(), so only the standard library loads at module
level (HOOKDEPLOAD1008): the two repo dependencies, email_extract.py and
outgoing-copy-gate.py, are loaded where they are first needed, and a load
failure is a deny that names the file. A syntax error in THIS file, or a
broken interpreter, still exits 1 before any of it runs; only the hook
command that starts the file can catch that.
EVERY malformed input (unparseable stdin included) blocks: unlike the copy
gate, which audits and stays alive on harness faults, this gate authorizes,
so "cannot decide" is always a deny.
"""
import email.utils
import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
# Always the install's own store (ENVRELAXGATE1104): the hook runs in the
# checked agent's own environment, so no environment variable may choose the
# store whose config, approvals and lists this gate decides by. A test runs the
# hook from a tmp install (<tmp>/scripts linked to the repo's scripts/;
# abspath, not realpath, keeps <tmp> as the root).
STORE_DIR = os.path.join(_ROOT, "store")
DB_PATH = os.path.join(STORE_DIR, "claudeclaw.db")
CONFIG_PATH = os.path.join(STORE_DIR, "autonomy-config.json")
# EMAILALLANDOCIMZETT926: a standing recipient list, consulted at level 2 ONLY.
# The owner asked for one address (his own) to receive notifications without a
# per-letter approval, WITHOUT widening the gate to every recipient -- which is
# what raising the level to 3 would do, because the level knows nothing about
# who the letter goes to.
STANDING_PATH = os.path.join(STORE_DIR, "email-standing-recipients.json")


# The window from approval (resolved_at) to send: a fixed 1800 s, the SAME
# value as the dashboard's (src/web/routes/approvals.ts APPROVAL_WINDOW_S; a
# test pins the two). No environment override (ENVRELAXGATE1104): the hook runs
# in the agent's own environment, and a longer window is a longer life for an
# approval. Should it ever need tuning, it becomes a registry setting.
APPROVAL_WINDOW_S = 1800
WINDOW_S = APPROVAL_WINDOW_S

# GMAILCONNECTOR914: the claude.ai Gmail connector's send-shaped tools carry
# neither word (mcp__claude_ai_Gmail__send_message / reply / forward), so the
# gate exited 0 on them and an unapproved connector send was never denied.
_SEND_TOOL = re.compile(r"send[-_]?email|manage_email", re.I)


# Card 498d53c1 (Cybersec MEDIUM on a4164e95): a tool-NAME list drifts -- send_draft (the
# create_draft + send_draft pair bypasses "only reply/forward/send_message are sends") and the
# hyphenated resend__send-email both slipped past name-list checks before this existed.
# Deny-by-default for the whole gmail__/resend__ SERVER: any tool on it is in scope for the
# level-gate below UNLESS it matches a narrow, explicit read/draft allowlist. Real Resend tool
# names are kebab-case (list-domains, get-email -- measured against the resend/resend-mcp
# source, MIT); the Gmail connector's are snake_case (search_threads, create_draft) -- the
# allowlist accepts either separator.
#
# Card 45b33b2b (Cybersec GO on 498d53c1 @4b341e4d, msg 6240, REGRESSION on the line below's prior
# shape): the server-name match required the run right before "gmail"/"resend" to be [a-z0-9_]* --
# no hyphen -- and required "__" to follow immediately, so neither a PREFIXED-with-hyphen name
# (google-gmail) nor a SUFFIXED one (gmail-mcp) matched -- such a server's send tool went through
# with no audit at all. Widened to match "gmail"/"resend" as a substring ANYWHERE in the server
# segment, hyphens included on both sides -- deliberately broader than any real server name needs,
# because the failure direction that matters is "gate ran and safe-listed a read", not "gate never
# ran".
_EMAIL_SERVER_RE = re.compile(r"__[a-z0-9_-]*(?:gmail|resend)[a-z0-9_-]*__", re.I)
# "draft" ADDED as a safe VERB prefix (draft_email, draft_message): distinct from the noun usage
# in send_draft/update_draft, where the verb (send/update) decides safety, not the word "draft"
# appearing in the name at all.
#
# Card bf7a7335 (Cybersec GO on 45b33b2b @bee4940b, msg 6253, LOW): the prefix match above only
# looked at the name up to its FIRST separator, so draft_and_send / read_then_forward /
# search_and_send_email all matched a "safe" verb at position 0 and passed, even though the rest
# of the name names the actual send/reply/forward. Negative lookahead added: a safe-prefix match
# is only safe if NOTHING later in the name is send/reply/forward.
#
# Koteg 23a (upstream #1995): a vendor tool-name PREFIX (v2_, work-, ...) sits before even the
# safe verb (v2_read_email, work-update_draft), so the `^` anchor on the verb missed every
# prefixed read/search/draft op -- measured: it fell through to require approval at level 1,
# denying a pure read. `^[A-Za-z0-9]*[-_]?` tolerates one optional prefix segment (letters/digits,
# then an optional separator) before the verb, matching the vendor's own "verbatim prepend, no
# separator guaranteed" shape. update_draft joins create_draft as a safe exact (suffixed) form,
# same reasoning as the comment above: the verb update/create decides safety here, not the word
# "draft" as a substring.
#
# Cybered NO-GO 28354 F2 (mirrors the copy-gate twin's finding): the ORIGINAL claim that "the
# negative lookahead's reach is UNCHANGED, still scans only what follows the matched verb" was
# itself the bug, not a safe invariant -- mcp__gmail__forward_get_x: prefix "forward_" fits the
# single-segment form (letters, one separator), "get_" matches the safe verb, and nothing AFTER
# "get_x" is send/reply/forward, so this read as SAFE even though the name starts with "forward".
# Fixed the same way as outgoing-copy-gate.py's twin: the negative lookahead moved to the START
# of the pattern, scanning the WHOLE name for a dangerous word, not just the tail after the verb.
#
# Card bf7a7335 CYBERSEC GO LOW (comment 9092, same twin finding on all three gates): the
# lookahead only excluded send/reply/forward, so safe-prefix + ANY OTHER sending synonym still
# read as safe (measured 18 forms: draft_and_dispatch/_deliver/_submit/_transmit/_post/_publish/
# _relay/_respond, get_and_respond, read_and_fwd, draft_and_mail_out, search_and_deliver,
# list_and_post, draft_then_ship, read_and_answer, draft_and_xmit, draft_snd, get_rply). Widened
# the danger-word alternation to the full synonym set measured against the real finding; this is
# a deny-list inside an allow-list, so a FUTURE unenumerated synonym is still a residual risk
# (the durable fix the card points at is an explicit full-name allowlist, left as a separate,
# larger change).
#
# Card f3ecb2a7 (Cybersec GO LOW on bb562959 @7f7ff1243, comment 28430, L1, same twin finding as
# the copy-gate's own fix above): `[A-Za-z0-9]*[-_]?` let the prefix end on an ordinary LETTER
# right before the verb, so the verb match was a substring search, not a token match --
# target_x/forget_x read as safe via the embedded "get". Fixed the same way: the prefix, if
# consumed at all, must end in a digit or a separator -- the shape every real vendor prefix in
# this file's own tests already has (v2_, work-), while an English word whose tail merely spells
# a verb never does.
_EMAIL_SAFE_TOOL_RE = re.compile(
    r"^(?!.*(?:send|reply|forward|dispatch|deliver|submit|transmit|post|publish|relay|respond"
    r"|fwd|mail[-_]?out|ship|answer|xmit|snd|rply))(?:[A-Za-z0-9]*[0-9_-])?(?:search|get|list|read|draft)[-_]"
    r"|^(?!.*(?:send|reply|forward|dispatch|deliver|submit|transmit|post|publish|relay|respond"
    r"|fwd|mail[-_]?out|ship|answer|xmit|snd|rply))(?:[A-Za-z0-9]*[0-9_-])?(?:create|update)[-_]draft$",
    re.I,
)


def _bare_tool_name(name):
    idx = name.rfind("__")
    return name[idx + 2:] if idx != -1 else name


# The scope test is now the shared classifier (email_extract.classify_mail_tool),
# which also reaches prefixed names and send_draft. It lives in email_extract.py,
# which loads lazily (HOOKDEPLOAD1008), so a name that cannot be any mail kind is
# let through BEFORE the load: every name the classifier can put in scope holds
# one of these words, so this is a superset of it, and a read-only call never
# needs the module (classify_tool below).
_MAYBE_MAIL_TOOL = re.compile(
    r"send|reply|forward|draft|manage_email|update[-_]mail[-_]message|update[-_]shared[-_]mailbox[-_]message",
    re.I)

# manage_email is a MULTIPLEXER, not a send tool: the same MCP tool searches the
# mailbox, reads a thread, writes a draft AND sends. Scoping this gate on the
# tool NAME alone therefore denies reading the inbox whenever email_send sits at
# level 1 -- measured on a live install 2026-09-04, where `operation=search` and
# `operation=draft` were both refused with "a kuldes tiltott". That is not the
# gate this is meant to be: a draft-only workflow REQUIRES reading and drafting,
# and the level exists to stop the SEND.
#
# So manage_email is in scope only for the calls that actually put a letter on
# the wire: a send operation WITHOUT an explicit draft:true. Anything else
# passes, drafts included (MANAGEDRAFT905). Fail-closed on doubt: a missing or
# unreadable operation counts as a send, because that is the case where we
# cannot prove it is not one. `send_email` needs no such test -- it only sends.
#
# Koteg 23a: upstream's own clean (non-conflicting) merge deleted this definition in favor of
# scope_kind/classify_tool, but this fork's kept dispatch (is_mcp_draft/is_mcp_send, the
# deny-by-default elif chain) still calls it -- restored, unchanged from HEAD.
_MULTIPLEX_TOOL = re.compile(r"manage_email", re.I)
_MANAGE_EMAIL_SEND_OPS = {"send", "reply", "reply_all", "replyall", "forward"}


def _is_explicit_draft(tool_input: dict) -> bool:
    """Did the call EXPLICITLY ask for a draft? Only a literal true (bool) or the
    exact string "true" counts; everything else is treated as a send.

    Deliberately the SAME strict test as the sibling gate
    (scripts/email-send-gate.mjs: `draft === true || draft === 'true'`), so a
    call cannot be a draft for one gate and a send for the other. Anything
    fuzzier ("True", "yes", 1) stays a send: fail-closed."""
    draft = tool_input.get("draft")
    return draft is True or draft == "true"


# MAILCCGATE1016: the owner wants a copy of every letter the main agent sends.
# The rule lived only in memory; measured over four days, at least six letters
# left through send_email without it, and the owner noticed. So it is a gate
# now, and it runs at EVERY email_send level (the owner's CC is not an approval
# question). The address comes from MAIL_OWNER_CC in the install .env only (see
# owner_cc_address); unset or empty means the check is off, so a fresh install
# is unchanged. A draft is checked too: send_draft carries only a draft id, so the
# letter it sends can only be checked where the draft is written. An update of
# an existing draft is not checked: it may carry only the changed fields, and a
# missing cc there would be a false deny.
# Read on the name with hyphens as underscores: the Graph MCP's draft writers
# (create-draft-email, create-reply-draft, ...) are hyphenated, and before this
# their drafts skipped the owner-CC check (MS365MAIL1024). An update stays out.
_DRAFT_TOOL = re.compile(
    r"draft_email|create_draft|draft_gmail_message"
    r"|create_(shared_mailbox_)?(reply_all_|reply_|forward_)?draft", re.I)


def _draft_tool(tool: str) -> bool:
    return bool(_DRAFT_TOOL.search(str(tool or "").replace("-", "_")))


# F1 (card f532db2a, WhiteHat GO 24657): a generic (non-ms365) update_draft call carries only
# the CHANGED fields, so a call that never touches to/cc/bcc is a safe, unchecked edit -- the
# pinned "update_draft (only the changed fields) -> not checked, allowed" test covers exactly
# that. But a call that DOES carry one of those fields can replace the recipients a prior
# create_draft put the owner's copy into, and nothing downstream re-checks it before send_draft
# (which carries no recipient of its own to check). The ms365 update tools
# (update_mail_message / update_shared_mailbox_message) are NOT this path: they are already
# classified "draft" by classify_mail_tool and reach the owner-CC check via the existing
# _maybe_ms365_tool branch below.
_UPDATE_DRAFT_TOOL = re.compile(r"update_draft", re.I)


def _update_draft_has_recipients(tool: str, tool_input: dict) -> bool:
    if not _UPDATE_DRAFT_TOOL.search(str(tool or "").replace("-", "_")):
        return False
    return any(tool_input.get(f) for f in ("to", "cc", "bcc"))
_ADDR = re.compile(r"[^\s<>,;:\"'()\[\]]+@[^\s<>,;:\"'()\[\]]+")


def owner_cc_address() -> str:
    """MAIL_OWNER_CC from the install .env ONLY, lowercased, or '' when the
    check is off. Never from the process environment: an empty value that ends
    up in the launch environment would switch the gate off with no trace (the
    mail senders read their recipient settings from .env only for the same
    reason). The .env is the one next to the store this gate uses, i.e. the
    install root in production, and the test's own root when a test points
    EMAIL_APPROVAL_GATE_STORE at a temporary store.

    F4 (card f532db2a, WhiteHat GO 24657): parsed the same way the sibling
    pre-push gate's cfg() already does -- BOM dropped, trimmed lines, a
    leading `export ` accepted, the first "=" splits, one pair of matching
    quotes stripped, the LAST occurrence wins -- instead of a bare
    `line.startswith("MAIL_OWNER_CC=")` check, which silently read as unset
    (check OFF, no owner copy required) on `export MAIL_OWNER_CC=...`, a
    leading space before the key, or a BOM on line 1 of the file. A value with
    two addresses, or a trailing inline "# comment", still locks every send
    out (fail-closed: the single parsed value never matches the recipient) --
    that is deliberate and documented here, not changed: a single bare
    address is the only supported shape for this setting."""
    found = ""
    try:
        with open(os.path.join(os.path.dirname(STORE_DIR), ".env"), encoding="utf-8-sig") as fh:
            text = fh.read()
    except OSError:  # no .env: the check is off, as on a fresh install
        return ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if re.match(r"export[ \t]", line):
            line = line[len("export"):].lstrip()
        key, sep, value = line.partition("=")
        if not sep or key.strip() != "MAIL_OWNER_CC":
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        found = value
    return found.strip().lower()


# The Graph mail tool names (email_extract's _MS365_SEND/_DRAFT_SEND/_DRAFT_SUFFIXES),
# copied so this precheck needs no module load; a test keeps the two in step.
_MS365_TOOL_SUFFIXES = (
    "send_mail", "send_shared_mailbox_mail", "reply_mail_message", "reply_all_mail_message",
    "forward_mail_message", "reply_shared_mailbox_mail", "reply_all_shared_mailbox_mail",
    "forward_shared_mailbox_mail", "forward_calendar_event", "reply_to_group_thread",
    "send_draft_message", "send_shared_mailbox_draft",
    "create_draft_email", "create_shared_mailbox_draft", "create_reply_draft", "create_reply_all_draft",
    "create_forward_draft", "create_shared_mailbox_reply_draft", "create_shared_mailbox_reply_all_draft",
    "create_shared_mailbox_forward_draft", "update_mail_message", "update_shared_mailbox_message")


def _maybe_ms365_tool(tool: str) -> bool:
    """Only a name hyphenated in its last segment AND ending in a Graph mail tool's name can be
    one (email_extract.ms365_tool_kind decides), so any other call -- a hyphenated non-Graph
    send-email or create-draft included -- never loads the extractor for these reads
    (HOOKDEPLOAD1008)."""
    raw = str(tool or "").lower()
    return "-" in raw.rsplit("__", 1)[-1] and raw.replace("-", "_").endswith(_MS365_TOOL_SUFFIXES)


def owner_cc_missing(tool_input: dict, owner: str, tool: str = "", draft: bool = False) -> bool:
    """True when the owner's address is in none of the call's to / cc / bcc
    fields. A Graph (ms365) call is decided by its NAME and read through
    email_extract: a send through ms365_send_fields (only what Graph DELIVERS
    counts, so a body-level recipient field a send does not read cannot satisfy
    the check), a draft through ms365_recipients(include_top=False); a reason
    (an unreadable list) means the owner cannot be proven in it, and a
    send-draft carries no recipient of its own (its letter was checked where the
    draft was written). Otherwise read straight from the MCP input, not through
    email_extract: that collector only reads send_email-shaped tools, and a
    draft or a manage_email call would come back with no recipients at all.
    `draft` no longer picks the Graph read -- the tool's kind does -- and stays
    in the signature for the callers' wording (piszkozat vs level)."""
    if _maybe_ms365_tool(tool):
        # Only a call a Graph tool NAME can be needs the extractor here, so a
        # broken email_extract.py leaves every other call's owner check as it
        # was (HOOKDEPLOAD1008); a load failure on this path is the loader's deny.
        gk = _load_email_extract().ms365_tool_kind(tool)
        if gk == "draft_send":
            return False
        if gk is not None:
            extract = _load_email_extract()
            if gk == "draft":
                to, cc, bcc, reason = extract.ms365_recipients(tool_input, include_top=False)
            else:
                to, cc, bcc, _text, reason = extract.ms365_send_fields(tool_input, tool)
            if reason:
                return True  # cannot prove the owner is in it: fail-closed
            found = set()
            # The id/op tokens a send's anchor carries in `to` are not addresses:
            # _ADDR would fish the owner out of "userId:owner@example.com" and
            # pass a letter that goes to nobody the check saw.
            for raw in [x for x in to + cc + bcc if not extract.is_ms365_anchor_token(x)]:
                found.update(a.lower().rstrip(".") for a in _ADDR.findall(str(raw)))
            return owner not in found
    found = set()
    for field in ("to", "cc", "bcc"):
        v = tool_input.get(field)
        for raw in (v if isinstance(v, (list, tuple)) else [v]):
            if raw:
                # F3 (card f532db2a, WhiteHat GO 24657): _ADDR.findall pulled every
                # address-shaped token out of the raw string, so a quoted or
                # parenthetical display name carrying the owner's address
                # ('"owner@x" <attacker@evil>' or 'attacker@evil (owner@x)') counted
                # as "owner present" even though the wire recipient is only the
                # bracketed/bare address. email.utils.getaddresses parses the RFC
                # 2822 shape properly and returns (display_name, address) pairs;
                # only the address half is a real recipient.
                found.update(addr.lower().rstrip(".")
                             for _, addr in email.utils.getaddresses([str(raw)]) if addr)
    return owner not in found


# The pre-classifier send-name test, kept ONLY for owner_cc_scope when the
# extractor does not load (classify_tool -> "unclassified"), so a broken
# email_extract.py cannot switch the owner-CC check off at level 3.
# send_mail(_auto)$: the harder-mail sends (HARDERMAILGATES1019), the suffix
# classify_mail_tool gates them by.
_OWNER_CC_SEND_FALLBACK = re.compile(
    r"send_email|gmail__(reply|reply_all|send_message|forward)$|send_mail(_auto)?$", re.I)


def owner_cc_scope(tool: str, kind, tool_input: dict):
    """(is_mcp_draft, is_mcp_send) for the MAILCCGATE1016 check, from the
    shared classifier's kind. A draft is a draft-writing tool other than
    update_draft (an update may carry only the changed fields) or an explicit
    manage_email draft; a send is every address-carrying or connector send and
    a manage_email send. send_draft is neither: it carries only a draft id, and
    its letter was checked where the draft was written."""
    if kind == "unclassified":
        return _draft_tool(tool), bool(_OWNER_CC_SEND_FALLBACK.search(tool))
    is_draft = (kind == "draft" and _draft_tool(tool)) or (
        kind == "manage_email" and _is_explicit_draft(tool_input))
    is_send = kind in ("send_email", "connector_send") or (
        kind == "manage_email" and manage_email_is_send(tool_input))
    return is_draft, is_send


def owner_cc_gate(tool_input: dict, is_draft_only: bool, tool: str = "") -> None:
    """Deny (exit 2) when MAIL_OWNER_CC is set and the owner is in none of the
    call's to / cc / bcc. Returns normally when the check is off or passes."""
    owner = owner_cc_address()
    if not owner or not owner_cc_missing(tool_input, owner, tool=tool, draft=is_draft_only):
        return
    what = "piszkozat" if is_draft_only else "level"
    no_fields = not any(tool_input.get(f) for f in ("to", "cc", "bcc"))
    if no_fields and tool_input.get("messageId"):
        # A messageId-addressed reply/forward has no recipient field at
        # all, so "put the owner in cc" cannot be followed there.
        how = (f"Ez a hivas az eredeti uzenetre valaszol (messageId), cimzett-mezo "
               f"nelkul, igy a cc nem adhato hozza. Valaszolj send_email-lel: "
               f"threadId / inReplyTo + a teljes boritek (to, subject, body), "
               f"a cc-ben {owner}.")
    else:
        how = f"Tedd a cc-be ({owner}), aztan kuldd ujra."
    deny(f"A gazda masolata hianyzik: a {what} cimzettjei kozott (to, cc, bcc) "
         f"nincs ott a(z) {owner} cim.\n{how}\nA gazda minden kimeno "
         "levelrol masolatot ker (MAIL_OWNER_CC az install .env-jeben).")


def manage_email_is_send(tool_input: dict) -> bool:
    """Is this manage_email call a send? Unreadable operation -> True (closed).

    MANAGEDRAFT905: the send OPERATIONS are also the only way to write a
    THREADED draft with this MCP tool -- `{"operation":"reply","draft":true}`
    is the exact call the sibling gate (scripts/email-send-gate.mjs) sends the
    agent back to write, and which it lets through on `draft === true`. Keying
    on the operation alone therefore denied the draft-only workflow itself at
    level 1: measured on the live install 2026-09-04, a reply draft to a
    customer thread was refused with "a kuldes tiltott", and the only way
    around it would have been an untreaded new letter -- the very thing the
    reply-as-new gate stops. A draft puts nothing on the wire; the level exists
    to stop the SEND. Fail-closed stays: only an explicit draft:true passes,
    a missing/ambiguous flag is a send.
    """
    op = tool_input.get("operation")
    if not isinstance(op, str) or not op.strip():
        return True
    if op.strip().lower().replace("-", "_") not in _MANAGE_EMAIL_SEND_OPS:
        return False
    return not _is_explicit_draft(tool_input)


def _load_is_send_invocation():
    """Import is_send_invocation from outgoing-copy-gate.py (dashed filename,
    so importlib by path). Single implementation: the same classifier that
    decides what the copy gate audits decides what this gate levels.

    HOOKDEPLOAD1008: a load failure here was already a deny (the __main__ net), but
    its message told the agent to make the CALL checkable, and no rewrite of a
    command helps when the classifier itself does not load. Without it no Bash
    call can be told apart from a send, so every one is refused until the
    module loads again; the deny names the file to repair."""
    try:
        spec = importlib.util.spec_from_file_location(
            "outgoing_copy_gate", os.path.join(_HERE, "outgoing-copy-gate.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.is_send_invocation
    except Exception as exc:  # noqa: BLE001 -- SyntaxError, missing file, anything: fail-closed
        deny("A kapu fuggosege (scripts/hooks/outgoing-copy-gate.py) nem toltheto be "
             f"({exc!r}) -- fail-closed: nem dontheto el, hogy egy Bash-hivas levelet "
             "kuld-e, ezert minden Bash-hivas tiltva, amig a modul nem javul. A javitas "
             "fajl-szerkeszto eszkozzel mehet: ez a kapu csak a Bash- es a levelezo "
             "eszkozokon fut.")


def _load_script_run_sends():
    """Import script_run_sends from outgoing-copy-gate.py, built like
    _load_is_send_invocation (MAILGATESCRIPT1027): a mail send done by a script FILE
    is not visible in the command text, so the file is read too. Without the
    module no Bash call can be told apart from such a send, so a load failure is a
    deny that names the file."""
    try:
        spec = importlib.util.spec_from_file_location(
            "outgoing_copy_gate", os.path.join(_HERE, "outgoing-copy-gate.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.script_run_sends
    except Exception as exc:  # noqa: BLE001 -- SyntaxError, missing file, anything: fail-closed
        deny("A kapu fuggosege (scripts/hooks/outgoing-copy-gate.py) nem toltheto be "
             f"({exc!r}) -- fail-closed: nem dontheto el, hogy egy Bash-hivas scriptfajlbol "
             "levelet kuld-e, ezert minden Bash-hivas tiltva, amig a modul nem javul. A javitas "
             "fajl-szerkeszto eszkozzel mehet: ez a kapu csak a Bash- es a levelezo "
             "eszkozokon fut.")


def draft_hint_note(cmd: str, cwd) -> str:
    """COPYGATEDRAFTFP1104 (Samu 69345): the fix to name when a python run with an address is a send only because the
    interpreter was not isolated (outgoing-copy-gate.draft_isolation_hint). A hint, never a decision: any failure
    gives no hint."""
    try:
        spec = importlib.util.spec_from_file_location(
            "outgoing_copy_gate_hint", os.path.join(_HERE, "outgoing-copy-gate.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        if not mod.draft_isolation_hint(cmd, cwd):
            return ""
    except Exception:  # noqa: BLE001 -- a hint only
        return ""
    return ("(Ha ez a szkript csak piszkozatot ir, futtasd igy: python3 -I -S <szkript> ... -- akkor a kapu a szkript "
            "tartalma alapjan dont, es egy csak a piszkozat-iro modulokat hasznalo szkript nem kuldes. A -I -S nelkul "
            "az indulaskor futo kod (.pth, sitecustomize) nem latszik, ezert a cimmel futtatott szkript kuldes.)\n")


def read_email_level():
    """Return (level, note). Missing category / unreadable config -> level 2:
    fail-closed but recoverable through an approval, instead of a hard lockout
    on an install whose config never listed the category."""
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            cfg = json.load(fh)
        for cat in cfg.get("categories") or []:
            if cat.get("key") == "email_send":
                level = int(cat.get("level"))
                mx = cat.get("maxLevel")
                if isinstance(mx, int):
                    level = min(level, mx)
                return max(1, min(3, level)), None
        return 2, "az email_send kategoria hianyzik az autonomy-configbol -> level 2 (fail-closed)"
    except Exception as exc:  # noqa: BLE001 -- unreadable config is a fail-closed input
        return 2, f"az autonomy-config nem olvashato ({exc!r}) -> level 2 (fail-closed)"


def read_standing():
    """Return (addresses, note). A MISSING file means no standing rights, which
    is the normal state and not a fault. A CORRUPT or wrongly shaped file also
    yields no rights -- fail-closed -- but returns a note, because an empty set
    from a broken file looks exactly like an empty set from no file, and that is
    the silent failure this gate cannot afford.

    Accepted shapes: {"recipients": [...]} or a bare list. Each entry is either
    an address string or {"address": ..., "note": ...}; the note is for the
    human reading the file, the gate ignores it."""
    if not os.path.exists(STANDING_PATH):
        return set(), None
    try:
        with open(STANDING_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:  # noqa: BLE001 -- unreadable list grants nothing
        return set(), (f"az allando cimzett-lista nem olvashato ({exc!r}) -> "
                       "nincs allando jog (fail-closed)")
    raw = data.get("recipients") if isinstance(data, dict) else data
    if not isinstance(raw, list):
        return set(), ("az allando cimzett-lista alakja nem lista -> nincs "
                       "allando jog (fail-closed)")
    out = set()
    for item in raw:
        addr = item.get("address") if isinstance(item, dict) else item
        if not isinstance(addr, str):
            continue
        _, parsed = email.utils.parseaddr(addr.strip())
        parsed = parsed.strip().lower()
        if "@" in parsed:
            out.add(parsed)
    return out, None


# The recipient-anchor tokens email_extract.collect_email_envelope (and the
# credential gate) put in `to` for a reply addressed by its original.
_ANCHOR_TOKEN_PREFIXES = ("messageId:", "reply_to:")


def standing_match(env: dict, standing):
    """The address this letter may be sent to WITHOUT an approval, or None.

    Deliberately narrow, because this is the one path that authorises without a
    human in the loop for THIS letter:
      - exactly ONE recipient resolves out of `to`, and it is on the list;
      - cc and bcc are empty.
    The extractor keeps recipients RAW and does NOT split them, so a single
    `to` entry can carry several comma-joined addresses; getaddresses expands
    that, and the count is taken AFTER expansion. Anything that does not parse
    to exactly one known address falls through to the approval path -- never to
    an allow."""
    if not standing:
        return None
    # A harder-mail reply is addressed by its original (reply_to), not by `to`:
    # the `to` the envelope holds is then a made-up anchor token, and an address
    # typed into reply_folder / reply_to_uid parses out of it as a recipient
    # (security review of HARDERMAILGATES1019). Such a letter is never on the list.
    if env.get("reply_to"):
        return None
    # A reply addressed by its ORIGINAL carries a made-up anchor token in `to`
    # (messageId:<id> for a connector reply, reply_to:[folder, uid] for a
    # harder-mail one), not a recipient. getaddresses reads an address typed
    # into the id as THE one listed recipient, and the reply -- whose real
    # recipient is the original's sender -- went out without an approval
    # (measured 2026-10-20: messageId "<listed@addr>" -> exit 0 at level 2).
    # A letter whose `to` holds such a token is never on the list.
    if any(str(v).startswith(_ANCHOR_TOKEN_PREFIXES) for v in (env.get("to") or [])):
        return None
    for field in ("cc", "bcc"):
        if any(str(v).strip() for v in (env.get(field) or [])):
            return None
    addrs = [a.strip().lower()
             for _, a in email.utils.getaddresses([str(v) for v in (env.get("to") or [])])
             if a and a.strip()]
    if len(addrs) != 1:
        return None
    return addrs[0] if addrs[0] in standing else None


# --- EMAILALLANDOCIMZETT926 / SZAMONKERHETOSEG ----------------------------
# The standing list is the ONLY path on this gate that puts a letter on the
# wire without a human deciding on THAT letter. Its entire accountability is
# therefore the trace it leaves, and the trace has to reach the OWNER -- a
# systemMessage is read by the very process this gate exists to constrain, so
# on its own it is not a record, it is a receipt handed to the sender.
# Every approval-free send is recorded twice:
#   - locally, in an append-only log next to the list (last-resort record);
#   - in the dashboard's daily log, which is where the owner actually reads.
# The two failure modes are handled DIFFERENTLY, on purpose:
#   - a failed LOCAL append DENIES the send. It is a file append into the same
#     directory the gate just read the list from; if that cannot be done, the
#     send cannot be recorded at all, and an unrecordable approval-free send is
#     precisely the invisible hole this list would otherwise open.
#   - a failed DASHBOARD post does NOT deny. The owner's own notifications must
#     not hinge on the dashboard being up. Instead the local line says in words
#     that the owner was not reached, and so does the systemMessage, so the gap
#     is itself on the record rather than being the absence of one.
STANDING_LOG = os.path.join(STORE_DIR, "email-standing-sends.log")


def _install_setting(key: str, default: str) -> str:
    """Env first, then the install .env, then the default. Never an
    install-specific hardcode (distribution rule)."""
    v = os.environ.get(key)
    if v and v.strip():
        return v.strip()
    try:
        with open(os.path.join(_ROOT, ".env"), encoding="utf-8") as fh:
            for line in fh:
                if line.startswith(key + "="):
                    val = line.split("=", 1)[1].strip()
                    if val:
                        return val
    except Exception:  # noqa: BLE001 -- a missing .env just means the default
        pass
    return default


def _standing_log_append(line: str) -> None:
    """Append ONE timestamped line. Deliberately lets OSError out: the caller
    turns it into a deny. Local time with offset, never UTC -- same reason as
    the copy gate's log (an entry that cannot be placed in time checks
    nothing)."""
    from datetime import datetime
    stamp = datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")
    with open(STANDING_LOG, "a", encoding="utf-8") as fh:
        fh.write(f"{stamp} {line}\n")


def _post_daily_log(text: str):
    """Best-effort daily-log entry on the dashboard. Returns (ok, detail).
    Never raises: its failure is data for the local log, not an exception."""
    import urllib.request
    try:
        with open(os.path.join(STORE_DIR, ".dashboard-token"), encoding="utf-8") as fh:
            token = fh.read().strip()
        if not token:
            return False, "ures dashboard-token"
        url = "http://127.0.0.1:%s/api/daily-log" % _install_setting("WEB_PORT", "3420")
        body = json.dumps({"agent_id": _install_setting("MAIN_AGENT_ID", "marveen"),
                           "content": text}, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=4) as resp:
            code = getattr(resp, "status", None) or resp.getcode()
            if 200 <= int(code) < 300:
                return True, "ok"
            return False, f"HTTP {code}"
    except Exception as exc:  # noqa: BLE001 -- the local log carries the failure
        return False, repr(exc)


def standing_trace(addr: str, env: dict):
    """Record an approval-free send. Returns None when the owner was reached,
    otherwise the reason he was not -- which the caller puts into the
    systemMessage, so the sending agent cannot believe the owner saw it.

    Raises OSError when the LOCAL append fails; the caller denies on that."""
    from datetime import datetime
    head = env.get("text", "").replace("\n", " ").strip()[:120] or "(nincs szoveg)"
    owner_entry = (
        f"## {datetime.now().astimezone().strftime('%H:%M')} -- Level ment ki "
        "JOVAHAGYAS NELKUL (allando cimzett)\n"
        f"Cimzett: {addr}\n"
        f"Level eleje: {head}\n"
        "Ez a level az allando cimzett-lista alapjan ment ki, per-level jovahagyas "
        "nelkul. Ha erre a cimre nem akarod ezt, vedd ki a cimet a listabol.")
    ok, detail = _post_daily_log(owner_entry)
    _standing_log_append(
        f"allando cimzett, jovahagyas nelkuli kuldes | cimzett={addr} | "
        f"level-eleje={head!r} | gazda-ertesites="
        + ("ok" if ok else f"NEM MENT KI ({detail})"))
    return None if ok else detail

# --- BIRALOI KERES 3: a lista felvetel, nem elesites -----------------------
# The review's strongest ask: an address must not become live merely by being
# written into the list file. The list says WHICH addresses are candidates; a
# one-time, owner-resolved approval says which of them may actually be written
# to without a per-letter decision. Two separate acts, on purpose -- whoever can
# edit the file still cannot grant themselves the right.
#
# This approval is deliberately UNLIKE the per-letter one, and both differences
# are load-bearing:
#   - it is NOT consumed. A standing right that dies on first use is just a
#     per-letter approval wearing a different name.
#   - it is NOT time-windowed. The 30-minute window exists so an approved letter
#     cannot be re-sent days later; a standing recipient is a standing decision,
#     and an expiring one would silently turn every notification into a deny.
# What it IS: the owner's LAST resolved decision about this address. A later
# `rejected` row therefore revokes the right without anyone touching the file,
# which is the only revocation path that works when the file is not writable by
# the person who wants the right gone.
STANDING_CATEGORY = "email_standing_recipient"


def standing_anchor(addr: str) -> str:
    """sha256 over the NORMALISED address, matching read_standing's
    normalisation (parseaddr + lowercase), so the owner's approval and the
    list entry can never disagree about what was approved."""
    return hashlib.sha256(addr.strip().lower().encode("utf-8")).hexdigest()


def standing_authorized(addr: str):
    """Return (ok, detail) for THIS address. Raises on any DB problem -- the
    caller turns that into a fail-closed deny, exactly as the per-letter path
    does: "cannot decide" never means "allowed"."""
    if not os.path.exists(DB_PATH):
        raise OSError(f"approvals DB hianyzik ({DB_PATH})")
    anchor = standing_anchor(addr)
    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        # The LAST resolved decision wins, so a later rejection revokes an
        # earlier approval. rowid breaks same-second ties deterministically.
        row = con.execute(
            f"SELECT id, status FROM approvals WHERE category='{STANDING_CATEGORY}'"
            " AND content_hash=? AND resolved_at IS NOT NULL"
            " ORDER BY resolved_at DESC, rowid DESC LIMIT 1", (anchor,)).fetchone()
        if row and row[1] == "approved":
            return True, row[0]
        if row:
            return False, f"a gazda utolso dontese erre a cimre: {row[1]} ({row[0]})"
        pending = con.execute(
            f"SELECT id FROM approvals WHERE category='{STANDING_CATEGORY}'"
            " AND content_hash=? AND status='pending' LIMIT 1", (anchor,)).fetchone()
        if pending:
            return False, f"a cim elesitese FUGGOBEN van a gazdanal ({pending[0]})"
        return False, "ehhez a cimhez nincs gazdai elesites"
    finally:
        con.close()

def content_anchor(env: dict) -> str:
    """sha256 over the envelope: to + cc + bcc + text (subject+body exactly as
    the copy gate audits it, from the shared extractor). Canonical JSON so the
    same letter always yields the same anchor.

    EMAILBCCHORGONY903: bcc joins the canon, but ONLY when non-empty. Two
    reasons, both load-bearing:
      - the gap this closes: without bcc in the hash, to=[owner], cc=[],
        bcc=[stranger] anchored identically to the approved bcc-less letter,
        so one approval could deliver to a recipient nobody approved;
      - the conditional inclusion keeps every bcc-less anchor BYTE-IDENTICAL
        to the pre-fix value, so open approvals (recorded before this change)
        stay valid for the letters they approved. There is no ambiguity to
        exploit: the extractor decides bcc deterministically, and any
        non-empty bcc changes the hash -- fail-closed in the only direction
        that matters.

    Card e4eb72c9: attachments join the canon the SAME conditional way as
    bcc -- the extractor (email_extract.collect_mcp_attachments) already
    hashes each attachment's actual bytes (reading a file-path attachment at
    hook time), so this anchor pins WHAT was attached, not merely that an
    attachment field existed. Without this, an approved letter could be
    re-sent with ANY local file attached and the hash would not change --
    the same gap the bcc fix closed for the hidden-recipient case. Every
    attachment-less anchor stays byte-identical to the pre-fix value.

    Card a2cb71f1 H1 (RedHat NO-GO, komment 20438): inline_images joins the canon the SAME
    conditional way -- the extractor (email_extract.collect_mcp_inline_images) hashes each inline
    image's actual content bytes (or refuses the call outright if any entry used a local path
    instead), so this anchor also pins WHAT was embedded inline, not merely that the field existed.
    Without this, an approved send_email letter could be re-sent with a DIFFERENT inlineImages
    payload and the hash would not change. Every inline_images-less anchor stays byte-identical to
    the pre-fix value."""
    fields = {"to": env["to"], "cc": env["cc"], "text": env["text"]}
    if env.get("bcc"):
        fields["bcc"] = env["bcc"]
    if env.get("attachments"):
        fields["attachments"] = env["attachments"]
    if env.get("inline_images"):
        fields["inline_images"] = env["inline_images"]
    # HARDERMAILGATES1019: a harder-mail send names its account (the From), a
    # non-plain body_format and, for a reply, the original message; they join
    # the canon only when present, so every other anchor stays byte-identical.
    for key in ("account", "reply_to", "body_format"):
        if env.get(key):
            fields[key] = env[key]
    canon = json.dumps(fields, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


# SQLite's unixepoch() only exists from 3.38 (2022-02). The hook runs under
# the HOST's python3, whose bundled sqlite3 can be older than the one node's
# better-sqlite3 carries -- measured 2026-09-02 on the live install: python
# sqlite3 3.37.2, so every such call raised OperationalError. That is
# not a crash the operator ever sees as a version problem: find_and_consume
# raises, the caller turns any DB fault into a fail-closed deny, and the
# message reads "approvals not available" -- i.e. at level 2 a genuinely
# APPROVED letter is refused and the reason looks like a missing approval.
# CI stayed green throughout because its SQLite is newer, so the suite tested
# every host except the one the gate actually runs on.
# strftime('%s') is present in every SQLite that ships a date function; the
# CAST keeps the comparison integer-to-integer against resolved_at.
NOW_S = "CAST(strftime('%s','now') AS INTEGER)"


def find_and_consume(anchor: str):
    """Return (verdict, detail). verdict: 'allowed' (consumed approval id),
    'pending', 'consumed', 'expired', 'none', 'race'. Raises on any DB problem
    -- the caller turns that into a fail-closed deny."""
    if not os.path.exists(DB_PATH):
        raise OSError(f"approvals DB hianyzik ({DB_PATH})")
    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        row = con.execute(
            "SELECT id FROM approvals WHERE category='email_send' AND status='approved'"
            f" AND content_hash=? AND consumed_at IS NULL AND resolved_at >= {NOW_S}-?"
            " ORDER BY resolved_at DESC LIMIT 1", (anchor, WINDOW_S)).fetchone()
        if row:
            # Atomic one-shot: only the UPDATE that flips NULL->now wins.
            cur = con.execute(
                f"UPDATE approvals SET consumed_at={NOW_S}"
                " WHERE id=? AND consumed_at IS NULL", (row[0],))
            con.commit()
            return ("allowed", row[0]) if cur.rowcount > 0 else ("race", row[0])
        for verdict, cond in (
            ("pending", "status='pending'"),
            ("consumed", "status='approved' AND consumed_at IS NOT NULL"),
            ("expired", f"status='approved' AND consumed_at IS NULL AND resolved_at < {NOW_S}-{int(WINDOW_S)}"),
        ):
            hit = con.execute(
                f"SELECT id FROM approvals WHERE category='email_send' AND content_hash=? AND {cond} LIMIT 1",
                (anchor,)).fetchone()
            if hit:
                return (verdict, hit[0])
        return ("none", None)
    finally:
        con.close()


# Upstream's verified-recipient-ledger feature (recipient_ledger.py, LEDGER_SWITCH,
# ledger_gate + its MS365/Bash recipient-extraction helpers) NOT ADOPTED -- same standing
# refusal as the JS twin's addRecipient()/isValidSource() (card afd64623, Cybersec HIGH):
# the source-string format check never verifies the evidence is real, so an agent can
# self-certify any address. Nothing in this file's live gate logic calls ledger_gate.
def deny(msg: str):
    sys.stderr.write(f"EMAIL JOVAHAGYASI KAPU: TILTVA.\n{msg}\n")
    sys.exit(2)


def _load_email_extract():
    """The extractor module, loaded where the gate first needs it
    (HOOKDEPLOAD1008). A module-level import of a broken email_extract.py (a
    syntax error, a conflicted merge) raised before the __main__ net: exit 1,
    which PreToolUse treats as NON-blocking, so the letter went out UNCHECKED.
    Here any load failure is a deny with the reason, and a call that is not a
    send never needs the module."""
    try:
        sys.path.insert(0, _HERE)
        import email_extract
        email_extract.collect_email_envelope  # noqa: B018 -- a stub without it is a load failure
        email_extract.classify_mail_tool  # noqa: B018
    except Exception as exc:  # noqa: BLE001 -- SyntaxError, ImportError, anything: fail-closed
        deny(f"A kapu fuggosege (scripts/hooks/email_extract.py) nem toltheto be ({exc!r}) "
             "-- fail-closed: a level nem mehet ki, amig a modul nem javul.")
    return email_extract


def _load_collect_email_envelope():
    return _load_email_extract().collect_email_envelope


def classify_tool(tool: str):
    """The tool's mail kind (email_extract.classify_mail_tool), or
    "unclassified" when the extractor does not load. Levels 1 and 3 never read
    the letter, so a broken extractor must not change their decision
    (HOOKDEPLOAD1008): such a call is treated as a SEND -- level 1 denies,
    level 3 allows as before, and level 2 meets the extractor's own load deny.
    A manage_email call keeps its operation test, as before the classifier."""
    try:
        sys.path.insert(0, _HERE)
        import email_extract
        return email_extract.classify_mail_tool(tool)
    except Exception:  # noqa: BLE001 -- the level-2 path names the load failure
        return "manage_email" if "manage_email" in tool.lower() else "unclassified"


def scope_kind(tool: str):
    """The kind this gate acts on: the shared classifier, plus the substring
    `manage_email` this gate's scope always matched (a look-alike such as
    manage_emails_bulk stays in scope here, judged by its operation)."""
    kind = classify_tool(tool)
    if kind is None and "manage_email" in tool.lower():
        return "manage_email"
    return kind


def summarize(env: dict) -> str:
    to = ", ".join(env["to"]) or "(nincs)"
    cc = ", ".join(env["cc"]) or "-"
    head = env["text"].replace("\n", " ")[:120]
    extra = ""
    if env.get("attachments"):
        extra += " | Csatolmany: " + ", ".join(f"{a['filename']} ({a['sha256'][:16]})" for a in env["attachments"])
    if env.get("account"):
        extra += f" | Fiok: {env['account']}"
    if env.get("body_format"):
        extra += f" | Formatum: {env['body_format']}"
    if env.get("reply_to"):
        extra += f" | Valasz erre: {env['reply_to'][0]} / uid {env['reply_to'][1]}"
    return f"Cimzett: {to} | CC: {cc} | Szoveg eleje: {head}{extra}"


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        # FAIL-CLOSED, deliberately DIVERGING from the copy gate (Marveen's
        # #1149 review): the copy gate AUDITS and chooses session-liveness on
        # a broken harness payload; this gate AUTHORIZES, and an unreadable
        # payload on a send-matched call must not authorize anything. Loud
        # deny beats a silent fail-open on the one hook whose whole job is
        # the deny. (Costs: a systematically broken harness blocks Bash on
        # the main agent -- visible immediately, which is the point.)
        deny("A hook-payload nem ertelmezheto (nem-JSON stdin) -- fail-closed, "
             "mert ez a kapu ENGEDELYEZ: ertelmezhetetlen hivas nem kaphat engedelyt.")
    tool = str(payload.get("tool_name") or "")
    tool_input = payload.get("tool_input")
    tool_input = tool_input if isinstance(tool_input, dict) else {}

    # MAILCCGATE1016 (upstream, adopted 2026-10-24 during Koteg 19): the owner-CC check,
    # before the level (it applies at every level) and for drafts too. MCP tools only: the
    # Bash senders carry their own owner-CC default (scripts/support-mail/send.py,
    # SUPPORT_OWNER_CC). Runs BEFORE the fork's own deny-by-default scoping below, because it
    # must see draft calls too, and the deny-by-default branch's _EMAIL_SAFE_TOOL_RE early-exit
    # would otherwise let an unchecked draft call through first.
    # Koteg 28: _maybe_ms365_tool(tool) also catches a hyphenated MS365 Graph draft name
    # (create-draft-email, create-reply-draft, ...) that _DRAFT_TOOL's own pattern never aimed
    # at -- without this OR term the owner-CC check was skipped entirely for a Graph draft
    # (measured: email-approval-gate-ms365.test.py's "owner CC on a draft" cases). It also fires
    # for an actual ms365 SEND name (send-mail, reply-mail-message, ...), which is intentional,
    # not a mislabel: owner_cc_missing() (reached either way through this OR) resolves
    # draft-vs-send itself via ms365_tool_kind(tool), and on a BROKEN extractor it fails closed
    # there regardless of which branch of this OR let it in (a plain scope_kind(tool) == "draft"
    # OR term would have missed that broken-extractor case, since scope_kind needs the same
    # broken classifier to say "draft" in the first place; measured: the "broken extractor,
    # owner CC: a Graph draft..." case). send_draft is excluded on purpose: owner_cc_scope's own
    # docstring says "send_draft is neither" (its letter was checked where the draft was
    # written, nothing here to anchor an owner-CC check to), and letting it through as a "draft"
    # made `is_mcp_draft and not is_mcp_send: sys.exit(0)` fire before the dedicated
    # send_draft-nem-horgonyozhato deny further down ever ran (measured regression while fixing
    # the case above: "level 1/2: send-draft-message DENIED" both silently started exiting 0).
    is_mcp_draft = bool(_DRAFT_TOOL.search(tool)) or (
        bool(_MULTIPLEX_TOOL.search(tool)) and _is_explicit_draft(tool_input)) or (
        _maybe_ms365_tool(tool) and scope_kind(tool) != "send_draft") or (
        _update_draft_has_recipients(tool, tool_input))
    # GMAILCONNECTOR914-class gap, caught here too (card 2337e4b0 delta on MAILCCGATE1016):
    # _SEND_TOOL only matches literal send[-_]email/manage_email by name, so a connector
    # reply/forward/send_message (mcp__claude_ai_Gmail__reply, no "send"/"email" substring)
    # skipped the owner-CC check entirely and could reach level 3's plain allow with no copy
    # to the owner. Scoped to the bare verbs GMAILCONNECTOR914 itself named (reply/forward/
    # send_message and their aliases) -- NOT the whole "not in _EMAIL_SAFE_TOOL_RE" surface,
    # which also catches update_draft (a draft edit, not a send; see the dedicated test for it).
    #
    # Koteg 23a (upstream #1995): vendor/gmail-mcp-fork prepends a version prefix to the bare
    # tool name verbatim (v2_reply_all, v2_send_message, ...), so the EXACT match this regex
    # used to require missed every prefixed connector send -- is_connector_send came back False,
    # so the OWNER-CC copy requirement was skipped for that one call (the send itself was still
    # blocked/needed approval regardless, via the _EMAIL_SERVER_RE deny-by-default branch below
    # -- measured directly against this fork's own regexes, not assumed from upstream's prose;
    # neither mcp__gmail__v2_reply_all nor mcp__server-gmail-autoauth-mcp__reply_all bypasses
    # that branch).
    #
    # Cybered NO-GO 28354 F2: END-anchoring (the comment above used to say "so a prefix no
    # longer hides the verb") was itself incomplete -- it hides the verb from the OTHER side.
    # mcp__gmail__forward_get_x: "forward" sits in the PREFIX, "get_x" is the trailing shape, so
    # an end-anchored verb check never finds "forward" at all, is_connector_send stays False,
    # the owner-CC requirement is skipped, and at level 3 the call reaches the plain allow with
    # no check whatsoever (not even the lesser "unnecessary owner-CC requirement" the old comment
    # assumed). Matched as a token ANYWHERE now (start, middle or end, delimited by "_" or string
    # boundaries) -- the file's own stated direction ("only costs an unnecessary owner-CC
    # requirement, never a widened ALLOW") applies just as well to a token found mid-name.
    _CONNECTOR_SEND_VERB_RE = re.compile(r"(?:^|_)(?:reply_all|replyall|reply|forward|send[-_]?message)(?:_|$)", re.I)
    # Second OR term (scope_kind == "connector_send"): an off-brand server name
    # (mcp__workspace__send_gmail_message) has no "gmail"/"resend" for _EMAIL_SERVER_RE to find at
    # all -- measured live, that left the owner-CC check off AND the send itself unrequired-of-
    # approval (see the matching fallback a few lines below). classify_tool fails closed on a
    # broken extractor (returns "unclassified", never "connector_send"), so this OR term can only
    # add scope, never remove it.
    # F2 (card f532db2a, WhiteHat GO 24657): the verb pattern only spells send[-_]?message with
    # an optional hyphen; reply_all/replyall/reply/forward are underscore-only, so a hyphenated
    # connector name (reply-all) missed this check while a hyphenated send-message did not.
    # manage_email already normalises "-" to "_" before matching its own operation names
    # (_is_explicit_draft's sibling checks); do the same here before searching.
    is_connector_send = bool(_EMAIL_SERVER_RE.search(tool)) and bool(
        _CONNECTOR_SEND_VERB_RE.search(_bare_tool_name(tool).replace("-", "_")))
    is_connector_send = is_connector_send or scope_kind(tool) == "connector_send"
    # Koteg 24 (card 57044a66, HARDERMAILGATES1019 follow-up): owner_cc_scope()'s own
    # _OWNER_CC_SEND_FALLBACK (send_mail(_auto)$) was added for exactly this -- a broken
    # email_extract.py returns "unclassified" for mcp__harder-mail__send_mail (it has no
    # "manage_email" substring for classify_tool's own except-branch fallback), so neither
    # scope_kind() == "connector_send" above nor _SEND_TOOL below ever fires for it, and the
    # owner-CC check was silently skipped at every level. owner_cc_scope() itself is never
    # called anywhere else in this file (measured by grep) -- wiring its fallback regex in
    # here directly, bare-verb like the connector check above, rather than routing through
    # the unused function and risking a second, diverging path.
    is_connector_send = is_connector_send or bool(re.search(r"send_mail(_auto)?$", tool, re.I))
    is_mcp_send = is_connector_send or (bool(_SEND_TOOL.search(tool)) and not (
        _MULTIPLEX_TOOL.search(tool) and not manage_email_is_send(tool_input)))
    # Koteg 23a: an off-brand server name (mcp__workspace__send_gmail_message) is classified
    # "send_email" by scope_kind but matches NEITHER is_connector_send (not a bare verb) NOR
    # _SEND_TOOL (no "send_email"/"manage_email" substring -- "send_gmail_message" is a
    # different word) -- without this OR term the owner-CC check was skipped AND (see the
    # matching `else` branch further down) the level gate itself never required approval.
    is_mcp_send = is_mcp_send or scope_kind(tool) == "send_email"
    if is_mcp_draft or is_mcp_send:
        owner = owner_cc_address()
        if owner:
            # Koteg 28: `tool=` is required here -- owner_cc_missing only reads the nested
            # Graph (ms365) recipient fields when it can see the tool name (_maybe_ms365_tool);
            # without it, a Graph call's owner-in-ccRecipients fell through to the flat to/cc/bcc
            # read, found nothing at that (wrong) path, and denied as "missing" even when the
            # owner WAS in ccRecipients (measured: email-approval-gate-ms365.test.py's
            # ccRecipients-passes case).
            if owner_cc_missing(tool_input, owner, tool=tool):
                what = "piszkozat" if is_mcp_draft and not is_mcp_send else "level"
                no_fields = not any(tool_input.get(f) for f in ("to", "cc", "bcc"))
                if no_fields and tool_input.get("messageId"):
                    # A messageId-addressed reply/forward has no recipient field at
                    # all, so "put the owner in cc" cannot be followed there.
                    how = (f"Ez a hivas az eredeti uzenetre valaszol (messageId), cimzett-mezo "
                           f"nelkul, igy a cc nem adhato hozza. Valaszolj send_email-lel: "
                           f"threadId / inReplyTo + a teljes boritek (to, subject, body), "
                           f"a cc-ben {owner}.")
                else:
                    how = f"Tedd a cc-be ({owner}), aztan kuldd ujra."
                deny(f"A gazda masolata hianyzik: a {what} cimzettjei kozott (to, cc, bcc) "
                     f"nincs ott a(z) {owner} cim.\n{how}\nA gazda minden kimeno "
                     "levelrol masolatot ker (MAIL_OWNER_CC az install .env-jeben).")
    if is_mcp_draft and not is_mcp_send:
        sys.exit(0)

    if _EMAIL_SERVER_RE.search(tool):
        # Deny-by-default: everything on a gmail__/resend__ server is in scope unless it is
        # an explicit read/draft op -- see _EMAIL_SAFE_TOOL_RE above. Fork-only (card 498d53c1);
        # upstream's tree has no _EMAIL_SERVER_RE/_EMAIL_SAFE_TOOL_RE at all, so this branch is
        # kept in full rather than taking upstream's structure, which would have silently
        # dropped it.
        if _EMAIL_SAFE_TOOL_RE.search(_bare_tool_name(tool)):
            sys.exit(0)
    elif _SEND_TOOL.search(tool):
        # A multiplexer tool is in scope only when the call is a send; a search,
        # a read or a draft is not what email_send levels.
        if _MULTIPLEX_TOOL.search(tool) and not manage_email_is_send(tool_input):
            sys.exit(0)
    elif tool == "Bash":
        cmd = str(tool_input.get("command") or "")
        if not _load_is_send_invocation()(cmd):
            sys.exit(0)
    else:
        # Koteg 23a (upstream #1995): none of the three branches above matched --
        # _EMAIL_SERVER_RE needs "gmail"/"resend" IN THE SERVER NAME, which an off-brand
        # multiplexer (mcp__workspace__send_gmail_message, mcp__workspace__draft_gmail_message,
        # or a bare reply_all/send_message/forward on any other server name) never has. Measured
        # live: without this branch such a call fell through to the level check unclassified,
        # and at level 3 that is an unconditional ALLOW with no owner-CC and no approval ever
        # required -- a full bypass, not just a narrowed owner-CC check. Falls back to the shared
        # classifier (fail-closed: a broken email_extract.py returns "unclassified", treated as
        # in-scope here, same direction as the existing level-2 envelope-load deny).
        #
        # Koteg 28 (upstream baeb14a79): the incoming else-branch here called ledger_gate(),
        # a function this file already rejected elsewhere (see the "ledger_gate ... NOT ADOPTED"
        # standing note above, card/decision unchanged) because it lets a Bash/MCP caller
        # self-certify any address -- not re-adopted here either, same reasoning.
        if scope_kind(tool) in (None, "draft"):
            sys.exit(0)  # not a send, or a safe draft write

    level, note = read_email_level()
    prefix = f"({note})\n" if note else ""
    if level >= 3:
        sys.exit(0)
    if tool == "Bash":
        prefix += draft_hint_note(cmd, payload.get("cwd"))
    if level <= 1:
        deny(prefix +
             "Az email_send autonomia-szint 1 (csak jelez): a kuldes tiltott.\n"
             "Jelezd a gazdanak inter-agent uzenettel vagy a dashboardon; a szint "
             "emelese a store/autonomy-config.json-ban a gazda dontese.")
    if re.search(r"send[-_]draft", tool, re.I):
        # The call carries only a draftId: the gate sees neither the recipient
        # nor the text, so there is nothing an approval could be anchored to.
        # This deny fires BEFORE the shared classifier (email_extract.py) is ever
        # consulted -- the gmail__/resend__ deny-by-default branch above short-circuits
        # send_draft unconditionally, broken classifier or not. Named here anyway (Koteg
        # 23a, upstream #1995's broken-classifier test) so the message stays accurate about
        # where the real classification would have happened had this path not already decided.
        # Koteg 28: hyphen too -- classify_mail_tool normalizes "-" to "_" before matching
        # MS365's hyphenated names (send-draft-message), so a Graph send-draft reaches
        # "send_draft" kind there, but used to reach THIS underscore-only regex unmatched
        # and fall through to the generic classifier-unreadable deny instead (measured:
        # email-approval-gate-ms365.test.py's send-draft-message case).
        deny(prefix +
             "email_send level 2 (CHECK-BEFORE-SEND): a send_draft nem horgonyozhato. "
             "A hivas csak egy draftId-t visz, a piszkozat cimzettjet es szoveget a kapu "
             "nem latja, igy nincs mihez jovahagyast kotni (email_extract.py classify_mail_tool "
             "sem segit itt: a draftId-only hivasnak nincs tartalma, amit osztalyozni lehetne).\n"
             "Kuldd a levelet send_email-lel, TELJES boritekkal (to + cc + bcc + subject + "
             "body, ugyanaz, ami a piszkozatban van): arra a kapu kiadja a tartalom-horgonyt, "
             "azzal kerj jovahagyast, es a jovahagyas utan ugyanaz a hivas atmegy.")

    # level 2: CHECK-BEFORE-SEND
    env = _load_collect_email_envelope()(tool, tool_input)
    if env["unreadable_reason"]:
        deny(prefix +
             f"A level nem horgonyozhato: {env['unreadable_reason']}.\n"
             "Fail-closed: tedd a hivast determinisztikusan olvashatova (inline "
             "--to/--cc/--subject/--body vagy MCP-mezok, shell-valtozo NELKUL), "
             "aztan kuldd ujra.")
    if not env["text"].strip():
        deny(prefix + "A hivasbol nem nyerheto ki level-szoveg -- fail-closed.")
    if not env["to"]:
        deny(prefix +
             "A hivasbol nem nyerheto ki cimzett (a horgony a cimzettet is fedi).\n"
             "Hasznalj explicit --to flaget vagy MCP to-mezot, aztan kuldd ujra.")

    # The standing list is checked BEFORE the anchor, and only here -- i.e.
    # only at level 2. Level 1 stays a hard deny: "signal only" must not have a
    # back door, and the owner's plan is to sit at 2. Level 3 never reaches
    # this point at all.
    standing, standing_note = read_standing()
    if standing_note:
        prefix = prefix + f"({standing_note})\n"
    # A call that names its original (a connector reply, reply_all or forward)
    # is never a standing-list send, whatever `to` says: the letter reaches the
    # original's sender or participants, or carries the original's content,
    # none of which this gate read. The envelope only shows the messageId as a
    # `to` token when `to` is empty, so this is decided on the call itself
    # (PR #2098 review: messageId + a listed `to` -> exit 0 at level 2).
    hit = None if tool_input.get("messageId") else standing_match(env, standing)
    if hit:
        # The list makes the address a CANDIDATE; only the owner's one-time
        # approval makes it live. Checked before the trace, because an address
        # that is not live has no approval-free send to record.
        try:
            live, live_detail = standing_authorized(hit)
        except Exception as exc:  # noqa: BLE001 -- unreachable DB is fail-closed
            deny(prefix +
                 f"email_send level 2: {hit} rajta van az allando cimzett-listan, de az "
                 f"elesitese nem ellenorizheto ({exc!r}) -- nem-eldontheto, ezert "
                 "fail-closed TILTVA. Ha a dashboard/DB helyreallt, kuldd ujra.")
        if not live:
            deny(prefix +
                 f"email_send level 2: {hit} szerepel az allando cimzett-listan, DE NINCS "
                 f"ELESITVE -- {live_detail}.\n"
                 "Egy cim attol valik elese, hogy a gazda EGYSZER jovahagyta, NEM attol, "
                 "hogy felkerult a listara. A felvetel javaslat, az elesites dontes.\n"
                 f"Cim-horgony (sha256): {standing_anchor(hit)}\n"
                 "Elesites KERESE: POST /api/approvals a sajat agent_id-ddal, "
                 f'category="{STANDING_CATEGORY}", content_hash=a fenti cim-horgony, '
                 "action_description=melyik cimet es miert. A dontes a gazdae: a sajat "
                 "keresedet NE hagyd jova.\n"
                 "Addig ez a level a szokasos, level-enkenti jovahagyasi uton mehet.")
        # The trace is part of the AUTHORISATION here, not a side effect of it:
        # this is the one allow-path with no human deciding on THIS letter, so a
        # send that cannot be recorded does not go out at all.
        try:
            owner_gap = standing_trace(hit, env)
        except OSError as exc:
            deny(prefix +
                 f"email_send level 2: {hit} rajta van az allando cimzett-listan, DE a "
                 f"kuldes nem rogzitheto ({exc!r}) -- fail-closed TILTVA.\n"
                 "A lista az egyetlen ut, amin emberi dontes nelkul megy ki level, ezert "
                 f"a NYOMA a feltetele: ha a {os.path.basename(STANDING_LOG)} nem irhato, "
                 "a jog sem all. Tedd irhatova, aztan kuldd ujra.")
        note = ("A kuldes a gazda napi naplojaba is bekerult."
                if owner_gap is None else
                f"FIGYELEM: a gazdat NEM sikerult ertesiteni ({owner_gap}). A helyi "
                f"{os.path.basename(STANDING_LOG)} rogzitette a kuldest ES az ertesites "
                "hianyat is, de a gazda ettol meg nem tud rola -- ha a level fontos, "
                "szolj neki a csatornan.")
        print(json.dumps({"systemMessage":
            f"email-approval-gate: {hit} allando cimzett, a kuldes jovahagyas nelkul "
            f"mehet. Minden mas cimzett tovabbra is jovahagyas-koteles. {note}"}))
        sys.exit(0)

    anchor = content_anchor(env)
    try:
        verdict, detail = find_and_consume(anchor)
    except Exception as exc:  # noqa: BLE001 -- DB unreachable is fail-closed, not no-right
        deny(prefix +
             f"A jovahagyasok nem elerheto(k) ({exc!r}) -- nem-eldontheto, ezert "
             "fail-closed TILTVA. Ha a dashboard/DB helyreallt, kuldd ujra.")

    if verdict == "allowed":
        print(json.dumps({"systemMessage":
            f"email-approval-gate: jovahagyas {detail} felhasznalva (egyszer-hasznalatos), a kuldes mehet."}))
        sys.exit(0)

    reasons = {
        "pending": f"A(z) {detail} jovahagyas meg FUGGOBEN van -- varj a gazda donteseig, aztan kuldd ujra.",
        "consumed": f"A(z) {detail} jovahagyas MAR FEL LETT HASZNALVA (egyszer-hasznalatos) -- uj jovahagyas kell.",
        "expired": f"A(z) {detail} jovahagyas IDOABLAKA lejart ({WINDOW_S // 60} perc) -- uj jovahagyas kell.",
        "race": "A jovahagyast egy parhuzamos kuldes hasznalta fel -- uj jovahagyas kell.",
        "none": "Ehhez a levelhez NINCS jovahagyas.",
    }
    deny(prefix +
         f"email_send level 2 (CHECK-BEFORE-SEND). {reasons[verdict]}\n"
         f"Tartalom-horgony (sha256; to+cc+bcc+targy+torzs): {anchor}\n"
         f"{summarize(env)}\n"
         "Jovahagyas kerese: POST /api/approvals a sajat agent_id-ddal, "
         'category="email_send", content_hash=a fenti horgony, action_description='
         "az olvashato osszefoglalo (cimzett + targy + torzs eleje).\n"
         "Jovahagyas UTAN PONTOSAN ugyanezt a hivast kuldd ujra -- a horgony csak "
         "byte-azonos levelre egyezik, es a jovahagyas egyszer hasznalhato, "
         f"{WINDOW_S // 60} percig ervenyes.\n"
         "Ha ez visszatero, EGY cimzettnek szolo level (tipikusan a gazda sajat "
         "ertesitese), a gazda beallithatja a cimet allando cimzettnek. KERD TOLE "
         "a csatornan es vard meg a valaszat. A beallitast MAGAD NE vegezd el: ez "
         "a kapu sajat korlatja, es egy korlatot nem a korlatozott old fel.")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 -- deliberate fail-closed net
        # Same contract as the copy gate: an unhandled crash would exit 1,
        # which PreToolUse treats as NON-blocking -- the send would run
        # unchecked. On this gate every matched path is a send path, so
        # blocking is always the safe failure mode.
        sys.stderr.write(
            f"EMAIL JOVAHAGYASI KAPU: TILTVA, belso hiba a vizsgalat kozben ({exc!r}).\n"
            "Fail-closed: tedd vizsgalhatova a hivast, aztan kuldd ujra.\n")
        sys.exit(2)
