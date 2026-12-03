// fireCardBuildRoute (card-build-route.sh's per-card routing from the kanban API) is retired
// (card e41f45ee) -- see kanban-route-dispatch.ts's own header. These tests now cover only
// fireCardWorktree, the unrelated per-card worktree feature.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'

interface FakeChild extends EventEmitter {
  pid: number
  stdout: EventEmitter
}

function makeFakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.pid = pid
  child.stdout = new EventEmitter()
  return child
}

export let spawns: Array<{ args: string[]; env: Record<string, string>; child: FakeChild; finish: (code: number) => void }> = []
let nextPid = 1000
vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: readonly string[], opts: { env?: Record<string, string> }) => {
    const child = makeFakeChild(nextPid++)
    spawns.push({
      args: [cmd, ...args],
      env: opts.env ?? {},
      child,
      finish: (code: number) => { child.emit('exit', code, null) },
    })
    return child
  },
}))

let warnLogs: Array<Record<string, unknown>> = []
vi.mock('../logger.js', () => ({
  logger: {
    warn: (o: Record<string, unknown>) => warnLogs.push(o),
  },
}))

const { fireCardWorktree } = await import('../web/kanban-route-dispatch.js')

const ORIGINAL_MARVEEN_CARD_WORKTREE = process.env.MARVEEN_CARD_WORKTREE

beforeEach(() => {
  spawns = []
  nextPid = 1000
  warnLogs = []
  delete process.env.MARVEEN_CARD_WORKTREE
})

afterEach(() => {
  if (ORIGINAL_MARVEEN_CARD_WORKTREE === undefined) delete process.env.MARVEEN_CARD_WORKTREE
  else process.env.MARVEEN_CARD_WORKTREE = ORIGINAL_MARVEEN_CARD_WORKTREE
})

// L3 / RedHat F-1 (card 562698d4): self-advance-pickup.sh's step 4b only fires on the self-advance
// pickup path -- MikroB's own /move or PUT dispatch never read MARVEEN_CARD_WORKTREE at all, so the
// flag only ever reached a fraction of planned->in_progress transitions. These pin fireCardWorktree's
// own scoping (same env var, same `[MikroB]` title gate self-advance-pickup.sh uses) at the dispatch
// level, independent of which route handler calls it.
describe('fireCardWorktree (L3, card 562698d4)', () => {
  it('flag OFF (unset): never spawns, even with an agent and a [MikroB] title', () => {
    fireCardWorktree('cardA', 'backend2', '[MikroB] some card')
    expect(spawns).toHaveLength(0)
  })

  it('flag ON, no agent: never spawns', () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    fireCardWorktree('cardB', undefined, '[MikroB] some card')
    expect(spawns).toHaveLength(0)
  })

  it('flag ON, agent present, title has NO [MikroB] tag: never spawns', () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    fireCardWorktree('cardC', 'backend2', 'an ordinary mopsion card')
    expect(spawns).toHaveLength(0)
  })

  it('flag ON, agent present, [MikroB] title: spawns agent-worktree-marveen.sh <agent> --card <id>', () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    fireCardWorktree('cardD', 'backend2', '[MikroB] some card')
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.args.some((a) => a.includes('agent-worktree-marveen.sh'))).toBe(true)
    expect(spawns[0]!.args).toContain('backend2')
    expect(spawns[0]!.args).toContain('--card')
    expect(spawns[0]!.args).toContain('cardD')
  })

  it('never throws on a spawn-level error event', () => {
    process.env.MARVEEN_CARD_WORKTREE = '1'
    expect(() => fireCardWorktree('cardE', 'backend2', '[MikroB] some card')).not.toThrow()
    expect(() => spawns[0]!.child.emit('error', new Error('ENOENT'))).not.toThrow()
    expect(warnLogs[0]).toMatchObject({ cardId: 'cardE', agent: 'backend2' })
  })
})
