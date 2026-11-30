// The memory-search endpoint is deliberately forgiving: when no real term
// matches, it drops those terms and answers with whatever the leftover filler
// words pulled in. That answer is byte-indistinguishable from a real hit in the
// BODY. #1374 added the label that tells the two apart, and it rides a response
// header -- `X-Memory-Search: strict=...; relaxed=...; hits=...`.
//
// Every agent instruction file we generate carries a copy of the search recipe.
// The copies read the body only (`curl -s`), so an agent following the
// documented path gets the rescued near-misses with no way to know. Measured on
// the host on 2026-09-17 against the live endpoint: `q=xyzzy-sosem-letezett-
// minta-42` answered `relaxed=true` with 50 rows, while the same query with
// `strict=1` answered `relaxed=false` with 0.
//
// So the pin is not "the recipe mentions a header somewhere": it is that each
// place which hands a caller the search command ALSO hands them the two things
// that make the answer readable -- a way to see the header, and the word
// `relaxed`. A recipe that shows the command without the label is the exact
// state this test exists to keep from coming back.
//
// Card 01eb0d0c (pre-dates card a9417631's merge wave, re-lost and restored by it): agent-scaffold.ts's
// per-sub-agent copy no longer carries the inline "-D tempfile + grep" recipe at all -- it points the
// reader at store/agent-memory-search.sh, which DOES the header read and the relaxed-vs-strict
// distinction itself (pinned behaviourally by agent-memory-search.selftest.sh, and by the exit-code
// assertions in memory-search-label-backfill.test.ts). A caller can no longer "follow the documented
// path" to a bare curl -s -- the only documented path IS the wrapper. agent-scaffold.ts stays OUT of
// this SURFACES list for that reason (an earlier pass of this card's own conflict resolution wrongly
// re-added it with the 'curl' shape, caught by this file going red); templates/CLAUDE.md.template
// (mikrob's own one-time install prose) does not go through either wrapper and now uses the helper
// form too (the same token-in-argv migration this card's wave applied broadly), so it still needs
// this guard, in the helper shape.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..', '..')

const SURFACES: Array<{ label: string; path: string }> = [
  { label: 'templates/CLAUDE.md.template (new install)', path: join(ROOT, 'templates', 'CLAUDE.md.template') },
]

describe.each(SURFACES)('memory-search recipe in $label', ({ path }) => {
  const src = readFileSync(path, 'utf-8')

  // Guard the guard: if the recipe ever moves out of this file, the assertions
  // below would pass vacuously on a file that no longer documents anything.
  it('still documents a memory search', () => {
    expect(src).toMatch(/marveen-api\.sh memory-search \S/)
  })

  // The bound is what makes this an assertion about the RECIPE rather than
  // about the file: a `-D` anywhere else in a 2000-line source would otherwise
  // satisfy it. The window is wide enough for a shell line continuation, which
  // is how the template writes the same command.
  it('shows the label at all (the helper prints X-Memory-Search as its first output line)', () => {
    expect(src).toMatch(/marveen-api\.sh memory-search [^\n]*\n[\s\S]{0,400}?X-Memory-Search/)
  })

  it('tells the reader to look at X-Memory-Search', () => {
    expect(src.toLowerCase()).toContain('x-memory-search')
  })

  // Named for what it measures: both labels are SPELLED OUT, so a reader meets
  // the two values rather than only the header name. It does NOT measure that
  // the surrounding prose is correct -- replacing the explanation with word
  // soup keeps this green, which is why the review asked for the rename.
  it('spells out both label values, relaxed=true and relaxed=false', () => {
    expect(src).toContain('relaxed=true')
    expect(src).toContain('relaxed=false')
  })

  // REMOVED, not lost: there used to be an assertion here that the recipe warns
  // the tier filter runs after the limit and therefore truncates. #1384 pushed
  // the filter down into the search SQL, so the warning became false and the
  // text it pinned is gone from both surfaces. Measured on merged develop
  // against a copy of the owner store: q=billingo&category=warm now answers 39
  // rows at limit=50 and 39 at limit=200 -- converged, where before it was 9
  // and 39. The PROPERTY that replaced the warning is pinned by
  // memory-search-tier-goes-into-the-query.test.ts, which is where a regression
  // would show up. A deleted assertion with no trace is how the reason gets
  // lost, so this comment stays.

  it('points at the strict form for an absence claim', () => {
    expect(src).toContain('--strict')
  })
})
