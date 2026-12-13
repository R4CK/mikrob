import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, symlinkSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Refreshing a shipped file on an existing machine is a WRITE into someone
// else's install, so the rule that makes it acceptable has to hold under test.
//
// Why the refresh exists: seeding is skip-if-exists, so a fix to a file we ship
// reaches new installs only. That is how the kanban-audit task kept calling
// sqlite3/jq -- absent on a stock Linux box -- four times a day on every
// existing machine, with two of its steps dying silently.
//
// The rule: refresh ONLY a copy that is byte-identical to SOME version we
// shipped (any point in that path's history, not just the newest), because then
// the operator provably never edited it. The direction that matters most is the
// NEGATIVE one: a locally modified file must survive untouched. Its failure
// would be silent -- the operator's edit would simply be gone -- so it gets the
// most explicit assertions here.

const ROOT = join(__dirname, '..', '..')
const UPDATE = readFileSync(join(ROOT, 'update.sh'), 'utf-8')
// DOCKERSEEDREFRESH1108: the refresh rules moved to scripts/lib/seed-refresh.sh (update.sh sources it); the functions
// are sliced from both, the update.sh-only checks below still read UPDATE.
const SHELL_SRC = UPDATE + '\n' + readFileSync(join(ROOT, 'scripts', 'lib', 'seed-refresh.sh'), 'utf-8')

function sliceShellFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`)
  if (start < 0) throw new Error(`function ${name}() not found`)
  const end = src.indexOf('\n}', start)
  if (end < 0) throw new Error(`unterminated ${name}()`)
  return src.slice(start, end + 2)
}

// The scheduled-task registry hooks are called from the refresh
// loop; with no built CLI in the fixture they only print a warning.
const FUNCS = [
  'prune_seedbaks',
  'render_seed_template',
  'render_seeded_task_config',
  'render_seed_stream',
  'seed_copy_is_untouched',
  'seed_copy_try_merge',
  'render_seed_file',
  'seed_en_file',
  'seed_copy_is_untouched_any',
  'seed_refresh_dir_lang',
  'sched_pre_verify_once',
  'refresh_one_seed_file',
  'refresh_untouched_seeds',
  'run_seed_refresh',
  'seed_refresh_groups',
  'seed_tracked_files',
  'register_seeded_schedules',
  'sched_task_verified_ok',
  'sched_task_all_shipped',
  'register_refreshed_schedule',
]
  .map((n) => sliceShellFn(SHELL_SRC, n))
  .join('\n')

function git(dir: string, args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
}

/** A throwaway install: a git repo with a seed history, plus a ~/.claude tree. */
function makeFixture() {
  const base = mkdtempSync(join(tmpdir(), 'seedrefresh-'))
  const install = join(base, 'install')
  const home = join(base, 'home')
  mkdirSync(join(install, 'seed-skills', 'demo'), { recursive: true })
  mkdirSync(join(install, 'seed-scheduled-tasks', 'demo-task'), { recursive: true })
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
  mkdirSync(join(home, '.claude', 'scheduled-tasks'), { recursive: true })
  writeFileSync(join(install, '.env'), 'MAIN_AGENT_ID=marveen\nBOT_NAME=Marveen\nOWNER_NAME=Szabolcs\nWEB_PORT=3420\n')

  git(install, ['init', '-q'])
  git(install, ['config', 'user.email', 'test@example.invalid'])
  git(install, ['config', 'user.name', 'test'])

  const skill = join(install, 'seed-skills', 'demo', 'SKILL.md')
  const task = join(install, 'seed-scheduled-tasks', 'demo-task', 'SKILL.md')
  const versions = ['v1 shipped\n', 'v2 shipped\n', 'v3 shipped (current)\n']
  const taskVersions = ['task v1 {{MAIN_AGENT_ID}}\n', 'task v2 {{MAIN_AGENT_ID}}\n', 'task v3 {{MAIN_AGENT_ID}}\n']
  for (let i = 0; i < versions.length; i++) {
    writeFileSync(skill, versions[i])
    writeFileSync(task, taskVersions[i])
    git(install, ['add', 'seed-skills/demo/SKILL.md', 'seed-scheduled-tasks/demo-task/SKILL.md'])
    git(install, ['commit', '-q', '-m', `v${i + 1}`])
  }
  return { base, install, home, versions, taskVersions }
}

function runRefresh(install: string, home: string): { out: string; code: number } {
  const script = join(install, 'probe.sh')
  writeFileSync(script, [
    'set -u',
    'GREEN=""; NC=""; ORANGE=""',
    `INSTALL_DIR="${install}"`,
    `HOME="${home}"`,
    'MAIN_AGENT_ID=""; BOT_NAME=""; OWNER_NAME=""; WEB_PORT=""',
    FUNCS,
    'run_seed_refresh',
  ].join('\n') + '\n')
  try {
    return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number }
    return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
  }
}

// Card 4276708e, Cybersec finding 1 (MEDIUM), and this one had ALREADY happened in production.
//
// `[ -d "$target_root/$name" ]` FOLLOWS SYMLINKS, so a directory symlink answered yes and every
// cp/mv below wrote THROUGH it into whatever it pointed at. Measured on the live install: 14 sp-*
// skill directories are symlinks into the vendored ~/.claude/external/superpowers checkout, and
// three files inside that third-party repo carried OUR seed content -- byte-identical to
// seed-skills/ (+70 lines) and different from the vendor's own HEAD. We had silently forked
// somebody else's repository through a `-d` test.
//
// The RED-BEFORE case is the second one: with only the `-d` test, the target file changes. It is
// worth stating why this could never have been caught by the existing cases -- every one of them
// creates the target with mkdirSync, so no test in this file had ever pointed the refresh at a
// symlink at all.
describe('seed backups do not accumulate without bound (card 4276708e, finding 2)', () => {
  it('keeps only the newest few and drops the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seedbak-'))
    try {
      const target = join(dir, 'f.md')
      writeFileSync(target, 'x')
      for (const s of ['1788500001', '1788500002', '1788500003', '1788500004', '1788500005', '1788500006']) {
        writeFileSync(`${target}.seedbak.${s}`, s)
      }
      const probe = join(dir, 'probe.sh')
      writeFileSync(probe, ['set -u', 'SEEDBAK_KEEP=3', sliceShellFn(UPDATE, 'prune_seedbaks'), `prune_seedbaks "${target}"`].join('\n') + '\n')
      execFileSync('bash', [probe], { stdio: 'pipe' })
      const left = readdirSync(dir).filter((f) => f.includes('.seedbak.')).sort()
      // Newest three survive; the file itself is untouched.
      expect(left).toEqual(['f.md.seedbak.1788500004', 'f.md.seedbak.1788500005', 'f.md.seedbak.1788500006'])
      expect(readFileSync(target, 'utf-8')).toBe('x')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is a no-op below the cap -- it must not eat the only backup there is', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seedbak-'))
    try {
      const target = join(dir, 'f.md')
      writeFileSync(target, 'x')
      writeFileSync(`${target}.seedbak.1788500001`, 'only one')
      const probe = join(dir, 'probe.sh')
      writeFileSync(probe, ['set -u', 'SEEDBAK_KEEP=3', sliceShellFn(UPDATE, 'prune_seedbaks'), `prune_seedbaks "${target}"`].join('\n') + '\n')
      execFileSync('bash', [probe], { stdio: 'pipe' })
      expect(existsSync(`${target}.seedbak.1788500001`)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the merge branch actually CALLS it -- a helper nothing invokes prunes nothing', () => {
    // Comment lines stripped: the rationale above the call names the function too, and a comment
    // must not be able to satisfy an assertion about a call.
    const code = sliceShellFn(UPDATE, 'seed_copy_try_merge')
      .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    expect(code).toContain('prune_seedbaks "$installed"')
  })
})

describe('seed refresh never writes THROUGH a symlinked target (card 4276708e)', () => {
  it('leaves a symlinked seed directory, and the tree it points at, completely alone', () => {
    const f = makeFixture()
    try {
      // Foreign ground: a vendored checkout we do not own. Its file matches an OLDER shipped
      // version, which is what makes this the REAL production shape -- that is precisely the state
      // seed_copy_is_untouched calls "provably not edited by the operator", so without the -L guard
      // the refresh happily overwrites it. Seeding it with arbitrary foreign text instead would let
      // the untouched-check protect the file on its own, and the guard could be deleted with every
      // test still green (measured: that first version of this test survived the mutation).
      const foreign = join(f.base, 'vendored', 'demo')
      mkdirSync(foreign, { recursive: true })
      writeFileSync(join(foreign, 'SKILL.md'), f.versions[0])

      // The install's seed dir is a SYMLINK to it -- exactly the live sp-* shape.
      symlinkSync(foreign, join(f.home, '.claude', 'skills', 'demo'))

      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      // The vendor's file is untouched -- still the OLD version, not refreshed to the current one.
      expect(readFileSync(join(foreign, 'SKILL.md'), 'utf-8')).toBe(f.versions[0])
      // ...and the link is still a link, not replaced by a real directory.
      expect(lstatSync(join(f.home, '.claude', 'skills', 'demo')).isSymbolicLink()).toBe(true)
      // ...and nothing was reported as refreshed, because nothing was ours to refresh.
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('still refreshes a REAL directory in the same run -- the guard skips links, not work', () => {
    // Without this, "never writes through a symlink" would also be satisfied by a refresh that
    // stopped working entirely.
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[0])
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
      expect(r.out).toMatch(/frissitve: 1/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

describe('seed refresh touches only provably untouched copies', () => {
  it('refreshes a copy that matches the CURRENT shipped version', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[2])
      expect(runRefresh(f.install, f.home).code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('refreshes a copy that matches an OLDER shipped version (two releases behind)', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[0])   // untouched, but ancient
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
      expect(r.out).toMatch(/frissitve: 1/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('NEVER overwrites a locally modified copy -- the failure that would be silent', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      const edited = f.versions[1] + '# the operator added this line\n'
      writeFileSync(join(dir, 'SKILL.md'), edited)
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)   // byte-for-byte
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a one-character edit is enough to be left alone', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      const edited = f.versions[2].replace('current', 'currenT')
      writeFileSync(join(dir, 'SKILL.md'), edited)
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('handles the TEMPLATED task copies in rendered form', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), 'task v1 marveen\n')          // rendered v1, untouched
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe('task v3 marveen\n')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('without MAIN_AGENT_ID the templated groups are skipped, the verbatim skills are still refreshed', () => {
    // DOCKERSEEDREFRESH1108 (a mutant of the gate survived): a copy rendered with an EMPTY agent id would compare equal
    // to an empty-id render, so only the gate keeps it from being rewritten.
    const f = makeFixture()
    try {
      writeFileSync(join(f.install, '.env'), 'BOT_NAME=Marveen\nOWNER_NAME=Szabolcs\nWEB_PORT=3420\n')
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), 'task v1 \n')
      const skill = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), f.versions[0])
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe('task v1 \n')
      expect(readFileSync(join(skill, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('leaves a modified TEMPLATED copy alone too', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      const edited = 'task v1 marveen\n# operator note\n'
      writeFileSync(join(dir, 'SKILL.md'), edited)
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('never visits a skill the operator authored (no seed source)', () => {
    const f = makeFixture()
    try {
      const mine = join(f.home, '.claude', 'skills', 'my-own-skill')
      mkdirSync(mine, { recursive: true })
      writeFileSync(join(mine, 'SKILL.md'), 'my own content\n')
      runRefresh(f.install, f.home)
      expect(readFileSync(join(mine, 'SKILL.md'), 'utf-8')).toBe('my own content\n')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  // Card 383829fc: a NEW file added to a seed directory in a later release never reached an
  // already-installed tree -- only a fresh install ever saw it, permanently. `f.install` here
  // ships a SECOND file the fixture's installed copy does not have yet.
  it('delivers a NEW file to an already-seeded directory (card 383829fc)', () => {
    const f = makeFixture()
    try {
      writeFileSync(join(f.install, 'seed-skills', 'demo', 'HELPER.md'), 'helper content\n')
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[2])   // the directory IS seeded (SKILL.md exists)
      const helperPath = join(dir, 'HELPER.md')
      expect(existsSync(helperPath)).toBe(false)
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(existsSync(helperPath)).toBe(true)
      expect(readFileSync(helperPath, 'utf-8')).toBe('helper content\n')
      expect(r.out).toMatch(/1 \(uj fajl potolva\)/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a new TEMPLATED file is delivered RENDERED, not verbatim', () => {
    const f = makeFixture()
    try {
      writeFileSync(join(f.install, 'seed-scheduled-tasks', 'demo-task', 'NEW-HELPER.md'), 'helper for {{MAIN_AGENT_ID}}\n')
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), 'task v3 marveen\n')   // seeded and untouched
      runRefresh(f.install, f.home)
      const helperPath = join(dir, 'NEW-HELPER.md')
      expect(existsSync(helperPath)).toBe(true)
      expect(readFileSync(helperPath, 'utf-8')).toBe('helper for marveen\n')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('MUTATION-PROOF: still does NOT deliver a new file into a directory that was never seeded at all', () => {
    // The directory-scope guard (the "does not create a directory" test below) has to keep holding
    // even with new-file delivery added -- a new file must never be the thing that smuggles a whole
    // new directory into an install that never had this skill seeded.
    const f = makeFixture()
    try {
      writeFileSync(join(f.install, 'seed-skills', 'demo', 'HELPER.md'), 'helper content\n')
      runRefresh(f.install, f.home)   // no demo/ in the target at all -- not even SKILL.md
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo'))).toBe(false)
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo', 'HELPER.md'))).toBe(false)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('does not create a directory that was never seeded here', () => {
    const f = makeFixture()
    try {
      runRefresh(f.install, f.home)   // no demo/ in the target at all
      // assert on the DIRECTORY, not just the file: a mutation that mkdir -p'd
      // the target still left the file absent, so a file-only check passed
      // while the guard was gone (mutation control, 2026-08-04).
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo'))).toBe(false)
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(false)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('heals a copy that is our own text UNRENDERED -- the placeholder transition (card 041681b5)', () => {
    // QA2's reproduction, on a live install: a file becomes a template AFTER it was already seeded
    // verbatim, so the installed copy is byte-identical to a shipped blob and still full of raw
    // {{...}}. Compared only against RENDERED hashes it matches nothing and is booked as an operator
    // edit -- permanently, on every future update. The card's own motivating example
    // (~/.claude/skills/local-llm-offload/SKILL.md) was exactly this file.
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.taskVersions[0]) // shipped v1, never rendered
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe('task v3 marveen\n')
      expect(r.out).toMatch(/frissitve: 1/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('...but an EDITED unrendered copy is still left alone -- the rule did not get looser', () => {
    // The whole risk of accepting raw blobs is that "untouched" starts meaning less. It does not:
    // the copy must still be byte-identical to something we shipped, and one added line ends it.
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      const edited = f.taskVersions[0] + '# operator note\n'
      writeFileSync(join(dir, 'SKILL.md'), edited)
      const r = runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('is idempotent: a second pass changes nothing and reports nothing', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[0])
      runRefresh(f.install, f.home)
      const after1 = readFileSync(join(dir, 'SKILL.md'), 'utf-8')
      const second = runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(after1)
      expect(second.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

// Card 4ba71429: seed_copy_is_untouched requires the WHOLE file to be byte-identical to something
// shipped, so ONE unrelated operator edit anywhere in a real, multi-line scheduled-task SKILL.md
// freezes EVERY future seed-side fix to that file forever -- measured live twice (gate-reconciler,
// heartbeat-consolidated): MikroB had to hand-sync a genuine seed fix (a dependency_blocked bullet)
// into both files because the operator had also touched an unrelated line (chat_id, a completion
// marker). These tests reproduce that shape directly: a multi-line file, the seed fix and the
// operator's own edit in DIFFERENT, well-separated regions.
function makeMultilineFixture() {
  const base = mkdtempSync(join(tmpdir(), 'seedmerge-'))
  const install = join(base, 'install')
  const home = join(base, 'home')
  mkdirSync(join(install, 'seed-scheduled-tasks', 'demo-task'), { recursive: true })
  mkdirSync(join(home, '.claude', 'scheduled-tasks'), { recursive: true })
  writeFileSync(join(install, '.env'), 'MAIN_AGENT_ID=marveen\nBOT_NAME=Marveen\nOWNER_NAME=Szabolcs\nWEB_PORT=3420\n')

  git(install, ['init', '-q'])
  git(install, ['config', 'user.email', 'test@example.invalid'])
  git(install, ['config', 'user.name', 'test'])

  const task = join(install, 'seed-scheduled-tasks', 'demo-task', 'SKILL.md')
  const v1 = ['# Task X', '- step 1', '- step 2', '- step 3', 'chat_id: {{CHAT_ID}}', ''].join('\n')
  // v2: a genuine seed-side fix, a NEW bullet -- the shape of the real dependency_blocked addition.
  const v2 = ['# Task X', '- step 1', '- step 2', '- step 2.5 (dependency_blocked check)', '- step 3', 'chat_id: {{CHAT_ID}}', ''].join(
    '\n',
  )
  writeFileSync(task, v1)
  git(install, ['add', 'seed-scheduled-tasks/demo-task/SKILL.md'])
  git(install, ['commit', '-q', '-m', 'v1'])
  writeFileSync(task, v2)
  git(install, ['add', 'seed-scheduled-tasks/demo-task/SKILL.md'])
  git(install, ['commit', '-q', '-m', 'v2'])
  return { base, install, home, v1, v2 }
}

describe('seed_copy_try_merge: a clean 3-way merge reaches a fix a whole-file hash never could (card 4ba71429)', () => {
  it('the real incident shape: operator edited the chat_id line, seed independently added a new bullet -- both survive', () => {
    const f = makeMultilineFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      // Operator's live copy: v1 rendered, but with the chat_id line hand-edited (the exact
      // MikroB-reported divergence source #2) -- untouched by the seed's own bullet-list fix.
      const operatorCopy = f.v1.replace('chat_id: {{CHAT_ID}}', 'chat_id: 555444333')
      writeFileSync(join(dir, 'SKILL.md'), operatorCopy)
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      const result = readFileSync(join(dir, 'SKILL.md'), 'utf-8')
      // The new seed bullet reached the file...
      expect(result).toContain('- step 2.5 (dependency_blocked check)')
      // ...AND the operator's own edit was not silently discarded.
      expect(result).toContain('chat_id: 555444333')
      expect(r.out).toMatch(/osszefesulve/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('the other real shape: operator appended a completion-marker line at the END, seed added a bullet in the MIDDLE -- both survive', () => {
    const f = makeMultilineFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      // MikroB-reported divergence source #1: an appended marker the operator added, never fed
      // back into the seed.
      const operatorCopy = f.v1.replace(/\n$/, '') + '\n<!-- kesz-jelzes-marker -->\n'
      writeFileSync(join(dir, 'SKILL.md'), operatorCopy)
      runRefresh(f.install, f.home)
      const result = readFileSync(join(dir, 'SKILL.md'), 'utf-8')
      expect(result).toContain('- step 2.5 (dependency_blocked check)')
      expect(result).toContain('<!-- kesz-jelzes-marker -->')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('writes a timestamped .bak of the pre-merge content before applying a clean merge', () => {
    const f = makeMultilineFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      const operatorCopy = f.v1.replace('chat_id: {{CHAT_ID}}', 'chat_id: 555444333')
      writeFileSync(join(dir, 'SKILL.md'), operatorCopy)
      runRefresh(f.install, f.home)
      const backups = readdirSync(dir).filter((n: string) => n.includes('.seedbak.'))
      expect(backups.length).toBe(1)
      expect(readFileSync(join(dir, backups[0]), 'utf-8')).toBe(operatorCopy)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a GENUINE conflict (both sides edit the SAME bullet) is left completely untouched, no partial merge', () => {
    const f = makeMultilineFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      // Operator rewrote the EXACT line the seed's v2 also changes ("- step 3" region is untouched
      // in v2, so instead collide on the SAME line v2 touches: reuse "- step 2" -> operator rewords it).
      const operatorCopy = f.v1.replace('- step 2', '- step 2 (operator reworded this exact step)')
      writeFileSync(join(dir, 'SKILL.md'), operatorCopy)
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      // Left byte-for-byte alone -- the core safety property this whole mechanism exists for.
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(operatorCopy)
      expect(r.out).not.toMatch(/osszefesulve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('task-config.json (non-.md) is NOT merge-attempted -- stays under the plain whole-file gate', () => {
    const f = makeMultilineFixture()
    try {
      const configSrc = join(f.install, 'seed-scheduled-tasks', 'demo-task', 'task-config.json')
      writeFileSync(configSrc, '{\n  "enabled": true,\n  "schedule": "0 8 * * *"\n}\n')
      git(f.install, ['add', 'seed-scheduled-tasks/demo-task/task-config.json'])
      git(f.install, ['commit', '-q', '-m', 'add config'])
      writeFileSync(configSrc, '{\n  "enabled": true,\n  "schedule": "*/30 * * * *"\n}\n')
      git(f.install, ['add', 'seed-scheduled-tasks/demo-task/task-config.json'])
      git(f.install, ['commit', '-q', '-m', 'change schedule'])

      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      const operatorConfig = '{\n  "enabled": false,\n  "schedule": "0 8 * * *"\n}\n'
      writeFileSync(join(dir, 'task-config.json'), operatorConfig)
      runRefresh(f.install, f.home)
      // Byte-for-byte alone, even though a line-based merge WOULD succeed cleanly here (different
      // lines) -- JSON stays out of scope for this card, a distinct structural risk profile.
      expect(readFileSync(join(dir, 'task-config.json'), 'utf-8')).toBe(operatorConfig)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

describe('the refresh runs where it can reach an already-current machine', () => {
  it('is called before the up-to-date early exit', () => {
    const lines = UPDATE.split('\n')
    const call = lines.findIndex((l) => /^run_seed_refresh$/.test(l)) + 1
    const branch = lines.findIndex((l) => l.includes('if [ "$OLD_VERSION" = "$NEW_VERSION" ]')) + 1
    expect(call).toBeGreaterThan(0)
    expect(call).toBeLessThan(branch)
  })

  it('does not touch CLAUDE.md -- that refresh stays behind its own flag', () => {
    const fn = sliceShellFn(SHELL_SRC, 'run_seed_refresh') + sliceShellFn(SHELL_SRC, 'seed_refresh_groups') + sliceShellFn(SHELL_SRC, 'refresh_untouched_seeds')
    expect(fn).not.toMatch(/CLAUDE\.md/)
    expect(UPDATE).toMatch(/REGEN_CLAUDEMD/)   // the flag still exists, unchanged
  })
})

// DOCKERSEEDREFRESH1108: the rules live in scripts/lib/seed-refresh.sh. update.sh loads it BEFORE the pull, so the run
// that pulls keeps the old update.sh with the old lib (the pull-run invariant of seed-lang-en); a torn checkout without
// the lib skips the refresh only, with one line, instead of dying under set -e.
describe('the shared seed-refresh lib (DOCKERSEEDREFRESH1108)', () => {
  it('update.sh sources the lib before the pull, guarded, and the lib defines functions only', () => {
    const lines = UPDATE.split('\n')
    const src = lines.findIndex((l) => l.trim() === '. "$INSTALL_DIR/scripts/lib/seed-refresh.sh" || true')
    const guard = lines.findIndex((l) => l === 'if [ -f "$INSTALL_DIR/scripts/lib/seed-refresh.sh" ]; then')
    const pull = lines.findIndex((l) => l.includes('git pull --ff-only origin "$CURRENT_BRANCH"'))
    expect(guard).toBeGreaterThan(0)
    expect(src).toBe(guard + 2)
    expect(pull).toBeGreaterThan(src)
    // Sourcing it sets no variable and prints nothing, under set -eu (measured by execution, not by reading the text).
    const lib = join(ROOT, 'scripts', 'lib', 'seed-refresh.sh')
    const probe = `set -eu\nb="$(compgen -v | grep -v '^_$' | sort)"\n. ${JSON.stringify(lib)}\na="$(compgen -v | grep -v '^_$' | grep -vx 'b' | sort)"\n[ "$a" = "$b" ] && echo same\ndeclare -F | awk '{print $3}' | sort | tr '\\n' ' '`
    const out = execFileSync('bash', ['-c', probe], { encoding: 'utf-8' })
    expect(out.split('\n')[0]).toBe('same')
    expect(out.split('\n')[1].trim().split(' ')).toEqual(['refresh_one_seed_file', 'refresh_untouched_seeds', 'register_refreshed_schedule', 'render_persona_file', 'render_seed_file', 'render_seed_stream',
      'render_seed_template', 'render_seeded_task_config', 'sched_pre_verify_once', 'sched_task_all_shipped', 'seed_copy_is_untouched_any', 'seed_en_file',
      'seed_refresh_dir_lang', 'seed_refresh_groups'])
  })

  it('without the lib run_seed_refresh prints one line and returns 0; nothing under ~/.claude changes', () => {
    const f = makeFixture()
    try {
      mkdirSync(join(f.home, '.claude', 'skills', 'demo'), { recursive: true })
      writeFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), f.versions[0])
      const before = readFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf-8')
      const fn = sliceShellFn(UPDATE, 'run_seed_refresh')
      const out = execFileSync('bash', ['-c', `set -eu\nGREEN=""; NC=""; ORANGE=""\nINSTALL_DIR=${JSON.stringify(f.install)}\n${fn}\nrun_seed_refresh\necho rc=$?`],
        { env: { ...process.env, HOME: f.home }, encoding: 'utf-8' })
      expect(out).toBe(`  seed refresh skipped: ${f.install}/scripts/lib/seed-refresh.sh is missing\nrc=0\n`)
      expect(readFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf-8')).toBe(before)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

// SEEDREFRESH826: the TOP-LEVEL scheduled-tasks/ dir was a one-shot seed --
// ensureDefaultScheduledTasks copies missing dirs at boot, update.sh never
// refreshed them, so every shipped fix reached new installs only (measured:
// 5/5 live seeded copies drifted on the reference host). Same untouched-only
// rule, plus the {{PROJECT_ROOT}} alias the node seeder resolves.
describe('top-level scheduled-tasks/ refresh (SEEDREFRESH826)', () => {
  function makeTopLevelFixture() {
    const base = mkdtempSync(join(tmpdir(), 'seedrefresh-top-'))
    const install = join(base, 'install')
    const home = join(base, 'home')
    // FORK ADDITION (card 39b32ac6): a SECOND seeded task, used as a witness. A negative case
    // ("a local edit survives") passes trivially when the refresh never ran at all -- measured
    // here by deleting the source line under test, which left that case green. The witness is
    // untouched and behind, so it must refresh in the SAME run; only then does the edited copy
    // being spared mean the rule held rather than the feature being absent.
    mkdirSync(join(install, 'scheduled-tasks', 'demo-top'), { recursive: true })
    mkdirSync(join(install, 'scheduled-tasks', 'demo-witness'), { recursive: true })
    mkdirSync(join(home, '.claude', 'scheduled-tasks'), { recursive: true })
    git(install, ['init', '-q'])
    git(install, ['config', 'user.email', 'test@example.invalid'])
    git(install, ['config', 'user.name', 'test'])
    const task = join(install, 'scheduled-tasks', 'demo-top', 'SKILL.md')
    const versions = [
      'top v1: cat {{PROJECT_ROOT}}/DREAM.md ({{MAIN_AGENT_ID}})\n',
      'top v2: cat {{PROJECT_ROOT}}/DREAM.md ({{MAIN_AGENT_ID}})\n',
    ]
    const witnessTask = join(install, 'scheduled-tasks', 'demo-witness', 'SKILL.md')
    for (let i = 0; i < versions.length; i++) {
      writeFileSync(task, versions[i])
      writeFileSync(witnessTask, versions[i])
      git(install, ['add', 'scheduled-tasks/demo-top/SKILL.md', 'scheduled-tasks/demo-witness/SKILL.md'])
      git(install, ['commit', '-q', '-m', `top v${i + 1}`])
    }
    // What the NODE seeder wrote at install time: v1 with PROJECT_ROOT and
    // MAIN_AGENT_ID resolved -- exactly the on-disk shape update.sh meets.
    const rendered = (s: string) => s.replaceAll('{{PROJECT_ROOT}}', install).replaceAll('{{MAIN_AGENT_ID}}', 'marveen')
    const liveDir = join(home, '.claude', 'scheduled-tasks', 'demo-top')
    mkdirSync(liveDir, { recursive: true })
    const witnessDir = join(home, '.claude', 'scheduled-tasks', 'demo-witness')
    mkdirSync(witnessDir, { recursive: true })
    return {
      base, install, home, versions, rendered,
      livePath: join(liveDir, 'SKILL.md'),
      witnessPath: join(witnessDir, 'SKILL.md'),
    }
  }

  function runRefreshAsMain(install: string, home: string): { out: string; code: number } {
    const script = join(install, 'probe-top.sh')
    writeFileSync(script, [
      'set -u',
      'GREEN=""; NC=""; ORANGE=""',
      `INSTALL_DIR="${install}"`,
      `HOME="${home}"`,
      'MAIN_AGENT_ID="marveen"; BOT_NAME="Bot"; OWNER_NAME="Owner"; WEB_PORT="3420"',
      FUNCS,
      'run_seed_refresh',
    ].join('\n') + '\n')
    try {
      return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
    }
  }

  it('an untouched node-seeded copy (old version, PROJECT_ROOT resolved) is refreshed to current', () => {
    const f = makeTopLevelFixture()
    try {
      writeFileSync(f.livePath, f.rendered(f.versions[0]))
      const r = runRefreshAsMain(f.install, f.home)
      expect(r.code).toBe(0)
      const after = readFileSync(f.livePath, 'utf-8')
      expect(after).toBe(f.rendered(f.versions[1]))
      expect(after).not.toContain('{{PROJECT_ROOT}}') // the alias renders, not leaks
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a locally modified top-level task copy survives byte-for-byte', () => {
    const f = makeTopLevelFixture()
    try {
      const edited = f.rendered(f.versions[0]) + '# helyi tanulsag, nem veszhet el\n'
      writeFileSync(f.livePath, edited)
      writeFileSync(f.witnessPath, f.rendered(f.versions[0]))
      const r = runRefreshAsMain(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(f.livePath, 'utf-8')).toBe(edited)
      // The witness proves the refresh actually reached this directory in this run.
      expect(readFileSync(f.witnessPath, 'utf-8')).toBe(f.rendered(f.versions[1]))
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('RED-BEFORE property: without the new source line, the top-level dir is out of scope', () => {
    // The pre-fix run_seed_refresh listed only seed-skills + seed-scheduled-tasks;
    // this pins that the fix is the source line, not an accident of the fixture.
    expect(FUNCS).toContain('refresh_untouched_seeds "scheduled-tasks"')
  })
})

// #2285: the dashboard seeder (copyTaskConfigWithAgentRewrite) writes a top-level
// task-config.json with "agent" set to MAIN_AGENT_ID, re-serialised, and no
// placeholder substitution. The refresh compared against the placeholder render,
// which kept the shipped literal "agent": "marveen": on any other MAIN_AGENT_ID an
// untouched config never matched, so a shipped config fix never arrived while its
// SKILL.md did.
describe('top-level task-config.json on a non-default MAIN_AGENT_ID (#2285)', () => {
  const v1 = { name: 'demo-cfg', type: 'dream-engine', schedule: '7 2 * * *', agent: 'marveen', note: '{{PROJECT_ROOT}}/x' }
  const v2 = { ...v1, type: 'heartbeat' }
  // Exactly what copyTaskConfigWithAgentRewrite writes.
  const seeded = (cfg: Record<string, unknown>, agent: string) => JSON.stringify({ ...cfg, agent }, null, 2) + '\n'

  function makeCfgFixture() {
    const base = mkdtempSync(join(tmpdir(), 'seedrefresh-cfg-'))
    const install = join(base, 'install')
    const home = join(base, 'home')
    const src = join(install, 'scheduled-tasks', 'demo-cfg')
    mkdirSync(src, { recursive: true })
    git(install, ['init', '-q'])
    git(install, ['config', 'user.email', 'test@example.invalid'])
    git(install, ['config', 'user.name', 'test'])
    for (const [i, cfg] of [v1, v2].entries()) {
      // The shipped files are 2-space JSON with the literal default agent.
      writeFileSync(join(src, 'task-config.json'), JSON.stringify(cfg, null, 2) + '\n')
      git(install, ['add', 'scheduled-tasks/demo-cfg/task-config.json'])
      git(install, ['commit', '-q', '-m', `cfg v${i + 1}`])
    }
    const liveDir = join(home, '.claude', 'scheduled-tasks', 'demo-cfg')
    mkdirSync(liveDir, { recursive: true })
    return { base, install, home, livePath: join(liveDir, 'task-config.json') }
  }

  function runAs(install: string, home: string, agent: string): { out: string; code: number } {
    const script = join(install, 'probe-cfg.sh')
    writeFileSync(script, [
      'set -u',
      'GREEN=""; NC=""; ORANGE=""',
      `INSTALL_DIR="${install}"`,
      `HOME="${home}"`,
      `MAIN_AGENT_ID="${agent}"; BOT_NAME="Bot"; OWNER_NAME="Owner"; WEB_PORT="3420"`,
      FUNCS,
      'run_seed_refresh',
    ].join('\n') + '\n')
    try {
      return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
    }
  }

  for (const agent of ['jarvis', 'marveen']) {
    it(`an untouched seeded config is refreshed on MAIN_AGENT_ID=${agent}, agent kept, nothing substituted`, () => {
      const f = makeCfgFixture()
      try {
        writeFileSync(f.livePath, seeded(v1, agent))
        const r = runAs(f.install, f.home, agent)
        expect(r.code).toBe(0)
        const after = readFileSync(f.livePath, 'utf-8')
        expect(after).toBe(seeded(v2, agent))
        expect(JSON.parse(after).agent).toBe(agent)
        expect(after).toContain('{{PROJECT_ROOT}}/x') // the node seeder substitutes nothing in a config
      } finally {
        rmSync(f.base, { recursive: true, force: true })
      }
    })
  }

  it('a hand-edited config (schedule changed) stays byte-for-byte on a non-default MAIN_AGENT_ID', () => {
    const f = makeCfgFixture()
    try {
      const edited = seeded({ ...v1, schedule: '30 3 * * *' }, 'jarvis')
      writeFileSync(f.livePath, edited)
      const r = runAs(f.install, f.home, 'jarvis')
      expect(r.code).toBe(0)
      expect(readFileSync(f.livePath, 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('an already-current config is not rewritten (idempotent, no refresh counted)', () => {
    const f = makeCfgFixture()
    try {
      writeFileSync(f.livePath, seeded(v2, 'jarvis'))
      const r = runAs(f.install, f.home, 'jarvis')
      expect(r.code).toBe(0)
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})
