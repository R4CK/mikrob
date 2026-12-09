/**
 * EVIDGUARD818: the secret gate's pure core.
 *
 * Why it exists: on 2026-07-22 an ElevenLabs API key reached this PUBLIC repo in
 * commit 48638cb6. It was not written into code -- it sat inside a QUOTED
 * TELEGRAM MESSAGE in our own `.pre-ship-evidence` artifact. Nothing looked at
 * that file, because nothing looked at anything. The key is dead and that case
 * is closed; this module closes the mechanism.
 *
 * Three detectors, because any one of them alone would have missed it:
 *   1. PATH      -- evidence/artifact directories have no business in the repo.
 *   2. CONTENT   -- known secret shapes (sk_live_, private keys, JWTs, ...).
 *   3. TRANSCRIPT-- channel material (message_id NNN: "...") regardless of what
 *                   it quotes. This is the one that would have caught the 2026-07
 *                   leak even though nobody had listed the ElevenLabs key format.
 *
 * FAIL-CLOSED is the rule, not a mode: an empty file set, an unreadable file, a
 * file too large to scan -- each is a FAILURE with a named reason, never a pass.
 * A silent skip reads as "scanned and clean", which is the failure mode that let
 * the original leak through.
 */

import { createHash } from 'node:crypto';

export type Severity = 'blocked' | 'unscannable';

export interface Finding {
  file: string;
  detector: 'path' | 'content' | 'transcript' | 'unscannable';
  severity: Severity;
  /** 1-based line, when the detector found a location. */
  line?: number;
  /** Human-readable reason. NEVER contains the matched secret itself. */
  reason: string;
}

export interface ScanInput {
  path: string;
  /** File bytes. Undefined when the file could not be read at all. */
  content?: string;
  /** Set when the caller could not fully read the file (size, binary, timeout). */
  unreadable?: { reason: string };
}

export interface GateResult {
  ok: boolean;
  findings: Finding[];
  scannedCount: number;
  /** Files the gate deliberately let through, with the reason. Always reported. */
  allowlisted: { file: string; reason: string }[];
  /** Single literals cleared by a fixture exception. Always reported: an
   *  exception nobody sees is an exception nobody re-reads. */
  exceptions: { file: string; line?: number; detector: string; reason: string }[];
}

/**
 * Directories whose whole point is to hold captured output: pre-ship evidence,
 * run artifacts, transcripts. Nothing in here is reviewed line by line, which is
 * exactly why a secret inside one survives review.
 */
export const DENIED_PATH_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(^|\/)\.pre-ship-evidence(\/|$)/, reason: 'pre-ship evidence directory (EVIDGUARD818: this is where the 2026-07 key leaked)' },
  { pattern: /(^|\/)evidence(\/|$)/, reason: 'evidence directory' },
  { pattern: /(^|\/)\.evidence(\/|$)/, reason: 'evidence directory' },
  { pattern: /(^|\/)transcripts?(\/|$)/, reason: 'transcript directory' },
  { pattern: /(^|\/)\.session-capture(\/|$)/, reason: 'session capture directory' },
  { pattern: /\.pre-ship-evidence[^/]*$/, reason: 'pre-ship evidence file' },
];

/**
 * Content shapes. Kept deliberately anchored: measured against this repo on
 * 2026-08-18, a bare `sk_` matches `task_name` and `skipIfBusy`, and a bare
 * `Bearer ` matches 64 files of `Bearer ${token}`. A gate that cries wolf gets
 * bypassed, and a bypassed gate protects nothing.
 */
export const SECRET_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'Stripe secret/restricted key', pattern: /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/ },
  { name: 'ElevenLabs key header', pattern: /xi-api-key["'\s:=]+[A-Za-z0-9_-]{16,}/i },
  { name: 'ElevenLabs key literal', pattern: /\bsk_[a-f0-9]{32,}/ },
  { name: 'bearer token literal', pattern: /\bBearer\s+[A-Za-z0-9_-]{24,}\.?[A-Za-z0-9_.-]*/ },
  { name: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/ },
  { name: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  // F3 (card eeb57483, WhiteHat GO condition on ee9ee17b): the fine-grained PAT format
  // (`github_pat_...`) is a DIFFERENT prefix from the classic `ghp_` above, not a longer version
  // of it -- the existing pattern does not match it at all.
  // F3-a (card eeb57483 RedHat, card 0deb6893): \b treats `_` as a word char and `-` as a
  // non-word char, so a key preceded by `_`/a letter, or ending in `-`, silently slipped
  // through (measured: ~1/64 of real-shaped AIza keys).
  // M1 (card 8f7dda8b, WhiteHat2 GO on 0deb6893): the FULL-charset lookaround above (closing on
  // `[0-9A-Za-z_-]`, hyphen included) overcorrected -- it now treats a hyphen immediately before
  // or after the secret as part of the "word", so `foo-AIza...`/`AIza...-backup`/
  // `my-github_pat_...`/`github_pat_...-backup` silently stopped matching (caught -> MISSED).
  // Hyphen is a separator, not an identifier character; dropping it from the boundary charset
  // (keeping it only inside the secret's own payload class) restores those 4 forms without
  // reopening the \b underscore/trailing-dash gap F3-a closed. The two formats are intentionally
  // asymmetric on the lookahead, matching the old \b asymmetry (`_` is a word char, `-` is not):
  // AIza's own payload includes `_`, so its lookahead still excludes `_` too; github_pat_'s
  // lookahead excludes only letters/digits, since its payload-ending `_` is already consumed by
  // the greedy class before reaching the boundary.
  { name: 'GitHub fine-grained PAT', pattern: /(?<![0-9A-Za-z_])github_pat_[A-Za-z0-9_]{20,}(?![0-9A-Za-z])/ },
  // F3: Google API key (AIzaSy...). Fixed 39-char total length (AIza + 35), so anchor both ends.
  { name: 'Google API key (AIza)', pattern: /(?<![0-9A-Za-z_])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_])/ },
  { name: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'OpenAI project key', pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}/ },
  // BOTH separators, on purpose. Boni's first detector looked for `sk-` only
  // and returned zero on a key that used `sk_` -- and zero looks reassuring.
  // No upper length bound either: the leaked key was 51 chars, a rule written
  // around "32 hex" would have missed it.
  { name: 'generic vendor secret key (sk_ or sk-)', pattern: /\bsk[-_][A-Za-z0-9_-]{24,}/ },
  { name: 'AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  // TGBOTPAT915: a Telegram bot token MINDHAROM alakban atment ezen a keszleten
  // (teljes `<id>:<titok>`, csak a titkos fel, es a `TELEGRAM_BOT_TOKEN=` env-sor)
  // -- merve a keszlet ELO peldanyan, harom ismert alak pozitiv kontrollja mellett.
  // Nem elmeleti: 2026-09-15-en pontosan ez a token volt olvashato egy oktatovideo
  // nyers felvetelen, es a maszkolo kapu is atengedte, mert az OCR a KETTOSPONTNAL
  // vagta kette a sztringet, igy egyetlen token-minta sem illeszkedett.
  // A ket ag KULON kell: a teljes alak a kettospont miatt nem illeszkedik a
  // titkos felre irt mintara, a titkos fel pedig onmagaban is titok (az OCR-ut
  // pont azt allitja elo). A titkos resz a Telegram formatuma szerint pontosan
  // 35 karakter [A-Za-z0-9_-] halmazbol.
  // Lookarounds, not \b (review #1347, Dani): in the Bot API URL form
  // (`api.telegram.org/bot<id>:<secret>/...`) there is no word boundary between
  // `bot` and the id, and a secret ending in `-` (about 1 in 64) has none after it.
  { name: 'Telegram bot token', pattern: /(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/ },
  { name: 'Telegram bot token secret half', pattern: /(?:TELEGRAM[A-Z_]*TOKEN|bot_token|botToken)["'\s:=]+[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/i },
  { name: 'Supabase service_role JWT hint', pattern: /service_role["'\s:=]+eyJ/ },
  // SBPMINTAHIANY914 (2026-09-14): a Supabase PERSONAL ACCESS TOKEN alakja. A sor
  // FOLOTT mar allt egy Supabase-tetel (a service_role JWT), amitol a Supabase
  // "lefedettnek" latszott -- kozben a masik, nalunk TENYLEGESEN szivargo
  // Supabase-hitelesitoadat kimaradt. Merve ugyanaznap: 167 elofordulas, ebbol 164
  // atiratban, es a kapu mindegyiket atengedte. Egy lista, amiben a SZOMSZEDOS
  // tetel ott van, megnyugtatobb, mint egy ures lista -- ezert kerult ide, kozvetlenul
  // a masik Supabase-minta melle.
  { name: 'Supabase personal access token', pattern: /\bsbp_[0-9a-f]{40}\b/ },
  // Card c1dee01d (Beacon redaction-corpus diff, delta round): CYBERED NO-GO 43854 F-2 measured
  // that store.ts's findSecretShape REUSES this list (store.ts:175-181), but hvs./whsec_/npm_/hf_/
  // xapp- were never added here, so a bare occurrence of any of these five shapes was written to
  // the KG unrejected even though the brief named them. Adding them here fixes both the commit
  // gate AND the KG scan in one place -- the same reasoning as secret_redact_lib.py for the two
  // Python hooks: one shared list, not three independently hand-maintained copies.
  { name: 'HashiCorp Vault token', pattern: /\bhv[sbr]\.[A-Za-z0-9]{20,}/ },
  { name: 'Stripe webhook signing secret', pattern: /\bwhsec_[A-Za-z0-9]{32,}/ },
  { name: 'npm token', pattern: /(?<![0-9A-Za-z_])npm_[A-Za-z0-9]{36}(?![0-9A-Za-z])/ },
  { name: 'Hugging Face token', pattern: /(?<![0-9A-Za-z_])hf_[A-Za-z0-9]{34,36}(?![0-9A-Za-z])/ },
  { name: 'Slack app-level token', pattern: /\bxapp-[0-9]-[A-Za-z0-9-]{10,}/ },
];

/**
 * Channel material. The 2026-07 leak was a pasted Telegram message; the secret
 * inside it was incidental. Quoted channel traffic does not belong in the repo
 * whatever it happens to contain, so this detector does not look at the payload.
 */
export const TRANSCRIPT_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'quoted channel message', pattern: /\bmessage_id\s*[:=]?\s*\d{2,}\s*[:\-]/ },
  { name: 'telegram update dump', pattern: /"(update_id|from_user|chat_id)"\s*:\s*\d+/ },
  { name: 'quoted agent transcript header', pattern: /^\s*\[Uzenet @[a-z0-9_-]+-tol/im },
  // Same trap on the transcript side: this repo's evidence files use
  // `message_id NNN:`, but a wrapper tag is just as much channel material.
  // One form only would give a clean zero on the other.

];

/**
 * Paths that MAY carry a matching pattern on purpose. Path-based by design:
 * a pattern-level exception would punch the same hole in every file, which is
 * how a real leak walks through a gate that was meant to allow a fixture.
 *
 * Seeded from measurement (2026-08-18), not from memory: these are the tracked
 * files that legitimately contain token-shaped fixtures today.
 *
 * This file is deliberately NOT on the list. Measured: the detectors are regex
 * LITERALS, and the character class breaks the pattern against its own source
 * (after `sk-proj-` the text has `[`, which the class does not accept), so the
 * gate passes over itself with 757/757. An exemption here would be the one
 * place a real secret could be pasted and cleared, and `secret-gate.test.ts`
 * pins that the exemption stays absent.
 */
export const ALLOWLISTED_PATHS: { path: string; reason: string }[] = [
  { path: 'src/__tests__/auth-device-keys.test.ts', reason: 'device-key auth test: synthetic Bearer fixtures' },
  { path: 'src/__tests__/auth-gate.test.ts', reason: 'auth gate test: synthetic Bearer fixtures' },
  { path: 'src/__tests__/secret-gate.test.ts', reason: 'the gate\'s own tests: synthetic secrets are the subject under test' },
  { path: 'src/__tests__/channel-inbound-framing.test.ts', reason: 'channel framing test: synthetic wrapper frames with sample ids are the subject under test' },
  { path: 'scripts/__tests__/conversation-ledger.test.sh', reason: 'ledger test: synthetic wrapper frames with sample ids' },
  { path: 'src/__tests__/agent-terminal-mask-keys.test.ts', reason: 'terminal masking test: a hand-written sk-ant- shaped fixture IS the input under test -- the assertion is that no fragment of it reaches the audit line, so a different shape would stop measuring the thing' },
  { path: 'scripts/muszertar/titok-kapu.py', reason: 'card 64788453 (seged-hivo ADOPT, unmodified upstream): a secret scanner carries its own self-test fixtures (POZITIV/NEGATIV lists, each marked TITOK-KAPU-KIVETEL in the file) -- fake credential SHAPES are the subject under test, never real secrets.' },
  { path: 'scripts/hooks/bash-egress-guard.selftest.py', reason: 'card c1dee01d (Beacon redaction-corpus diff): the Beacon-sourced vendor-prefix fixture block (Stripe/GitHub/npm/HF/Vault/Google shaped synthetic tokens) IS the input under test for this file\'s own _redact coverage -- same reasoning as activity-memory-capture.selftest.py, already allowlisted below.' },
  // Card da47b612: a VENDORED upstream skill (mukul975/Anthropic-Cybersecurity-Skills @ 54a79883),
  // copied verbatim per agent. Its BOLA example carries two JWT-shaped PLACEHOLDERS: decoded they are a
  // bare {"alg":"RS256","typ":"JWT"} header followed by "..." -- documentation, not a credential. The
  // file cannot be edited to neutralise them (vendored-skill-integrity.py would report the edit as an
  // unsanctioned delta), and the per-literal FIXTURE_EXCEPTIONS are test-path only. Compensating
  // control for blinding the whole file here: the integrity check hashes it against the pinned
  // upstream commit, so any local edit -- including a real secret added later -- shows up there.
  { path: 'seed-fleet-agents/cybersec/.claude/skills/testing-api-for-broken-object-level-authorization/SKILL.md', reason: 'vendored upstream skill (card da47b612): JWT-shaped doc placeholders (bare header + "..."), content pinned by vendored-skill-integrity.py' },
  { path: 'seed-fleet-agents/cybered/.claude/skills/testing-api-for-broken-object-level-authorization/SKILL.md', reason: 'vendored upstream skill (card da47b612): JWT-shaped doc placeholders (bare header + "..."), content pinned by vendored-skill-integrity.py' },
  { path: 'seed-fleet-agents/cybersec2/.claude/skills/testing-api-for-broken-object-level-authorization/SKILL.md', reason: 'vendored upstream skill (card da47b612, carried into cybersec2 seed by card 376ed33e sibling-parity sync): JWT-shaped doc placeholders (bare header + "..."), content pinned by vendored-skill-integrity.py' },
  // MIOCLISKILL831 -- a `marveen skill` szkennerenek fixture-jei. A fajl
  // TARGYA egy kulcs-alaku string: a mio-scan `api-key-shaped` szabalyanak
  // kell valamin tuznie, es az aranyfajl ugyanazt a szoveget tartalmazza,
  // mert az EREDETI Python szkenner kimenete.
  //
  // A LISTA MERESBOL JON, NEM A CI ELSO HIBAJABOL: lefuttattam a gate-et a
  // TELJES fixture-mappara (`--all`, 896 fajl), es PONTOSAN ez a ket fajl
  // akad fenn. A tobbi szandekos fixture (13-card-shaped, 16-hu-taj,
  // 17-secret-assignment) MAS alakot hordoz, amit ez a gate nem is keres --
  // azokat ezert NEM vettem fel: egy nem-szukseges bejegyzes csak elvakitana
  // a gate-et olyan fajlokon, amiket ma meg ellenoriz.
  //
  // EGY TOROKENYSEG KIMONDVA: a `15-bearer.md` CSAK HAJSZALLAL nem akad fenn.
  // A `bearer token literal` minta 24 karaktertol figyel, az ottani token 21.
  // Ha az a fixture valaha hosszabb lesz, vagy a kuszob csokken, fel fog
  // akadni -- akkor ide kerul, ugyanezzel az indokkal.
  { path: 'src/__tests__/fixtures/skill-scan/14-api-key-shaped.md', reason: 'skill-scan fixture: an api-key-shaped string is the subject under test' },
  { path: 'src/__tests__/fixtures/skill-scan/14-api-key-shaped.expected.json', reason: 'skill-scan golden output from the original Python scanner: it quotes the fixture above' },
  { path: 'src/__tests__/agent-transcript.test.ts', reason: 'transcript masking test: the synthetic credentials ARE the subject under test -- each one asserts that maskSecrets() removes it' },
  // Card fcd8b794: not under __tests__/, so FIXTURE_EXCEPTIONS (TEST_PATH-gated) cannot apply --
  // same reasoning as secret-gate.test.ts's own entry above. The file's entire subject is
  // synthetic secret-shaped fixtures for the redaction path it selftests; the specific line that
  // tripped this (an `sk-ant-api03-...` fixture, pre-existing, untouched by this card) is one of
  // many such literals already in the file.
  { path: 'scripts/hooks/activity-memory-capture.selftest.py', reason: 'activity-memory-capture redaction selftest: synthetic secret-shaped fixtures are the subject under test' },
  // Card d39fc5e7 B3 fix: the selftest for draft-quality-gate.py exercises check_secret_leak() by
  // passing synthetic Bearer/key-value shaped fixtures as TEST INPUTS.  The fixtures use the
  // `zzzfixture-bearer-token-*` naming convention (clearly not credentials) and the file is not
  // under __tests__/, so FIXTURE_EXCEPTIONS (TEST_PATH-gated) cannot apply.
  { path: 'store/draft-quality-gate.selftest.py', reason: 'draft-quality-gate B3 selftest: synthetic Bearer/key-value fixtures are the subject under test for check_secret_leak()' },
  // Card f054fa3f item 3: the selftest exercises offload-dispatch.sh's widened err_redacted
  // redaction (JWT-like dotted shapes, the documented AWS example access key id, key=value
  // tokens) by feeding synthetic secret-shaped strings through it and asserting they come out
  // as [REDACTED]. Not under __tests__/, so FIXTURE_EXCEPTIONS (TEST_PATH-gated) cannot apply.
  { path: 'store/offload-dispatch.selftest.sh', reason: 'card f054fa3f redaction selftest: synthetic JWT/AWS-key/key=value fixtures are the subject under test for err_redacted' },
];

/**
 * The wrapper tag ALONE is not evidence: this repo implements channel framing,
 * so `<channel source="...">` legitimately appears in 24 tracked files (code,
 * tests, docs, hook scripts -- measured 2026-08-18). Flagging those would make
 * the gate noise, and a noisy gate gets switched off.
 *
 * Captured material is the tag TOGETHER WITH a payload marker in the same file.
 * That pair narrows 27 files to 3, all of them deliberate test fixtures.
 */
export const WRAPPER_TAG = /<\s*(channel|trusted-peer)\b[^>]*\bsource\s*=\s*["'][^"']+["'][^>]*>/i;
export const WRAPPED_PAYLOAD = /\bmessage_id\s*[:=]?\s*\d{2,}|"(update_id|chat_id|from_user)"\s*:\s*\d+/;

/**
 * A fixture exception: ONE secret-shaped literal, in ONE test file, cleared by
 * name, with the rest of the file still scanned.
 *
 * WHY THIS EXISTS ALONGSIDE ALLOWLISTED_PATHS. An allowlist entry blinds a
 * WHOLE FILE. That is the right trade when the file's entire subject is
 * synthetic secrets (the gate's own tests), and the wrong one for an ordinary
 * test file that happens to need one key-shaped literal: from then on nothing
 * in it is checked, including the parts nobody was thinking about.
 *
 * Found on PR #628 (2026-09-06). Two costops collector tests carry an `sk-`
 * shaped fixture, and both literals are load-bearing: one drives the assertion
 * that a RAW secret in `secret_ref` must be rejected in favour of a `vault:`
 * reference, the other drives "the secret never reaches the report". Replacing
 * them with a neutral string would leave the tests passing while measuring
 * something weaker than their names claim. Blinding both whole files to keep
 * two lines is the other bad trade. Hence this: the narrowest exception that
 * still lets the gate do its job.
 *
 * THE KEY IS A HASH OF THE MATCHED TEXT, NOT A LINE NUMBER AND NOT THE LITERAL.
 *  - A line number goes stale the moment anyone edits above it, and a stale
 *    exception either stops working or, worse, starts covering a different line.
 *  - The literal itself cannot live here: this file is scanned too, and writing
 *    a secret shape into the scanner to excuse a secret shape elsewhere is how
 *    the exception becomes the leak.
 *  - A hash is exact and fails closed: change the fixture and the exception
 *    simply stops applying, so the gate goes red and a human looks again.
 */
export interface FixtureException {
  /** Test file the fixture lives in. A non-test path is REFUSED, loudly. */
  path: string;
  /** sha256 (hex, latin1 bytes) of the EXACT text the detector matched. */
  sha256: string;
  /** Why this literal must keep its secret shape. Not optional. */
  reason: string;
}

/** Only these paths may carry a fixture exception. */
const TEST_PATH = /(^|\/)(__tests__|tests)\//;

export const FIXTURE_EXCEPTIONS: readonly FixtureException[] = Object.freeze([
  {
    path: 'src/__tests__/costops-collectors-dryrun.test.ts',
    sha256: '8e11255764528986c15d1063a0bbafc4663de6f1c4e40c5d5e60bd5ff0e99454',
    reason: 'costops collector dry-run: the SECRET constant is asserted NOT to appear in the report, the audit row or the DB dump. A neutral string would still pass while proving less -- the shape is what makes the leak test meaningful.',
  },
  {
    path: 'src/__tests__/costops-collectors.test.ts',
    sha256: 'db8f43c042cf5bdf36abda27c6fb50a1eac827489a10916a552531b93cb548cd',
    reason: 'collectors config validation: this literal IS the input to "rejects a raw secret in secret_ref (must be vault:)". Its raw-secret shape is the subject under test.',
  },
  {
    path: 'src/__tests__/kg-capture-pipeline.test.ts',
    sha256: '1a5d44a2dca19669d72edf4c4f1c27c4c1ca4b4408fbb17f6ce4ad452d78ddb3',
    reason: 'MT-05 EK-MT-4: this literal IS the input to "a REVIEW carrying a known secret shape produces no kg node at all" (the standard AWS-docs example access-key placeholder). A neutral string would not trigger findSecretShape and would silently stop testing the thing.',
  },
  {
    path: 'src/__tests__/kg-import-decisions-log.test.ts',
    sha256: '1a5d44a2dca19669d72edf4c4f1c27c4c1ca4b4408fbb17f6ce4ad452d78ddb3',
    reason: 'card 49b96b30, WhiteHat F3: this literal IS the input to "a secret shape in one entry is skipped and counted, the other entries still import" (the standard AWS-docs example access-key placeholder). A neutral string would not trigger findSecretShape and would silently stop testing the thing.',
  },
]);

export type ExceptionProblem = { path: string; reason: string };

/** Exceptions that are not allowed to apply, with why. Reported, never silent. */
export function invalidFixtureExceptions(
  list: readonly FixtureException[] = FIXTURE_EXCEPTIONS,
): ExceptionProblem[] {
  const seen = new Set<string>();
  const bad: ExceptionProblem[] = [];
  for (const e of list) {
    const key = `${e.path}#${e.sha256}`;
    if (!TEST_PATH.test(e.path)) {
      bad.push({ path: e.path, reason: 'fixture exceptions are TEST-ONLY, and this path is not under __tests__/ or tests/' });
    }
    if (!/^[0-9a-f]{64}$/.test(e.sha256)) {
      bad.push({ path: e.path, reason: 'sha256 must be 64 lowercase hex characters' });
    }
    if (!e.reason || e.reason.trim().length < 20) {
      bad.push({ path: e.path, reason: 'an exception without a real written reason is a hole nobody can review' });
    }
    if (seen.has(key)) bad.push({ path: e.path, reason: 'duplicate exception entry' });
    seen.add(key);
  }
  return bad;
}

/** The reason this exact matched text is excepted in this exact file, or null.
 *
 *  The list is a parameter so the mechanism can be tested against SYNTHETIC
 *  entries. Testing it only through the real entries would mean writing their
 *  literals into a test file to reproduce the hashes -- putting the very
 *  secret-shaped strings this exists to contain into one more place. */
export function fixtureExceptionReason(
  path: string, matched: string, list: readonly FixtureException[] = FIXTURE_EXCEPTIONS,
): string | null {
  if (!TEST_PATH.test(path)) return null;
  const digest = createHash('sha256').update(matched, 'latin1').digest('hex');
  const hit = list.find((e) => e.path === path && e.sha256 === digest);
  return hit ? hit.reason : null;
}

export function allowlistReason(path: string): string | null {
  const hit = ALLOWLISTED_PATHS.find((a) => a.path === path);
  return hit ? hit.reason : null;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

export interface ScanOutcome {
  findings: Finding[];
  exceptions: { file: string; line?: number; detector: string; reason: string }[];
}

/** All findings for ONE file. An allowlisted path yields none.
 *  Kept for callers that only want the findings. */
export function scanFile(input: ScanInput): Finding[] {
  return scanFileDetailed(input).findings;
}

/** Findings AND the fixture exceptions that were applied, so the caller can
 *  report what was let through rather than quietly not mentioning it. */
export function scanFileDetailed(
  input: ScanInput, list: readonly FixtureException[] = FIXTURE_EXCEPTIONS,
): ScanOutcome {
  const { path } = input;
  const exceptions: ScanOutcome['exceptions'] = [];
  if (allowlistReason(path)) return { findings: [], exceptions };

  const findings: Finding[] = [];

  for (const { pattern, reason } of DENIED_PATH_PATTERNS) {
    if (pattern.test(path)) {
      findings.push({ file: path, detector: 'path', severity: 'blocked', reason });
      break;
    }
  }

  // An unreadable file is a FAILURE, not a skip: "could not scan" must never
  // render as "scanned and clean".
  if (input.unreadable) {
    findings.push({
      file: path,
      detector: 'unscannable',
      severity: 'unscannable',
      reason: `${input.unreadable.reason} -- the gate could not read this file, so it cannot clear it. Allowlist the path if it is intentional.`,
    });
    return { findings, exceptions };
  }

  const text = input.content ?? '';
  for (const { name, pattern } of SECRET_PATTERNS) {
    const m = pattern.exec(text);
    if (!m) continue;
    // Keyed on THIS matched text in THIS file. Every other pattern, and every
    // other match in the same file, is still scanned.
    const excused = fixtureExceptionReason(path, m[0], list);
    if (excused) {
      exceptions.push({ file: path, line: lineOf(text, m.index), detector: `secret shape: ${name}`, reason: excused });
      continue;
    }
    findings.push({
      file: path,
      detector: 'content',
      severity: 'blocked',
      line: lineOf(text, m.index),
      reason: `secret shape: ${name}`,
    });
  }
  const tag = WRAPPER_TAG.exec(text);
  if (tag && WRAPPED_PAYLOAD.test(text)) {
    findings.push({
      file: path,
      detector: 'transcript',
      severity: 'blocked',
      line: lineOf(text, tag.index),
      reason: 'channel material: wrapper tag carrying a real payload marker',
    });
  }
  for (const { name, pattern } of TRANSCRIPT_PATTERNS) {
    const m = pattern.exec(text);
    if (!m) continue;
    const excused = fixtureExceptionReason(path, m[0], list);
    if (excused) {
      exceptions.push({ file: path, line: lineOf(text, m.index), detector: `channel material: ${name}`, reason: excused });
      continue;
    }
    findings.push({
      file: path,
      detector: 'transcript',
      severity: 'blocked',
      line: lineOf(text, m.index),
      reason: `channel material: ${name}`,
    });
  }
  return { findings, exceptions };
}

/**
 * The whole change set.
 *
 * An EMPTY set fails. That is the point of the gate: "nothing to check" is what
 * a broken file-list computation looks like from the inside, and it is the most
 * common silent fail-open. The caller must pass a non-empty set or explain
 * itself upstream.
 */
export function runGate(inputs: ScanInput[]): GateResult {
  const allowlisted = inputs
    .map((i) => ({ file: i.path, reason: allowlistReason(i.path) }))
    .filter((a): a is { file: string; reason: string } => a.reason !== null);

  // A malformed exception must never be an invisible widening of the gate.
  const badExceptions = invalidFixtureExceptions().map((b): Finding => ({
    file: `(fixture exception) ${b.path}`,
    detector: 'unscannable',
    severity: 'unscannable',
    reason: `${b.reason} -- the gate refuses to run with an exception it cannot justify`,
  }));

  if (inputs.length === 0) {
    return {
      ok: false,
      scannedCount: 0,
      allowlisted,
      exceptions: [],
      findings: [{
        file: '(file set)',
        detector: 'unscannable',
        severity: 'unscannable',
        reason: 'the file set is EMPTY -- the gate cannot determine what to check, which is a failure, not a pass (EVIDGUARD818 fail-closed rule)',
      }],
    };
  }

  const outcomes = inputs.map((i) => scanFileDetailed(i));
  const findings = [...badExceptions, ...outcomes.flatMap((o) => o.findings)];
  const exceptions = outcomes.flatMap((o) => o.exceptions);
  return { ok: findings.length === 0, findings, scannedCount: inputs.length, allowlisted, exceptions };
}
