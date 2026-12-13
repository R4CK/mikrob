// Card fed2dcb6, follow-up of C (b2794428, fron-ted REVIEW 44715): two pre-existing,
// out-of-scope gaps flagged on that card but not fixed there.
//
// Gap 1: on #vaultPage EN, the Sync button ("Szinkron"), the storage stat-value ("Helyi"), and
// the whole SSH Key Store section (title "Kulcstaroló", subtitle, empty-state) had no data-i18n
// binding at all -- hardcoded Hungarian shown regardless of language.
//
// Gap 2: the #ideaStatusFilter dropdown's "Kanbanban" and "Mind" <option> elements had NO
// data-i18n attribute -- the keys ideas.filter.status_kanban/status_all already existed in both
// hu.js and en.js (pre-existing, unused), the options were just never wired to them, so they
// never re-rendered on a language switch regardless of what renderStaticI18n did.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { langSource } from './helpers/lang-overlay-key.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const NAV_MODULE = readFileSync(join(__dirname, '../../web/app-i18n-nav.js'), 'utf-8')
const HU = langSource('hu')
const EN = langSource('en')

function valueOf(src: string, key: string): string | null {
  const m = src.match(new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*'((?:[^'\\\\]|\\\\.)*)'`))
  return m ? m[1] : null
}

// The upstream Vault retranslation (5b3c93627, card e3639e67) split the single "SSH Key
// Store" heading this describe block originally pinned into two separate subsections --
// keys and servers, each with its own granular title/subtitle/empty-state keys
// (vault.ssh.keys.* / vault.ssh.servers.*) -- superseding the flat vault.ssh.* keys below.
// The underlying requirement (no hardcoded Hungarian, every heading has a data-i18n
// binding) still holds; only the key names changed shape.
describe('#vaultPage EN gaps (card fed2dcb6, follow-up of C 44715)', () => {
  const cases: Array<[string, string]> = [
    ['vaultSyncBtn', 'vault.btn.sync'],
    ['vault.stat.storage_value', 'vault.stat.storage_value'],
    ['vault.ssh.keys.title', 'vault.ssh.keys.title'],
    ['vault.ssh.keys.sub', 'vault.ssh.keys.sub'],
    ['vault.ssh.keys.empty', 'vault.ssh.keys.empty'],
    ['vault.ssh.keys.empty_hint', 'vault.ssh.keys.empty_hint'],
  ]

  it('the Sync button carries data-i18n="vault.btn.sync"', () => {
    const idx = HTML.indexOf('id="vaultSyncBtn"')
    expect(idx).toBeGreaterThan(-1)
    const tag = HTML.slice(idx, idx + 120)
    expect(tag).toContain('data-i18n="vault.btn.sync"')
  })

  it('the storage stat-value carries data-i18n="vault.stat.storage_value"', () => {
    expect(HTML).toContain('data-i18n="vault.stat.storage_value">Helyi<')
  })

  it('the SSH Key Store title/subtitle/empty-state carry data-i18n bindings', () => {
    expect(HTML).toContain('data-i18n="vault.ssh.keys.title"')
    expect(HTML).toContain('data-i18n="vault.ssh.keys.sub"')
    expect(HTML).toContain('data-i18n="vault.ssh.keys.empty"')
    expect(HTML).toContain('data-i18n="vault.ssh.keys.empty_hint"')
  })

  it.each(cases)('%s resolves to a real, non-identical EN string (not a HU fallback, not the raw key)', (_label, key) => {
    const hu = valueOf(HU, key)
    const en = valueOf(EN, key)
    expect(hu, `${key} missing from hu.js`).not.toBeNull()
    expect(en, `${key} missing from en.js`).not.toBeNull()
    expect(en).not.toBe(key)
    expect(en).not.toBe(hu)
  })
})

describe('#ideaStatusFilter dropdown re-render (card fed2dcb6, follow-up of C 44715)', () => {
  it('the "Kanbanban" and "Mind" options carry data-i18n bindings', () => {
    const selIdx = HTML.indexOf('id="ideaStatusFilter"')
    expect(selIdx).toBeGreaterThan(-1)
    const selEnd = HTML.indexOf('</select>', selIdx)
    const body = HTML.slice(selIdx, selEnd)
    expect(body).toContain('data-i18n="ideas.filter.status_kanban"')
    expect(body).toContain('data-i18n="ideas.filter.status_all"')
  })

  it('ideas.filter.status_kanban/status_all resolve to different, real strings per language', () => {
    for (const key of ['ideas.filter.status_kanban', 'ideas.filter.status_all']) {
      const hu = valueOf(HU, key)
      const en = valueOf(EN, key)
      expect(hu, `${key} missing from hu.js`).not.toBeNull()
      expect(en, `${key} missing from en.js`).not.toBeNull()
      expect(en).not.toBe(key)
    }
  })

  // Non-vacuous behavior check: runs the ACTUAL generic data-i18n sweep (extracted verbatim
  // from app-i18n-nav.js's renderStaticI18n, not reimplemented) against a hand-rolled <option>
  // stand-in, exercising the exact branch an <option> hits (children.length === 0 ->
  // el.textContent = val). Before this card's fix, the real <option> elements had no
  // data-i18n attribute, so document.querySelectorAll('[data-i18n]') would never have found
  // them -- this test fails if that wiring regresses, because runSweep is only ever invoked
  // for elements the fake "DOM" reports as carrying the attribute, mirroring the real selector.
  it('an <option> with data-i18n actually gets its text replaced when the language changes', () => {
    const anchor = "document.querySelectorAll('[data-i18n]').forEach(el => {"
    const start = NAV_MODULE.indexOf(anchor)
    expect(start, 'generic data-i18n sweep not found in app-i18n-nav.js').toBeGreaterThan(-1)
    const end = NAV_MODULE.indexOf('\n  })', start)
    const sweepBody = NAV_MODULE.slice(start, end + 5)

    class FakeOption {
      dataset: Record<string, string>
      textContent: string
      children: unknown[] = []
      childNodes: unknown[] = []
      constructor(i18nKey: string, initialText: string) {
        this.dataset = { i18n: i18nKey }
        this.textContent = initialText
      }
    }

    function runSweep(elements: FakeOption[], t: (key: string) => string) {
      const document = { querySelectorAll: (sel: string) => (sel === '[data-i18n]' ? elements : []) }
      const factory = new Function('document', 't', sweepBody)
      factory(document, t)
    }

    const kanbanOpt = new FakeOption('ideas.filter.status_kanban', 'Kanbanban')
    const allOpt = new FakeOption('ideas.filter.status_all', 'Mind')

    const huDict: Record<string, string> = { 'ideas.filter.status_kanban': 'Kanbanban', 'ideas.filter.status_all': 'Mind' }
    const enDict: Record<string, string> = { 'ideas.filter.status_kanban': 'In Kanban', 'ideas.filter.status_all': 'All' }

    runSweep([kanbanOpt, allOpt], (key: string) => huDict[key])
    expect(kanbanOpt.textContent).toBe('Kanbanban')
    expect(allOpt.textContent).toBe('Mind')

    runSweep([kanbanOpt, allOpt], (key: string) => enDict[key])
    expect(kanbanOpt.textContent).toBe('In Kanban')
    expect(allOpt.textContent).toBe('All')
  })
})
