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

  it('joins a native tool result to its call when older history crosses the page boundary', () => {
    const older = toChatMessages([
      row('prompt-row', 'run the command'),
      {
        role: 'assistant',
        content: '',
        codex_native_row_id: 'call-row',
        tool_calls: [{ id: 'call-1', function: { name: 'exec_command', arguments: '{"command":"pwd"}' } }]
      }
    ])
    const newest = toChatMessages([
      {
        role: 'tool',
        content: '/repo',
        timestamp: 1001,
        codex_native_row_id: 'result-row',
        tool_call_id: 'call-1',
        tool_name: 'exec_command',
        row_id: 42,
        content_truncated: true,
        content_bytes: 1200,
        content_chars: 300,
        display_metadata: JSON.stringify({ tool_result_metadata: { inline_diff: 'diff --git a/file b/file' } })
      },
      { role: 'assistant', content: 'done', codex_native_row_id: 'reply-row' }
    ])

    const merged = mergeOlderTranscriptPage(newest, older)
    const tools = merged.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))

    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      toolCallId: 'call-1',
      result: '/repo',
      completedAt: 1001,
      sourceNativeRowId: 'call-row',
      resultRowId: 42,
      resultTruncated: true,
      resultBytes: 1200,
      resultChars: 300,
      toolResultMetadata: { inline_diff: 'diff --git a/file b/file' }
    })
    const callBubble = merged.find(message => message.nativeRowIds?.includes('call-row'))
    const replyBubble = merged.find(message => message.nativeRowIds?.includes('reply-row'))
    const nativeRows = merged.flatMap(message => message.nativeRowIds ?? [])
    expect(callBubble).toMatchObject({
      id: 'codex:call-row',
      nativeRowIds: ['call-row', 'result-row'],
      serverRowSpan: 2
    })
    expect(replyBubble).toMatchObject({ id: 'codex:reply-row', nativeRowIds: ['reply-row'] })
    expect(nativeRows).toEqual(['prompt-row', 'call-row', 'result-row', 'reply-row'])
    expect(new Set(nativeRows).size).toBe(nativeRows.length)
    expect(
      merged.flatMap(message => message.parts.filter(part => part.type === 'text').map(part => part.text))
    ).toEqual(['run the command', 'done'])

    expect(mergeOlderTranscriptPage(merged, older)).toBe(merged)

    const refreshed = toChatMessages([
      {
        role: 'tool',
        content: '/repo',
        codex_native_row_id: 'result-row',
        tool_call_id: 'call-1',
        tool_name: 'exec_command'
      },
      { role: 'assistant', content: 'done', codex_native_row_id: 'reply-row' }
    ])
    const grafted = graftRefreshedTailOntoBackfill(refreshed, merged)
    const graftedTools = grafted.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))
    const graftedNativeRows = grafted.flatMap(message => message.nativeRowIds ?? [])

    expect(graftedTools).toHaveLength(1)
    expect(graftedTools[0]).toMatchObject({ toolCallId: 'call-1', result: '/repo' })
    expect(graftedNativeRows).toEqual(['prompt-row', 'call-row', 'result-row', 'reply-row'])
    expect(new Set(graftedNativeRows).size).toBe(graftedNativeRows.length)
  })

  it('does not attach a result to a reused call id across a user-turn boundary', () => {
    const older = toChatMessages([
      row('previous-prompt', 'first turn'),
      {
        role: 'assistant',
        content: '',
        codex_native_row_id: 'previous-call',
        tool_calls: [{ id: 'reused-id', function: { name: 'read', arguments: '{}' } }]
      },
      row('next-prompt', 'second turn')
    ])
    const newest = toChatMessages([
      {
        role: 'tool',
        content: 'result from an unloaded call',
        codex_native_row_id: 'next-result',
        tool_call_id: 'reused-id',
        tool_name: 'read'
      },
      { role: 'assistant', content: 'next turn complete', codex_native_row_id: 'next-reply' }
    ])

    const merged = mergeOlderTranscriptPage(newest, older)
    const tools = merged.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))

    expect(tools).toHaveLength(2)
    expect(tools.find(part => part.sourceNativeRowId === 'previous-call')).not.toHaveProperty('result')
    expect(tools.find(part => part.sourceNativeRowId === 'next-result')).toMatchObject({
      toolCallId: 'reused-id',
      unpairedStoredToolResult: true,
      result: 'result from an unloaded call'
    })
  })

  it('does not match an unrelated result id or overwrite a present null or empty result', () => {
    const pending = toChatMessages([
      row('prompt', 'run it'),
      {
        role: 'assistant',
        content: '',
        codex_native_row_id: 'call',
        tool_calls: [{ id: 'call-id', function: { name: 'read', arguments: '{}' } }]
      }
    ])
    const unrelated = toChatMessages([
      {
        role: 'tool',
        content: 'not this call',
        codex_native_row_id: 'other-result',
        tool_call_id: 'different-id',
        tool_name: 'read'
      }
    ])
    const unmatched = mergeOlderTranscriptPage(unrelated, pending)
    const unmatchedTools = unmatched.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))

    expect(unmatchedTools).toHaveLength(2)
    expect(unmatchedTools.find(part => part.sourceNativeRowId === 'call')).not.toHaveProperty('result')
    expect(unmatchedTools.find(part => part.sourceNativeRowId === 'other-result')).toMatchObject({
      unpairedStoredToolResult: true,
      result: 'not this call'
    })

    for (const result of [null, '']) {
      const completed = pending.map(message => ({
        ...message,
        parts: message.parts.map(part => (part.type === 'tool-call' ? { ...part, result } : part))
      }))
      const page = toChatMessages([
        {
          role: 'tool',
          content: 'late result',
          codex_native_row_id: 'late-' + String(result),
          tool_call_id: 'call-id',
          tool_name: 'read'
        }
      ])
      const merged = mergeOlderTranscriptPage(page, completed)
      const tools = merged.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))

      expect(tools).toHaveLength(2)
      expect(tools.find(part => part.sourceNativeRowId === 'call')).toHaveProperty('result', result)
      expect(tools.find(part => part.unpairedStoredToolResult)).toHaveProperty('result', 'late result')
    }
  })

  it('joins multiple result rows from the leading newer page to their calls in order', () => {
    const older = toChatMessages([
      row('prompt', 'run both'),
      {
        role: 'assistant',
        content: '',
        codex_native_row_id: 'calls',
        tool_calls: [
          { id: 'call-a', function: { name: 'read', arguments: '{"path":"a"}' } },
          { id: 'call-b', function: { name: 'read', arguments: '{"path":"b"}' } }
        ]
      }
    ])
    const newest = toChatMessages([
      { role: 'tool', content: 'output a', codex_native_row_id: 'result-a', tool_call_id: 'call-a', tool_name: 'read' },
      { role: 'tool', content: 'output b', codex_native_row_id: 'result-b', tool_call_id: 'call-b', tool_name: 'read' },
      { role: 'assistant', content: 'done', codex_native_row_id: 'reply' }
    ])

    const merged = mergeOlderTranscriptPage(newest, older)
    const tools = merged.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))

    expect(tools.map(part => [part.toolCallId, part.result])).toEqual([
      ['call-a', 'output a'],
      ['call-b', 'output b']
    ])
    expect(merged.flatMap(message => message.nativeRowIds ?? [])).toEqual([
      'prompt',
      'calls',
      'result-a',
      'result-b',
      'reply'
    ])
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
