// Card 94dc4236 (source: 7e202dbf REVIEW 27362 open item + Cybersec L3 comment 27415, RedHat F2
// in 27242; the live defect confirmed by federation-onboarding-isolation-guard.test.ts's header
// comment). ensureFederationClaudeMdSection() reconciles the git-tracked root CLAUDE.md with the
// LIVE federation config on every boot and every peers/enabled/routing-mode mutation. The
// committed file on the real production install carries the MARVEEN-FEDERATION block (federation
// enabled there) -- but any OTHER checkout (a disposable worktree, a fresh clone, this very
// per-card worktree) starts with federation disabled (no store/federation.json), so running the
// SAME committed file through the SAME function with a disabled config stripped the block, every
// time, re-dirtying the live checkout for a reason that has nothing to do with a deliberate
// enable/disable decision made IN that checkout.
//
// Fix follows the static-commit + MAIN no-op pattern of 7e202dbf (ensureFleetRosterSection /
// ensureThinChiefHandoffSection): when federation is disabled, the MAIN-agent root CLAUDE.md is
// left untouched -- trusted as committed, static text -- instead of having its block stripped at
// runtime. The ENABLED path (the function's one legitimate dynamic-write job for MAIN: reflecting
// live peers) is unchanged and not exercised by this file (see
// claude-md-federation-block-committed-idempotent.test.ts for that).
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { REPO_ROOT } from './helpers/repo-location.js'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-fed-disabled-no-strip-'))

vi.mock('../config.js', () => ({
  PROJECT_ROOT: tmpRoot,
  STORE_DIR: '/nonexistent/claudeclaw-test-store',
  OWNER_NAME: 'TestOwner',
  MAIN_AGENT_ID: 'mikrob',
  BOT_NAME: 'mikrob',
  CHANNEL_PROVIDER: 'telegram',
  WEB_PORT: 3420,
  OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '',
  AGENT_API_ORIGIN: '',
  APP_TZ: 'Europe/Budapest',
  USER_LANGUAGE: 'hu',
  ALLOWED_CHAT_ID: '',
}))

vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => [],
  readAgentCapabilities: () => [],
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
}))

vi.mock('../web/federation/local-catalog.js', () => ({
  catalogAgentNames: () => [],
}))

// Forces getFederationConfig() to the disabled state regardless of any real store/federation.json
// on this machine -- the whole point of this test is "disabled", not "whatever this box happens
// to have configured".
vi.mock('../web/federation/config.js', () => ({
  getFederationConfig: () => ({ enabled: false, systemId: '', routingMode: 'catalog-first', peers: [] }),
  DEFAULT_ROUTING_MODE: 'catalog-first',
}))

const { ensureFederationClaudeMdSection } = await import('../web/federation/onboarding.js')

describe('ensureFederationClaudeMdSection with federation disabled (card 94dc4236)', () => {
  it('leaves the MAIN root CLAUDE.md byte-identical to the committed file (no strip on disable)', () => {
    const original = readFileSync(join(REPO_ROOT, 'CLAUDE.md'), 'utf-8')
    const copyPath = join(tmpRoot, 'CLAUDE.md')
    writeFileSync(copyPath, original, 'utf-8')

    try {
      const changed = ensureFederationClaudeMdSection()
      const after = readFileSync(copyPath, 'utf-8')
      expect(after, 'disabled federation must not strip the committed MARVEEN-FEDERATION block').toBe(original)
      expect(changed, 'no write happened, so the function must report false').toBe(false)
    } finally {
      rmSync(copyPath, { force: true })
    }
  })
})
