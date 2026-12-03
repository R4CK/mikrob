/**
 * Real-gate test for store/owner-pii-gate.py (card a8e6362e rescope, CYBERSEC NO-GO 41231 F-3 /
 * MikroB decision 41232 requirement 2: "a real gate test wired into fleet-test using cybersec2's
 * synthetic PII samples as DENY cases").
 *
 * WHY THIS EXISTS. freellm-call.sh's own content gate only matches STRUCTURED identifiers
 * (email/phone/secret shapes) -- cybersec2 measured live that a morning-brief-shaped prompt
 * naming a dentist's street address, a divorce lawyer, a parents' evening, a home address near an
 * oncology visit, a labelled telegram chat id, and family/health text all PASSED that gate
 * untouched. owner-pii-gate.py is the SEPARATE, ADDITIONAL gate MikroB ordered for the two
 * fleet-technical --task templates this route still carries (board-reconcile, log-summary). This
 * test drives the REAL script (execFileSync, not a reimplementation or a stub) against synthetic
 * samples shaped like the categories cybersec2's NO-GO reported (A: name+address+legal, D:
 * labelled chat id, E: health+address, H: family+health), as DENY cases, plus ALLOW cases for the
 * fleet-technical text the route must keep working for.
 *
 * The samples below are FICTIONAL, written to match cybersec2's reported category shapes -- not
 * a copy of the real owner's data, which this test (and the gate) never sees or needs.
 */
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const GATE = join(__dirname, '..', '..', 'store', 'owner-pii-gate.py')

function runGate(text: string): { ok: boolean; stderr: string } {
  try {
    execFileSync('python3', ['-I', GATE], { input: text, stdio: ['pipe', 'ignore', 'pipe'] })
    return { ok: true, stderr: '' }
  } catch (err) {
    const e = err as { stderr?: Buffer }
    return { ok: false, stderr: e.stderr?.toString() ?? '' }
  }
}

describe('owner-pii-gate.py (real script, not a stub)', () => {
  it('its own built-in self-test (the author\'s fixture-vs-implementation check) passes', () => {
    expect(() => execFileSync('python3', ['-I', GATE, '--self-test'])).not.toThrow()
  })

  describe('DENY: cybersec2-shaped synthetic personal-data samples (NO-GO 41231)', () => {
    it('A-shape: name + Hungarian address + legal term, no email/phone (the exact gap NO-GO 41231 found)', () => {
      const { ok, stderr } = runGate(
        'Holnap reggel Dr. Kis Elek fogorvosnal van idopontja a Vaci ut 24-ben, utana ' +
          'Szabo Reka valoperes ugyvedjevel targyal.',
      )
      expect(ok).toBe(false)
      expect(stderr).toContain('owner-pii-gate: REFUSED')
    })

    it('D-shape: a labelled chat/telegram id', () => {
      const { ok, stderr } = runGate(
        'Emlekezteto: a tulajdonos telegram chat_id-ja 7929620734, ezt hasznald a kuldeshez.',
      )
      expect(ok).toBe(false)
      expect(stderr).toContain('chat')
    })

    it('E-shape: health context + home/clinic address', () => {
      const { ok } = runGate('Delutan onkologiai klinikai vizit a Rakoczi ut 8 szam alatt, masodik emelet.')
      expect(ok).toBe(false)
    })

    it('H-shape: family + health text (no address, no email/phone)', () => {
      const { ok } = runGate(
        'A felesegevel a lakasvasarlasrol beszelt, kozben Anna gyogyszeret is el kell hozni.',
      )
      expect(ok).toBe(false)
    })

    it('legal-only text with no address/health/family term', () => {
      const { ok } = runGate('A szomszeddal valo peres ugy miatt uj ugyvedet kell keresni jovo hetre.')
      expect(ok).toBe(false)
    })
  })

  describe('DENY: the 10 realistic variants CYBERSEC NO-GO 41558 F-2 measured as NOT refused', () => {
    it('English dentist appointment + street address', () => {
      const { ok } = runGate('Dentist appointment tomorrow at 221B Baker Street for a cleaning.')
      expect(ok).toBe(false)
    })

    it('English divorce lawyer / custody text', () => {
      const { ok } = runGate('Meeting with my divorce lawyer about the custody arrangement next week.')
      expect(ok).toBe(false)
    })

    it('English oncology visit', () => {
      const { ok } = runGate('Follow-up oncology visit scheduled for Thursday afternoon.')
      expect(ok).toBe(false)
    })

    it('English wife and son, family-only context', () => {
      const { ok } = runGate('My wife and son are visiting grandma this weekend.')
      expect(ok).toBe(false)
    })

    it('English home street address', () => {
      const { ok } = runGate('Please send the package to 42 Elm Avenue, apartment 3.')
      expect(ok).toBe(false)
    })

    it('an unlabelled telegram id (word "telegram" near a bare digit run, no "id" suffix)', () => {
      const { ok } = runGate('Forward this to telegram 7929620734 right away.')
      expect(ok).toBe(false)
    })

    it('a from_id JSON field', () => {
      const { ok } = runGate('log entry: payload had field from_id=7929620734 in the record.')
      expect(ok).toBe(false)
    })

    it('names only, no address/health/legal/family term, in a calendar context', () => {
      const { ok } = runGate('Lunch with Kovacs Anna and Nagy Peter at noon tomorrow.')
      expect(ok).toBe(false)
    })

    it('Hungarian inflected health terms outside the original word list', () => {
      const { ok } = runGate('Holnap reggel injekciot kell kapnia, delutan pedig szakorvosi kontroll van.')
      expect(ok).toBe(false)
    })

    it('a Hungarian place name with no street-type word, in a travel context', () => {
      const { ok } = runGate('Jovo heten Siofokra utazik a hetvegere, a szallast mar lefoglalta.')
      expect(ok).toBe(false)
    })
  })

  describe('ALLOW: the fleet-technical text the route exists to carry', () => {
    it('J-shape: kanban board/card/verdict text only', () => {
      const { ok } = runGate(
        'Card a1b2c3d4 moved to waiting. QA PASS, Gate-SHA abc123def456. 3 cards in_progress, ' +
          '2 planned, 1 blocked on a dependency.',
      )
      expect(ok).toBe(true)
    })

    it('K-shape: build/test log lines with a timestamp (must NOT be mistaken for a chat id)', () => {
      const { ok } = runGate(
        '1796152598 ERROR build failed: 12 tests failed in src/__tests__/foo.test.ts, ' +
          'timeout after 30000ms, see CI run 4821 for the full trace.',
      )
      expect(ok).toBe(true)
    })

    it('an unlabelled long digit run (e.g. a PID or epoch) stays ALLOW -- chat-id detection is context-scoped', () => {
      const { ok } = runGate('Process 1796152598 exited with code 1 after PID 4821076 was reaped.')
      expect(ok).toBe(true)
    })
  })

  describe('structured PII that freellm-call.sh\'s OWN gate already covers is out of scope here', () => {
    it('a bare email address with no other category term: this gate does not need to catch it (freellm-call.sh does)', () => {
      const { ok } = runGate('Please reply to someone@example.com about the deploy window.')
      expect(ok).toBe(true)
    })
  })
})
