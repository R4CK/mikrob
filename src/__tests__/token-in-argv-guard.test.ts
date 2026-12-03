// Guard: no store/*.sh may pass a Bearer token as a curl COMMAND-LINE argument (card edb7559f,
// Cybersec finding chain starting at 83191d8d -> b7fa5281's own token, /proc/<pid>/cmdline leak).
//
// /proc/<pid>/cmdline is world-readable, so `curl -H "Authorization: Bearer $TOK"` hands the
// dashboard (or any other) bearer token to any local user/process that can list processes. The
// sanctioned fix is a private 0600 temp header file passed as `-H @"$hdr_file"` (already the pattern
// in weekly-usage-panel-read.sh, redispatch-guard.sh, weekly-usage-probe.sh, and now the 6 files this
// card fixed). This test enumerates EVERY store/*.sh and fails on the FIRST script that regresses.
//
// MULTI-LINE AWARE ON PURPOSE: a naive per-line regex would have missed offload-dispatch.sh's POST
// call, where `curl -X POST ... \` and `-H "Authorization: Bearer $TOK" \` are on different lines --
// exactly the miss I made scanning by eye before writing this guard. The scanner below joins a curl
// invocation across backslash-continued lines before testing it, the same way bash itself does.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const STORE_DIR = join(REPO_ROOT, 'store')
const SCRIPTS_DIR = join(REPO_ROOT, 'scripts')
const SEED_SKILLS_DIR = join(REPO_ROOT, 'seed-skills')
const SEED_FLEET_AGENTS_DIR = join(REPO_ROOT, 'seed-fleet-agents')
const TEMPLATES_DIR = join(REPO_ROOT, 'templates')
const SEED_TASKS_DIR = join(REPO_ROOT, 'seed-scheduled-tasks')
const SRC_DIR = join(REPO_ROOT, 'src')

/** One curl invocation, reassembled across `\`-continued lines, with its 1-based start line. */
interface CurlInvocation {
  readonly text: string
  readonly startLine: number
}

/**
 * Split one joined chunk at every `curl` token, so a chunk holding SEVERAL commands is not judged
 * as one (card 3a042d4c).
 *
 * This matters because leaksTokenInArgv clears an invocation that contains the sanctioned `-H @`
 * anywhere in it. A seeded PreCompact hook prompt is a single JSON string -- one "line" carrying
 * three separate curl commands -- so one fixed command vouched for its two unfixed neighbours and
 * the guard went green over a live offender. Measured: reintroducing the argv shape into
 * seed-fleet-agents/qa/.claude/settings.json did not fail a single test before this split.
 */
function splitAtCurl(text: string, startLine: number): CurlInvocation[] {
  const parts = text.split(/(?=\bcurl\b)/)
  return parts.filter((p) => /\bcurl\b/.test(p)).map((p) => ({ text: p, startLine }))
}

/** Split a script into logical curl invocations (continuation lines joined), like bash would see them. */
function findCurlInvocations(source: string): CurlInvocation[] {
  const lines = source.split('\n')
  const out: CurlInvocation[] = []
  let buf: string[] = []
  let startLine = -1
  let inCurl = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (!inCurl && /\bcurl\b/.test(line)) {
      inCurl = true
      startLine = i + 1
      buf = []
    }
    if (inCurl) {
      buf.push(line)
      if (!line.trimEnd().endsWith('\\')) {
        out.push(...splitAtCurl(buf.join('\n'), startLine))
        inCurl = false
      }
    }
  }
  return out
}

/**
 * True iff the invocation carries a literal `Authorization: Bearer $VAR`-shaped header (argv leak).
 *
 * The character after the `$` is where this rule keeps failing, so it is enumerated rather than
 * assumed:
 *   `$TOK`        bare variable            -- `[A-Za-z_]`
 *   `$(cat ...)`  command substitution     -- `(`; a regex anchored on `[A-Za-z_]` misses it,
 *                 which is how scripts/channels.sh and scripts/doctor.sh slipped past an earlier
 *                 draft (card b267df80)
 *   `${TOK}`      braced expansion         -- `{`; missed until card 2834e7f3's Cybered NO-GO, and
 *                 NOT hypothetical: src/web/voice-directive.ts:60 built
 *                 `-H "Authorization: Bearer ${token}"` into a command it hands an agent to run,
 *                 shipped since 7b185eb and present in dist. The guard scanned that file and
 *                 reported green over it.
 *   `` `cat ...` ``  legacy substitution   -- a backtick, added in the same pass; nothing in the
 *                 corpus uses it today, so it costs nothing and closes the spelling.
 *
 * Note this is a SHAPE rule: it catches an interpolation, not a token literal typed out in full.
 * Measured across the whole corpus, no `Bearer <20+ opaque chars>` literal exists, so that variant
 * is reported rather than guessed at here -- a rule for it would have to tell a real secret from
 * `Bearer <token>` and `Bearer %s`, and inventing that on no evidence is how guards get disabled.
 */
function leaksTokenInArgv(invocation: string): boolean {
  // Card f19cb1e1 (CYBERSEC GO F1 on ca6d7b9d, comment on Gate-SHA 4a0845f9): this rule was
  // case-sensitive on the header NAME/scheme (`authorization: bearer $(...)` survived) and had no
  // rule at all for curl's OWN `--oauth2-bearer <token>` flag, which puts a bearer token in argv
  // without ever spelling the word "Authorization". Both measured live against this exact
  // function: neither tripped it before this fix. `/i` covers the first; a dedicated check below
  // covers the second, since `--oauth2-bearer` has no sanctioned file-based form to exempt.
  const headerBearer = /Authorization:\s*Bearer\s*(\$(\(|\{|[A-Za-z_])|`)/i.test(invocation)
  const oauth2Bearer = /--oauth2-bearer[\s=]+["'`]?(\$(\(|\{|[A-Za-z_])|`)/i.test(invocation)
  if (!headerBearer && !oauth2Bearer) return false
  if (oauth2Bearer) return true
  // The sanctioned form reads the header from a file (`-H @"$hdr_file"` / `-H @"$hdr"` / `-H @"$hf"`);
  // that never matches the Bearer-in-argv pattern above in the first place, but keep this as an
  // explicit second check so a future refactor that keeps BOTH forms in one invocation still trips.
  return !/-H\s+@/.test(invocation)
}

/**
 * Credential-carrying URL query parameter names. Anchored as WHOLE parameter names so
 * `?keyword=$Q` (an ordinary search query) is not mistaken for `?key=$Q`.
 */
const CREDENTIAL_QUERY_PARAMS = [
  'key',
  'api[-_]?key',
  'apikey',
  'token',
  'access[-_]?token',
  'auth[-_]?token',
  'id[-_]?token',
  'refresh[-_]?token',
  'job[-_]?token',
  'private[-_]?token',
  'auth',
  'secret',
  'client[-_]?secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  // Card 2834e7f3 gap 3. `code` is the OAuth authorization code (we run live OAuth) and is the
  // one name with plausible lookalike noise (`?code=$COUNTRY_CODE`). Measured before adding:
  // zero occurrences of ANY `code=$...` across scripts/, store/ and src/**, so it costs nothing
  // today. If it ever turns noisy, drop this entry rather than let anyone disable the rule --
  // an over-greedy guard gets switched off, which is worse than a slightly narrow one.
  'code',
  'assertion',
  'session',
  'private[-_]?key',
  'subscription[-_]?key',
].join('|')

/**
 * True iff the invocation embeds a credential in a URL QUERY PARAMETER (`?key=$VAR`,
 * `&token=$(cat ...)`, `?api_key=${VAR}`).
 *
 * SAME LEAK CLASS as the Bearer-in-argv rule, different shape: the URL is an argv element, so
 * /proc/<pid>/cmdline exposes it to any local process. A URL credential is strictly worse than a
 * header, because it additionally lands in server access logs, proxy logs, and Referer headers.
 *
 * Card 0864de63 (Cybersec MINOR on the b267df80 gate): the concrete occurrence -- Gemini's
 * `?key=$GEMINI_KEY` -- was found and fixed BY HAND (moved to an x-goog-api-key header), but the
 * CLASS had no guard rule, so the next one would slip through the same way. There is NO sanctioned
 * escape hatch here (unlike `-H @file` for headers): a secret never belongs in a URL.
 */
function leaksTokenInUrlQuery(invocation: string): boolean {
  const re = new RegExp(`[?&](${CREDENTIAL_QUERY_PARAMS})=\\$(\\(|\\{|[A-Za-z_])`, 'i')
  return re.test(invocation)
}

/**
 * The same rule, but for a `curl -G` invocation, where curl BUILDS the query string from
 * --data/--data-urlencode instead of it appearing literally in the URL (card 2834e7f3 gap 3):
 *
 *   curl -s -G "https://x/v1" --data-urlencode "key=$K"
 *
 * The resulting request URL -- and therefore the access log, the proxy log and the Referer --
 * carries the credential exactly as if it had been written inline. (argv is NOT the exposure here:
 * --data-urlencode's value is an argv element either way. The URL-side exposure is the point.)
 * Without `-G` those same flags become a POST BODY, which is the sanctioned form, so the `-G`
 * is what makes this a finding.
 */
function leaksTokenInGetQuery(invocation: string): boolean {
  if (!/(^|\s)-G(\s|$)|(^|\s)--get(\s|$)/.test(invocation)) return false
  const re = new RegExp(`--data(?:-urlencode|-raw)?\\s+["']?(${CREDENTIAL_QUERY_PARAMS})=\\$`, 'i')
  return re.test(invocation)
}

/**
 * A secret embedded in the URL PATH rather than the query (card 2834e7f3 gap 1). The live family
 * is the Telegram Bot API, which REQUIRES the token in the path -- `https://api.telegram.org/bot<TOKEN>/...`
 * -- so "move it to a header" is not available here.
 *
 * MEASURED, not read: with the URL passed as an argv element the token is visible in
 * /proc/<pid>/cmdline (verified live against a stalling listener); with the URL supplied through a
 * curl config (`-K -` / `-K file` / `--config`) the argv reads only `curl ... -K -` and the token
 * never appears. So the sanctioned form here is the config file, exactly parallel to `-H @file`.
 *
 * The rule therefore flags a path-embedded bot token ONLY when the invocation does not read its
 * URL from a config.
 */
function leaksTokenInUrlPath(invocation: string): boolean {
  if (!/api\.telegram\.org\/bot\$\{?[A-Za-z_]/.test(invocation)) return false
  return !/(^|\s)(-K|--config)(\s|=)/.test(invocation)
}

/**
 * Gap 2 (card 2834e7f3): a URL assembled into a VARIABLE first --
 *
 *   URL="https://x/v1?key=$K"
 *   curl -s "$URL"            # the curl line alone shows only $URL
 *
 * -- is invisible to any rule that only inspects reassembled curl invocations, and building a URL
 * in a variable is completely ordinary scripting, so the next real occurrence could easily take
 * this shape. This guard is a LINT on our own scripts (it catches a developer slip, it does not
 * chase an attacker), so scanning every line rather than only curl lines is the right trade: the
 * parameter names are already anchored as whole names, which is what keeps the false-positive rate
 * at zero on the current corpus.
 */
function credentialUrlLines(source: string): Array<{ text: string; startLine: number }> {
  return source
    .split('\n')
    .map((text, i) => ({ text, startLine: i + 1 }))
    .filter((l) => leaksTokenInUrlQuery(l.text))
}

function scanDir(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith('.sh'))
}

/**
 * Every text file under a shipped-template tree, recursively (card 2834e7f3 gap 4 + M1).
 *
 * Cybersec's finding: the guard forbade the argv-leak SHAPE in two directories while our own
 * SHIPPED documentation TAUGHT it. A SKILL.md is not executable, which is exactly why it is worse
 * than a script -- an agent following `dream` or `handoff` copies that
 * `-H "Authorization: Bearer $(cat ...)"` line into whatever it writes next, so the guard kept
 * removing symptoms while the source of the pattern shipped to every new install untouched.
 * It stopped being theoretical when three fresh scripts on card defcc189 were written that way.
 *
 * The keep-filter is derived from the EXTENSION, not from a list of filenames. A name list
 * ("SKILL.md or *.sh") passed while `references/*.md` -- which demonstrably carries the pattern in
 * the live skill tree -- stayed invisible. A guard scope that has to be maintained by hand drifts
 * behind the threat; an extension covers the file that has not been written yet.
 *
 * The scanner is text-based, so a fenced bash block inside markdown reads the same as a script.
 */
// `.json` is in the list because the seeded PreCompact hook prompt lives in
// seed-fleet-agents/*/.claude/settings.json as a JSON STRING, and it taught the argv shape three
// times per agent -- a file class the first extension list still missed for the same reason the
// name list missed `references/*.md` (card 3a042d4c). The scanner is text-based, so an escaped
// shell snippet inside a JSON string reads like any other line.
//
// `.template` (card 1a251ee5): templates/settings.json.template carries the exact same JSON-string
// PreCompact prompt as the seeded/installed settings.json above, but under a `.json.template`
// filename -- which this extension list did not match either, so widening the templates/ scan alone
// (without this) would have added the directory and STILL silently skipped the one file the card was
// about. No other tree currently ships a `.template` file (checked), so this is a pure addition.
const TEXT_FILE = /\.(md|sh|py|js|mjs|cjs|ts|json|template)$/

/**
 * True iff `dir` is the root of a nested git worktree -- it carries a `.git` FILE (not a
 * directory) pointing at the main repo's `.git/worktrees/<name>`. `git worktree add` always
 * writes this file at the checkout root, so its presence (and being a FILE, never a directory,
 * which is what a normal repo's `.git` is) is structural evidence, not a name guess.
 */
function isNestedWorktreeRoot(dir: string): boolean {
  const gitPath = join(dir, '.git')
  if (!existsSync(gitPath)) return false
  try {
    return statSync(gitPath).isFile()
  } catch {
    return false
  }
}

function scanTree(dir: string, base: string = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      // Card 7c72640e: a gate/QA agent's disposable worktree under agents/<agent>/.worktrees/ is a
      // full checkout, including a copy of THIS file's own fixture strings (deliberately-bad curl
      // examples the tests below exist to exercise). Walking into it re-scans those fixtures as if
      // they were live, shipped agent content, and false-reds every land while any such worktree
      // exists (measured 2026-11-20, msg 21979: a577d0a4 land REFUSED by 37 failures, all under
      // agents/qa2/.worktrees/gate-30aa8b29/src/__tests__/*.test.ts). `.worktrees` is excluded by
      // name (the fleet's own convention, belt-and-suspenders); `isNestedWorktreeRoot` catches the
      // same shape structurally wherever it sits, including a gate worktree created at some other
      // path under agents/.
      // Card 9aa41834: store/drafts is a GITIGNORED RUNTIME dir (.gitignore's `store/*` line) --
      // never shipped, so out of scope for a guard over what we ship, and under active read/write
      // churn from local-LLM draft reviews while this suite runs. Walking it raced with
      // gemini-orchestrator-draft-review.test.ts's beforeEach/afterAll, which creates and removes a
      // real file at store/drafts/ghostlocal1/1-leaf.md -- this scan snapshots that file's presence
      // at collection time, and a later readFileSync() in this file's own tests threw ENOENT when
      // the other file's afterAll had already removed it. Same exclusion shape as `.worktrees`
      // above: a name, not a conditional on which root is being walked, since no shipped tree needs
      // a directory named `drafts` and none currently has one (checked).
      if (entry.name === '.worktrees' || entry.name === 'drafts' || isNestedWorktreeRoot(full)) continue
      out.push(...scanTree(full, base))
    } else if (TEXT_FILE.test(entry.name)) out.push(relative(base, full))
  }
  return out
}

// Card 9aa41834 (QA2 FAIL 39589, following up the `drafts` fix above): a directory-name exclusion
// only covers ONE known live-churning path. INSTALLED_AGENTS_DIR (the live agents/ tree) is scanned
// the same way, and the set of runtime-cache files a live agent session creates/removes under its
// own agents/<agent>/.claude-config/ is open-ended -- e.g. agents/backend2/.claude-config/
// mcp-needs-auth-cache.json existed at scanTree()'s collection-time snapshot and was gone by the
// time an it.each case here called readFileSync() on it (reproduced live, 2/6 solo runs). A file
// that vanished between scan and read was never a stable part of the shipped corpus to begin with,
// so this treats that ENOENT as "skip this case", not a failure -- unlike the `drafts` fix, this
// applies to ANY readFileSync over a scanTree() result, because the live-churning path is not
// fixed to one name.
function readLiveFile(dir: string, file: string): string | null {
  try {
    return readFileSync(join(dir, file), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// Card b8859278 (QA2 FAIL 8977 + Cybersec NO-GO on 971f7d4f): scanDir only read the DIRECT children
// of store/ and scripts/, filtered to .sh -- so scripts/hooks/ (53 .py files + 2 .sh, none scanned),
// store/'s own subdirectories, and every non-.sh source anywhere under either tree were invisible to
// this guard. memory-lookup-nudge.py's `-H "Authorization: Bearer $(cat ...)"` recipe shipped and
// landed with nobody catching it here for exactly that reason. scanTree (already used below for
// seed-skills/templates/src) is recursive and TEXT_FILE-filtered (already includes .py); using it
// here closes both gaps -- the missing recursion AND the missing extension -- in one change.
const STORE_SCRIPTS = scanTree(STORE_DIR)
const SCRIPTS_SCRIPTS = scanTree(SCRIPTS_DIR)
const SEED_SKILL_DOCS = scanTree(SEED_SKILLS_DIR)
const SEED_AGENT_DOCS = scanTree(SEED_FLEET_AGENTS_DIR)
// Card 1a251ee5: templates/ (settings.json.template, CLAUDE.md.template, profiles/, sub-agents/,
// scheduled-tasks/) was never in this scan at all -- a SEPARATE gap from seed-fleet-agents/ and
// seed-skills/, both of which ARE scanned. That let templates/settings.json.template's PreCompact
// hook prompt carry the Bearer-in-argv shape in three places, undetected, while every agent scaffolded
// from it (and 6 already-running ones) inherited the leak.
const TEMPLATE_DOCS = scanTree(TEMPLATES_DIR)

/**
 * The INSTALLED side (card ec5173a5). Everything above guards what we SHIP; none of it can see what
 * is already deployed, and the two diverge: the 285f298 seed commit taught the argv shape, a
 * seed-only fix left 25 live occurrences across nine running agents, and the guard stayed green
 * throughout because `agents/` was outside its scope.
 *
 * `agents/` is gitignored and machine-local, so it does not exist on a fresh clone or in CI. That is
 * exactly the shape that produces a vacuous pass -- a scan over an absent directory finds nothing and
 * reports success. So presence is checked explicitly and the case SKIPS when the tree is absent,
 * rather than passing over an empty list. Where it does exist, the count assertion below makes the
 * coverage visible.
 *
 * Session transcripts under .claude-config/projects are not a concern here: they are .jsonl/.txt and
 * TEXT_FILE does not match them. Measured before relying on it -- 0 matching files under that path.
 *
 * WHICH agents/ -- REPO_ROOT is wrong when this file runs from fleet-test.sh's disposable worktree
 * (card c20f9a41). That tree's own `agents/` is always absent (gitignored, so `git worktree add`
 * never populates it), so every fleet-test.sh run -- the ONE sanctioned way to run this suite -- always
 * hit the empty-list branch above and never generated a single installed-agent test case, regardless
 * of what the REAL deployed agents actually contain. `git worktree list` answers this correctly from
 * ANY worktree: its first entry is always the MAIN worktree, which is the live install with the real
 * `agents/` tree, worktree or not. This is read-only (a directory listing), so it carries none of the
 * mutation risk that keeps this suite out of the live install otherwise -- unlike node_modules, this
 * scan target is never written to, here or in any other suite in this file.
 */
function liveInstallRoot(): string {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf-8' })
    const first = out.split('\n').find((l) => l.startsWith('worktree '))
    const path = first?.slice('worktree '.length).trim()
    return path || REPO_ROOT
  } catch {
    // Not a git checkout, git unavailable, or a single-worktree repo (CI): REPO_ROOT is already
    // correct in that case (a plain clone's own `agents/` IS the one to check, if any).
    return REPO_ROOT
  }
}
const INSTALLED_AGENTS_DIR = join(liveInstallRoot(), 'agents')
const INSTALLED_AGENT_DOCS = existsSync(INSTALLED_AGENTS_DIR)
  ? scanTree(INSTALLED_AGENTS_DIR)
  : []
// DERIVED from what the walk actually found, not from the directory existing. The fleet test
// worktree has an EMPTY `agents/` left behind by an earlier run, so `existsSync` alone reported an
// installed fleet where there is none and the coverage assertion below fired on a correct tree. An
// agent is present when it brought its CLAUDE.md; nothing else is evidence of an install.
const AGENTS_INSTALLED = INSTALLED_AGENT_DOCS.some((f) => f.endsWith('CLAUDE.md'))
const SEED_TASK_DOCS = scanTree(SEED_TASKS_DIR)

/**
 * The GENERATORS (card 2834e7f3, QA/Cybered re-gate). Everything above guards COPIES; these files
 * are where the copies come from. `src/web/agent-scaffold.ts` alone emitted the argv shape into
 * seven places of every new agent's CLAUDE.md, so each fresh agent was born teaching the leak no
 * matter how many shipped templates had been cleaned. Same for the heartbeat scaffold, the
 * federation onboarding brief and the kanban dispatch instructions.
 *
 * __tests__ is excluded because this file deliberately contains synthetic offenders.
 */
const SRC_FILES = scanTree(SRC_DIR).filter((f) => /\.ts$/.test(f) && !f.startsWith('__tests__'))

describe('no shipped script, template or GENERATOR puts a Bearer token in curl argv', () => {
  it('scans a non-trivial number of scripts in both directories (the guard is not vacuously passing)', () => {
    expect(STORE_SCRIPTS.length).toBeGreaterThan(10)
    expect(SCRIPTS_SCRIPTS.length).toBeGreaterThan(3)
  })

  it('scans the shipped seed-skills templates too (gap 4: the docs taught the leak)', () => {
    expect(SEED_SKILL_DOCS.length).toBeGreaterThan(30)
    // The five templates Cybersec named must be IN the corpus, by name -- a recursive walk that
    // silently stopped at the first level would still satisfy a bare count.
    for (const skill of ['dream', 'fleet-handoff', 'retrospective', 'approval-request-handling', 'ai-fleet-project-execution']) {
      expect(SEED_SKILL_DOCS).toContain(join(skill, 'SKILL.md'))
    }
    // M1: a `references/*.md` is neither SKILL.md nor *.sh, and the live skill tree proves that
    // file class carries the pattern. The extension filter is what puts it in scope.
    expect(SEED_SKILL_DOCS.some((f) => f.includes(`references${sep}`) && f.endsWith('.md'))).toBe(true)
  })

  it('scans the seeded fleet agents and scheduled tasks (they ship the same instructions)', () => {
    expect(SEED_AGENT_DOCS.filter((f) => f.endsWith('CLAUDE.md')).length).toBeGreaterThan(5)
    // The installed side, when there IS one. Stated as a conditional rather than skipped silently:
    // a reader of a green run can tell from the output whether the deployed agents were covered.
    if (AGENTS_INSTALLED) {
      expect(
        INSTALLED_AGENT_DOCS.filter((f) => f.endsWith('CLAUDE.md')).length,
        'agents/ exists but almost nothing was scanned -- the walk is not reaching the agent trees',
      ).toBeGreaterThan(5)
    }
    expect(SEED_TASK_DOCS.filter((f) => f.endsWith('SKILL.md')).length).toBeGreaterThan(3)
  })

  it('scans templates/ (card 1a251ee5: settings.json.template shipped the leak, unscanned)', () => {
    expect(TEMPLATE_DOCS.length).toBeGreaterThan(3)
    expect(TEMPLATE_DOCS).toContain('settings.json.template')
    // Recursive: profiles/, sub-agents/, scheduled-tasks/ are all subdirectories of templates/.
    expect(TEMPLATE_DOCS.some((f) => f.startsWith(`sub-agents${sep}`))).toBe(true)
  })

  it('scans the generators themselves, not only what they emit', () => {
    for (const generator of [
      join('web', 'agent-scaffold.ts'),
      join('web', 'heartbeat-agent-scaffold.ts'),
      join('web', 'federation', 'onboarding.ts'),
      join('web', 'routes', 'kanban.ts'),
    ]) {
      expect(SRC_FILES).toContain(generator)
    }
  })

  /**
   * Line numbers that sit inside a ```fenced``` block. Everything else in a .md file is prose.
   *
   * Needed for the ONE exemption below, and kept structural on purpose: a filename allowlist is the
   * exact failure mode this guard exists to prevent, so the rule is derived from the document instead
   * (card ec5173a5).
   */
  function fencedLines(source: string): Set<number> {
    const inside = new Set<number>()
    let open = false
    source.split('\n').forEach((line, i) => {
      if (/^\s*```/.test(line)) {
        open = !open
        return
      }
      if (open) inside.add(i + 1)
    })
    return inside
  }

  /**
   * Is this offender a security doc TEACHING the anti-pattern rather than using it?
   *
   * seed-skills/.../leak-safe-secret-probe/SKILL.md exists to tell an agent never to put a secret on
   * argv, and it shows the forbidden shape so the reader recognises it. Rewriting that to satisfy the
   * scanner would trade real teaching value for a green tick, so the exemption stays -- but it is now
   * a DECLARED one rather than one the guard infers from prose (card 48d5f255, Cybersec F1, raised
   * twice: msg 13936 on card 265fdc2c and again as the ec5173a5 NO-GO).
   *
   * WHAT THE OLD RULE DID AND WHY IT HAD TO GO. It exempted an unfenced curl whose PARAGRAPH matched
   * a negation word: never|do not|not|instead|avoid|wrong|bad|helyett|soha|**ne**. Two measured
   * problems, neither hypothetical in a bilingual corpus:
   *   * `ne`, `not` and `instead` are ordinary words. "use the header instead" written above a REAL
   *     leak exempts it silently -- and Hungarian `ne` matches inside a sentence about anything.
   *   * the enabling check `source.includes('```')` was FILE-level, so a single fenced block anywhere
   *     in a .sh turned the exemption on for every curl invocation in that file.
   *
   * WHAT IT DOES NOW. An occurrence is exempt only if it carries an EXPLICIT machine marker:
   *
   *     guard-allow: documented-anti-pattern <reason>
   *
   * somewhere in its own paragraph (the contiguous run of non-blank lines around it -- one bullet,
   * one comment block). The reason is required, not decorative: an empty marker does not exempt.
   *
   * A marker is a decision someone typed. Prose is a coincidence of vocabulary, and vocabulary is
   * exactly what an attacker (or a careless author) controls.
   *
   * FENCES STILL DISQUALIFY, and this is where I did NOT follow the card as written. It asked for
   * "inside a ```bash/```sh fence counts as documentation, OR an explicit marker". Implementing the
   * first half would INVERT the guarantee this guard has today: a fence is what a reader copy-pastes,
   * so a fenced command is a command whatever the surrounding prose claims, and exempting fenced
   * blocks would let every fenced leak through. Measured on the current corpus, nothing needs it --
   * all five exempted occurrences are unfenced prose. So the marker is the ONLY route, which is
   * strictly stronger than either the old rule or the card's version. Reported to the gate rather
   * than done quietly.
   */
  const GUARD_ALLOW = /guard-allow:\s*documented-anti-pattern\b(?<reason>[^\n]*)/

  /** The contiguous run of non-blank lines containing `startLine` -- one bullet, one comment block.
   *  LOCAL by construction, which is the half of Cybersec's finding the old file-level `includes`
   *  check failed: prose wraps, so a strictly line-local marker would need repeating on every line
   *  of the same sentence, but a file-wide one exempts neighbours that were never reviewed. */
  function paragraphAround(lines: string[], startLine: number): string[] {
    let from = startLine - 1
    while (from > 0 && (lines[from - 1] ?? '').trim() !== '') from -= 1
    let to = startLine - 1
    while (to + 1 < lines.length && (lines[to + 1] ?? '').trim() !== '') to += 1
    return lines.slice(from, to + 1)
  }

  /**
   * True iff the flagged line itself is inert -- a comment, a docstring line, or an HTML comment --
   * never live code (card 782820be, Cybersec). Mirrors the executable-line test
   * sync-agent-templates.sh already applies to its own rewrite scope
   * (`not line.lstrip().startswith('#')`), generalised to the other comment shapes this corpus's
   * three real markers actually sit on (a `#` line, a Python docstring opener, an HTML comment) plus
   * `//` for the .ts files in scope, even though nothing uses it there yet.
   */
  function isCommentLine(line: string): boolean {
    const t = line.trimStart()
    return (
      t.startsWith('#') ||
      t.startsWith('//') ||
      t.startsWith('"""') ||
      t.startsWith("'''") ||
      t.startsWith('<!--')
    )
  }

  /**
   * @param isMarkdown Markdown prose OUTSIDE a fence is never live code by construction -- the
   *   `fencedLines` check above already separates "fenced = command, copy-pasted verbatim" from
   *   "everything else = documentation", so the line-must-be-a-comment requirement below only
   *   applies to corpora where the file itself IS the executable/source artifact (.sh/.py/.ts/…).
   *   Applying it to markdown too broke a real exemption: leak-safe-secret-probe/SKILL.md teaches
   *   the forbidden shape across TWO bullet-prose lines with an HTML-comment marker below them, and
   *   a markdown bullet starts with `-`/`*`/plain text, never `#`.
   */
  /**
   * A per-agent RUNTIME narrative artifact -- `HANDOFF.md` or anything under a `memory/` directory,
   * the two live-state classes agents/backend3/CLAUDE.md's own memory-tier section defines. Neither
   * is shipped to a fresh install, neither is re-executed by anything; the NEXT session reads it as
   * history, the way a diary entry is read, not the way a script is run.
   *
   * Card 806707fa: five independent landings failed in one evening (cybersec skill-reference,
   * cybersec HANDOFF, cybersec memory, backend3 HANDOFF twice, qa2 HANDOFF:81) because an agent's
   * own incident write-up quoted the forbidden shape IN PROSE while narrating the incident, and the
   * existing `guard-allow` marker route (built for a reviewed, rarely-touched SKILL.md that
   * deliberately teaches the shape) does not fit a file that gets rewritten every session under
   * time pressure -- the SAME agent forgot the marker on its own HANDOFF.md twice in one night.
   * Distinguishing "this corpus is executable/shipped" from "this corpus is a live text-fact log"
   * is the prose-vs-code-fact split the fleet's own code-quality principle 12 states for a different
   * guard; the fix here is the same split applied to this one.
   *
   * Scoped narrowly, not a general "*.md is fine" carve-out (that would swallow every real teaching
   * doc too): only the exact `HANDOFF.md` basename, or a path that has a directory segment spelled
   * exactly `memory` -- not a substring match, so a file like `memory-forensics.md` (a real reference
   * doc under a security skill, seen in the corpus) does not qualify.
   */
  function isLiveNarrativeDocPath(file: string): boolean {
    const parts = file.split(sep)
    const base = parts[parts.length - 1]
    return base === 'HANDOFF.md' || parts.includes('memory')
  }

  /**
   * templates/retired-hook-prompts.json: byte-exact stock hook prompts earlier template versions
   * shipped (see its own `_comment`). `ensureAgentHooks` string-equality-matches an installed
   * agent's CURRENT hook prompt against these entries to tell "still the old stock text" from
   * "edited by the agent" -- rewriting the embedded curl examples to the safe header-file form
   * would break every entry's only job, which is to equal, byte for byte, what actually shipped.
   * Same "data, not instructions a human copy-pastes" rationale as `isLiveNarrativeDocPath` above,
   * one directory segment and one exact basename, not a general JSON carve-out.
   */
  function isByteExactSignatureDataPath(dir: string, file: string): boolean {
    return dir === TEMPLATES_DIR && file === 'retired-hook-prompts.json'
  }

  /**
   * @param isMarkdown Markdown prose OUTSIDE a fence is never live code by construction -- the
   *   `fencedLines` check above already separates "fenced = command, copy-pasted verbatim" from
   *   "everything else = documentation", so the line-must-be-a-comment requirement below only
   *   applies to corpora where the file itself IS the executable/source artifact (.sh/.py/.ts/…).
   *   Applying it to markdown too broke a real exemption: leak-safe-secret-probe/SKILL.md teaches
   *   the forbidden shape across TWO bullet-prose lines with an HTML-comment marker below them, and
   *   a markdown bullet starts with `-`/`*`/plain text, never `#`.
   * @param isLiveNarrativeDoc Card 806707fa. Unfenced text in a live per-agent narrative doc (see
   *   `isLiveNarrativeDocPath`) is exempt WITHOUT the marker -- no reason string, no paragraph scan.
   *   A fence still disqualifies (checked first, above, unconditionally): a fenced block is a
   *   command to copy-paste whatever file it sits in, narrative or not.
   */
  /**
   * Line numbers inside a block comment (JSDoc or plain) -- card a9417631 fix round
   * (CYBERSEC/CYBERED NO-GO 40557/40559/40562 F-2 follow-up). `isCommentLine` only recognises a
   * `//`/`#`/... LINE-comment opener, so a JSDoc `*` continuation line (the common multi-line
   * doc-comment style in this corpus) was never "comment-shaped" to it, and a quoted curl shape
   * documenting a RETIRED spelling inside a multi-line block comment got flagged as live code. Mirrors
   * `fencedLines`'s derive-from-content style and the same crude tradeoff (open/close tracked per
   * physical line, no nesting, no string-literal awareness): safe here because it can only make
   * the guard MORE lenient -- a line genuinely inside a block comment is never executable, same
   * guarantee `isCommentLine` already gives `//` lines.
   */
  function blockCommentLines(source: string): Set<number> {
    const inside = new Set<number>()
    let open = false
    source.split('\n').forEach((line, i) => {
      if (!open && line.includes('/*')) open = true
      if (open) inside.add(i + 1)
      if (open && line.includes('*/')) open = false
    })
    return inside
  }

  /**
   * src/web/agent-scaffold.ts's PRECOMPACT_* table (same card/F-2 follow-up): the OLD, shipped
   * curl shape a stock PreCompact hook prompt once carried, kept VERBATIM inside
   * `precompactCurls`/`PRECOMPACT_HELPER_UPGRADES` so `upgradePreCompactRecipesToHelper` can
   * recognise an unedited copy of it on an existing agent and rewrite it to the safe helper form.
   * It is comparison data a migration pass matches against, never itself passed to a shell --
   * same "byte-exact signature data the migration matches against, never executed" category as
   * `isByteExactSignatureDataPath` above, applied to a .ts literal table instead of a shipped
   * .json file. Bounded by the table's OWN markers (`const PRECOMPACT_PORTS = [` .. the next
   * top-level `]`), not a hardcoded line range, and scoped to exactly this dir+file: the real
   * generator in the same file (`buildSkillSection`) stays fully in scope for the guard.
   */
  function isPrecompactSignatureTableLine(dir: string, file: string, source: string, startLine: number): boolean {
    if (dir !== SRC_DIR || file !== join('web', 'agent-scaffold.ts')) return false
    const lines = source.split('\n')
    const from = lines.findIndex((l) => l.includes('const PRECOMPACT_PORTS ='))
    if (from === -1) return false
    const toRel = lines.slice(from + 1).findIndex((l) => l.trim() === ']')
    if (toRel === -1) return false
    const to = from + 1 + toRel
    const line0 = startLine - 1
    return line0 >= from && line0 <= to
  }

  function isDocumentedAntiPattern(
    source: string,
    startLine: number,
    isMarkdown: boolean,
    isLiveNarrativeDoc: boolean = false,
  ): boolean {
    if (fencedLines(source).has(startLine)) return false
    if (isLiveNarrativeDoc) return true
    const lines = source.split('\n')
    // The code-vs-prose gap (card 782820be): the marker+reason check alone said nothing about
    // whether the FLAGGED occurrence itself is live code. A real `curl ... # guard-allow: ...`
    // (marker trailing the offending line) or a marker on the line directly above with no blank
    // line between it both satisfied the old check while the flagged line stayed fully executable.
    if (!isMarkdown && !isCommentLine(lines[startLine - 1] ?? '') && !blockCommentLines(source).has(startLine)) {
      return false
    }
    const m = GUARD_ALLOW.exec(paragraphAround(lines, startLine).join('\n'))
    return (m?.groups?.['reason'] ?? '').trim().length > 0
  }

  const shellCases: Array<{ dir: string; file: string }> = [
    // The repo's own rulebook taught the argv shape in nine places while the guard enforced the
    // opposite everywhere else -- the most-read file in the project was the last one covered.
    { dir: REPO_ROOT, file: 'CLAUDE.md' },
    ...STORE_SCRIPTS.map((file) => ({ dir: STORE_DIR, file })),
    ...SCRIPTS_SCRIPTS.map((file) => ({ dir: SCRIPTS_DIR, file })),
    ...SEED_SKILL_DOCS.map((file) => ({ dir: SEED_SKILLS_DIR, file })),
    ...SEED_AGENT_DOCS.map((file) => ({ dir: SEED_FLEET_AGENTS_DIR, file })),
    ...SEED_TASK_DOCS.map((file) => ({ dir: SEED_TASKS_DIR, file })),
    ...TEMPLATE_DOCS.map((file) => ({ dir: TEMPLATES_DIR, file })),
    // The installed agents get the SAME scan as the templates they were copied from -- an empty list
    // when the tree is absent, which the coverage assertion above turns into a visible skip.
    ...INSTALLED_AGENT_DOCS.map((file) => ({ dir: INSTALLED_AGENTS_DIR, file })),
  ]

  const cases: Array<{ dir: string; file: string }> = [
    ...shellCases,
    ...SRC_FILES.map((file) => ({ dir: SRC_DIR, file })),
  ]

  it.each(cases)('$file: every curl reads its auth header from a file, never argv', ({ dir, file }) => {
    const source = readLiveFile(dir, file)
    if (source === null) return
    const isMarkdown = file.endsWith('.md')
    const isNarrative =
      (dir === INSTALLED_AGENTS_DIR && isLiveNarrativeDocPath(file)) || isByteExactSignatureDataPath(dir, file)
    const offenders = findCurlInvocations(source)
      .filter((c) => leaksTokenInArgv(c.text))
      .filter((c) => !isDocumentedAntiPattern(source, c.startLine, isMarkdown, isNarrative))
      .filter((c) => !isPrecompactSignatureTableLine(dir, file, source, c.startLine))
    if (offenders.length > 0) {
      const detail = offenders.map((o) => `  line ${o.startLine}: ${o.text.trim().slice(0, 100)}`).join('\n')
      throw new Error(
        `${file} passes a Bearer token in curl argv (/proc/<pid>/cmdline leak) at:\n${detail}\n` +
          `Fix: 0600 temp header file + \`-H @"$hdr_file"\`, trap 'rm -f "$hdr_file"' EXIT ` +
          `(see weekly-usage-panel-read.sh or offload-dispatch.sh).`,
      )
    }
  })

  // Scans EVERY line, not just curl invocations -- a URL built into a variable first would
  // otherwise slip through (card 2834e7f3 gap 2).
  //
  // SHELL CORPORA ONLY, deliberately. The rule's premise is that the URL becomes an argv element
  // of a spawned process; in TypeScript, a template literal that builds a URL is ordinary code and
  // spawns nothing, so the premise does not transfer. Applying it there produced exactly one hit,
  // `src/web.ts`'s browser bootstrap URL, which is a considered design (printed to stderr, kept
  // out of the pino stream on purpose) and not this card's subject. It is reported to the gate
  // rather than exempted here, because a hand-kept allowlist is the failure mode this card exists
  // to fix. The three CURL-shaped rules above DO run over src/ -- those inspect a command line.
  it.each(shellCases)('$file: no line builds a URL with a credential query parameter', ({ dir, file }) => {
    const source = readLiveFile(dir, file)
    if (source === null) return
    const isMarkdown = file.endsWith('.md')
    const isNarrative =
      (dir === INSTALLED_AGENTS_DIR && isLiveNarrativeDocPath(file)) || isByteExactSignatureDataPath(dir, file)
    const offenders = credentialUrlLines(source).filter(
      (o) => !isDocumentedAntiPattern(source, o.startLine, isMarkdown, isNarrative),
    )
    if (offenders.length > 0) {
      const detail = offenders.map((o) => `  line ${o.startLine}: ${o.text.trim().slice(0, 100)}`).join('\n')
      throw new Error(
        `${file} puts a credential in a URL query parameter at:\n${detail}\n` +
          `The URL is an argv element (/proc/<pid>/cmdline) AND lands in access/proxy logs and Referer. ` +
          `Fix: send it as a header instead (e.g. Gemini's \`?key=$K\` became \`x-goog-api-key\`), ` +
          `read from a 0600 temp file with \`-H @"$hdr_file"\` when the header itself is the secret.`,
      )
    }
  })

  it.each(cases)('$file: no curl -G builds a credential into the query string', ({ dir, file }) => {
    const source = readLiveFile(dir, file)
    if (source === null) return
    const offenders = findCurlInvocations(source).filter((c) => leaksTokenInGetQuery(c.text))
    if (offenders.length > 0) {
      const detail = offenders.map((o) => `  line ${o.startLine}: ${o.text.trim().slice(0, 100)}`).join('\n')
      throw new Error(
        `${file} uses \`curl -G\` with a credential in --data*, which curl appends to the QUERY STRING at:\n${detail}\n` +
          `Fix: drop -G so the same flags become a POST body, or move the credential to a header.`,
      )
    }
  })

  // ── the exemption itself, in BOTH directions (card 48d5f255, Cybersec F1 finding 3) ────────────
  //
  // Until now nothing exercised isDocumentedAntiPattern directly: every exempted occurrence in the
  // corpus was load-bearing (5 of 5), so there was no control population. If the rule silently
  // widened to cover a REAL leak, every test here would still be green -- which is the property a
  // security exemption must never have. These four cases are the control: two that must be exempt,
  // two that must not, differing only in the thing the rule claims to read.
  //
  // The offender line is identical in all four. Only the marker, the fence and the prose change.
  const LEAK_LINE = 'curl -s -H "Authorization: Bearer $TOK" "$DASH/api/x"'
  const exemptCount = (doc: string, isMarkdown = false, isNarrative = false) =>
    findCurlInvocations(doc)
      .filter((c) => leaksTokenInArgv(c.text))
      .filter((c) => isDocumentedAntiPattern(doc, c.startLine, isMarkdown, isNarrative)).length

  it('exemption: a marked prose occurrence IS exempt', () => {
    const doc = ['# guard-allow: documented-anti-pattern teaching the forbidden shape', `# ${LEAK_LINE}`].join('\n')
    expect(exemptCount(doc)).toBe(1)
  })

  it('exemption: the marker reaches the whole paragraph, because prose wraps', () => {
    // The real file needs this: the SKILL.md bullet carries TWO forbidden examples on consecutive
    // lines, and a strictly line-local marker would have to be repeated on each. The span is one
    // contiguous non-blank run -- one bullet, one comment block -- never the file.
    const doc = ['# guard-allow: documented-anti-pattern one bullet, two examples', '# first, prose', `# ${LEAK_LINE}`].join('\n')
    expect(exemptCount(doc)).toBe(1)
  })

  it('exemption: the SAME line without a marker is NOT exempt, however the prose is worded', () => {
    // Every word the old NEGATION rule accepted, in one sentence, above a real leak. This passed
    // before card 48d5f255 -- and `ne`/`not`/`instead` are ordinary words in a bilingual corpus, so
    // this is the accident the rule was one careless sentence away from.
    const doc = [
      '# Never put a token on argv -- do not do this, avoid it, use the header instead (ne, soha, helyett).',
      `# ${LEAK_LINE}`,
    ].join('\n')
    expect(exemptCount(doc)).toBe(0)
  })

  it('exemption: a marker with no reason does not exempt anything', () => {
    const doc = ['# guard-allow: documented-anti-pattern', `# ${LEAK_LINE}`].join('\n')
    expect(exemptCount(doc)).toBe(0)
  })

  it('exemption: a marker does NOT rescue a command inside a runnable fence', () => {
    // A fence is what a reader copy-pastes, so it stays a command whatever the marker claims. This
    // is where the card asked for the opposite ("inside a ```bash fence counts as documentation");
    // implementing that would exempt every fenced leak, so the marker is the only route instead.
    const doc = ['guard-allow: documented-anti-pattern I promise this is only an example', '```bash', LEAK_LINE, '```'].join('\n')
    expect(exemptCount(doc)).toBe(0)
  })

  it('exemption: a fence elsewhere in the file no longer switches the exemption on', () => {
    // Cybersec finding 2: the enabling check used to be `source.includes("```")`, i.e. FILE-level.
    // One fenced block anywhere in a .sh turned the exemption on for every curl in it. Here the
    // fence and the leak are unrelated neighbours and the leak must still be reported.
    const doc = ['```bash', 'echo unrelated', '```', '', '# use the header instead', `# ${LEAK_LINE}`].join('\n')
    expect(exemptCount(doc)).toBe(0)
  })

  // ── code vs. prose (card 782820be, Cybersec) ────────────────────────────────────────────────
  //
  // The marker+reason check alone said nothing about whether the FLAGGED occurrence is live code.
  // A real, executable curl with the marker trailing on its OWN line, or a marker on the line
  // directly above with no blank line between, both satisfied the old rule while the curl itself
  // stayed fully executable -- a live leak that types one comment to excuse itself.
  it('a REAL curl carrying the marker on its OWN line is NOT exempt -- it is live code, not a comment', () => {
    const doc = `${LEAK_LINE}  # guard-allow: documented-anti-pattern this is fine, trust me`
    expect(exemptCount(doc)).toBe(0)
  })

  it('a REAL curl with the marker on the line directly above (no blank line) is NOT exempt', () => {
    const doc = ['# guard-allow: documented-anti-pattern this is fine, trust me', LEAK_LINE].join('\n')
    expect(exemptCount(doc)).toBe(0)
  })

  it('a marked docstring-opener line IS exempt (the real sync-agent-templates.sh shape)', () => {
    // store/sync-agent-templates.sh:111-116: a Python docstring's FIRST line quotes the leak shape
    // it rewrites, with the marker on the very next (still-docstring) line.
    const doc = [
      `    """${LEAK_LINE}`,
      '    guard-allow: documented-anti-pattern the line above names the shape this function rewrites',
      '    """',
    ].join('\n')
    expect(exemptCount(doc)).toBe(1)
  })

  it('a marked HTML-comment line IS exempt', () => {
    const doc = [`<!-- ${LEAK_LINE}`, 'guard-allow: documented-anti-pattern shown for a docs reader -->'].join('\n')
    expect(exemptCount(doc)).toBe(1)
  })

  it('markdown bullet prose (no comment prefix at all) IS exempt when isMarkdown=true -- the real leak-safe-secret-probe/SKILL.md shape', () => {
    // agents/backend2/.claude/skills/leak-safe-secret-probe/SKILL.md:33-38: two forbidden examples
    // as plain bullet-continuation TEXT (no `#`, no docstring, no HTML comment on the offending
    // lines themselves), with the marker as an HTML comment BELOW them, before the safe fence. A
    // markdown bullet is never live code outside a fence, so isMarkdown=true must not require the
    // flagged line to look like a comment -- only that it is unfenced and the marker+reason exist
    // in its paragraph. This is the regression this fix's own first draft caused and this test
    // pins: requiring isCommentLine unconditionally broke this exact, real, legitimate exemption.
    const doc = [
      '- **In bash/curl, never on argv.** `curl "https://api/x?token=$SECRET"` or',
      `  even \`${LEAK_LINE}\` puts the secret in`,
      '  `/proc/<pid>/cmdline`. Feed curl a stdin config instead:',
      '  <!-- guard-allow: documented-anti-pattern the shapes above are the forbidden forms this bullet',
      '       exists to teach; both are inline prose, not runnable -->',
      '  ```bash',
      '  printf ... | curl -sS -K -',
      '  ```',
    ].join('\n')
    expect(exemptCount(doc, true)).toBe(1)
  })

  it('the SAME markdown bullet prose is NOT exempt when isMarkdown=false -- proves the flag actually gates the check', () => {
    const doc = [
      '- **In bash/curl, never on argv.** `curl "https://api/x?token=$SECRET"` or',
      `  even \`${LEAK_LINE}\` puts the secret in`,
      '  `/proc/<pid>/cmdline`. Feed curl a stdin config instead:',
      '  <!-- guard-allow: documented-anti-pattern the shapes above are the forbidden forms this bullet',
      '       exists to teach; both are inline prose, not runnable -->',
    ].join('\n')
    expect(exemptCount(doc, false)).toBe(0)
  })

  // ── live narrative docs (HANDOFF.md, memory/): card 806707fa ───────────────────────────────────
  //
  // These four are the same control shape as the marker exemption above: two that must be exempt,
  // two that must not, differing only in the thing isLiveNarrativeDoc claims to read.

  it('exemption: unfenced prose in a live narrative doc is exempt with NO marker at all', () => {
    // The exact failure mode from the incident: an agent narrates what tripped the OTHER guard,
    // quoting the forbidden shape as evidence, with no `guard-allow` anywhere in the file.
    const doc = `A landolas azert bukott, mert a live fajl szo szerint idezte: ${LEAK_LINE}`
    expect(exemptCount(doc, true, true)).toBe(1)
  })

  it('exemption: the SAME text is NOT exempt when isLiveNarrativeDoc is false -- proves the flag gates the check', () => {
    const doc = `A landolas azert bukott, mert a live fajl szo szerint idezte: ${LEAK_LINE}`
    expect(exemptCount(doc, true, false)).toBe(0)
  })

  it('a marker is NOT required for the narrative exemption to apply (unlike the SKILL.md route)', () => {
    // Same content as the "marker with no reason does not exempt anything" case above -- there an
    // empty/absent marker correctly fails a SHIPPED teaching doc. Here, for a narrative doc, no
    // marker is expected in the first place.
    const doc = [`# ${LEAK_LINE}`, '(no guard-allow marker anywhere in this file)'].join('\n')
    expect(exemptCount(doc, true, true)).toBe(1)
  })

  it('a fence still disqualifies inside a live narrative doc -- a fenced block is still a command', () => {
    const doc = ['Idezet a hibarol:', '```bash', LEAK_LINE, '```'].join('\n')
    expect(exemptCount(doc, true, true)).toBe(0)
  })

  it.each([
    ['HANDOFF.md', true],
    [join('memory', 'MEMORY.md'), true],
    [join('memory', 'topic-testing-traps.md'), true],
    [join('.claude-config', 'projects', '-home-neon-marveen', 'memory', 'topic-x.md'), true],
    // Substring lookalike, not a real `memory` directory segment -- must NOT qualify (the real
    // corpus has agents/cybersec/.claude/skills/reverse-engineering/references/memory-forensics.md).
    [join('references', 'memory-forensics.md'), false],
    ['HANDOFF.md.bak', false],
    [join('notes', 'HANDOFF.md'), true], // basename match alone is enough, wherever it sits
    ['CLAUDE.md', false],
  ])('isLiveNarrativeDocPath(%s) -> %s', (relPath, expected) => {
    expect(isLiveNarrativeDocPath(relPath)).toBe(expected)
  })

  it('the narrative exemption only applies to the INSTALLED agents/ scan, not shipped seed templates', () => {
    // A shipped template is reviewed, rarely-touched material -- the class this exemption was built
    // to route AROUND, not through. Ships nothing today named this way (checked), but the dir check
    // at the call site is what keeps it that way if one ever is.
    expect(SEED_FLEET_AGENTS_DIR).not.toBe(INSTALLED_AGENTS_DIR)
  })

  it.each(cases)('$file: a path-embedded bot token is read from a curl config, not argv', ({ dir, file }) => {
    const source = readLiveFile(dir, file)
    if (source === null) return
    const offenders = findCurlInvocations(source).filter((c) => leaksTokenInUrlPath(c.text))
    if (offenders.length > 0) {
      const detail = offenders.map((o) => `  line ${o.startLine}: ${o.text.trim().slice(0, 100)}`).join('\n')
      throw new Error(
        `${file} passes a Telegram bot token in the URL PATH as a curl argument at:\n${detail}\n` +
          `The Bot API requires the token in the path, so it cannot move to a header. Fix: feed the URL ` +
          `through a curl config instead, so it never becomes an argv element:\n` +
          `  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\\n' "$token" | curl -sS -K - --data-urlencode ...`,
      )
    }
  })
})

// RedHat NO-GO, card 1a046537 (upstream-sync batch 5, Gate-SHA 4102ef36): the curl-only scanner
// above missed a THIRD argv shape entirely -- a token handed to `python3 - "$PORT" "$TOKEN" ...`
// as a positional arg (seed-scheduled-tasks/nap-zaro/SKILL.md), which /proc/<pid>/cmdline exposes
// exactly like a curl argv token does. Fixed there by moving the token into the ENVIRONMENT
// (`TOKEN="$TOKEN" python3 - "$PORT" ...` + `os.environ['TOKEN']`), the same accepted boundary
// every other fixed script in this corpus already uses. This is the regression test the gate
// asked for, scoped to the token's own name so it does not also flag $PORT/$SINCE/other argv.
describe('no shipped script hands the dashboard Bearer token to python3 as a positional argument', () => {
  const corpus: Array<{ dir: string; file: string }> = [
    { dir: REPO_ROOT, file: 'CLAUDE.md' },
    ...STORE_SCRIPTS.map((file) => ({ dir: STORE_DIR, file })),
    ...SCRIPTS_SCRIPTS.map((file) => ({ dir: SCRIPTS_DIR, file })),
    ...SEED_SKILL_DOCS.map((file) => ({ dir: SEED_SKILLS_DIR, file })),
    ...SEED_AGENT_DOCS.map((file) => ({ dir: SEED_FLEET_AGENTS_DIR, file })),
    ...SEED_TASK_DOCS.map((file) => ({ dir: SEED_TASKS_DIR, file })),
    ...TEMPLATE_DOCS.map((file) => ({ dir: TEMPLATES_DIR, file })),
    ...INSTALLED_AGENT_DOCS.map((file) => ({ dir: INSTALLED_AGENTS_DIR, file })),
    ...SRC_FILES.map((file) => ({ dir: SRC_DIR, file })),
  ]

  // Cybersec, card 1a046537 delta-gate: the title is a template, not a plain string --
  // vitest's it.each interpolates every $word in it against the case object, so a literal
  // "$TOKEN" here (no such property on {dir, file}) rendered as "undefined" in every test
  // name. Spelled without the leading $ so it reads as prose, not a second placeholder.
  it.each(corpus)('$file: no python3 positional-argument TOKEN shape', ({ dir, file }) => {
    const source = readLiveFile(dir, file)
    if (source === null) return
    // Only the text AFTER the `python3` token counts as ITS argv -- `"$TOKEN"` appearing BEFORE
    // it on the same line belongs to an earlier pipe segment (printf feeding curl, e.g. `printf
    // ... "$TOKEN" | curl -H @- ... | python3 -c "..."`, the SAFE pattern used everywhere else in
    // this corpus) or an env-var prefix assignment (`TOKEN="$TOKEN" python3 - ...`, the fix this
    // test exists to pin) -- neither is python3's own argv.
    const offender = source.split('\n').find((line) => {
      if (/^\s*#/.test(line)) return false
      const m = line.match(/\bpython3\b/)
      if (!m) return false
      const after = line.slice(m.index! + m[0].length)
      return /"\$TOKEN"/.test(after)
    })
    expect(offender, `${file}: found a python3 invocation passing $TOKEN positionally: ${offender}`).toBeUndefined()
  })
})

describe('the scanner itself catches what a naive single-line regex would miss', () => {
  it('flags a Bearer header split onto a CONTINUATION line (the offload-dispatch.sh miss)', () => {
    const script = [
      '#!/usr/bin/env bash',
      'curl -s -X POST "$DASH/api/x" -H "Content-Type: application/json" \\',
      '  -H "Authorization: Bearer $TOK" \\',
      "  -d '{}'",
    ].join('\n')
    const offenders = findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))
    expect(offenders).toHaveLength(1)
    expect(offenders[0]?.startLine).toBe(2) // the curl starts on line 2, not the header line
  })

  it('flags a Bearer header via COMMAND SUBSTITUTION, not just a bare variable (the channels.sh/doctor.sh miss)', () => {
    // $(cat "...") is not a bare `$VAR` -- a regex anchored on `\$[A-Za-z_]` doesn't match the `(`
    // and silently passes this, exactly what happened to an earlier draft of this guard.
    const script = [
      '#!/usr/bin/env bash',
      'curl -s -H "Authorization: Bearer $(cat "store/.dashboard-token")" "$DASH/api/x"',
    ].join('\n')
    const offenders = findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))
    expect(offenders).toHaveLength(1)
  })

  // One "line" can hold several commands -- a seeded PreCompact prompt is a single JSON string
  // with three curls in it. Without splitting at each `curl`, the fixed command's `-H @-` cleared
  // the whole chunk and vouched for its leaking neighbour, and the guard reported green over a
  // live offender.
  it('judges each curl separately when one line carries several commands', () => {
    const oneLine =
      `printf 'Authorization: Bearer %s\\n' "$(cat tok)" | curl -H @- -s http://x/a` +
      ` && curl -s http://x/b -H "Authorization: Bearer $(cat tok)"`
    const offenders = findCurlInvocations(oneLine).filter((c) => leaksTokenInArgv(c.text))
    expect(offenders).toHaveLength(1)
    expect(offenders[0]?.text).toContain('http://x/b')
  })

  it('does not double-count a single command that spans continuation lines', () => {
    const script = [
      '#!/usr/bin/env bash',
      'curl -s -X POST "$DASH/api/x" \\',
      '  -H "Authorization: Bearer $TOK" \\',
      "  -d '{}'",
    ].join('\n')
    expect(findCurlInvocations(script)).toHaveLength(1)
  })

  // A SKILL.md is prose with fenced bash, so the scanner must read it the same way it reads a
  // script -- otherwise gap 4 reopens the moment someone documents the old shape again.
  it('flags the argv shape inside a markdown fenced block, the way it appears in a SKILL.md', () => {
    const doc = [
      '## Memória mentés',
      '```bash',
      'curl -s -X POST http://localhost:3420/api/memories \\',
      '  -H "Content-Type: application/json" \\',
      '  -H "Authorization: Bearer $(cat store/.dashboard-token)" \\',
      "  -d '{\"content\":\"x\"}'",
      '```',
    ].join('\n')
    expect(findCurlInvocations(doc).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
  })

  // The form the five templates were converted TO. curl reads the header from a config on stdin,
  // so the token is never an argv element -- measured live against /proc/<pid>/cmdline: the `-H`
  // form showed the canary token, this one showed only `curl -s -K -`.
  it('does NOT flag the curl-config form the templates now teach', () => {
    const doc = [
      '```bash',
      `printf 'header = "Authorization: Bearer %s"\\n' "$(cat store/.dashboard-token)" \\`,
      '| curl -s -K - -X POST http://localhost:3420/api/memories \\',
      '  -H "Content-Type: application/json" \\',
      "  -d '{\"content\":\"x\"}'",
      '```',
    ].join('\n')
    expect(findCurlInvocations(doc).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })

  // The braced expansion `${TOK}` is the spelling this rule was blind to until card 2834e7f3, and
  // it was NOT a hypothetical: src/web/voice-directive.ts built a curl carrying
  // `-H "Authorization: Bearer ${token}"` -- with the token's VALUE, not a shell reference -- into
  // a command handed to an agent to run. Shipped since 7b185eb, present in dist, and the guard
  // scanned that very file and reported green. Both directions are pinned below, because a rule
  // widened until it flags the sanctioned form too is a rule someone switches off.
  it('flags a BRACED expansion, the shape a TS template literal produces', () => {
    const script = ['#!/usr/bin/env bash', 'curl -s -H "Authorization: Bearer ${token}" "$DASH/api/x"'].join('\n')
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
  })

  it('flags a braced expansion with a default, and a legacy backtick substitution', () => {
    const braced = 'curl -s -H "Authorization: Bearer ${TOK:-fallback}" "$DASH/api/x"'
    const backtick = 'curl -s -H "Authorization: Bearer `cat store/.dashboard-token`" "$DASH/api/x"'
    expect(findCurlInvocations(braced).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
    expect(findCurlInvocations(backtick).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
  })

  it('does NOT flag a braced expansion that is read from a header FILE', () => {
    const script = [
      '#!/usr/bin/env bash',
      'printf \'Authorization: Bearer %s\\n\' "${TOK}" > "$hdr"',
      'curl -s -H @"$hdr" "$DASH/api/x" -d @-',
    ].join('\n')
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })

  it('does NOT flag the sanctioned @headerfile pattern', () => {
    const script = [
      '#!/usr/bin/env bash',
      'hdr_file="$(mktemp)"; chmod 600 "$hdr_file"',
      "printf 'Authorization: Bearer %s\\n' \"$TOK\" > \"$hdr_file\"",
      'curl -s -H @"$hdr_file" "$DASH/api/x"',
    ].join('\n')
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })

  it('does NOT flag a curl with no Authorization header at all', () => {
    const script = '#!/usr/bin/env bash\ncurl -s "http://example.com"\n'
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })

  // Card f19cb1e1 (CYBERSEC GO F1 on ca6d7b9d): the header NAME/scheme match was case-sensitive,
  // so a lowercase `authorization: bearer $(...)` survived both this guard and the smaller
  // generator pin test unnoticed.
  it('flags a lowercase "authorization: bearer" header, not just the capitalized spelling', () => {
    const script = 'curl -s -H "authorization: bearer $(cat store/.dashboard-token)" "$DASH/api/x"'
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
  })

  // Card f19cb1e1 (same finding): curl's own `--oauth2-bearer <token>` flag puts a bearer token
  // in argv WITHOUT ever spelling the word "Authorization" -- a rule anchored on that word alone
  // is blind to it by construction. No sanctioned file-based form exists for this flag, so it is
  // never exempted the way `-H @"$hdr"` exempts the header form.
  it('flags --oauth2-bearer sourced from a variable or substitution', () => {
    for (const script of [
      'curl -s --oauth2-bearer "$(cat store/.dashboard-token)" "$DASH/api/x"',
      'curl -s --oauth2-bearer="${TOK}" "$DASH/api/x"',
      'curl -s --oauth2-bearer "$TOK" "$DASH/api/x"',
    ]) {
      expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text)), script).toHaveLength(1)
    }
  })

  it('does NOT flag --oauth2-bearer with a literal, non-interpolated placeholder (doc example)', () => {
    const script = 'curl -s --oauth2-bearer "<token>" "$DASH/api/x"'
    expect(findCurlInvocations(script).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })

  it('does NOT flag a MENTION of the pattern inside a comment or doc string (not a real curl call)', () => {
    // The guard only inspects lines that actually contain `curl`; a comment describing the bug class
    // without the word "curl" on the same joined invocation is data, not code.
    const script = '#!/usr/bin/env bash\n# never write Authorization: Bearer $TOK on a command line\necho hi\n'
    expect(findCurlInvocations(script)).toEqual([])
  })
})

// Card 0864de63: the URL-query rule. No store/ or scripts/ file carries this shape today (the one
// real occurrence, Gemini's `?key=$GEMINI_KEY`, was hand-fixed on the b267df80 gate), so the
// per-file assertions above pass vacuously for THIS rule. These synthetic cases are what makes the
// rule non-vacuous: they prove it fires on the class and does not fire on lookalikes.
describe('the URL-query credential rule (card 0864de63)', () => {
  function scan(lines: string[]): CurlInvocation[] {
    return findCurlInvocations(lines.join('\n')).filter((c) => leaksTokenInUrlQuery(c.text))
  }

  it('flags the exact shape that was hand-fixed: Gemini `?key=$VAR`', () => {
    const hits = scan([
      '#!/usr/bin/env bash',
      'curl -s "https://generativelanguage.googleapis.com/v1beta/models?key=$GEMINI_KEY"',
    ])
    expect(hits).toHaveLength(1)
    expect(hits[0]?.startLine).toBe(2)
  })

  it.each([
    ['bare variable', 'curl -s "https://api.example/v1?token=$TOK"'],
    ['command substitution', 'curl -s "https://api.example/v1?key=$(cat store/.k)"'],
    ['braced variable', 'curl -s "https://api.example/v1?api_key=${API_KEY}"'],
    ['second query param (&)', 'curl -s "https://api.example/v1?page=1&access_token=$TOK"'],
    ['hyphenated name', 'curl -s "https://api.example/v1?api-key=$K"'],
    ['uppercase param', 'curl -s "https://api.example/v1?TOKEN=$T"'],
    ['client secret', 'curl -s "https://api.example/oauth?client_secret=$CS"'],
    ['signature', 'curl -s "https://api.example/v1?signature=$SIG"'],
  ])('flags a credential in a URL query: %s', (_label, line) => {
    expect(scan(['#!/usr/bin/env bash', line])).toHaveLength(1)
  })

  it('flags a credential URL split across a CONTINUATION line', () => {
    const hits = scan([
      '#!/usr/bin/env bash',
      'curl -s -X POST \\',
      '  "https://api.example/v1?key=$K" \\',
      "  -d '{}'",
    ])
    expect(hits).toHaveLength(1)
    expect(hits[0]?.startLine).toBe(2)
  })

  it('does NOT flag `keyword` -- an ordinary search param that merely CONTAINS "key"', () => {
    // A substring match would make this rule unusable; the param name is anchored whole.
    expect(scan(['#!/usr/bin/env bash', 'curl -s "https://api.example/search?keyword=$Q"'])).toEqual([])
  })

  it('does NOT flag other non-credential params that contain a credential substring', () => {
    expect(scan(['#!/usr/bin/env bash', 'curl -s "https://api.example/x?tokenize=$N&keyboard=$B&authors=$A"'])).toEqual([])
  })

  it('does NOT flag the sanctioned fix: the credential moved into a header', () => {
    expect(scan([
      '#!/usr/bin/env bash',
      'hdr="$(mktemp)"; chmod 600 "$hdr"',
      'printf \'x-goog-api-key: %s\\n\' "$GEMINI_KEY" > "$hdr"',
      'curl -s -H @"$hdr" "https://generativelanguage.googleapis.com/v1beta/models"',
    ])).toEqual([])
  })

  it('does NOT flag a URL with no credential param at all', () => {
    expect(scan(['#!/usr/bin/env bash', 'curl -s "https://api.example/v1?page=2&limit=50"'])).toEqual([])
  })

  it.each([
    ['OAuth authorization code', 'curl -s "https://idp.example/token?code=$AUTH_CODE"'],
    ['RFC 7523 JWT assertion', 'curl -s "https://idp.example/token?assertion=$JWT"'],
    ['session id', 'curl -s "https://api.example/v1?session=$SID"'],
    ['private key', 'curl -s "https://api.example/v1?private_key=$PK"'],
    ['Azure APIM subscription key', 'curl -s "https://api.example/v1?subscription-key=$SK"'],
    ['GitLab job token', 'curl -s "https://gitlab.example/api?job_token=$JT"'],
    ['GitLab private token', 'curl -s "https://gitlab.example/api?private_token=$PT"'],
  ])('flags the parameter names added by card 2834e7f3: %s', (_label, line) => {
    expect(scan(['#!/usr/bin/env bash', line])).toHaveLength(1)
  })

  it('does NOT flag `?country_code=` / `?postcode=` -- the lookalikes `code` could have cost us', () => {
    // `code` is the one added name with plausible noise. Whole-name anchoring keeps these clean.
    expect(scan(['#!/usr/bin/env bash', 'curl -s "https://api.example/x?country_code=$C&postcode=$P"'])).toEqual([])
  })

  it('is INDEPENDENT of the Bearer rule -- a URL leak with a correct @headerfile is still caught', () => {
    // The two rules cover different shapes; passing one must not excuse the other.
    const lines = [
      '#!/usr/bin/env bash',
      'curl -s -H @"$hdr" "https://api.example/v1?key=$K"',
    ]
    expect(scan(lines)).toHaveLength(1)
    expect(findCurlInvocations(lines.join('\n')).filter((c) => leaksTokenInArgv(c.text))).toEqual([])
  })
})

// Card 2834e7f3, gap 2: a URL assembled into a VARIABLE first is invisible to any rule that only
// inspects reassembled curl invocations -- and building a URL in a variable is ordinary scripting,
// so the next real occurrence could easily take this shape.
describe('URL built into a variable first (card 2834e7f3 gap 2)', () => {
  it('the OLD curl-only scan MISSES it (this is the gap, stated as a fact)', () => {
    const script = ['#!/usr/bin/env bash', 'URL="https://api.example/v1?key=$K"', 'curl -s "$URL"'].join('\n')
    // The curl line alone contains only `$URL`; nothing credential-shaped is visible there.
    expect(findCurlInvocations(script).filter((c) => leaksTokenInUrlQuery(c.text))).toEqual([])
  })

  it('the whole-file scan CATCHES it', () => {
    const script = ['#!/usr/bin/env bash', 'URL="https://api.example/v1?key=$K"', 'curl -s "$URL"'].join('\n')
    const hits = credentialUrlLines(script)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.startLine).toBe(2) // the assignment line, where the credential actually is
  })

  it.each([
    ['single-quoted assignment', "BASE='https://api.example/v1?token=$T'"],
    ['appended later', 'URL="$BASE?api_key=$K"'],
    ['a local in a function', '  local u="https://api.example/x?secret=$S"'],
    ['printf into a variable', 'u=$(printf "https://api.example/x?password=$P")'],
  ])('catches a credential URL on a non-curl line: %s', (_label, line) => {
    expect(credentialUrlLines(['#!/usr/bin/env bash', line].join('\n'))).toHaveLength(1)
  })

  it('does NOT flag an ordinary URL variable with no credential', () => {
    expect(credentialUrlLines('#!/usr/bin/env bash\nURL="https://api.example/v1?page=1&limit=50"\n')).toEqual([])
  })

  it('does NOT flag the `keyword` lookalike on a non-curl line either', () => {
    expect(credentialUrlLines('#!/usr/bin/env bash\nQ="https://api.example/search?keyword=$W"\n')).toEqual([])
  })
})

// Card 2834e7f3, gap 3 (second half): `curl -G` makes curl BUILD the query string, so a credential
// passed via --data-urlencode ends up in the request URL, the access log and the Referer.
describe('curl -G builds the credential into the query string (card 2834e7f3 gap 3)', () => {
  function scanG(lines: string[]) {
    return findCurlInvocations(lines.join('\n')).filter((c) => leaksTokenInGetQuery(c.text))
  }

  it('flags -G with a credential in --data-urlencode', () => {
    expect(scanG(['#!/usr/bin/env bash', 'curl -s -G "https://api.example/v1" --data-urlencode "key=$K"'])).toHaveLength(1)
  })

  it('flags the long form --get as well', () => {
    expect(scanG(['#!/usr/bin/env bash', 'curl -s --get "https://api.example/v1" --data-urlencode "token=$T"'])).toHaveLength(1)
  })

  it('flags it across a continuation line', () => {
    expect(scanG([
      '#!/usr/bin/env bash',
      'curl -s -G "https://api.example/v1" \\',
      '  --data-urlencode "api_key=$K"',
    ])).toHaveLength(1)
  })

  it('does NOT flag the SAME flags without -G -- that is a POST body, the sanctioned form', () => {
    // This is the exact shape every fixed Telegram caller now uses; flagging it would be a
    // false positive on our own remediation.
    expect(scanG(['#!/usr/bin/env bash', 'curl -s -X POST -K - --data-urlencode "text=$MSG"'])).toEqual([])
  })

  it('does NOT flag -G with only non-credential parameters', () => {
    expect(scanG(['#!/usr/bin/env bash', 'curl -s -G "https://api.example/v1" --data-urlencode "q=$Q"'])).toEqual([])
  })
})

// Card 2834e7f3, gap 1: the Telegram Bot API REQUIRES the token in the URL path, so "move it to a
// header" does not exist here. MEASURED against a live stalling listener: with the URL as an argv
// element the token is visible in /proc/<pid>/cmdline; with `-K` it is not.
describe('path-embedded bot token (card 2834e7f3 gap 1)', () => {
  function scanP(lines: string[]) {
    return findCurlInvocations(lines.join('\n')).filter((c) => leaksTokenInUrlPath(c.text))
  }

  it.each([
    ['bare variable', 'curl -s "https://api.telegram.org/bot$TOKEN/sendMessage"'],
    ['braced variable', 'curl -s "https://api.telegram.org/bot${token}/sendMessage"'],
    ['with -X POST', 'curl -s -X POST "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage"'],
  ])('flags a path token passed as an argument: %s', (_label, line) => {
    expect(scanP(['#!/usr/bin/env bash', line])).toHaveLength(1)
  })

  it('does NOT flag the sanctioned config form (`-K -`), which is what the 9 scripts now use', () => {
    expect(scanP([
      '#!/usr/bin/env bash',
      'printf \'url = "https://api.telegram.org/bot%s/sendMessage"\\n\' "$token" \\',
      '  | curl -sS --max-time 15 -K - \\',
      '    --data-urlencode "text=${msg}"',
    ])).toEqual([])
  })

  it('does NOT flag a Telegram URL with no variable in the path (a literal doc example)', () => {
    expect(scanP(['#!/usr/bin/env bash', 'curl -s "https://api.telegram.org/bot123456/getMe"'])).toEqual([])
  })
})

// Card 5a15cd5a (Cybersec NO-GO M1): a Python source file builds a curl recipe across several
// ADJACENT STRING LITERALS, joined by Python's own implicit concatenation -- not a shell `\`
// line-continuation. findCurlInvocations above only joins lines that END in `\`, so it missed the
// `curl ...` on one Python string and the `-H "Authorization: Bearer $(cat ...)"` on the very next
// one: two different "invocations" to the generic scanner, neither one individually matching the
// leak shape. This is exactly how forged_directive_text()'s argv-Bearer line (provenance-gate.py)
// shipped undetected by the scan above while this file's OWN other two directive-text builders
// (629, 680 at the time) already used the sanctioned stdin form right next to it.
//
// Scoped narrowly to this one file's emitted text rather than generalising the joiner to Python
// concatenation rules for every corpus file: the risk here is specifically "the TEXT an agent is
// TOLD to run", which only this file (and its siblings covered by the generic scan already) does.
describe('provenance-gate.py never tells an agent to put the token in curl argv (card 5a15cd5a M1)', () => {
  // Kódelv 12 (comment-bypass): this exact file ALSO documents the bad shape as a code comment,
  // warning future edits away from it (SECRET-IN-ARGV comment blocks at lines ~627 and ~678 at the
  // time this test was written) -- matching on raw source would flag that prose as a violation.
  // Strip pure `#`-comment lines before scanning, so the needle only fires on an EMITTED string.
  const PROVENANCE_GATE_SOURCE = readFileSync(join(SCRIPTS_DIR, 'hooks', 'provenance-gate.py'), 'utf-8')
  const PROVENANCE_GATE = PROVENANCE_GATE_SOURCE
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
  // Python's own f-string escaping (`\"Authorization: Bearer $(cat {token})\"`) puts a literal
  // backslash before the quote; match on the shape independent of the quote style.
  const ARGV_BEARER_RE = /Authorization:\s*Bearer\s*\$\(cat/

  it('the file exists and is non-trivial (the guard is not vacuously passing)', () => {
    expect(PROVENANCE_GATE.length).toBeGreaterThan(1000)
  })

  it('no emitted directive text puts the token in curl argv', () => {
    const match = PROVENANCE_GATE.match(ARGV_BEARER_RE)
    expect(match, match ? `found: ${match[0]}` : undefined).toBeNull()
  })
})

// Card 7c72640e: a nested gate/QA worktree under agents/<agent>/.worktrees/ carries a full copy of
// this very test file, including its deliberately-bad LEAK_LINE fixtures -- scanning it as if it
// were live, shipped agent content false-reds every land while any such worktree exists (measured
// 2026-11-20, msg 21979: 37 failures under agents/qa2/.worktrees/gate-30aa8b29).
describe('scanTree excludes nested gate/QA worktrees under agents/ (card 7c72640e)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'token-argv-guard-worktree-test-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('a nested worktree copy of this guard\'s own fixture file is NOT walked', () => {
    const nested = join(root, 'agent-x', '.worktrees', 'gate-abc123')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, '.git'), 'gitdir: /home/neon/marveen/.git/worktrees/gate-abc123\n')
    mkdirSync(join(nested, 'src', '__tests__'), { recursive: true })
    writeFileSync(
      join(nested, 'src', '__tests__', 'token-in-argv-guard.test.ts'),
      "const LEAK_LINE = 'curl -s -H \"Authorization: Bearer $TOK\" \"$DASH/api/x\"'\n",
    )
    expect(scanTree(root)).toEqual([])
  })

  it('a nested worktree is excluded even without the .worktrees name, by the .git FILE alone', () => {
    const nested = join(root, 'agent-x', 'some-other-dirname')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, '.git'), 'gitdir: /home/neon/marveen/.git/worktrees/gate-abc123\n')
    writeFileSync(join(nested, 'offender.sh'), 'curl -s -H "Authorization: Bearer $TOK" "$DASH/api/x"\n')
    expect(scanTree(root)).toEqual([])
  })

  it('an ordinary file in the agent\'s own tree, outside any worktree, is still walked (negative control)', () => {
    const agentDir = join(root, 'agent-x')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'CLAUDE.md'), 'a real leak: curl -s -H "Authorization: Bearer $TOK" "$DASH/api/x"\n')
    expect(scanTree(root)).toEqual([join('agent-x', 'CLAUDE.md')])
    // The underlying detection logic (what the walk feeds into) is unaffected by this fix --
    // confirmed directly, independent of the exemption any specific filename (e.g. HANDOFF.md)
    // may carry.
    const source = readFileSync(join(agentDir, 'CLAUDE.md'), 'utf-8')
    expect(findCurlInvocations(source).filter((c) => leaksTokenInArgv(c.text))).toHaveLength(1)
  })

  it('a non-.git directory literally named ".git" (a directory, not a worktree marker) is still walked', () => {
    // isNestedWorktreeRoot must check the entry is a FILE, not merely present -- a real repo's own
    // top-level `.git` is a DIRECTORY, and this guard must not treat every normal repo as a
    // worktree to skip.
    const dir = join(root, 'agent-x')
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, 'CLAUDE.md'), 'hello\n')
    expect(scanTree(root)).toEqual([join('agent-x', 'CLAUDE.md')])
  })
})

// Card 9aa41834: a `drafts` directory is gitignored runtime state (local-LLM draft files under
// store/drafts/<cardId>/), never shipped, and under active create/remove churn from
// gemini-orchestrator-draft-review.test.ts while this suite runs -- scanning it raced that
// churn and threw ENOENT on a file the other test's afterAll had already deleted.
describe('scanTree excludes a `drafts` directory (card 9aa41834)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'token-argv-guard-drafts-test-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('a file under a `drafts` directory is NOT walked, even with a real leak shape', () => {
    const draftDir = join(root, 'drafts', 'ghostlocal1')
    mkdirSync(draftDir, { recursive: true })
    writeFileSync(join(draftDir, '1-leaf.md'), 'curl -s -H "Authorization: Bearer $TOK" "$DASH/api/x"\n')
    expect(scanTree(root)).toEqual([])
  })

  it('CONTROL: a sibling directory with a similar but different name is still walked', () => {
    const dir = join(root, 'draft-notes')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.md'), 'hello\n')
    expect(scanTree(root)).toEqual([join('draft-notes', 'x.md')])
  })
})

describe('readLiveFile tolerates a file that vanishes between scan and read (card 9aa41834, QA2 FAIL 39589)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'token-argv-guard-vanish-test-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('returns null, not a thrown ENOENT, for a file removed after scanTree listed it', () => {
    const file = 'mcp-needs-auth-cache.json'
    writeFileSync(join(root, file), '{}\n')
    expect(scanTree(root)).toEqual([file]) // present at "collection time"
    rmSync(join(root, file)) // a live session removes it before the "read time" below
    expect(readLiveFile(root, file)).toBeNull()
  })

  it('CONTROL: a file that is still present reads normally', () => {
    const file = 'still-here.json'
    writeFileSync(join(root, file), '{"ok":true}\n')
    expect(readLiveFile(root, file)).toBe('{"ok":true}\n')
  })

  it('CONTROL: a non-ENOENT read error (a directory, not a file) still throws', () => {
    const dir = join(root, 'a-directory')
    mkdirSync(dir)
    expect(() => readLiveFile(root, 'a-directory')).toThrow()
  })
})
