import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// DIALOGSCOPE922 (2026-09-22, upstream review on #1460): the EPERM watcher's
// dialog-answering block was NOT scoped to the /tmp fallback. The EPERM branch
// returns early, so on a normal start (no EPERM) control fell through to the
// dialogs, and they ran on every tick of every channel-having sub-agent launch.
// One branch answers the "Bypass Permissions mode" prompt with a keystroke:
// acceptable on a directory we just minted for a relaunch, not acceptable as a
// blanket behaviour on every normal start. The comment above it claimed the
// narrow scope the code did not keep -- which is the part that makes this a
// silent class of bug rather than a visible one.
//
// Source-level assertion, in the style of pane-first-run-gate.test.ts: the file
// cannot be imported without a live dashboard, so the control flow is measured
// in the shipped text.

const SRC = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')

function epermWatcherBody(): string {
  // Card 2b9a116e (CYBERED GO 27460 follow-up 2): checkEperm became `async` (its own
  // reap call is now awaited), and its outer scheduling call became
  // `setTimeout(() => void checkEperm(), 1500)` (the file's existing
  // setTimeout-plus-void convention for an async callback) -- the two locators below
  // track that shape, not the control flow this test actually asserts.
  const start = SRC.indexOf('const checkEperm = async () => {')
  expect(start, 'checkEperm not found in agent-process.ts').toBeGreaterThan(-1)
  const end = SRC.indexOf('setTimeout(() => void checkEperm(), 1500)', start)
  expect(end, 'checkEperm scheduling tail not found').toBeGreaterThan(start)
  return SRC.slice(start, end)
}

describe('EPERM watcher dialog scope', () => {
  it('answers startup dialogs only after an EPERM relaunch', () => {
    const body = epermWatcherBody()

    const bypass = body.indexOf('Bypass Permissions mode')
    expect(bypass, 'the Bypass Permissions branch is gone -- did the block move?').toBeGreaterThan(-1)

    // The guard must OPEN before the dialogs and still be open at the Bypass branch.
    const guard = body.indexOf('if (epermRestarted) {')
    expect(guard, 'dialog block is not guarded by epermRestarted').toBeGreaterThan(-1)
    expect(guard).toBeLessThan(bypass)

    // Every dialog branch lives inside that guard: no send-keys before it.
    const beforeGuard = body.slice(0, guard)
    expect(beforeGuard).not.toContain("'send-keys'")
  })

  it('still relaunches once from a /tmp dir on EPERM', () => {
    const body = epermWatcherBody()
    expect(body).toContain('mkdtempSync')
    expect(body).toContain('epermRestarted = true')
    expect(body).toContain('buildLaunchCmd(fallbackCwd)')
  })

  // WhiteHat finding on 087e4418 (card 0dab76a3): the fallback cwd only carried CLAUDE.md,
  // so an EPERM-triggered relaunch came up without the project-level `.claude/settings.json`
  // (the PreCompact memory-save/skill-reflection hook) -- a silent, no-hook degrade on every
  // such relaunch. The symlink must be IN PLACE before the tmux new-session that launches
  // from fallbackCwd, same ordering as the existing CLAUDE.md symlink.
  it('also symlinks the agent .claude/settings.json into the fallback cwd, before launch', () => {
    const body = epermWatcherBody()
    const settingsIdx = body.indexOf("join(dir, '.claude', 'settings.json')")
    expect(settingsIdx, 'the fallback no longer symlinks the agent settings.json').toBeGreaterThan(-1)
    const launchIdx = body.indexOf('buildLaunchCmd(fallbackCwd)')
    expect(launchIdx).toBeGreaterThan(settingsIdx)
    expect(body).toContain("join(fallbackCwd, '.claude', 'settings.json')")
  })
})
