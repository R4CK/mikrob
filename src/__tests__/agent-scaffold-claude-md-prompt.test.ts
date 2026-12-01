// Regression test for the 2026-06-01 Pap Csaba / Tanfield install incident.
//
// The "Új ismeretlen sender első üzenete (ARANYSZABÁLY)" block inside
// generateClaudeMd() prompt previously hardcoded "Marveennek" / "to":"marveen",
// even though the prompt itself is parameterised by MAIN_AGENT_ID and BOT_NAME
// elsewhere. A non-marveen-named installation (e.g. Csaba's bot named "Tanfield")
// generated CLAUDE.md files for sub-agents that told them to ping a non-existent
// 'marveen' on first-stranger-message - so the sub-agent froze waiting for an
// approval from no-one.
//
// This test reads agent-scaffold.ts as source and asserts that the prompt body
// uses the BOT_NAME / MAIN_AGENT_ID template variables. We do not invoke the LLM -
// the regression is in the prompt string, which is what we need to lock down.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCAFFOLD_PATH = join(__dirname, '..', 'web', 'agent-scaffold.ts')

describe('generateClaudeMd: stranger-sender ARANYSZABÁLY block is bot-name agnostic', () => {
  const src = readFileSync(SCAFFOLD_PATH, 'utf-8')

  // Locate the prompt body that becomes the CLAUDE.md (the section we care
  // about lives inside the `generateClaudeMd` template string).
  const promptStart = src.indexOf('export async function generateClaudeMd')
  expect(promptStart, 'generateClaudeMd entry not found').toBeGreaterThan(0)
  const promptEnd = src.indexOf('export async function generateSoulMd')
  expect(promptEnd, 'generateSoulMd terminator not found').toBeGreaterThan(promptStart)
  const promptBody = src.slice(promptStart, promptEnd)

  // Find the stranger-sender block specifically; rest of the prompt may
  // legitimately mention Marveen as a proper noun in other contexts.
  const blockStart = promptBody.indexOf('## Új ismeretlen sender első üzenete')
  expect(blockStart, 'ARANYSZABÁLY block not found').toBeGreaterThan(0)
  // The block runs to the next ## header (or end of prompt).
  const restAfterBlock = promptBody.slice(blockStart + 5)
  const nextHeader = restAfterBlock.indexOf('\n## ')
  const block = promptBody.slice(blockStart, blockStart + 5 + (nextHeader > 0 ? nextHeader : restAfterBlock.length))

  it('substitutes BOT_NAME for the display name (no literal "Marveennek")', () => {
    // The proper-noun cases ("Marveennek", "Marveen visszajelzi") were the
    // first bug surface. Block must not contain the literal display name.
    expect(block).not.toMatch(/\bMarveennek\b/)
    expect(block).not.toMatch(/\bMarveen visszajelzi\b/)
    // Must use the template variable instead.
    expect(block).toContain('${BOT_NAME}')
  })

  it('substitutes MAIN_AGENT_ID for the inter-agent routing target (no literal "to":"marveen")', () => {
    // The routing case was the second surface and the load-bearing one:
    // a literal "marveen" routing target made the sub-agent ping a
    // non-existent recipient on Csaba's box.
    expect(block).not.toMatch(/"to"\s*:\s*"marveen"/i)
    // Must use the template variable.
    expect(block).toContain('${MAIN_AGENT_ID}')
  })

  it('imports BOT_NAME from config so the substitution actually resolves', () => {
    // Cheap guard: a future refactor that removes the BOT_NAME symbol from
    // the import list would leave `${BOT_NAME}` as a TS reference error,
    // but the test surfaces it explicitly.
    expect(src).toMatch(/import\s*{[^}]*\bBOT_NAME\b[^}]*}\s*from\s*'\.\.\/config\.js'/)
  })
})

describe('deferred MCP tool hint (FLEETDEFER809)', () => {
  const SRC = readFileSync(SCAFFOLD_PATH, 'utf-8')
  // The load-bearing rule: a deferred tool's failed direct call must not be
  // read as absence. Without this section an agent whose scaffold predates
  // deferred loading reports "not available" while the tool sits in its own
  // deferred list (measured: HBCALMCP808, a full day of empty calendar rounds).
  it('the shared scaffold teaches select-then-keyword ToolSearch before claiming absence', () => {
    expect(SRC).toContain('deferred betöltése (FLEETDEFER809)')
    expect(SRC).toContain('select:<tool_nev>')
    // keyword fallback is part of the contract: server names differ per install
    expect(SRC).toMatch(/KULCSSZÓVAL/)
    // absence may only be claimed after the keyword search also failed
    expect(SRC).toMatch(/Csak akkor mondd ki a hiányt/)
  })
})

describe('generateClaudeMd: skill-location claim is not the false fleet-wide one (card 340585f6)', () => {
  // e060a794 E2/E3 measured that global ~/.claude/skills/ is NOT visible to any fleet agent
  // (only to MikroB, who has no agents/<name> config dir). The scaffold's own "Skill-ek helye"
  // section previously told every generated fleet-agent CLAUDE.md the opposite ("Globalis: ...
  // minden agens szamara elerheto") -- a false claim the agent would read as fact. The generated
  // text must now say skills live in the agent's own folder, not the global one.
  const src = readFileSync(SCAFFOLD_PATH, 'utf-8')
  const promptStart = src.indexOf('export async function generateClaudeMd')
  expect(promptStart, 'generateClaudeMd entry not found').toBeGreaterThan(0)
  const promptEnd = src.indexOf('export async function generateSoulMd')
  const promptBody = src.slice(promptStart, promptEnd)
  // The skill-location text now lives in buildSkillSection(), a shared helper
  // generateClaudeMd calls via `${buildSkillSection(...)}` rather than inlining it --
  // that function is DEFINED earlier in the file, so it falls outside the promptStart..
  // promptEnd slice above even though its output IS part of the generated prompt. Pin
  // the operation (what text actually reaches the model), not which slice of source
  // happens to hold it: fold its definition in for these two checks.
  const skillSectionStart = src.indexOf('export function buildSkillSection')
  expect(skillSectionStart, 'buildSkillSection entry not found').toBeGreaterThan(0)
  const skillSectionEnd = src.indexOf('\n}', skillSectionStart)
  const promptAndSkillSection = promptBody + src.slice(skillSectionStart, skillSectionEnd)

  it('does not claim the global skills dir is available to every agent', () => {
    expect(promptAndSkillSection).not.toMatch(/Glob[aá]lis:\s*~\/\.claude\/skills\/\s*\(minden [aá]g[eé]ns sz[aá]m[aá]ra el[eé]rhet[oő]\)/)
  })

  it('states the agent-local skills folder as the actual location', () => {
    expect(promptAndSkillSection).toContain('agents/AGENT_NAME/.claude/skills')
  })
})
