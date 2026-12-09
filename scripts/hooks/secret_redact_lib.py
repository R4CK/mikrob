"""Shared secret-shape pattern list for the fleet's two Bash-adjacent redactors
(activity_memory_capture.py's PostToolUse memory capture and bash-egress-guard.py's
command-line log line), so the two cannot drift apart on which shapes they catch.

Card c1dee01d (Beacon redaction-corpus diff, delta round): CYBERED NO-GO 43854 F-2 measured
that bash-egress-guard.py and activity_memory_capture.py disagreed (AKIA/JWT/DB-URL-password/
labelled-KV redacted by one, leaked by the other) because each file kept its OWN, independently
hand-maintained pattern list. Extracting the list here and having BOTH files import it (see
`SECRET_PATTERNS_EGRESS`/`SECRET_PATTERNS_CAPTURE` below) makes drift structurally impossible on
every OTHER rule: there is one list body, not two independently hand-maintained copies. Round 12
(MIKROB-DONTES 44041) carves out exactly one rule -- the generic key=value quoted arm -- where the
two hooks now INTENTIONALLY differ, by name, instead of drifting silently.

Each caller keeps its OWN redaction loop and its OWN placeholder spelling
(`[REDACTED]` vs `<redacted>`) -- only the pattern LIST is shared, not the substitution function,
so neither file's existing selftest fixtures (which assert the exact placeholder string) needed
to change.
"""
import re

# Split in two (card c1dee01d delta round 8, CYBERSEC 43969 B-1c) so `redact()` below can splice
# the stateful `_redact_auth_param_list` step in at the exact point the old flat-list entry used
# to sit, preserving the original pattern ORDER (a cosmetic AWS4 Credential=/Signature= rule
# interaction with the generic labelled-KV rule a few entries up depends on that order; see that
# rule's own comment). `SECRET_PATTERNS_EGRESS`/`SECRET_PATTERNS_CAPTURE` (defined further down as
# the concatenation of both halves, per hook) are kept for any caller that still wants the flat
# pattern list itself; the two Bash hooks no longer iterate either directly -- they call
# `redact()`.
def _generic_kv_pattern(whitespace_free):
    """Build the generic key=value secret rule's compiled pattern. `whitespace_free=True` gives
    the egress-hook variant (round 10 shape: no whitespace inside the quoted content, so the
    match can never cross a shell-argument boundary); `whitespace_free=False` gives the
    capture-hook variant, byte-for-byte develop's own pattern for this rule (see
    activity_memory_capture.py on develop) -- see the two variant constants' own comment below
    for why the hooks now intentionally diverge on this one rule.

    The egress variant's BARE (unquoted) arm also excludes a pipe, parens, angle brackets and a
    backtick, not just round 10's
    `,;&` (measured in this round: a glue character round 10 never swept -- `)`, `>`, a pipe, a
    backtick -- lets the bare run's OWN charset glom a following shell operator plus the next
    argument onto the match, e.g. `">/etc/passwd` is 13 non-excluded chars with no whitespace in
    it, so the bare alt happily consumes the whole file path. This only ever LOOKED safe for `|`
    and `)` in a short probe because the glued word after them happened to be short enough to hit
    a space before reaching the real tail -- an accident of word length, not a guarantee. Since
    develop's egress hook has no rule here at all (full visibility always), any such swallow is a
    regression there, so the bare arm must stop at every shell metacharacter, not only the three
    round 10 happened to list. The capture variant's bare arm is left untouched (develop parity:
    develop has the exact same `,;&`-only gap in its own capture-hook pattern, so narrowing it
    here would stop being byte-equal to develop, which is this variant's whole point)."""
    if whitespace_free:
        value_alt = r'(?:"(?:[^\s"\\]|\\\S)*"|\'(?:[^\s\'\\]|\\\S)*\'|[^\s,;&|()<>`]{6,})'
    else:
        value_alt = r'(?:"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|[^\s,;&]{6,})'
    return re.compile(
        r'(?i)((?:token|secret|password|passwd|pwd|pass|api[_\-]?key|apikey|auth|credential|'
        r'private[_\-]?key|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|client[_\-]?secret|'
        r'secret[_\-]?key|cookie|signature|aws[_\-]?secret[_\-]?access[_\-]?key)\s*[=:]\s*)'
        + value_alt
    )


# Round 12 (MIKROB-DONTES 44041 on CYBERSEC NO-GO 44040, the last round on this rule family):
# rounds 10/11 both tried to find ONE grammar for the generic key=value rule's quoted arm that
# satisfies every hook at once. Cybersec measured that none can: under round 11's negative
# lookahead, B-1f (an empty quoted value followed by a non-space glue character -- `;`, `&&`,
# `|`, `)`, `>`, a glued word) swallowed the tail on 1056/1056 sweep rows in BOTH hooks (the
# lookahead only inspects the character right after the OPENING quote, so once that character is
# non-whitespace the lookahead passes and the restored whitespace-permissive content can still
# cross a shell-argument boundary to a later, unrelated closing quote); and C-1, a quoted secret
# that STARTS with whitespace, was left completely unredacted on 132/132 rows (the same lookahead
# blocks the quoted arm from engaging at all there). Cybersec also measured that no single
# quote-pairing grammar closes both bars for every crafted tail (two rows always fail one side).
#
# MikroB's ruling: stop unifying the two hooks on this one rule, and give each hook back its own
# pre-card floor instead of a shared grammar that makes something worse everywhere:
#   - egress hook: round 10's whitespace-free closed-quote arm (`_generic_kv_pattern(True)`).
#     Measured by cybersec, in memory: the F-1 row AND all 6 non-space glue rows (`;`, `&&`, `|`,
#     `)`, a redirect, a glued word) keep -d/--data-binary, the file and the URL fully visible,
#     equal to develop's egress hook (which has no dedicated rule here at all, so it never
#     swallows). Mechanism: excluding whitespace from the quoted content means the match can
#     never cross the space that separates one shell argument from the next, REGARDLESS of what
#     non-space character happens to sit right after the opening/closing quote -- so this one
#     grammar closes the F-1 swallow AND every B-1f glue variant at once, with no lookahead
#     needed. Accepted floor, unchanged from round 10: a whitespace-containing secret here only
#     has its first word hidden (still strictly better than develop's egress hook, which has no
#     rule for this family and hides nothing).
#   - capture hook: develop's OWN pattern for this rule, byte-for-byte (`_generic_kv_pattern(False)`
#     reproduces activity_memory_capture.py's pattern on develop exactly, minus nothing -- no
#     whitespace exclusion, no lookahead). Byte-equal to develop by construction, so neither
#     direction is a regression: a whitespace-containing secret, INCLUDING one starting with
#     whitespace (C-1), is fully redacted, same as develop; an empty value before its own
#     shell-token-closing quote still swallows the tail, same as develop -- that swallow is a
#     PRE-EXISTING develop behaviour in the capture hook (confirmed in round 10, CYBERED 44021:
#     "develop's capture hook already swallowed them"), not something this card introduced, and
#     not this card's job to fix (MIKROB-DONTES 44021/44026's own distinction between a
#     regression vs develop and a pre-existing develop behaviour).
# The round-11 negative lookahead is removed entirely -- with it gone, the round-11 single-quote
# pin gap (CYBERSEC 44040 LOW) disappears too, since there is no lookahead left to have a gap in.
_GENERIC_KV_EGRESS_PAT = _generic_kv_pattern(whitespace_free=True)
_GENERIC_KV_CAPTURE_PAT = _generic_kv_pattern(whitespace_free=False)


def _patterns_before_auth_param_list(variant):
    """Build the pre-auth-param-list pattern sequence for ONE hook. `variant` is `'egress'` or
    `'capture'` -- every entry except the generic key=value rule (index 2) is shared between the
    two hooks unchanged; only that one rule's compiled pattern differs, per the round-12 ruling
    above. Returns a fresh list each call so a caller mutating one hook's list via index (the
    selftests' mutant-swap convention) can never affect the other hook's list."""
    if variant == 'egress':
        generic_kv = _GENERIC_KV_EGRESS_PAT
    elif variant == 'capture':
        generic_kv = _GENERIC_KV_CAPTURE_PAT
    else:
        raise ValueError(f"unknown variant: {variant!r} (expected 'egress' or 'capture')")
    patterns = list(_PATTERNS_BEFORE_AUTH_PARAM_LIST_COMMON)
    patterns[2] = generic_kv
    return patterns


_PATTERNS_BEFORE_AUTH_PARAM_LIST_COMMON = [
    # PEM private-key block. BOUNDED BY CHARSET, not just length (card c1dee01d delta round 2,
    # CYBERED 43902 F-3): a length-only cap (`[\s\S]{0,4096}`) only helps once the injected
    # marker's run-on text is LONGER than the cap -- a NORMAL-length injected opening marker
    # echoed into a single-quoted string, followed by a chained `curl` command, still ate the
    # chained command, because `[\s\S]` matches the closing quote, the `;` and everything after
    # it too. A real PEM body is base64 (+ whitespace for line wraps); it never contains a quote,
    # `;`, `&`, `|` or a dash run, so restricting the no-END arm to the base64 alphabet lets the
    # match stop at the injected marker's closing quote/semicolon on its own, with the 4096 cap
    # kept only as a defence-in-depth backstop for a real, very long key body.
    re.compile(
        r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----'
        r'(?:[\s\S]{0,4096}?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[A-Za-z0-9+/=\s]{0,4096})'
    ),
    # Authorization: Bearer <token>
    re.compile(r'(?i)(bearer\s+)[A-Za-z0-9+/=_\-\.]{8,}'),
    # key=value / key: value secret-shaped pairs. No \b before the key name on purpose: this is
    # what already catches PGPASSWORD=/MYSQL_PWD=/GITHUB_TOKEN=/X-Api-Key:/Cookie: as substrings
    # ending in password/pwd/token/api-key/cookie respectively (measured, card c1dee01d delta
    # round: these leaked in bash-egress-guard.py only because that file never had this pattern at
    # all, not because the pattern itself needs a labelled-KV special case).
    #
    # INDEX 2 IS A PLACEHOLDER, overwritten per-hook by `_patterns_before_auth_param_list()` above
    # (round 12, MIKROB-DONTES 44041): rounds 10/11 tried one shared grammar for this rule's
    # quoted arm and measured it cannot satisfy both hooks (see that function's own comment for
    # the full history and the two variants' rationale). The entry placed here is never used as
    # redact()'s actual rule; `_patterns_before_auth_param_list(variant)` always replaces it with
    # `_GENERIC_KV_EGRESS_PAT` or `_GENERIC_KV_CAPTURE_PAT`. Kept as the develop-parity shape so a
    # reader scanning this list top-to-bottom still sees a plausible, non-broken pattern at this
    # position rather than `None`.
    _GENERIC_KV_CAPTURE_PAT,
    # JSON-quoted key/value pairs.
    re.compile(
        r'(?i)("(?:token|secret|password|passwd|pwd|api[_\-]?key|apikey|auth|credential|'
        r'private[_\-]?key|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|client[_\-]?secret)'
        r'"\s*:\s*")[^"]*(?=")'
    ),
    # Single-quoted key/value pairs (Python dict-repr shape).
    re.compile(
        r"(?i)('(?:token|secret|password|passwd|pwd|api[_\-]?key|apikey|auth|credential|"
        r"private[_\-]?key|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|client[_\-]?secret)"
        r"'\s*:\s*')[^']*(?=')"
    ),
    # mysql/psql bare (no-space) `-pVALUE` password flag, ANCHORED to the two commands that
    # actually use `-p` this way (card c1dee01d delta round, CYBERED F-4 / QA2 43851): the
    # previous, unanchored `-p(?=\S)` redacted `find . -print`, `tar -pxvf foo.tar` and
    # `chmod -u+x file` (that one via the sibling -u rule) wherever they occurred, because a bare
    # flag check has no idea which COMMAND it is attached to. Anchoring to the command name within
    # the same simple command (bounded to 60 chars and stopping at `;`/`&`/`|`/newline, so it
    # cannot reach across into an unrelated later command) fixes the false positive while keeping
    # the real mysql/psql password redaction. `ssh -p2222`, `docker run -p8080:80`, `mkdir -p/x`
    # are all safe: none of them is preceded by `mysql`/`psql` in the same simple command.
    # `(?<!\S)` (not preceded by a non-space char), not just `(?<!-)`: the earlier `(?<!-)` guard
    # still matched the "-u" INSIDE `--proxy-user` (preceded by "y", not "-"), which stole the
    # match away from the dedicated `--proxy-user` rule below and let the password after it
    # survive untouched (measured, card c1dee01d delta round self-test). Requiring the character
    # immediately before the flag to be whitespace/start-of-string (a real flag position) excludes
    # any mid-word "-u"/"-p" substring, not only one glued to another hyphen.
    # Extended (card c1dee01d delta round 3, CYBERSEC 43912 F-2) to the other CLI tools whose
    # glued `-pVALUE` is unambiguously a credential, measured leaking in the OLD (unanchored)
    # version and still leaking here before this extension: mysqldump/mysqladmin/mariadb (the
    # mysql family's own sibling binaries), mongo/mongodump/mongorestore/mongoexport/mongoimport
    # (same `-p` convention), sshpass (`sshpass -pVALUE ssh ...`), and the archiver tools
    # 7z/7za/7zr/unrar (`-pVALUE` sets the archive password). None of these tools uses `-p` for
    # anything else, so no new false positive is introduced (unlike `docker`, see the dedicated
    # rule below). Window widened from 60 to 200 (CYBERSEC measured a real, legitimate mysql
    # invocation -- long-form flags like `--default-character-set=utf8mb4 --ssl-mode=REQUIRED`
    # before `-pVALUE` -- leaking past the old 60-char window at 79 chars); still stops at an
    # unquoted `;`/`&`/`|`/newline, so it can never reach into an unrelated later command.
    re.compile(
        r'(\b(?:mysql|psql|mysqldump|mysqladmin|mariadb|mongo|mongodump|mongorestore|'
        r'mongoexport|mongoimport|sshpass|7z|7za|7zr|unrar)\b'
        r'(?:(?!;|&|\||\n).){0,200}?(?<!\S)-p)(?=\S)(\S+)'
    ),
    # `docker login -pVALUE`: `docker` alone is NOT anchored the way the tools above are, because
    # `docker run -p8080:80` uses the same bare `-p` for port mapping, not a credential (the exact
    # false positive the F-4 fix excluded). Requiring the literal `login` subcommand between the
    # command name and the flag (within its own 20-char sub-window) keeps `docker run -p...` safe
    # while still catching the credential case.
    re.compile(
        r'(\bdocker\b(?:(?!;|&|\||\n).){0,20}?\blogin\b(?:(?!;|&|\||\n).){0,200}?(?<!\S)-p)'
        r'(?=\S)(\S+)'
    ),
    # curl/docker bare (no-space) `-uVALUE`/`-UVALUE` credential flag, same anchoring reasoning.
    # `-U` is curl's shorthand for `--proxy-user`; wget also defines `-U` but for `--user-agent`
    # (a string, not a credential), which is why this is anchored to curl/docker and not global.
    # `smbclient` is added here too (card c1dee01d delta round 4, CYBERSEC 43936 HC-1(b)): its
    # glued `-Uuser%pass` form carries the password after a literal `%`, in the same bare-flag
    # position as curl/docker's `-u`/`-U` -- the whole glued value (user%pass) is redacted, same
    # as the curl/docker case, rather than trying to split on `%`. `rpcclient` added (card c1dee01d
    # delta round 5, CYBERED 43948 non-blocking INFO): same Samba-suite glued `-Uuser%pass` flag.
    re.compile(r'(\b(?:curl|docker|smbclient|rpcclient)\b(?:(?!;|&|\||\n).){0,60}?(?<!\S)-[uU])(?=\S)(\S+)'),
    # curl's long-form `--proxy-user user:pass` / `-U user:pass` (WITH a space) and `--proxy-user=`.
    # `--proxy-user` is an unambiguous flag name (no other tool overloads it), so this one needs no
    # command anchor; `-U` WITH a space is anchored to curl/smbclient for the same wget-collision
    # reason as the no-space rule above (smbclient's `-U user%pass` WITH a space, card c1dee01d
    # delta round 5, CYBERED 43948 non-blocking INFO, is the same shape as curl's `-U user:pass`).
    re.compile(
        r'(--proxy-user[= ]|\b(?:curl|smbclient)\b(?:(?!;|&|\||\n).){0,60}?-U\s+)'
        r'(?:"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|\S+)'
    ),
    # Generic flag/scheme rule, everything else. `(?i:...)` on the Authorization alternative only
    # (card c1dee01d delta round, CYBERED F-1): the old `[Aa]uthorization:` character class covers
    # the first letter only, so an ALL-CAPS header word was never matched -- the class requires the
    # REST of the word to be lowercase too, which an all-caps spelling is not. `-u\s+` is left as
    # the pre-existing, unanchored, accepted-tradeoff form (QA2 43851: already misfires identically
    # on `sort -u`/`uniq -u`/`diff -u` before this card; not this card's regression to fix).
    # EXCLUDE digest/hawk/aws4-hmac-sha256 (card c1dee01d delta round 2, CYBERED 43902 F-3): this
    # rule's bare `\S+` value branch is unbounded and ran BEFORE the dedicated auth-param-list rule
    # below, eating through an injected marker's closing quote AND the following `;` (both are
    # non-whitespace) before the dedicated rule ever got a chance to see that separator -- the
    # dedicated rule's own charset bound then had nothing left to stop at. Those three schemes
    # belong exclusively to the dedicated rule; the negative lookahead keeps this one out of their
    # way instead of racing it.
    re.compile(
        r'(-u\s+|--user[= ]|--password[= ]|--pass[= ]|--http-password[= ]|'
        r'--passphrase[= ]|--token[= ]|'
        r'--oauth2-bearer[= ]|(?i:authorization:\s*(?!digest|hawk|aws4-hmac-sha256)\S+\s+))'
        r'(?:"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|\S+)'
    ),
]

# Authorization schemes whose credential is a comma-separated auth-param list (Digest, Hawk,
# AWS4-HMAC-SHA256): applied by `_redact_auth_param_list` below, spliced into `redact()` at
# exactly this point in the original pattern order (card c1dee01d delta round 8, CYBERSEC 43969
# B-1c; structural fix in round 9, CYBERED 43992 B-1d). This is NOT a plain regex entry any more,
# because the value grammar needs to be tried as one unit against the whole comma-separated list
# -- see `_redact_auth_param_list` / `_VALUE_RE` below.

_PATTERNS_AFTER_AUTH_PARAM_LIST = [
    # Bare `Authorization: <value>` with no scheme word.
    re.compile(r'(?i)(authorization:\s*)[A-Za-z0-9+/=_\-\.]{8,}'),
    # GitHub / Anthropic / OpenAI / Slack / Stripe / HashiCorp vendor prefixes (npm_/hf_ handled by
    # their own anchored rules below -- card c1dee01d delta round F-5). `xox[abeposr]-` (card
    # c1dee01d delta round, CYBERED F-1) replaces the old enumerated xoxb-/xoxp-/xoxs- list:
    # Beacon's own corpus (pkg/asymptoteobserve/privacy.go, read-only reference) carries the full
    # `a|b|e|p|o|s|r` family; `xoxe-` (Slack enterprise grant token) specifically leaked and is now
    # covered along with xoxa-/xoxo-/xoxr-.
    re.compile(
        r'(ghp_|ghc_|gho_|ghu_|ghs_|github_pat_|sk-|sk-ant-|sk_live_|sk_test_|rk_live_|rk_test_|'
        r'whsec_|xox[abeposr]-|xapp-|glpat-|AIza|hvs\.|hvb\.|hvr\.)[A-Za-z0-9_\-]{10,}'
    ),
    # npm / Hugging Face tokens, ANCHORED with a word boundary and Beacon's own fixed length (card
    # c1dee01d delta round, CYBERED F-5): the generic `{10,}`-suffix alternation above had no `\b`
    # and no length ceiling, so an env var NAME like `npm_config_user_agent` and an unrelated word
    # like `chf_exchange_rate_table_v2` (which merely CONTAINS "hf_" as a substring) both got
    # redacted. A real npm token is `npm_` + exactly 36 base62 chars with no underscore in the
    # body, so an underscore-separated env-var name can never reach 36 contiguous [A-Za-z0-9]
    # chars; a leading `\b` before `hf_` requires a non-word character immediately before it, which
    # a word merely containing "hf_" mid-string does not have (both neighbouring characters are
    # word characters).
    re.compile(r'\bnpm_[A-Za-z0-9]{36}\b'),
    re.compile(r'\bhf_[A-Za-z0-9]{34,36}\b'),
    # AWS access key ID / STS session key ID.
    re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'),
    # JWT-shaped triple-dot strings (header.payload.signature).
    re.compile(r'ey[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}'),
    # DB connection string URI passwords: postgres://user:PASSWORD@host, mysql://, mongodb://,
    # redis://, amqp://, ... (the brief's "DB password flags" family). BOUNDED, not `*`/`+`
    # (card c1dee01d delta round 3, CYBERSEC 43912 F-1): the unbounded user/password groups made
    # this rule quadratic -- measured on a whitespace-free run of repeated scheme-like starts
    # (`ab://ab://ab://...`), `_redact` went from 0.001s/0.002s (10k/40k chars) to 1.8s/1.8s, and
    # the real PreToolUse hook (BASH_EGRESS_GUARD=enforce) timed out at the registered 10s limit
    # for a 100 KB padded command instead of exiting 2 in under 0.1s -- a fail-open risk, since
    # main() calls log_finding() (which calls _redact) BEFORE the exit(2) that blocks the call. A
    # real username/password never needs more than 64/256 chars, so bounding each group caps the
    # backtracking without narrowing what a real connection string can express.
    re.compile(r'(?i)([a-z][a-z0-9+.\-]{1,15}://[^:@\s]{0,64}:)([^@\s]{1,256})(?=@)'),
    # Long hex blobs >= 40 chars (SHA-family hashes, raw tokens)
    re.compile(r'\b[0-9a-fA-F]{40,}\b'),
    # Long base64-only blobs >= 40 chars
    re.compile(r'(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])'),
]

# Round 12: a per-hook pattern list each, built once at import time (see
# `_patterns_before_auth_param_list` above for why index 2 differs between them). Each hook's own
# `_REDACT_PATTERNS`/`_SECRET_PATTERNS` module var is the matching one of these two (identity-
# checked in both selftests' drift guards), not a single shared `SECRET_PATTERNS` any more --
# that would re-introduce exactly the kind of implicit, unlabelled divergence this module was
# built to prevent (CYBERED 43854 F-2), except now the divergence is INTENTIONAL and must stay
# visible at the name, not buried inside one list both hooks silently share.
_PATTERNS_BEFORE_AUTH_PARAM_LIST_EGRESS = _patterns_before_auth_param_list('egress')
_PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE = _patterns_before_auth_param_list('capture')

SECRET_PATTERNS_EGRESS = _PATTERNS_BEFORE_AUTH_PARAM_LIST_EGRESS + _PATTERNS_AFTER_AUTH_PARAM_LIST
SECRET_PATTERNS_CAPTURE = _PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE + _PATTERNS_AFTER_AUTH_PARAM_LIST


_AUTH_PREFIX_RE = re.compile(r'(?i)(authorization:\s*(?:digest|hawk|aws4-hmac-sha256)\s+)')

# Value grammar (card c1dee01d delta round 9, CYBERED 43992 B-1d, CYBERED's own Fix-Direction,
# MIKROB-DONTES after 43992/43993): round 8 tried to pick a SAFE grammar arm from the shell quote
# state at the match start (`_classify_quote_states`, removed in this round). That tracker only
# modelled `'`/`"` toggling and DOUBLE-quote backslash-escaping -- any OTHER construct that can
# contain an odd number of apostrophes before the header (a backslash-escaped apostrophe outside
# quotes, a `#` comment, ANSI-C `$'...'` quoting, a heredoc body, a backtick or `$( )` command
# substitution) desynchronises it, and the old empty-value swallow (B-1c) comes straight back
# under the wrong grammar arm (B-1d, CYBERED's 10 measured rows). Modelling every one of those
# constructs is an open ladder (CYBERED: "I expect that to stay an open ladder") -- MikroB's
# round-9 decision instead removes the dependency on quote-state entirely: a plain, CLOSED
# `"..."` value may not contain whitespace. A real Digest/Hawk/AWS4 value (response, mac, nonce,
# Signature, ...) is hex/base64/opaque-token shaped and never contains whitespace; a SWALLOW,
# by construction, has to cross the whitespace that separates two shell arguments (shell tokens
# are whitespace-delimited). Excluding `\s` from the closed-quote arm's content therefore makes
# crossing a shell-argument boundary structurally impossible no matter which quote state the
# match actually started in, so there is nothing left for a quote-state selector to add (verified
# by running CYBERED's own 10 swallow rows + 5 control rows + all 14 rows of 43967/43969 with
# ONE grammar, no state tracking: all pass) -- removed per MikroB's round-9 instruction ("keep
# the quote-state selection only if it still adds something ... if it does not, remove it, less
# code to gate").
# Trade-off, measured and accepted (MikroB round-9 point 1, documented in DECISIONS.md): a value
# that legitimately CONTAINS whitespace (`realm="My Realm"`) can no longer match this arm, so the
# whole comma-list match fails and the safety net below takes over -- which reproduces develop's
# OWN practical behaviour (a single bare `\S+` token), not a new regression: develop already
# leaves a LATER param's secret exposed in exactly this shape (measured in round 8's REVIEW,
# confirmed again by CYBERED 43992 O2). The tail (the actual exfil-channel risk) always survives
# either way, because `\S+`'s stop condition is the same whitespace that bounds this arm.
_VALUE_ALT = (
    r'(?:\\?"[^\s"\'\\\r\n]{0,200}\\?"'
    r'|\\?"[^\s"\'\\\r\n]{0,200}(?=[\'\r\n]|$)'
    r'|[A-Za-z0-9_-]+(?:;[A-Za-z0-9_-]+)+'
    r'|[^\s,"\'\\;&|]{1,200})'
)
_VALUE_RE = re.compile(
    r'[A-Za-z0-9_-]{1,32}\s*=\s*' + _VALUE_ALT +
    r'(?:\s*,\s*[A-Za-z0-9_-]{1,32}\s*=\s*' + _VALUE_ALT + r'){0,15}'
)


# Safety net (MIKROB-DONTES 43970 + supplement msg 30196, card c1dee01d delta round 8, unchanged
# in round 9): when the value grammar's full param-list does not match at all, fall back to
# develop's own pre-this-card behaviour instead of leaving the value untouched -- a BARE,
# whitespace-bounded run starting at the param name. This is deliberately NOT the quoted-string-
# first alternative develop's own pattern also carries: that alternative only ever fires when the
# value position's first character is itself a literal `"`, which never happens for a real
# `name=value` auth-param (the position always starts at the param name's first letter) -- it is
# dead code for this family of headers on develop too, confirmed by reading develop's actual match
# behaviour, not assumed. `\S+` has an unambiguous, LOCAL stop condition (the first whitespace
# character), so it cannot pair across shell tokens the way a quote-balancing alternative can --
# a real exfil tail is always separated from the header by a space, so this can never reach into
# it. Load-bearing (pinned by mutation, round 9): disabling this fallback, or narrowing `\S+` to
# `\S`, must turn a test red -- see the selftests' fallback kill-checks.
_VALUE_FALLBACK_RE = re.compile(r'\S+')


def _redact_auth_param_list(text, placeholder):
    """Redact Digest/Hawk/AWS4-HMAC-SHA256 auth-param-list values with `_VALUE_RE` (card c1dee01d
    delta round 9, CYBERED 43992 B-1d: one whitespace-free grammar, no shell-quote-state tracking
    -- see `_VALUE_ALT`'s own comment for why no tracker is needed any more). When the grammar's
    value portion does not match at all (an empty/malformed value, a value containing whitespace,
    or one truncated mid-string by log_finding's 8192-char cap), `_VALUE_FALLBACK_RE` redacts just
    the one bare value token develop would have redacted, never the tail (see its own docstring
    above) -- this card must not leave a real secret less redacted than develop already did
    before any of this card's work started.
    """
    out = []
    pos = 0
    for m in _AUTH_PREFIX_RE.finditer(text):
        start = m.start()
        if start < pos:
            continue
        out.append(text[pos:start])
        prefix = m.group(1)
        vm = _VALUE_RE.match(text, m.end())
        if vm:
            out.append(prefix)
            out.append(placeholder)
            pos = vm.end()
        else:
            fvm = _VALUE_FALLBACK_RE.match(text, m.end())
            out.append(prefix)
            if fvm:
                out.append(placeholder)
                pos = fvm.end()
            else:
                pos = m.end()
    out.append(text[pos:])
    return ''.join(out)


def redact(text, placeholder, variant):
    """Shared redaction entry point for both Bash-adjacent hooks (card c1dee01d delta round 8,
    CYBERSEC 43969 B-1c: 'one lib-level entry point that both hooks call' -- they used to each
    keep their own loop over their own pattern list, which could not express the Digest/Hawk/AWS4
    quote-state-aware step below without duplicating it, re-opening the exact drift risk this
    module exists to close (CYBERED 43854 F-2)). Raises on non-string input (fail-closed guard,
    same contract both hooks' own prior `_redact` had).

    `variant` is required, no default (round 12, MIKROB-DONTES 44041): `'egress'` for
    bash-egress-guard.py, `'capture'` for activity_memory_capture.py. The two hooks now
    intentionally differ on the generic key=value rule's quoted arm (see
    `_patterns_before_auth_param_list`'s own comment) -- forcing every caller to say which one it
    is keeps that divergence an explicit, reviewable choice at each call site instead of a silent
    default a future caller could get wrong without noticing."""
    if not isinstance(text, str):
        raise TypeError(f'expected str, got {type(text)}')
    if variant == 'egress':
        before = _PATTERNS_BEFORE_AUTH_PARAM_LIST_EGRESS
    elif variant == 'capture':
        before = _PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE
    else:
        raise ValueError(f"unknown variant: {variant!r} (expected 'egress' or 'capture')")
    for pat in before:
        if pat.groups:
            text = pat.sub(
                lambda m: (m.group(1) if m.lastindex and m.lastindex >= 1 else '') + placeholder,
                text,
            )
        else:
            text = pat.sub(placeholder, text)
    text = _redact_auth_param_list(text, placeholder)
    for pat in _PATTERNS_AFTER_AUTH_PARAM_LIST:
        if pat.groups:
            text = pat.sub(
                lambda m: (m.group(1) if m.lastindex and m.lastindex >= 1 else '') + placeholder,
                text,
            )
        else:
            text = pat.sub(placeholder, text)
    return text
