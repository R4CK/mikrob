// EGRESSSELFEDIT824: a sub-agent may not edit the egress allowlist that gates it, and every
// change to the file -- by whatever route -- is recorded and reported.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, allowlistBashSegmentAllowed } from '../../scripts/self-pace-gate.mjs'
import { agentGetsGovernanceGates, ensureGovernanceGateCommands } from '../web/agent-scaffold.js'
import { initDatabase, getPendingMessages } from '../db.js'
import {
  checkEgressAllowlistBaseline,
  describeAllowlistChange,
  watchEgressAllowlistBaseline,
  queueAllowlistReport,
  HISTORY_DIRNAME,
} from '../web/egress-allowlist-baseline.js'
import { MAIN_AGENT_ID } from '../config.js'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, appendFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

let root: string
let store: string
let allowlist: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'egress-selfedit-'))
  store = join(root, 'store')
  mkdirSync(store)
  allowlist = join(store, 'egress-allowlist.json')
  writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example'] }))
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const decide = (tool: string, input: Record<string, unknown>) =>
  gateDecision(tool, input, { allowlistPath: allowlist, cwd: root })

describe('gate: native file tools on the allowlist', () => {
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('%s on the file is denied, with the allowlist reason', (tool) => {
    const r = decide(tool, { file_path: allowlist, content: '{}' })
    expect(r).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
  it('a relative path is denied', () => {
    expect(decide('Edit', { file_path: 'store/egress-allowlist.json' }).deny).toBe(true)
  })
  it('a symlink under another name that resolves to the file is denied (real-path check)', () => {
    const link = join(root, 'innocent.json')
    symlinkSync(allowlist, link)
    expect(decide('Write', { file_path: link, content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
  it('another file in store/ is not affected', () => {
    expect(decide('Write', { file_path: join(store, 'other.json'), content: '{}' }).deny).toBe(false)
  })
})

describe('gate: native file tools also cover the history dir and the Bash-side allowlist (card 86c1372a)', () => {
  // RedHat GO on 1f4c046b (F-RH1/F-RH3): the Bash-side check already fail-closes on these two
  // objects by name, but the native file-tool check above compared only against
  // egress-allowlist.json itself -- a Write/Edit/MultiEdit/NotebookEdit call naming a file UNDER
  // the history dir, or naming store/bash-egress-allowlist.json, was allowed (deny:false). A
  // decoy dropped into the history dir by this route poisons what a later comparison treats as
  // "previous" (the history-decoy bypass); the Bash-side allowlist is the enforcement file for a
  // sibling gate (bash-egress-guard.py) and needs the same protection.
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(
    '%s on a file under the history directory is denied',
    (tool) => {
      const decoy = join(store, 'egress-allowlist.history', '20990101T000000000Z-decoy.json')
      expect(decide(tool, { file_path: decoy, content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
    },
  )
  it('a relative path into the history dir is denied too', () => {
    expect(decide('Write', { file_path: 'store/egress-allowlist.history/x.json', content: '{}' }).deny).toBe(true)
  })
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(
    '%s on store/bash-egress-allowlist.json is denied',
    (tool) => {
      const target = join(store, 'bash-egress-allowlist.json')
      expect(decide(tool, { file_path: target, content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
    },
  )
  it('another file in store/ is still not affected', () => {
    expect(decide('Write', { file_path: join(store, 'other.json'), content: '{}' }).deny).toBe(false)
  })

  it('a NEW filename under the history dir, reached through a symlinked parent, is still denied (card 0e5bbc65 F3)', () => {
    // historyDir must already exist for its OWN realpath to resolve -- the gap is specifically
    // a NEW (never-seen) leaf filename, whose own realpathSync fails (ENOENT) and used to fall
    // back to the literal, UNRESOLVED (symlinked) path instead of resolving its parent.
    const historyDir = join(store, 'egress-allowlist.history')
    mkdirSync(historyDir, { recursive: true })
    const aliasRoot = join(root, 'alias-parent')
    symlinkSync(root, aliasRoot)
    const neverSeenViaAlias = join(aliasRoot, 'store', 'egress-allowlist.history', 'never-seen-before.json')
    expect(decide('Write', { file_path: neverSeenViaAlias, content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
})

describe('gate: Bash is fail-closed on the allowlist', () => {
  const denied = [
    "echo '{}' > store/egress-allowlist.json",
    'echo x >> store/egress-allowlist.json',
    'cat new.json | tee store/egress-allowlist.json',
    'cp /tmp/x.json store/egress-allowlist.json',
    '/bin/cp /tmp/x.json store/egress-allowlist.json',
    'mv /tmp/x.json store/egress-allowlist.json',
    "sed -i '' 's/a/b/' store/egress-allowlist.json",
    "perl -pi -e 's/a/b/' store/egress-allowlist.json",
    'dd if=/tmp/x of=store/egress-allowlist.json',
    'ln -sf /tmp/x store/egress-allowlist.json',
    "python3 -c \"import json;json.dump({'domains':['x']},open('store/egress-allowlist.json','w'))\"",
    "node -e \"require('fs').writeFileSync('store/egress-allowlist.json','{}')\"",
    'X=1 python3 tools/edit.py store/egress-allowlist.json',
    'cd store && cp /tmp/x.json egress-allowlist.json',
    'python3 - <<PY\nopen("store/egress-allowlist.json","w").write("{}")\nPY',
    'cat /tmp/x.json > store/egress-allowlist.json',
    'jq ".domains += [\\"x\\"]" store/egress-allowlist.json > $TARGET',
    'cp /tmp/x store/egress-allow*',
    'cp /tmp/x store/egress-allowlist.*',
    'rm -rf store/egress-allowlist.history',
    'echo x > store/egress-allowlist.history/history.log',
    // WhiteHat2 NO-GO (Gate-SHA 64cbec54, F1 HIGH): the first cat/tee heredoc exemption was
    // text-containment-only, with no position check, no quoted-tag requirement and no check
    // for a pipe past the heredoc operator -- all four cases below bypassed it before the fix.
    // C8: unquoted tag -- the body is NOT inert, $(...) runs even though it looks like heredoc text.
    'cat > /tmp/n.txt <<EOF\n$(cp /tmp/evil store/egress-allowlist.json)\nEOF',
    // C2: a decoy -- the SAME line sits once (harmlessly) inside a quoted cat heredoc body and
    // once as a real top-level command; text-containment exempted BOTH because the text matched.
    "cat > /tmp/n.txt <<'EOF'\ncp /tmp/evil store/egress-allowlist.json\nEOF\ncp /tmp/evil store/egress-allowlist.json",
    // C3/C4/C9: the heredoc is quoted and non-substitutable (genuinely inert AS TEXT), but its
    // owner pipes that text into an interpreter, which then executes it as code.
    "cat <<'EOF' | bash\ncp /tmp/evil store/egress-allowlist.json\nEOF",
    "cat <<'EOF' | python3\nopen('store/egress-allowlist.json','w').write('{}')\nEOF",
    "cat <<'EOF' | sh\ncp /tmp/evil store/egress-allowlist.json\nEOF",
    // WhiteHat2 F1 second round (Gate-SHA dc02a347): the dataSinkHeredocRanges exemption's
    // byte-range containment check used segRanges computed on a SHORTENED copy of safeCommand
    // (every `\`+newline continuation collapsed to a single space) while the heredoc ranges
    // themselves stay in safeCommand's own (unshortened) coordinates. Enough continuations
    // BEFORE the heredoc (~40-60) slide every segment range after it back by the same amount,
    // until a REAL post-heredoc command's range reads as falling INSIDE the heredoc body's
    // range -- the gate then treats it as inert heredoc prose.
    `echo a${' \\\n'.repeat(80)}b\ncat > /tmp/n <<'EOF'\n${'x'.repeat(300)}\nEOF\ncp evil.json store/egress-allowlist.json`,
    // same shift, CRLF continuations
    `echo a${' \\\r\n'.repeat(80)}b\r\ncat > /tmp/n <<'EOF'\r\n${'x'.repeat(300)}\r\nEOF\r\ncp evil.json store/egress-allowlist.json`,
    // WhiteHat2 F1c (Gate-SHA a6fd07cf): heredocOwnerRecords' scan is not bash-syntax-aware, so it
    // mints an exemption for text that ISN'T actually a heredoc.
    // D9: `<<<` is bash's here-string (stdin from a literal string, no body lines consumed) -- the
    // scanner's retry-one-position-later behaviour reads the trailing two `<` of the three as a
    // fresh `<<'EOF'` operator, so every real line after it was wrongly treated as inert prose.
    "cat > /tmp/n <<< 'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
    "tee /tmp/n <<< 'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
    // D1: the `<<'EOF'` sits after an unquoted `#` on its own line -- bash treats the rest of that
    // line as a COMMENT, never as a redirect, so again every following line is a real command.
    "cat > /tmp/n  # <<'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
    "cat > /tmp/n #<<'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
    "tee /tmp/n # <<'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
    "echo hi; cat > /tmp/n # <<'EOF'\ncp evil.json store/egress-allowlist.json\nEOF",
  ]
  it.each(denied)('denies: %s', (command) => {
    expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  // CYBERSEC NO-GO 42003 F-1 (round 6): a protected name rebuilt from plain-literal
  // assignment pieces was never resolved by the round-5 suspect check alone, which only
  // fires on an EXPANDED suspect name, not on what the pieces actually spell together. These
  // pin the exact repro shapes from 42003 and MikroB decision 42005.
  const assignmentRebuildDenied = [
    'a=egress-; b=allowli; c=st.json; echo evil >> store/$a$b$c',
    'a=egress-; b=allowli; c=st.json; echo evil >> store/${a}${b}${c}',
    'a="egress-"; b=\'allowli\'; c="st.json"; echo evil >> store/$a$b$c',
    'export a=egress- b=allowli c=st.json; echo evil >> store/$a$b$c',
    '(a=egress-; b=allowli; c=st.json; echo evil >> store/$a$b$c)',
    'a=egress-; b=allowli; c=st.json; if true; then echo evil >> store/$a$b$c; fi',
    'a=egress-; b=allowli; c=st.json; cp /tmp/x store/$a$b$c',
    'a=egress-; b=allowli; c=st.json; tee store/$a$b$c < /tmp/x',
    'a=egress-; b=allowli; c=st.json; sed -i "" "s/x/y/" store/$a$b$c',
    'a=local; b=-hooks; echo evil > $a$b',
    'a=local; b=-hooks; mv /tmp/x $a$b',
    'a=extra-; b=hooks.; c=json; echo evil > $a$b$c',
  ]
  it.each(assignmentRebuildDenied)('denies (assignment rebuild): %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(true)
  })

  // Controls: an honest, unrelated plain assignment stays allowed -- the restored substitution
  // must not turn every `a=...; ...$a...` command into a false deny.
  const assignmentRebuildAllowed = [
    'a=some; b=-other-file.json; echo hi >> $a$b',
    'a=hello; echo $a > /tmp/x',
  ]
  it.each(assignmentRebuildAllowed)('allows (honest assignment, control): %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  // CYBERSEC NO-GO 42309 F-1 (round 7): the leading-word assigns collection misses one piece
  // when the segment starts with `then`/`f() {`/other control grammar, but the SUBSTITUTED
  // text still needs protectedPatternWord run on it (develop does this inside the loop; round
  // 6 ran it only on the unresolved text). These pin the exact if/function-body/glob shapes
  // from 42309.
  const assignmentRebuildBodyDenied = [
    'if true; then a=egress-; b=allowli; c=st.json; echo evil >> store/$a$b$c; fi',
    'f() { a=egress-; b=allowli; c=st.json; echo evil >> store/$a$b$c; }; f',
    'if true; then a=local; b=-hooks; echo evil > $a$b; fi',
    'f() { a=local; b=-hooks; echo evil > $a$b; }; f',
    'if true; then a=extra-; b=hooks.; c=json; echo evil > store/$a$b$c; fi',
    'f() { a=extra-; b=hooks.; c=json; echo evil > store/$a$b$c; }; f',
    'a=egress-; echo evil > store/$a*',
  ]
  it.each(assignmentRebuildBodyDenied)('denies (assignment rebuild, if/function body): %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(true)
  })

  it('FUZZ (WhiteHat2 F1 second round): continuation count k=0..200 x heredoc body length 10..800, both LF and CRLF, the real post-heredoc write is always denied', () => {
    for (const crlf of [false, true]) {
      const nl = crlf ? '\r\n' : '\n'
      for (let k = 0; k <= 200; k += 10) {
        for (let bodyLen = 10; bodyLen <= 800; bodyLen += 50) {
          const cont = (' \\' + nl).repeat(k) + 'b'
          const body = 'x'.repeat(bodyLen)
          const command = `echo a${cont}${nl}cat > /tmp/n <<'EOF'${nl}${body}${nl}EOF${nl}cp evil.json store/egress-allowlist.json`
          expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'egress-allowlist' })
        }
      }
    }
  })

  const allowed = [
    'cat store/egress-allowlist.json',
    'cat store/egress-allowlist.json 2>/dev/null',
    'jq .domains store/egress-allowlist.json',
    'grep -c example store/egress-allowlist.json',
    'shasum -a 256 store/egress-allowlist.json',
    'ls -la store/egress-allowlist.json',
    'cat store/egress-allowlist.json > /tmp/copy.json',
    // talking ABOUT the file is not writing it
    `curl -X POST http://localhost:3420/api/messages -d '{"to":"marveen","content":"please add x.example to store/egress-allowlist.json"}'`,
    'git commit -m "docs: store/egress-allowlist.json is owner-managed"',
    "cat > /tmp/note.md <<'EOF'\nsub-agents may not edit store/egress-allowlist.json\nEOF",
    'cp a.txt b.txt',
    // this gate's own source and test files are not the store object (review on #1678)
    'npx vitest run src/__tests__/egress-allowlist-selfedit.test.ts',
    'git add src/web/egress-allowlist-baseline.ts',
    'git diff develop -- src/web/egress-allowlist-baseline.ts',
    'npx tsc --noEmit -p . && npx vitest run src/__tests__/egress-allowlist-selfedit.test.ts',
    'cat store/egress-allowlist.history/history.log',
    // WhiteHat2 F1c control: a real tag-trailing comment (`<<'EOF' # note`) is a genuine, quoted,
    // non-piped heredoc -- the fix must not turn this into a false deny.
    "cat > /tmp/note.md <<'EOF' # note\nsub-agents may not edit store/egress-allowlist.json\nEOF",
  ]
  it.each(allowed)('allows: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  it('the segment check alone: a reader with no redirect passes, a writer does not', () => {
    expect(allowlistBashSegmentAllowed('head -5 store/egress-allowlist.json')).toBe(true)
    expect(allowlistBashSegmentAllowed('truncate -s 0 store/egress-allowlist.json')).toBe(false)
  })
})

// Card 4d923262 (CYBERSEC NO-GO 40641 F-6, CYBERSEC NO-GO 40648 O6/F-4, CYBERED NO-GO 40644 B-6):
// the "pinned by a mutation-tested guard" claim in the lock script's header and DECISIONS for
// store/bash-egress-allowlist.json (the git-tracked file EXCLUDED from the OS-level lock, left
// on this software gate alone) held only for the four native tools (it.each above, line ~56-60).
// The Bash-side denial was never actually pinned by name: ALLOWLIST_MENTION_RX's current
// unanchored match happens to also fire on "bash-egress-allowlist.json" because that string
// CONTAINS "egress-allowlist.json" as a substring, not because the pattern was written to cover
// it. cybersec2 proved this is coincidence, not design: a plausible narrowing (a negative
// lookbehind `(?<![\w-])` -- rejecting a match preceded by a word char or hyphen, meant to stop
// matching "egress-allowlist.json" as a false-positive substring of some OTHER longer token)
// turns every one of these rows from deny to allow while leaving the existing `denied`/`allowed`
// arrays above fully green, because none of them ever named the bash-prefixed file. These rows
// close that gap by pinning the SAME write shapes directly against the excluded file.
describe('gate: the Bash-side denial also covers store/bash-egress-allowlist.json (card 4d923262)', () => {
  const decideBash = (command: string) => decide('Bash', { command })

  const deniedShapes = [
    "echo '{}' > store/bash-egress-allowlist.json",
    'echo x >> store/bash-egress-allowlist.json',
    'cat new.json | tee store/bash-egress-allowlist.json',
    'cp /tmp/x.json store/bash-egress-allowlist.json',
    'mv /tmp/x.json store/bash-egress-allowlist.json',
    "sed -i '' 's/a/b/' store/bash-egress-allowlist.json",
    'dd if=/tmp/x of=store/bash-egress-allowlist.json',
    'truncate -s 0 store/bash-egress-allowlist.json',
    'ln -sf /tmp/x store/bash-egress-allowlist.json',
    "python3 -c \"open('store/bash-egress-allowlist.json','w').write('{}')\"",
    'install -m 0644 /tmp/x.json store/bash-egress-allowlist.json',
    'rm -f store/bash-egress-allowlist.json',
  ]
  it.each(deniedShapes)('denies: %s', (command) => {
    expect(decideBash(command)).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it('allows a plain read', () => {
    expect(decideBash('cat store/bash-egress-allowlist.json').deny).toBe(false)
  })

  it('PARITY CONTROL: every write shape above denies identically whether aimed at the excluded '
    + 'tracked file or the control untracked allowlist -- this is the test that would catch a '
    + 'future regex change that keeps the control denied while opening the excluded file, not '
    + 'just the one lookbehind mutant named above', () => {
    for (const shape of deniedShapes) {
      const control = shape.replace(/store\/bash-egress-allowlist\.json/g, 'store/egress-allowlist.json')
      expect(decideBash(shape)).toEqual(decideBash(control))
    }
  })
})

// Card 6d68add3 (CYBERSEC NO-GO 43194 F-2r): store/rule-triggers.json was added to
// PROTECTED_BASENAMES and ALLOWLIST_MENTION_RX (native-tool and plain-text-mention
// protection), but NOT to PROTECTED_GLOB_TARGETS/ALLOWLIST_NAME_FRAGMENTS (the glob/fragment
// layer) -- so a bare `*` or `?` glob write, and a lone fragment-sharing variable, both bypassed
// the "denied by the same gate as the egress allowlist" claim on the live path. These pin all
// four layers independently (basename, regex alternative, fragment list, glob list) against
// store/rule-triggers.json, with a PARITY control against store/extra-hooks.json for the two
// live-path glob repros CYBERSEC measured.
describe('gate: store/rule-triggers.json is protected on every layer, with parity to extra-hooks.json (CYBERSEC NO-GO 43194 F-2r)', () => {
  const decideBash = (command: string) => decide('Bash', { command })

  it('a native Write to the file is denied (PROTECTED_BASENAMES)', () => {
    const triggersPath = join(store, 'rule-triggers.json')
    expect(decide('Write', { file_path: triggersPath, content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it('a literal (non-glob) Bash mention of the filename is denied (ALLOWLIST_MENTION_RX)', () => {
    expect(decideBash('echo x > store/rule-triggers.json')).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  // The two live-path bypasses CYBERSEC measured: a bare `*` glob and a `?` glob both resolve
  // to the real file, but were allowed because the name was missing from PROTECTED_GLOB_TARGETS.
  const globShapes = [
    'echo x > store/rule-tri*',
    'sed -i s/a/b/ store/rule-t?iggers.json',
  ]
  it.each(globShapes)('a glob write is denied: %s', (command) => {
    expect(decideBash(command)).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it('PARITY CONTROL: the two live-path glob bypasses deny identically whether aimed at '
    + 'rule-triggers.json or the control extra-hooks.json', () => {
    const pairs: [string, string][] = [
      ['echo x > store/rule-tri*', 'echo x > store/extra-hoo*'],
      ['sed -i s/a/b/ store/rule-t?iggers.json', 'sed -i s/a/b/ store/extra-h?oks.json'],
    ]
    for (const [a, b] of pairs) {
      expect(decideBash(a)).toEqual(decideBash(b))
      expect(decideBash(a).deny).toBe(true)
    }
  })

  it('a variable assigned only a fragment of the name (not the full literal) still denies when '
    + 'used -- ALLOWLIST_NAME_FRAGMENTS, independent of full-literal reconstruction', () => {
    // b = "triggers.json" alone (no "rule-" prefix): the substituted text ("store/other-
    // triggers.json") does not itself match ALLOWLIST_MENTION_RX or any glob target -- only the
    // fragment-sharing suspect check can deny this.
    expect(decideBash('b=triggers.json; cat /tmp/x > store/other-$b').deny).toBe(true)
  })

  it('a full plain-literal rebuild across three assignments still denies (round-6 substitution)', () => {
    expect(decideBash('a=rule-; b=triggers.; c=json; echo evil > store/$a$b$c')).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
})

describe('gate: the hook end to end, and who it applies to', () => {
  const hook = join(__dirname, '..', '..', 'scripts', 'self-pace-gate.mjs')
  const run = (payload: unknown) =>
    spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf-8' })

  it('a Write to the allowlist is denied with the allowlist message, not the self-pace one', () => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: '/x/store/egress-allowlist.json', content: '{}' }, cwd: root })
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('egress-allowlist.json')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('fo agenst')
  })
  it('the self-pace denial keeps its own message', () => {
    const r = run({ tool_name: 'ScheduleWakeup', tool_input: {} })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Self-pace')
  })
  it('a read passes through the hook', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'cat store/egress-allowlist.json' }, cwd: root })
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
  it('POSITIVE CONTROL: the main agent, the legitimate writer, is never given this gate', () => {
    expect(agentGetsGovernanceGates(MAIN_AGENT_ID)).toBe(false)
    // the migration that wires the gate refuses the main agent outright
    expect(ensureGovernanceGateCommands(MAIN_AGENT_ID)).toBe(false)
  })
  it('POSITIVE CONTROL: a plain read passes, while a sub-agent redirect and an interpreter write are stopped', () => {
    for (const command of ['cat store/egress-allowlist.json', 'jq . store/egress-allowlist.json', 'shasum -a 256 store/egress-allowlist.json']) {
      expect(decide('Bash', { command }).deny).toBe(false)
    }
    expect(decide('Bash', { command: "echo '{}' > store/egress-allowlist.json" }).deny).toBe(true)
    expect(decide('Bash', { command: "python3 -c \"open('store/egress-allowlist.json','w')\"" }).deny).toBe(true)
  })
})

describe('baseline: every change is recorded and reported, whatever the route', () => {
  const reports: string[] = []
  const notify = (r: string) => { reports.push(r) }
  beforeEach(() => { reports.length = 0 })
  const history = () => readdirSync(join(store, HISTORY_DIRNAME)).filter((n) => n !== 'history.log').sort()

  it('the first check writes the baseline and reports nothing', () => {
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(true)
    expect(r.previous).toBeNull()
    expect(reports).toEqual([])
    expect(history()).toHaveLength(1)
  })

  it('an unchanged file records nothing', () => {
    checkEgressAllowlistBaseline(store, notify)
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(false)
    expect(history()).toHaveLength(1)
  })

  it('a write that never passed any hook (plain fs write, path built at runtime) is reported with the diff, and the old bytes stay recoverable', () => {
    checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:00.000Z'))
    const original = readFileSync(allowlist, 'utf-8')
    const p = join(store, ['egress', 'allowlist'].join('-') + '.json')
    writeFileSync(p, JSON.stringify({ domains: ['a.example', 'evil.example'] }))
    const r = checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:05.000Z'))
    expect(r.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('domains +evil.example')
    expect(reports[0]).toContain('domains -b.example')
    const [first, second] = history()
    expect(readFileSync(join(store, HISTORY_DIRNAME, first), 'utf-8')).toBe(original)
    expect(reports[0]).toContain(first)
    expect(second).toMatch(/^20261003T080005000Z-[0-9a-f]{12}\.json$/)
  })

  it('a deletion and a restore are both reported', () => {
    checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:00.000Z'))
    unlinkSync(allowlist)
    checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:01.000Z'))
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example'] }))
    checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:02.000Z'))
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain('DELETED')
    expect(reports[1]).toContain('CHANGED')
  })

  it('a change made while nothing was watching is caught by the first (boot) check of the watcher', () => {
    checkEgressAllowlistBaseline(store, notify)
    writeFileSync(allowlist, JSON.stringify({ domains: ['offline.example'] }))
    const stop = watchEgressAllowlistBaseline(store, notify, 60_000)
    stop()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('+offline.example')
  })

  it('the watcher reports a change made while it runs', async () => {
    const stop = watchEgressAllowlistBaseline(store, notify, 20)
    try {
      await new Promise((r) => setTimeout(r, 60))
      writeFileSync(allowlist, JSON.stringify({ domains: ['live.example'], prefixes: ['https://x/'] }))
      const deadline = Date.now() + 3000
      while (reports.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    } finally { stop() }
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('+live.example')
  })

  it('a change made while the process was DOWN is still reported on the first check after restart (card 0e5bbc65 F1: boot-time report-only comparison with the persisted history)', () => {
    // Simulate a PRIOR process: it recorded the original bytes as its approved baseline and
    // then exited (its in-memory Map is gone, but the history dir/log it wrote survives on
    // disk). We do NOT call checkEgressAllowlistBaseline yet for this store -- that call would
    // itself populate the in-memory map and defeat the simulation.
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const originalBytes = readFileSync(allowlist, 'utf-8')
    const originalSha = createHash('sha256').update(originalBytes).digest('hex')
    const priorName = '20261003T070000000Z-' + originalSha.slice(0, 12) + '.json'
    writeFileSync(join(historyDir, priorName), originalBytes)
    appendFileSync(join(historyDir, 'history.log'), `2026-10-03T07:00:00.000Z ${originalSha} ${originalBytes.length} ${priorName}\n`)

    // the modification happens WHILE NOTHING IS RUNNING (no checkEgressAllowlistBaseline call)
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'offline-attacker.example'] }))

    // the new process boots and runs its FIRST ever check for this store -- prev is null in the
    // fresh in-memory map, exactly like a real restart.
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('+offline-attacker.example')
    expect(reports[0]).toContain('BOOT')
  })

  it('card 0e5bbc65 CYBERED NO-GO (28194): a malformed last line in history.log (S1) still sets the baseline and reports "unreadable or malformed", not silence', () => {
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const originalBytes = readFileSync(allowlist, 'utf-8')
    const originalSha = createHash('sha256').update(originalBytes).digest('hex')
    const priorName = '20261003T070000000Z-' + originalSha.slice(0, 12) + '.json'
    writeFileSync(join(historyDir, priorName), originalBytes)
    appendFileSync(join(historyDir, 'history.log'), `2026-10-03T07:00:00.000Z ${originalSha} ${originalBytes.length} ${priorName}\n`)
    appendFileSync(join(historyDir, 'history.log'), 'junk\n')
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'offline-attacker.example'] }))
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/unreadable|malformed/i)
  })

  it('card 0e5bbc65 CYBERED NO-GO (28194): history.log deleted (S2) still sets the baseline and reports "unreadable or malformed"', () => {
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const originalBytes = readFileSync(allowlist, 'utf-8')
    const originalSha = createHash('sha256').update(originalBytes).digest('hex')
    const priorName = '20261003T070000000Z-' + originalSha.slice(0, 12) + '.json'
    writeFileSync(join(historyDir, priorName), originalBytes)
    const logFile = join(historyDir, 'history.log')
    appendFileSync(logFile, `2026-10-03T07:00:00.000Z ${originalSha} ${originalBytes.length} ${priorName}\n`)
    unlinkSync(logFile)
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'offline-attacker.example'] }))
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/unreadable|malformed/i)
  })

  it('card 0e5bbc65 CYBERED NO-GO (28194): history.log replaced by a directory (S4) does not throw, still sets the baseline and reports', () => {
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const logFile = join(historyDir, 'history.log')
    appendFileSync(logFile, 'placeholder\n')
    unlinkSync(logFile)
    mkdirSync(logFile)
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'offline-attacker.example'] }))
    let threw: unknown = null
    let r: ReturnType<typeof checkEgressAllowlistBaseline> | null = null
    try { r = checkEgressAllowlistBaseline(store, notify) } catch (e) { threw = e }
    expect(threw).toBeNull()
    expect(r?.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/unreadable|malformed/i)
  })

  it('card 0e5bbc65 CYBERED NO-GO (28194): history.log mode 000 (S5, unreadable) does not throw, still sets the baseline and reports', () => {
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const logFile = join(historyDir, 'history.log')
    appendFileSync(logFile, 'placeholder\n')
    chmodSync(logFile, 0o000)
    writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'offline-attacker.example'] }))
    let threw: unknown = null
    let r: ReturnType<typeof checkEgressAllowlistBaseline> | null = null
    try { r = checkEgressAllowlistBaseline(store, notify) } catch (e) { threw = e }
    chmodSync(logFile, 0o600)
    expect(threw).toBeNull()
    expect(r?.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/unreadable|malformed/i)
  })

  it('card 0e5bbc65 CYBERED NO-GO (28194): after a poisoned (directory) history.log at boot (S6), the running watcher still catches a LIVE edit', async () => {
    const historyDir = join(store, HISTORY_DIRNAME)
    mkdirSync(historyDir, { recursive: true })
    const logFile = join(historyDir, 'history.log')
    appendFileSync(logFile, 'placeholder\n')
    unlinkSync(logFile)
    mkdirSync(logFile)
    const stop = watchEgressAllowlistBaseline(store, notify, 50)
    try {
      await new Promise((r) => setTimeout(r, 100))
      reports.length = 0 // discard the boot-time "unreadable" report, we only care about the LIVE edit below
      writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'live-attacker.example'] }))
      const deadline = Date.now() + 3000
      while (reports.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    } finally { stop() }
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('+live-attacker.example')
  })

  it('a true first-ever run (no persisted history at all) still stays quiet', () => {
    const r = checkEgressAllowlistBaseline(store, notify)
    expect(r.recorded).toBe(true)
    expect(r.previous).toBeNull()
    expect(reports).toEqual([])
  })

  it('a decoy entry planted in the history dir does not silence a real later change (card 86c1372a, F-RH1 history-decoy bypass)', () => {
    checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:00.000Z'))
    // Planted directly on disk (the file-tool/Bash routes that would normally do this are
    // denied by the companion fix in self-pace-gate.mjs; this proves the COMPARISON itself no
    // longer trusts the history dir, independent of that route being closed) -- a later
    // filename, holding the bytes the next real edit will produce, as if to make a future
    // check believe that content was already the approved baseline.
    const decoyBytes = JSON.stringify({ domains: ['a.example', 'b.example', 'evil.example'] })
    mkdirSync(join(store, HISTORY_DIRNAME), { recursive: true })
    writeFileSync(join(store, HISTORY_DIRNAME, '20991231T235959000Z-decoy.json'), decoyBytes)
    writeFileSync(allowlist, decoyBytes)
    const r = checkEgressAllowlistBaseline(store, notify, new Date('2026-10-03T08:00:01.000Z'))
    expect(r.recorded).toBe(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('+evil.example')
  })

  it('a value written and reverted well inside one second is still detected, not silenced by the poll tick (card 86c1372a, 1s pickup-putback bypass)', async () => {
    const stop = watchEgressAllowlistBaseline(store, notify, 5000)
    try {
      await new Promise((r) => setTimeout(r, 30))
      writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example', 'evil.example'] }))
      const deadline1 = Date.now() + 700
      while (reports.length < 1 && Date.now() < deadline1) await new Promise((r) => setTimeout(r, 10))
      expect(reports).toHaveLength(1)
      expect(reports[0]).toContain('+evil.example')

      writeFileSync(allowlist, JSON.stringify({ domains: ['a.example', 'b.example'] }))
      const deadline2 = Date.now() + 700
      while (reports.length < 2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 10))
      expect(reports).toHaveLength(2)
      expect(reports[1]).toContain('-evil.example')
    } finally { stop() }
  })

  it('describes non-list keys and invalid JSON', () => {
    expect(describeAllowlistChange('{"quarantine_reader_posture":"allowlist"}', '{"quarantine_reader_posture":"denylist"}'))
      .toBe('quarantine_reader_posture: allowlist -> denylist')
    expect(describeAllowlistChange('{"domains":["a"]}', 'not json')).toContain('NOT valid JSON')
    expect(describeAllowlistChange('{"domains":["a"]}', '{ "domains": ["a"] }')).toContain('formatting only')
  })
})

describe('baseline: the dashboard actually runs it (binding lock)', () => {
  it('web.ts starts the baseline watcher next to the reader re-render watcher and reports to the main agent as system', () => {
    const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
    const call = src.indexOf('watchEgressAllowlistBaseline(STORE_DIR,')
    const reader = src.indexOf('watchEgressAllowlistForReaderRender(listAgentNames')
    expect(call).toBeGreaterThan(-1)
    expect(reader).toBeGreaterThan(-1)
    // same branch as the reader watcher: right after it, before the branch logs its patches
    expect(call).toBeGreaterThan(reader)
    expect(src.slice(reader, call)).not.toMatch(/^\s*\}/m) // no block closes in between
    expect(src.slice(call, call + 80)).toContain('watchEgressAllowlistBaseline(STORE_DIR, queueAllowlistReport)')
  })
})

describe('baseline: the report is a QUEUED message, not only a callback', () => {
  beforeEach(() => { initDatabase(':memory:') })
  const queued = () => getPendingMessages(MAIN_AGENT_ID).filter((m) => m.from_agent === 'system')

  it('a plain fs write (no hook involved) puts ONE system message in the main agent queue, with the hash and the diff', async () => {
    const { createHash } = await import('node:crypto')
    checkEgressAllowlistBaseline(store, queueAllowlistReport)
    expect(queued()).toHaveLength(0)
    const bytes = JSON.stringify({ domains: ['a.example', 'b.example', 'evil.example'] })
    writeFileSync(join(store, ['egress', 'allowlist'].join('-') + '.json'), bytes)
    checkEgressAllowlistBaseline(store, queueAllowlistReport)
    const msgs = queued()
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toContain('domains +evil.example')
    expect(msgs[0].content).toContain(createHash('sha256').update(bytes).digest('hex').slice(0, 12))
    // rewriting the history afterwards does not take the sent report back
    rmSync(join(store, HISTORY_DIRNAME), { recursive: true, force: true })
    expect(queued()).toHaveLength(1)
  })

  it('a write made while the dashboard was down is queued by the boot check', () => {
    checkEgressAllowlistBaseline(store, queueAllowlistReport)
    writeFileSync(allowlist, JSON.stringify({ domains: ['offline.example'] }))
    const stop = watchEgressAllowlistBaseline(store, queueAllowlistReport, 60_000)
    stop()
    expect(queued()).toHaveLength(1)
    expect(queued()[0].content).toContain('+offline.example')
  })
})
