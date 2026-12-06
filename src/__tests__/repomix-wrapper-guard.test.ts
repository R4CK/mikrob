// The repomix wrapper's security guarantees are CONFIGURATION, so they rot silently (card b41c3dd3,
// Cybersec conditional GO cm#6194). Nothing in the type system stops someone from "simplifying" the
// flag checks away, and the failure is invisible: repomix keeps working, it just starts packing
// secrets. Cybersec's conditions 3 and 4 are the load-bearing ones, so they are pinned here.
//
// Source-level assertions on purpose: the realistic regression is an edit to the wrapper, not a
// runtime fault. Actually packing a repo would need a fixture tree and the pinned binary; grepping
// the script catches the omission directly and runs everywhere.
import { describe, it, expect } from 'vitest'
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync, chmodSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT } from './helpers/repo-location.js'

const WRAPPER_PATH = join(REPO_ROOT, 'store/repomix.sh')
const WRAPPER = readFileSync(WRAPPER_PATH, 'utf8')

/** The mute-scan command AS THE SCRIPT WRITES IT, lifted out of the source rather than retyped.
 *  Retyping it would test this file's copy of the command and stay green while the script's own
 *  went blind -- which is exactly the failure card ee01f7ce found. */
function muteScanCommand(): string {
  const m = WRAPPER.match(/MUTED=\$\((grep [^)]*)\)/)
  if (!m) throw new Error('the mute-scan grep is gone from store/repomix.sh')
  return m[1]!
}

/** Runs a grep invocation over a throwaway tree, with the script's `"$REPO"` bound to it. */
function scan(command: string, dir: string): { status: number; out: string } {
  try {
    const out = execFileSync('bash', ['-c', command.replace('"$REPO"', JSON.stringify(dir))], {
      encoding: 'utf-8',
      stdio: 'pipe',
    })
    return { status: 0, out }
  } catch (e) {
    const err = e as { status?: number; stdout?: string }
    return { status: err.status ?? -1, out: String(err.stdout ?? '') }
  }
}

describe('store/repomix.sh -- Cybersec conditions stay enforced (card b41c3dd3)', () => {
  it('condition 4: refuses --no-security-check so secretlint can never be switched off', () => {
    expect(WRAPPER).toContain('--no-security-check')
    // The flag must be REFUSED, not merely mentioned: a `die` on the same guard.
    const guard = WRAPPER.slice(WRAPPER.indexOf('--no-security-check'))
    expect(guard).toMatch(/die \d+ "REFUSED/)
  })

  it('condition 4: the alternate spellings are covered too (one-flag foot-gun)', () => {
    for (const spelling of ['--no-security', '--security-check=false']) {
      expect(WRAPPER).toContain(spelling)
    }
  })

  it('condition 6: refuses --remote (fetching a third-party repo is an adopt review)', () => {
    expect(WRAPPER).toContain('--remote')
    const guard = WRAPPER.slice(WRAPPER.indexOf('--remote'))
    expect(guard).toMatch(/die \d+ "REFUSED/)
  })

  it('condition 2: pins an exact repomix version, never floating latest', () => {
    const pin = WRAPPER.match(/PINNED_VERSION="([^"]+)"/)
    // The literal is deliberate, not brittleness: an UNREVIEWED bump must fail here, so every
    // version change is acknowledged by a human. Bumped 1.17.0 -> 1.18.0 with card 827330ce
    // (upstream security release; the ReDoS-hardened redaction also runs on the local pack path).
    // Bumped 1.18.0 -> 1.18.1 with card 1df528e0 (upstream git-config hardening in log/diff/
    // rev-parse subprocesses against an untrusted repo's .git/config).
    // Bumped 1.18.1 -> 1.19.0 with card b19055b4 (website/i18n + --compress correctness fixes;
    // @modelcontextprotocol/sdk replaced by @modelcontextprotocol/server, confirmed legitimate
    // same-org monorepo split; --remote/--no-security-check still refused, Cybersec GO 30192).
    expect(pin?.[1]).toBe('1.19.0')
    expect(WRAPPER).not.toContain('repomix@latest')
  })

  it('condition 3: documents the registry + --ignore-scripts install rule', () => {
    // `prepare` runs on a git-URL install, so the install METHOD is the control.
    expect(WRAPPER).toContain('--ignore-scripts')
  })

  it('condition 5: default output path is under the gitignored store/ tree', () => {
    const out = WRAPPER.match(/OUT_DIR_DEFAULT="([^"]+)"/)
    expect(out?.[1]).toContain('/store/')
  })

  // ── the mute scan must be able to SEE the file it judges (card ee01f7ce, Cybersec F3) ──────────
  //
  // The guard above pins that the refusal EXISTS. This pins that it can still look: a scan that
  // skips the file is indistinguishable from a clean repo, because both produce no output and rc=1.
  // Behavioural rather than source-level on purpose -- the whole finding was that the source READ
  // correctly (`grep -rIl ... secretlint-disable`) and did the wrong thing.

  it('a secretlint-disable marker is found even in a file that also contains a NUL byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repomix-nul-'))
    try {
      writeFileSync(join(dir, 'plain.txt'), 'nothing to see\n')
      // A NUL anywhere in the file is enough for grep to call it binary. One byte, at the end,
      // after a perfectly ordinary marker line.
      writeFileSync(join(dir, 'muted.txt'), 'secretlint-disable\nAKIAIOSFODNN7EXAMPLE\n\0')
      const { status, out } = scan(muteScanCommand(), dir)
      expect(status, 'the mute scan reported nothing -- it did not see the file').toBe(0)
      expect(out).toContain('muted.txt')
      expect(out, 'a clean file must not be reported').not.toContain('plain.txt')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the fixture really is invisible to the old form -- so the test above is not vacuous', () => {
    // Without this, a fixture that any grep would find makes the assertion above pass for free. The
    // two forms differ ONLY in -I vs -a, and this is the measured difference card ee01f7ce is about.
    // It also documents the near-miss: `-aI` is still blind, because -a and -I set one setting and
    // the last one wins. Anyone "fixing" the script by appending -I re-opens the hole.
    const dir = mkdtempSync(join(tmpdir(), 'repomix-nul-neg-'))
    try {
      writeFileSync(join(dir, 'muted.txt'), 'secretlint-disable\nAKIAIOSFODNN7EXAMPLE\n\0')
      const blind = `grep -rIl --exclude-dir=.git -e 'secretlint-disable' "$REPO"`
      expect(
        scan(blind, dir).status,
        'the -I form found it -- this platform does not reproduce'
      ).toBe(1)
      const alsoBlind = `grep -raIl --exclude-dir=.git -e 'secretlint-disable' "$REPO"`
      expect(scan(alsoBlind, dir).status, '-aI is not a fix; -I wins as the later flag').toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('binary is the isolated pinned install, not a PATH lookup (no wrapper bypass)', () => {
    expect(WRAPPER).toContain('.npm-tools/bin/repomix')
    // A bare `repomix` call would resolve via PATH and skip every guard above.
    expect(WRAPPER).not.toMatch(/^\s*repomix\s/m)
  })

  // ── doctor must FLAG an installed/pinned mismatch, not merely print both (card ca83e378 L-2) ──
  //
  // Behavioural, not source-level: ca83e378's actual bug was that doctor printed the --version
  // CLI string and the pin side by side and left a human to notice they disagreed -- and that CLI
  // string can itself be stale (card b19055b4: it kept reading "1.18.0" after a real 1.19.0
  // install). A fixture with its own package.json proves doctor reads the thing that is actually
  // ground truth, not just that the word "WARNING" exists somewhere in the script.
  describe('doctor: installed-vs-pinned mismatch', () => {
    /** Builds a fake ~/.npm-tools-shaped tree: bin/repomix -> lib/node_modules/repomix/bin/repomix.cjs,
     *  with that package's package.json declaring `version`. Mirrors the real layout exactly, including
     *  the CLI --version string being independently stale (card b19055b4's actual finding). */
    function fixture(version: string, cliVersionString = version): { root: string; bin: string } {
      const root = mkdtempSync(join(tmpdir(), 'repomix-doctor-'))
      const pkgDir = join(root, 'lib', 'node_modules', 'repomix')
      const binDir = join(pkgDir, 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'repomix', version }))
      const real = join(binDir, 'repomix.cjs')
      writeFileSync(real, `#!/usr/bin/env bash\necho "${cliVersionString}"\n`)
      chmodSync(real, 0o755)
      mkdirSync(join(root, 'bin'), { recursive: true })
      const bin = join(root, 'bin', 'repomix')
      symlinkSync(real, bin)
      return { root, bin }
    }

    function runDoctor(bin: string): { status: number; out: string } {
      try {
        const out = execFileSync('bash', [WRAPPER_PATH, 'doctor'], {
          encoding: 'utf-8',
          env: { ...process.env, REPOMIX_BIN: bin },
          stdio: 'pipe',
        })
        return { status: 0, out }
      } catch (e) {
        const err = e as { status?: number; stdout?: string }
        return { status: err.status ?? -1, out: String(err.stdout ?? '') }
      }
    }

    it('warns when the installed package.json version differs from PINNED_VERSION', () => {
      const { root, bin } = fixture('1.18.0')
      try {
        const { out } = runDoctor(bin)
        expect(out).toMatch(/WARNING: installed \(1\.18\.0\) != pinned \(1\.19\.0\)/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('control: does NOT warn when installed matches pinned (not blanket-failing)', () => {
      const { root, bin } = fixture('1.19.0')
      try {
        const { out } = runDoctor(bin)
        expect(out).not.toContain('WARNING: installed')
        expect(out).toContain('installed: 1.19.0 (matches pin')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('reads package.json ground truth even when the CLI --version string disagrees (card b19055b4 shape)', () => {
      // The real incident: package.json said 1.19.0, the CLI string still printed 1.18.0. Doctor
      // must not warn here -- the install IS correct, only the embedded string is stale.
      const { root, bin } = fixture('1.19.0', '1.18.0')
      try {
        const { out } = runDoctor(bin)
        expect(out).not.toContain('WARNING: installed')
        expect(out).toContain('installed: 1.19.0 (matches pin')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('F-3: flags a resolved package.json whose name is not "repomix"', () => {
      const { root, bin } = fixture('1.19.0')
      // Overwrite the fixture's own package.json with a different name, same version -- this is
      // the exact shape the version-only check (pre-F-3) could not tell apart from a real install.
      writeFileSync(
        join(root, 'lib', 'node_modules', 'repomix', 'package.json'),
        JSON.stringify({ name: 'not-repomix', version: '1.19.0' })
      )
      try {
        const { out } = runDoctor(bin)
        expect(out).toMatch(/WARNING: resolved package name is 'not-repomix', expected 'repomix'/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('F-4: the cannot-verify branch still carries a re-install hint with --ignore-scripts', () => {
      // Before F-4 this branch said only "cannot verify pin match" -- the one case where the pin
      // is MOST in doubt had no re-install guidance at all, let alone the --ignore-scripts rule.
      const { out } = runDoctor('/bin/true') // executable, but no package.json within 5 levels up
      expect(out).toMatch(/WARNING: could not find a package\.json.*cannot verify pin match/)
      expect(out).toContain('--ignore-scripts')
      expect(out).toContain('-g')
    })
  })

  // ── `pack` must refuse an unverified binary, not just warn like `doctor` (card 4b69cf3a F-1) ──
  describe('pack: refuses to run with an unpinned/unverifiable repomix', () => {
    function packFixture(version: string, name = 'repomix'): { root: string; bin: string } {
      const root = mkdtempSync(join(tmpdir(), 'repomix-pack-pin-'))
      const pkgDir = join(root, 'lib', 'node_modules', 'repomix')
      const binDir = join(pkgDir, 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
      const real = join(binDir, 'repomix.cjs')
      writeFileSync(real, `#!/usr/bin/env bash\necho "${version}"\n`)
      chmodSync(real, 0o755)
      mkdirSync(join(root, 'bin'), { recursive: true })
      const bin = join(root, 'bin', 'repomix')
      symlinkSync(real, bin)
      return { root, bin }
    }

    function runPack(bin: string, repoDir: string): { status: number; out: string } {
      try {
        const out = execFileSync('bash', [WRAPPER_PATH, 'pack', repoDir], {
          encoding: 'utf-8',
          env: { ...process.env, REPOMIX_BIN: bin },
          stdio: 'pipe',
        })
        return { status: 0, out }
      } catch (e) {
        const err = e as { status?: number; stderr?: string }
        return { status: err.status ?? -1, out: String(err.stderr ?? '') }
      }
    }

    it('F-1: refuses when the installed version does not match the pin', () => {
      const { root, bin } = packFixture('1.18.0')
      const repoDir = mkdtempSync(join(tmpdir(), 'repomix-pack-repo-'))
      try {
        writeFileSync(join(repoDir, 'f.txt'), 'nothing sensitive\n')
        const { status, out } = runPack(bin, repoDir)
        expect(status).toBe(8)
        expect(out).toMatch(/REFUSED: installed repomix \(1\.18\.0\) != pinned \(1\.19\.0\)/)
      } finally {
        rmSync(root, { recursive: true, force: true })
        rmSync(repoDir, { recursive: true, force: true })
      }
    })

    it('F-3: refuses when the resolved package name is not "repomix", even if the version matches', () => {
      const { root, bin } = packFixture('1.19.0', 'not-repomix')
      const repoDir = mkdtempSync(join(tmpdir(), 'repomix-pack-repo-'))
      try {
        writeFileSync(join(repoDir, 'f.txt'), 'nothing sensitive\n')
        const { status, out } = runPack(bin, repoDir)
        expect(status).toBe(8)
        expect(out).toMatch(/REFUSED: resolved package .* is named 'not-repomix', not 'repomix'/)
      } finally {
        rmSync(root, { recursive: true, force: true })
        rmSync(repoDir, { recursive: true, force: true })
      }
    })

    it('F-1/F-4: refuses when the pin cannot be verified at all, and still names --ignore-scripts', () => {
      const repoDir = mkdtempSync(join(tmpdir(), 'repomix-pack-repo-'))
      try {
        writeFileSync(join(repoDir, 'f.txt'), 'nothing sensitive\n')
        const { status, out } = runPack('/bin/true', repoDir)
        expect(status).toBe(8)
        expect(out).toMatch(/REFUSED: could not find repomix's package\.json.*cannot verify pin match/)
        expect(out).toContain('--ignore-scripts')
      } finally {
        rmSync(repoDir, { recursive: true, force: true })
      }
    })
  })

  it('F-2: the "not found" hint is -g/--prefix/--ignore-scripts shaped, same as the other re-install hints', () => {
    // Behavioural, not source-level: the die message now resolves $REINSTALL_HINT (the SAME
    // variable every other hint in this script uses), so the real alignment check is what the
    // script actually prints for a missing binary, not a source slice of its own variable name.
    let out = ''
    try {
      execFileSync('bash', [WRAPPER_PATH, 'doctor'], {
        encoding: 'utf-8',
        env: { ...process.env, REPOMIX_BIN: '/no/such/repomix/binary' },
        stdio: 'pipe',
      })
    } catch (e) {
      out = String((e as { stderr?: string }).stderr ?? '')
    }
    expect(out).toContain('repomix not found at')
    expect(out).toContain('-g')
    expect(out).toContain('--prefix')
    expect(out).toContain('--ignore-scripts')
  })
})
