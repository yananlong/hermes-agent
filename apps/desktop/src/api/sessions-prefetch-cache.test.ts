// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deferred } from '@/test/deferred'

vi.mock('@/lib/gateway-rpc', () => ({ isMissingRestEndpoint: () => false }))
vi.mock('@/store/transcript-tail', () => ({
  pageHonorsLatestOrder: () => true,
  recordTranscriptTail: vi.fn()
}))
vi.mock('./client', () => ({
  ambientOwnerConnectionId: vi.fn(() => 'local'),
  capabilityScoped: vi.fn((scope: unknown) => (scope && typeof scope === 'object' ? scope : {})),
  connectionScoped: vi.fn(() => ({ connectionId: 'local' })),
  getApiRequestConnection: vi.fn(() => 'local'),
  getApiRequestProfile: vi.fn(() => 'default'),
  hermesApi: vi.fn(),
  profileScoped: vi.fn(() => ({})),
  sessionMutationOwnerPin: vi.fn(() => ({})),
  sessionReadOwnerPin: vi.fn(() => ({}))
}))

const client = await import('./client')
const { clearLatestSessionMessagesPrefetch, getLatestSessionMessages } = await import('./sessions')

const hermesApi = vi.mocked(client.hermesApi)

// A history read asks the session's details first (is this a linked native thread?), then the
// transcript. These tests count TRANSCRIPT requests, so the detail request is answered here as an
// ordinary, unlinked session and never consumes an answer a test queued for the transcript.
const detail = { id: 'sess-cache', profile: 'default' }
const queued = vi.fn()
const isTranscriptRequest = (request?: { path?: string }) => /\/messages(\?|$)/.test(request?.path ?? '')
vi.mocked(client.hermesApi).mockImplementation(request =>
  isTranscriptRequest(request) ? queued(request) : Promise.resolve(detail as never))
const transcriptCalls = () => hermesApi.mock.calls.filter(([request]) => isTranscriptRequest(request))

const response = (sessionId = 'sess-cache') =>
  ({
    messages: [{ content: 'hello', id: 1, role: 'user', timestamp: 1_000 }],
    pagination: { has_more: false, limit: 120, next_cursor: null, offset: 0, order: 'latest', returned: 1 },
    session_id: sessionId
  }) as never

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 })
  clearLatestSessionMessagesPrefetch()
  hermesApi.mockReset()
  hermesApi.mockImplementation(request =>
    isTranscriptRequest(request) ? queued(request) : Promise.resolve(detail as never))
  queued.mockReset()
})

afterEach(() => {
  clearLatestSessionMessagesPrefetch()
  vi.useRealTimers()
})

describe('getLatestSessionMessages coalescing (HADESK-427)', () => {
  it('joins the same in-flight read instead of dispatching a duplicate GET', async () => {
    const pending = deferred<never>()
    queued.mockReturnValueOnce(pending.promise)
    const first = getLatestSessionMessages('sess-cache', undefined, { handoff: 'seed' })
    const second = getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume', passive: false })

    pending.resolve(response())
    const [a, b] = await Promise.all([first, second])
    // Both callers shared one transcript read: the same result object, and exactly one request.
    expect(a).toBe(b)
    expect(transcriptCalls()).toHaveLength(1)
  })

  it('never serves a settled normal read to the next sequential caller', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache')
    await getLatestSessionMessages('sess-cache')
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('hands a settled click prefetch to exactly one resume', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'seed' })
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    expect(transcriptCalls()).toHaveLength(1)

    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('consumes an in-flight seed so a third read goes to the network', async () => {
    const pending = deferred<never>()
    queued.mockReturnValueOnce(pending.promise)
    const seed = getLatestSessionMessages('sess-cache', undefined, { handoff: 'seed' })
    const consume = getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })

    pending.resolve(response())
    await Promise.all([seed, consume])

    queued.mockResolvedValueOnce(response())
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('leaves no settled entry behind for a consumer-only read', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('does not let a normal read consume a settled handoff', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'seed' })
    await getLatestSessionMessages('sess-cache')
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('isolates different routes with the same stored id', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('same-id', { connectionId: 'alpha', profile: 'work' })
    await getLatestSessionMessages('same-id', { connectionId: 'beta', profile: 'work' })
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('never merges a passive read with a foreground read', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { passive: true })
    await getLatestSessionMessages('sess-cache')
    expect(transcriptCalls()).toHaveLength(2)
  })

  it('bypasses the cache for tail-capture reads', async () => {
    const capture = { capture: vi.fn() }
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { tailCapture: capture })
    await getLatestSessionMessages('sess-cache', undefined, { tailCapture: capture })
    expect(transcriptCalls()).toHaveLength(2)
    expect(capture.capture).toHaveBeenCalledTimes(2)
  })

  it('drops a failed read so the next call retries', async () => {
    // The first request a history read makes is the detail read: fail that one.
    hermesApi.mockImplementationOnce(() => Promise.reject(new Error('network down')))
    await expect(getLatestSessionMessages('sess-cache')).rejects.toThrow('network down')

    queued.mockResolvedValueOnce(response())
    await expect(getLatestSessionMessages('sess-cache')).resolves.toMatchObject({ session_id: 'sess-cache' })
    expect(transcriptCalls()).toHaveLength(1)
  })

  it('clears settled handoffs on reset', async () => {
    queued.mockResolvedValue(response())
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'seed' })
    clearLatestSessionMessagesPrefetch()
    await getLatestSessionMessages('sess-cache', undefined, { handoff: 'consume' })
    expect(transcriptCalls()).toHaveLength(2)
  })
})
