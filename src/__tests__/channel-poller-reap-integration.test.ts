// Integration pin for the 2026-09-26 06:44 fleet outage (card 4dc7d966, QA2 FAIL 7160).
//
// channel-poller-reap.test.ts tests isPollerArgv / filterPollerPids as pure functions. QA2 showed
// that is not enough: reverting the WIRING in listPollerPidsByStateDir back to the bare
// parsePollerPidsFromPs(...) -- exactly the code that reaped the tmux server -- left all 17 tests
// green. These tests drive reapChannelOrphans end to end with a mocked `ps`, /proc and bot.pid,
// so removing filterPollerPids from EITHER call site (env scan or bot.pid) turns them red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const TMUX_SERVER = 4101
const MAIN_CLAUDE = 4102
const MCP_CHILD = 4103
const POLLER = 4104
const STRANGER = 4105

const fsState = vi.hoisted(() => ({
  argv: new Map<number, string[]>(),
  botPid: null as number | null,
}))
const psState = vi.hoisted(() => ({ out: '' }))

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>()
  return {
    ...real,
    // reapChannelOrphans now also calls execSync for the live-pane guard
    // (`tmux list-panes`, card 08a02137/PR1402CHANNELREAP) -- a single
    // unconditional mock answering EVERY execSync call with the `ps`
    // fixture text would have every PID row in psState.out parse as a
    // "live" pane pid (parseInt reads the leading digits off any row), so
    // POLLER itself would come back marked live and get spared instead of
    // reaped. Branch on the command so the two call sites stay independent;
    // the tmux branch returns one pid that never collides with a test
    // fixture pid, which keeps `live` non-empty (no fail-safe) and empty of
    // overlap (nothing here is protected by the live-pane guard).
    // Köteg 12 (upstream 0bea3cd7, TMUXSERVERREAP929): reapChannelOrphans also resolves the tmux
    // SERVER's own pid (`tmux display-message -p '#{pid}'`) so it is never a reap candidate --
    // without its own branch this fell through to the `ps` fixture text, which parsed as an
    // unresolvable pid and tripped the new fail-safe refusal (every case in this file reaped
    // nothing). TMUX_SERVER's pid, distinct from every candidate fixture pid, exercises the real
    // "server resolved, not a candidate" path rather than another synthetic failure mode.
    execSync: vi.fn((cmd: string) => (
      String(cmd).includes('list-panes') ? '99999\n' :
      String(cmd).includes('display-message') ? `${TMUX_SERVER}\n` :
      psState.out
    )),
    execFileSync: vi.fn(() => ''),
  }
})

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return {
    ...real,
    existsSync: vi.fn((p: string) => (String(p).endsWith('bot.pid') ? fsState.botPid != null : real.existsSync(p))),
    readFileSync: vi.fn((p: string, enc?: unknown) => {
      const s = String(p)
      const m = s.match(/^\/proc\/(\d+)\/cmdline$/)
      if (m) {
        const argv = fsState.argv.get(Number(m[1]))
        if (!argv) throw new Error('ENOENT')
        return argv.join('\0') + '\0'
      }
      if (s.endsWith('bot.pid')) {
        if (fsState.botPid == null) throw new Error('ENOENT')
        return String(fsState.botPid)
      }
      return real.readFileSync(p, enc as BufferEncoding)
    }),
  }
})

const { reapChannelOrphans } = await import('../web/channel-poller-reap.js')
const { channelStateDir, channelStateDirEnvVar } = await import('../channel-provider.js')

const AGENT_DIR = '/tmp/reap-integration-agent'

// Format matches snapshotProcs's actual `ps -axww -o pid=,ppid=,command=` columns (card ee485f5e,
// REAPSELECT921, upstream 2157aeb6/Köteg 14) -- the old TTY/STAT/TIME layout this helper emitted
// before never matched snapshotProcs's `^\s*(\d+)\s+(\d+)\s+(.*)$` regex, so every row was dropped,
// procs stayed empty, and reapChannelOrphans hit the "ps snapshot unavailable" fail-safe (reaped: []
// on every candidate). ppid 1 is a placeholder: selectReapablePollers only walks pane-ancestor chains
// from the live-pane pid (99999 here, mocked by the tmux branch above), which never resolves to any
// row in this fixture, so the actual ppid value does not change which pids end up in `reap`.
function psRow(pid: number, cmd: string, env: string): string {
  return `${pid} 1 ${cmd} ${env}`
}

const spyOnKill = () => vi.spyOn(process, 'kill').mockImplementation(() => true)
let killSpy: ReturnType<typeof spyOnKill>

beforeEach(() => {
  const needle = `${channelStateDirEnvVar('telegram')}=${channelStateDir('telegram', AGENT_DIR)}`
  // Every row carries the needle -- that is the outage: channels.sh exports it before exec claude,
  // so the tmux server, the main claude and its MCP children all inherit it. Only the POLLER row
  // also carries CLAUDE_PLUGIN_ROOT (PSEWWMACOSBLIND1007): a channel plugin poller always has it
  // (measured on the host), an inherited-env sibling does not. MCP_CHILD deliberately lacks it too,
  // AND would still fail isPollerArgv (server.js, not server.ts) even if it had it -- the env-only
  // filter and the argv filter are each other's backstop, neither is equivalent protection alone.
  psState.out = [
    '   PID TTY      STAT   TIME COMMAND',
    psRow(TMUX_SERVER, 'tmux new-session -d -s mikrob-channels', needle),
    psRow(MAIN_CLAUDE, 'claude --channels plugin:telegram', needle),
    psRow(MCP_CHILD, 'node /opt/mcp/server.js', needle),
    psRow(POLLER, 'bun server.ts', `${needle} CLAUDE_PLUGIN_ROOT=/opt/plugins/telegram`),
  ].join('\n')
  fsState.argv = new Map([
    [TMUX_SERVER, ['tmux', 'new-session', '-d', '-s', 'mikrob-channels']],
    [MAIN_CLAUDE, ['claude', '--channels', 'plugin:telegram']],
    [MCP_CHILD, ['node', '/opt/mcp/server.js']],
    [POLLER, ['bun', 'server.ts']],
    [STRANGER, ['sshd', '-D']],
  ])
  fsState.botPid = null
  killSpy = spyOnKill()
})

afterEach(() => {
  killSpy.mockRestore()
})

// Card 35ea0375: the own-uid guard is a separate, later-added layer (seamed and tested on its own
// real processes in channel-poller-reap-own-uid.test.ts). This file's fixture pids are not real
// processes, so the unseamed default (processOwnerUid -> statSync('/proc/<pid>') -> ENOENT -> null
// -> "unknown owner" -> skipped) would spare every candidate regardless of the env-scan/bot.pid
// logic this file actually pins -- claim ownership so that guard is a no-op here, same as the
// pure layer in -own-uid.test.ts does by seaming ownerOf directly.
// REAPERENOBUFS1101: psEwwSnapshot's env-scan path (envScan) now reads /proc DIRECTLY
// (readdirSync('/proc') + per-pid reads) whenever /proc exists, bypassing execSync entirely --
// on this Linux runner that is always true, so the mocked execSync above never saw the env-scan
// call and fromEnvScan/fromBotPid came back empty against this file's synthetic pids. Feed the
// fixture through the psEww seam reapChannelOrphans already exposes instead (snapshotProcs,
// tmux and argv still resolve through the execSync/readFileSync mocks, unaffected).
const ownAll = { ownerOf: () => process.getuid!(), psEww: () => psState.out }

describe('reapChannelOrphans wiring (06:44 outage pin)', () => {
  it('env scan: only the poller is reaped, never what merely inherited the env needle', () => {
    const r = reapChannelOrphans('telegram', AGENT_DIR, ownAll)
    expect(r.source.fromEnvScan).toEqual([POLLER])
    expect(r.reaped).toEqual([POLLER])
    const killed = new Set(killSpy.mock.calls.map((c) => c[0]))
    for (const pid of [TMUX_SERVER, MAIN_CLAUDE, MCP_CHILD]) {
      expect(killed.has(pid), `pid ${pid} must never be signalled`).toBe(false)
    }
  })

  it('bot.pid naming an unrelated process after a reboot is not reaped', () => {
    fsState.botPid = STRANGER
    const r = reapChannelOrphans('telegram', AGENT_DIR, ownAll)
    expect(r.source.fromBotPid).toBeNull()
    expect(r.reaped).not.toContain(STRANGER)
    expect(killSpy.mock.calls.some((c) => c[0] === STRANGER)).toBe(false)
  })

  it('bot.pid naming the tmux server is not reaped', () => {
    fsState.botPid = TMUX_SERVER
    const r = reapChannelOrphans('telegram', AGENT_DIR, ownAll)
    expect(r.source.fromBotPid).toBeNull()
    expect(r.reaped).toEqual([POLLER])
  })

  it('bot.pid naming the real poller is still reaped (the fix did not switch the reaper off)', () => {
    fsState.botPid = POLLER
    const r = reapChannelOrphans('telegram', AGENT_DIR, ownAll)
    expect(r.source.fromBotPid).toBe(POLLER)
    expect(r.reaped).toEqual([POLLER])
  })
})
