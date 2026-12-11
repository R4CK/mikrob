// CHATIDASYM1211 (card e3639e67, MikroB decision on msg 31441/31442): a fresh install's seeded
// scheduled tasks must get the REAL chat id into a `{{CHAT_ID}}` placeholder, not the literal
// string -- a literal `{{CHAT_ID}}` in a shipped task is a lost escalation destination, and makes
// seed_copy_is_untouched misclassify the file as operator-modified forever (same defect family as
// card d041760b, this time in install-linux.sh/install-macos.sh rather than update.sh).
//
// Behavioural on purpose, not a grep: this slices the REAL render_seed_template() body out of
// scripts/lib/seed-refresh.sh and the REAL `export RENDER_CHAT_ID=...` line out of each installer
// (anchored on the CHATIDASYM1211 comment), then runs them together in bash exactly as the
// scheduled-task seeding loop does. A revert of the installer's export line is caught automatically
// -- no hand-mutation needed to keep this guard honest.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const INSTALLERS = ['install-linux.sh', 'install-macos.sh'] as const

function sliceShellFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`)
  if (start < 0) throw new Error(`function ${name}() not found`)
  const end = src.indexOf('\n}', start)
  if (end < 0) throw new Error(`unterminated ${name}()`)
  return src.slice(start, end + 2)
}

const SHARED_RENDER = sliceShellFn(
  readFileSync(join(REPO, 'scripts', 'lib', 'seed-refresh.sh'), 'utf-8'),
  'render_seed_template',
)

/** The real `export RENDER_CHAT_ID=...` line, sliced from the installer itself. */
function chatIdExportLine(installer: string): string {
  const src = readFileSync(join(REPO, installer), 'utf-8')
  const anchor = src.indexOf('CHATIDASYM1211')
  expect(anchor, `${installer}: CHATIDASYM1211 anchor not found`).toBeGreaterThan(-1)
  const chunk = src.slice(anchor, anchor + 600)
  const m = /\[ -n "\$CHAT_ID" \] && export RENDER_CHAT_ID="\$CHAT_ID"/.exec(chunk)
  expect(m, `${installer}: the export line near CHATIDASYM1211 is missing or changed shape`).not.toBeNull()
  return m![0]
}

/** Runs the installer's real export line (or not) followed by the real render_seed_template on `template`. */
function render(installer: string, chatId: string, template: string, withExport: boolean): string {
  const exportLine = withExport ? chatIdExportLine(installer) : ''
  const script = `set -eu\nCHAT_ID=${JSON.stringify(chatId)}\n${exportLine}\n${SHARED_RENDER}\nrender_seed_template`
  return execFileSync('bash', ['-c', script], { input: template, encoding: 'utf-8' })
}

describe('installer scheduled-task seeding substitutes the real chat id (CHATIDASYM1211)', () => {
  it.each(INSTALLERS)('%s: a template with {{CHAT_ID}} gets the real id', (installer) => {
    const out = render(installer, '123456789', 'reply chat_id {{CHAT_ID}}\n', true)
    expect(out).toBe('reply chat_id 123456789\n')
  })

  it.each(INSTALLERS)('%s: an empty CHAT_ID keeps the literal placeholder -- no invented id (fail-closed)', (installer) => {
    const out = render(installer, '', 'reply chat_id {{CHAT_ID}}\n', true)
    expect(out).toBe('reply chat_id {{CHAT_ID}}\n')
  })

  // Non-vacuity: without the installer's own export line, the shared render_seed_template has no
  // RENDER_CHAT_ID at all and must leave the placeholder untouched -- proving the test can fail,
  // and pinning exactly what a revert of CHATIDASYM1211's export line would regress to.
  it.each(INSTALLERS)('%s: without the export (mutant), the placeholder stays literal', (installer) => {
    const out = render(installer, '123456789', 'reply chat_id {{CHAT_ID}}\n', false)
    expect(out).toBe('reply chat_id {{CHAT_ID}}\n')
  })
})
