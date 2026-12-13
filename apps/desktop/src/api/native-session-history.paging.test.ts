import { beforeEach, describe, expect, it, vi } from 'vitest'

import { clearTranscriptTailPaging, transcriptTailState } from '@/store/transcript-tail'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  request: vi.fn(),
  route: vi.fn(),
  scoped: vi.fn()
}))

vi.mock('@/store/gateway', () => ({ requestGatewayForAgent: mocks.request, gatewayRouteState: mocks.route }))
vi.mock('./client', async () => {
  const { map } = await import('nanostores')

  return {
    $apiRequestScope: map<{ connectionId: null | string; profile: null | string }>({
      connectionId: null,
      profile: null
    }),
    ambientOwnerConnectionId: () => 'ambient',
    capabilityScoped: mocks.scoped,
    connectionScoped: () => ({ connectionId: 'ambient' }),
    getApiRequestConnection: () => 'ambient',
    getApiRequestProfile: () => 'default',
    hermesApi: mocks.api,
    profileScoped: () => ({}),
    sessionReadOwnerPin: () => ({})
  }
})

const { getLatestSessionMessages } = await import('./sessions')
const { backfillOlderTranscriptPage, mergeOlderTranscriptPage, olderPageReader } =
  await import('@/app/chat/transcript-backfill')
const { toChatMessages } = await import('@/lib/chat-messages')

const owner = { connectionId: 'other', profile: 'work' }

const page = (cursor: string | null, rows: Array<Record<string, unknown>>, identity = 'identity-a', reset = false) => ({
  session_id: 's',
  linked_codex: true,
  linked_history_identity: identity,
  reset,
  next_cursor: cursor,
  rows
})

beforeEach(() => {
  vi.clearAllMocks()
  clearTranscriptTailPaging()
  mocks.scoped.mockImplementation((scope: { connectionId: string; profile: string }) => scope)
  mocks.route.mockReturnValue({ gateway: null })
  mocks.api.mockResolvedValue({ id: 's', profile: 'work', codex_linked: true })
})

describe('linked first page arms older-page paging under the serving owner', () => {
  it('records the native cursor and identity under the exact owner the read used', async () => {
    mocks.request.mockResolvedValue(
      page('older', [{ role: 'user', content: 'hello', codex_native_row_id: 'native-1' }])
    )

    await getLatestSessionMessages('s', owner)

    expect(transcriptTailState('s', owner)?.native).toMatchObject({ identity: 'identity-a', cursor: 'older' })
    expect(transcriptTailState('s', owner)?.possiblyTruncated).toBe(true)
    // The same id under the ambient/default scope must not inherit another profile's cursor.
    expect(transcriptTailState('s', { connectionId: 'other', profile: 'default' })).toBeUndefined()
  })

  it('pages the second read from the recorded cursor and prepends the older native rows', async () => {
    mocks.request.mockResolvedValueOnce(
      page('older', [{ role: 'user', content: 'newest question', codex_native_row_id: 'native-2' }])
    )
    const first = await getLatestSessionMessages('s', owner)
    expect(first.native_history?.next_cursor).toBe('older')

    let messages = toChatMessages(first.messages)
    mocks.request.mockResolvedValueOnce(
      page(null, [{ role: 'user', content: 'older question', codex_native_row_id: 'native-1' }])
    )
    await backfillOlderTranscriptPage({
      storedSessionId: 's',
      profile: owner,
      isCurrent: () => true,
      heldMessages: () => messages,
      applyOlderPage: older => {
        messages = mergeOlderTranscriptPage(messages, older)
      }
    })

    expect(mocks.request).toHaveBeenNthCalledWith(2, 'other', 'work', 'session.transcript', {
      session_id: 's',
      profile: 'work',
      order: 'latest',
      limit: 100,
      cursor: 'older'
    })
    expect(messages.map(message => message.id)).toEqual(['codex:native-1', 'codex:native-2'])
    expect(transcriptTailState('s', owner)?.native).toMatchObject({ cursor: null })
  })

  it('reads one more native page when an older page held only display-hidden rows', async () => {
    const hidden = { role: 'assistant', content: '', codex_native_row_id: 'hidden-1', display_kind: 'hidden' }
    mocks.request.mockResolvedValueOnce(
      page('hidden-cursor', [{ role: 'user', content: 'newest', codex_native_row_id: 'native-2' }])
    )
    const first = await getLatestSessionMessages('s', owner)

    mocks.request.mockResolvedValueOnce(page('older-cursor', [hidden]))
    mocks.request.mockResolvedValueOnce(
      page(null, [{ role: 'user', content: 'oldest', codex_native_row_id: 'native-0' }])
    )

    const older = await olderPageReader('s', owner, first)()
    expect(older.map(message => message.id)).toEqual(['codex:native-0'])
  })
})
