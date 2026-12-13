// Card 9be531e3 (dashboard audit 03-retired-unused-features.md section 1): the providers page's
// "Task routing" panel used to show the spread between the oldest and newest of the top-50
// card-build-route decisions as "last N hrs" -- once the router stopped making NEW decisions
// (retired 2026-12-01, kanban card e41f45ee), that spread reads as freshness when it is really
// just the width of an ever-more-stale cluster. llmDecisionAgeParts() in web/app-local-llm.js
// replaces it with the absolute age of the newest decision. Evaluated OUT OF the shipped
// web/app-local-llm.js (as activity-display-state.test.ts does against web/app-activity.js), so a
// copy in the test cannot keep passing after the shipped code changes.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app-local-llm.js'), 'utf-8')

type AgeParts = { unit: 'hours' | 'days'; value: number } | null

function loadLlmDecisionAgeParts(): (ageMs: number) => AgeParts {
  const m = APP.match(/function llmDecisionAgeParts\(ageMs\) \{[\s\S]*?\n\}/)
  if (!m) throw new Error('llmDecisionAgeParts() not found in web/app-local-llm.js')
  return new Function(`${m[0]}; return llmDecisionAgeParts`)() as (ageMs: number) => AgeParts
}

describe('llmDecisionAgeParts', () => {
  const ageParts = loadLlmDecisionAgeParts()

  it('reports whole hours under a day', () => {
    expect(ageParts(0)).toEqual({ unit: 'hours', value: 0 })
    expect(ageParts(90 * 60 * 1000)).toEqual({ unit: 'hours', value: 2 }) // 1.5h rounds to 2
    expect(ageParts(23 * 3600 * 1000)).toEqual({ unit: 'hours', value: 23 })
  })

  it('switches to days with one decimal at the 24h boundary', () => {
    expect(ageParts(24 * 3600 * 1000)).toEqual({ unit: 'days', value: 1 })
    expect(ageParts(23.99 * 3600 * 1000)).toEqual({ unit: 'hours', value: 24 })
  })

  it('matches the dashboard audit\'s own measured figure (9.7 days)', () => {
    // 9.7 days = 232.8 hours
    expect(ageParts(9.7 * 24 * 3600 * 1000)).toEqual({ unit: 'days', value: 9.7 })
  })

  it('rounds days to one decimal place', () => {
    expect(ageParts(2.345 * 24 * 3600 * 1000)).toEqual({ unit: 'days', value: 2.3 })
    expect(ageParts(2.36 * 24 * 3600 * 1000)).toEqual({ unit: 'days', value: 2.4 })
  })

  it('returns null for invalid or negative ages, never a guessed value', () => {
    expect(ageParts(Number.NaN)).toBeNull()
    expect(ageParts(-1)).toBeNull()
    expect(ageParts(Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('llmDecisionAgeParts wiring', () => {
  it('the retirement note replaces the window-gap note only when the router is retired', () => {
    expect(APP).toMatch(/if \(_llmRouterRetirement\) \{/)
    expect(APP).toMatch(/localLlm\.routing\.router_retired/)
    expect(APP).toMatch(/localLlm\.routing\.decisions_age_days/)
    expect(APP).toMatch(/localLlm\.routing\.decisions_age_hours/)
    // The pre-retirement path (the original "last N hrs" gap metric) must still exist,
    // gated to the non-retired branch -- re-enabling the router must not require new code.
    expect(APP).toMatch(/\} else if \(tsList\.length >= 2\) \{/)
  })

  it('the retirement date comes from a live kanban fetch, not a literal date constant', () => {
    expect(APP).toMatch(/fetch\('\/api\/kanban\/e41f45ee'\)/)
    // The date shown to the user is derived from the fetched card's created_at field, not from
    // a Date literal or string constant anywhere near the retirement-note construction.
    expect(APP).toMatch(/retiredDate = new Date\(_llmRouterRetirement\.atMs\)/)
    expect(APP).toMatch(/atMs: card\.created_at \* 1000/)
  })
})
