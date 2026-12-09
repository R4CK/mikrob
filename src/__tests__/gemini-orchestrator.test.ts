// Card 23a14c4b (Gemini-orch 1/4): the sequencing-only decision layer. Pins the seven
// plan-grilling conditions from cf757409 comment 17552 as behavioral tests, not prose.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { GeminiResult } from '../gemini-client.js'

let killSwitchJson: string | null = null
let fallbackStateJson: string | null = null
let restFallbackPresent = false
let writtenQueue: unknown = null
let forcedSpawnResult: { status: number | null; stdout?: string; stderr?: string; error?: Error; pid?: number } | null = null
// Scoped override for ONLY the agy-script call (gemini-agy-call.sh), distinct from
// forcedSpawnResult above. forcedSpawnResult (unchanged) still forces ANY spawnSync call when
// set -- the existing isEligibleForGeminiOrdering tests rely on that to control the
// --check-blocked exit code. forcedAgySpawnResult lets a test force ONLY the agy call's result
// while leaving --check-blocked to run for real, which is required to reach the agy branch at
// all (QA2 27856, Kesz-ha #4 fix): forcing a non-42 exit on --check-blocked would make every
// card ineligible before the branch is ever entered.
let forcedAgySpawnResult: { status: number | null; stdout?: string; error?: Error } | null = null
// Card 5a12a502 (Peti 15453, daytime mode): reserveGhostCallSlot/releaseGhostCallSlot/
// recordGhostCallDetail all shell out to `flock ... python3 -I - <seged-hivo.py path> ...` --
// distinct from the --check-blocked call (which needs the sentinel exit 42, not 0, to mean
// "allowed"), so a test can force the real Gemini budget's own result without disturbing
// eligibility checks or the agy network call above.
let forcedBudgetSpawnResult: { status: number | null; stdout?: string; error?: Error } | null = null
// Card 0291283d: forces the LOCAL model's execFileSync call (gemini-ghost-local.ts's
// callLocalLlmForGhost) independently of the spawnSync forcing above -- a string means "resolve
// with this stdout", an object with `status` means "throw like execFileSync does on a non-zero
// exit" (status mirrors local-llm.sh's own documented exit codes).
let forcedLocalLlmResult: string | { status: number } | null = null

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>()
  return {
    ...real,
    spawnSync: vi.fn((...args: Parameters<typeof real.spawnSync>) => {
      const argv = (args[1] as string[] | undefined) ?? []
      const isAgyCall = argv.some((a) => String(a).includes('gemini-agy-call.sh'))
      if (isAgyCall && forcedAgySpawnResult) return forcedAgySpawnResult as ReturnType<typeof real.spawnSync>
      // Card 0291283d: recordLocalGhostCallDetail's diagnostic llm_ledger write must never hit the
      // REAL sqlite DB from a unit test -- fixed harmless success, no test needs to inspect it
      // (unlike the agy/check-blocked calls above, which drive the decision under test).
      if (argv.some((a) => String(a).includes('llm-ledger-append.py'))) {
        return { status: 0, stdout: '' } as ReturnType<typeof real.spawnSync>
      }
      const isBudgetCall = argv.some((a) => String(a).includes('seged-hivo.py'))
      if (isBudgetCall && forcedBudgetSpawnResult) return forcedBudgetSpawnResult as ReturnType<typeof real.spawnSync>
      if (forcedSpawnResult) return forcedSpawnResult as ReturnType<typeof real.spawnSync>
      return real.spawnSync(...args)
    }),
    execFileSync: vi.fn((...args: Parameters<typeof real.execFileSync>) => {
      const file = String(args[0])
      if (file.includes('local-llm.sh')) {
        if (forcedLocalLlmResult === null) throw new Error('forcedLocalLlmResult not set in test')
        if (typeof forcedLocalLlmResult === 'string') return forcedLocalLlmResult
        throw Object.assign(new Error(`local-llm.sh exit ${forcedLocalLlmResult.status}`), forcedLocalLlmResult)
      }
      return real.execFileSync(...args)
    }),
  }
})

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return {
    ...real,
    readFileSync: vi.fn((path: string) => {
      const p = String(path)
      if (p.endsWith('gemini-orchestrator-enabled.json')) {
        if (killSwitchJson === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return killSwitchJson
      }
      if (p.endsWith('gemini-fallback-state.json')) {
        if (fallbackStateJson === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return fallbackStateJson
      }
      if (p.endsWith('gemini-rest-fallback-enabled')) {
        if (!restFallbackPresent) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return ''
      }
      return real.readFileSync(path)
    }),
    writeFileSync: vi.fn((path: string, data: string) => {
      if (String(path).endsWith('gemini-orchestrator-queue.json')) {
        writtenQueue = JSON.parse(data)
      }
    }),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
  }
})

vi.mock('../web/vault.js', () => ({
  getSecret: vi.fn(() => 'fake-gemini-key'),
}))

vi.mock('../db.js', () => ({
  initDatabase: vi.fn(),
  listKanbanCards: vi.fn(() => []),
  getLabelsForAllCards: vi.fn(() => new Map()),
}))

import {
  isGeminiOrchestratorEnabled,
  isRestFallbackEnabled,
  callGeminiViaAgy,
  isEligibleForGeminiOrdering,
  buildOrderingMetadata,
  buildOrderingPrompt,
  parseOrderingResponse,
  decideGeminiOrder,
  runGeminiOrchestratorSweep,
  runAsEntryPoint,
  type OrchestratorCard,
} from '../gemini-orchestrator.js'
import { GHOST_LOCAL_MODEL } from '../gemini-ghost-local.js'

function card(over: Partial<OrchestratorCard> = {}): OrchestratorCard {
  return { id: 'c1', title: 'Add a retry button', labels: [], project: 'MikroB', status: 'planned', ...over }
}

beforeEach(() => {
  killSwitchJson = null
  fallbackStateJson = null
  restFallbackPresent = false
  writtenQueue = null
  forcedSpawnResult = null
  forcedAgySpawnResult = null
  forcedBudgetSpawnResult = null
  forcedLocalLlmResult = null
  vi.restoreAllMocks()
})

describe('isGeminiOrchestratorEnabled (condition 1: OFF by default)', () => {
  it('missing file -> false', () => {
    killSwitchJson = null
    expect(isGeminiOrchestratorEnabled()).toBe(false)
  })
  it('malformed JSON -> false, never throws', () => {
    killSwitchJson = '{not json'
    expect(() => isGeminiOrchestratorEnabled()).not.toThrow()
    expect(isGeminiOrchestratorEnabled()).toBe(false)
  })
  it('enabled: "true" (string, not boolean) -> false, only a literal boolean true counts', () => {
    killSwitchJson = JSON.stringify({ enabled: 'true' })
    expect(isGeminiOrchestratorEnabled()).toBe(false)
  })
  it('enabled: true -> true', () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    expect(isGeminiOrchestratorEnabled()).toBe(true)
  })
})

describe('isEligibleForGeminiOrdering (conditions 5+6: mopsion/BLOKKOLT/sensitive excluded)', () => {
  it('MikroB-project card, benign title, with the positive marker label: eligible', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['gemini-ok'] }))).toBe(true)
  })
  // Card c23ea72f: REVERSED MODEL -- allowlist, not denylist. Without the marker, a card is now
  // BLOCKED BY DEFAULT even if nothing else above would have blocked it.
  it('MikroB-project card, no labels, benign title, NO positive marker: excluded (card c23ea72f)', () => {
    expect(isEligibleForGeminiOrdering(card())).toBe(false)
  })
  it('mopsion project: excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ project: 'mopsion', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('no project (null): excluded (fail-closed allowlist, mirrors is_gemini_blocked)', () => {
    expect(isEligibleForGeminiOrdering(card({ project: null, labels: ['gemini-ok'] }))).toBe(false)
  })
  it('unrelated project string: excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ project: 'SomeOtherThing', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('BLOKKOLT-* label: excluded regardless of suffix', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['BLOKKOLT-Peti-dontes', 'gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ labels: ['blokkolt-tisztazas', 'gemini-ok'] }))).toBe(false)
  })
  it('an exact blocked-tag label (e.g. @security): excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['@security', 'gemini-ok'] }))).toBe(false)
  })
  it('sensitive-stem title (plain ASCII stem): excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Jelszo reset flow', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('accent-dependent sensitive stem (stem sits INSIDE the accented char): excluded', () => {
    // "Szamla" / "Számla" -- the accented á is part of the matched stem itself, same class of
    // case the a92e9913 RedHat 17567 B4a tests pinned for is_gemini_blocked.
    expect(isEligibleForGeminiOrdering(card({ title: 'Uj Szamla export', labels: ['gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ title: 'Új Számla export', labels: ['gemini-ok'] }))).toBe(false)
  })
  // WhiteHat F1 (comment 17666) regression corpus: words the earlier hand-ported vocabulary
  // missed, now covered because the landed filter's own SENS_RE already includes them.
  it('authz/PII title stems missing from the earlier port (permission/access/szemelyes/hozzaferes): excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Permission model for the export', labels: ['gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ title: 'Access review of the export job', labels: ['gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ title: 'Szemelyes adat maszkolasa a naploban', labels: ['gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ title: 'Hozzaferes-kezeles atirasa', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a label matches the blocked exact-tag set (e.g. finance): excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['finance', 'gemini-ok'] }))).toBe(false)
  })
  // RedHat N2 (comment 17825, same re-gate as WhiteHat2 F1' above): a label that is NOT a literal
  // BLOCKED_TAGS member still needs the same stem check title/desc already get. "[Biztonsag]" is
  // not an exact match (that set has "security", not the Hungarian word) and is not a blokkolt-*
  // prefix -- the earlier, now-fixed behavior let a benign-titled card carrying it through
  // unblocked, which is exactly the kind of label-vs-title asymmetry Peti 11131 forbids.
  it('a tag/label that is not an exact blocked-tag match but DOES contain a sensitive stem: excluded (N2 fix)', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['[Biztonsag]', 'gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ labels: ['jelszo-rotacio', 'gemini-ok'] }))).toBe(false)
    expect(isEligibleForGeminiOrdering(card({ labels: ['szamla', 'gemini-ok'] }))).toBe(false)
  })
  // WhiteHat2 F1' (comment 17828/17831, same re-gate): the SEC/BLOKKOLT-* marker often lives as a
  // "[TAG]" prefix in the TITLE, not as a kanban label -- isEligibleForGeminiOrdering only ever
  // sends `card.labels` as tags, so a title-only marker with NO matching label used to sail
  // through this gate entirely. The fix lives in offload-dispatch.sh's --check-blocked entry
  // point itself (it now extracts title-prefix bracket tags the same way tags_for() does), so
  // these pass through the REAL subprocess, not a mock, to exercise the actual fix end to end.
  it('a title-prefix [SEC]/[BLOKKOLT-*] tag with NO matching label: excluded (F1 prime fix)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '[SEC] Benign title', labels: ['gemini-ok'] }))).toBe(false)
    expect(
      isEligibleForGeminiOrdering(card({ title: '[BLOKKOLT-Peti-stop] [MikroB][INFRA] Benign title', labels: ['gemini-ok'] })),
    ).toBe(false)
  })
  // N5 (RedHat GO 23a14c4b comment 17975, card 82a81c45): the title-prefix bracket extraction
  // used to run on the RAW title -- an invisible char, a fullwidth bracket, or (per WhiteHat2
  // 17986 H1) a BOM ahead of the tag all desync the `^(?:\s*\[...\])+` regex, so the [SEC] tag
  // was never seen as a lead tag and (having no matching label and no sensitive stem in the
  // benign title text) sailed through unblocked. Fixed by folding the title (shared _fold(),
  // offload-dispatch.sh) before running the bracket regex. Real subprocess, not mocked.
  it('a zero-width-space before/inside a [SEC] title-prefix tag: still excluded (N5)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '​[SEC] Benign title', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a fullwidth bracket [SEC] title-prefix tag: still excluded (N5)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '［SEC］ Benign title', labels: ['gemini-ok'] }))).toBe(false)
  })
  // H1 (WhiteHat2 comment 17986): same root as N5 -- a BOM ahead of the tag makes it "not at the
  // start" of the raw string from the regex's point of view, even though it IS the title-prefix.
  it('a BOM before a [SEC] title-prefix tag: still excluded (H1)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '﻿[SEC] Benign title', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('an invisible char splitting an EARLIER bracket group does not hide a LATER [SEC] tag: still excluded (N5)', () => {
    expect(
      isEligibleForGeminiOrdering(card({ title: '[MikroB]​[INFRA][SEC] Benign', labels: ['gemini-ok'] })),
    ).toBe(false)
  })
  it('a benign label alongside a benign title, with the positive marker label: still eligible', () => {
    expect(isEligibleForGeminiOrdering(card({ labels: ['@frontend', 'ui', 'gemini-ok'] }))).toBe(true)
  })
  // N5-follow (card b3ce0a88, WhiteHat GO 82a81c45 comment 18031 F1): the fix above only ever
  // looked at a LEADING run of square-bracket tags. A [SEC]/[BLOKKOLT-*] tag written mid-title,
  // after a hyphen/serial number, behind another tag, in round/curly brackets, as a bare "SEC:"
  // prefix, or inside a non-fullwidth bracket look-alike (CJK/math, which NFKD does not resolve
  // to ASCII unlike fullwidth brackets) all still passed through unblocked. Real subprocess.
  it('a [SEC] tag in the MIDDLE of the title (not a leading run): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix [SEC] something here', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a [SEC] tag at the END of the title: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix something [SEC]', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a [BLOKKOLT-*] tag in the middle of the title: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix [BLOKKOLT-stop] something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in ROUND brackets: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix (SEC) something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in CURLY brackets: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix {SEC} something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a bare "SEC:" prefix with no brackets at all: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'SEC: fix something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a benign "Note:" prefix (not a blocked tag word), with the positive marker label: still eligible', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Note: fix something benign', labels: ['gemini-ok'] }))).toBe(true)
  })
  it('a SEC tag in CJK lenticular brackets 【】 (does not NFKD-decompose): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix 【SEC】 something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in CJK corner brackets: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix 「SEC」 something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in mathematical white square brackets: still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix ⟦SEC⟧ something', labels: ['gemini-ok'] }))).toBe(false)
  })
  // H1 (card b3ce0a88 delta-gate, RedHat NO-GO comment 18124): a fixed bracket-homoglyph dict,
  // translated BEFORE NFKD, missed any form that NFKD-decomposes INTO one of the mapped brackets
  // (still undecomposed when the dict's exact-codepoint translate ran) -- fixed by mapping by
  // Unicode category (Ps/Pi -> "[", Pe/Pf -> "]") AFTER NFKD, fail-closed by construction.
  it('a SEC tag in half-width corner brackets (NFKD-decomposes into 「」): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix ｢SEC｣ something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in the left-pointing angle bracket (NFKD-decomposes into 〈〉): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix 〈SEC〉 something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in a Ps/Pe bracket pair with NO dedicated mapping (medium parenthesis ornament): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix ❨SEC❩ something', labels: ['gemini-ok'] }))).toBe(false)
  })
  // H2 (card b3ce0a88 delta-gate, RedHat NO-GO comment 18124): the previous non-anchored regex
  // matched from the first opening bracket to the first closing bracket only, so a tag NESTED
  // inside another bracket group was swallowed whole by the outer pair and never isolated.
  it('a SEC tag doubly-nested in square brackets ([[SEC]]): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix [[SEC]] something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag nested inside round brackets (([SEC])): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix ([SEC]) something', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag nested behind other text inside the same bracket ([x (SEC)]): still excluded', () => {
    expect(isEligibleForGeminiOrdering(card({ title: 'Fix [x (SEC)] something', labels: ['gemini-ok'] }))).toBe(false)
  })
  // H3/H3b (card b3ce0a88 delta-gate, WhiteHat2 NO-GO comment 18235): the nesting-aware lookahead
  // above (H2) isolates the INNERMOST bracketed candidate at every position, but its own inner
  // class excludes every bracket type -- so an OUTER tag whose text contains an embedded bracket
  // is never isolated as a whole, because the embedded bracket cuts the candidate short before
  // the blocked word. H3 was a REGRESSION versus the pre-H2 greedy regex for this exact shape
  // (d76a64dc blocked it by accident); H3b is a pre-existing gap for the same root. Fixed by also
  // treating every bracket-delimited SEGMENT of the title as a tag candidate.
  it('a BLOKKOLT-* tag whose text contains an embedded bracket ([BLOKKOLT-Peti (stop)]): still excluded (H3, regression)', () => {
    expect(
      isEligibleForGeminiOrdering(card({ title: '[BLOKKOLT-Peti (stop)] Benign title', labels: ['gemini-ok'] })),
    ).toBe(false)
  })
  it('a SEC tag whose text contains an embedded round-bracket qualifier ([SEC (high)]): still excluded (H3b)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '[SEC (high)] x', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag whose text contains an embedded square bracket ([SEC [x]]): still excluded (H3b)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '[SEC [x]] x', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag in round brackets containing an embedded square bracket ((SEC [x])): still excluded (H3b)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '(SEC [x]) x', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('a SEC tag directly preceded by another closed tag ([MikroB][SEC (LOW)]): still excluded (H3b)', () => {
    expect(isEligibleForGeminiOrdering(card({ title: '[MikroB][SEC (LOW)] x', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('CONTROL: benign bracketed tags with an embedded qualifier stay eligible ([MikroB][INFRA] ...), with the positive marker label', () => {
    expect(
      isEligibleForGeminiOrdering(card({ title: '[MikroB][INFRA] Benign title', labels: ['gemini-ok'] })),
    ).toBe(true)
  })
  // H2 (WhiteHat2 comment 17986): a title containing a literal NUL byte makes spawnSync THROW
  // synchronously (Node refuses a NUL-containing argv string) -- uncaught, this crashed the
  // ENTIRE sweep via the unguarded .filter() callback, not just this one card. Real subprocess
  // path (no forcedSpawnResult), so the real throw is exercised, not a mocked return value.
  it('a NUL byte in the title does not throw and is treated as blocked, fail-closed per card (H2)', () => {
    expect(() => isEligibleForGeminiOrdering(card({ title: 'Benign\x00title', labels: ['gemini-ok'] }))).not.toThrow()
    expect(isEligibleForGeminiOrdering(card({ title: 'Benign\x00title', labels: ['gemini-ok'] }))).toBe(false)
  })
  it('fail-closed: a crashed/killed subprocess (status null) is treated as blocked, never allowed', () => {
    forcedSpawnResult = { status: null, error: new Error('spawn bash ENOENT') }
    expect(isEligibleForGeminiOrdering(card())).toBe(false)
  })
  it('fail-closed: an unexpected exit code (not the 42 allowed-sentinel) is treated as blocked', () => {
    forcedSpawnResult = { status: 2 }
    expect(isEligibleForGeminiOrdering(card())).toBe(false)
  })
  // N1 (RedHat 17825/17831): bash's own generic failure code (1) must NOT be read as "allowed" --
  // that collision is exactly what the sentinel-42 contract (not plain exit 1) exists to prevent.
  it('fail-closed: exit code 1 (the OLD "allowed" meaning, also bash\'s generic failure code) is treated as blocked, not allowed', () => {
    forcedSpawnResult = { status: 1 }
    expect(isEligibleForGeminiOrdering(card())).toBe(false)
  })
  it('CONTROL: exit code 42 (the actual allowed sentinel) is treated as allowed', () => {
    forcedSpawnResult = { status: 42 }
    expect(isEligibleForGeminiOrdering(card())).toBe(true)
  })
  // N4 (RedHat 17825): an unbounded spawnSync could hang the whole sweep forever on a wedged
  // subprocess -- a timeout option must actually be passed, not just assumed from the fail-closed
  // status-null handling above (that only covers what happens AFTER a timeout fires).
  it('N4: spawnSync is called with a bounded timeout, not unbounded', async () => {
    const { spawnSync } = await import('node:child_process')
    isEligibleForGeminiOrdering(card())
    const lastCall = vi.mocked(spawnSync).mock.calls.at(-1)
    const opts = lastCall?.[2] as { timeout?: number } | undefined
    expect(opts?.timeout).toBeGreaterThan(0)
  })
})

describe('runAsEntryPoint (F2 / RedHat N3, comment 17825): initDatabase before the DB read', () => {
  it('calls initDatabase before runGeminiOrchestratorSweep would read from the DB', async () => {
    const { initDatabase, listKanbanCards } = await import('../db.js')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    runAsEntryPoint()
    expect(initDatabase).toHaveBeenCalled()
    // The kill switch defaults OFF in this suite (no gemini-orchestrator-enabled.json fixture is
    // set up), so the sweep itself no-ops without ever reaching listKanbanCards -- this assertion
    // exists only so a future change that makes the sweep run unconditionally does not silently
    // start reading the DB before this test would notice.
    await new Promise((r) => setTimeout(r, 0))
    expect(listKanbanCards).not.toHaveBeenCalled()
    exitSpy.mockRestore()
  })
})

describe('buildOrderingMetadata (condition 2: ONLY id+title+labels ever leaves the process)', () => {
  it('strips every other field off the card, structurally', () => {
    const meta = buildOrderingMetadata([card({ id: 'x1', title: 'T', labels: ['a'] })])
    expect(meta).toEqual([{ id: 'x1', title: 'T', labels: ['a'] }])
    expect(Object.keys(meta[0]!).sort()).toEqual(['id', 'labels', 'title'])
  })
})

describe('buildOrderingPrompt', () => {
  it('embeds the metadata JSON and asks for id-only JSON array output', () => {
    const prompt = buildOrderingPrompt([{ id: 'x1', title: 'Fix the thing', labels: ['@backend'] }])
    expect(prompt).toContain('"id":"x1"')
    expect(JSON.parse(prompt.split('\n').pop()!)).toEqual([{ id: 'x1', title: 'Fix the thing', labels: ['@backend'] }])
    expect(prompt.toLowerCase()).toContain('json')
  })
})

describe('parseOrderingResponse (condition 3: fail-closed on anything but an exact match)', () => {
  const ids = ['a', 'b', 'c']
  it('exact valid permutation: returns it', () => {
    expect(parseOrderingResponse('["b","a","c"]', ids)).toEqual(['b', 'a', 'c'])
  })
  it('markdown-fenced JSON: still parses (defensive strip)', () => {
    expect(parseOrderingResponse('```json\n["a","b","c"]\n```', ids)).toEqual(['a', 'b', 'c'])
  })
  it('not JSON at all: null', () => {
    expect(parseOrderingResponse('sure, here is the order: a, b, c', ids)).toBeNull()
  })
  it('JSON but not an array: null', () => {
    expect(parseOrderingResponse('{"order":["a","b","c"]}', ids)).toBeNull()
  })
  it('contains an unknown id: null (never partially trusted)', () => {
    expect(parseOrderingResponse('["a","b","zzz"]', ids)).toBeNull()
  })
  it('duplicate id: null', () => {
    expect(parseOrderingResponse('["a","a","b"]', ids)).toBeNull()
  })
  it('missing an id (partial list): null, never silently truncated', () => {
    expect(parseOrderingResponse('["a","b"]', ids)).toBeNull()
  })
  it('array of non-strings: null', () => {
    expect(parseOrderingResponse('[1,2,3]', ids)).toBeNull()
  })
})

describe('decideGeminiOrder (condition 3: fail-closed end to end)', () => {
  it('no eligible cards: fails closed without ever calling Gemini', async () => {
    const callGemini = vi.fn()
    const result = await decideGeminiOrder([card({ project: 'mopsion', labels: ['gemini-ok'] })], 'key', callGemini)
    expect(result).toEqual({ ok: false, reason: 'no_eligible_cards' })
    expect(callGemini).not.toHaveBeenCalled()
  })

  it('Gemini call fails (network/timeout/quota): fails closed, reason passed through, never throws', async () => {
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'network', detail: 'boom' }))
    const result = await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, () => true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('network')
  })

  it('Gemini returns garbage text: fails closed with invalid_response_schema, never throws', async () => {
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: 'not json' }))
    const result = await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, () => true)
    expect(result).toEqual({ ok: false, reason: 'invalid_response_schema' })
  })

  it('Gemini returns a valid order: ok:true with that order', async () => {
    const cards = [card({ id: 'a', labels: ['gemini-ok'] }), card({ id: 'b', labels: ['gemini-ok'] })]
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["b","a"]' }))
    const result = await decideGeminiOrder(cards, 'key', callGemini, () => true)
    expect(result).toEqual({ ok: true, order: ['b', 'a'] })
  })

  // Condition 2, end to end: the excluded card's title must never appear in what Gemini receives.
  it('an excluded (sensitive) card never appears in the prompt sent to Gemini', async () => {
    const cards = [card({ id: 'ok1', title: 'Add dark mode', labels: ['gemini-ok'] }), card({ id: 'sec1', title: 'Jelszo bug fix', labels: ['@security'] })]
    let seenPrompt = ''
    const callGemini = vi.fn(async (opts: { prompt: string }): Promise<GeminiResult> => {
      seenPrompt = opts.prompt
      return { ok: true, text: '["ok1"]' }
    })
    const result = await decideGeminiOrder(cards, 'key', callGemini, () => true)
    expect(result).toEqual({ ok: true, order: ['ok1'] })
    expect(seenPrompt).not.toContain('Jelszo')
    expect(seenPrompt).not.toContain('sec1')
  })

  // H2 regression (card 82a81c45, comment 17986): before the fix, a NUL byte in ONE card's title
  // made spawnSync throw synchronously inside the eligibility .filter() callback, which aborted
  // decideGeminiOrder for EVERY candidate card in the batch, not just the offending one -- the
  // whole sweep got nothing, not a degraded sweep missing one card. This pins the fail-closed-
  // per-card behavior: the NUL-titled card is excluded, everything else still orders normally.
  it('a NUL byte in one card title does not abort ordering for the other cards (H2)', async () => {
    const cards = [card({ id: 'ok1', title: 'Add dark mode', labels: ['gemini-ok'] }), card({ id: 'nul1', title: 'Benign\x00title' })]
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["ok1"]' }))
    const result = await decideGeminiOrder(cards, 'key', callGemini, () => true)
    expect(result).toEqual({ ok: true, order: ['ok1'] })
  })

  // H1 regression (WhiteHat2 NO-GO, card 612058c2 delta-gate @c5e5ec28): the ordering call must
  // check the shared hourly budget and never reach Gemini when no slot remains.
  it('no budget slot left: fails closed with hourly_cap_reached, never calls Gemini (H1)', async () => {
    const callGemini = vi.fn()
    const result = await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, () => false)
    expect(result).toEqual({ ok: false, reason: 'hourly_cap_reached' })
    expect(callGemini).not.toHaveBeenCalled()
  })

  it('a budget slot is reserved before Gemini is called, not after (H1)', async () => {
    const order: string[] = []
    const reserveSlot = vi.fn(() => { order.push('reserve'); return true })
    const callGemini = vi.fn(async (): Promise<GeminiResult> => { order.push('call'); return { ok: true, text: '["c1"]' } })
    await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot)
    expect(order).toEqual(['reserve', 'call'])
  })

  // Card 5cb861e6 (daytime-mode phase c7abdf57): a retriable 503 must release the slot it just
  // spent -- the provider's own overload is not evidence of our usage pattern.
  it('a 503 response releases the just-reserved slot (card 5cb861e6)', async () => {
    const reserveSlot = vi.fn(() => true)
    const releaseSlot = vi.fn(() => true)
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'http', httpStatus: 503 }))
    const result = await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot, releaseSlot)
    expect(result).toEqual({ ok: false, reason: 'http' })
    expect(releaseSlot).toHaveBeenCalledTimes(1)
  })

  it('a non-503 failure (e.g. quota/429) does NOT release the slot -- that spend is real', async () => {
    const reserveSlot = vi.fn(() => true)
    const releaseSlot = vi.fn(() => true)
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'quota', httpStatus: 429 }))
    await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot, releaseSlot)
    expect(releaseSlot).not.toHaveBeenCalled()
  })

  it('a successful call never releases the slot', async () => {
    const reserveSlot = vi.fn(() => true)
    const releaseSlot = vi.fn(() => true)
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["c1"]' }))
    await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot, releaseSlot)
    expect(releaseSlot).not.toHaveBeenCalled()
  })

  // Cybersec2 NO-GO (card cbeeba61, Gate-SHA ab107c21c): recording outcome='error' on a released
  // 503 undid releaseSlot's own un-spend, since calls_of()/dedupeCalls take the LAST row per
  // hivas_id and RESERVE_SCRIPT's budget count excludes only status='blocked'. recordDetail must
  // receive 'blocked' exactly when the slot was released, 'error' otherwise.
  it('a released 503 records outcome=blocked, not error (card cbeeba61)', async () => {
    const reserveSlot = vi.fn(() => true)
    const releaseSlot = vi.fn(() => true)
    const recordDetail = vi.fn<(hivasId: string, cardId: string, detail: { outcome: string }) => boolean>(() => true)
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'http', httpStatus: 503 }))
    await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot, releaseSlot, recordDetail)
    expect(releaseSlot).toHaveBeenCalledTimes(1)
    expect(recordDetail).toHaveBeenCalledTimes(1)
    expect(recordDetail.mock.calls[0]![2].outcome).toBe('blocked')
  })

  it('a non-503 failure records outcome=error (the slot stays spent, card cbeeba61)', async () => {
    const reserveSlot = vi.fn(() => true)
    const releaseSlot = vi.fn(() => true)
    const recordDetail = vi.fn<(hivasId: string, cardId: string, detail: { outcome: string }) => boolean>(() => true)
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'quota', httpStatus: 429 }))
    await decideGeminiOrder([card({ labels: ['gemini-ok'] })], 'key', callGemini, reserveSlot, releaseSlot, recordDetail)
    expect(releaseSlot).not.toHaveBeenCalled()
    expect(recordDetail).toHaveBeenCalledTimes(1)
    expect(recordDetail.mock.calls[0]![2].outcome).toBe('error')
  })
})

describe('runGeminiOrchestratorSweep (conditions 1+4+7: kill switch, route gate, never closes a card)', () => {
  it('kill switch OFF (no file): no Gemini call, no queue write', async () => {
    killSwitchJson = null
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    const loadCards = vi.fn(() => [card()])
    await runGeminiOrchestratorSweep(loadCards)
    expect(loadCards).not.toHaveBeenCalled()
    expect(writtenQueue).toBeNull()
  })

  it('kill switch ON but route is claude: no action', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    const loadCards = vi.fn(() => [card()])
    await runGeminiOrchestratorSweep(loadCards)
    expect(loadCards).not.toHaveBeenCalled()
    expect(writtenQueue).toBeNull()
  })

  it('kill switch ON + route gemini + a valid decision: writes the queue file, never a kanban call', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["only1"]' }))
    await runGeminiOrchestratorSweep(loadCards, callGemini, () => true)
    expect(writtenQueue).toMatchObject({ order: ['only1'] })
  })

  it('kill switch ON + route gemini + Gemini fails: fail-closed, nothing written', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: false, reason: 'quota' }))
    await runGeminiOrchestratorSweep(loadCards, callGemini, () => true)
    expect(writtenQueue).toBeNull()
  })
})

describe('isRestFallbackEnabled (card b768770a)', () => {
  it('missing file -> false (agy is default)', () => {
    restFallbackPresent = false
    expect(isRestFallbackEnabled()).toBe(false)
  })
  it('file present -> true (REST path)', () => {
    restFallbackPresent = true
    expect(isRestFallbackEnabled()).toBe(true)
  })
})

describe('callGeminiViaAgy (card b768770a)', () => {
  it('agy exits 0 with output: returns ok:true with that text', async () => {
    forcedSpawnResult = { status: 0, stdout: '["a","b"]\n' }
    const result = await callGeminiViaAgy('order these', 'a1b2c3d4')
    expect(result).toEqual({ ok: true, text: '["a","b"]' })
  })
  it('agy exits 5 (quota): returns ok:false reason:quota', async () => {
    forcedSpawnResult = { status: 5, stdout: '' }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result).toEqual({ ok: false, reason: 'quota' })
  })
  it('agy exits 4 (timeout): returns ok:false reason:network', async () => {
    forcedSpawnResult = { status: 4, stdout: '' }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result).toEqual({ ok: false, reason: 'network' })
  })
  it('agy exits 3 (gate/category refusal): returns ok:false reason:blocked', async () => {
    forcedSpawnResult = { status: 3, stdout: '' }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result).toEqual({ ok: false, reason: 'blocked' })
  })
  // Card 5a12a502 (fix4): MikroB's natural tick 2026-12-09 10:52:24 found a real exit 2
  // (seged-hivo.py's own argparse rejecting --hivo mikrob) mislabelled reason='network' by the
  // old catch-all. Exit 2 now gets its own reason and its own diagnostic (stderr TAIL, since the
  // argparse "error:" line sits past the first-400-chars window the fix3 catch-all logs).
  describe('exit 2: CLI usage error, never network (fix4)', () => {
    let errSpy: ReturnType<typeof vi.spyOn>
    beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
    afterEach(() => { errSpy.mockRestore() })

    it('agy exits 2 (bad CLI usage): returns ok:false reason:cli_usage, never network', async () => {
      forcedSpawnResult = { status: 2, stdout: '', stderr: 'usage: seged-hivo.py ...\nerror: bad arg' }
      const result = await callGeminiViaAgy('order', 'a1b2c3d4')
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('cli_usage')
      expect(result.reason).not.toBe('network')
    })

    it('logs the TAIL of stderr, so an argparse error line past 400 chars is still visible', async () => {
      // Mirrors the real shape MikroB's tick hit: a long usage banner (> 400 chars) followed by
      // the one line that actually names the bad argument.
      const usageBanner = 'usage: seged-hivo.py '.padEnd(450, 'x')
      const errorLine = "seged-hivo.py: error: --hivo 'mikrob' is not an agent folder under /agents: "
      forcedSpawnResult = { status: 2, stdout: '', stderr: `${usageBanner}\n${errorLine}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).toContain(errorLine)
    })

    it('redacts the stderr tail before logging (same safe order as the fix3 catch-all)', async () => {
      const fakeToken = 'f'.repeat(40)
      const padding = 'x'.repeat(380)
      forcedSpawnResult = { status: 2, stdout: '', stderr: `${padding} Bearer ${fakeToken}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeToken)
    })
  })
  it('agy times out (status null, has a pid): kills the whole process group, not just bash', async () => {
    // WhiteHat M1 (b768770a comment 27860): spawnSync's built-in timeout only signals the bash pid;
    // detached:true makes it the leader of its own group, so a null status with a pid must trigger
    // an explicit negative-pid kill to take the orphaned python grandchild down too.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    forcedSpawnResult = { status: null, stdout: '', pid: 54321 }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result.ok).toBe(false)
    expect(killSpy).toHaveBeenCalledWith(-54321, 'SIGKILL')
    killSpy.mockRestore()
  })
  it('agy exits 1 (generic failure): returns ok:false reason:network', async () => {
    forcedSpawnResult = { status: 1, stdout: '' }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result.ok).toBe(false)
  })
  // Card 5a12a502 (fix3, diagnostic-only): MikroB's live check hit an unrecognised exit code
  // mapped to reason='network' with no stderr/stdout anywhere persistent. callGeminiViaAgy now
  // surfaces the actual status/signal and the first 400 characters of stderr/stdout via
  // console.error on exactly this catch-all path (never for the already-understood 0/3/4/5
  // codes), redacted (redactKey composed with the fleet logger's redactLogMessage) then cut.
  describe('unrecognised-exit diagnostic logging (fix3)', () => {
    let errSpy: ReturnType<typeof vi.spyOn>
    beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
    afterEach(() => { errSpy.mockRestore() })

    it('logs status, stderr and stdout for an unrecognised exit code', async () => {
      forcedSpawnResult = { status: 1, stdout: 'partial out', stderr: 'boom: something failed' }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).toMatch(/status=1/)
      expect(logged).toContain('boom: something failed')
      expect(logged).toContain('partial out')
    })

    it('redacts an API-key-shaped token in the logged stderr', async () => {
      // A placeholder that matches redactKey's AIza-prefixed detection regex by shape (prefix +
      // 20+ chars from its charset) without being a real-looking credential -- a repeated-char
      // string trips the shape check but not a real secret-material scanner.
      const fakeKeyShape = 'AIza' + 'A'.repeat(24)
      forcedSpawnResult = { status: 1, stdout: '', stderr: `auth failed for ${fakeKeyShape}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeKeyShape)
      expect(logged).toContain('REDACTED')
    })

    // cybered CYBERED GO 44036 F-1: redactKey alone only scrubs the Gemini AIza/AQ-dot key
    // shapes -- compose it with the fleet logger's redactLogMessage (logger.ts) to also catch
    // Bearer tokens, sk-ant keys and ghp_ GitHub tokens, and name=value secrets (password= etc).
    // Pin 4 of F-1's rows (AKIA / PGPASSWORD= / user:password / a key preceded by a word
    // character stay a known, documented gap -- not closed by this composition).
    it('redacts a Bearer <hex-token> in the logged stderr (F-1 row 1)', async () => {
      const fakeToken = 'f'.repeat(40)
      forcedSpawnResult = { status: 1, stdout: '', stderr: `auth header: Bearer ${fakeToken}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeToken)
      expect(logged).toContain('Bearer [REDACTED]')
    })

    it('redacts a Bearer sk-ant-... token in the logged stderr (F-1 row 2)', async () => {
      const fakeToken = 'sk-ant-' + 'A'.repeat(20)
      forcedSpawnResult = { status: 1, stdout: '', stderr: `auth header: Bearer ${fakeToken}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeToken)
      expect(logged).toContain('REDACTED')
    })

    it('redacts a ghp_ GitHub token in the logged stdout (F-1 row 3)', async () => {
      const fakeToken = 'ghp_' + 'A'.repeat(20)
      forcedSpawnResult = { status: 1, stdout: `remote said: ${fakeToken}`, stderr: '' }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeToken)
      expect(logged).toContain('REDACTED')
    })

    it('redacts a password=value name/value pair in the logged stderr (F-1 row 4)', async () => {
      const fakeValue = 'sUp3rSecr3tV4lue'
      forcedSpawnResult = { status: 1, stdout: '', stderr: `login failed: password=${fakeValue}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      expect(logged).not.toContain(fakeValue)
      expect(logged).toContain('password=[REDACTED]')
    })

    it('pins the 400-character bound on the logged stderr', async () => {
      const longText = 'z'.repeat(1000)
      forcedSpawnResult = { status: 1, stdout: '', stderr: longText }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      const match = logged.match(/stderr first 400 chars: "(z+)"/)
      expect(match?.[1]).toHaveLength(400)
    })

    // cybered O3: redact-then-cut is the safe order. A straddling token (390 filler chars, then a
    // 40-char Bearer token spanning positions 390-430) proves it: cutting at 400 FIRST would leave
    // only the first 3 letters of the token (too short to match the Bearer regex), so a cut-first
    // mutant leaks "fff" unredacted in the output. Redacting the FULL string first removes the
    // whole token before the cut ever happens.
    it('pins redact-then-cut order: a cut-first mutant would leak a token fragment (F-3)', async () => {
      // Needs a non-word char right before 'Bearer' (the regex is \b-anchored) -- 'x '
      // repeated keeps the same 390-char length while still giving that boundary.
      const prefix = 'x '.repeat(195)
      const fakeToken = 'f'.repeat(40)
      forcedSpawnResult = { status: 1, stdout: '', stderr: `${prefix}Bearer ${fakeToken}` }
      await callGeminiViaAgy('order', 'a1b2c3d4')
      const logged = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
      // The redaction replaced the 40-char token before the cut ever ran, so the 400-char window
      // lands mid-way through the (much shorter) "[REDACTED]" marker -- never on raw token chars.
      expect(logged).not.toMatch(/f{3,}/)
      expect(logged).toContain('[RE')
    })

    it('does NOT log for the already-understood exit codes 0/3/4/5', async () => {
      for (const status of [0, 3, 4, 5]) {
        errSpy.mockClear()
        forcedSpawnResult = { status, stdout: status === 0 ? 'ok text' : '' }
        await callGeminiViaAgy('order', 'a1b2c3d4')
        expect(errSpy).not.toHaveBeenCalled()
      }
    })
  })
  it('agy exits null (crashed/killed): returns ok:false', async () => {
    forcedSpawnResult = { status: null, stdout: '' }
    const result = await callGeminiViaAgy('order', 'a1b2c3d4')
    expect(result.ok).toBe(false)
  })
  it('passes --kategoria safe and --kartya args to gemini-agy-call.sh', async () => {
    forcedSpawnResult = { status: 0, stdout: 'ok' }
    await callGeminiViaAgy('prompt text', 'deadbeef')
    const { spawnSync } = await import('node:child_process')
    const lastCall = vi.mocked(spawnSync).mock.calls.at(-1)
    const argv = lastCall?.[1] as string[]
    expect(argv).toContain('--kategoria')
    expect(argv[argv.indexOf('--kategoria') + 1]).toBe('safe')
    expect(argv).toContain('--kartya')
    expect(argv[argv.indexOf('--kartya') + 1]).toBe('deadbeef')
  })
  // Real-round regression (card b768770a, QA2 27856 Kesz-ha #2): a live call with
  // --feladattipus 'ordering' failed with exit 2 before reaching Gemini at all --
  // scripts/seged-hivo.py's --feladattipus is a closed enum that never included 'ordering'.
  // No mocked-spawnSync test could have caught this (the mock does not validate argv against
  // the real script), so this pins the corrected value against regressing back to a word that
  // merely reads as plausible English.
  it('--feladattipus is a valid scripts/seged-hivo.py task type, not an invented value', async () => {
    forcedSpawnResult = { status: 0, stdout: 'ok' }
    await callGeminiViaAgy('prompt text', 'deadbeef')
    const { spawnSync } = await import('node:child_process')
    const lastCall = vi.mocked(spawnSync).mock.calls.at(-1)
    const argv = lastCall?.[1] as string[]
    const validTaskTypes = ['kod', 'kod-atnezes', 'szoveg', 'kep', 'weboldal', 'kutatas', 'adat', 'egyeb']
    expect(argv).toContain('--feladattipus')
    expect(validTaskTypes).toContain(argv[argv.indexOf('--feladattipus') + 1])
  })
})

describe('runGeminiOrchestratorSweep agy routing (card b768770a)', () => {
  it('REST fallback absent: injected callGemini is used as-is (no agy override for test mocks)', async () => {
    // When a callGemini mock is injected, the sweep uses it directly regardless of REST toggle.
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    restFallbackPresent = false
    const loadCards = vi.fn(() => [card({ id: 'x1', labels: ['gemini-ok'] })])
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["x1"]' }))
    await runGeminiOrchestratorSweep(loadCards, callGemini, () => true)
    expect(callGemini).toHaveBeenCalled()
    expect(writtenQueue).toMatchObject({ order: ['x1'] })
  })

  it('REST fallback present: injected callGemini is still used (REST toggle only affects default geminiGenerate)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    restFallbackPresent = true
    const loadCards = vi.fn(() => [card({ id: 'x2', labels: ['gemini-ok'] })])
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["x2"]' }))
    await runGeminiOrchestratorSweep(loadCards, callGemini, () => true)
    expect(callGemini).toHaveBeenCalled()
    expect(writtenQueue).toMatchObject({ order: ['x2'] })
  })
})

// QA2 FAIL (comment 27856, card b768770a): the two tests above both inject a callGemini mock,
// so callGemini === geminiGenerate is false and the agy-routing branch at lines 325-337 is never
// entered -- the branch had zero coverage despite "agy routing" in the describe name. These tests
// call runGeminiOrchestratorSweep with NO callGemini argument (the real default, geminiGenerate),
// so the branch's own equality check sees the real function and actually picks callGeminiViaAgy.
// Verified at the spawnSync boundary (which script got invoked), not at the mock-callGemini
// boundary, because that boundary is exactly what was never exercised before.
// Card 0291283d (Peti Telegram 14354): Ghost's ranking call moves to the LOCAL model, off the
// Gemini budget entirely -- replaces the retired agy/REST routing coverage above (callGeminiViaAgy
// itself is kept, unused by this sweep, in case a future caller wants a direct agy path again).
describe('runGeminiOrchestratorSweep default route uses the local LLM, never Gemini (card 0291283d)', () => {
  it('no callGemini override + an eligible card: local-llm.sh is called with the pinned model, never gemini-agy-call.sh, and its output becomes the queue', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    forcedLocalLlmResult = '["only1"]\n'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled in test -- Gemini must never be reached'))
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])

    // No callGemini arg -- the real default (callLocalLlmForGhost).
    await runGeminiOrchestratorSweep(loadCards)

    expect(fetchSpy, '0 Gemini calls (card 0291283d Kesz-ha #1)').not.toHaveBeenCalled()
    const { execFileSync, spawnSync } = await import('node:child_process')
    const localCall = vi.mocked(execFileSync).mock.calls.find((c) => String(c[0]).includes('local-llm.sh'))
    expect(localCall, 'local-llm.sh should have been called').toBeDefined()
    const argv = localCall![1] as string[]
    expect(argv[argv.indexOf('--model') + 1]).toBe(GHOST_LOCAL_MODEL)
    const agyCall = vi.mocked(spawnSync).mock.calls.find((c) =>
      (c[1] as string[] | undefined)?.some((a) => String(a).includes('gemini-agy-call.sh')),
    )
    expect(agyCall, 'gemini-agy-call.sh must NOT be called from this sweep any more').toBeUndefined()
    expect(writtenQueue).toMatchObject({ order: ['only1'] })
  })

  it('local-llm.sh exits 6 (GPU lock busy): fail-closed, nothing written, Gemini never called', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    forcedLocalLlmResult = { status: 6 }
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled in test -- Gemini must never be reached'))
    const loadCards = vi.fn(() => [card({ id: 'only2', labels: ['gemini-ok'] })])

    await runGeminiOrchestratorSweep(loadCards)

    expect(writtenQueue).toBeNull()
  })

  it('records the local call into llm_ledger with provider=local, never into seged-hivo-naplo.jsonl (the Gemini-budget log)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'gemini' })
    forcedLocalLlmResult = '["only3"]\n'
    const loadCards = vi.fn(() => [card({ id: 'only3', labels: ['gemini-ok'] })])

    await runGeminiOrchestratorSweep(loadCards)

    const { spawnSync } = await import('node:child_process')
    const ledgerCall = vi.mocked(spawnSync).mock.calls.find((c) =>
      (c[1] as string[] | undefined)?.some((a) => String(a).includes('llm-ledger-append.py')),
    )
    expect(ledgerCall, 'llm-ledger-append.py should have been called').toBeDefined()
    const argv = ledgerCall![1] as string[]
    expect(argv[argv.indexOf('--provider') + 1]).toBe('local')
    expect(argv[argv.indexOf('--model') + 1]).toBe(GHOST_LOCAL_MODEL)
    // seged-hivo.py (the Gemini hourly/daily budget writer, seged-hivo-naplo.jsonl) must never
    // be invoked for a local call -- that log's 'agy-ghost' tag means "spent a Gemini slot".
    const segedHivoCall = vi.mocked(spawnSync).mock.calls.find((c) =>
      (c[1] as string[] | undefined)?.some((a) => String(a).includes('seged-hivo.py')),
    )
    expect(segedHivoCall, 'scripts/seged-hivo.py must NOT be called for a local Ghost call').toBeUndefined()
  })
})

// Card 5a12a502 (Peti 15453): the daytime tick (store/gemini-day-draft-tick.sh) must call REAL
// Gemini even while route=claude -- Claude being healthy is the normal daytime state, not an
// outage, unlike the quota-bridge Ghost runner this sweep otherwise serves. The quota-bridge path
// (invocationMode='quota-bridge', the default) keeps exactly its current behaviour: route-gated,
// local model by default (card 0291283d, untouched by this card).
describe('runGeminiOrchestratorSweep invocationMode (card 5a12a502, daytime vs quota-bridge)', () => {
  it('quota-bridge mode (the default) + route=claude: still no-op, same as before this card', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    const loadCards = vi.fn(() => [card()])
    await runGeminiOrchestratorSweep(loadCards, undefined, undefined, undefined, 'quota-bridge')
    expect(loadCards).not.toHaveBeenCalled()
    expect(writtenQueue).toBeNull()
  })

  it('daytime mode + route=claude + a mocked client: runs anyway and reserves a budget slot (Kesz-ha #1)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["only1"]' }))
    const reserveSlot = vi.fn(() => true)
    await runGeminiOrchestratorSweep(loadCards, callGemini, reserveSlot, () => true, 'daytime')
    expect(callGemini, 'Gemini call must happen even though route=claude').toHaveBeenCalledTimes(1)
    expect(reserveSlot, 'a budget slot must be reserved').toHaveBeenCalled()
    expect(writtenQueue).toMatchObject({ order: ['only1'] })
  })

  it('daytime mode + route=claude + budget exhausted (6th call): fail-closed, no queue write (Kesz-ha #2)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    let callsGranted = 0
    const reserveSlot = vi.fn(() => {
      callsGranted += 1
      return callsGranted <= 5
    })
    const callGemini = vi.fn(async (): Promise<GeminiResult> => ({ ok: true, text: '["only1"]' }))
    for (let i = 1; i <= 5; i++) {
      writtenQueue = null
      const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])
      await runGeminiOrchestratorSweep(loadCards, callGemini, reserveSlot, () => true, 'daytime')
      expect(writtenQueue, `call ${i} should be granted`).toMatchObject({ order: ['only1'] })
    }
    writtenQueue = null
    const loadCards6 = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])
    await runGeminiOrchestratorSweep(loadCards6, callGemini, reserveSlot, () => true, 'daytime')
    expect(writtenQueue, 'the 6th call must be refused by the existing hourly budget').toBeNull()
    expect(callGemini).toHaveBeenCalledTimes(5)
  })

  it('daytime mode, no override at all: picks the real agy path, never the local model (default-wiring)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    forcedSpawnResult = { status: 42, stdout: '' } // --check-blocked: allowed
    forcedAgySpawnResult = { status: 0, stdout: '["only1"]\n' }
    forcedBudgetSpawnResult = { status: 0, stdout: 'OK' }
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])

    await runGeminiOrchestratorSweep(loadCards, undefined, undefined, undefined, 'daytime')

    const { spawnSync, execFileSync } = await import('node:child_process')
    const agyCall = vi.mocked(spawnSync).mock.calls.find((c) =>
      (c[1] as string[] | undefined)?.some((a) => String(a).includes('gemini-agy-call.sh')),
    )
    expect(agyCall, 'gemini-agy-call.sh (real Gemini) should have been called').toBeDefined()
    const localCall = vi.mocked(execFileSync).mock.calls.find((c) => String(c[0]).includes('local-llm.sh'))
    expect(localCall, 'local-llm.sh must NOT be called in daytime mode').toBeUndefined()
    expect(writtenQueue).toMatchObject({ order: ['only1'] })
  })

  // Regression (MikroB Kesz-ha #3 live check, comment 43955): the first real daytime tick after
  // landing got "fail-closed, no action (reason=blocked)" with the agy wrapper exiting 3 in 9ms --
  // before any network call. Root cause: --kartya was wired to ORDERING_BUDGET_CARD_ID ('n/a
  // (ordering-sweep)'), the budget-ledger's own synthetic key, which gemini-agy-call.sh's
  // 8-hex-char --kartya validation (N3, card 09117e0a) rejects fail-closed before it ever reaches
  // the category check or the network. The pre-local-LLM-move code (commit 2efbf1f2c) used a real
  // eligible card's own id for this; this test pins that it still does.
  it('daytime mode passes a real eligible card id as --kartya, never the budget-ledger sentinel (regression, comment 43955)', async () => {
    killSwitchJson = JSON.stringify({ enabled: true })
    fallbackStateJson = JSON.stringify({ route: 'claude' })
    forcedSpawnResult = { status: 42, stdout: '' } // --check-blocked: allowed
    forcedAgySpawnResult = { status: 0, stdout: '["only1"]\n' }
    forcedBudgetSpawnResult = { status: 0, stdout: 'OK' }
    const loadCards = vi.fn(() => [card({ id: 'only1', labels: ['gemini-ok'] })])

    await runGeminiOrchestratorSweep(loadCards, undefined, undefined, undefined, 'daytime')

    const { spawnSync } = await import('node:child_process')
    const agyCall = vi.mocked(spawnSync).mock.calls.find((c) =>
      (c[1] as string[] | undefined)?.some((a) => String(a).includes('gemini-agy-call.sh')),
    )
    expect(agyCall, 'gemini-agy-call.sh should have been called').toBeDefined()
    const argv = (agyCall![1] as string[])
    const kartyaIdx = argv.indexOf('--kartya')
    expect(kartyaIdx, '--kartya flag must be present').toBeGreaterThanOrEqual(0)
    expect(
      argv[kartyaIdx + 1],
      '--kartya must be a real eligible card id (8-hex-char in production), not the budget-ledger sentinel string',
    ).toBe('only1')
  })
})
