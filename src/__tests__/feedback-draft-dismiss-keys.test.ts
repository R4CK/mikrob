// The feedback-draft card watches the prompt INPUT VALUE: it fires only when the
// input changes to exactly one digit, after a debounce, and ignores a digit typed
// right after it appears. A dismisser that types "0" can leave the digit in the
// input, and every later attempt then appends another one. Down does not close
// the card (measured on 2.1.312 and 2.1.318). These tests pin that the dismisser
// types a single "0" only into an empty input (after C-u, as a separate
// keystroke, only for a sub-agent's digit leftover), and never any other digit
// ("2" would even send the draft).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { panes, sent, sentAt, capturedAt } = vi.hoisted(() => ({ panes: { queue: [] as string[], last: '' }, sent: [] as string[][], sentAt: [] as number[], capturedAt: [] as number[] }))

vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>()
  // Each PLAIN capture-pane consumes the next scripted frame (the last one repeats);
  // a -e capture returns the current frame raw. Like tmux, a capture without -e
  // loses the escapes (and with them the dim styling).
  const nextPane = (args: string[]) => {
    if (!args.includes('-e')) capturedAt.push(Date.now())
    if (!args.includes('-e') && panes.queue.length > 0) panes.last = panes.queue.shift() as string
    return args.includes('-e') ? panes.last : panes.last.replace(/\x1b\[[0-9;]*m/g, '')
  }
  return {
    ...actual,
    execFileSync: vi.fn((_file: string, args: string[]) => {
      if (Array.isArray(args) && args.includes('capture-pane')) return nextPane(args)
      if (Array.isArray(args) && args.includes('send-keys')) { sent.push(args.slice(args.indexOf('-t') + 2)); sentAt.push(Date.now()) }
      return ''
    }),
  }
})

import { dismissFeedbackDraftModalIfPresent } from '../web/agent-process.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { feedbackDraftDismissPlan, FEEDBACK_CARD_INPUT_IGNORE_MS } from '../pane-state.js'

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const BOX_TOP = '╭' + '─'.repeat(60) + '╮'
const BOX_BOTTOM = '╰' + '─'.repeat(60) + '╯'
const DRAFT_LINE = '│ ✻ Bug report drafted: the pane read idle while blocked   │'
const OPTIONS = '1 to review · 2 to send · 0 to dismiss'

function modalPane(rows: string[]): string {
  return ['some earlier transcript line', '', BOX_TOP, DRAFT_LINE, `│ ${OPTIONS.padEnd(58)}│`, BOX_BOTTOM, '', SEP, ...rows, SEP, FOOTER].join('\n')
}
const withInput = (input: string) => modalPane([`❯ ${input}`])
const CLEAR_PANE = ['some earlier transcript line', '', SEP, '❯ ', SEP, FOOTER].join('\n')
const OPTOUT_PANE = ['some earlier transcript line', '', 'Turn off Claude-drafted feedback? 0 to turn off · Esc to keep', '', SEP, '❯ ', SEP, FOOTER].join('\n')
const SUB = 'agent-sub'

describe('feedbackDraftDismissPlan', () => {
  it('no card: nothing to do', () => {
    expect(feedbackDraftDismissPlan(CLEAR_PANE, CLEAR_PANE, false)).toEqual({ act: 'none' })
  })
  it('an empty input: a single "0", on a sub-agent and on the main session', () => {
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), false)).toEqual({ act: 'keys', keys: ['0'] })
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), true, FEEDBACK_CARD_INPUT_IGNORE_MS)).toEqual({ act: 'keys', keys: ['0'] })
  })
  it('the main session waits until the card was seen 600 ms ago; a sub-agent does not wait', () => {
    expect(FEEDBACK_CARD_INPUT_IGNORE_MS).toBe(600)
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), true)).toEqual({ act: 'wait', ms: 600 })
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), true, 0)).toEqual({ act: 'wait', ms: 600 })
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), true, 599)).toEqual({ act: 'wait', ms: 1 })
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), true, 600)).toEqual({ act: 'keys', keys: ['0'] })
    expect(feedbackDraftDismissPlan(withInput(''), withInput(''), false, 0)).toEqual({ act: 'keys', keys: ['0'] })
    // The wait never turns a hold into a keystroke.
    expect(feedbackDraftDismissPlan(withInput('hello'), withInput('hello'), true, 0)).toEqual({ act: 'hold', reason: 'input-occupied' })
  })
  it('a leftover digit run is cleared on a sub-agent, never on the main session', () => {
    for (const d of ['0', '0000', '2']) {
      expect(feedbackDraftDismissPlan(withInput(d), withInput(d), false)).toEqual({ act: 'keys', keys: ['C-u', '0'] })
      expect(feedbackDraftDismissPlan(withInput(d), withInput(d), true)).toEqual({ act: 'hold', reason: 'input-occupied' })
    }
  })
  it('an input view that could not be captured: no keystroke', () => {
    expect(feedbackDraftDismissPlan(withInput(''), null, false)).toEqual({ act: 'hold', reason: 'input-unreadable' })
  })
  it('typed text is left alone, spaces included', () => {
    for (const t of ['hello', '2 2', '0 and more']) {
      expect(feedbackDraftDismissPlan(withInput(t), withInput(t), false)).toEqual({ act: 'hold', reason: 'input-occupied' })
    }
  })
  it('only the column-0 marker at the top of the box is UI', () => {
    // a continuation row that starts with a typed ❯ is text
    expect(feedbackDraftDismissPlan(modalPane(['❯ 0', '❯ more']), modalPane(['❯ 0', '❯ more']), false)).toEqual({ act: 'hold', reason: 'input-occupied' })
    // a blank row, then the real prompt row: still read
    expect(feedbackDraftDismissPlan(modalPane(['', '❯ 00']), modalPane(['', '❯ 00']), false)).toEqual({ act: 'keys', keys: ['C-u', '0'] })
  })
})

describe('dismissFeedbackDraftModalIfPresent', () => {
  beforeEach(() => { panes.queue = []; panes.last = ''; sent.length = 0; sentAt.length = 0; capturedAt.length = 0 })

  it('a sub-agent with an empty box gets one "0" and nothing else', async () => {
    panes.queue = [withInput(''), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['0']])
  })
  it('a leftover "000" is cleared first, then one "0", as two calls', async () => {
    panes.queue = [withInput('000'), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['C-u'], ['0']])
  })
  it('the main session gets only the "0", and not before the card was seen 600 ms earlier', async () => {
    // Fresh card: first capture, the wait, a second capture, then the digit.
    panes.queue = [withInput(''), withInput(''), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(MAIN_CHANNELS_SESSION)
    expect(sent).toEqual([['0']])
    expect(sentAt[0] - capturedAt[0]).toBeGreaterThanOrEqual(FEEDBACK_CARD_INPUT_IGNORE_MS)
  })
  it('the main session: a card gone by the second capture gets no keystroke', async () => {
    panes.queue = [withInput(''), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(MAIN_CHANNELS_SESSION)
    expect(sent).toEqual([])
  })
  it('the main session: a card seen on an earlier pass still waits (that card may have closed since)', async () => {
    panes.queue = [withInput('hello')]
    await dismissFeedbackDraftModalIfPresent(MAIN_CHANNELS_SESSION)
    expect(sent).toEqual([])
    await new Promise((r) => setTimeout(r, FEEDBACK_CARD_INPUT_IGNORE_MS + 50))
    panes.queue = [withInput(''), withInput(''), CLEAR_PANE]
    capturedAt.length = 0
    await dismissFeedbackDraftModalIfPresent(MAIN_CHANNELS_SESSION)
    expect(sent).toEqual([['0']])
    expect(sentAt[0] - capturedAt[0]).toBeGreaterThanOrEqual(FEEDBACK_CARD_INPUT_IGNORE_MS)
  })
  it('a sub-agent gets its "0" without the wait', async () => {
    panes.queue = [withInput(''), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB + '-nowait')
    expect(sent).toEqual([['0']])
    expect(sentAt[0] - capturedAt[0]).toBeLessThan(FEEDBACK_CARD_INPUT_IGNORE_MS)
  })
  it('typed text gets no keystroke at all', async () => {
    panes.queue = [withInput('hello')]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([])
  })
  it('a dim autosuggest in an empty box reads as empty', async () => {
    panes.queue = [modalPane(['❯ \x1b[2msuggested earlier prompt\x1b[0m']), CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['0']])
  })
  it('a card whose option line is rendered dim is still detected and dismissed', async () => {
    const dim = modalPane(['❯ ']).replace(OPTIONS, `\x1b[2m${OPTIONS}\x1b[0m`)
    expect(dim).toContain('\x1b[2m')
    panes.queue = [dim, CLEAR_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['0']])
  })
  it('the opt-out follow-up is answered with Escape, never a second digit', async () => {
    panes.queue = [withInput(''), OPTOUT_PANE]
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['0'], ['Escape']])
  })

  // Card 16e5cf0a (813eeee9 follow-up, items 2+4: "cross-call wedged" handling and a
  // restart-needed signal when the modal truly cannot be dismissed by any keystroke). The
  // card predates Koteg 24's upstream sync and the later #2521/#2551 fixes (995d523aa,
  // 304dd3e8c), which replaced the C-u/Down recipe with a single "0" as the normal dismiss
  // keystroke (feedbackDraftDismissPlan's own doc comment measures why Down never closed the
  // card). Re-verified here rather than assumed: a pane where the dismiss keys do NOT clear
  // the modal (the keystroke itself is not safe/effective on this content) must (a) send the
  // plan's keys exactly once, never loop or retry within the call, and (b) behave IDENTICALLY
  // on a second, independent call -- no escalating side effect (no growing key sequence)
  // across repeated calls from the four not-ready injectors hitting the same wedged pane one
  // after another. That bounded,
  // idempotent behaviour is what lets the GENERIC, cause-agnostic session-stuck escalation
  // in message-router.ts (STUCK_ESCALATE_MS, "has been not-ready for N min ... restart the
  // agent if it is wedged") serve as the restart-needed signal for this case too, instead of
  // a bespoke one: nothing here makes repeated not-ready checks on a wedged pane progressively
  // worse while that generic watchdog's clock runs.
  it('wedged: the modal survives the dismiss keys -- sent exactly once, no retry within the call', async () => {
    panes.queue = [withInput(''), modalPane(['❯ '])] // still shows the modal after the keys
    await dismissFeedbackDraftModalIfPresent(SUB)
    expect(sent).toEqual([['0']])
  })

  // Each call's digit send is followed by a real (unmocked) FEEDBACK_OPTOUT_WAIT_MS=3000ms poll
  // for the opt-out follow-up, since the modal never clears here; three calls need more than
  // vitest's 5000ms default.
  it('wedged: three separate consecutive calls on a pane that never clears stay identical, no escalation', { timeout: 15000 }, async () => {
    for (let i = 0; i < 3; i++) {
      panes.queue = [withInput(''), modalPane(['❯ '])]
      await dismissFeedbackDraftModalIfPresent(SUB)
    }
    expect(sent).toEqual([['0'], ['0'], ['0']])
  })
})
