import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'

// CARD 2e10de7c: node:child_process's ESM namespace is non-configurable, so execFileSync cannot be
// vi.spyOn'd directly (see https://vitest.dev/guide/mocking/modules#mocking-a-module) -- a module
// mock that WRAPS the real implementation in a vi.fn() is the documented way to count real calls
// without changing their behaviour.
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) }
})
import { execFileSync as mockedExecFileSync } from 'node:child_process'
import { initDatabase, createDashboardUser } from '../db.js'
import { resolveAuth, requiresAuth, parseCookies, SESSION_COOKIE_NAME, gateVerdictCommentDenial } from '../web/auth-gate.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { MAIN_AGENT_ID } from '../config.js'

// CRITICAL FLEET-REGRESSION SUITE.
//
// The whole fleet's curl calls depend on the bearer lane staying byte-identical
// after the inline web.ts gate was extracted into resolveAuth. These tests lock
// that contract: bearer accepted with users present AND absent, the SSE ?token=
// path, federation endpoint-scoping, and the /api/auth/status shape.

const TOKEN = 'a'.repeat(64)

// Minimal IncomingMessage stand-in: the gate only reads .headers.
function mkReq(headers: Record<string, string | undefined> = {}): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage
}

function mkUrl(path: string, query = ''): URL {
  return new URL(`http://127.0.0.1:3420${path}${query}`)
}

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

beforeEach(() => {
  _clearSessionCacheForTest()
})

describe('requiresAuth (gated-path predicate)', () => {
  it('leaves the public probes ungated', () => {
    expect(requiresAuth('/api/auth/status', 'GET')).toBe(false)
    expect(requiresAuth('/api/auth/login', 'POST')).toBe(false)
    expect(requiresAuth('/api/marveen/avatar', 'GET')).toBe(false)
    // An <img src> cannot send a bearer header, so the owner portrait is public like the other avatars.
    expect(requiresAuth('/api/marveen/owner-avatar', 'GET')).toBe(false)
    expect(requiresAuth('/api/agents/zara/avatar', 'GET')).toBe(false)
  })
  it('gates every other /api/* path and the fleet manifest', () => {
    expect(requiresAuth('/api/memories', 'GET')).toBe(true)
    expect(requiresAuth('/api/memories', 'POST')).toBe(true)
    expect(requiresAuth('/api/auth/users', 'POST')).toBe(true)
    expect(requiresAuth('/.well-known/fleetq', 'GET')).toBe(true)
  })
  it('keeps the public owner portrait an exact GET match, not a prefix', () => {
    expect(requiresAuth('/api/marveen/config', 'GET')).toBe(true)
    expect(requiresAuth('/api/marveen/owner-avatar/', 'GET')).toBe(true)
    expect(requiresAuth('/api/marveen/owner-avatarx', 'GET')).toBe(true)
    expect(requiresAuth('/api/marveen/owner-avatar', 'POST')).toBe(true)
  })
  it('does not gate non-api static paths', () => {
    expect(requiresAuth('/', 'GET')).toBe(false)
    expect(requiresAuth('/app.js', 'GET')).toBe(false)
  })
})

describe('bearer lane (byte-identical, users absent AND present)', () => {
  it('accepts a valid bearer with ZERO users configured', () => {
    // fresh in-memory DB: no dashboard_users rows
    const r = resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'token' })
  })

  it('accepts the SAME valid bearer once a user EXISTS (no behavior drift)', () => {
    createDashboardUser('operator', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const r = resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'token' })
  })

  it('rejects a wrong bearer with no cookie -> none (401 upstream)', () => {
    const r = resolveAuth(mkReq({ authorization: 'Bearer wrong' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })

  it('rejects a missing Authorization header -> none', () => {
    const r = resolveAuth(mkReq(), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('SSE pane-stream ?token= lane', () => {
  const path = '/api/agents/zara/pane/stream'
  it('accepts the token via query on the SSE path', () => {
    const r = resolveAuth(mkReq(), mkUrl(path, `?token=${TOKEN}`), path, 'GET', TOKEN)
    expect(r).toEqual({ kind: 'token' })
  })
  it('rejects a wrong token via query', () => {
    const r = resolveAuth(mkReq(), mkUrl(path, '?token=nope'), path, 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
  it('does NOT honor ?token= on a non-SSE path', () => {
    const r = resolveAuth(mkReq(), mkUrl('/api/memories', `?token=${TOKEN}`), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
  it('accepts a session cookie on the SSE path (cookie-only EventSource)', () => {
    const u = createDashboardUser('sse-user', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = createSession({ userId: u.id, username: u.username })
    const r = resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl(path), path, 'GET', TOKEN)
    expect(r).toEqual({ kind: 'session', user: 'sse-user' })
  })
})

describe('session cookie lane', () => {
  it('resolves a valid session cookie to its user', () => {
    const u = createDashboardUser('alice', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = createSession({ userId: u.id, username: u.username })
    const r = resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'session', user: 'alice' })
  })

  it('bearer takes precedence over a present session cookie', () => {
    const u = createDashboardUser('bob', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const cookie = createSession({ userId: u.id, username: u.username })
    const r = resolveAuth(
      mkReq({ authorization: `Bearer ${TOKEN}`, cookie: `${SESSION_COOKIE_NAME}=${cookie}` }),
      mkUrl('/api/memories'),
      '/api/memories',
      'GET',
      TOKEN,
    )
    expect(r).toEqual({ kind: 'token' })
  })

  it('rejects an unknown/garbage cookie value -> none', () => {
    const r = resolveAuth(mkReq({ cookie: `${SESSION_COOKIE_NAME}=deadbeef` }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('federation endpoint scoping is preserved', () => {
  // Federation is disabled by default (no store/federation.json), so
  // identifyFederationCaller returns null: a fed token can never authenticate.
  it('does not authenticate an arbitrary token on the manifest endpoint', () => {
    const r = resolveAuth(mkReq({ authorization: 'Bearer some-peer-token' }), mkUrl('/api/federation/manifest'), '/api/federation/manifest', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
  it('still accepts the dashboard bearer on a federation endpoint', () => {
    const r = resolveAuth(mkReq({ authorization: `Bearer ${TOKEN}` }), mkUrl('/api/federation/inbox'), '/api/federation/inbox', 'POST', TOKEN)
    expect(r).toEqual({ kind: 'token' })
  })
  it('federation scoping does not leak onto a non-federation path', () => {
    const r = resolveAuth(mkReq({ authorization: 'Bearer some-peer-token' }), mkUrl('/api/memories'), '/api/memories', 'GET', TOKEN)
    expect(r).toEqual({ kind: 'none' })
  })
})

describe('parseCookies', () => {
  it('parses multiple pairs and trims whitespace', () => {
    expect(parseCookies('a=1; b=2;  c=3')).toEqual({ a: '1', b: '2', c: '3' })
  })
  it('returns empty for no header', () => {
    expect(parseCookies(undefined)).toEqual({})
  })
  it('keeps the first occurrence of a duplicated name', () => {
    expect(parseCookies('mv_session=first; mv_session=second')).toEqual({ mv_session: 'first' })
  })
})

describe('self-asserted caller id (X-Agent-Id, card 29c8cf33)', () => {
  // The header NAMES a caller; it never authenticates one. Every test below
  // exists to keep that distinction from eroding into an authorization check.
  const bearer = { authorization: `Bearer ${TOKEN}` }
  const resolve = (headers: Record<string, string | undefined>) =>
    resolveAuth(mkReq(headers), mkUrl('/api/memories/1'), '/api/memories/1', 'PUT', TOKEN)

  it('absent header -> the bearer lane is unchanged (no agent)', () => {
    expect(resolve(bearer)).toEqual({ kind: 'token' })
  })

  it('a registered agent id is carried through', () => {
    const r = resolve({ ...bearer, 'x-agent-id': MAIN_AGENT_ID })
    expect(r).toEqual({ kind: 'token', agent: MAIN_AGENT_ID })
  })

  it('surrounding whitespace is tolerated (a shell variable with a newline)', () => {
    const r = resolve({ ...bearer, 'x-agent-id': `  ${MAIN_AGENT_ID}\n` })
    expect(r).toEqual({ kind: 'token', agent: MAIN_AGENT_ID })
  })

  it('an UNREGISTERED name is dropped, and the request stays authenticated', () => {
    // Not a 403: the header is advisory, so a bad claim must never turn a
    // valid call into a failed one. Silently dropping is the whole contract.
    const r = resolve({ ...bearer, 'x-agent-id': 'nincs-ilyen-agens-xyz' })
    expect(r).toEqual({ kind: 'token' })
  })

  it('a path-traversal claim cannot reach outside the roster', () => {
    const r = resolve({ ...bearer, 'x-agent-id': '../../etc/passwd' })
    expect(r).toEqual({ kind: 'token' })
  })

  it('an overlong claim is capped before it can become a long-path stat', () => {
    const r = resolve({ ...bearer, 'x-agent-id': 'a'.repeat(5000) })
    expect(r).toEqual({ kind: 'token' })
  })

  it('a duplicated header takes the first value, not the joined array', () => {
    const req = { headers: { ...bearer, 'x-agent-id': [MAIN_AGENT_ID, 'other'] } } as unknown as http.IncomingMessage
    const r = resolveAuth(req, mkUrl('/api/memories/1'), '/api/memories/1', 'PUT', TOKEN)
    expect(r).toEqual({ kind: 'token', agent: MAIN_AGENT_ID })
  })

  it('THE CONTRACT: the claim authenticates nothing -- a bad bearer stays unauthenticated', () => {
    const r = resolve({ authorization: 'Bearer wrong', 'x-agent-id': MAIN_AGENT_ID })
    expect(r).toEqual({ kind: 'none' })
  })

  it('and it rides only the token lane: a session principal is not relabelled', () => {
    const u = createDashboardUser('opgate', '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
    const sid = createSession({ userId: u.id, username: u.username })
    const r = resolveAuth(
      mkReq({ cookie: `${SESSION_COOKIE_NAME}=${sid}`, 'x-agent-id': MAIN_AGENT_ID }),
      mkUrl('/api/memories/1'), '/api/memories/1', 'PUT', TOKEN,
    )
    expect(r.kind).toBe('session')
    expect((r as { agent?: string }).agent).toBeUndefined()
  })
})

describe('gateVerdictCommentDenial (card 2e10de7c b: gate-verdict comment agent-key requirement)', () => {
  const REVIEW_BODY = { author: 'backend', content: 'REVIEW: kesz, lasd a diffet' }
  const PLAIN_BODY = { author: 'backend', content: 'sima kommentar, nincs verdikt' }
  const PATH = '/api/kanban/abc123/comments'

  it('EK0: switch OFF -> always null, whatever the auth kind or content (today\'s behaviour)', () => {
    expect(gateVerdictCommentDenial({ kind: 'token' }, PATH, 'POST', REVIEW_BODY, false)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', REVIEW_BODY, false)).toBeNull()
  })

  it('EK1: switch ON, shared token (no tokenAgent), gate-verdict content -> 403 naming the rule', () => {
    const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', REVIEW_BODY, true)
    expect(d?.status).toBe(403)
    expect(d?.body.rule).toBe('gate-comment-agent-key-required')
    expect(d?.body.error).toMatch(/agent key/i)
  })

  it('EK2/EK3: switch ON, a per-agent token (tokenAgent set) -> always null here, whatever the content; the existing AGENT_IDENTITY_BINDINGS author-match check (not this function) judges it', () => {
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend', tokenAgent: 'backend' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend', tokenAgent: 'qa' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
  })

  it('EK4: switch ON, shared token, a NON-gate-verdict comment -> null (no regression, only the gate-verdict subset is narrowed)', () => {
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', PLAIN_BODY, true)).toBeNull()
  })

  it('switch ON, shared token, gate-verdict content, but GET (not POST) or a different path -> null', () => {
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'GET', REVIEW_BODY, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, '/api/kanban/abc123/move', 'POST', REVIEW_BODY, true)).toBeNull()
  })

  it('switch ON, shared token, gate-verdict content, but a non-token auth kind (session/device/federation) -> null', () => {
    expect(gateVerdictCommentDenial({ kind: 'session', user: 'op' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'device', device: 'd', deviceId: 1, scope: 'full' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'federation', peer: 'p' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'none' }, PATH, 'POST', REVIEW_BODY, true)).toBeNull()
  })

  it('switch ON, shared token, an unparseable or non-object body -> null (the handler answers that 400, not this gate)', () => {
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', undefined, true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', 'not-an-object', true)).toBeNull()
    expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', { author: 'backend' }, true)).toBeNull()
  })

  // CARD 2e10de7c, STOP-RULE ARCHITECTURE CHANGE: isGateVerdictCommentContent now spawns a Python
  // CLI (store/gate-verdict-protocol-check.py) when the fast TS pre-filter says "no". The AGENT_TOKENS
  // switch must gate that subprocess spawn, not just the end result -- "off -> zero CLI invocations"
  // is MikroB's own acceptance criterion for the architecture change, pinned here with a real spy on
  // the actual import binding (not a reimplementation of the gating logic).
  describe('the CLI spawn is gated by the AGENT_TOKENS switch (zero invocations when off)', () => {
    // Deliberately a body the fast pre-filter does NOT recognise (no REVIEW/Gate-SHA/Fix-Direction/
    // anchored-verdict shape) but the real CLI DOES (a Supersedes line) -- so a passing spy count of
    // zero here could only mean the switch itself short-circuited before classification, not that the
    // content happened to be fast-pre-filterable.
    const CLI_ONLY_BODY = { author: 'backend', content: 'Supersedes: 43327 (lasd a kommentet)' }

    beforeEach(() => {
      vi.mocked(mockedExecFileSync).mockClear()
    })

    it('switch OFF -> execFileSync is never called, whatever the content', () => {
      expect(gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, false)).toBeNull()
      expect(mockedExecFileSync).not.toHaveBeenCalled()
    })

    it('switch ON, shared token, CLI-only content -> execFileSync IS called, and the real CLI answer (protocol) drives a 403', () => {
      const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, true)
      expect(mockedExecFileSync).toHaveBeenCalled()
      expect(d?.status).toBe(403)
    })

    // CYBERSEC NO-GO 43734 (MEDIUM, F-4): "every failure mode fails closed" is the doc comment's
    // claim, not yet a pinned behaviour -- these three tests exercise each distinct execFileSync
    // failure mode (gate-verdict-protocol-check.py's own exit-code contract: 1 = protocol, 2 =
    // oversized, 3 = internal error; a timeout or spawn error never reaches an exit code at all)
    // and confirm each one still denies (403), not just that execFileSync throwing is swallowed.
    it('F-4: CLI call times out -> fails closed (403), same as a real protocol answer', () => {
      vi.mocked(mockedExecFileSync).mockImplementationOnce(() => {
        const err = new Error('ETIMEDOUT') as NodeJS.ErrnoException & { signal?: string }
        err.signal = 'SIGTERM'
        throw err
      })
      const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, true)
      expect(mockedExecFileSync).toHaveBeenCalled()
      expect(d?.status).toBe(403)
    })

    it('F-4: CLI exits non-zero (exit 3, internal error -- bad UTF-8/import failure/unexpected exception) -> fails closed (403)', () => {
      vi.mocked(mockedExecFileSync).mockImplementationOnce(() => {
        const err = new Error('Command failed') as NodeJS.ErrnoException & { status?: number }
        err.status = 3
        throw err
      })
      const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, true)
      expect(mockedExecFileSync).toHaveBeenCalled()
      expect(d?.status).toBe(403)
    })

    it('F-4: CLI spawn fails outright (ENOENT, e.g. python3 missing) -> fails closed (403)', () => {
      vi.mocked(mockedExecFileSync).mockImplementationOnce(() => {
        const err = new Error('spawn python3 ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      })
      const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, true)
      expect(mockedExecFileSync).toHaveBeenCalled()
      expect(d?.status).toBe(403)
    })

    // CYBERSEC NO-GO 43746 (F-4b, MEDIUM, round 4): a mock that fabricates a timeout-shaped error
    // (the F-4 test above) can never prove 2000 ms is the value actually passed to the real call --
    // a regression that silently changed GATE_VERDICT_PROTOCOL_TIMEOUT_MS would leave that mocked
    // test fully green. `mockedExecFileSync` here is `vi.fn(actual.execFileSync)` (see the file's
    // own top-of-file comment): by default it CALLS THROUGH to the real implementation and still
    // records the real arguments, so this inspects the REAL `options.timeout` threaded through the
    // real, unmocked call -- a mock substituted for the call itself has nothing to inspect here.
    it('F-4b: the real execFileSync call for a gate-verdict comment is made with timeout 2000ms (not a mocked stand-in)', () => {
      gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', CLI_ONLY_BODY, true)
      expect(mockedExecFileSync).toHaveBeenCalled()
      const lastCall = vi.mocked(mockedExecFileSync).mock.calls.at(-1)
      const options = lastCall?.[2] as { timeout?: number } | undefined
      expect(options?.timeout).toBe(2000)
    })

    // CYBERSEC NO-GO 43734/43746 (F-4/F-3b): the byte-length cap must short-circuit BEFORE the CLI
    // is ever spawned, for a body over the cap -- a mock of the CLI's RETURN VALUE cannot prove
    // this (it would pass equally whether the cap ran first or the CLI was called and its answer
    // merely happened to agree); only observing that the real call is skipped entirely proves it.
    it('F-4b/F-3b: an oversized body never reaches execFileSync at all (cap short-circuits before the spawn, not after)', () => {
      const oversized = { author: 'backend', content: '\n'.repeat(20 * 1024) } // over the 16 KiB cap
      const d = gateVerdictCommentDenial({ kind: 'token', agent: 'backend' }, PATH, 'POST', oversized, true)
      expect(mockedExecFileSync).not.toHaveBeenCalled()
      expect(d?.status).toBe(403) // oversized fails CLOSED, same as a real protocol answer
    })
  })
})
