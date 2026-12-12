// Card d7de42b0 (Peti decision, Telegram 15785, 2026-12-11): agent_llm_budget (the per-agent
// daily budget for non-Claude LLM calls, src/db.ts getAgentLlmBudget/setAgentLlmBudget) stays
// ADVISORY -- display-only on the dashboard, no runtime enforcement. This guard pins that
// absence: if a future change teaches the local-LLM call path, or any module outside the known
// DB-layer + dashboard-route seam, to read agent_llm_budget before/during a call, this test goes
// red. Adding real enforcement must be a deliberate, reviewed change to this allowlist, not a
// silent side effect of some other refactor.
//
// Not to be confused with src/__tests__/agent-budget-enforcement.test.ts, which covers a
// different system entirely (Claude token-cost budgets, costops/, enforce_agent_budgets) --
// same English word, unrelated table, unrelated enforcement switch.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(__dirname, '..', '..')

// The only files allowed to reference agent_llm_budget / getAgentLlmBudget: the DB layer that
// owns the table and CRUD, the dashboard route that displays/edits it over HTTP, and the setting
// registry's own description string (prose naming the table for a human reader, not a call).
// Anything else that starts reading it is, by definition, a candidate enforcement path.
const ALLOWED_FILES = new Set([
  'src/db.ts',
  'src/web/routes/llm-ledger.ts',
  'src/config-registry.ts',
])

const FORBIDDEN_TOKENS = ['agent_llm_budget', 'getAgentLlmBudget']

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) listFiles(full, out)
    else if (entry.endsWith('.ts') && !full.includes(`${join('src', '__tests__')}`)) out.push(full)
  }
  return out
}

describe('agent_llm_budget stays advisory: no runtime enforcement path (card d7de42b0)', () => {
  it('only the DB layer and the dashboard route reference the budget table/accessor', () => {
    const srcFiles = listFiles(join(REPO_ROOT, 'src'))
    const storeShFiles = readdirSync(join(REPO_ROOT, 'store'))
      .filter((f) => f.endsWith('.sh'))
      .map((f) => join(REPO_ROOT, 'store', f))
    const allFiles = [...srcFiles, ...storeShFiles]

    // Non-vacuity control: the walk must actually find a realistic population of files. An empty
    // or broken walk (wrong root, swallowed exception) would pass the assertion below for the
    // wrong reason.
    expect(allFiles.length).toBeGreaterThan(50)

    const offenders: string[] = []
    let allowedHits = 0
    for (const file of allFiles) {
      const rel = file.slice(REPO_ROOT.length + 1).replace(/\\/g, '/')
      const content = readFileSync(file, 'utf-8')
      const hit = FORBIDDEN_TOKENS.some((tok) => content.includes(tok))
      if (!hit) continue
      if (ALLOWED_FILES.has(rel)) { allowedHits += 1; continue }
      offenders.push(rel)
    }

    // Control: the two allowed files really do reference it today -- proves the scan mechanism
    // finds a real, known positive, not just failing to find anything.
    expect(allowedHits).toBe(ALLOWED_FILES.size)
    expect(offenders).toEqual([])
  })

  it('CONTROL: the scan mechanism does catch a planted reference in a disallowed spot', () => {
    // Proves the assertion above is not vacuous: run the exact same detection logic against a
    // synthetic "offending" file content and confirm it is flagged, the same way a real
    // enforcement-path addition in, say, store/local-llm.sh would be.
    const plantedContent = 'const row = db.prepare("select daily_budget from agent_llm_budget where agent_id = ?")'
    const hit = FORBIDDEN_TOKENS.some((tok) => plantedContent.includes(tok))
    expect(hit).toBe(true)
  })

  it('the local-LLM call path itself (store/local-llm.sh, store/local-llm-rag.sh) never mentions it', () => {
    const files = ['store/local-llm.sh', 'store/local-llm-rag.sh'].map((f) => join(REPO_ROOT, f))
    for (const file of files) {
      const content = readFileSync(file, 'utf-8')
      for (const tok of FORBIDDEN_TOKENS) expect(content).not.toContain(tok)
    }
  })
})
