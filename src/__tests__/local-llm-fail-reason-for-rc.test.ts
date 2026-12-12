// Card 2c38b64e, scope add (mikrob comment 44671, folding in CYBERSEC F-1 from 14e32b11's own
// gate, comment 44663): fail_reason_for_rc() in store/local-llm.sh maps a curl/timeout exit code
// to a specific ledger fail_reason (dns/conn_refused/http_error/timeout/err_<code>) instead of the
// generic "err" that made every real failure indistinguishable. Only the http_error branch (rc 22)
// had a regression pin (store/local-llm-model-routing.selftest.sh, an end-to-end case through a
// real 404 response) -- mutants M6 (rc 6, dns) and M7 (rc 7, conn_refused) survived, per CYBERSEC.
//
// This pins the full table directly against the function, extracted from the live script text
// (not copy-pasted by hand) so a drift between this test and the real function is impossible to
// miss, and sources it in isolation -- local-llm.sh's top-level body parses $@ and would run real
// CLI logic if sourced whole, which this avoids entirely.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const LOCAL_LLM_SRC = join(REPO_ROOT, 'store', 'local-llm.sh')

function extractFn(): string {
  const src = readFileSync(LOCAL_LLM_SRC, 'utf-8')
  const match = src.match(/^fail_reason_for_rc\(\) \{[\s\S]*?\n\}/m)
  if (!match) throw new Error('fail_reason_for_rc() not found in local-llm.sh -- did it get renamed?')
  return match[0]
}

function callWith(rc: number): string {
  const fn = extractFn()
  const script = `${fn}\nfail_reason_for_rc ${rc}\n`
  return execFileSync('bash', ['-c', script], { encoding: 'utf-8' }).trim()
}

describe('fail_reason_for_rc() maps every known exit code to a specific reason (card 2c38b64e, CYBERSEC F-1)', () => {
  it('rc 6 (curl could not resolve host) -> dns', () => {
    expect(callWith(6)).toBe('dns')
  })

  it('rc 7 (curl could not connect) -> conn_refused', () => {
    expect(callWith(7)).toBe('conn_refused')
  })

  it('rc 22 (curl -fsS HTTP >=400) -> http_error (already pinned end-to-end; unit-level here too)', () => {
    expect(callWith(22)).toBe('http_error')
  })

  it.each([28, 124, 137])('rc %i (operation timed out / timeout -k escalation) -> timeout', (rc) => {
    expect(callWith(rc)).toBe('timeout')
  })

  it('an unmapped exit code never falls back to the bare "err" -- it keeps the code (err_<n>)', () => {
    expect(callWith(99)).toBe('err_99')
  })

  it('mutation control: deleting the dns/conn_refused branches would be caught (not vacuous)', () => {
    const fn = extractFn()
    expect(fn, 'the real function text must actually contain these branches for the test above to mean anything').toMatch(/6\)\s*echo dns/)
    expect(fn).toMatch(/7\)\s*echo conn_refused/)
    const mutated = fn.replace(/6\)\s*echo dns ;;/, '*) echo "err_$1" ;;').replace(/7\)\s*echo conn_refused ;;/, '')
    const out6 = execFileSync('bash', ['-c', `${mutated}\nfail_reason_for_rc 6\n`], { encoding: 'utf-8' }).trim()
    expect(out6).not.toBe('dns')
  })
})
