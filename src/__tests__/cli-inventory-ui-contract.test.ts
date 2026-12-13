// String-contract guard for the CLI tools page (the house idiom of
// federation-ui-contract.test.ts: read the frontend files as strings and
// assert short, formatting-proof fragments). Guards the wiring that has no
// functional test (sidebar link, router hook, page loader, header i18n) and
// the escaping discipline: every field shown comes from a CLI's own manifest,
// help text or README, so none may reach innerHTML unescaped.
//
// Adapted from upstream's cli-inventory-ui-contract.test.ts (card de3d661b):
// upstream keeps all of this in one web/app.js; this fork's app.js is split
// into per-concern files (app-page-switch.js/app-sidebar-groups.js/
// app-i18n-nav.js/app-cli-tools.js), so the fragments below are read from
// those files instead of a single APP string.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf-8')
const HTML = read('web/index.html')
const PAGE_SWITCH = read('web/app-page-switch.js')
const SIDEBAR_GROUPS = read('web/app-sidebar-groups.js')
const I18N_NAV = read('web/app-i18n-nav.js')
const CLI_TOOLS = read('web/app-cli-tools.js')

describe('CLI tools page wiring', () => {
  it('sidebar: the CLI link sits in the connections group right after MCP', () => {
    expect(SIDEBAR_GROUPS).toMatch(/key: 'connections',[^\n]*pages: \['connectors', 'clitools', 'federation', 'migrate'\]/)
    const group = HTML.indexOf('data-group="connections"')
    const connectors = HTML.indexOf('data-page="connectors"')
    const clitools = HTML.indexOf('data-page="clitools"')
    const federation = HTML.indexOf('data-page="federation"')
    expect(group).toBeGreaterThan(-1)
    expect(clitools).toBeGreaterThan(connectors)
    expect(federation).toBeGreaterThan(clitools)
  })

  it('page div, modal, router dispatch, nav and header i18n exist', () => {
    expect(HTML).toContain('id="clitoolsPage"')
    expect(HTML).toContain('id="cliToolDetailOverlay"')
    expect(PAGE_SWITCH).toContain("if (pageId === 'clitools') loadCliTools()")
    expect(I18N_NAV).toContain("clitools: 'nav.clitools'")
    expect(I18N_NAV).toContain("clitoolsPage:   { title: 'clitools.page_title',    sub: 'clitools.page_subtitle' }")
    expect(CLI_TOOLS).toContain("fetch('/api/cli-inventory' + (refresh ? '?refresh=1' : ''))")
  })

  it('off, not yet made, stale and refused are states of the page, not load errors', () => {
    expect(CLI_TOOLS).toContain("if (res.ok && (data.enabled === false || data.pending === true)) {")
    expect(CLI_TOOLS).toContain("t(data.enabled === false ? 'clitools.disabled' : 'clitools.pending')")
    expect(CLI_TOOLS).toContain(": regenSkipped ? t('clitools.regen_skipped') : ''")
    // A refused refresh says why in the house text (ownerSessionText) and keeps the inventory already shown.
    expect(CLI_TOOLS).toContain('const refusal = ownerSessionText(data)')
    expect(CLI_TOOLS).toContain('errEl.textContent = refusal')
  })

  it('reuses the MCP page classes instead of new ones', () => {
    const pageStart = HTML.indexOf('id="clitoolsPage"')
    const pageEnd = HTML.indexOf('<!-- === Migration Page === -->', pageStart)
    expect(pageStart).toBeGreaterThan(-1)
    expect(pageEnd).toBeGreaterThan(pageStart)
    const page = HTML.slice(pageStart, pageEnd)
    for (const cls of ['page-header', 'connector-stats', 'connector-grid', 'info-box']) {
      expect(page, cls).toContain(cls)
    }
    for (const cls of ['connector-card', 'connector-status-dot', 'connector-name', 'connector-endpoint',
      'connector-type-badge', 'connector-group-heading', 'connector-scope-grid', 'connector-detail-row', 'stat-card']) {
      expect(CLI_TOOLS, cls).toContain(cls)
    }
  })
})

describe('CLI tools page escaping', () => {
  it('every interpolated tool, command or skill field goes through escapeHtml or mono()', () => {
    // ${tool.x}, ${c.x}, ${s.x}, ${d.x} directly inside a template literal would be raw HTML.
    const raw = CLI_TOOLS.match(/\$\{\s*(tool|c|s|d)\.[A-Za-z_]+[^}]*\}/g) || []
    expect(raw).toEqual([])
    expect(CLI_TOOLS).toContain('const mono = (s) => `<span style="font-family:monospace;font-size:12px">${escapeHtml(s)}</span>`')
  })

  it('the README excerpt and the error text are set as text, not HTML', () => {
    expect(CLI_TOOLS).toContain('readme.textContent = tool.readme_excerpt')
    expect(CLI_TOOLS).toContain("errEl.textContent = regenError ? t('clitools.regen_error'")
    expect(CLI_TOOLS).not.toMatch(/innerHTML\s*=\s*tool\./)
  })
})
