import type { GatewayEvent } from '@hermes/shared'
import { act, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type MessageStreamHarness, renderMessageStream } from './test-harness'

const SID = 'session-1'
let stream: MessageStreamHarness

function emit(type: GatewayEvent['type'], payload: GatewayEvent['payload'] = {}) {
  act(() => stream.handleEvent({ payload, session_id: SID, type }))
}

/** The newest bubble drawn, as `type` and words only. */
const drawn = () =>
  (stream.state(SID).messages.at(-1)?.parts ?? []).map(part => [part.type, 'text' in part ? part.text : ''])

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useMessageStream no-op stream events', () => {
  it('draws a reasoning block that lands after answer text above the answer', () => {
    stream = renderMessageStream(SID)

    emit('message.start')
    emit('message.delta', { text: 'The answer.' })
    // A replace event flushes the throttled text queue first, so the bubble
    // holds the answer after it.
    emit('reasoning.available', { text: 'warmup' })

    expect(stream.text()).toBe('The answer.')
    expect(drawn()).toEqual([
      ['reasoning', 'warmup'],
      ['text', 'The answer.']
    ])
  })

  it('keeps the session state when a reasoning replace repeats the block already shown', () => {
    stream = renderMessageStream(SID)

    emit('message.start')
    emit('message.delta', { text: 'The answer.' })
    emit('reasoning.available', { text: 'warmup' })

    const settled = stream.state(SID)

    // The same block in the same place changes nothing: the live view path
    // compares rows by reference, so a new wrapper would repaint.
    emit('reasoning.available', { text: 'warmup' })

    expect(stream.state(SID)).toBe(settled)
  })
})
