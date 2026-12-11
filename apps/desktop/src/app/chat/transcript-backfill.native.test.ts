import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toChatMessages } from '@/lib/chat-messages'
import { clearTranscriptTailPaging, recordTranscriptTail, transcriptTailState } from '@/store/transcript-tail'
import type { SessionMessage } from '@/types/hermes'

vi.mock('@/api/native-session-history', () => ({ readNativeTranscriptPage: vi.fn() }))
const { readNativeTranscriptPage } = await import('@/api/native-session-history')
const {
  backfillOlderTranscriptPage,
  extendRefreshPageToOverlap,
  graftRefreshedTailOntoBackfill,
  mergeOlderTranscriptPage,
  olderPageReader
} = await import('./transcript-backfill')

const owner = { connectionId: 'remote-a', profile: 'work' }
const row = (id: string, text = id): SessionMessage => ({
  role: 'user',
  content: text,
  timestamp: 1000,
  codex_native_row_id: id
})
const page = (rows: SessionMessage[], cursor: string | null, reset = false) => ({
  session_id: 'thread',
  profile: 'work',
  messages: rows,
  native_history: { identity: 'identity-a', next_cursor: cursor, reset },
  pagination: { limit: 100, offset: 0, order: 'latest' as const, returned: rows.length }
})

beforeEach(() => {
  clearTranscriptTailPaging()
  vi.mocked(readNativeTranscriptPage).mockReset()
})

describe('native history paging', () => {
  it('keeps distinct native rows even when timestamps and text repeat across pages', () => {
    const nativeRow = (id: string): SessionMessage => ({
      role: 'user',
      content: 'same question',
      timestamp: 1000,
      codex_native_row_id: id
    })
    const older = toChatMessages([nativeRow('turn-a:item-a'), nativeRow('turn-b:item-b')])
    const newest = toChatMessages([nativeRow('turn-c:item-c'), nativeRow('turn-d:item-d')])
    const merged = mergeOlderTranscriptPage(newest, older)

    expect(merged).toHaveLength(4)
    expect(new Set(merged.map(message => message.id)).size).toBe(4)
  })

  it('normalizes gateway-prefixed native ids so a later page anchors on the same row', () => {
    const hydrated = toChatMessages([row('codex:opaque-row', 'same text')])
    const laterPage = toChatMessages([row('codex:opaque-row', 'same text')])

    expect(hydrated[0].id).toBe('codex:opaque-row')
    expect(hydrated[0].nativeRowIds).toEqual(['opaque-row'])
    expect(mergeOlderTranscriptPage(hydrated, laterPage)).toBe(hydrated)
  })

  it('keeps new source parts from a native fold that crosses the page overlap', () => {
    const existing = toChatMessages([row('shared')])
    const textPart = existing[0].parts[0]
    const olderFold = {
      ...existing[0],
      id: 'codex:older',
      nativeRowIds: ['older', 'shared'],
      parts: [
        { ...textPart, text: 'older text', sourceNativeRowId: 'older' },
        { ...textPart, text: 'shared text', sourceNativeRowId: 'shared' }
      ]
    }

    const merged = mergeOlderTranscriptPage(existing, [olderFold])

    expect(merged.map(message => message.id)).toEqual(['codex:older', 'codex:shared'])
    expect(merged[0].parts.map(part => (part.type === 'text' ? part.text : ''))).toEqual(['older text'])
  })

  it('keeps the first native row id when hydration folds a tool round into its reply', () => {
    const messages = toChatMessages([
      {
        role: 'assistant',
        content: '',
        timestamp: 1000,
        codex_native_row_id: 'call-row',
        tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: '{}' } }]
      },
      {
        role: 'tool',
        content: 'result',
        timestamp: 1001,
        codex_native_row_id: 'result-row',
        tool_call_id: 'call-1',
        tool_name: 'read'
      },
      { role: 'assistant', content: 'done', timestamp: 1002, codex_native_row_id: 'reply-row' }
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0].id).toBe('codex:call-row')
    expect(messages[0].nativeRowIds).toEqual(['call-row', 'result-row', 'reply-row'])
    expect(messages[0].parts.find(part => part.type === 'text')?.sourceNativeRowId).toBe('reply-row')
  })

  it('follows the captured owner and native cursor, and preserves policy notices and hidden rows', async () => {
    const newest = page([row('new')], 'older')
    recordTranscriptTail('thread', newest, owner, owner)
    const hidden = { ...row('private', 'do not show'), display_kind: 'hidden' }
    const notice: SessionMessage = {
      role: 'system',
      content: 'Earlier output is hidden',
      codex_native_row_id: 'notice'
    }
    vi.mocked(readNativeTranscriptPage).mockResolvedValue(page([hidden, notice, row('old')], null))
    let messages = toChatMessages(newest.messages)
    await backfillOlderTranscriptPage({
      storedSessionId: 'thread',
      profile: owner,
      isCurrent: () => true,
      heldMessages: () => messages,
      applyOlderPage: older => {
        messages = mergeOlderTranscriptPage(messages, older)
      }
    })
    expect(readNativeTranscriptPage).toHaveBeenCalledWith('thread', owner, 'older')
    expect(messages.map(message => message.id)).toEqual(['codex:notice', 'codex:old', 'codex:new'])
    expect(transcriptTailState('thread', owner)?.possiblyTruncated).toBe(false)
  })

  it('keeps the previous cursor across refresh and rejects an invalidated page without prepending', async () => {
    recordTranscriptTail('thread', page([row('new')], 'old-cursor'), owner, owner)
    recordTranscriptTail('thread', page([row('new'), row('newer')], 'fresh-cursor'), owner, owner)
    expect(transcriptTailState('thread', owner)?.native?.cursor).toBe('old-cursor')
    vi.mocked(readNativeTranscriptPage).mockResolvedValue(page([row('replacement')], 'other', true))
    const apply = vi.fn()
    await backfillOlderTranscriptPage({
      storedSessionId: 'thread',
      profile: owner,
      isCurrent: () => true,
      applyOlderPage: apply
    })
    expect(apply).not.toHaveBeenCalled()
    expect(transcriptTailState('thread', owner)?.native?.error).toBe('changed')
  })

  it('keeps the cursor and marks the failure for a retry', async () => {
    recordTranscriptTail('thread', page([row('new')], 'old-cursor'), owner, owner)
    vi.mocked(readNativeTranscriptPage).mockRejectedValue(new Error('offline'))
    await backfillOlderTranscriptPage({
      storedSessionId: 'thread',
      profile: owner,
      isCurrent: () => true,
      applyOlderPage: vi.fn()
    })
    expect(transcriptTailState('thread', owner)?.native).toMatchObject({ cursor: 'old-cursor', error: 'unavailable' })
  })

  it('retains paged history when appended turns appear in the refreshed page', () => {
    const old = toChatMessages([row('old'), row('a'), row('b')])
    const refresh = toChatMessages([row('a'), row('b'), row('c')])
    expect(graftRefreshedTailOntoBackfill(refresh, old).map(message => message.id)).toEqual([
      'codex:old',
      'codex:a',
      'codex:b',
      'codex:c'
    ])
  })

  it('reads native cursor pages until a background refresh overlaps the loaded transcript', async () => {
    const previous = toChatMessages([row('oldest'), row('anchor'), row('cached-tail')])
    const refreshed = toChatMessages([row('latest'), row('newer')])
    const readOlderPage = vi
      .fn()
      .mockResolvedValueOnce(toChatMessages([row('gap-2')]))
      .mockResolvedValueOnce(toChatMessages([row('gap-1'), row('cached-tail')]))

    const extended = await extendRefreshPageToOverlap(refreshed, previous, readOlderPage)
    const grafted = graftRefreshedTailOntoBackfill(extended, previous)

    expect(readOlderPage).toHaveBeenCalledTimes(2)
    expect(grafted.map(message => message.id)).toEqual([
      'codex:oldest',
      'codex:anchor',
      'codex:gap-1',
      'codex:cached-tail',
      'codex:gap-2',
      'codex:latest',
      'codex:newer'
    ])
  })

  it('continues past a native page with only hidden rows when finding refresh overlap', async () => {
    const latest = page([row('latest')], 'hidden-cursor')
    const hidden = { ...row('private'), display_kind: 'hidden' }
    vi.mocked(readNativeTranscriptPage)
      .mockResolvedValueOnce(page([hidden], 'older-cursor'))
      .mockResolvedValueOnce(page([row('older')], null))

    const older = await olderPageReader('thread', owner, latest)()

    expect(readNativeTranscriptPage).toHaveBeenNthCalledWith(1, 'thread', owner, 'hidden-cursor')
    expect(readNativeTranscriptPage).toHaveBeenNthCalledWith(2, 'thread', owner, 'older-cursor')
    expect(older.map(message => message.id)).toEqual(['codex:older'])
  })

  it('keeps the cursor when an appended tail has no overlap, then reloads after the cursor resets', async () => {
    recordTranscriptTail('thread', page([row('a')], 'old-cursor'), owner, owner)
    recordTranscriptTail('thread', page([row('rewritten')], 'new-cursor'), owner, owner)
    expect(transcriptTailState('thread', owner)?.native).toMatchObject({ cursor: 'old-cursor' })
    expect(transcriptTailState('thread', owner)?.native?.error).toBeUndefined()

    vi.mocked(readNativeTranscriptPage).mockResolvedValue(page([row('rewritten')], 'new-cursor', true))
    const reset = vi.fn()
    const request = {
      storedSessionId: 'thread',
      profile: owner,
      isCurrent: () => true,
      applyOlderPage: vi.fn(),
      applyResetPage: reset
    }

    await backfillOlderTranscriptPage(request)
    expect(readNativeTranscriptPage).toHaveBeenCalledWith('thread', owner, 'old-cursor')
    expect(request.applyOlderPage).not.toHaveBeenCalled()
    expect(reset).not.toHaveBeenCalled()
    expect(transcriptTailState('thread', owner)?.native).toMatchObject({ cursor: 'old-cursor', error: 'changed' })

    vi.mocked(readNativeTranscriptPage).mockResolvedValue(page([row('rewritten')], 'new-cursor'))
    await backfillOlderTranscriptPage(request)

    expect(reset.mock.calls[0][0].map((message: { id: string }) => message.id)).toEqual(['codex:rewritten'])
    expect(transcriptTailState('thread', owner)?.native).toMatchObject({ cursor: 'new-cursor' })
    expect(transcriptTailState('thread', owner)?.native?.error).toBeUndefined()
  })

  it('pages two linked threads independently without mixing rows, reasoning or cursors', async () => {
    const threadRow = (thread: string, id: string): SessionMessage => ({
      role: 'assistant',
      content: `${thread} reply ${id}`,
      reasoning: `${thread} reasoning ${id}`,
      timestamp: 1000,
      codex_native_row_id: `${thread}:${id}`
    })
    const threadPage = (thread: string, rows: SessionMessage[], cursor: null | string) => ({
      session_id: `stored-${thread}`,
      profile: 'work',
      messages: rows,
      native_history: { identity: `identity-${thread}`, next_cursor: cursor, reset: false },
      pagination: { limit: 100, offset: 0, order: 'latest' as const, returned: rows.length }
    })

    const newestA = threadPage('a', [threadRow('a', 'new')], 'cursor-a')
    const newestB = threadPage('b', [threadRow('b', 'new')], 'cursor-b')
    recordTranscriptTail('stored-a', newestA, owner, owner)
    recordTranscriptTail('stored-b', newestB, owner, owner)

    vi.mocked(readNativeTranscriptPage).mockImplementation(async (sessionId: string) =>
      sessionId === 'stored-a'
        ? threadPage('a', [threadRow('a', 'old')], null)
        : threadPage('b', [threadRow('b', 'old')], null)
    )

    let messagesA = toChatMessages(newestA.messages)
    let messagesB = toChatMessages(newestB.messages)

    await backfillOlderTranscriptPage({
      storedSessionId: 'stored-a',
      profile: owner,
      isCurrent: () => true,
      applyOlderPage: older => {
        messagesA = mergeOlderTranscriptPage(messagesA, older)
      }
    })
    await backfillOlderTranscriptPage({
      storedSessionId: 'stored-b',
      profile: owner,
      isCurrent: () => true,
      applyOlderPage: older => {
        messagesB = mergeOlderTranscriptPage(messagesB, older)
      }
    })

    expect(readNativeTranscriptPage).toHaveBeenNthCalledWith(1, 'stored-a', owner, 'cursor-a')
    expect(readNativeTranscriptPage).toHaveBeenNthCalledWith(2, 'stored-b', owner, 'cursor-b')
    expect(messagesA.map(message => message.id)).toEqual(['codex:a:old', 'codex:a:new'])
    expect(messagesB.map(message => message.id)).toEqual(['codex:b:old', 'codex:b:new'])
    expect(JSON.stringify(messagesA)).toContain('a reasoning old')
    expect(JSON.stringify(messagesA)).not.toContain('b reply')
    expect(JSON.stringify(messagesA)).not.toContain('b reasoning')
    expect(JSON.stringify(messagesB)).toContain('b reasoning old')
    expect(JSON.stringify(messagesB)).not.toContain('a reply')
    expect(transcriptTailState('stored-a', owner)?.native).toMatchObject({ identity: 'identity-a', cursor: null })
    expect(transcriptTailState('stored-b', owner)?.native).toMatchObject({ identity: 'identity-b', cursor: null })
  })
})
