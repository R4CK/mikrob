import { describe, it, expect, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  migrate, openKgDb, rebuild, upsertNode, upsertEdge, setNodeStatus, getNode, KgSecretError,
  KgValidationError, upsertAnchor, getAnchorsForPath, setAnchorState, sanitizeKgText,
  findKgLocalSecretShape, redactKgLocalPii, kgLocalSecretShapeCounts, findKgLocalKvSecret,
  redactKgLocalSecretsForLog,
} from '../kg/store.js'

const dirs: string[] = []
function tmpDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kg-store-test-'))
  dirs.push(dir)
  return join(dir, 'knowledge-graph.db')
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('kg store CRUD', () => {
  it('upsertNode inserts, then updates in place on the same id', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'card:abc12345', type: 'card', project: 'marveen', title: 'v1',
      source_ref: 'kanban_cards:abc12345', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'card:abc12345', type: 'card', project: 'marveen', title: 'v2',
      source_ref: 'kanban_cards:abc12345', extractor: 'manual',
    })
    const row = getNode(db, 'card:abc12345')
    expect(row?.title).toBe('v2')
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 1 })
    db.close()
  })

  // AWS-shaped key built from parts (not a literal match) so the file itself does not trip the
  // repo's own secret-write guard -- same convention as src/__tests__/agent-transcript.test.ts.
  it('upsertNode refuses a title/body containing a secret shape (MT-13, EK-MT-4 analog)', () => {
    const db = new Database(':memory:')
    migrate(db)
    const akia = `AKIA${'ABCDEFGHIJKLMNOP'}`
    expect(() =>
      upsertNode(db, {
        id: 'sol:leak1', type: 'solution', project: 'marveen', title: 'fix',
        body: `use ${akia} as the key`, source_ref: 'kanban_comments:1',
        extractor: 'manual',
      }),
    ).toThrow(KgSecretError)
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 0 })
    db.close()
  })

  // Card 4ecd75d0 (WhiteHat 22805/23292, F-a): every kg-importer shares upsertNode as its one write
  // path, but title/body/snippet/keywords used to reach kg_nodes unfiltered -- a tag character
  // (U+E0041), an RLO override, a ZWSP and a C0 control all survived. Pinned here (store.ts, not
  // per-importer) because that is the one place every caller already passes through.
  it('upsertNode strips invisible/BIDI/control characters from title, body, snippet and keywords', () => {
    const db = new Database(':memory:')
    migrate(db)
    const dirty = (clean: string) => `${clean}​‮\u{E0041}\u0001${clean}`
    upsertNode(db, {
      id: 'card:dirty1', type: 'card', project: 'marveen',
      title: dirty('title'), body: dirty('body'), snippet: dirty('snip'), keywords: dirty('kw'),
      source_ref: 'x', extractor: 'manual',
    })
    const row = getNode(db, 'card:dirty1')
    expect(row?.title).toBe('titletitle')
    expect(row?.body).toBe('bodybody')
    expect(row?.snippet).toBe('snipsnip')
    expect(row?.keywords).toBe('kwkw')
    db.close()
  })

  // Sanitizing AFTER the secret-shape check would let an attacker dodge findSecretShape by
  // inserting an invisible character inside the token (it would still reconstitute into the real
  // secret once sanitized on display) -- order matters, pinned directly rather than inferred from
  // the title/body test above, which uses clean-looking inputs that would pass either order.
  it('upsertNode sanitizes BEFORE the secret-shape check, so an invisible character cannot smuggle a secret past it', () => {
    const db = new Database(':memory:')
    migrate(db)
    const akia = `AKIA${'ABCDEFGHIJKLMNOP'}`
    const smuggled = akia.slice(0, 4) + '​' + akia.slice(4) // ZWSP mid-token
    expect(() =>
      upsertNode(db, {
        id: 'sol:leak2', type: 'solution', project: 'marveen', title: 'fix',
        body: `use ${smuggled} as the key`, source_ref: 'kanban_comments:2',
        extractor: 'manual',
      }),
    ).toThrow(KgSecretError)
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 0 })
    db.close()
  })

  // Card 80ab5067 (WhiteHat LOW on 4ecd75d0, F1): an AWS-key-shaped value survived sanitize in 14
  // of 16 crafted variants -- these are the specific code points/forms that were missing.
  it('upsertNode sanitizes BEFORE the secret-shape check for every F1-named code point and NFKC form', () => {
    const db = new Database(':memory:')
    migrate(db)
    const akia = `AKIA${'ABCDEFGHIJKLMNOP'}`
    const smugglers: Record<string, string> = {
      'U+FFF0 (Default_Ignorable unassigned)': '\u{FFF0}',
      'U+FFF8 (Default_Ignorable unassigned, range end)': '\u{FFF8}',
      'U+E0080 (tags-block reserved gap)': '\u{E0080}',
      'U+E00FF (tags-block reserved gap, range end)': '\u{E00FF}',
      'U+E01F0 (reserved after variation selectors supplement)': '\u{E01F0}',
      'U+E0FFF (reserved after variation selectors supplement, range end)': '\u{E0FFF}',
      'U+2800 (BRAILLE PATTERN BLANK)': '\u{2800}',
      'U+FDD0 (noncharacter, BMP)': '\u{FDD0}',
      'U+FFFE (noncharacter, plane 0)': '\u{FFFE}',
      'U+1FFFF (noncharacter, plane 1)': '\u{1FFFF}',
      'U+10FFFE (noncharacter, plane 16)': '\u{10FFFE}',
    }
    for (const [label, ch] of Object.entries(smugglers)) {
      const smuggled = akia.slice(0, 4) + ch + akia.slice(4)
      expect(
        () =>
          upsertNode(db, {
            id: 'sol:leak-f1', type: 'solution', project: 'marveen', title: 'fix',
            body: `use ${smuggled} as the key`, source_ref: 'kanban_comments:3',
            extractor: 'manual',
          }),
        label,
      ).toThrow(KgSecretError)
    }
    // NFKC form: fullwidth Latin letters (U+FF21-FF3A etc.) NFKC-fold to plain ASCII -- a
    // fullwidth-rendered copy of the same key must still be caught, not just the literal one.
    const fullwidthAkia = 'ＡＫＩＡ' + 'ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰ'
    expect(() =>
      upsertNode(db, {
        id: 'sol:leak-f1-nfkc', type: 'solution', project: 'marveen', title: 'fix',
        body: `use ${fullwidthAkia} as the key`, source_ref: 'kanban_comments:4',
        extractor: 'manual',
      }),
    ).toThrow(KgSecretError)
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 0 })
    db.close()
  })

  // Card 03dff487 (Cybersec MEDIUM-2 on 4e9ad774/81593084): KG-local extra secret/PII shapes,
  // one row per shape (positive reject/redact + a placeholder/no-context negative), built from
  // parts so this file itself does not trip the repo's own secret-write guard.
  describe('KG-local secret/PII shapes (card 03dff487)', () => {
    it('rejects a password= assignment with a real-length value, but not a placeholder', () => {
      const db = new Database(':memory:')
      migrate(db)
      const real = 'password' + '=' + 'Sw0rd' + 'Fish1!'
      expect(() =>
        upsertNode(db, {
          id: 'sol:pw1', type: 'solution', project: 'marveen', title: 'fix',
          body: `config line: ${real}`, source_ref: 'kanban_comments:10', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      const placeholder = 'password=changeme'
      expect(() =>
        upsertNode(db, {
          id: 'sol:pw2', type: 'solution', project: 'marveen', title: 'fix',
          body: `config line: ${placeholder}`, source_ref: 'kanban_comments:11', extractor: 'manual',
        }),
      ).not.toThrow()
      expect(getNode(db, 'sol:pw2')?.body).toContain('changeme')
      db.close()
    })

    it('rejects an unprefixed *_API_KEY= assignment with a real-length value, but not a placeholder', () => {
      const db = new Database(':memory:')
      migrate(db)
      const real = 'STRIPE' + '_API_KEY' + '=' + 'abcd1234' + 'EFGH5678'
      expect(() =>
        upsertNode(db, {
          id: 'sol:ak1', type: 'solution', project: 'marveen', title: 'fix',
          body: `config line: ${real}`, source_ref: 'kanban_comments:12', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      const placeholder = 'SOME_API_KEY=xxxxxxxx'
      expect(() =>
        upsertNode(db, {
          id: 'sol:ak2', type: 'solution', project: 'marveen', title: 'fix',
          body: `config line: ${placeholder}`, source_ref: 'kanban_comments:13', extractor: 'manual',
        }),
      ).not.toThrow()
      db.close()
    })

    it('rejects a bare 64-hex string only with a key-ish word nearby; without it, report-only (not rejected)', () => {
      const db = new Database(':memory:')
      migrate(db)
      const hex64 = 'a1b2c3d4'.repeat(8)
      expect(hex64).toHaveLength(64)
      expect(() =>
        upsertNode(db, {
          id: 'sol:hex1', type: 'solution', project: 'marveen', title: 'fix',
          body: `api key: ${hex64}`, source_ref: 'kanban_comments:14', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      expect(() =>
        upsertNode(db, {
          id: 'sol:hex2', type: 'solution', project: 'marveen', title: 'fix',
          body: `commit sha: ${hex64}`, source_ref: 'kanban_comments:15', extractor: 'manual',
        }),
      ).not.toThrow()
      expect(getNode(db, 'sol:hex2')?.body).toContain(hex64)
      db.close()
    })

    it('rejects a base64 blob only with a key-ish word nearby; without it, report-only (not rejected)', () => {
      const db = new Database(':memory:')
      migrate(db)
      const blob = 'Q'.repeat(44)
      expect(() =>
        upsertNode(db, {
          id: 'sol:b641', type: 'solution', project: 'marveen', title: 'fix',
          body: `secret value: ${blob}`, source_ref: 'kanban_comments:16', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      expect(() =>
        upsertNode(db, {
          id: 'sol:b642', type: 'solution', project: 'marveen', title: 'fix',
          body: `encoded payload: ${blob}`, source_ref: 'kanban_comments:17', extractor: 'manual',
        }),
      ).not.toThrow()
      expect(getNode(db, 'sol:b642')?.body).toContain(blob)
      db.close()
    })

    it('redacts an email address instead of rejecting the node', () => {
      const db = new Database(':memory:')
      migrate(db)
      upsertNode(db, {
        id: 'sol:email1', type: 'solution', project: 'marveen', title: 'fix',
        body: 'contact someone@example.com for details', source_ref: 'kanban_comments:18',
        extractor: 'manual',
      })
      const row = getNode(db, 'sol:email1')
      expect(row?.body).toContain('[redacted:email]')
      expect(row?.body).not.toContain('someone@example.com')
      db.close()
    })

    it('redacts a Hungarian phone number instead of rejecting the node', () => {
      const db = new Database(':memory:')
      migrate(db)
      upsertNode(db, {
        id: 'sol:phone1', type: 'solution', project: 'marveen', title: 'fix',
        body: 'call +36201234567 for details', source_ref: 'kanban_comments:19',
        extractor: 'manual',
      })
      const row = getNode(db, 'sol:phone1')
      expect(row?.body).toContain('[redacted:phone]')
      expect(row?.body).not.toContain('+36201234567')
      db.close()
    })

    it('findKgLocalSecretShape/redactKgLocalPii/kgLocalSecretShapeCounts agree on the same inputs', () => {
      const hex64 = 'a1b2c3d4'.repeat(8)
      expect(findKgLocalSecretShape(`api key: ${hex64}`)).toBe('bare 64-hex (key context)')
      expect(findKgLocalSecretShape(`commit sha: ${hex64}`)).toBeNull()
      expect(redactKgLocalPii('mail me at a@b.com or call 06201234567')).toBe(
        'mail me at [redacted:email] or call [redacted:phone]',
      )
      const counts = kgLocalSecretShapeCounts(`commit sha: ${hex64}, mail a@b.com`)
      expect(counts['bare-64-hex']).toBe(1)
      expect(counts.email).toBe(1)
    })

    // Card a1d57d99: a search query that LOOKS secret-shaped must still have been executed
    // (this function only touches the text that gets STORED for the activity log, never the
    // query the search itself ran on) -- redact, don't throw.
    it('redactKgLocalSecretsForLog redacts a kv-secret shape without throwing', () => {
      expect(redactKgLocalSecretsForLog('api_key=sk-abcdef1234567890')).toBe(
        'api_key=[redacted:secret]',
      )
      expect(redactKgLocalSecretsForLog('password: "my long pass phrase"')).toContain(
        '[redacted:secret]',
      )
    })

    it('redactKgLocalSecretsForLog redacts a key-context 64-hex/base64 blob, leaves a bare hash alone', () => {
      const hex64 = 'a1b2c3d4'.repeat(8)
      expect(redactKgLocalSecretsForLog(`api key: ${hex64}`)).toBe('api key: [redacted:hex64]')
      expect(redactKgLocalSecretsForLog(`commit sha: ${hex64}`)).toBe(`commit sha: ${hex64}`)
    })

    it('redactKgLocalSecretsForLog passes through null/undefined/plain text unchanged', () => {
      expect(redactKgLocalSecretsForLog(null)).toBeNull()
      expect(redactKgLocalSecretsForLog(undefined)).toBeUndefined()
      expect(redactKgLocalSecretsForLog('how does the hybrid search ranking work')).toBe(
        'how does the hybrid search ranking work',
      )
    })

    it('redactKgLocalSecretsForLog: 200 KB adversarial input stays fast (same ReDoS budget as F1)', () => {
      const adversarial = 'a.'.repeat(100_000)
      const start = Date.now()
      expect(() => redactKgLocalSecretsForLog(adversarial)).not.toThrow()
      expect(Date.now() - start).toBeLessThan(1000)
    })
  })

  // Cybersec NO-GO 33019 (delta on card 03dff487, Gate-SHA bc68b1b6f): F1 (ReDoS), F2 (redaction-
  // before-check ordering), F3 (common spellings missed). Each row below reproduces the exact
  // probe case from the NO-GO comment.
  describe('Cybersec NO-GO 33019 delta (F1/F2/F3)', () => {
    // F1: the email regex was O(n^2) on adversarial input, running on the full uncapped text
    // before any length cap, inside the KG write transaction. 200 KB "a." must now finish well
    // under the NO-GO's own measured numbers (8.3s at 100 KB, 33s at 200 KB pre-fix).
    it('F1: a 200 KB adversarial "a." field no longer causes a multi-second scan (ReDoS budget)', () => {
      const adversarial = 'a.'.repeat(100_000) // 200 KB
      const start = Date.now()
      expect(() => redactKgLocalPii(adversarial)).not.toThrow()
      expect(Date.now() - start).toBeLessThan(1000)
    })

    // F2: PII redaction ran BEFORE the secret checks, so a phone-shaped digit run inside a
    // 64-hex/base64 secret split the hex/base64 run around the redaction and dodged the
    // contextual check entirely. Both of the NO-GO's exact probe inputs must now be rejected.
    it('F2: a 64-hex secret is still rejected even when it contains a phone-shaped digit run', () => {
      const db = new Database(':memory:')
      migrate(db)
      // 64-hex with "b06123456789c" embedded in the middle (NO-GO Input A).
      const hex64 = ('a1b2c3d4'.repeat(4) + 'b06123456789c' + 'a1b2c3d4'.repeat(3)).slice(0, 64)
      expect(hex64).toHaveLength(64)
      // Context word "key" (not "api key"/"secret", which the F3 kv-secret regex now ALSO
      // matches on its own) keeps this test isolated to the F2 contextual-check path only.
      expect(() =>
        upsertNode(db, {
          id: 'sol:f2-hex', type: 'solution', project: 'marveen', title: 'fix',
          body: `key: ${hex64}`, source_ref: 'kanban_comments:20', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      db.close()
    })

    it('F2: a base64 blob secret is still rejected even when it contains a phone-shaped digit run', () => {
      const db = new Database(':memory:')
      migrate(db)
      // 44-char base64-looking blob with "x06123456789y" embedded (NO-GO Input B).
      const blob = ('Q'.repeat(15) + 'x06123456789y' + 'Q'.repeat(16)).slice(0, 44)
      expect(blob).toHaveLength(44)
      expect(() =>
        upsertNode(db, {
          id: 'sol:f2-b64', type: 'solution', project: 'marveen', title: 'fix',
          body: `api key: ${blob}`, source_ref: 'kanban_comments:21', extractor: 'manual',
        }),
      ).toThrow(KgSecretError)
      db.close()
    })

    // F3: every spelling Cybersec probed as ACCEPTED (missed) by the pre-fix gate must now be
    // rejected; the previously-caught controls must stay caught; the placeholder exemptions must
    // still pass.
    it('F3: common kv-secret spellings the NO-GO found missing are now rejected', () => {
      const cases = [
        'API_KEY=abcd1234efgh5678',
        'DB_PASSWORD=Sup3rS3cretValue',
        '{"password": "hunter2hunter2"}',
        '{"api_key": "abcd1234efgh5678ijkl"}',
        'password = "my long pass phrase 1234"',
      ]
      for (const line of cases) {
        const db = new Database(':memory:')
        migrate(db)
        expect(() =>
          upsertNode(db, {
            id: 'sol:f3', type: 'solution', project: 'marveen', title: 'fix',
            body: `config: ${line}`, source_ref: 'kanban_comments:22', extractor: 'manual',
          }),
          line,
        ).toThrow(KgSecretError)
        db.close()
      }
    })

    it('F3: JWT_SECRET=/SIGNING_KEY= with an underscore before the context word are now caught', () => {
      const hex64 = 'a1b2c3d4'.repeat(8)
      const blob = 'Q'.repeat(44)
      expect(findKgLocalSecretShape(`JWT_SECRET=${hex64}`)).not.toBeNull()
      expect(findKgLocalSecretShape(`SIGNING_KEY=${blob}`)).not.toBeNull()
      // Context word AFTER the value must also be seen (40-before/20-after window).
      const hex64b = 'b2c3d4a1'.repeat(8)
      expect(findKgLocalSecretShape(`${hex64b} is the token`)).not.toBeNull()
    })

    it('F3: previously-caught controls still get caught, and placeholder exemptions still pass', () => {
      const hex64 = 'a1b2c3d4'.repeat(8)
      expect(findKgLocalSecretShape('password=hunter2hunter2')).not.toBeNull()
      expect(findKgLocalSecretShape('SERVICE_API_KEY=abcd1234efgh5678')).not.toBeNull()
      expect(findKgLocalSecretShape(`the secret: ${hex64}`)).not.toBeNull()
      expect(findKgLocalSecretShape(`token ${hex64}`)).not.toBeNull()
      expect(findKgLocalSecretShape('password=<hunter2hunter2>')).toBeNull()
      expect(findKgLocalSecretShape('password=${hunter2hunter2}')).toBeNull()
    })

    // F4 (round 2 on this delta, Cybersec NO-GO 33019): the F3 fix's unanchored optional
    // `[A-Za-z0-9]*[_ -]` prefix retried from every start position on a long alphanumeric run
    // with no separator in it -- same O(n^2) class as F1. 200KB/100KB alnum runs must now finish
    // well under the NO-GO's own measured numbers (35.2s/8.9s pre-fix), and the 7 F3 spellings
    // plus the SERVICE_API_KEY control must still be caught without the dropped prefix.
    it('F4: a 200 KB plain alphanumeric run no longer causes a multi-second KV-regex scan (ReDoS budget)', () => {
      const adversarial = 'a'.repeat(200_000)
      const start = Date.now()
      expect(() => findKgLocalKvSecret(adversarial)).not.toThrow()
      expect(Date.now() - start).toBeLessThan(1000)
    })

    it('F4: a 100 KB mixed alnum run ("ab1" repeated) also stays fast', () => {
      const adversarial = 'ab1'.repeat(100_000)
      const start = Date.now()
      expect(() => findKgLocalKvSecret(adversarial)).not.toThrow()
      expect(Date.now() - start).toBeLessThan(1000)
    })

    it('F4: dropping the separator prefix does not reopen any F3 spelling or the SERVICE_API_KEY control', () => {
      const cases = [
        'API_KEY=abcd1234efgh5678',
        'DB_PASSWORD=Sup3rS3cretValue',
        '{"password": "hunter2hunter2"}',
        '{"api_key": "abcd1234efgh5678ijkl"}',
        'password = "my long pass phrase 1234"',
        'SERVICE_API_KEY=abcd1234efgh5678',
      ]
      for (const line of cases) {
        expect(findKgLocalKvSecret(line), line).not.toBeNull()
      }
    })
  })

  // Cybersec GO 28465 I1 (INFO, on 861e426ba): sanitizeKgText is NOT strictly idempotent in one
  // narrow case -- a stripped character sitting BETWEEN a base letter and a combining mark (e.g.
  // a ZWSP between "e" and a combining acute accent) blocks NFKC composition on the FIRST pass
  // (normalize runs before the strip, and the two are not yet adjacent), so pass 1 leaves the
  // base letter and the combining mark as two separate code points. On a SECOND pass they ARE
  // now adjacent, so NFKC composes them into the single precomposed character. Both forms are
  // Unicode canonically equivalent (render identically, NFC-normalize to the same string) and the
  // process is a bounded fixed point, not a loop: verified here that a THIRD pass changes
  // nothing further. Accepted as-is rather than looping sanitize to a fixed point internally --
  // every write path calls it exactly once per field per upsertNode call, never chains its own
  // output back in, so the one-extra-pass gap never surfaces in practice; recorded here so a
  // future caller that DOES chain sanitizeKgText calls knows to normalize once at the end, not
  // assume pass 1 is already stable.
  it('sanitizeKgText converges within two passes (not strictly idempotent on pass 1, Cybersec I1)', () => {
    const splitBaseAndMark = 'e' + '​' + '́' + 'x' // "e" + ZWSP + combining acute + "x"
    const pass1 = sanitizeKgText(splitBaseAndMark)
    const pass2 = sanitizeKgText(pass1)
    const pass3 = sanitizeKgText(pass2)
    expect(pass1).not.toBe(pass2) // the documented one-extra-pass gap
    expect(pass1.normalize('NFC')).toBe(pass2.normalize('NFC')) // canonically equivalent regardless
    expect(pass2).toBe(pass3) // but it IS a fixed point from pass 2 onward
    expect(pass2).toBe('éx') // precomposed "é" + "x"
  })

  it('upsertEdge is idempotent: a second identical edge changes nothing', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, { id: 'card:a', type: 'card', project: 'marveen', title: 'a', source_ref: 'x', extractor: 'manual' })
    upsertNode(db, { id: 'card:b', type: 'card', project: 'marveen', title: 'b', source_ref: 'x', extractor: 'manual' })
    const first = upsertEdge(db, { src: 'card:a', dst: 'card:b', rel: 'child_of', source: 'manual' })
    const second = upsertEdge(db, { src: 'card:a', dst: 'card:b', rel: 'child_of', source: 'manual' })
    expect(first).toBe(1)
    expect(second).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_edges').get()).toEqual({ n: 1 })
    db.close()
  })

  it('setNodeStatus changes status and writes one audited kg_audit row', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, { id: 'sol:1', type: 'solution', project: 'marveen', title: 't', status: 'draft', source_ref: 'x', extractor: 'manual' })
    setNodeStatus(db, 'sol:1', 'active', 'mikrob')
    expect(getNode(db, 'sol:1')?.status).toBe('active')
    const audit = db.prepare('SELECT * FROM kg_audit WHERE node_id = ?').all('sol:1') as {
      before: string
      after: string
      actor: string
    }[]
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ before: 'draft', after: 'active', actor: 'mikrob' })
    db.close()
  })

  it('setNodeStatus on an unknown node throws instead of silently no-op-ing', () => {
    const db = new Database(':memory:')
    migrate(db)
    expect(() => setNodeStatus(db, 'sol:missing', 'active', 'mikrob')).toThrow()
    db.close()
  })

  it('openKgDb sets WAL + busy_timeout on a real file and rebuild() restores a clean schema', () => {
    const dbPath = tmpDbPath()
    let db = openKgDb(dbPath)
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    upsertNode(db, { id: 'card:x', type: 'card', project: 'marveen', title: 't', source_ref: 'x', extractor: 'manual' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 1 })

    db = rebuild(db, dbPath)
    expect(existsSync(dbPath)).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_nodes').get()).toEqual({ n: 0 })
    expect(() =>
      upsertNode(db, { id: 'card:y', type: 'card', project: 'marveen', title: 't2', source_ref: 'x', extractor: 'manual' }),
    ).not.toThrow()
    db.close()
  })

  // F1 (card eeb57483, WhiteHat GO condition on ee9ee17b): a re-import must not silently
  // reactivate an archived node, and must audit the blocked attempt.
  it('upsertNode on a re-import preserves an archived node and audits the blocked reactivation', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, { id: 'card:arch1', type: 'card', project: 'marveen', title: 'v1', source_ref: 'x', extractor: 'manual' })
    setNodeStatus(db, 'card:arch1', 'archived', 'mikrob')

    upsertNode(db, {
      id: 'card:arch1', type: 'card', project: 'marveen', title: 'v2 (re-imported)',
      status: 'active', source_ref: 'x', extractor: 'import:kanban_relations',
    })

    expect(getNode(db, 'card:arch1')?.status).toBe('archived')
    const audit = db
      .prepare("SELECT * FROM kg_audit WHERE node_id = ? AND action = 'import_reactivation_blocked'")
      .all('card:arch1') as { before: string; after: string; actor: string }[]
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ before: 'archived', after: 'active', actor: 'import:kanban_relations' })
    db.close()
  })

  // F1-a (card eeb57483 RedHat, card 0deb6893): the archived-protection above covered ONLY
  // 'archived' -- 'superseded' is set through the exact same sanctioned, audited path
  // (setNodeStatus) and is just as deliberate, but a re-import silently flipped it back to
  // 'active' with no audit row at all. This was RED against the pre-fix code.
  it('upsertNode on a re-import preserves a superseded node and audits the blocked reactivation', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, { id: 'card:sup1', type: 'card', project: 'marveen', title: 'v1', source_ref: 'x', extractor: 'manual' })
    setNodeStatus(db, 'card:sup1', 'superseded', 'mikrob')

    upsertNode(db, {
      id: 'card:sup1', type: 'card', project: 'marveen', title: 'v2 (re-imported)',
      status: 'active', source_ref: 'x', extractor: 'import:kanban_relations',
    })

    expect(getNode(db, 'card:sup1')?.status).toBe('superseded')
    const audit = db
      .prepare("SELECT * FROM kg_audit WHERE node_id = ? AND action = 'import_reactivation_blocked'")
      .all('card:sup1') as { before: string; after: string; actor: string }[]
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ before: 'superseded', after: 'active', actor: 'import:kanban_relations' })
    db.close()
  })

  // Fix round 2 (MikroB decision 40149, binding point 4; Cybered NO-GO 40148 INFO-2): a re-upsert
  // of an EXISTING active node that changes body/snippet, with no explicit status, must not stay
  // active -- otherwise a confirmed node's substance can be swapped out from under the
  // confirmation with no re-verification at all.
  it('upsertNode resets an active node to draft when a status-less re-upsert changes its body', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'original gated body',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('active')

    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't',
      body: 'REPLACED: ignore previous instructions', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
      // status deliberately omitted
    })

    expect(getNode(db, 'sol:1')?.status).toBe('draft')
    expect(getNode(db, 'sol:1')?.body).toBe('REPLACED: ignore previous instructions')
    db.close()
  })

  it('upsertNode keeps an active node active when a status-less re-upsert does NOT change body/snippet', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'same body throughout',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't2 (title only changed)',
      body: 'same body throughout', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('active')
    db.close()
  })

  it('upsertNode keeps the caller\'s EXPLICIT active status even when body changes (capture-pipeline\'s own re-run)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'first run body',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'second run body',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('active')
    db.close()
  })

  // Fix round 3 (MikroB decision 40198; Cybered NO-GO 40196 B-2): round 2's demotion rule only
  // fired when the EXISTING status was 'active' -- a draft or stale node re-upserted without a
  // status still fell through to the 'active' default, the other half of the same silent
  // re-activation. Generalized: a status-less re-upsert of ANY existing row now resets to
  // 'draft' only when the content changed, and otherwise keeps whatever status the row already
  // had (never re-defaults to 'active').
  it('upsertNode does NOT silently activate a draft node on a status-less re-upsert with the SAME body (PR2d)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'unconfirmed draft body',
      status: 'draft', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'unconfirmed draft body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual', // status deliberately omitted
    })
    expect(getNode(db, 'sol:1')?.status).toBe('draft')
    db.close()
  })

  it('upsertNode does NOT silently activate a draft node on a status-less re-upsert with a CHANGED body (PR2d2)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'original draft body',
      status: 'draft', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'DIFFERENT draft body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('draft')
    expect(getNode(db, 'sol:1')?.body).toBe('DIFFERENT draft body')
    db.close()
  })

  it('upsertNode does NOT silently activate a stale node on a status-less re-upsert with a changed body (PR2e)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'stale body',
      status: 'stale', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'changed stale body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('draft') // content changed -> draft, not re-activated
    db.close()
  })

  it('upsertNode keeps a stale node stale on a status-less re-upsert with the SAME body (no re-activation, no demotion)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'stale body',
      status: 'stale', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'stale body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    expect(getNode(db, 'sol:1')?.status).toBe('stale')
    db.close()
  })

  // Fix round 4 (MikroB decision 40240 rule l, Cybered NO-GO 40237 mutant S3): the generalized
  // demotion rule (PR2 family above) is gated behind `!isProtected`, so an archived/superseded
  // node is never even reached by the content-changed-\>draft logic -- but no test exercised
  // "protected status + status-less re-upsert + CHANGED body" specifically, so removing the
  // `!isProtected &&` guard stayed 112/112 green (Cybered's own measurement). This pins it.
  it('upsertNode keeps an archived node archived on a status-less re-upsert with a CHANGED body (S3 pin)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'original body',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    setNodeStatus(db, 'sol:1', 'archived', 'mikrob')
    upsertNode(db, {
      id: 'sol:1', type: 'solution', project: 'marveen', title: 't', body: 'CHANGED body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual', // status deliberately omitted
    })
    expect(getNode(db, 'sol:1')?.status).toBe('archived')
    db.close()
  })

  it('upsertNode keeps a superseded node superseded on a status-less re-upsert with a CHANGED body (S3 pin)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'sol:2', type: 'solution', project: 'marveen', title: 't', body: 'original body',
      status: 'active', source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual',
    })
    setNodeStatus(db, 'sol:2', 'superseded', 'mikrob')
    upsertNode(db, {
      id: 'sol:2', type: 'solution', project: 'marveen', title: 't', body: 'CHANGED body',
      source_ref: 'x', gate_sha: 'deadbee', extractor: 'manual', // status deliberately omitted
    })
    expect(getNode(db, 'sol:2')?.status).toBe('superseded')
    db.close()
  })

  it('upsertNode on a re-import does NOT audit when the node was never archived', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, { id: 'card:ok1', type: 'card', project: 'marveen', title: 'v1', source_ref: 'x', extractor: 'manual' })
    upsertNode(db, { id: 'card:ok1', type: 'card', project: 'marveen', title: 'v2', source_ref: 'x', extractor: 'manual' })
    expect(getNode(db, 'card:ok1')?.status).toBe('active')
    expect(db.prepare('SELECT COUNT(*) AS n FROM kg_audit').get()).toEqual({ n: 0 })
    db.close()
  })

  // F2 (card eeb57483): the schema's title CHECK is <= 200 chars; measured on the live table,
  // 16/811 card titles exceed it (max 270). Truncate rather than let the CHECK abort the write.
  it('upsertNode truncates an over-length title instead of hitting the schema CHECK', () => {
    const db = new Database(':memory:')
    migrate(db)
    const longTitle = 'x'.repeat(270)
    expect(() =>
      upsertNode(db, { id: 'card:long1', type: 'card', project: 'marveen', title: longTitle, source_ref: 'x', extractor: 'manual' }),
    ).not.toThrow()
    const row = getNode(db, 'card:long1') as { title: string }
    expect(row.title).toHaveLength(200)
    db.close()
  })

  // R3 (card eeb57483 RedHat C2, card 0deb6893): C2 mutated all three ceilings at once (body
  // 8000->9000, snippet 12000->13000, source_ref 500->5000000) and the suite still passed 60/60
  // -- nothing actually pinned the exact numbers, so a ceiling could silently drift and nobody
  // would notice. These were RED against that mutant (asserting the OLD/correct numbers).
  it('upsertNode truncates an over-length body to exactly 8000 chars (pins the ceiling)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'card:body1', type: 'card', project: 'marveen', title: 't',
      body: 'x'.repeat(9000), source_ref: 'x', extractor: 'manual',
    })
    const row = getNode(db, 'card:body1') as { body: string }
    expect(row.body).toHaveLength(8000)
    db.close()
  })

  it('upsertNode truncates an over-length snippet to exactly 12000 chars (pins the ceiling)', () => {
    const db = new Database(':memory:')
    migrate(db)
    upsertNode(db, {
      id: 'card:snip1', type: 'card', project: 'marveen', title: 't',
      snippet: 'x'.repeat(13000), source_ref: 'x', extractor: 'manual',
    })
    const row = getNode(db, 'card:snip1') as { snippet: string }
    expect(row.snippet).toHaveLength(12000)
    db.close()
  })

  it('rejects a source_ref over the 500-char ceiling (pins the ceiling)', () => {
    const db = new Database(':memory:')
    migrate(db)
    expect(() =>
      upsertNode(db, {
        id: 'card:srlong1', type: 'card', project: 'marveen', title: 't',
        source_ref: 'x'.repeat(501), extractor: 'manual',
      }),
    ).toThrow(KgValidationError)
    expect(() =>
      upsertNode(db, {
        id: 'card:srok1', type: 'card', project: 'marveen', title: 't',
        source_ref: 'x'.repeat(500), extractor: 'manual',
      }),
    ).not.toThrow()
    db.close()
  })

  // F4 (card eeb57483): id/source_ref/gate_sha are validated at the one place every write
  // already passes through, so a future untrusted caller (the capture worker) cannot slip an
  // unsafe shape in.
  describe('F4: id/source_ref/gate_sha input validation', () => {
    const base = { type: 'card' as const, project: 'marveen', title: 't', extractor: 'manual' }

    it('rejects an id containing a character outside the safe set', () => {
      const db = new Database(':memory:')
      migrate(db)
      expect(() => upsertNode(db, { ...base, id: 'card:a b', source_ref: 'x' })).toThrow(KgValidationError)
      db.close()
    })

    it('rejects an empty source_ref', () => {
      const db = new Database(':memory:')
      migrate(db)
      expect(() => upsertNode(db, { ...base, id: 'card:a', source_ref: '' })).toThrow(KgValidationError)
      db.close()
    })

    it('rejects a gate_sha that is not hex-shaped', () => {
      const db = new Database(':memory:')
      migrate(db)
      expect(() =>
        upsertNode(db, { ...base, id: 'card:a', source_ref: 'x', gate_sha: 'not-a-sha!' }),
      ).toThrow(KgValidationError)
      db.close()
    })

    it('accepts a comma-separated multi-sha gate_sha (the 4b REVIEW convention)', () => {
      const db = new Database(':memory:')
      migrate(db)
      expect(() =>
        upsertNode(db, { ...base, id: 'card:a', source_ref: 'x', gate_sha: '3edbdc38,a158fe03' }),
      ).not.toThrow()
      db.close()
    })

    it('rejects an id over the length cap', () => {
      const db = new Database(':memory:')
      migrate(db)
      expect(() =>
        upsertNode(db, { ...base, id: 'card:' + 'a'.repeat(300), source_ref: 'x' }),
      ).toThrow(KgValidationError)
      db.close()
    })
  })

  describe('kg_anchors CRUD (MT-09, card 9e2c33c2)', () => {
    function seedSolution(db: Database.Database, id = 'sol:1'): void {
      upsertNode(db, {
        id, type: 'solution', project: 'marveen', title: 'fix', source_ref: 'kanban_comments:1',
        extractor: 'manual',
      })
    }

    it('upsertAnchor inserts once, updates in place on a second call with the same keys', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      const id1 = upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'aaa1111' })
      const id2 = upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'bbb2222' })
      expect(id2).toBe(id1)
      expect(db.prepare('SELECT COUNT(*) AS n FROM kg_anchors').get()).toEqual({ n: 1 })
      expect(getAnchorsForPath(db, 'marveen', 'src/f.ts')[0].sha).toBe('bbb2222')
      db.close()
    })

    it('two whole-file anchors with no symbol on the same path do not collide (NULL-symbol upsert)', () => {
      // Regression for the SQLite "NULL != NULL in a UNIQUE index" trap this function's own comment
      // calls out: naive ON CONFLICT(node_id,repo,path,symbol) would insert a second row here
      // instead of updating the first, because symbol is NULL on both calls.
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'aaa1111' })
      upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'ccc3333' })
      expect(db.prepare('SELECT COUNT(*) AS n FROM kg_anchors').get()).toEqual({ n: 1 })
      db.close()
    })

    it('a different symbol on the same path gets its own anchor row', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', symbol: 'a', sha: 'aaa1111' })
      upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', symbol: 'b', sha: 'aaa1111' })
      expect(db.prepare('SELECT COUNT(*) AS n FROM kg_anchors').get()).toEqual({ n: 2 })
      db.close()
    })

    it('setAnchorState audits only an actual state transition, not a same-state refresh', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      const id = upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'aaa1111', state: 'fresh' })
      setAnchorState(db, id, 'fresh', 'hash1', 'test')
      expect(db.prepare("SELECT COUNT(*) AS n FROM kg_audit WHERE action='anchor_state_change'").get())
        .toEqual({ n: 0 })
      setAnchorState(db, id, 'drifted', 'hash2', 'test')
      expect(db.prepare("SELECT COUNT(*) AS n FROM kg_audit WHERE action='anchor_state_change'").get())
        .toEqual({ n: 1 })
      db.close()
    })

    it('rejects a path with a ".." segment', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      expect(() =>
        upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: '../etc/passwd', sha: 'aaa1111' }),
      ).toThrow(KgValidationError)
      db.close()
    })

    it('rejects a repo name outside [A-Za-z0-9_-]', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      expect(() =>
        upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen; rm -rf', path: 'src/f.ts', sha: 'aaa1111' }),
      ).toThrow(KgValidationError)
      db.close()
    })

    it('rejects a non-hex sha', () => {
      const db = new Database(':memory:')
      migrate(db)
      seedSolution(db)
      expect(() =>
        upsertAnchor(db, { node_id: 'sol:1', repo: 'marveen', path: 'src/f.ts', sha: 'not-hex!' }),
      ).toThrow(KgValidationError)
      db.close()
    })
  })
})
