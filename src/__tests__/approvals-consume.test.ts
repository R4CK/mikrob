import { describe, it, expect, beforeEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  initDatabase, getDb, createApproval, resolveApproval, getApproval, consumeEmailSendApproval, listApprovalEvents,
} from '../db.js'
import { tryHandleApprovals, approvalWindowSeconds, isConsumerName, isMessageId } from '../web/routes/approvals.js'
import type { RouteContext } from '../web/routes/types.js'

// f2c5edb0: a sender the email approval gate cannot see (a script that mails
// from another host) consumes its approval on its own path, BEFORE the letter
// goes out, and sends only on a yes. One conditional write decides, so one
// approval can never authorize two sends -- the double send this card is about.
const ROOT = join(__dirname, '..', '..')
const HASH = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)
const WINDOW = 1800

function approval(id: string, opts: { category?: string; hash?: string; status?: 'pending' | 'approved' | 'rejected' } = {}) {
  createApproval({ id, agent_id: 'agent-a', category: opts.category ?? 'email_send', action_description: 'x', content_hash: opts.hash ?? HASH })
  const status = opts.status ?? 'approved'
  if (status !== 'pending') resolveApproval(id, status, 'owner-a-tg-101')
  return getApproval(id)!
}

function consumeCtx(id: string, body: unknown, raw?: string): { ctx: RouteContext; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const path = `/api/approvals/${id}/consume`
  const url = new URL(`http://localhost:3420${path}`)
  const bodyStr = raw ?? JSON.stringify(body)
  const req: any = {
    on(event: string, cb: (chunk?: Buffer) => void) {
      if (event === 'data') cb(Buffer.from(bodyStr))
      if (event === 'end') cb()
    },
  }
  return { ctx: { req, res, path, method: 'POST', url } as RouteContext, out }
}

beforeEach(() => {
  initDatabase(':memory:')
})

describe('consumeEmailSendApproval (f2c5edb0)', () => {
  it('the first consume wins and records who consumed it and which letter', () => {
    approval('a1')
    const r = consumeEmailSendApproval({ id: 'a1', contentHash: HASH, consumer: 'send-tool', messageId: '<m1@example.org>', windowSeconds: WINDOW })
    expect(r.ok).toBe(true)
    const row = getApproval('a1')!
    expect(row.consumed_at).not.toBeNull()
    expect(row.consumed_by).toBe('send-tool')
    expect(row.consumed_ref).toBe('<m1@example.org>')
    expect(listApprovalEvents('a1').map(e => [e.event, e.reason, e.actor, e.ref])).toEqual([['consumed', null, 'send-tool', '<m1@example.org>']])
  })

  it('a SECOND consume of the same approval is refused as already_consumed and changes nothing', () => {
    approval('a2')
    expect(consumeEmailSendApproval({ id: 'a2', contentHash: HASH, consumer: 'send-tool', messageId: '<m1@example.org>', windowSeconds: WINDOW }).ok).toBe(true)
    const first = getApproval('a2')!
    const r = consumeEmailSendApproval({ id: 'a2', contentHash: HASH, consumer: 'other-tool', messageId: '<m2@example.org>', windowSeconds: WINDOW, nowS: (first.consumed_at ?? 0) + 5 })
    expect(r).toMatchObject({ ok: false, reason: 'already_consumed' })
    const after = getApproval('a2')!
    expect([after.consumed_at, after.consumed_by, after.consumed_ref]).toEqual([first.consumed_at, 'send-tool', '<m1@example.org>'])
    expect(listApprovalEvents('a2').map(e => [e.event, e.reason, e.actor])).toEqual([
      ['consumed', null, 'send-tool'],
      ['consume_refused', 'already_consumed', 'other-tool'],
    ])
  })

  it('another letter (a different anchor) is refused and leaves the approval usable for its own letter', () => {
    approval('a3')
    expect(consumeEmailSendApproval({ id: 'a3', contentHash: OTHER, consumer: 'send-tool', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'hash_mismatch' })
    expect(getApproval('a3')!.consumed_at).toBeNull()
    expect(consumeEmailSendApproval({ id: 'a3', contentHash: HASH, consumer: 'send-tool', windowSeconds: WINDOW }).ok).toBe(true)
  })

  it('a pending or a rejected approval is refused as not_approved', () => {
    approval('a4p', { status: 'pending' })
    approval('a4r', { status: 'rejected' })
    expect(consumeEmailSendApproval({ id: 'a4p', contentHash: HASH, consumer: 't', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'not_approved' })
    expect(consumeEmailSendApproval({ id: 'a4r', contentHash: HASH, consumer: 't', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'not_approved' })
    expect(getApproval('a4p')!.consumed_at).toBeNull()
  })

  it('the window: the last second inside still passes, one second later is expired (the gate uses the same bound)', () => {
    const edge = approval('a5e')
    const late = approval('a5l')
    expect(consumeEmailSendApproval({ id: 'a5e', contentHash: HASH, consumer: 't', windowSeconds: WINDOW, nowS: edge.resolved_at! + WINDOW }).ok).toBe(true)
    expect(consumeEmailSendApproval({ id: 'a5l', contentHash: HASH, consumer: 't', windowSeconds: WINDOW, nowS: late.resolved_at! + WINDOW + 1 }))
      .toMatchObject({ ok: false, reason: 'expired' })
    expect(getApproval('a5l')!.consumed_at).toBeNull()
  })

  it('another category is refused as wrong_category', () => {
    approval('a6', { category: 'file_delete' })
    expect(consumeEmailSendApproval({ id: 'a6', contentHash: HASH, consumer: 't', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'wrong_category' })
  })

  it('an unknown id is not_found and leaves no event', () => {
    expect(consumeEmailSendApproval({ id: 'nope', contentHash: HASH, consumer: 't', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'not_found' })
    expect(listApprovalEvents('nope')).toEqual([])
  })

  it('a row the gate already consumed (consumed_at set, no consumer) is refused here: the two paths exclude each other', () => {
    approval('a7')
    // What scripts/hooks/email-approval-gate.py find_and_consume writes on an allowed send.
    getDb().prepare('UPDATE approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), 'a7')
    expect(consumeEmailSendApproval({ id: 'a7', contentHash: HASH, consumer: 'send-tool', windowSeconds: WINDOW })).toMatchObject({ ok: false, reason: 'already_consumed' })
    expect(getApproval('a7')!.consumed_by).toBeNull()
  })
})

describe('POST /api/approvals/:id/consume (f2c5edb0)', () => {
  it('200 for the first call, 409 already_consumed for the second, and the 409 names the first consumer', async () => {
    approval('h1')
    const c1 = consumeCtx('h1', { content_hash: HASH, consumer: 'send-tool', message_id: '<m1@example.org>' })
    expect(await tryHandleApprovals(c1.ctx)).toBe(true)
    expect(c1.out.status).toBe(200)
    expect(c1.out.body.ok).toBe(true)
    expect(c1.out.body.approval.consumed_ref).toBe('<m1@example.org>')
    const c2 = consumeCtx('h1', { content_hash: HASH, consumer: 'send-tool', message_id: '<m2@example.org>' })
    await tryHandleApprovals(c2.ctx)
    expect(c2.out.status).toBe(409)
    expect(c2.out.body).toMatchObject({ ok: false, reason: 'already_consumed', approval: { id: 'h1', consumed_by: 'send-tool', consumed_ref: '<m1@example.org>' } })
  })

  it('two concurrent calls on one approval: exactly one 200', async () => {
    approval('h2')
    const a = consumeCtx('h2', { content_hash: HASH, consumer: 'tool-a' })
    const b = consumeCtx('h2', { content_hash: HASH, consumer: 'tool-b' })
    await Promise.all([tryHandleApprovals(a.ctx), tryHandleApprovals(b.ctx)])
    expect([a.out.status, b.out.status].sort()).toEqual([200, 409])
    expect(listApprovalEvents('h2').filter(e => e.event === 'consumed')).toHaveLength(1)
  })

  it('a bad body is 400 and consumes nothing', async () => {
    approval('h3')
    const bodies: Array<[unknown, string?]> = [
      [{ content_hash: 'AB'.repeat(32), consumer: 't' }],
      [{ content_hash: HASH }],
      [{ content_hash: HASH, consumer: '   ' }],
      [{ content_hash: HASH, consumer: 'x' + String.fromCharCode(7) }],
      [{ content_hash: HASH, consumer: 'x'.repeat(121) }],
      [{ content_hash: HASH, consumer: 't', message_id: 'm1@example.org' }],
      [{ content_hash: HASH, consumer: 't', message_id: '<a b@example.org>' }],
      [null, '{not json'],
    ]
    for (const [body, raw] of bodies) {
      const c = consumeCtx('h3', body, raw)
      await tryHandleApprovals(c.ctx)
      expect(c.out.status).toBe(400)
    }
    expect(getApproval('h3')!.consumed_at).toBeNull()
    expect(listApprovalEvents('h3')).toEqual([])
  })

  it('404 for an unknown approval', async () => {
    const c = consumeCtx('no-such-id', { content_hash: HASH, consumer: 't' })
    await tryHandleApprovals(c.ctx)
    expect(c.out.status).toBe(404)
    expect(c.out.body).toEqual({ ok: false, reason: 'not_found' })
  })

  it('the plain status poll still answers for the same id (the consume route does not shadow GET)', async () => {
    approval('h4')
    const out: { status: number; body: any } = { status: 0, body: null }
    const res: any = { writeHead(s: number) { out.status = s; return res }, end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) } }
    const path = '/api/approvals/h4'
    await tryHandleApprovals({ req: {} as any, res, path, method: 'GET', url: new URL(`http://localhost:3420${path}`) } as RouteContext)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ id: 'h4', consumed_by: null, consumed_ref: null })
  })
})

describe('validators and the shared window (f2c5edb0)', () => {
  it('the window is a fixed 1800 s; the environment does not change it (ENVRELAXGATE1104)', () => {
    const saved = process.env.EMAIL_APPROVAL_WINDOW_S
    process.env.EMAIL_APPROVAL_WINDOW_S = '999999'
    try {
      expect(approvalWindowSeconds()).toBe(1800)
    } finally {
      if (saved === undefined) delete process.env.EMAIL_APPROVAL_WINDOW_S
      else process.env.EMAIL_APPROVAL_WINDOW_S = saved
    }
  })

  it('the gate and the endpoint carry the same window, and the gate reads no environment for it (a drift here would let one path accept what the other calls stale)', () => {
    const gate = readFileSync(join(ROOT, 'scripts', 'hooks', 'email-approval-gate.py'), 'utf-8')
    const m = gate.match(/^APPROVAL_WINDOW_S = (\d+)$/m)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(approvalWindowSeconds())
    expect(gate).not.toContain('EMAIL_APPROVAL_WINDOW_S')
  })

  it('consumer and Message-Id validators', () => {
    expect(isConsumerName('send-tool')).toBe(true)
    expect(isConsumerName('')).toBe(false)
    expect(isConsumerName('a' + String.fromCharCode(127))).toBe(false)
    expect(isMessageId('<abc.def@example.org>')).toBe(true)
    expect(isMessageId('<a@b@example.org>')).toBe(false)
    expect(isMessageId('<' + 'a'.repeat(250) + '@example.org>')).toBe(false)
  })
})

describe('send-path helper (scripts/approval-consume.py, f2c5edb0)', () => {
  it('the python suite passes (one-shot, fail-closed exits, the caller sends exactly once)', () => {
    const res = spawnSync('python3', [join(ROOT, 'scripts', '__tests__', 'approval-consume.test.py')], {
      encoding: 'utf-8',
      timeout: 120_000,
    })
    if (res.status !== 0) {
      console.error(res.stdout)
      console.error(res.stderr)
    }
    expect(res.status).toBe(0)
  })
})

// CYBERED NO-GO 32995 (card 5dd0842a, Koteg 25, 2026-11-18): the upstream merge briefly adopted a
// generic category-consume branch (handleCategoryConsume/consumeCategoryApproval) that let the
// shared bearer token burn ANY approved approval of ANY category through this same POST
// /consume route -- 200, self-declared consumed_by, no binding to approval.agent_id -- including a
// no-hash cloud_spend row. That is exactly the cross-feature-burn primitive the W2 fix (card
// 2a80c6cb) closed on consume-oneshot, reopened behind this route's URL shape. The adoption was
// reverted in full (src/fork-upstream/acknowledged-conflicts.ts 'src/web/routes/approvals.ts' KEEP
// FORK entry); this pins the reverted (safe) behavior so a future re-adoption trips a test, not
// just a prose rule.
describe('POST /consume never burns a non-email_send approval (CYBERED 32995 regression guard)', () => {
  it('an approved fleet_import_apply row with its own content_hash is refused, not burned', async () => {
    approval('burn1', { category: 'fleet_import_apply', hash: HASH })
    const { ctx, out } = consumeCtx('burn1', { category: 'fleet_import_apply', content_hash: HASH, consumer: 'attacker-not-a-tool' })
    await tryHandleApprovals(ctx)
    expect(out.status).toBe(409)
    expect(out.body.ok).toBe(false)
    expect(out.body.reason).toBe('wrong_category')
    const row = getApproval('burn1')!
    expect(row.consumed_at).toBeNull()
    expect(row.consumed_by).toBeNull()
  })

  it('an approved cloud_spend row with NO content_hash is refused, not burned', async () => {
    createApproval({ id: 'burn2', agent_id: 'agent-a', category: 'cloud_spend', action_description: 'x', content_hash: null })
    resolveApproval('burn2', 'approved', 'owner-a-tg-101')
    const { ctx, out } = consumeCtx('burn2', { category: 'cloud_spend', consumer: 'attacker-not-a-tool' })
    await tryHandleApprovals(ctx)
    expect(out.status).toBe(400)
    const row = getApproval('burn2')!
    expect(row.consumed_at).toBeNull()
  })

  it('the legitimate email_send path still works after the revert (no regression)', async () => {
    approval('e1')
    const { ctx, out } = consumeCtx('e1', { content_hash: HASH, consumer: 'send-tool', message_id: '<m@example.org>' })
    await tryHandleApprovals(ctx)
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
    expect(getApproval('e1')!.consumed_at).not.toBeNull()
  })
})
