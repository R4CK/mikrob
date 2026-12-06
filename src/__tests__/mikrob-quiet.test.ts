import { describe, it, expect } from 'vitest'
import { mikrobQuietVerdict, type MikrobQuietInputs } from '../web/mikrob-quiet.js'

const ALL_CLEAR: MikrobQuietInputs = {
  paneState: 'idle',
  taskInFlight: false,
  ownerQuestionOpen: false,
  pendingMessage: false,
}

describe('mikrobQuietVerdict', () => {
  it('is quiet when every signal is clear', () => {
    expect(mikrobQuietVerdict(ALL_CLEAR)).toEqual({ quiet: true, reason: 'quiet' })
  })

  it('fails closed on an unknown pane state', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, paneState: null }))
      .toEqual({ quiet: false, reason: 'unknown-pane-state' })
  })

  it('blocks on a busy pane, naming the state', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, paneState: 'working' }))
      .toEqual({ quiet: false, reason: 'pane-busy:working' })
  })

  it('blocks on a dead pane too (not just "working")', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, paneState: 'dead' }))
      .toEqual({ quiet: false, reason: 'pane-busy:dead' })
  })

  it('fails closed on an unreadable task-in-flight signal', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, taskInFlight: null }))
      .toEqual({ quiet: false, reason: 'unknown-task-in-flight' })
  })

  it('blocks when a scheduled task is in flight', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, taskInFlight: true }))
      .toEqual({ quiet: false, reason: 'task-in-flight' })
  })

  it('fails closed on an unreadable owner-question signal', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, ownerQuestionOpen: null }))
      .toEqual({ quiet: false, reason: 'unknown-owner-question' })
  })

  it('blocks on an unanswered owner (Telegram) message', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, ownerQuestionOpen: true }))
      .toEqual({ quiet: false, reason: 'unanswered-telegram' })
  })

  it('fails closed on an unreadable pending-message signal', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, pendingMessage: null }))
      .toEqual({ quiet: false, reason: 'unknown-pending-message' })
  })

  it('blocks on a pending inter-agent message', () => {
    expect(mikrobQuietVerdict({ ...ALL_CLEAR, pendingMessage: true }))
      .toEqual({ quiet: false, reason: 'pending-inter-agent-message' })
  })

  it('reports the first blocking signal when several are true at once', () => {
    expect(mikrobQuietVerdict({
      paneState: 'working', taskInFlight: true, ownerQuestionOpen: true, pendingMessage: true,
    })).toEqual({ quiet: false, reason: 'pane-busy:working' })
  })
})
