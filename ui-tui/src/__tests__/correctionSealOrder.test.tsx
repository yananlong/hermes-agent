import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { renderSync, Text } from '@hermes/ink'
import { canonicalEvent } from '@hermes/shared/gateway-canonical'
import { useStore } from '@nanostores/react'
import React from 'react'
import { expect, it, vi } from 'vitest'

import { applyCorrectionFanout } from '../app/correctionFanout.js'
import { createGatewayEventHandler } from '../app/createGatewayEventHandler.js'
import { stagePastes, takePastes } from '../app/pasteStore.js'
import { markCorrectionShown, resetBubbleLedger, wasAdmissionShown } from '../app/pendingBubbles.js'
import { turnController } from '../app/turnController.js'
import { getTurnState } from '../app/turnStore.js'
import { $uiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { useSubmission } from '../app/useSubmission.js'
import { useQueue } from '../hooks/useQueue.js'

// The arrival-order contract for an accepted mid-turn correction (#73793's TUI mirror):
// the words land AFTER the assistant/tool output the user already watched stream, the
// turn keeps running below them, and completion's archive never inverts that order.
// One shared transcript collector observes both the submission pipeline and the
// gateway event handler, exactly as useMainApp threads one appendMessage into both.

type Painted = Array<{ role: string; text: string; tools?: string[] }>

function mount(
  busyInputMode: 'interrupt' | 'steer',
  controlReply: () => Promise<unknown> = () => Promise.resolve({ status: 'redirected', execution_generation: 1 })
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ink-correction-seal-')))
  vi.stubEnv('HERMES_HOME', home)
  resetUiState()

  const info = { model: 'test', skills: {}, tools: {}, profile_name: 'default',
    stored_session_id: 'stored-owner', execution_epoch: '1', execution_generation: 1, running: true }

  patchUiState({ sid: 'owner', info, busy: true, status: 'running…', busyInputMode })
  const calls: Array<{ method: string; params: any }> = []

  const request = vi.fn((method: string, params: any) => {
    calls.push({ method, params })

    if (method === 'input.detect_drop') { return Promise.resolve({ matched: false }) }

    if (method === 'session.redirect' || method === 'session.steer') { return controlReply() }

    if (method === 'prompt.submit') {
      return Promise.resolve({ admission_id: `adm-${params.submission_id}`, input_id: params.submission_id,
        target_session_id: 'stored-owner', target_profile_home: home, status: 'queued' })
    }

    throw new Error(`unexpected RPC: ${method}`)
  })

  const gw = { request, isCanonical: true } as any
  let queue!: ReturnType<typeof useQueue>
  let submission!: ReturnType<typeof useSubmission>
  const painted: Painted = []

  const appendMessage = (msg: any) => { painted.push({ role: msg.role, text: msg.text, ...(msg.tools && { tools: msg.tools }) }) }
  const noop = () => {}

  const onEvent = createGatewayEventHandler({
    composer: { dequeue: () => undefined, queueEditRef: { current: null }, sendQueued: noop, setInput: noop },
    gateway: { gw, rpc: async () => null },
    session: { STARTUP_RESUME_ID: '', colsRef: { current: 80 }, newSession: noop, resetSession: noop, resumeById: noop, setCatalog: noop },
    submission: { submitRef: { current: noop } }, system: { bellOnComplete: false, sys: noop },
    transcript: { appendMessage, panel: noop, setHistoryItems: noop },
    voice: { setProcessing: noop, setRecording: noop, setVoiceEnabled: noop }
  } as any)

  const event = (type: string, payload: Record<string, unknown>) =>
    onEvent(canonicalEvent({ type, session_id: 'owner',
      // Lifecycle events (message.start/complete) carry the execution stamp the
      // owner-epoch fence requires; anything else ignores the extra fields.
      payload: { execution_epoch: '1', execution_generation: 1, ...payload } } as any) as any)

  const start = () => event('message.start', {})
  const delta = (text: string) => event('message.delta', { text })
  const toolStart = (id: string, name: string, context: string) => event('tool.start', { tool_id: id, name, context })
  const toolComplete = (id: string, name: string) => event('tool.complete', { tool_id: id, name, summary: '' })
  const complete = (text: string) => event('message.complete', { text })

  function Harness() {
    const ui = useStore($uiState)
    queue = useQueue(gw)
    submission = useSubmission({
      appendMessage,
      composerActions: { ...queue, prependQueue: queue.prependQ, takeQueue: queue.takeQ, removeQueue: queue.removeQ,
        pushHistory: noop, clearIn: noop } as any,
      composerRefs: { queueRef: queue.queueRef, queueEditRef: queue.queueEditRef, tokensRef: { current: [] } } as any,
      composerState: { input: '', inputBuf: [], completions: [] } as any,
      gw, setLastUserMsg: noop, slashRef: { current: () => true },
      submitRef: { current: noop }, sys: noop
    })

    return <Text>{ui.status} {queue.queuedDisplay.join('|')}</Text>
  }

  const instance = renderSync(<Harness />, {
    stdin: new PassThrough() as any,
    stdout: Object.assign(new PassThrough(), { columns: 80, rows: 20, isTTY: false }) as any,
    stderr: new PassThrough() as any, patchConsole: false
  })

  // Rows the transcript settled, in append order — the assertion surface.
  const lines = () => painted.map(msg => `${msg.role}:${msg.text}`).filter(line => line !== 'system:')
  const userRows = (text: string) => painted.filter(msg => msg.role === 'user' && msg.text === text)

  return {
    calls, lines, userRows,
    start, delta, toolStart, toolComplete, complete,
    event,
    get queue() { return queue }, get submission() { return submission },
    cleanup() { instance.unmount(); turnController.fullReset(); resetUiState(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) }
  }
}

const streamedLiveTurn = (h: ReturnType<typeof mount>) => {
  h.start()
  h.delta('Running the slow probe first.')
  h.toolStart('t-1', 'Terminal', 'sleep 20')
  // recordToolStart flushed the narration into a sealed segment; the tool runs on.
  expect(getTurnState().streamSegments.map(msg => `${msg.role}:${msg.text}`)).toEqual(['assistant:Running the slow probe first.'])
}

it('places an accepted redirect after the streamed narration and tool trail it follows, and keeps the turn running below it', async () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('redirect correction')
    await expect.poll(() => h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'user:redirect correction'
    ])
    // The live region no longer duplicates the sealed narration; the interrupted
    // tool keeps its live row (the seal never ends the turn).
    expect(getTurnState().streamSegments).toEqual([])
    expect(getTurnState().tools.map(tool => tool.id)).toEqual(['t-1'])
    expect($uiState.get()).toMatchObject({ busy: true })

    // The redirected model streams BELOW the correction, and completion archives the
    // post-correction output after it — the order never inverts at the turn boundary.
    h.delta('Done with the fast')
    h.toolComplete('t-1', 'Terminal')
    h.complete('Done with the fast path.')
    expect(h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'user:redirect correction',
      'assistant:Done with the fast path.'
    ])
    // Single paint: exactly one correction row survived the whole turn.
    expect(h.userRows('redirect correction')).toHaveLength(1)
  } finally { h.cleanup() }
})

it('places an accepted steer (queued ack) the same way a redirect lands', async () => {
  const h = mount('steer', () => Promise.resolve({ status: 'queued', execution_generation: 1 }))

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('steer while tools run')
    await expect.poll(() => h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'user:steer while tools run'
    ])
    expect(getTurnState().streamSegments).toEqual([])
    expect($uiState.get()).toMatchObject({ busy: true })
  } finally { h.cleanup() }
})

it('lands the correction after the turn archive when the ack follows completion', async () => {
  let ack!: (value: unknown) => void
  const h = mount('interrupt', () => new Promise(resolve => { ack = resolve }))

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('late correction')
    // The turn completes while the control RPC is still in flight.
    h.delta('All done with the slow probe.')
    h.toolComplete('t-1', 'Terminal')
    h.complete('All done with the slow probe.')
    expect(h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'assistant:All done with the slow probe.'
    ])

    ack({ status: 'redirected', execution_generation: 1 })
    await expect.poll(() => h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'assistant:All done with the slow probe.',
      'user:late correction'
    ])
    expect(h.userRows('late correction')).toHaveLength(1)
  } finally { h.cleanup() }
})

it('paints nothing and leaves the live turn untouched when the ack arrives unfocused', async () => {
  let ack!: (value: unknown) => void
  const h = mount('interrupt', () => new Promise(resolve => { ack = resolve }))

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('unfocused correction')
    patchUiState({ sid: 'other-session' })
    ack({ status: 'redirected', execution_generation: 1 })
    await new Promise(resolve => setImmediate(resolve))

    // Another view owns the screen: no seal, no painted words, the live region intact.
    expect(h.lines()).toEqual([])
    expect(getTurnState().streamSegments.map(msg => `${msg.role}:${msg.text}`)).toEqual(['assistant:Running the slow probe first.'])
  } finally { h.cleanup() }
})

it('does not repaint the accepted correction from the pending-submissions fanout', async () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('redirect correction')
    await expect.poll(() => h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'user:redirect correction'
    ])

    // A busy-time admission the authority started paints once from the fanout; the
    // correction has no admission row, so the fanout can never repaint it. The
    // started transition must be observed by this client (queued → started).
    const follower = (status: string) => h.event('session.info', { stored_session_id: 'stored-owner', running: true,
      execution_generation: 1, revision: 4, execution_epoch: '1',
      pending: [{ admission_id: 'adm-f', input_id: 'in-f', text: 'queued follower', status, sequence: 1,
        outcome: null, authority_epoch: 1, execution_generation: null,
        ref: { profile_id: '/tmp/profile', session_id: 'stored-owner' } }] })
    follower('queued')
    follower('started')
    await expect.poll(() => h.lines()).toEqual([
      'assistant:Running the slow probe first.',
      'user:redirect correction',
      'user:queued follower'
    ])
    expect(h.userRows('redirect correction')).toHaveLength(1)
  } finally { h.cleanup() }
})

// A correction is accepted on ONE client, but every attached viewer must see the words live:
// the authority journals them and publishes an `accepted` frame (gateway/session_corrections.py).
// Before the fanout was handled, the other viewers showed the words only after a reconnect.
it('paints an accepted correction another client submitted, at the same arrival boundary', () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    h.event('correction', {
      correction_id: 'c-other',
      execution_generation: 1,
      status: 'accepted',
      text: 'steered from the other client',
      verb: 'steer'
    })

    expect(h.lines()).toEqual(['assistant:Running the slow probe first.', 'user:steered from the other client'])
    // The seal archived the streamed narration; the turn itself keeps running below the words.
    expect(getTurnState().streamSegments).toEqual([])
    expect($uiState.get()).toMatchObject({ busy: true })
  } finally {
    h.cleanup()
  }
})

it('paints every accepted correction in arrival order and never twice when a frame replays', () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    const frame = {
      correction_id: 'c-1',
      execution_generation: 1,
      status: 'accepted',
      text: 'first steer',
      verb: 'steer'
    }

    h.event('correction', frame)
    h.event('correction', { ...frame, correction_id: 'c-2', text: 'second steer' })
    h.event('correction', frame)

    expect(h.lines().filter(line => line.startsWith('user:'))).toEqual(['user:first steer', 'user:second steer'])
  } finally {
    h.cleanup()
  }
})

it('does not repaint the correction this client submitted and already painted optimistically', () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    // What settleControlReply records when it paints its own accepted reply.
    markCorrectionShown('c-own')
    h.event('correction', {
      correction_id: 'c-own',
      execution_generation: 1,
      status: 'accepted',
      text: 'my own correction',
      verb: 'redirect'
    })

    expect(h.userRows('my own correction')).toHaveLength(0)
  } finally {
    h.cleanup()
  }
})

it('never paints a requeued correction again when it was already painted — the queued admission owns that row', () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    // The words were painted before the turn ended (at submit, or from the accepted
    // fanout frame): the requeue keeps the admission from painting a second bubble.
    markCorrectionShown('c-lost')
    h.event('correction', {
      admission_id: 'adm-requeued',
      correction_id: 'c-lost',
      // An older generation: the requeue frame only names the queued admission, so the
      // generation fence that guards painting must not drop the bookkeeping.
      execution_generation: 0,
      status: 'requeued',
      text: 'undelivered words',
      verb: 'steer'
    })

    expect(h.userRows('undelivered words')).toHaveLength(0)
    // The admission named by the frame is marked so the queue's start paints no second bubble.
    expect(wasAdmissionShown('adm-requeued')).toBe(true)
  } finally {
    h.cleanup()
  }
})

it('paints a requeued correction this client never saw when its admission starts', async () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    // Only the requeue frame reached this client (the accepted frame is outside its replay
    // window): nothing painted the words, so the admission's start must.
    h.event('correction', {
      admission_id: 'adm-unpainted',
      correction_id: 'c-unpainted',
      execution_generation: 0,
      status: 'requeued',
      text: 'never painted words',
      verb: 'steer'
    })

    expect(h.userRows('never painted words')).toHaveLength(0)
    // Not marked: the still-unpainted correction must reach the screen at the start.
    expect(wasAdmissionShown('adm-unpainted')).toBe(false)

    const follower = (status: string) => h.event('session.info', { stored_session_id: 'stored-owner', running: true,
      execution_generation: 1, revision: 4, execution_epoch: '1',
      pending: [{ admission_id: 'adm-unpainted', input_id: 'in-unpainted', text: 'never painted words', status,
        sequence: 1, outcome: null, authority_epoch: 1, execution_generation: null,
        ref: { profile_id: '/tmp/profile', session_id: 'stored-owner' } }] })
    follower('queued')
    follower('started')

    await expect.poll(() => h.userRows('never painted words')).toHaveLength(1)
    expect(h.lines()).toEqual(['user:never painted words'])
  } finally {
    h.cleanup()
  }
})

it('paints a requeued correction once when its accepted frame lands before the admission starts', async () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    h.event('correction', {
      admission_id: 'adm-late',
      correction_id: 'c-late',
      execution_generation: 1,
      status: 'requeued',
      text: 'late words',
      verb: 'steer'
    })
    // The accepted frame was buffered (or replayed) after the requeue frame: it paints.
    h.event('correction', {
      correction_id: 'c-late',
      execution_generation: 1,
      status: 'accepted',
      text: 'late words',
      verb: 'steer'
    })
    expect(h.userRows('late words')).toHaveLength(1)

    const follower = (status: string) => h.event('session.info', { stored_session_id: 'stored-owner', running: true,
      execution_generation: 1, revision: 4, execution_epoch: '1',
      pending: [{ admission_id: 'adm-late', input_id: 'in-late', text: 'late words', status,
        sequence: 1, outcome: null, authority_epoch: 1, execution_generation: null,
        ref: { profile_id: '/tmp/profile', session_id: 'stored-owner' } }] })
    follower('queued')
    follower('started')

    await expect.poll(() => h.userRows('late words')).toHaveLength(1)
  } finally {
    h.cleanup()
  }
})

it('paints the submitter’s paste chip display from the accepted fanout and consumes the bodies', () => {
  resetBubbleLedger()
  turnController.fullReset()
  const display = 'review [[PASTE:12]]'
  const body = 'review long pasted body'
  stagePastes(display, body, [{ kind: 'paste', label: '[[PASTE:12]]', text: 'long pasted body' }])

  const rows: any[] = []
  const painted = applyCorrectionFanout({
    correction_id: 'c-paste',
    execution_generation: 1,
    status: 'accepted',
    text: body,
    verb: 'steer'
  }, msg => rows.push(msg))

  expect(painted).toBe(true)
  expect(rows).toHaveLength(1)
  // The authority only ever saw the model text; this client's own staged bodies keep its row
  // as typed (chips), and taking them here stops the suppressed own-reply paint from leaking
  // them into a later identical submission.
  expect(rows[0].text).toBe(display)
  expect(rows[0].pastes).toEqual([{ label: '[[PASTE:12]]', text: 'long pasted body' }])
  expect(takePastes(body)).toBeUndefined()
})

it('ignores a correction frame from an older generation (it already settled into the FIFO)', () => {
  const h = mount('interrupt')

  try {
    streamedLiveTurn(h)
    h.event('correction', {
      correction_id: 'c-stale',
      execution_generation: 0,
      status: 'accepted',
      text: 'stale words',
      verb: 'steer'
    })

    expect(h.lines()).toEqual([])
  } finally {
    h.cleanup()
  }
})

it('paints once when the accepted fanout frame arrives before this client’s own reply', async () => {
  const h = mount('interrupt', () =>
    Promise.resolve({ correction_id: 'c-race', execution_generation: 1, status: 'redirected' })
  )

  try {
    streamedLiveTurn(h)
    // The authority publishes the journaled frame before it answers the RPC, and both travel
    // this one socket: the fanout lands first and the reply must not paint the words again.
    h.event('correction', {
      correction_id: 'c-race',
      execution_generation: 1,
      status: 'accepted',
      text: 'redirect correction',
      verb: 'redirect'
    })
    h.submission.dispatchSubmission('redirect correction')
    await expect.poll(() => h.calls.filter(c => c.method === 'session.redirect').length).toBe(1)
    await new Promise(resolve => setImmediate(resolve))

    expect(h.userRows('redirect correction')).toHaveLength(1)
    expect(h.lines()).toEqual(['assistant:Running the slow probe first.', 'user:redirect correction'])
  } finally {
    h.cleanup()
  }
})

it('does not seal or paint when the correction is refused', async () => {
  const h = mount('interrupt', () => Promise.resolve({ status: 'rejected', execution_generation: 1 }))

  try {
    streamedLiveTurn(h)
    h.submission.dispatchSubmission('refused correction')
    await expect.poll(() => h.calls.filter(c => c.method === 'session.redirect').length).toBe(1)
    await new Promise(resolve => setImmediate(resolve))

    // A refused correction adds no row and does not archive the live turn early.
    expect(h.lines()).toEqual([])
    expect(getTurnState().streamSegments.map(msg => `${msg.role}:${msg.text}`)).toEqual(['assistant:Running the slow probe first.'])
  } finally { h.cleanup() }
})
