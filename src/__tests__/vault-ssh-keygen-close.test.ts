// The SSH keygen modal kept showing Generate after the key was made: its footer was hidden with
// the attribute, which .modal-footer's display:flex overrode. A second click sent the same label
// again. Now the footer can be hidden, and after a key is made it offers Close instead.
//
// NOT ADOPTED (card e3639e67): the JS wiring half (openSshKeygenModal/wireSshKeygenModal in
// web/app.js -- the submit/done-button hide-show and focus behaviour) does not exist in this
// fork's app.js; only the HTML modal skeleton (web/index.html) was ever ported. Per the fleet's
// frontend-pairing rule, that wiring is fron-ted/fron-teddy's work, not a backend agent's --
// trimmed to the one assertion that needs no JS wiring (the footer's existing hidden Close
// button). Follow-up: a Pair-FE card for the modal's open/close/reset behaviour, not opened here.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')

const between = (src: string, from: string, to: string) => {
  const i = src.indexOf(from)
  const j = i < 0 ? -1 : src.indexOf(to, i)
  return i < 0 || j < 0 ? '' : src.slice(i, j)
}

describe('the SSH keygen modal offers Close after the key is made', () => {
  it('the footer has a hidden Close button with a lang key', () => {
    const footer = between(HTML, 'id="sshKeygenFooter"', '</div>')
    expect(footer).toContain('id="sshKeygenDoneBtn" hidden data-i18n="common.btn.close"')
  })
})
