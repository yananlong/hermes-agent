// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionMessagesResponse, SessionResumeResult } from '@/types/hermes'

vi.mock('@/hermes', () => ({ getLatestSessionMessages: vi.fn() }))

const { getLatestSessionMessages } = await import('@/hermes')
const { coldTranscriptPrefetch, prefetchAgainstAttach, startHoistedTranscriptPrefetch } = await import('./resume-prefetch')

const scope = { connectionId: 'remote-a', profile: 'work' }
const gate = { watchWindow: false, warmAtEntry: false }

const nativePage = (identity = 'thread-a', cursor: null | string = 'older'): SessionMessagesResponse => ({
  messages: [{ codex_native_row_id: 'native-1', content: 'linked history', role: 'assistant' }],
  native_history: { identity, next_cursor: cursor, reset: false },
  profile: 'work',
  session_id: 'linked-pointer'
})

const attached = (identity = 'thread-a'): SessionResumeResult => ({
  linked_history_identity: identity,
  message_count: 0,
  messages: [],
  resumed: 'linked-pointer',
  session_id: 'runtime-1'
})

beforeEach(() => {
  vi.mocked(getLatestSessionMessages).mockReset()
})

describe('hoisted cold transcript prefetch', () => {
  it('does not hoist an undefined scope across the gateway swap', () => {
    expect(startHoistedTranscriptPrefetch('s', undefined, gate)).toBeNull()
    expect(getLatestSessionMessages).not.toHaveBeenCalled()
  })

  it('retries fresh on the resolved scope when the pre-dial read failed', async () => {
    vi.mocked(getLatestSessionMessages)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ messages: [{ id: 1 }], session_id: 's' } as never)

    const hoisted = startHoistedTranscriptPrefetch('s', scope, gate)
    const page = await coldTranscriptPrefetch('s', hoisted, scope, { watchWindow: false })

    expect(page).toMatchObject({ session_id: 's' })
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
    expect(vi.mocked(getLatestSessionMessages).mock.calls[1]).toEqual(['s', scope])
  })
})

describe('prefetchAgainstAttach', () => {
  it('refreshes linked history after the attach for an authoritative replay-gap snapshot', async () => {
    const readAgain = vi.fn(async () => nativePage('thread-a', 'newer-cursor'))

    const page = await prefetchAgainstAttach({
      linkedCodex: true,
      prefetch: Promise.resolve(nativePage()),
      readAgain,
      replayBarrier: () => undefined,
      resume: Promise.resolve(attached()),
      refreshAfterAttach: true
    })

    expect(readAgain).toHaveBeenCalledOnce()
    expect(page.page?.native_history?.next_cursor).toBe('newer-cursor')
    expect(page.page?.native_history?.identity).toBe(page.attached.linked_history_identity)
  })

  it('rereads after attach when an unmarked session is revealed as linked', async () => {
    const readAgain = vi.fn(async () => nativePage())

    const page = await prefetchAgainstAttach({
      linkedCodex: false,
      prefetch: Promise.resolve({ messages: [], session_id: 'linked-pointer' }),
      readAgain,
      replayBarrier: () => undefined,
      resume: Promise.resolve(attached())
    })

    expect(page.becameLinked).toBe(true)
    expect(readAgain).toHaveBeenCalledOnce()
    expect(page.page?.native_history?.identity).toBe('thread-a')
  })

  it('rejects a page whose native identity differs from the owning attach', async () => {
    await expect(
      prefetchAgainstAttach({
        linkedCodex: true,
        prefetch: Promise.resolve(nativePage('thread-old')),
        readAgain: async () => nativePage('thread-old'),
        replayBarrier: () => undefined,
        resume: Promise.resolve(attached('thread-new'))
      })
    ).rejects.toThrow('Linked session history changed')
  })

  it('does not turn a failed linked prefetch into an empty transcript', async () => {
    const readAgain = vi.fn(async () => {
      throw new Error('native history offline')
    })

    await expect(
      prefetchAgainstAttach({
        linkedCodex: true,
        prefetch: Promise.reject(new Error('native history offline')),
        readAgain,
        replayBarrier: () => undefined,
        resume: Promise.resolve(attached()),
        refreshAfterAttach: true
      })
    ).rejects.toThrow('native history offline')

    expect(readAgain).toHaveBeenCalledOnce()
  })
})
