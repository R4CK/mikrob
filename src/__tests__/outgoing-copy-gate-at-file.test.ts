import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { copyGateInstall } from './helpers/copy-gate-install.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// GATEBINVAK916: the copy gate never read curl's `@file` payload.
//
// MEASURED 2026-09-23, before this change, on BOTH the develop tree and the
// live installed hook:
//   - Resend send with `--data-binary @letter.json` -> BLOCKED, clean letter
//     included, reason "a hook nem talalt vizsgalhato szoveget". Not a silent
//     pass as the card assumed, but the letter was never audited, and the
//     acceptance criterion "a clean payload goes through" failed.
//   - inter-agent `curl .../api/messages` -> NOT a send invocation at all,
//     heredoc AND @file alike (pinned expected:false in
//     send-invocation-cases.json). The @ branch does not change that: the
//     EMAIL copy rules never run on inter-agent traffic. (Its homoglyph-only
//     check is INTERAGENTHOMOGLIF923's, pinned in its own test file.)
//
// Card acceptance: (a) homoglyph in an @file JSON payload BLOCKS, for its
// content; (b) a clean one PASSES; (c) an unreadable @path gives a "cannot
// see" reason, not a silent empty.
//
// UPDATE (TOCTOU924, card 14256aac): the above is still exactly the outgoing-copy-gate.py
// ("gate" below) behavior. email_extract.py's separate collect_bash_body copy ("extract" below,
// used for the level-2 approval anchor) was later hardened to refuse ANY file-body form outright
// -- see the TOCTOU924_REFUSAL comment below for why.

const ROOT = join(__dirname, '..', '..')
const GATE = join(ROOT, 'scripts', 'hooks', 'outgoing-copy-gate.py')
const EXTRACT = join(ROOT, 'scripts', 'hooks', 'email_extract.py')

// Built from code points so this file never carries a literal lookalike.
const CYR_A = String.fromCodePoint(0x430)
const CLEAN = 'Szia, küldöm a számlát, kérlek nézd meg, köszönöm.'
const HOMO = `Szia, küldöm a számlát, kérlek nézd meg, köszönöm, k${CYR_A}pcsolat.`

// TOCTOU924 (card 14256aac, Cybersec NO-GO): email_extract.py's collect_bash_body (the "extract"
// helper below) refuses to read ANY file-body form -- readable or not, JSON or not -- because this
// gate ANCHORS an approval on what it reads, and the actual send (a separate process) reads the
// same path again later; a file swapped in between would get an approved anchor for a different
// letter. outgoing-copy-gate.py's own, separate collect_bash_body copy (the "gate" helper below)
// still reads and audits these forms: it only audits at call time, it never anchors an approval.
const TOCTOU924_REFUSAL = /fajl-torzset ez a kapu nem horgonyoz/

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'gatebinvak-'))
  // gate()'s default rules path (dir/rules.json) must exist and be a valid object with the
  // bad_name_patterns key, or the gate fails closed on EVERY resend send ("a nev-ellenorzes nem
  // tud lefutni" -- deliberate fail-closed design, outgoing-copy-gate.py). An empty array is the
  // explicit "no patterns to run" shape (sibling pattern: outgoing-copy-gate-name-mask.test.ts),
  // which is all this file's content-based tests ((a) homoglyph, (b) clean, the FIVE shapes) need.
  writeFileSync(join(dir, 'rules.json'), JSON.stringify({ bad_name_patterns: [] }))
})
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

function file(name: string, content: string): string {
  const p = join(dir, name)
  writeFileSync(p, content)
  return p
}

function gate(cmd: string, rules = join(dir, 'rules.json')): { code: number | null; err: string } {
  const r = spawnSync('python3', [copyGateInstall(rules).hook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd }, hook_event_name: 'PreToolUse' }),
    encoding: 'utf-8',
    // Rules path (and so the gate's log) inside the test dir: hermetic, and
    // never a write into the checkout's store/.
    env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
  })
  return { code: r.status, err: r.stderr }
}

function extract(cmd: string): [string, string | null] {
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ex", ${JSON.stringify(EXTRACT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.collect_bash_body(sys.argv[1])))
`, cmd], { encoding: 'utf-8' })
  return JSON.parse(out.trim())
}

const resend = (flagAndPath: string) =>
  `curl -s -X POST https://api.resend.com/emails -H 'Authorization: Bearer x' -H 'Content-Type: application/json' ${flagAndPath}`

describe('copy gate reads a curl @file payload (GATEBINVAK916)', () => {
  it('(a) a homoglyph in an @file JSON letter BLOCKS, for its CONTENT', () => {
    // ensure_ascii JSON on purpose: the file holds \u escapes, the audit must
    // read the decoded letter.
    const p = file('homo.json', JSON.stringify({ to: 'c@d.hu', subject: 'Számla', text: HOMO }).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
    const r = gate(resend(`--data-binary @${p}`))
    expect(r.code).toBe(2)
    expect(r.err).toContain('homoglifa')
    expect(r.err).not.toContain('nem talalt vizsgalhato szoveget')
  })

  it('(b) a clean @file JSON letter PASSES', () => {
    const p = file('clean.json', JSON.stringify({ to: 'c@d.hu', subject: 'Számla', text: CLEAN }))
    expect(gate(resend(`--data-binary @${p}`)).code).toBe(0)
  })

  it('(c) extract() refuses ANY @path (TOCTOU924, unreadable or not); gate() still tells missing from present', () => {
    const missing = join(dir, 'nincs-ilyen.json')
    const [text, reason] = extract(resend(`--data-binary @${missing}`))
    expect(text).toBe('')
    expect(reason).toMatch(TOCTOU924_REFUSAL)
    expect(reason).toContain(missing)
    const r = gate(resend(`--data-binary @${missing}`))
    expect(r.code).toBe(2)
    expect(r.err).toContain('nem olvashato')
  })

  it('every curl data flag that reads a file is refused by extract() (TOCTOU924), in every spelling, but still read by gate()', () => {
    const p = file('plain.txt', CLEAN)
    for (const shape of [`-d @${p}`, `-d@${p}`, `--data @${p}`, `--data-binary=@${p}`, `--json @${p}`, `--data-ascii @${p}`, `--data-urlencode @${p}`, `--data-binary '@${p}'`, `--data-binary "@${p}"`]) {
      const [text, reason] = extract(resend(shape))
      expect(text, shape).toBe('')
      expect(reason, shape).toMatch(TOCTOU924_REFUSAL)
      expect(gate(resend(shape)).code, shape).toBe(0)
    }
  })

  it('--data-raw is NOT a file read (curl sends the literal "@path")', () => {
    const p = file('raw.txt', CLEAN)
    expect(extract(resend(`--data-raw @${p}`))).toEqual(['', null])
  })

  it('an @ in an address or a quoted payload is never taken for a file', () => {
    expect(extract(`curl -s https://api.resend.com/emails --to a@b.hu -H 'X: y@z'`)).toEqual(['', null])
  })

  it('a shell-expanded @path gets the same TOCTOU924 refusal as any other @path', () => {
    const [, reason] = extract(resend('--data-binary @$HOME/$LETTER.json'))
    expect(reason).toMatch(TOCTOU924_REFUSAL)
    expect(reason).toContain('$HOME')
  })

  it('@- without a heredoc is unreadable; @- WITH a heredoc reads the heredoc', () => {
    expect(extract(`cat letter.json | ${resend('--data-binary @-')}`)[1]).toMatch(/stdin/)
    expect(extract(`${resend('--data-binary @-')} <<'JSON'\n${CLEAN}\nJSON`)).toEqual([CLEAN, null])
  })

  it('extract() refuses a @file body the same way regardless of its content shape (JSON object, array, or plain text) -- gate() still reads the raw bytes', () => {
    const noprose = file('noprose.json', JSON.stringify({ to: 'c@d.hu', template_id: 42 }))
    const arr = file('arr.json', JSON.stringify([CLEAN]))
    const plain = file('letter.txt', CLEAN)
    for (const p of [noprose, arr, plain]) {
      const [text, reason] = extract(resend(`--data-binary @${p}`))
      expect(text, p).toBe('')
      expect(reason, p).toMatch(TOCTOU924_REFUSAL)
    }
    expect(gate(resend(`--data-binary @${plain}`)).code).toBe(0)
  })

  // Marveen's #1507 review: five more shapes send a FILE as the body. Before
  // this they fell to the generic "no inspectable text" -- the very message
  // this change retires -- and `--data-urlencode name@file` LOOKED handled.
  const FIVE = (p: string): Array<[string, string]> => [
    ['--data-urlencode name@', resend(`--data-urlencode text@${p}`)],
    ['-F name=@', resend(`-F "text=@${p};type=text/plain"`)],
    ['-F name=<', resend(`-F "text=<${p}"`)],
    ['wget --post-file', `wget --post-file=${p} https://api.resend.com/emails`],
    ['wget --body-file', `wget --method=POST --body-file ${p} https://api.resend.com/emails`],
    ['curl -T', resend(`-T ${p}`)],
    ['curl --upload-file', resend(`--upload-file ${p}`)],
  ]

  it('the five further file-body shapes are READ by gate() (clean passes, homoglyph blocks), but refused by extract() (TOCTOU924)', () => {
    const clean = file('five-clean.txt', CLEAN)
    const homo = file('five-homo.txt', HOMO)
    for (const [label, cmd] of FIVE(clean)) {
      const [text, reason] = extract(cmd)
      expect(text, label).toBe('')
      expect(reason, label).toMatch(TOCTOU924_REFUSAL)
      expect(gate(cmd).code, label).toBe(0)
    }
    for (const [label, cmd] of FIVE(homo)) {
      const r = gate(cmd)
      expect(r.code, label).toBe(2)
      expect(r.err, label).toContain('homoglifa')
    }
  })

  it('an unreadable file in any of them gets the TOCTOU924 refusal from extract(), a NAMED reason from gate()', () => {
    const missing = join(dir, 'five-missing.txt')
    for (const [label, cmd] of FIVE(missing)) {
      const [text, reason] = extract(cmd)
      expect(text, label).toBe('')
      expect(reason, label).toMatch(TOCTOU924_REFUSAL)
      const r = gate(cmd)
      expect(r.code, label).toBe(2)
      expect(r.err, label).not.toContain('nem talalt vizsgalhato szoveget')
    }
  })

  it('an UNQUOTED -F name=<file (a shell redirect too) is refused once by extract(), not twice', () => {
    const p = file('once.txt', CLEAN)
    const [text, reason] = extract(resend(`-F text=<${p}`))
    expect(text).toBe('')
    expect(reason).toMatch(TOCTOU924_REFUSAL)
  })

  it('--form-string stays a literal (no file is read)', () => {
    const p = file('fs.txt', CLEAN)
    expect(extract(resend(`--form-string "text=@${p}"`))).toEqual(['', null])
  })

  // The claim this case exists for, true before and after INTERAGENTHOMOGLIF923:
  // the EMAIL copy rules do not run on the inter-agent path. The body carries
  // exactly what they would stop -- accentless Hungarian (accent rule), " -- "
  // (dash rule) and an owner name-rule hit (rules file below) -- and must pass.
  // Each control sends ONE of those traits as a Resend letter and must block,
  // so every trait is load-bearing and the pass is scope, not a toothless gate.
  it('inter-agent messages stay out of the email gate (the email copy rules do not run there)', () => {
    const rules = file('rules-name.json', JSON.stringify({ bad_name_patterns: ['Rosszvezeteknev'] }))
    const accentless = 'Szia, kuldom a szamlat, nezd meg.'
    const dashed = 'Szia, küldöm a számlát -- nézd meg, köszönöm.'
    const named = 'Szia, küldöm a számlát Rosszvezeteknev részére, köszönöm.'
    const post = (p: string) =>
      `curl -s -X POST http://localhost:3420/api/messages -H "Content-Type: application/json" --data-binary @${p}`
    const body = `${accentless} ${dashed} ${named}`
    expect(gate(post(file('msg.json', JSON.stringify({ from: 'samu', to: 'marveen', content: body }))), rules).code).toBe(0)
    const controls: [string, RegExp][] = [[accentless, /HIANYZO EKEZETEK/], [dashed, /DUPLA KOTOJEL/], [named, /HELYTELEN NEV/]]
    for (const [i, [text, reason]] of controls.entries()) {
      const letter = file(`ctl${i}.json`, JSON.stringify({ to: 'c@d.hu', subject: 'Számla', text }))
      const r = gate(resend(`--data-binary @${letter}`), rules)
      expect(r.code, `control ${i}`).toBe(2)
      expect(r.err, `control ${i}`).toMatch(reason)
    }
  })

  // CYBERSEC NO-GO 44334 F-1 (round 1, delta 474455fd..c602c273): the redirect capture's
  // GATEBINVAK916 quote-exclusion made the WHOLE match fail whenever the redirected path's
  // first character was a quote, so a plain `< "file"` bash stdin redirect was never read at
  // all once any other text (here --subject) was also present -- silent exit 0 on a dirty
  // letter, not the intended fail-closed refusal. Pins the fix: quoted redirect is read with
  // the quotes stripped, same as the unquoted form and the already-quote-stripping
  // _FILE_BODY_FORMS entries.
  it('F-1: a quoted stdin redirect combined with --subject is still read, not silently skipped', () => {
    const dirty = file('f1-dirty.txt', HOMO)
    const clean = file('f1-clean.txt', CLEAN)
    const cmdDouble = (body: string) => `python3 scripts/support-mail/send.py --to a@b.hu --subject "X" < "${body}"`
    const cmdSingle = (body: string) => `python3 scripts/support-mail/send.py --to a@b.hu --subject 'X' < '${body}'`
    const rDirty = gate(cmdDouble(dirty))
    expect(rDirty.code).toBe(2)
    expect(rDirty.err).toContain('homoglifa')
    expect(gate(cmdDouble(clean)).code).toBe(0)
    expect(gate(cmdSingle(dirty)).code).toBe(2)
    expect(gate(cmdSingle(clean)).code).toBe(0)
  })

  // CYBERSEC NO-GO 44334 F-2 (round 1): _json_unescape_if_json used to REPLACE the audited text
  // with json.loads(text) re-serialized -- json.loads keeps only the LAST value of a duplicate
  // key, so a dirty value under a key followed by a clean value under the SAME key vanished from
  // the audit entirely. Pins the fix: the original text (which still has the dirty duplicate) is
  // now kept alongside the decoded dump, a strict superset.
  it('F-2: a duplicate JSON key with the dirty value FIRST is still audited, not dropped by re-serialization', () => {
    const dup = file('f2-dup.json', `{"to":"c@d.hu","subject":"Szamla","text":${JSON.stringify(HOMO)},"text":${JSON.stringify(CLEAN)}}`)
    expect(gate(resend(`--data-binary @${dup}`)).code).toBe(2)
  })
})
