import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { findSlashCommand } from '../app/slash/registry.js'
import { turnController } from '../app/turnController.js'
import { getTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'

const guarded =
  <T>(fn: (r: T) => void) =>
  (r: null | T) => {
    if (r) {
      fn(r)
    }
  }

const runSteer = async (arg: string, steerResult: unknown, busy = true) => {
  const sys = vi.fn()
  const enqueue = vi.fn()
  const rpc = vi.fn((_method: string, _params: unknown) => Promise.resolve(steerResult))
  const painted: Array<{ role: string; text: string }> = []

  const ctx = {
    composer: { enqueue },
    gateway: { gw: { isCanonical: false }, rpc },
    guarded,
    guardedErr: vi.fn(),
    sid: 'sid-1',
    transcript: { appendMessage: (msg: any) => painted.push({ role: msg.role, text: msg.text }), sys },
    ui: { busy }
  }

  findSlashCommand('steer')!.run(arg, ctx as never, `/steer ${arg}`)
  await rpc.mock.results[0]?.value
  await Promise.resolve()

  return { enqueue, painted, printed: sys.mock.calls.map(c => String(c[0])).join('\n'), rpc }
}

describe('/steer', () => {
  beforeEach(() => {
    resetUiState()
    patchUiState({ sid: 'sid-1', busy: true })
    turnController.fullReset()
  })

  afterEach(() => {
    turnController.fullReset()
  })

  it('steers the live turn when the gateway accepts', async () => {
    const { enqueue, printed, rpc } = await runSteer('check the logs', { status: 'queued', text: 'check the logs' })

    expect(rpc).toHaveBeenCalledWith('session.steer', { session_id: 'sid-1', text: 'check the logs' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(printed).toContain('steer queued')
  })

  it('paints the accepted words as the user message, after the streamed output they follow', async () => {
    // A live turn the steer interrupts: narration flushed into a sealed segment by a tool start.
    turnController.recordMessageDelta({ text: 'Inspecting the build now.' })
    turnController.recordToolStart('t-9', 'Terminal', 'npm test')

    const { painted } = await runSteer('also check the logs', { status: 'queued', text: 'also check the logs' })

    expect(painted).toEqual([
      { role: 'assistant', text: 'Inspecting the build now.' },
      { role: 'user', text: 'also check the logs' }
    ])
    // The sealed narration left the live region; the turn keeps running.
    expect(getTurnState().streamSegments).toEqual([])
  })

  it('paints the full words even when the session was quiet when the steer landed', async () => {
    const { painted } = await runSteer('check the logs', { status: 'queued', text: 'check the logs' })

    expect(painted).toEqual([{ role: 'user', text: 'check the logs' }])
  })

  // #64578: the turn can end between the client's busy check and the RPC; the gateway then
  // answers 'rejected'. The text must fall back to the next-turn queue, not vanish.
  it('queues the text for the next turn when the gateway rejects the steer', async () => {
    const { enqueue, painted, printed } = await runSteer('check the logs', { status: 'rejected', text: 'check the logs' })

    expect(enqueue).toHaveBeenCalledWith('check the logs')
    expect(painted).toEqual([])
    expect(printed).toContain('queued for next turn')
  })
})
