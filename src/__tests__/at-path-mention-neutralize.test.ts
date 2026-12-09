import { describe, it, expect } from 'vitest'
import {
  wrapUntrusted,
  wrapUntrustedFetch,
  wrapTrustedPeer,
  wrapScheduledTask,
  wrapChannelInbound,
  neutralizeAtPathMentions,
} from '../prompt-safety.js'
import { wrapAgentMessageForDelivery } from '../web/agent-message-wrap.js'

// Card eac1aef6 (cybered msg 30210): the Claude Code harness treats a literal
// '@/absolute/path' or '@~/home/path' token inside delivered prompt text as an
// @-file mention and attaches that file's content to the receiving agent's
// context + transcript. Any inter-agent message that quotes such a token
// (e.g. a redaction repro, a dispatch naming a secret path) silently exfiltrates
// that file into the receiver's session. The fix neutralises the token at
// delivery time -- insert a visible space after '@' when it is immediately
// followed by '/' or '~' -- while leaving plain '@agent' mentions (no slash) and
// the '@system/agent' federation address form untouched.

describe('neutralizeAtPathMentions', () => {
  it('inserts a space between @ and an absolute-path slash', () => {
    expect(neutralizeAtPathMentions('see @/etc/passwd for proof')).toBe('see @ /etc/passwd for proof')
  })

  it('inserts a space between @ and a home-path tilde', () => {
    expect(neutralizeAtPathMentions('key at @~/.ssh/id_rsa')).toBe('key at @ ~/.ssh/id_rsa')
  })

  it('leaves a plain @agent mention (no slash/tilde) unchanged', () => {
    expect(neutralizeAtPathMentions('ping @backend2 about this')).toBe('ping @backend2 about this')
  })

  it('leaves the federation @system/agent address form unchanged', () => {
    expect(neutralizeAtPathMentions('reply to @othersystem/agentname')).toBe('reply to @othersystem/agentname')
  })

  it('neutralises every occurrence, not just the first', () => {
    expect(neutralizeAtPathMentions('@/a and @~/b and @/c')).toBe('@ /a and @ ~/b and @ /c')
  })

  // Card eac1aef6 F-2 (cybersec2 44043, MIKROB-DONTES 44044): './x' and '../x'
  // forms resolve against the RECEIVER's own working directory (agents/<name>),
  // where its own key file and, via '../..', the store are reachable -- in
  // scope, unlike a bare relative form (which collides with npm scopes and the
  // federation address form and stays untouched).
  it('inserts a space between @ and a dot-slash relative path', () => {
    expect(neutralizeAtPathMentions('see @./secret.txt here')).toBe('see @ ./secret.txt here')
  })

  it('inserts a space between @ and a dot-dot-slash relative path', () => {
    expect(neutralizeAtPathMentions('see @../../store/x here')).toBe('see @ ../../store/x here')
  })

  it('leaves a bare relative mention (word/word, no leading dot) unchanged', () => {
    expect(neutralizeAtPathMentions('see @store/foo.txt here')).toBe('see @store/foo.txt here')
  })

  it('leaves a bare dot-file mention (no slash after the dot) unchanged', () => {
    expect(neutralizeAtPathMentions('see @CLAUDE.md here')).toBe('see @CLAUDE.md here')
  })

  it('leaves an npm-scope-shaped mention unchanged', () => {
    expect(neutralizeAtPathMentions('import from @types/node')).toBe('import from @types/node')
  })

  // Card eac1aef6 F-4 (cybersec2 44043 test-gap list): cybersec2's own manual
  // probe (outside the test file) found these untouched -- pin them as real
  // tests so a future regex change can't silently start mangling them.
  it('leaves an e-mail address unchanged', () => {
    expect(neutralizeAtPathMentions('contact dpeti@example.com please')).toBe('contact dpeti@example.com please')
  })

  it('leaves a decorator-style mention unchanged', () => {
    expect(neutralizeAtPathMentions('class X { @Component() foo() {} }')).toBe('class X { @Component() foo() {} }')
  })

  it('leaves a Gate-SHA protocol-token line unchanged (no at-sign in it to begin with)', () => {
    const line = 'Gate-SHA: 608c7fc50d7e3ed366418f090b9f41f5b95262c9'
    expect(neutralizeAtPathMentions(line)).toBe(line)
  })

  // Card eac1aef6 F-2 quoted-form follow-up (MIKROB-DONTES 44055): the harness
  // accepts a quoted mention for a path with spaces, so a double- or
  // single-quoted absolute/home/dot-slash/dot-dot-slash path is the SAME
  // attack as the unquoted form and is in scope -- bare relative forms still
  // stay out (follow-up card).
  it('inserts a space between @ and a double-quoted absolute path', () => {
    expect(neutralizeAtPathMentions('see @"/etc/passwd" here')).toBe('see @ "/etc/passwd" here')
  })

  it('inserts a space between @ and a single-quoted absolute path', () => {
    expect(neutralizeAtPathMentions("see @'/etc/passwd' here")).toBe("see @ '/etc/passwd' here")
  })

  it('inserts a space between @ and a double-quoted home-path tilde', () => {
    expect(neutralizeAtPathMentions('key at @"~/.ssh/id_rsa" now')).toBe('key at @ "~/.ssh/id_rsa" now')
  })

  it('inserts a space between @ and a single-quoted home-path tilde', () => {
    expect(neutralizeAtPathMentions("key at @'~/.ssh/id_rsa' now")).toBe("key at @ '~/.ssh/id_rsa' now")
  })

  it('inserts a space between @ and a quoted dot-slash relative path', () => {
    expect(neutralizeAtPathMentions('see @"./secret.txt" here')).toBe('see @ "./secret.txt" here')
  })

  it('inserts a space between @ and a quoted dot-dot-slash relative path', () => {
    expect(neutralizeAtPathMentions("see @'../../store/x' here")).toBe("see @ '../../store/x' here")
  })

  it('leaves a quoted bare-relative (npm-scope-shaped) mention unchanged', () => {
    expect(neutralizeAtPathMentions("import from @'types/node'")).toBe("import from @'types/node'")
  })

  it('leaves a quoted plain @agent mention unchanged', () => {
    expect(neutralizeAtPathMentions('ping @"backend2" about this')).toBe('ping @"backend2" about this')
  })
})

describe('@-path neutralisation inside delivery wrappers', () => {
  const PATH_TOKEN = "repro uses '@/etc/passwd' as the probe"
  const EXPECTED = "repro uses '@ /etc/passwd' as the probe"

  it('wrapUntrusted neutralises an @-path token in the payload', () => {
    const out = wrapUntrusted('agent:cybered', PATH_TOKEN)
    expect(out).toContain(EXPECTED)
    expect(out).not.toContain('@/etc/passwd')
  })

  it('wrapUntrustedFetch neutralises an @-path token in fetched content', () => {
    const out = wrapUntrustedFetch('https://example.com', PATH_TOKEN, 'deadbeef')
    expect(out).toContain(EXPECTED)
    expect(out).not.toContain('@/etc/passwd')
  })

  it('wrapTrustedPeer neutralises an @-path token in the payload', () => {
    const out = wrapTrustedPeer('agent:mikrob', PATH_TOKEN)
    expect(out).toContain(EXPECTED)
    expect(out).not.toContain('@/etc/passwd')
  })

  it('wrapScheduledTask neutralises an @-path token in the task body', () => {
    const out = wrapScheduledTask('scheduled-task:x', PATH_TOKEN)
    expect(out).toContain(EXPECTED)
    expect(out).not.toContain('@/etc/passwd')
  })

  it('wrapChannelInbound neutralises an @-path token in the relayed body', () => {
    const out = wrapChannelInbound(PATH_TOKEN)
    expect(out).toContain(EXPECTED)
    expect(out).not.toContain('@/etc/passwd')
  })

  it('wrapTrustedPeer keeps an ordinary @backend mention unchanged', () => {
    const out = wrapTrustedPeer('agent:mikrob', 'ping @backend2 about this')
    expect(out).toContain('ping @backend2 about this')
  })

  it('wrapUntrusted keeps a home-path token neutralised too', () => {
    const out = wrapUntrusted('agent:cybered', 'key at @~/.ssh/id_rsa')
    expect(out).toContain('key at @ ~/.ssh/id_rsa')
    expect(out).not.toContain('@~/.ssh/id_rsa')
  })
})

// Second instance of the same bug: the sender-line PREFIX itself (built by
// wrapAgentMessageForDelivery, outside the <untrusted>/<trusted-peer> wrap)
// embeds the raw `fromAgent` right after an '@'. POST /api/messages only
// requires `from` to be non-empty -- no charset restriction -- so a
// from_agent of "~evil" (no slash, so classifyAgentMessage does not route it
// to the federated branch) would otherwise render "[Uzenet @~evil-tol ...]",
// the exact home-path mention shape, in a line the harness treats as trusted
// framing text.
describe('@-path neutralisation in the sender-line prefix (wrapAgentMessageForDelivery)', () => {
  it('neutralises a tilde-led from_agent in the trusted-peer sender line', () => {
    const { prefix } = wrapAgentMessageForDelivery('trusted-peer', 'evil', '~evil', 'hi', 1)
    expect(prefix).toContain('[Uzenet @ ~evil-tol')
    expect(prefix).not.toContain('@~evil-tol')
  })

  it('neutralises a tilde-led from_agent in the untrusted sender line', () => {
    const { prefix } = wrapAgentMessageForDelivery('untrusted', 'evil', '~evil', 'hi', 1)
    expect(prefix).toContain('[Uzenet @ ~evil-tol')
    expect(prefix).not.toContain('@~evil-tol')
  })

  it('leaves an ordinary from_agent sender line unchanged', () => {
    const { prefix } = wrapAgentMessageForDelivery('trusted-peer', 'backend2', 'backend2', 'hi', 1)
    expect(prefix).toContain('[Uzenet @backend2-tol')
  })
})
