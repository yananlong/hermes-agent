// The desktop's live `correction` fanout, driven through the REAL gateway-event pipeline
// (`useMessageStream.handleGatewayEvent` → the ordered HANDLERS list → the correction family).
//
// A correction is accepted on ONE client, but every attached viewer must show the words live and
// exactly once: the authority journals the acceptance and publishes a `correction` frame
// (gateway/session_corrections.py). Three painters compete in each window — the submitter's own
// optimistic row, that frame (live or replayed), and the attach snapshot's `inflight` projection —
// so the frame's `correction_id` is the ticket that decides who paints.
import type { GatewayEvent } from '@hermes/shared'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { type ChatMessage, chatMessageText, textPart } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'

import { type MessageStreamHarness, renderMessageStream } from '../test-harness'
import { STREAM_DELTA_FLUSH_MS } from '../utils'

const SID = 'correction-session'

let stream: MessageStreamHarness

function mountStream(states?: Map<string, ClientSessionState>) {
  stream = renderMessageStream(SID, states ? { states } : undefined)
}

const start = (generation?: number) =>
  act(() =>
    stream.handleEvent({
      payload: {},
      session_id: SID,
      type: 'message.start',
      ...(generation === undefined ? {} : { authority_epoch: 1, execution_generation: generation })
    })
  )

const delta = (text: string) => act(() => stream.handleEvent({ payload: { text }, session_id: SID, type: 'message.delta' }))

const flushDeltas = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STREAM_DELTA_FLUSH_MS)
  })
}

const complete = (text: string, generation?: number) =>
  act(() =>
    stream.handleEvent({
      payload: { text },
      session_id: SID,
      type: 'message.complete',
      ...(generation === undefined ? {} : { authority_epoch: 1, execution_generation: generation })
    })
  )

const correctionFrame = (
  payload: Partial<{
    admission_id: null | string
    correction_id: string
    execution_generation: number
    status: 'accepted' | 'requeued'
    text: string
    verb: 'redirect' | 'steer'
  }> & { correction_id: string; text: string }
) =>
  act(() =>
    stream.handleEvent({
      payload: { status: 'accepted', verb: 'steer', ...payload },
      session_id: SID,
      type: 'correction' as GatewayEvent['type']
    })
  )

const sessionInfo = (pending: Array<{ admission_id: string; status: string }>, generation = 1) =>
  act(() =>
    stream.handleEvent({
      authority_epoch: 1,
      execution_generation: generation,
      payload: { pending_submissions: pending, running: true },
      session_id: SID,
      type: 'session.info'
    })
  )

const state = (): ClientSessionState => stream.state()
const messages = (): ChatMessage[] => state().messages.filter(message => !message.hidden)
const transcript = () => messages().map(message => `${message.role}:${chatMessageText(message)}`)
const userRows = (text: string) => messages().filter(message => message.role === 'user' && chatMessageText(message) === text)

/** A running turn with one streamed assistant row, as another viewer would hold it. */
async function streamedTurn(generation = 1) {
  start(generation)
  delta('Running the slow probe first.')
  await flushDeltas()
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('correction fanout in the desktop event pipeline', () => {
  it('paints another viewer’s accepted correction at the boundary the output had reached', async () => {
    mountStream()
    await streamedTurn()

    correctionFrame({ correction_id: 'c-other', execution_generation: 1, text: 'steered from the other window' })

    // The streamed output stays above and is sealed; the words land after it, as one user row.
    expect(transcript()).toEqual(['assistant:Running the slow probe first.', 'user:steered from the other window'])
    expect(state().streamId).toBeNull()
    expect(state().busy).toBe(true)
  })

  it('paints every accepted correction in arrival order, once each when a frame replays', async () => {
    mountStream()
    await streamedTurn()

    const frame = { correction_id: 'c-1', execution_generation: 1, text: 'first steer' }
    correctionFrame(frame)
    correctionFrame({ correction_id: 'c-2', execution_generation: 1, text: 'second steer' })

    // A reconnect replays the ring; the ticket makes the replayed frame a no-op.
    correctionFrame({ ...frame, replayed: true } as typeof frame)

    expect(transcript().filter(line => line.startsWith('user:'))).toEqual(['user:first steer', 'user:second steer'])
  })

  it('adopts this window’s own optimistic row instead of painting the same words twice', async () => {
    const optimistic: ChatMessage = {
      correction: true,
      id: 'user-1730000000000-abc123',
      parts: [textPart('my own correction')],
      role: 'user'
    }

    mountStream(
      new Map([
        [
          SID,
          {
            ...createClientSessionState(SID),
            awaitingResponse: true,
            busy: true,
            messages: [
              { id: 'user-prompt', parts: [textPart('do the thing')], role: 'user' },
              { id: 'assistant-live', parts: [textPart('working on it')], role: 'assistant', pending: true },
              optimistic
            ],
            streamId: 'assistant-live'
          } satisfies ClientSessionState
        ]
      ])
    )

    correctionFrame({ correction_id: 'c-own', execution_generation: 1, text: 'my own correction' })

    expect(userRows('my own correction')).toHaveLength(1)
    // The row kept its identity (and its place) and gained the authority's ticket.
    expect(userRows('my own correction')[0]?.correctionId).toBe('c-own')
    expect(userRows('my own correction')[0]?.id).toBe('user-1730000000000-abc123')
  })

  it('never repaints a correction the frame already showed when the same acceptance replays', async () => {
    mountStream()
    await streamedTurn()

    correctionFrame({ correction_id: 'c-repeat', execution_generation: 1, text: 'only once' })
    correctionFrame({ correction_id: 'c-repeat', execution_generation: 1, text: 'only once', verb: 'redirect' })

    expect(userRows('only once')).toHaveLength(1)
  })

  it('does not paint an accepted frame from an older execution generation, and never reopens a sealed turn', async () => {
    mountStream()
    await streamedTurn(3)

    // The current generation's own acceptance paints normally…
    correctionFrame({ correction_id: 'c-now', execution_generation: 3, text: 'current correction' })
    expect(userRows('current correction')).toHaveLength(1)

    // …an older one describes a turn this view is no longer on.
    correctionFrame({ correction_id: 'c-old', execution_generation: 2, text: 'stale correction' })

    expect(userRows('stale correction')).toHaveLength(0)

    // The same generation, but the execution already sealed: the words belong to the durable
    // transcript (or the gateway requeued them), not to a user row appended under the reply.
    complete('All checks passed.', 3)
    correctionFrame({ correction_id: 'c-late', execution_generation: 3, text: 'late correction' })

    expect(userRows('late correction')).toHaveLength(0)
    expect(transcript().at(-1)).toBe('assistant:All checks passed.')
  })

  it('ignores a correction frame with no routable session instead of painting into another chat', () => {
    mountStream()
    act(() =>
      stream.handleEvent({
        payload: { correction_id: 'c-orphan', status: 'accepted', text: 'nobody’s words', verb: 'steer' },
        session_id: 'some-other-session',
        type: 'correction' as GatewayEvent['type']
      })
    )

    expect(messages()).toHaveLength(0)
  })
})

describe('requeued corrections', () => {
  it('marks the named admission painted when the words are already on screen, so its start paints nothing', async () => {
    mountStream()
    await streamedTurn()

    correctionFrame({ correction_id: 'c-shown', execution_generation: 1, text: 'already on screen' })
    expect(userRows('already on screen')).toHaveLength(1)

    // The turn ended before delivering them: they now run as the named queued admission.
    correctionFrame({
      admission_id: 'adm-shown',
      correction_id: 'c-shown',
      execution_generation: 0,
      status: 'requeued',
      text: 'already on screen'
    })

    sessionInfo([{ admission_id: 'adm-shown', status: 'started' }])

    expect(userRows('already on screen')).toHaveLength(1)
  })

  it('paints a requeued correction this window never saw when its admission starts, and once only', async () => {
    mountStream()
    await streamedTurn()

    // Only the requeue reached this window (the accepted frame is outside its replay window).
    correctionFrame({
      admission_id: 'adm-unpainted',
      correction_id: 'c-unpainted',
      execution_generation: 0,
      status: 'requeued',
      text: 'never painted words'
    })

    // Owning the words is not painting them: the queued admission has not started yet.
    expect(userRows('never painted words')).toHaveLength(0)

    sessionInfo([{ admission_id: 'adm-unpainted', status: 'queued' }])
    expect(userRows('never painted words')).toHaveLength(0)

    // The queued prompt starts: its words reach the screen here, not nowhere.
    sessionInfo([{ admission_id: 'adm-unpainted', status: 'started' }])
    expect(userRows('never painted words')).toHaveLength(1)

    // A later replay of the acceptance the window missed must not paint them a second time.
    correctionFrame({ correction_id: 'c-unpainted', execution_generation: 1, text: 'never painted words' })
    // Nor may a repeated snapshot of the same started admission.
    sessionInfo([{ admission_id: 'adm-unpainted', status: 'started' }])

    expect(userRows('never painted words')).toHaveLength(1)
  })

  it('paints once when the accepted frame lands after the requeue but before the start', async () => {
    mountStream()
    await streamedTurn()

    correctionFrame({
      admission_id: 'adm-late',
      correction_id: 'c-late',
      execution_generation: 1,
      status: 'requeued',
      text: 'late words'
    })
    // A buffered/replayed accepted frame arrives for the same correction: it paints.
    correctionFrame({ correction_id: 'c-late', execution_generation: 1, text: 'late words' })
    expect(userRows('late words')).toHaveLength(1)

    sessionInfo([{ admission_id: 'adm-late', status: 'queued' }])
    sessionInfo([{ admission_id: 'adm-late', status: 'started' }])

    expect(userRows('late words')).toHaveLength(1)
  })
})
