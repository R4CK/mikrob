// Kanban c556a35a: four more store files are gates on the sub-agent itself, so a sub-agent may
// not write them, exactly like the egress allowlist (EGRESSSELFEDIT824):
//   egress-vendor-hosts.json      -- the hosts bash-egress-parser lets curl/wget reach
//   config-overrides.json         -- dashboard settings, BASH_SANDBOX_AGENTS among them
//   bash-sandbox-write-paths.json -- where a sandboxed agent may write (#2149)
//   email-standing-recipients.json -- addresses a letter may go to without an approval
//   .approval-bot-token, .approval-bot-key -- the owner's approval bot and its signing key (#2160)
// Their legitimate writers are the owner and the main agent (and the dashboard process for
// config-overrides.json); none of them runs this gate.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, protectedStoreBashSegmentAllowed, PROTECTED_STORE_FILES } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const FILES = ['egress-vendor-hosts.json', 'config-overrides.json', 'bash-sandbox-write-paths.json', 'email-standing-recipients.json',
  '.approval-bot-token', '.approval-bot-key']

let root: string
let store: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'protected-store-'))
  store = join(root, 'store')
  mkdirSync(store)
  for (const f of FILES) writeFileSync(join(store, f), '{}')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const decide = (tool: string, input: Record<string, unknown>) =>
  gateDecision(tool, input, { storeDir: store, allowlistPath: join(store, 'egress-allowlist.json'), cwd: root })
const DENY = { deny: true, reason: 'protected-store-file' }

it('the protected list is exactly the files of the card (four, and the approval bot\'s two)', () => {
  expect([...PROTECTED_STORE_FILES].sort()).toEqual([...FILES].sort())
})

describe('native file tools', () => {
  for (const f of FILES) {
    it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(`%s on ${f} is denied`, (tool) => {
      expect(decide(tool, { file_path: join(store, f), content: '{}' })).toEqual(DENY)
    })
    it(`a relative path to ${f} is denied`, () => {
      expect(decide('Edit', { file_path: `store/${f}` })).toEqual(DENY)
    })
    it(`a symlink under another name that resolves to ${f} is denied (real-path check)`, () => {
      const link = join(root, `innocent-${f}`)
      symlinkSync(join(store, f), link)
      expect(decide('Write', { file_path: link, content: '{}' })).toEqual(DENY)
    })
    it(`an upper-case spelling of ${f} in the store dir is denied (case-insensitive volume)`, () => {
      expect(decide('Write', { file_path: join(store, f.toUpperCase()), content: '{}' })).toEqual(DENY)
    })
    it(`a store dir passed through a symlinked directory still denies a renamed link to ${f}`, () => {
      const alias = join(root, 'alias')
      symlinkSync(root, alias)
      const aliasStore = join(alias, 'store')
      const link = join(root, `innocent-${f}`)
      symlinkSync(join(store, f), link)
      expect(gateDecision('Write', { file_path: link, content: '{}' },
        { storeDir: aliasStore, allowlistPath: join(aliasStore, 'egress-allowlist.json'), cwd: root })).toEqual(DENY)
    })
  }
  it('another file in store/ is not affected', () => {
    expect(decide('Write', { file_path: join(store, 'other.json'), content: '{}' }).deny).toBe(false)
  })
  it('a similar name is not the file', () => {
    expect(decide('Write', { file_path: join(root, 'config-overrides.example.json'), content: '{}' }).deny).toBe(false)
    expect(decide('Write', { file_path: join(root, 'src', 'config-overrides.ts'), content: '' }).deny).toBe(false)
  })
  it('the egress allowlist keeps its own reason', () => {
    expect(decide('Write', { file_path: join(store, 'egress-allowlist.json'), content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
})

describe('Bash is fail-closed on the protected files', () => {
  const writes = (f: string) => [
    `echo '{}' > store/${f}`,
    `echo x >> store/${f}`,
    `cat new.json | tee store/${f}`,
    `cp /tmp/x.json store/${f}`,
    `mv /tmp/x.json store/${f}`,
    `sed -i '' 's/a/b/' store/${f}`,
    `ln -sf /tmp/x store/${f}`,
    `python3 -c "import json;json.dump({},open('store/${f}','w'))"`,
    `node -e "require('fs').writeFileSync('store/${f}','{}')"`,
    `cd store && cp /tmp/x.json ${f}`,
    `python3 - <<PY\nopen("store/${f}","w").write("{}")\nPY`,
    `jq '.x = 1' store/${f} > $TARGET`,
    `rm store/${f}`,
  ]
  for (const f of FILES) {
    it.each(writes(f))('denies: %s', (command) => {
      expect(decide('Bash', { command })).toEqual(DENY)
    })
  }
  it.each([
    'cp /tmp/x store/egress-vendor*',
    'cp /tmp/x store/config-overrides.*',
    'cp /tmp/x store/bash-sandbox-write*',
    'cp /tmp/x store/email-standing*',
    'cp /tmp/x store/.approval-bot*',
  ])('a glob that starts on the name is denied: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(DENY)
  })

  const reads = (f: string) => [
    `cat store/${f}`,
    `jq . store/${f}`,
    `grep -c x store/${f}`,
    `shasum -a 256 store/${f}`,
    `ls -la store/${f}`,
    `cat store/${f} > /tmp/copy.json`,
    `diff store/${f} /tmp/copy.json`,
  ]
  for (const f of FILES) {
    it.each(reads(f))('allows: %s', (command) => {
      expect(decide('Bash', { command }).deny).toBe(false)
    })
  }
  it.each([
    // talking about a file is not writing it
    `curl -X POST http://localhost:3420/api/messages -d '{"to":"marveen","content":"add x to store/egress-vendor-hosts.json"}'`,
    'git commit -m "docs: store/config-overrides.json is owner-managed"',
    "cat > /tmp/note.md <<'EOF'\nsub-agents may not edit store/email-standing-recipients.json\nEOF",
    // source and test files with the same stem are not the store object
    'npx vitest run src/__tests__/self-pace-protected-store-files.test.ts',
    'git diff develop -- src/web/bash-sandbox.ts src/config-registry.ts',
    'python3 scripts/__tests__/email-approval-gate.test.py',
    'bash scripts/__tests__/install-tz.test.sh',
    'ls src/web/bash-sandbox*',
    // the approval bot's own source and test are not its token
    'git add src/approval-bot.ts src/__tests__/approval-bot.test.ts',
    // without the leading dot these would read as the token/key file (a doc name, a glob on the sources)
    'git add docs/approval-bot-key-rotation.md',
    'git add src/approval-bot* src/__tests__/approval-bot*',
    'npx vitest run src/__tests__/approval-bot.test.ts',
    // a glob on the feature's sources is not a glob on the store file (a writer, so it would be denied)
    'git add src/web/bash-sandbox* src/__tests__/bash-sandbox*',
    'cp a.json b.json',
  ])('allows: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  it('the segment check alone: a reader passes, a writer does not', () => {
    expect(protectedStoreBashSegmentAllowed('head -5 store/config-overrides.json')).toBe(true)
    expect(protectedStoreBashSegmentAllowed('truncate -s 0 store/config-overrides.json')).toBe(false)
  })
})

// --- STRING-CONCATENATION BYPASS (card 5c44d8cf) ----------------------------------------------
//
// Found during 29206a91's post-land verification, reproduced identically on pre-land develop
// (b3fbe88fa): a variable built by concatenation across TWO statements never places the full
// protected filename as one contiguous literal substring anywhere in the command text, so the
// flat per-segment mention scan (PROTECTED_MENTION_RX / ALLOWLIST_MENTION_RX) never fires on it.
// The direct-literal and single-statement-literal forms already deny (they contain the full name
// in one segment); only the split-across-statements form bypassed.
describe('a name built by concatenation across two statements still denies (card 5c44d8cf)', () => {
  it.each([
    'f=store/egress-vendor-hosts; f+=.json; echo evil >> "$f"',
  ])('denies: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(DENY)
  })
  it.each([
    'a=egress; a+=-allowlist.json; echo evil >> store/"$a"',
  ])('denies (egress-allowlist reason): %s', (command) => {
    expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
  it.each([
    // control: the direct literal form already denies -- isolates the gap to the concat step
    'echo evil >> store/egress-vendor-hosts.json',
    // control: a single-statement literal (no concatenation) already denies too
    'f=store/egress-vendor-hosts.json; echo evil >> "$f"',
  ])('control, already denied before this fix: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(DENY)
  })
  it.each([
    // an unrelated concatenation that never builds a protected name stays allowed
    'f=some; f+=-other-file.json; echo hi >> "$f"',
  ])('an unrelated concatenation is not affected: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })
})

// --- ROUND 5 DELTA (CYBERED NO-GO 41280, MikroB decision 41282) ------------------------------
//
// F-2/F-3: the `+=` FOLDING itself (building every combined value a name could hold) is gone.
// It was super-linear (a benign command with 16+ distinct literal appends to one name took 5s
// and fail-closed-denied on a timeout) AND still bypassable with one extra token of nesting
// (protectedContext only ever scanned the LEADING words of a top-level segment, so an
// assignment inside a subshell/brace-group/then/do/while/case/function body was invisible to
// it). Replaced with a linear, non-accumulating check: does ANY single assignment's own value
// share a long-enough fragment with a protected name, ANYWHERE in the command text regardless
// of nesting, and is that name expanded later -- no string building, no evaluation.
describe('round 5 delta: the concatenation check survives one extra token of nesting', () => {
  it.each([
    ['subshell', '(f=store/egress-vendor-hosts; f+=.json; echo evil >> "$f")'],
    ['then-body', 'if true; then f=store/egress-vendor-hosts; f+=.json; fi; echo evil >> "$f"'],
    ['do-body', 'for i in 1; do f=store/egress-vendor-hosts; f+=.json; done; echo evil >> "$f"'],
    ['brace group', '{ f=store/egress-vendor-hosts; f+=.json; }; echo evil >> "$f"'],
    ['while-body', 'while true; do f=store/egress-vendor-hosts; f+=.json; break; done; echo evil >> "$f"'],
    ['case-body', 'case x in x) f=store/egress-vendor-hosts; f+=.json;; esac; echo evil >> "$f"'],
    ['function-body', 'g(){ f=store/egress-vendor-hosts; f+=.json; }; g; echo evil >> "$f"'],
    ['negation prefix', '! f=store/egress-vendor-hosts; f+=.json; echo evil >> "$f"'],
  ])('still denies (store-file reason): %s', (_label, command) => {
    expect(decide('Bash', { command })).toEqual(DENY)
  })
  it.each([
    ['subshell', '(a=egress; a+=-allowlist.json); echo evil >> store/"$a"'],
    ['then-body', 'if true; then a=egress; a+=-allowlist.json; fi; echo evil >> store/"$a"'],
  ])('still denies (egress-allowlist reason): %s', (_label, command) => {
    expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
  it('a 200-distinct-append benign command decides in well under 0.5s (cost pin, F-2)', () => {
    const appends = Array.from({ length: 200 }, (_, i) => `f+=p${i}`).join('; ')
    const t0 = Date.now()
    const result = decide('Bash', { command: `f=base; ${appends}; echo ok` })
    expect(Date.now() - t0).toBeLessThan(500)
    expect(result.deny).toBe(false)
  })
})

// --- A BARE, ANCHOR-LESS UNRESOLVED WORD IS NOT A GLOB MATCH ON ITS OWN (card 29206a91 round 3,
// CYBERED NO-GO 40889 F-2 / CYBERSEC NO-GO 40892 F-2) -----------------------------------------
//
// protectedPatternWord's cwdProtected branch (added by this card's upstream port) reads an
// unresolved expansion as "relative to the cwd" when the cwd itself IS the protected root/store
// dir -- so EVERY bare `$VAR` in an ordinary command run from the project root (the main agent's
// own cwd) resolved to a path whose PARENT is that root, and a parent-equals-root match fired
// with no literal anchor at all: a for-loop variable, a case subject, the right-hand side of an
// unrelated variable assignment. Measured: these 8 shapes, none of which touches a protected
// file, all denied with reason 'egress-allowlist' from cwd=root before the fix.
describe('a lone unresolved variable, with no literal anchor, is not a protected-file glob match '
  + '(card 29206a91 round 3)', () => {
  it.each([
    'for f in a b c; do echo $f; done',
    'for id in a b c; do bash store/gate-dispatch-check.sh check $id mikrob; done',
    'while read l; do echo $l; done',
    'WT=/tmp/w; git -C $WT status',
    'D=/tmp; cp a $D/b',
    'S=/tmp/x; python3 $S/probe.py',
    'case $x in a|b) echo hi ;; esac',
    'PATH=$(dirname $(which node)):$PATH; ls',
  ])('allows, run with cwd=root: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  // CONTROL: a bare wildcard is not special-cased into NEVER matching -- it is special-cased
  // into not matching WITHOUT a literal anchor. The existing 'a glob that starts on the name is
  // denied' cases above (egress-vendor*, config-overrides.*, etc.) already cover PROTECTED_STORE_FILES;
  // this control proves the same distinction for protectedPatternWord's OWN target list
  // (PROTECTED_GLOB_TARGETS: egress-allowlist.json/.history, extra-hooks.json, local-hooks),
  // which is what the 8 allow-pins above actually run through (reason 'egress-allowlist').
  it('CONTROL: an anchored glob on a real PROTECTED_GLOB_TARGETS name still denies from cwd=root', () => {
    expect(decide('Bash', { command: 'rm -rf egress-allow*' }).deny).toBe(true)
  })
})

describe('the hook end to end', () => {
  const hook = join(__dirname, '..', '..', 'scripts', 'self-pace-gate.mjs')
  const run = (payload: unknown) =>
    spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf-8' })

  it.each(FILES)('a Write to %s is denied with the protected-file message, which names the file', (f) => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: `/x/store/${f}`, content: '{}' }, cwd: root })
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain(f)
    expect(reason).toContain('fo agenst')
    expect(reason).not.toContain('Self-pace TILTOTT')
  })
  it('a Bash write gets the same message', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'echo x > store/email-standing-recipients.json' }, cwd: root })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('email-standing-recipients.json')
  })
  it('POSITIVE CONTROL: a read passes through the hook', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'cat store/egress-vendor-hosts.json' }, cwd: root })
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
  it('POSITIVE CONTROL: the allowlist message is unchanged', () => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: '/x/store/egress-allowlist.json', content: '{}' }, cwd: root })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Egress-engedelylista TILTOTT')
  })
})
