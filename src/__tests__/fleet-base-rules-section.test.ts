// The fleet base rules block a package-installed agent's CLAUDE.md carries (card a7af3fe5, subtask 1,
// split from 1a1bb34f). renderFleetBaseRules/fleetBaseRulesBlock must render OUR OWN root CLAUDE.md
// "Ami mindig érvényes" core, not upstream's own deployment-specific rule text -- a package-installed
// agent must not get weaker rules than a locally created one.
import { describe, it, expect } from 'vitest'
import { renderFleetBaseRules, fleetBaseRulesBlock, FLEET_BASE_RULES_BEGIN, FLEET_BASE_RULES_END } from '../web/agent-scaffold.js'

const PROTOCOL_TOKENS = [
  'QA PASS', 'QA FAIL', 'CYBERSEC GO', 'CYBERSEC NO-GO', 'CYBERED GO', 'CYBERED NO-GO',
  'Gate-SHA:', 'Fix-Direction:', 'Pair-FE:', 'Pair-BE:', 'BLOKKOLT-', 'ELUTASÍTVA', 'Kész, ha:', 'allowFrom',
]

describe('renderFleetBaseRules', () => {
  it('carries every root CLAUDE.md protocol token', () => {
    const out = renderFleetBaseRules({ agentName: 'pkg', lang: 'hu', helper: false, tokenPath: '/tmp/x/.dashboard-token', driveFolder: '' })
    for (const tok of PROTOCOL_TOKENS) expect(out).toContain(tok)
  })

  it('carries an approval-line (jóváhagyási vonal) reference', () => {
    const out = renderFleetBaseRules({ agentName: 'pkg', lang: 'hu', helper: false, tokenPath: '/tmp/x/.dashboard-token', driveFolder: '' })
    expect(out).toContain('jóváhagyás')
  })

  it('substitutes AGENT_NAME with the agent\'s own name, no placeholder left', () => {
    const out = renderFleetBaseRules({ agentName: 'pkg', lang: 'hu', helper: false, tokenPath: '/tmp/x/.dashboard-token', driveFolder: '' })
    expect(out).not.toContain('AGENT_NAME')
    expect(out).toContain('pkg')
  })

  it('carries the current token path (non-helper form)', () => {
    const out = renderFleetBaseRules({ agentName: 'pkg', lang: 'hu', helper: false, tokenPath: '/tmp/x/.dashboard-token', driveFolder: '' })
    expect(out).toContain('/tmp/x/.dashboard-token')
  })

  it('does not reference upstream\'s own Drive/email-approval rule text when not configured for it', () => {
    const out = renderFleetBaseRules({ agentName: 'pkg', lang: 'hu', helper: false, tokenPath: '/tmp/x/.dashboard-token', driveFolder: '' })
    expect(out).not.toContain('Saját ("My Drive") meghajtóra')
  })
})

describe('fleetBaseRulesBlock', () => {
  it('wraps the rendered body in the marker comments', () => {
    const block = fleetBaseRulesBlock('pkg', '')
    expect(block.startsWith(FLEET_BASE_RULES_BEGIN + '\n')).toBe(true)
    expect(block.endsWith('\n' + FLEET_BASE_RULES_END)).toBe(true)
    expect(block).not.toContain('AGENT_NAME')
  })
})
