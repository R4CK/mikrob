// CURLQUOTE910: the generator must not hand agents a curl form whose payload the
// shell expands. In a double-quoted `-d "{...}"` the shell runs backticks and
// $(...) INSIDE the payload and substitutes the output, so a report that quotes a
// filename, a hash, or -- worse -- a stranger's message text executes it, and the
// POST still returns 200. Nothing marks the loss on either end, which is why the
// shape is pinned by tests instead of by care: a reader copying the block cannot
// tell a working example from a hazardous one by looking at it.
//
// Two generated surfaces carry a curl example into every agent's CLAUDE.md:
//   1. buildAutonomyBody()  -- rewritten on EVERY agent start (ensureAutonomySection)
//   2. generateClaudeMd()   -- written once, at agent creation (stranger-sender rule)
// Both are asserted here: (1) functionally, on the file the generator writes, and
// (2) at source level, the established idiom for the LLM-calling generator.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-curlquote-test-'))

vi.mock('../config.js', () => ({
  // agent-scaffold imports settings-store (MCPOROKLES923), which derives a path from
  // STORE_DIR at import time. A never-created dir: nothing here reads the store.
  STORE_DIR: '/nonexistent/claudeclaw-test-store',
  PROJECT_ROOT: tmpRoot,
  OWNER_NAME: 'TestOwner',
  MAIN_AGENT_ID: 'agent-a',
  BOT_NAME: 'agent-a',
  CHANNEL_PROVIDER: 'telegram',
  WEB_PORT: 3420,
  OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '',
  AGENT_API_ORIGIN: '',
  APP_TZ: 'Europe/Budapest',
}))

vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => ['agent-a', 'agent-b'],
  readAgentCapabilities: () => [],
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
}))

const { ensureAutonomySection } = await import('../web/agent-scaffold.js')

const MARKER_BEGIN = '<!-- BEGIN GENERATED: autonomy-wiring (auto-generated, do not edit by hand) -->'
const MARKER_END = '<!-- END GENERATED: autonomy-wiring -->'

// A payload the shell expands: -d / --data followed by a double quote.
const SHELL_EXPANDING_PAYLOAD = /(?:^|\s)(?:-d|--data|--data-raw)\s+"/

// VOICETOKENLEAK1101 PR-A1: an agent gets the helper recipes unless its settings deny scripts/marveen-api.sh; the curl
// examples this file guards are that fallback, so by default the agent's settings deny the helper here.
function writtenAutonomyBlock(agentName: string, denyHelper = true): string {
  const dir = join(tmpRoot, 'agents', agentName)
  mkdirSync(join(dir, '.claude'), { recursive: true })
  writeFileSync(join(dir, 'CLAUDE.md'), `# ${agentName}\n`, 'utf-8')
  if (denyHelper) writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(bash:*)'] } }), 'utf-8')
  ensureAutonomySection(agentName)
  const file = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8')
  const from = file.indexOf(MARKER_BEGIN)
  const to = file.indexOf(MARKER_END)
  expect(from, 'autonomy block not written').toBeGreaterThanOrEqual(0)
  expect(to, 'autonomy end marker not written').toBeGreaterThan(from)
  return file.slice(from, to)
}

describe('generated autonomy block, the helper recipes (the default, VOICETOKENLEAK1101 PR-A1)', () => {
  it('no token, no curl: level 1 and level 2 go through the helper, the text from a file in the agent dir', () => {
    const block = writtenAutonomyBlock('helper-agent', false)
    for (const s of ['$(cat', '.dashboard-token', 'Authorization']) expect(block, s).not.toContain(s)
    expect(block).not.toMatch(/\bcurl\b/)
    const own = join(tmpRoot, 'agents', 'helper-agent')
    expect(block).toContain(`marveen-api.sh message helper-agent agent-a ${join(own, 'api-uzenet.txt')}`)
    expect(block).toContain(`marveen-api.sh approval-request helper-agent CATEGORY_KEY 3600 ${join(own, 'api-jovahagyas.txt')}`)
    expect(block).toContain('marveen-api.sh approval-consume <id> CATEGORY_KEY helper-agent')
    // the pointer to the strict-profile section is only for a strict agent
    expect(block).not.toContain('strict profilodban')
  })
})

describe('generated autonomy block, the curl fallback: no shell-expanding curl payload', () => {
  it('the measure is not vacuous -- the written block really carries curl examples', () => {
    const block = writtenAutonomyBlock('meter-check-agent')
    // FORK ADAPTATION (B-wave, card 42938a74): this fork's generated examples read the token from
    // STDIN (`printf 'Authorization: Bearer %s\\n' "$(cat <token>)" | curl -s -H @- ...`) so the
    // token never reaches the command line, where /proc/<pid>/cmdline would expose it to any local
    // process. The line therefore STARTS with `printf`, not with `curl`.
    const curlLines = block.split('\n').filter((l) => /(^|\|\s*)curl\s/.test(l.trimStart()))
    expect(curlLines.length).toBeGreaterThanOrEqual(2)
  })

  // Positive control: the level 2 approvals example has ALWAYS used a single-quoted
  // payload. It must pass the same measure today, before any fix -- a meter that
  // cannot see the correct form is blind to the broken one.
  it('positive control: the level 2 approvals example passes the measure', () => {
    const block = writtenAutonomyBlock('control-agent')
    const level2 = block.slice(block.indexOf('Level 2'))
    const approvals = level2.split('\n').find((l) => l.includes('/api/approvals') && l.includes('POST'))
    expect(approvals, '/api/approvals POST example not found').toBeTruthy()
    expect(approvals!).not.toMatch(SHELL_EXPANDING_PAYLOAD)
    expect(approvals!).toContain(`-d '`)
  })

  it('the level 1 inter-agent example does not use a double-quoted payload', () => {
    const block = writtenAutonomyBlock('level1-agent')
    const level1 = block.slice(block.indexOf('Level 1'), block.indexOf('Level 2'))
    expect(level1).toContain('/api/messages')
    expect(level1).not.toMatch(SHELL_EXPANDING_PAYLOAD)
  })

  it('no line of the whole generated block uses a double-quoted payload', () => {
    const block = writtenAutonomyBlock('whole-block-agent')
    const offenders = block.split('\n').filter((l) => SHELL_EXPANDING_PAYLOAD.test(l))
    expect(offenders, `shell-expanding payload in generated block:\n${offenders.join('\n')}`).toEqual([])
  })

  // FORK ADAPTATION (B-wave, card 42938a74). Upstream pins `--data-binary @- <<'JSON'` here. That
  // exact form is NOT reachable in this fork, and the reason is a second protection upstream does
  // not have: `-H @-` already occupies stdin so the token stays out of argv, and `--data-binary @-`
  // wants the same stdin. The two cannot both use it. So the fork keeps BOTH protections by a
  // different route -- token on stdin, payload SINGLE-QUOTED (the shell expands nothing inside
  // single quotes, which is the property the heredoc was bought for) -- and the warning directs a
  // payload that needs a variable to a file written by python3+json.dumps. Asserted as the two
  // properties rather than as upstream's spelling, so a regression in either still fails.
  it('the level 1 example keeps the payload inert AND the token out of argv', () => {
    const block = writtenAutonomyBlock('heredoc-agent')
    const level1 = block.slice(block.indexOf('Level 1'), block.indexOf('Level 2'))
    const send = level1.split('\n').find((l) => l.includes('/api/messages') && l.includes('curl'))
    expect(send, 'level 1 send example not found').toBeTruthy()
    expect(send!).toContain(`-d '`)
    expect(send!).not.toMatch(SHELL_EXPANDING_PAYLOAD)
    expect(send!).toContain('-H @-')
    expect(send!).not.toMatch(/-H\s+"Authorization/)
  })

  // Carried over from the earlier CURLQUOTE909 branch, which fixed the same two
  // lines and never shipped. Its level 1 assertion pinned a single-quoted payload,
  // which the heredoc supersedes -- but the two protections underneath it are
  // real and were not otherwise covered here.
  it('the level 1 payload names the agent itself, not a placeholder', () => {
    const block = writtenAutonomyBlock('named-agent')
    const level1 = block.slice(block.indexOf('Level 1'), block.indexOf('Level 2'))
    expect(level1).toContain('"from":"named-agent"')
    expect(level1).not.toContain('AGENT_NAME')
  })

  // RE-DECIDED (card 1535f7f9, Koteg 28 upstream sync, card 52114c2f follow-up): this block no
  // longer reads the token itself with `$(cat <token>)` -- it shells out to agent-auth-header.sh,
  // which prints the right header line itself (an agent's own device key when it has one, the
  // shared token otherwise) and is PIPED into `curl -H @-`, so the line still has a live command
  // substitution-equivalent read that a careless double-quote could just as easily break.
  it('the header still comes from a live per-agent lookup -- do not quote that away', () => {
    const block = writtenAutonomyBlock('token-agent')
    expect(block).toContain('agent-auth-header.sh')
    expect(block).toContain(' | curl ')
    expect(block).toContain('-H @-')
  })

  // The warning that ships with the fix recommends a heredoc. A heredoc whose
  // delimiter is NOT quoted expands exactly like a double-quoted string, so a
  // reader who needs one variable in the payload reaches for `<<JSON` and
  // reopens the hole the block just closed. A warning that tells half of this
  // is worse than none, because it is trusted.
  it('the warning names the unquoted heredoc as the same hazard', () => {
    const block = writtenAutonomyBlock('unquoted-warning-agent')
    expect(block).toContain('<<JSON')
  })

  it('the warning says how to build a payload that needs a variable', () => {
    const block = writtenAutonomyBlock('payload-build-agent')
    expect(block).toMatch(/json\.dumps|jq/)
    expect(block).toContain('--data-binary @')
  })
})

describe('generateClaudeMd source: no shell-expanding curl payload', () => {
  const src = readFileSync(join(process.cwd(), 'src/web/agent-scaffold.ts'), 'utf-8')
  const fnStart = src.indexOf('export async function generateClaudeMd')
  const fnEnd = src.indexOf('export async function generateSoulMd')

  it('the measure is not vacuous -- the generator body is found and carries curl examples', () => {
    expect(fnStart, 'generateClaudeMd not found').toBeGreaterThan(0)
    expect(fnEnd, 'generateSoulMd terminator not found').toBeGreaterThan(fnStart)
    expect(src.slice(fnStart, fnEnd)).toContain('curl -s -H @- -X POST')  // fork: token on stdin
  })

  // The stranger-sender ARANYSZABÁLY example interpolates a stranger's own words
  // into the payload. That is the one place a double-quoted payload is not a style
  // question: the stranger writes the command that runs.
  it('the stranger-sender example does not use a double-quoted payload', () => {
    const body = src.slice(fnStart, fnEnd)
    const offenders = body.split('\n').filter((l) => SHELL_EXPANDING_PAYLOAD.test(l))
    expect(offenders, `shell-expanding payload in generateClaudeMd:\n${offenders.join('\n')}`).toEqual([])
  })

  // FORK ADAPTATION (B-wave, card 42938a74), same reason as the level-1 case above: `-H @-` holds
  // stdin for the token, so `--data-binary @-` cannot also have it. Both protections are asserted
  // as properties instead -- inert payload AND token off the command line -- plus the warning that
  // an UNQUOTED heredoc is the same hazard, which is the half a reader is most likely to get wrong.
  it('the stranger-sender block keeps the payload inert AND the token out of argv', () => {
    const body = src.slice(fnStart, fnEnd)
    const blockStart = body.indexOf('## Új ismeretlen sender első üzenete')
    expect(blockStart, 'stranger-sender block not found').toBeGreaterThan(0)
    const rest = body.slice(blockStart + 5)
    const nextHeader = rest.indexOf('\n## ')
    const block = body.slice(blockStart, blockStart + 5 + (nextHeader > 0 ? nextHeader : rest.length))
    expect(block).toContain(`-d '`)
    expect(block).not.toMatch(SHELL_EXPANDING_PAYLOAD)
    expect(block).toContain('-H @-')
    expect(block).toContain('<<JSON')
  })

  // Widest of the source assertions, and the reason it is here: a third curl
  // example added anywhere else in this file would escape the two scoped checks
  // above. The earlier branch had this one; the scoped checks alone would not
  // have caught a new offender outside both blocks.
  it('no curl example anywhere in the scaffold uses a double-quoted payload', () => {
    const offenders = src.split('\n').filter((l) => l.includes('curl ') && SHELL_EXPANDING_PAYLOAD.test(l))
    expect(offenders, `shell-expanding payload in agent-scaffold.ts:\n${offenders.join('\n')}`).toEqual([])
  })
})
