import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { applyCorrectionFanout } from '../app/correctionFanout.js'
import { resetBubbleLedger } from '../app/pendingBubbles.js'
import { turnController } from '../app/turnController.js'
import { getTurnState, resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import {
  hydrateLiveSessionInflight,
  liveSessionInflightMessages,
  persistedCorrectionPrefix,
  signalFreshSessionBoundary,
  writeActiveSessionFile
} from '../app/useSessionLifecycle.js'

describe('fresh session boundary', () => {
  it('signals only when a live session is replaced by a different session', () => {
    const onFreshSessionStarted = vi.fn()

    expect(signalFreshSessionBoundary('old-session', 'new-session', onFreshSessionStarted)).toBe(true)
    expect(signalFreshSessionBoundary(null, 'first-session', onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('same-session', 'same-session', onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('old-session', null, onFreshSessionStarted)).toBe(false)
    expect(signalFreshSessionBoundary('old-session', 'new-session')).toBe(false)
    expect(onFreshSessionStarted).toHaveBeenCalledOnce()
    expect(onFreshSessionStarted).toHaveBeenCalledWith('new-session')
  })
})

describe('writeActiveSessionFile', () => {
  let dir = ''

  afterEach(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true })
      dir = ''
    }
  })

  it('writes the actual resumed session id for the shell exit summary', () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-tui-active-'))
    const path = join(dir, 'active.json')

    writeActiveSessionFile('actual_session', path)

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ session_id: 'actual_session' })
  })

  it('keeps an unsaved reply on later writes of the same session, as a reconnect makes', () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-tui-active-'))
    const path = join(dir, 'active.json')

    writeActiveSessionFile('lossy_session', path, 'disk_full')
    writeActiveSessionFile('lossy_session', path)

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ session_id: 'lossy_session', unsaved: 'disk_full' })

    writeActiveSessionFile('other_session', path)

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ session_id: 'other_session' })
  })
})

describe('live session activation in-flight state', () => {
  beforeEach(() => {
    resetUiState()
    resetTurnState()
    resetBubbleLedger()
    turnController.fullReset()
    patchUiState({ streaming: true })
  })

  it('keeps the in-flight user prompt in history and hydrates partial assistant text', () => {
    const inflight = { assistant: 'partial answer', streaming: true, user: 'write a long answer' }

    expect(liveSessionInflightMessages(inflight)).toEqual([{ role: 'user', text: 'write a long answer' }])

    hydrateLiveSessionInflight(inflight)

    expect(turnController.bufRef).toBe('partial answer')
    expect(getTurnState().streaming).toBe('partial answer')
  })

  it('preserves synthetic turn display metadata while rebuilding live history', () => {
    const inflight = {
      assistant: '',
      display_kind: 'process_complete',
      display_metadata: { display_text: 'Finished syncing the workspace' },
      streaming: true,
      user: 'process completed'
    }

    expect(liveSessionInflightMessages(inflight)).toEqual([
      {
        kind: 'event',
        role: 'system',
        text: 'Finished syncing the workspace'
      }
    ])
  })

  it('ignores empty in-flight payloads', () => {
    expect(liveSessionInflightMessages({ assistant: '', streaming: false, user: '   ' })).toEqual([])

    hydrateLiveSessionInflight({ assistant: '', streaming: false, user: '' })

    expect(turnController.bufRef).toBe('')
    expect(getTurnState().streaming).toBe('')
  })

  it('rebuilds accepted corrections at their arrival boundaries: sealed output above, tail streaming below', () => {
    const inflight = {
      assistant: 'First half of the reply. Second half after the correction.',
      corrections: ['change the approach'],
      correction_offsets: ['First half of the reply.'.length],
      streaming: true,
      user: 'write a long answer'
    }

    expect(liveSessionInflightMessages(inflight)).toEqual([
      { role: 'user', text: 'write a long answer' },
      { role: 'assistant', text: 'First half of the reply.' },
      { role: 'user', text: 'change the approach' }
    ])

    hydrateLiveSessionInflight(inflight)

    expect(turnController.bufRef).toBe(' Second half after the correction.')
  })

  it('keeps multiple corrections in arrival order, clamping out-of-range offsets to the snapshot end', () => {
    const inflight = {
      assistant: 'one two',
      corrections: ['first steer', 'second steer'],
      correction_offsets: [3, 99],
      streaming: true,
      user: 'go'
    }

    expect(liveSessionInflightMessages(inflight)).toEqual([
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'one' },
      { role: 'user', text: 'first steer' },
      { role: 'assistant', text: ' two' },
      { role: 'user', text: 'second steer' }
    ])

    hydrateLiveSessionInflight(inflight)

    expect(turnController.bufRef).toBe('')
  })

  it('still shows corrections without trustworthy offsets, after the prompt, hydrating the full reply', () => {
    const inflight = {
      assistant: 'the streamed reply so far',
      corrections: ['a correction from an older gateway'],
      streaming: true,
      user: 'the prompt'
    }

    expect(liveSessionInflightMessages(inflight)).toEqual([
      { role: 'user', text: 'the prompt' },
      { role: 'user', text: 'a correction from an older gateway' }
    ])

    hydrateLiveSessionInflight(inflight)

    expect(turnController.bufRef).toBe('the streamed reply so far')
  })

  it('does not repaint a correction the loop already flushed, and keeps the rest in arrival order', () => {
    // The reconnect landed after the turn loop applied and persisted the FIRST correction:
    // history owns it, the journal still carries both until the claim settles.
    const durable = [
      { role: 'user' as const, text: 'write a long answer' },
      { role: 'assistant' as const, text: 'First half of the reply.' },
      { correction: true, role: 'user' as const, text: 'first steer' }
    ]
    const inflight = {
      assistant: '',
      corrections: ['first steer', 'second steer'],
      correction_offsets: [0, 0],
      streaming: true,
      user: ''
    }

    expect(persistedCorrectionPrefix(['first steer', 'second steer'], durable)).toBe(1)
    expect(liveSessionInflightMessages(inflight, durable)).toEqual([{ role: 'user', text: 'second steer' }])

    hydrateLiveSessionInflight(inflight, durable)

    expect(turnController.bufRef).toBe('')
  })

  it('projects no correction rows when every journal entry already has its durable row', () => {
    const durable = [
      { role: 'user' as const, text: 'write a long answer' },
      { role: 'assistant' as const, text: 'First half.' },
      { correction: true, role: 'user' as const, text: 'first steer' },
      { role: 'assistant' as const, text: 'Second half.' },
      { correction: true, role: 'user' as const, text: 'second steer' }
    ]

    expect(liveSessionInflightMessages({
      assistant: '',
      corrections: ['first steer', 'second steer'],
      correction_offsets: [0, 0],
      streaming: true,
      user: ''
    }, durable)).toEqual([])
  })

  it('reconnect then reload neither loses nor duplicates a correction across the flush boundary', () => {
    const inflight = {
      assistant: '',
      corrections: ['first steer', 'second steer'],
      correction_offsets: [0, 0],
      streaming: true,
      user: ''
    }
    // Reconnect #1: nothing flushed yet — the journal is the only source of the words.
    const beforeFlush = [{ role: 'user' as const, text: 'write a long answer' }]
    expect(liveSessionInflightMessages(inflight, beforeFlush)).toEqual([
      { role: 'user', text: 'first steer' },
      { role: 'user', text: 'second steer' }
    ])

    // Reload #2: the loop flushed the first correction (its assistant segment too).
    const afterFlush = [
      { role: 'user' as const, text: 'write a long answer' },
      { role: 'assistant' as const, text: 'First half of the reply.' },
      { correction: true, role: 'user' as const, text: 'first steer' }
    ]
    const reload = [
      ...afterFlush,
      ...liveSessionInflightMessages(inflight, afterFlush).map(msg => ({ role: msg.role, text: msg.text }))
    ]

    expect(reload.filter(msg => msg.role === 'user').map(msg => msg.text)).toEqual([
      'write a long answer',
      'first steer',
      'second steer'
    ])
  })

  it('paints a correction the snapshot already carries once when its accepted frame replays after the attach', () => {
    // The attach watermark and the journal read are two moments: a correction accepted
    // between them is both in `inflight.corrections` and in the held accepted frame.
    // Its journal ticket is the identity that makes the replay a no-op.
    const inflight = {
      assistant: '',
      correction_ids: ['c-concurrent'],
      correction_offsets: [0],
      corrections: ['concurrent correction'],
      streaming: true,
      user: ''
    }
    const painted = [...liveSessionInflightMessages(inflight, [{ role: 'user' as const, text: 'original' }])]

    applyCorrectionFanout({
      correction_id: 'c-concurrent',
      execution_generation: 1,
      status: 'accepted',
      text: 'concurrent correction',
      verb: 'steer'
    }, msg => painted.push(msg))

    expect(painted.map(msg => `${msg.role}:${msg.text}`)).toEqual(['user:concurrent correction'])
  })

  it('keeps a correction whose text equals the opening prompt: history has no correction row to suppress it', () => {
    // The durable row here is the turn's OPENING prompt, not the correction's. Text
    // alone cannot tell the two apart; only a durable correction row may suppress the
    // journal's copy.
    const inflight = {
      assistant: '',
      correction_ids: ['c-repeat'],
      correction_offsets: [0],
      corrections: ['repeat'],
      streaming: true,
      user: ''
    }

    expect(liveSessionInflightMessages(inflight, [{ role: 'user' as const, text: 'repeat' }]))
      .toEqual([{ role: 'user', text: 'repeat' }])
  })
})
