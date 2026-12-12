// Card bac41395 (Cybered finding 9bf6a1e0/13169): the dashboard had no CSP at all -- neither a
// meta tag nor a server header. Two things to pin: the directive string itself stays strict where
// it matters (script-src has NO 'unsafe-inline'/'unsafe-eval'), and the header is actually wired
// into every response, not just defined and forgotten.
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CONTENT_SECURITY_POLICY } from '../web/csp.js'

const ROOT = join(import.meta.dirname, '..', '..')

// Card 807d6afb (round 0/1/2) + 71ecafd4 (this follow-up). History: round-0 used a fixed
// event-name list with no value-shape check at all (missed new event names like
// onmouseenter=/onpointerdown=, and a spaced "onclick = "). round-1 widened to any on<letters>
// case-insensitively, but added a trailing-quote requirement, which silently dropped the
// escaped-quote and unquoted shapes round-0 happened to catch (round-0 never checked what came
// after '=' at all). round-2 restricted the letters after "on" to an all-lowercase or
// all-uppercase run to kill a real false positive (`onboardingChannelProvider = 'telegram'`,
// app-onboarding.js), which also, as a side effect, stopped catching ONCLICK= and onClick=
// (both genuine shapes, previously caught by round-1's case-insensitive match).
//
// This version keeps round-2's case discipline (never matches an arbitrary mixed-case
// identifier) while covering all three legitimate attribute-name case shapes, and restores
// escaped-quote/unquoted detection without reintroducing the camelCase-identifier or
// bare-word (`online`, `once`) false positives:
//   - name shape: on<lowercase> | ON<UPPERCASE> (literal "ON", not "on") |
//     on<Capitalized><Capitalized>... (onClick, onMouseEnter) -- a real camelCase identifier
//     like `onboardingChannelProvider` fails all three: it is not all-lowercase, it does not
//     start with literal "ON", and the character right after "on" is lowercase, not uppercase.
//   - value shape: an optional backslash then a quote (covers both a plain and an
//     escaped-quote value) is ALWAYS treated as a handler attribute -- measured 0 such
//     collisions in web/*.js today, same as the existing round-2 behaviour.
//   - an UNQUOTED value is only treated as a handler attribute when the line already contains
//     a quote or backtick BEFORE the match start -- i.e. the line looks like it is already
//     building an HTML string (`'<button onclick=foo()>'`). Without that guard, bare lowercase
//     on-words assigned a plain expression (`online = 0`, `online = String(x)`, both measured
//     in web/app-llm-chain.js and web/app-local-llm.js) would false-positive, since "online"
//     matches the all-lowercase name shape too.
const INLINE_HANDLER_ATTR = /(?<!\.)\b(?:on(?:[a-z]+|(?:[A-Z][a-z]*)+)|ON[A-Z]+)\s*=\s*(\\?['"]|[^\s'"])/

function hasInlineHandlerAttr(line: string): boolean {
  const match = INLINE_HANDLER_ATTR.exec(line)
  if (!match) return false
  const value = match[1]
  if (value.includes("'") || value.includes('"')) return true // quoted or escaped-quote value
  // Unquoted value: only a real attribute if the line already looks like it is building an
  // HTML string, i.e. a quote/backtick appears before this match started.
  return /['"`]/.test(line.slice(0, match.index))
}

describe('CONTENT_SECURITY_POLICY', () => {
  it('is a single semicolon-joined directive string with no trailing semicolon', () => {
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/;\s*$/)
    expect(CONTENT_SECURITY_POLICY.split('; ').length).toBeGreaterThan(5)
  })

  it('script-src has no unsafe-inline/unsafe-eval -- the directive that actually stops XSS', () => {
    const scriptSrc = CONTENT_SECURITY_POLICY.split('; ').find((d) => d.startsWith('script-src'))
    expect(scriptSrc).toBeDefined()
    expect(scriptSrc).not.toContain('unsafe-inline')
    expect(scriptSrc).not.toContain('unsafe-eval')
    expect(scriptSrc).not.toContain("'none'") // must allow at least self
  })

  it('allows the jsDelivr CDN the dashboard actually loads xterm/qrcode-generator from', () => {
    const scriptSrc = CONTENT_SECURITY_POLICY.split('; ').find((d) => d.startsWith('script-src'))
    const styleSrc = CONTENT_SECURITY_POLICY.split('; ').find((d) => d.startsWith('style-src'))
    expect(scriptSrc).toContain('https://cdn.jsdelivr.net')
    expect(styleSrc).toContain('https://cdn.jsdelivr.net')
  })

  it('connect-src allows jsDelivr too, so DevTools can fetch the sourcemaps for the scripts it already runs', () => {
    const connectSrc = CONTENT_SECURITY_POLICY.split('; ').find((d) => d.startsWith('connect-src'))
    expect(connectSrc).toContain("'self'")
    expect(connectSrc).toContain('https://cdn.jsdelivr.net')
  })

  it('blocks framing (frame-ancestors none) -- nothing in web/ uses an iframe', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'")
  })

  it('restricts object-src (no Flash/plugin-era embed vector)', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("object-src 'none'")
  })

  // Structural check, not a live-server request: startWebServer() does heavy side-effecting boot
  // work (token creation, hook registration) that does not belong in this unit test. This asserts
  // the wiring exists in source instead -- the header is set unconditionally, before any route
  // can write its own response, so no path through the server skips it.
  it('src/web.ts sets the header on every response, before the CORS/route logic runs', () => {
    const src = readFileSync(join(ROOT, 'src', 'web.ts'), 'utf-8')
    const handlerStart = src.indexOf('const server = http.createServer(async (req, res) => {')
    expect(handlerStart).toBeGreaterThanOrEqual(0)
    const corsStart = src.indexOf("res.setHeader('Access-Control-Allow-Origin'", handlerStart)
    const cspCall = src.indexOf("res.setHeader('Content-Security-Policy'", handlerStart)
    expect(cspCall, 'Content-Security-Policy setHeader call not found in the request handler').toBeGreaterThanOrEqual(0)
    expect(cspCall, 'CSP header must be set before the CORS block, not after').toBeLessThan(corsStart)
  })

  it('the extracted service-worker-unregister script exists and is no longer inline in index.html', () => {
    // Card bac41395: the inline <script> in index.html was moved to an external file specifically
    // so script-src needs no CSP hash (a hash for inline content goes stale silently on edit).
    expect(existsSync(join(ROOT, 'web', 'sw-unregister.js'))).toBe(true)
    const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf-8')
    expect(html).toContain('<script src="/sw-unregister.js"></script>')
    expect(html).not.toMatch(/<script>\s*\/\/ Service worker intentionally DISABLED/)
  })

  // Card 807d6afb (Peti 15765, QA 44628 FIND-01/02): web/app-agents-team.js and
  // web/app-messages.js rendered `onerror=`/`onclick=` attributes straight into innerHTML
  // strings. script-src has no unsafe-inline (see above), so the browser silently drops
  // those handlers -- no console error, the feature (avatar fallback, chat-thread refresh)
  // just never runs. Guards the WHOLE web/ tree, not just the two measured files, since the
  // audit found the same pattern in 8 more files (app-bg-tasks, app-connectors,
  // app-device-keys, app-ideas, app-schedules x3, app-settings-auth x2) via a plain grep.
  it('no on<event>= attribute is rendered into an innerHTML/outerHTML string anywhere in web/*.js', () => {
    const webDir = join(ROOT, 'web')
    const jsFiles = readdirSync(webDir).filter((f) => f.endsWith('.js') && !f.includes('.test.'))
    const offenders: string[] = []
    for (const file of jsFiles) {
      const src = readFileSync(join(webDir, file), 'utf-8')
      for (const line of src.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.startsWith('//')) continue // comment mentioning the pattern, not a live attribute
        if (hasInlineHandlerAttr(line)) offenders.push(`${file}: ${trimmed}`)
      }
    }
    expect(offenders, `inline event-handler attribute(s) found:\n${offenders.join('\n')}`).toEqual([])
  })

  // Follow-up of B (card 71ecafd4, CYBERSEC GO advisory on 807d6afb round 2, Gate-SHA
  // 334ebf3f1f3854bab041f7b653135b190378a0f5): the round-2 regex restricted the letters after
  // "on" to an all-lowercase or all-uppercase run to kill a real false positive
  // (`onboardingChannelProvider = 'telegram'` in app-onboarding.js), but that restriction also
  // silently stopped catching ONCLICK= (uppercase) and onClick= (camelCase) -- both genuine
  // HTML-attribute shapes a template string can render -- plus it always required the value to
  // start with a bare quote, so escaped-quote (onclick=\"...\") and unquoted (onclick=foo())
  // shapes were never caught either (round-1 had the same quote-adjacency gap; round-0's fixed
  // event-name list had no such gap, but was dropped for missing new event names).
  describe('hasInlineHandlerAttr (fixture per shape, card 71ecafd4 follow-up)', () => {
    it('flags ONCLICK= (all-uppercase)', () => {
      expect(hasInlineHandlerAttr(`html += '<button ONCLICK="doThing()">'`)).toBe(true)
    })

    it('flags onClick= (camelCase)', () => {
      expect(hasInlineHandlerAttr(`html += '<button onClick="doThing()">'`)).toBe(true)
    })

    it('flags an escaped-quote value: onclick=\\"...\\"', () => {
      expect(hasInlineHandlerAttr('html += "<button onclick=\\"doThing()\\">"')).toBe(true)
    })

    it('flags an unquoted value when the line is already building an HTML string', () => {
      expect(hasInlineHandlerAttr(`html += '<button onclick=doThing()>'`)).toBe(true)
    })

    it('does NOT flag the camelCase JS identifier that forced the round-2 narrowing', () => {
      expect(hasInlineHandlerAttr(`let onboardingChannelProvider = 'telegram'`)).toBe(false)
    })

    it('does NOT flag a plain JS property assignment (el.onclick = fn)', () => {
      expect(hasInlineHandlerAttr('el.onclick = fn')).toBe(false)
    })

    it('does NOT flag a bare lowercase on-word identifier with an unquoted RHS (online = 0)', () => {
      // Measured in web/app-llm-chain.js: `let local = 0, online = 0`. The unquoted-value
      // branch only applies when the line already contains a quote/backtick BEFORE the match
      // (i.e. it looks like it is already building an HTML string), which this line is not.
      expect(hasInlineHandlerAttr('let local = 0, online = 0')).toBe(false)
    })

    it('does NOT flag a bare lowercase on-word identifier assigned a call expression (online = String(...))', () => {
      // Measured in web/app-local-llm.js: `const online = String(r.verdict).toUpperCase() !== 'LOCAL'`.
      // The trailing quote on this line comes AFTER the "online =" match position, so the
      // preceding-quote check (which only looks at the line BEFORE the match) still excludes it.
      expect(hasInlineHandlerAttr("const online = String(r.verdict).toUpperCase() !== 'LOCAL'")).toBe(false)
    })
  })
})
