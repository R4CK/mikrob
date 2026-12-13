import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Registration-completeness lint for scripts/hooks/.
//
// The recurring defect class this pins: a hook ships fully unit-tested but is
// registered NOWHERE, so it never fires in production while its suite stays
// green -- the reply-guard before #1028 registered its decision logic but not
// the Stop wiring, skill-usage-capture (#607) captured nothing for six weeks,
// and the ledger-live-drain never ran while its docs promised a schedule.
// Each was found by hand. This test finds the next one mechanically: every
// shipped hook script must be referenced by at least one REGISTRATION surface,
// or carry an explicit, reasoned exemption below.
//
// Two directions are enforced:
//   - UNWIRED: a hook that is neither registered nor exempted fails the build,
//     so a new hook cannot ship dead.
//   - STALE EXEMPTION: an exempted hook that IS now registered fails the
//     build, so the exemption list cannot rot into a blind spot -- when an
//     in-flight wiring PR lands, its entry must be deleted here.

const ROOT = join(__dirname, '..', '..')
const HOOKS_DIR = join(ROOT, 'scripts', 'hooks')

// Everywhere a hook can legitimately be wired into production, split by WHO
// the surface configures (TGSABLONHOOK921, 2026-09-21):
//
//   SEEDING surfaces configure every agent this install creates from now on:
//   the settings template each agent is seeded from, the code-side
//   registrations (agent-scaffold), and the two installer scripts.
//
//   CHECKOUT surfaces configure exactly ONE agent -- the one whose session cwd
//   is this checkout, i.e. the main agent -- through the repo's own project
//   settings.
//
// The two are not interchangeable, and the single concatenated corpus this
// lint used to build treated them as if they were: telegram-reply-directive.py
// was registered in .claude/settings.json (one agent) and absent from the
// template (every seeded agent), and the lint stayed green because "somewhere"
// was satisfied by the main agent's own file. Every newly seeded Telegram
// agent started without the hook: it composed its reply, wrote it into its
// tmux pane, never called the reply tool, and the owner saw nothing. An
// external install measured this on two agents (2026-09-11/12 and again after
// a 2026-09-14 image swap wiped a hand wiring the template had never carried).
const SEEDING_SURFACES = [
  'templates/settings.json.template',
  'src/web/agent-scaffold.ts',
  'scripts/install-telegram-progress-hook.sh',
  'scripts/install-slack-progress-hook.sh',
  'scripts/install-channel-image-hook.sh',
]
const CHECKOUT_SURFACES = ['.claude/settings.json']
const REGISTRATION_SURFACES = [...SEEDING_SURFACES, ...CHECKOUT_SURFACES]

// name -> why it is allowed to be unregistered. Keep every reason concrete;
// "misc" entries defeat the lint.
const EXEMPT: Record<string, string> = {
  'mcp-file-targets.mjs':
    'shared library (MCPWRITEGATE1104): names the local paths of an MCP tool call, imported by db-write-gate.mjs and self-pace-gate.mjs; not itself a hook',
  'py-inline-data.py':
    'helper run by db-write-gate.mjs (pythonDataVerdict, /usr/bin/python3 -I -S) to decide whether a Bash command\'s python code is data (INSTRFILES1104 A); not itself a hook',
  'ledger_lib.py':
    'shared library imported by the ledger hooks; not itself a hook',
  'secret_redact_lib.py':
    'shared library (card c1dee01d): the single canonical SECRET_PATTERNS list imported by ' +
    'activity_memory_capture.py and bash-egress-guard.py so both redactors stay in sync by ' +
    'construction (identity, not a copy); not itself a hook',
  'hook_errlog.py':
    'shared library (SILENTOLLAMA926): the one "report a hook failure visibly" helper, imported by hooks that want a loud log line without raising; not itself a hook (its own module docstring says so)',
  'command_prompt.py':
    'shared library: the one "is this prompt an owner slash command" check, imported by marveen-commands.py, inbox-drain.py and channel-inbox-drain.py; not itself a hook',
  'clearstate_lib.py':
    'shared library imported by clear-capture.py / clear-replay.py; not itself a hook',
  'shell_rescan_lib.py':
    'shared library: the detector imported by shell-rescan-guard.py; not itself a hook',
  'memory_frontmatter_lib.py':
    'shared library: the one memory-frontmatter check, imported by memory-frontmatter-gate.py (Write/Edit) and memory-frontmatter-bash-gate.py (Bash, KAPUEGYUT918); not itself a hook',
  'hook_switches.py':
    'shared library (HOOKDRIFT926): MARVEEN_DISABLED_HOOKS + stdin size cap, imported by tool-log-capture.py and read by scripts/hook-metadata.py; not itself a hook. ' +
    'Also (card 29206a91, c10421df7): a Python hook would import it for the same switches, but ' +
    'db-write-gate.mjs is JavaScript and cannot import it directly -- today it is checked only for ' +
    'documentation consistency (db-write-gate.test.ts\'s "known hook script" case: its ' +
    'DEFAULT_NON_DISABLEABLE set lists "db-write-gate" by name).',
  'email_extract.py':
    'shared library imported by outgoing-copy-gate.py (and the level-2 email approval gate, EMAILKAPU901 PR2); not itself a hook',
  'credential_lib.py':
    'shared library (CREDGATE1003, card 42d952bc) imported by credential-gate.py and credential-gate-cli.py: config/key/state/detector helpers; not itself a hook',
  'sender_check.py':
    'shared library imported by scripts/uptime-monitor.py for its outgoing-copy CONTENT check ' +
    'before a Telegram alert send (card 5dd0842a, Koteg 25, scoped port from upstream); not a ' +
    'PreToolUse/PostToolUse hook itself, same shape as email_extract.py above',
  'egress-lock-switch-seam-state.mjs':
    'shared in-process test-seam state (card c793fc28, CYBERSEC NO-GO 40858 F-1 / CYBERED NO-GO ' +
    '40872 F-1 / CYBERSEC NO-GO 40873 F-1): the dependency-free override store imported by the ' +
    'registered hook egress-gate.mjs and by src/web/egress-allowlist-trust.ts to default the ' +
    'egress-lock switch path in tests; no production code path calls its setter, it is not itself ' +
    'a PreToolUse/PostToolUse hook, same shape as the other shared-library entries above',
  'memory-save.sh':
    'legacy: referenced only by a historical rebuild prompt, wired nowhere; kept pending a maintainer decision to remove it',
  'telegram-ack.py':
    'unreferenced anywhere in the repo; dead code kept pending a maintainer decision to remove it',
  // Companion *.selftest.py files below: each tests a REGISTERED sibling hook (verified
  // directly against templates/settings.json.template / .claude/settings.json), and is
  // itself invoked as a test suite, never wired as a PreToolUse/PostToolUse hook.
  'blast-radius-guard.selftest.py':
    'selftest for blast-radius-guard.py, which is registered; the selftest itself is not a hook',
  'db-write-guard.selftest.py':
    'selftest for db-write-guard.py, which is registered; the selftest itself is not a hook',
  'bash-egress-guard.selftest.py':
    'selftest for bash-egress-guard.py, which is registered; the selftest itself is not a hook',
  'cd-chain-guard.selftest.py':
    'selftest for cd-chain-guard.py, which is registered; the selftest itself is not a hook',
  'git-protect-guard.selftest.py':
    'selftest for git-protect-guard.py, which is registered; the selftest itself is not a hook',
  'noisy-command-guard.selftest.py':
    'selftest for noisy-command-guard.py, which is registered; the selftest itself is not a hook',
  'npm-protect-guard.selftest.py':
    'selftest for npm-protect-guard.py, which is registered; the selftest itself is not a hook',
  'agent-key-secret-guard.selftest.py':
    'selftest for agent-key-secret-guard.py, which is registered; the selftest itself is not a hook',
  'outgoing-copy-gate.selftest.py':
    'selftest for outgoing-copy-gate.py, which is registered; the selftest itself is not a hook',
  'pentest-tool-install-guard.selftest.py':
    'selftest for pentest-tool-install-guard.py, which is registered; the selftest itself is not a hook',
  'symlinked-node-modules-guard.selftest.py':
    'selftest for symlinked-node-modules-guard.py, which is registered; the selftest itself is not a hook',
  'telegram_progress_watchdog.selftest.py':
    'selftest for telegram_progress_watchdog.py (card dadeab30), which is registered as a launchd/' +
    'systemd daemon, not a PreToolUse/PostToolUse hook; the selftest itself is not a hook',
  'provenance-gate-sender-sync.selftest.py':
    'drift guard for provenance-gate.py (card a65f3777): asserts its DIRECTIVE_SENDER literal matches ' +
    'src/web/system-directive-id.ts\'s SYSTEM_DIRECTIVE_SENDER; provenance-gate.py itself is registered, ' +
    'this file is a test suite, not a hook',
  'tool-log-capture.selftest.py':
    'selftest for tool-log-capture.py, which is registered; the selftest itself is not a hook',
  'live-checkout-write-guard.selftest.py':
    'selftest for live-checkout-write-guard.py, which is registered; the selftest itself is not a hook',
  'rule-trigger-inject.selftest.py':
    'selftest for rule-trigger-inject.py (card 6d68add3), which is registered; the selftest itself is not a hook',
  // Card e30b6a0a (backend3, 2026-12-08, upstream-sync Koteg 27 / upstream #2202): the
  // "opt-in second reviewer for high-risk tool calls" gate is a DELIBERATE, EXPLICIT
  // standing refusal, not a gap -- src/web/agent-scaffold.ts's own header comment states
  // "profileWantsSecondReviewer is the SAME shape (`p?.secondReviewer === true`, a new
  // fleet-wide opt-in security gate) -- NOT adopted either, same standing refusal" (next to
  // the already-refused credential-gate from Koteg 25). The hook file ships (merged in from
  // upstream) but src/web/profiles.ts's own secondReviewer flag is never wired into any
  // seedSettingsFromTemplate/bashEgressDeny call, on any REGISTRATION_SURFACE, by design.
  'second-reviewer-gate.py':
    'standing refusal (Koteg 27 / upstream #2202), not an unwired gap -- see ' +
    'src/web/agent-scaffold.ts header comment next to profileWantsSecondReviewer',
  // Card 4f15966e (backend, 2026-09-07): the four entries below PRE-DATE this test (all
  // present at pre-merge checkpoint b0e63a39) and are genuinely unwired on every
  // REGISTRATION_SURFACE -- this new completeness check is the first thing to notice, not
  // a regression this merge introduced. Left as an honest gap for a dedicated follow-up
  // card rather than silently activated here: wiring a dormant hook into production is a
  // real behavior change this merge-landing task should not decide unilaterally.
  'activity_memory_capture.py':
    'pre-existing (predates this merge), genuinely unwired on every known registration surface -- needs its own follow-up card, not activated here',
  'activity-memory-capture.selftest.py':
    'selftest for activity_memory_capture.py (note the underscore/hyphen naming mismatch between the hook and this selftest); the hook itself is unwired, see its own EXEMPT entry',
  'auto_obs_capture.py':
    'card f88289d6: built as a feature-flagged capability (store/auto-obs-capture-agents.json, enabled_agents defaults to []) -- deliberately NOT wired into settings.json in this landing; fleet activation is a separate, later decision (same split as the activity_memory_capture.py / claude-mem (A) pattern above)',
  'auto_obs_capture.selftest.py':
    'selftest for auto_obs_capture.py; the hook itself is unwired, see its own EXEMPT entry',
  'telegram_fallback_send.py':
    'agent-invoked CLI (manual Bot API fallback sender, see scripts/lib/send-telegram.sh), not a settings hook; since #1305 the progress installer no longer copies or names it',
  'telegram_fallback_send.selftest.py':
    'selftest for telegram_fallback_send.py; the hook itself is a CLI, not a settings hook, see its own EXEMPT entry',
  // telegram-image-resize.sh deliberately NOT exempted here (UPSTREAM-SYNC BATCH 4, card
  // 0b550d89): an earlier round already decided against this (src/fork-upstream/
  // acknowledged-conflicts.ts ~line 1855/1859) -- the file does not exist in this fork at all
  // (replaced by channel-image-resize.sh; the old path is only named in
  // scripts/install-channel-image-hook.sh's one-time migration cleanup, not as a hook). Adding
  // an EXEMPT entry for a ghost file is itself a stale/ghost entry, caught by this file's own
  // "every exemption points at a file that still exists" check. Upstream's own re-addition of
  // this exact entry (upstream-sync batch 6) was declined again for the same reason -- the file
  // still does not exist here.
  'channel-process-gate.py':
    'scheduled/CLI gate (--only / --notify / --json), not a settings hook: it compares the channels a session DECLARES against the plugin processes actually alive under it, which is a periodic check rather than a per-tool-call one',
  'mio-orszem-precheck.sh':
    'scheduler preCheck for the HOST-LOCAL marveen-io-kozosseg-orszem task (ORSICTX912): the mio community sentinel is this install\'s own and deliberately NOT seeded (a repo seed would ship it to every customer install), so its registration lives in the host ~/.claude/scheduled-tasks task-config -- outside this corpus by design. Wiring is gated on the ORSICTX912 activation order (host restart -> verify -> merge -> build+restart); the hermetic fail-direction tests are scripts/__tests__/mio-orszem-precheck.test.py.',
  'kg-prompt-pointer-hook.py':
    'card 69f63a1a: built as a feature-flagged capability (KG_PROMPT_HOOK_ENABLED default "0") -- deliberately NOT wired into settings.json in this landing; switch-on is gated on the per-session cap/dedupe + offered-row audit follow-up (card 35a0e556), itself a predecessor of the F9 KG_INJECT A/B pilot (card eed988e7). Same split as the activity_memory_capture.py / auto_obs_capture.py pattern above.',
  'kg-prompt-pointer-hook.selftest.sh':
    'selftest for kg-prompt-pointer-hook.py; the hook itself is unwired, see its own EXEMPT entry',
  'channel-image-resize.selftest.sh':
    'selftest for channel-image-resize.sh, which is registered; the selftest itself is not a hook',
}

function readSurfaces(rels: readonly string[]): string {
  let corpus = ''
  for (const rel of rels) {
    const p = join(ROOT, rel)
    if (existsSync(p)) corpus += readFileSync(p, 'utf-8')
  }
  return corpus
}

// The seeded scheduled tasks count as a registration too (a script may be
// driven by a schedule instead of a hook event), and they reach every install,
// so they sit in the general corpus -- but they are not a settings surface, so
// they play no part in the checkout-vs-seeding comparison below.
function scheduledTasksCorpus(): string {
  let corpus = ''
  const tasksDir = join(ROOT, 'scheduled-tasks')
  if (existsSync(tasksDir)) {
    for (const task of readdirSync(tasksDir)) {
      const skill = join(tasksDir, task, 'SKILL.md')
      if (existsSync(skill)) corpus += readFileSync(skill, 'utf-8')
      // A task's preCheck script is a schedule registration too: the scheduler
      // runs it on every tick (ledger-live-drain-precheck.sh).
      const config = join(tasksDir, task, 'task-config.json')
      if (existsSync(config)) corpus += readFileSync(config, 'utf-8')
    }
  }
  return corpus
}

function registrationCorpus(): string {
  return readSurfaces(REGISTRATION_SURFACES) + scheduledTasksCorpus()
}

// Hooks wired ONLY in the checkout's own project settings, each with the
// verified reason it is main-agent-only by design and must NOT be seeded to
// every agent. Keep every reason concrete and sourced (docstring, docs, PR):
// a "misc" entry here would re-open exactly the blind spot this split closes.
const CHECKOUT_ONLY: Record<string, string> = {
  'email-approval-gate.py':
    'level-aware email gate for the MAIN agent (EMAILKAPU901 PR2, #1149): its docstring scopes it to sessions rooted at PROJECT_ROOT, and sub-agents keep their unconditional hard-deny (email-send-gate.mjs), behind which this gate would be a no-op',
  'credential-gate.py':
    'credential-leak gate for outgoing letters (CREDGATE1003, card 42d952bc): wired statically in the checkout settings the same way as its closest sibling, email-approval-gate.py (same letter-content surface), not via the role-agent template; sub-agents keep the same hard-deny coverage from email-send-gate.mjs for the send-decision itself, behind which this content-level gate would be a no-op',
  'inbox-drain.py':
    'main-agent inbox PULL (#506): sub-agents are fed by the message router\'s tmux-push path, and draining them here too would double-deliver (docstring: "Main-agent ONLY")',
  'ledger-capture.py':
    'conversation-continuity ledger: docs/conversation-continuity.md wires the ledger trio in the PROJECT settings for the main channels session ("NOT user scope"); the sub-agent path is the clear-capture/clear-replay pair, which IS in the template',
  'ledger-turn-failure.py':
    'StopFailure half of the same ledger: like telegram-reply-guard.py it decides from ledger_lib.open_question_with_age, i.e. the conversation_log the main-only ledger trio writes; seeded alone it would find no open inbound and record nothing, a silent no-op',
  'ledger-outbound.py':
    'conversation-continuity ledger: same design as ledger-capture.py (docs/conversation-continuity.md, project settings only)',
  'ledger-replay.py':
    'conversation-continuity ledger: same design as ledger-capture.py; the docs state it is "wired in the repo\'s project settings only (the main agent)"',
  'persona-change-notify.py':
    'fleet-wide BY CONSTRUCTION, so one wiring already covers every agent: it resolves the repo root from its own file location, and watched() enumerates agents/*/CLAUDE.md and SOUL.md alongside the main pair. Seeding it per-agent would point every seeded session at the SAME store/.persona-hashes.json, and because the hook stamps the new digest BEFORE it sends, whichever session reaches it first silences the others -- the race can only LOSE an alert, so seeding would weaken the guard rather than extend it',
  'telegram-reply-guard.py':
    'the Stop-hook half of the Telegram reply enforcement (#856) decides from ledger_lib.open_question_with_age, i.e. the conversation_log the main-only ledger trio writes; seeded alone it would read an empty ledger and allow every stop, a silent no-op -- seeding it means seeding the ledger trio with it, a separate design decision',
  'rule-trigger-inject.py':
    'card 6d68add3 (C2, QA FAIL 43162 / CYBERSEC NO-GO 43163 fix round): just-in-time rule ' +
    'injection, wired statically in the checkout settings for the gated review/land; not yet ' +
    'ported to templates/settings.json.template or agent-scaffold.ts, pending prompty\'s real ' +
    'rule-triggers.json content (ca3ef56e) and MikroB\'s fleet-wide rollout decision -- seeding ' +
    'it today would run every sub-agent against the current 5-entry seed stub, not the final table',
  // telegram_progress.py / telegram_progress_clear.py / telegram_progress_reply_clear.py removed
  // from here (HOOKSTRIPFLEET913, upstream batch 3): the old reasoning below assumed
  // sub-agents never receive Telegram traffic directly, but channel-having sub-agents
  // (jumanji, mira) DO, and the #1307 isolated-config strip was dropping all four channel
  // hooks fleet-wide on every respawn with no project-scope writer to restore them. The fix
  // ports them into templates/settings.json.template (the strip-surviving seeding layer),
  // so they are no longer checkout-only -- see hookstripfleet-channel-hooks.test.ts.
}

// The direction that was blind: a hook the checkout's own settings wire, which
// no seeding surface carries and no entry explains. Pure so the mechanism can
// be tested on synthetic corpora, independent of the repo's current state.
export function unseededCheckoutHooks(
  names: readonly string[],
  checkoutCorpus: string,
  seedingCorpus: string,
  checkoutOnly: Record<string, string>,
): string[] {
  return names.filter(
    (name) => isRegistered(checkoutCorpus, name) && !(name in checkoutOnly) && !isRegistered(seedingCorpus, name),
  )
}

// A reference is a PATH ("/name") or a quoted token ("'name'" / "\"name\"") --
// never a bare substring, so "channel-inbox-drain.py" cannot satisfy
// "inbox-drain.py".
function isRegistered(corpus: string, name: string): boolean {
  return corpus.includes(`/${name}`) || corpus.includes(`'${name}'`) || corpus.includes(`"${name}"`)
}

function hookScripts(): string[] {
  return readdirSync(HOOKS_DIR)
    .filter((f) => f.endsWith('.py') || f.endsWith('.mjs') || f.endsWith('.sh'))
    .sort()
}

describe('hook registration completeness (scripts/hooks/)', () => {
  const corpus = registrationCorpus()

  it('every shipped hook is registered on some production surface, or reasoned-exempt', () => {
    const unwired = hookScripts().filter(
      (name) => !(name in EXEMPT) && !isRegistered(corpus, name),
    )
    expect(unwired, `unregistered hooks with no exemption: ${unwired.join(', ')} -- wire them or add a reasoned EXEMPT entry`).toEqual([])
  })

  it('no exemption has gone stale (an exempted hook that is now registered must drop its entry)', () => {
    const stale = Object.keys(EXEMPT).filter((name) => isRegistered(corpus, name))
    expect(stale, `stale exemptions (now registered): ${stale.join(', ')} -- delete their EXEMPT entries`).toEqual([])
  })

  it('every exemption points at a file that still exists (no ghost entries)', () => {
    const ghosts = Object.keys(EXEMPT).filter((name) => !existsSync(join(HOOKS_DIR, name)))
    expect(ghosts).toEqual([])
  })

  it('the boundary rule rejects substring matches (the channel-inbox-drain trap)', () => {
    expect(isRegistered('scripts/hooks/channel-inbox-drain.py', 'inbox-drain.py')).toBe(false)
    expect(isRegistered('scripts/hooks/inbox-drain.py', 'inbox-drain.py')).toBe(true)
    expect(isRegistered("join(PROJECT_ROOT, 'scripts', 'hooks', 'egress-gate.mjs')", 'egress-gate.mjs')).toBe(true)
  })
})

describe('seeding vs checkout surfaces (TGSABLONHOOK921: the main agent\'s own settings must not vouch for every other agent)', () => {
  const seeding = readSurfaces(SEEDING_SURFACES)
  const checkout = readSurfaces(CHECKOUT_SURFACES)

  it('every hook wired in the checkout\'s own settings is also on a SEEDING surface, or reasoned CHECKOUT_ONLY', () => {
    const unseeded = unseededCheckoutHooks(hookScripts(), checkout, seeding, CHECKOUT_ONLY)
    expect(
      unseeded,
      `hooks wired only for the checkout's own agent, so every newly seeded agent starts without them: ${unseeded.join(', ')} -- add them to templates/settings.json.template (or agent-scaffold), or add a reasoned CHECKOUT_ONLY entry`,
    ).toEqual([])
  })

  it('no CHECKOUT_ONLY entry has gone stale (a hook that is now seeded must drop its entry)', () => {
    const stale = Object.keys(CHECKOUT_ONLY).filter((name) => isRegistered(seeding, name))
    expect(stale, `stale CHECKOUT_ONLY entries (now seeded): ${stale.join(', ')}`).toEqual([])
  })

  it('every CHECKOUT_ONLY entry names a hook that exists AND is actually wired in the checkout settings', () => {
    const ghosts = Object.keys(CHECKOUT_ONLY).filter((name) => !existsSync(join(HOOKS_DIR, name)))
    expect(ghosts, `CHECKOUT_ONLY entries with no file: ${ghosts.join(', ')}`).toEqual([])
    const unwired = Object.keys(CHECKOUT_ONLY).filter((name) => !isRegistered(checkout, name))
    expect(unwired, `CHECKOUT_ONLY entries not wired in .claude/settings.json at all: ${unwired.join(', ')}`).toEqual([])
  })

  it('the mechanism flags a checkout-only hook on synthetic corpora, and stops flagging it once seeded', () => {
    // Independent of the repo's current state: this is what makes the
    // template revocation red (see the PR's gate), not the current file set.
    const names = ['a.py', 'b.py', 'c.py']
    const checkoutCorpus = 'python3 "$CLAUDE_PROJECT_DIR/scripts/hooks/a.py"\nscripts/hooks/b.py\n'
    const seededA = "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/a.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/a.py; exit 0'"
    expect(unseededCheckoutHooks(names, checkoutCorpus, '', {})).toEqual(['a.py', 'b.py'])
    expect(unseededCheckoutHooks(names, checkoutCorpus, seededA, {})).toEqual(['b.py'])
    expect(unseededCheckoutHooks(names, checkoutCorpus, seededA, { 'b.py': 'main-only by design' })).toEqual([])
    // A hook the checkout does not wire is nobody's problem here (c.py).
    expect(unseededCheckoutHooks(names, checkoutCorpus, '', { 'a.py': 'x', 'b.py': 'y' })).toEqual([])
  })
})
