// Remote.download (card a7af3fe5, subtask 5b): POST agent-package-download with the stored
// credential and the caller's own marveen version, returning the delivery bytes raw (no JSON
// parse, no UTF-8 decode) -- verifyDelivery (verify.ts) needs the exact bytes, not a re-encoded
// string. Through the fake server (helpers/agent-package-fake-server.ts); no test reaches a real
// host.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-remote-download-'))
const STORE = join(tmpRoot, 'store')
mkdirSync(STORE, { recursive: true })
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), PROJECT_ROOT: tmpRoot, STORE_DIR: STORE }))

const { makeRemote } = await import('../web/agent-package/remote.js')
import { TEST_DEVICE_ID, TEST_ORIGIN, TEST_TOKEN, makeFakeServer, type FakeServer } from './helpers/agent-package-fake-server.js'

const CRED = join(STORE, 'agent-package-credential.json')
const NOW = new Date('2026-12-14T10:00:00.000Z')
const STORED = { schema: 1, token: TEST_TOKEN, deviceTokenId: TEST_DEVICE_ID, label: 'Office Mac', connectedAt: '2026-11-01T08:00:00.000Z' }
const storeCredential = (c: unknown = STORED) => { writeFileSync(CRED, typeof c === 'string' ? c : JSON.stringify(c), { mode: 0o600 }); chmodSync(CRED, 0o600) }

let fake: FakeServer
beforeAll(() => {})
beforeEach(() => {
  for (const f of readdirSync(STORE)) rmSync(join(STORE, f), { recursive: true, force: true })
  fake = makeFakeServer()
})
afterAll(() => { rmSync(tmpRoot, { recursive: true, force: true }) })

const deps = () => ({ fetchImpl: fake.fetchImpl, now: () => NOW })

describe('download', () => {
  it('not_connected when no credential is stored', async () => {
    const r = await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 409, body: { error: 'not_connected' } } })
    expect(fake.requests).toHaveLength(0)
  })

  it('not_configured when the origin is not a bare https origin', async () => {
    storeCredential()
    const r = await makeRemote('https://packages.test/extra').download('invoice-helper', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 502, body: { error: 'download_failed', reason: 'not_configured' } } })
    expect(fake.requests).toHaveLength(0)
  })

  it('POSTs the download path with the bearer token, content-type json, x-marveen-version, and {slug} body', async () => {
    storeCredential()
    fake.answer({ status: 200, body: Buffer.from([0x01, 0x02, 0x03]) })
    await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(fake.requests).toHaveLength(1)
    const req = fake.requests[0]
    expect(req.method).toBe('POST')
    expect(req.url).toBe(`${TEST_ORIGIN}/functions/v1/agent-package-download`)
    expect(req.headers['authorization']).toBe(`Bearer ${TEST_TOKEN}`)
    expect(req.headers['content-type']).toBe('application/json')
    expect(req.headers['x-marveen-version']).toBe('1.48.0')
    expect(req.body).toBe(JSON.stringify({ slug: 'invoice-helper' }))
  })

  it('ok: returns the delivery bytes raw, not JSON-parsed and not UTF-8 re-decoded', async () => {
    storeCredential()
    // Deliberately invalid UTF-8 (a lone continuation byte) plus a byte sequence that is NOT valid
    // JSON -- if this ever got routed through parseJson/readBoundedBytes' string decode, the test
    // would see mangled bytes (U+FFFD) instead of the exact input.
    const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d, 0xff, 0x80])
    fake.answer({ status: 200, body: bytes })
    const r = await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(r.ok).toBe(true)
    if (r.ok) expect(Buffer.from(r.bytes)).toEqual(bytes)
  })

  it('maps a non-2xx answer through the shared refusalFor table (package kind)', async () => {
    storeCredential()
    fake.answer({ status: 404, body: JSON.stringify({ error: 'not_found' }) })
    const r = await makeRemote(TEST_ORIGIN).download('ghost-pkg', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 404, body: { error: 'package_not_found' } } })
  })

  it('transport failure (fetch rejects) maps to the download_failed network reason', async () => {
    storeCredential()
    fake.fail(new Error('boom'))
    const r = await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 502, body: { error: 'download_failed', reason: 'network' } } })
  })

  it('a redirect is never followed', async () => {
    storeCredential()
    fake.answer({ status: 302, headers: { location: 'https://evil.test/x' } })
    const r = await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 502, body: { error: 'download_failed', reason: 'redirect' } } })
  })

  it('a delivery over MAX_DELIVERY_BYTES is refused as too_large, never buffered whole', async () => {
    storeCredential()
    const remoteModule = await import('../web/agent-package/remote.js')
    const { MAX_DELIVERY_BYTES } = await import('../web/agent-package/verify.js')
    fake.answer({ status: 200, headers: { 'content-length': String(MAX_DELIVERY_BYTES + 1) } })
    const r = await remoteModule.makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    expect(r).toEqual({ ok: false, refusal: { status: 502, body: { error: 'download_failed', reason: 'too_large' } } })
  })

  it('the token never appears in the request body or path', async () => {
    storeCredential()
    fake.answer({ status: 200, body: Buffer.from([0x00]) })
    await makeRemote(TEST_ORIGIN).download('invoice-helper', '1.48.0', deps())
    const req = fake.requests[0]
    expect(req.url.includes(TEST_TOKEN)).toBe(false)
    expect(req.body?.includes(TEST_TOKEN)).toBe(false)
  })
})
