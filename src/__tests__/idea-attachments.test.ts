// CYBERSEC follow-ups on card d9425eee (comment 45125), picked up as card f206006f.
// J-1 (M1/M2/M3): renderIdeaAttachments puts a.filename into a text node, a title attribute and a
// data attribute, each through escapeHtml -- correct today, unpinned by any test.
// J-2 (M7/M9/M11): the attachment id goes through encodeURIComponent in the download href and the
// data attribute, and the delete/download buttons clear the 44px touch target under coarse
// pointer -- also correct today, also unpinned.
// J-3 (race): the upload loop re-read the global ideaDetailId per file, and loadIdeaAttachments
// wrote into the one shared list element with no guard -- switching idea mid-upload or mid-load
// could attach a file to, or render a list into, the wrong idea. Fixed in app-ideas.js this card
// (generation-token guard on loadIdeaAttachments, idea captured once before the upload loop).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const APP_IDEAS = readFileSync(new URL('../../web/app-ideas.js', import.meta.url), 'utf-8')
const APP_HELPERS = readFileSync(new URL('../../web/app-helpers.js', import.meta.url), 'utf-8')
const STYLE = readFileSync(new URL('../../web/style.css', import.meta.url), 'utf-8')

const between = (src: string, from: string, to: string) => {
  const i = src.indexOf(from)
  const j = i < 0 ? -1 : src.indexOf(to, i)
  return i < 0 || j < 0 ? '' : src.slice(i, j)
}

const ESCAPE_HTML = between(APP_HELPERS, 'function escapeHtml(', '\n}\n')
const FORMAT_SIZE = between(APP_IDEAS, 'function formatAttachmentSize(', '\n}\n')
const RENDER = between(APP_IDEAS, 'function renderIdeaAttachments(', '\n}\n')

it('the three source functions were found', () => {
  for (const src of [ESCAPE_HTML, FORMAT_SIZE, RENDER]) expect(src).not.toBe('')
})

type Attachment = { id: string; filename: string; size: number; has_text: boolean }

// A minimal but behaviorally accurate stand-in for the one browser API escapeHtml itself depends
// on (textContent -> innerHTML text-node escaping of & < >, not quotes -- matching its own
// comment). Not jsdom (not a project dependency); just the one serialization rule this needs.
function render(attachments: Attachment[]): string {
  let listHtml = ''
  const fakeDiv = () => {
    let text = ''
    return {
      set textContent(v: string) { text = v },
      get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') },
    }
  }
  const document = {
    createElement: (tag: string) => { if (tag !== 'div') throw new Error(`unexpected createElement(${tag})`); return fakeDiv() },
    getElementById: (id: string) => (id === 'ideaAttachmentsList' ? {
      set innerHTML(v: string) { listHtml = v },
      get innerHTML() { return listHtml },
    } : null),
  }
  const t = (key: string) => key
  // between() excludes the trailing '\n}\n' of each slice (see helper above), so each function's
  // closing brace must be re-added before concatenating the next one.
  const fn = new Function('document', 't', `${ESCAPE_HTML}\n}\n${FORMAT_SIZE}\n}\n${RENDER}\n}\nreturn renderIdeaAttachments`)(document, t) as (a: Attachment[]) => void
  fn(attachments)
  return listHtml
}

const BASE: Attachment = { id: 'att-1', filename: 'report.pdf', size: 2048, has_text: false }

describe('attachment filename escaping into the text node, title and data attribute (J-1, M1-M3)', () => {
  const shape = (html: string) => ({
    lt: (html.match(/</g) || []).length,
    gt: (html.match(/>/g) || []).length,
    dq: (html.match(/"/g) || []).length,
  })

  const HOSTILE = [
    '"><img src=x onerror=alert(1)>.pdf',
    "'><svg onload=alert(1)>.pdf",
    '<script>alert(1)</script>.pdf',
    'a" autofocus onfocus=alert(1) b.pdf',
    '</div><b>bold</b>.pdf',
  ]

  it.each(HOSTILE)('%s renders with the same tag/quote shape as a benign filename, and injects nothing live', (filename) => {
    const benign = shape(render([BASE]))
    const hostile = render([{ ...BASE, filename }])
    expect(shape(hostile)).toEqual(benign)
    // Raw tag-opening sequences would require an unescaped '<', which escapeHtml never emits
    // (confirmed by the shape() count match above). The event-handler words themselves (onerror=,
    // onload=, onfocus=) are not checked as bare substrings: a filename may legitimately contain
    // that literal text, and it stays inert because the quotes delimiting the attribute it sits
    // inside are themselves escaped (&quot;/&#39;), so it can never break out into a live attribute.
    for (const needle of ['<img', '<svg', '<script>', '</script>', '<b>']) {
      expect(hostile).not.toContain(needle)
    }
  })

  it('a benign filename still renders readably (escaping did not eat normal names)', () => {
    const html = render([{ ...BASE, filename: "Árvíztűrő tükörfúrógép (v2).pdf" }])
    expect(html).toContain('Árvíztűrő tükörfúrógép (v2).pdf')
  })
})

describe('attachment id encoding in the download href and the data attribute (J-2, M7/M11)', () => {
  it('a hostile id is percent-encoded in both places, never appearing raw', () => {
    const hostileId = '../../etc/passwd" onclick=alert(1)'
    const html = render([{ ...BASE, id: hostileId }])
    expect(html).not.toContain(hostileId)
    expect(html).toContain(`href="/api/ideas/attachments/${encodeURIComponent(hostileId)}/download"`)
    expect(html).toContain(`data-attachment-id="${encodeURIComponent(hostileId)}"`)
  })

  it('the delete button carries the id AND the filename, both safe for the attribute', () => {
    const html = render([{ ...BASE, id: 'a/b c', filename: 'q"uote.pdf' }])
    expect(html).toContain(`data-attachment-id="${encodeURIComponent('a/b c')}"`)
    expect(html).toContain('data-attachment-filename="q&quot;uote.pdf"')
  })
})

describe('attachment buttons clear the 44px touch target under coarse pointer (J-2, M9)', () => {
  it('the rule exists, scoped to .attachment-item .btn-compact, inside @media (pointer: coarse)', () => {
    const mediaStart = STYLE.indexOf('@media (pointer: coarse)')
    expect(mediaStart).toBeGreaterThan(-1)
    const mediaEnd = STYLE.indexOf('\n}\n', mediaStart)
    const block = STYLE.slice(mediaStart, mediaEnd)
    expect(block).toContain('.attachment-item .btn-compact { min-height: 44px; }')
  })
})

describe('attachment list/upload race guard (J-3): a stale response must not win', () => {
  it('switching idea while a load is in flight: the stale response is dropped, the new one renders', async () => {
    // Exercise the actual guarded loadIdeaAttachments with a minimal document + a controllable
    // fetch, mirroring confirm-dialog.test.ts's own new Function(...) harness pattern. The sliced
    // source reads the bare global `ideaDetailId` (not a parameter), and a `new Function(...)`
    // body's only non-local scope is the real global object -- so the live, mutable binding the
    // guard needs is a globalThis property, not a captured closure variable (which a Function body
    // can never see) or a one-shot getter param (which the source never calls).
    let listHtml = ''
    const document = {
      getElementById: (elId: string) => (elId === 'ideaAttachmentsList' ? { set innerHTML(v: string) { listHtml = v } } : null),
    }
    const globalIdea = globalThis as unknown as { ideaDetailId?: string }
    globalIdea.ideaDetailId = 'A'
    const renderCalls: Attachment[][] = []
    const renderIdeaAttachments = (a: Attachment[]) => { renderCalls.push(a); listHtml = JSON.stringify(a) }
    const t = (k: string) => k
    type Resolver = (attachments: Attachment[]) => void
    const pending: Record<string, Resolver> = {}
    const fetchStub = (url: string) => new Promise<{ ok: boolean; json: () => Promise<{ attachments: Attachment[] }> }>((resolve) => {
      const id = decodeURIComponent(url.split('/ideas/')[1].split('/attachments')[0])
      pending[id] = (attachments) => resolve({ ok: true, json: () => Promise.resolve({ attachments }) })
    })
    const SRC = between(APP_IDEAS, 'let ideaAttachmentsLoadId = 0', '\n}\n')
    try {
      const loadIdeaAttachments = new Function(
        'document', 'fetch', 't', 'renderIdeaAttachments',
        `${SRC}\n}\nreturn loadIdeaAttachments`,
      )(document, fetchStub, t, renderIdeaAttachments) as (id: string) => Promise<void>

      const first = loadIdeaAttachments('A') // starts for A, does not resolve yet
      globalIdea.ideaDetailId = 'B' // owner switches idea before A's response arrives
      const second = loadIdeaAttachments('B')
      pending.B([{ ...BASE, id: 'b-1' }]) // B resolves first (fast/cached)
      await second
      pending.A([{ ...BASE, id: 'a-1' }]) // A's stale response arrives after the switch
      await first

      expect(renderCalls).toEqual([[{ ...BASE, id: 'b-1' }]]) // A's late render never happened
      expect(listHtml).toBe(JSON.stringify([{ ...BASE, id: 'b-1' }]))
    } finally {
      delete globalIdea.ideaDetailId
    }
  })

  it('the upload loop captures the idea once: switching mid-upload stops it from targeting the new idea', () => {
    const CHANGE = between(APP_IDEAS, "document.getElementById('ideaAttachmentInput')?.addEventListener('change'", '\n})\n')
    expect(CHANGE).toContain('const uploadingFor = ideaDetailId')
    expect(CHANGE).toContain('if (ideaDetailId !== uploadingFor) break')
    // the capture must happen before the loop, and the break-guard inside it, in that order
    const capture = CHANGE.indexOf('const uploadingFor = ideaDetailId')
    const loop = CHANGE.indexOf('for (const file of files)')
    const guard = CHANGE.indexOf('if (ideaDetailId !== uploadingFor) break')
    expect(capture).toBeGreaterThan(-1)
    expect(loop).toBeGreaterThan(capture)
    expect(guard).toBeGreaterThan(loop)
  })

  it('uploadIdeaAttachment only reloads the list for the idea it uploaded to, not whatever is open now', () => {
    const UPLOAD = between(APP_IDEAS, 'async function uploadIdeaAttachment(', '\n}\n')
    expect(UPLOAD).toContain('if (id === ideaDetailId) await loadIdeaAttachments(id)')
  })
})
