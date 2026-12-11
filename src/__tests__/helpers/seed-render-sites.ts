// CHATIDASYM1211 / card e3639e67: a seeder's substituted-placeholder set used to be readable straight
// off a sed pipeline (`-e "s/{{X}}/.../"`). SEEDRENDERLITERAL1108 moved the scheduled-task seeding
// loops in install-linux.sh and install-macos.sh onto the shared, pure-bash
// scripts/lib/seed-refresh.sh render_seed_template() -- so a sed-only extractor goes blind to
// exactly the call sites card d041760b exists to pin. update.sh instead SHADOWS render_seed_template
// with its own local, still-sed-based function (defined after it sources the shared lib, so its
// definition wins for the rest of the script) -- deliberately left alone here (MikroB decision on
// msg 31441/31442: dropping the shadow in favour of one shared mechanism is its own DEFERRED card).
//
// So "what does this seeder substitute" now has two shapes, and this file follows BOTH:
//   (a) the seeder defines its own `render_seed_template() { ... }` -- read ITS body's sed -e lines.
//   (b) it doesn't -- the shared lib's function is in effect, whose unconditional set is fixed
//       (MAIN_AGENT_ID, BOT_NAME, OWNER_NAME, INSTALL_DIR, PROJECT_ROOT, WEB_PORT), plus CHAT_ID /
//       TIMEZONE only when the seeder sets RENDER_CHAT_ID / RENDER_TIMEZONE before the call (the
//       shared function's own opt-in check, `${RENDER_CHAT_ID+x}`).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Placeholder names a `render_seed_template() { ... }` function BODY substitutes via sed -e lines. */
function sedPlaceholders(body: string): Set<string> {
  const out = new Set<string>()
  for (const m of body.matchAll(/s[|/]\{\{([A-Z_]+)\}\}[|/]/g)) out.add(m[1]!)
  return out
}

/** The shared lib's unconditional set, plus CHAT_ID/TIMEZONE gated on their own `{{X}}"*)` case arms. */
function sharedLibPlaceholders(repoRoot: string): { always: Set<string>, optIn: Set<string> } {
  const shared = readFileSync(join(repoRoot, 'scripts/lib/seed-refresh.sh'), 'utf-8')
  const start = shared.indexOf('render_seed_template() {')
  if (start < 0) throw new Error('scripts/lib/seed-refresh.sh must define render_seed_template')
  const end = shared.indexOf('\n}', start)
  const body = shared.slice(start, end)
  const always = new Set<string>()
  const optIn = new Set<string>()
  // Each case arm is one line: `"{{NAME}}"*) ...` -- opt-in arms additionally test
  // `${RENDER_NAME+x}` before substituting; unconditional ones just interpolate.
  for (const line of body.split('\n')) {
    const m = /"\{\{([A-Z_]+)\}\}"\*\)/.exec(line)
    if (!m) continue
    ;(line.includes('-n "${RENDER_') ? optIn : always).add(m[1]!)
  }
  return { always, optIn }
}

/**
 * The placeholders a seeder's SCHEDULED-TASK seeding loop renders.
 *
 * `locator`: a substring that occurs once, right before (earlier in the file than) the loop's own
 * `render_seed_template` call -- used only to scope the RENDER_CHAT_ID / RENDER_TIMEZONE opt-in check
 * to code that actually runs before that specific loop, not anywhere in the whole file.
 */
export function seederPlaceholders(repoRoot: string, seeder: string, locator: string): Set<string> {
  const src = readFileSync(join(repoRoot, seeder), 'utf-8')
  const localDef = src.indexOf('\nrender_seed_template() {')
  if (localDef > -1) {
    const end = src.indexOf('\n}', localDef)
    return sedPlaceholders(src.slice(localDef, end))
  }
  const { always, optIn } = sharedLibPlaceholders(repoRoot)
  const loopIdx = src.indexOf(locator)
  if (loopIdx < 0) throw new Error(`${seeder}: locator ${JSON.stringify(locator)} not found`)
  const beforeLoop = src.slice(0, loopIdx)
  const out = new Set(always)
  for (const name of optIn) {
    // `export RENDER_X=...` persists for every later command in the script, including this loop's
    // render_seed_template call. An inline prefix (`RENDER_X=... some_other_cmd`) does NOT -- it only
    // scopes to that one command (e.g. the CLAUDE.md persona render higher up sets RENDER_TIMEZONE
    // this way, which must not count as "the scheduled-task loop also gets TIMEZONE").
    if (new RegExp(`export RENDER_${name}=`).test(beforeLoop)) out.add(name)
  }
  return out
}

/**
 * Every placeholder a seeder renders ANYWHERE in the file: the union of its whole-file sed -e lines
 * (covers e.g. install-linux.sh's separate seed-skills pipeline) and -- only when it has no local
 * render_seed_template shadow -- the scheduled-task loop's shared-lib set from `seederPlaceholders`.
 */
export function wholeFilePlaceholders(repoRoot: string, seeder: string, schedLocator: string): Set<string> {
  const src = readFileSync(join(repoRoot, seeder), 'utf-8')
  const out = sedPlaceholders(src)
  if (src.indexOf('\nrender_seed_template() {') < 0) {
    for (const name of seederPlaceholders(repoRoot, seeder, schedLocator)) out.add(name)
  }
  return out
}
