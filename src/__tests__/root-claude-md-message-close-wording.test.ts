// CYBERSEC GO 43348 F-1 (card 294be61b), carried into card 1f655009 (MikroB msg_id:29221,
// comment 43349): the root CLAUDE.md's hand-maintained "Üzenet lezárása" block (main agent,
// MAIN_AGENT_ID is exempt from ensureMessageCloseSection by design -- WhiteHat NO-GO B1, card
// 8a3a1e84, see agent-scaffold-main-claude-md-zero-diff.test.ts) had drifted from the sub-agent
// wording that buildMessageCloseBody() already produces correctly: it claimed
// "`--result-stdin` (pipe-olva) nem fut le soha" with no qualifier, when a double-quoted
// echo/printf piped into it still expands backticks/$(...) in the CALLER's shell before the
// wrapper ever runs. Only a single-quoted heredoc (`<<'EOF'`) is actually safe.
//
// This reads the LIVE root CLAUDE.md text directly (not a generator call -- the main agent's
// copy is intentionally hand-maintained, so the only backstop against drift is a content guard
// over the real file), mirroring the same assertions message-close-section.test.ts already
// pins for buildMessageCloseBody's sub-agent output.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from './helpers/repo-location.js'

const claudeMd = readFileSync(join(REPO_ROOT, 'CLAUDE.md'), 'utf-8')

function messageCloseBlock(source: string): string {
  const begin = '<!-- BEGIN GENERATED: message-close (auto-generated, do not edit by hand) -->'
  const end = '<!-- END GENERATED: message-close -->'
  const start = source.indexOf(begin)
  expect(start, 'message-close block not found in root CLAUDE.md').toBeGreaterThan(-1)
  const stop = source.indexOf(end, start)
  expect(stop, 'message-close block has no END marker in root CLAUDE.md').toBeGreaterThan(-1)
  return source.slice(start, stop)
}

describe('root CLAUDE.md message-close wording matches the already-fixed sub-agent wording (43349 carry-in)', () => {
  const block = messageCloseBlock(claudeMd)

  it('never claims --result-stdin runs "soha" (never) without the heredoc qualifier', () => {
    expect(block).not.toMatch(/result-stdin[\s\S]{0,40}nem fut le soha/)
  })

  it('states the actual safe form: single-quoted heredoc, double-quoted echo/printf still expands', () => {
    expect(block).toMatch(/heredoc/)
    expect(block.toLowerCase()).toContain('echo')
    expect(block.toLowerCase()).toContain('backtick')
    expect(block).toContain('--result-file')
    expect(block).toContain('--result-stdin')
  })

  it('still never teaches a double-quoted --result on the command line', () => {
    const codeBlock = block.match(/```bash\n([\s\S]*?)```/)?.[1] ?? ''
    expect(codeBlock.length).toBeGreaterThan(0)
    expect(codeBlock).not.toMatch(/--result\s+"/)
  })
})
