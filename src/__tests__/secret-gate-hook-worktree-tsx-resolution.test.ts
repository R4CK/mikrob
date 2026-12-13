/**
 * Card 5c767d6a. The INSTALLED pre-commit hook (scripts/install-secret-gate-hook.sh's heredoc)
 * ran `npx --no-install tsx scripts/secret-gate.ts --staged` with cwd at the worktree's own
 * toplevel. That is fine in a normal agent worktree (node_modules is a symlink into the main
 * checkout), but marveen-land.sh's own scratch worktree (`git worktree add --detach -q "$wt"
 * "origin/$DEFAULT_BRANCH"`, store/marveen-land.sh:1960) never gets a node_modules at all.
 * There, `npx --no-install tsx` has nothing locally and resolves tsx from the npm registry --
 * which breaks the instant a newer release appears there (measured: 4.23.16 vs the cached
 * 4.23.15), canceling with "no YES option" and failing EVERY commit the hook gates in that
 * worktree, fatally for the DECISIONS.md auto-union commit and silently for the version-bump one.
 *
 * The fix: resolve tsx from the MAIN checkout's node_modules (via `git rev-parse
 * --git-common-dir`, which a worktree always resolves back to the shared .git) BEFORE falling
 * back to npx, and keep failing closed if neither is available.
 *
 * These tests reproduce the exact missing-node_modules shape with NO network dependency: PATH is
 * stripped of any directory that would supply `npx`, so a pass can only mean the MAIN_ROOT
 * fallback actually ran -- not that npx happened to still succeed.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  copyFileSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const INSTALLER = join(REPO, 'scripts', 'install-secret-gate-hook.sh')

/** Assembled at runtime so this file itself does not carry a literal the gate would flag. */
const SECRET_LINE = `const k = '${'AKIA'}${'ABCDEFGHIJKLMNOP'}'`

/** A private bin dir symlinking every binary the hook/commit chain actually needs (node, git,
 *  bash, env, sh) EXCEPT npx, so PATH can omit npx entirely without breaking git/bash/node
 *  themselves -- on this host npx lives in the same /usr/bin as git and node, so simply dropping
 *  whichever PATH entries contain npx would take git and node down with it. A green test using
 *  this PATH can only mean the MAIN_ROOT node_modules/.bin/tsx fallback ran, never an accidental
 *  real npx/network success. */
function pathWithoutNpx(): string {
  const bin = mkdtempSync(join(tmpdir(), 'secret-gate-hook-bin-'))
  binDirs.push(bin)
  for (const name of ['node', 'git', 'bash', 'env', 'sh', 'dirname', 'cat', 'mkdir']) {
    const real = (() => {
      try {
        return execFileSync('/bin/bash', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).trim()
      } catch {
        return ''
      }
    })()
    if (real) symlinkSync(real, join(bin, name))
  }
  return bin
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' })
}

/** A throwaway MAIN checkout: real git repo, the installer + scanner copied in at their real
 *  relative paths, node_modules SYMLINKED from the real repo (same trick production's
 *  agent-worktree-marveen.sh uses) so a real tsx binary is reachable with zero network/install. */
function newMainWithNodeModules(): string {
  const root = mkdtempSync(join(tmpdir(), 'secret-gate-hook-main-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.invalid'])
  git(root, ['config', 'user.name', 'test'])
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'src', 'security'), { recursive: true })
  copyFileSync(join(REPO, 'scripts', 'install-secret-gate-hook.sh'), join(root, 'scripts', 'install-secret-gate-hook.sh'))
  copyFileSync(join(REPO, 'scripts', 'secret-gate.ts'), join(root, 'scripts', 'secret-gate.ts'))
  copyFileSync(join(REPO, 'src', 'security', 'secret-gate.ts'), join(root, 'src', 'security', 'secret-gate.ts'))
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'base'])
  // Symlinked AFTER the commit, and deliberately left UNTRACKED: node_modules is never part of
  // MAIN's git history (same as the real repo), so `git worktree add` never recreates it in a
  // new worktree -- which is exactly the production shape under test.
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'))
  return root
}

/** Same MAIN shape, but WITHOUT node_modules at all -- for the "neither resolver is available"
 *  fail-closed control. */
function newMainWithoutNodeModules(): string {
  const root = mkdtempSync(join(tmpdir(), 'secret-gate-hook-main-nonode-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.invalid'])
  git(root, ['config', 'user.name', 'test'])
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'src', 'security'), { recursive: true })
  copyFileSync(join(REPO, 'scripts', 'install-secret-gate-hook.sh'), join(root, 'scripts', 'install-secret-gate-hook.sh'))
  copyFileSync(join(REPO, 'scripts', 'secret-gate.ts'), join(root, 'scripts', 'secret-gate.ts'))
  copyFileSync(join(REPO, 'src', 'security', 'secret-gate.ts'), join(root, 'src', 'security', 'secret-gate.ts'))
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'base'])
  return root
}

/** Mirrors store/marveen-land.sh:1960 exactly: `git worktree add --detach -q <path> <ref>`,
 *  no node_modules setup of any kind. This IS the scratch-worktree shape that broke. */
function addBareWorktree(main: string, name: string): string {
  const path = join(dirname(main), name)
  git(main, ['worktree', 'add', '--detach', '-q', path, 'main'])
  return path
}

function installHook(main: string): void {
  execFileSync('bash', [join(main, 'scripts', 'install-secret-gate-hook.sh')], { cwd: main, stdio: 'pipe' })
}

function commit(cwd: string, file: string, content: string, env: Record<string, string>): { status: number; out: string } {
  writeFileSync(join(cwd, file), content)
  git(cwd, ['add', file])
  const r = spawnSync('git', ['commit', '-qm', `add ${file}`], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  })
  return { status: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

const roots: string[] = []
const binDirs: string[] = []
afterEach(() => {
  while (binDirs.length) rmSync(binDirs.pop()!, { recursive: true, force: true })
  while (roots.length) {
    const r = roots.pop()!
    try {
      git(r, ['worktree', 'list'])
        .split('\n')
        .slice(1)
        .forEach((line) => {
          const wt = line.trim().split(/\s+/)[0]
          if (wt) rmSync(wt, { recursive: true, force: true })
        })
    } catch {
      /* main may already be a worktree path removed above */
    }
    rmSync(r, { recursive: true, force: true })
  }
})

describe('secret-gate pre-commit hook: tsx resolution in a node_modules-less worktree', () => {
  it('resolves tsx from the MAIN checkout and commits a clean file, with no npx on PATH at all', () => {
    const main = newMainWithNodeModules()
    roots.push(main)
    installHook(main)
    const wt = addBareWorktree(main, 'wt-clean')
    expect(existsSync(join(wt, 'node_modules'))).toBe(false) // reproduces the real bug shape

    const r = commit(wt, 'clean.ts', 'export const ok = 1\n', { PATH: pathWithoutNpx() })
    expect(r.out).not.toContain('npx')
    expect(r.status).toBe(0)
  })

  it('still BLOCKS a staged secret from that same node_modules-less worktree (fail-closed preserved)', () => {
    const main = newMainWithNodeModules()
    roots.push(main)
    installHook(main)
    const wt = addBareWorktree(main, 'wt-secret')
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)

    const r = commit(wt, 'leak.ts', `${SECRET_LINE}\n`, { PATH: pathWithoutNpx() })
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('BLOCKED')
    expect(r.out).toContain('leak.ts')
  })

  it('fails closed with a clear message (not a crash) when neither MAIN tsx nor npx is available', () => {
    const main = newMainWithoutNodeModules()
    roots.push(main)
    installHook(main)
    const wt = addBareWorktree(main, 'wt-no-tsx-anywhere')
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)
    expect(existsSync(join(main, 'node_modules'))).toBe(false)

    const r = commit(wt, 'clean.ts', 'export const ok = 1\n', { PATH: pathWithoutNpx() })
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('BLOCKING')
    expect(r.out).toContain('no tsx found')
    // The old failure mode (unbound variable / raw stack trace) would not say this.
    expect(r.out).not.toContain('unbound variable')
  })
})
