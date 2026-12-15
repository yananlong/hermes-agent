import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applyChildChatPage,
  applyChildLiveDelta,
  applyChildToolCompleted,
  applyChildToolStart,
  CHILD_CHAT_PAGE_ROWS,
  getChildChat,
  loadChildChat,
  markChildChatSettled,
  pollChildChat,
  registerChildChat,
  releaseAllChildChats,
  releaseChildChat,
  resetFullToolResultsProbe
} from '../app/childChatStore.js'
import { stripLiveCovered, toChildChatEntries } from '../domain/childTranscript.js'

const page = (rows: unknown[], extra: Record<string, unknown> = {}) => ({
  available: true,
  next_cursor: 'cur-1',
  reset: false,
  rows,
  running: true,
  ...extra
})

const gw = (pages: Record<string, unknown[]>, error?: Error) => ({
  request: vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method !== 'session.transcript') {
      return {}
    }

    if (error) {
      throw error
    }

    const cursor = typeof params.cursor === 'string' ? params.cursor : 'first'
    const rows = pages[cursor] ?? []
    const next = `${cursor}+${rows.length}`

    return {
      available: true,
      next_cursor: rows.length > 0 ? next : cursor,
      reset: false,
      rows,
      running: true
    }
  })
})

describe('childChatStore', () => {
  beforeEach(() => {
    releaseAllChildChats()
    resetFullToolResultsProbe()
  })

  it('registers a fenced loading chat and releases it', () => {
    registerChildChat('sa-1')

    const state = getChildChat('sa-1')!
    expect(state.status).toBe('loading')
    expect(state.entries).toEqual([])

    registerChildChat('sa-1')
    expect(getChildChat('sa-1')!.generation).toBeGreaterThan(state.generation)

    releaseChildChat('sa-1')
    expect(getChildChat('sa-1')).toBeUndefined()
  })

  it('backfills oldest pages forward and stops on the caught-up empty page', async () => {
    registerChildChat('sa-1')
    const client = gw({
      first: [{ role: 'user', row_id: 1, text: 'do the thing' }],
      'first+1': [{ reasoning: ' thinking\n', role: 'assistant', row_id: 2, text: 'working' }],
      'first+1+1': []
    })

    await loadChildChat(client, 'sess', 'sa-1')

    const state = getChildChat('sa-1')!
    expect(state.status).toBe('ready')
    expect(state.running).toBe(true)
    expect(state.entries.map(entry => entry.id)).toEqual(['r1', 'r2'])
    // The empty caught-up page keeps its cursor for polling.
    expect(state.cursor).toBe('first+1+1')
    expect(client.request).toHaveBeenCalledWith('session.transcript', {
      cursor: 'first+1',
      include_tool_results: true,
      limit: CHILD_CHAT_PAGE_ROWS,
      order: 'oldest',
      session_id: 'sess',
      subagent_id: 'sa-1'
    })
  })

  it('polls forward from the held cursor and appends without duplicating rows', async () => {
    registerChildChat('sa-1')
    applyChildChatPage('sa-1', page([{ role: 'user', row_id: 1, text: 'task' }], { next_cursor: 'c1' }))

    const client = gw({ c1: [{ role: 'assistant', row_id: 2, text: 'done' }] })
    await pollChildChat(client, 'sess', 'sa-1')

    const state = getChildChat('sa-1')!
    expect(state.entries.map(entry => entry.id)).toEqual(['r1', 'r2'])
    expect(state.cursor).toBe('c1+1')

    // Re-serving the same rows (a quirk of a re-polled cursor edge) cannot dup.
    const duplicate = gw({ 'c1+1': [{ role: 'assistant', row_id: 2, text: 'done' }] })
    await pollChildChat(duplicate, 'sess', 'sa-1')
    expect(getChildChat('sa-1')!.entries).toHaveLength(2)
  })

  it('reset:true replaces held rows and live lanes with the fresh first page', async () => {
    registerChildChat('sa-1')
    applyChildChatPage('sa-1', page([{ role: 'user', row_id: 1, text: 'old task' }]))
    applyChildLiveDelta('sa-1', 'text', 'stale live text')

    const client = gw({
      first: [{ role: 'user', row_id: 9, text: 'rewritten task' }]
    })
    // The poll answers reset:true with the new first page, then caught-up empty.
    client.request.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      const cursor = typeof params.cursor === 'string' ? params.cursor : 'first'

      return cursor === 'fresh'
        ? { available: true, next_cursor: 'fresh', reset: false, rows: [], running: true }
        : {
            available: true,
            next_cursor: 'fresh',
            reset: true,
            rows: [{ role: 'user', row_id: 9, text: 'rewritten task' }],
            running: true
          }
    })

    await pollChildChat(client, 'sess', 'sa-1')

    const state = getChildChat('sa-1')!
    expect(state.entries.map(entry => entry.id)).toEqual(['r9'])
    expect(state.liveText).toBe('')
  })

  it('reconciles live reply and reasoning lanes against flushed rows: no duplicates, in-flight tail kept', () => {
    registerChildChat('sa-1')
    // Two completed responses' worth of live deltas plus an in-flight third.
    applyChildLiveDelta('sa-1', 'text', 'first reply.')
    applyChildLiveDelta('sa-1', 'text', ' second reply.')
    applyChildLiveDelta('sa-1', 'text', ' third in-flight…')
    applyChildLiveDelta('sa-1', 'reasoning', '  plan A\n')
    applyChildLiveDelta('sa-1', 'reasoning', '  plan B\n')
    applyChildLiveDelta('sa-1', 'reasoning', '  plan C live')

    applyChildChatPage('sa-1', {
      available: true,
      next_cursor: 'c2',
      reset: false,
      rows: [
        { role: 'assistant', row_id: 3, text: 'first reply. second reply.' },
        { reasoning: '  plan A\n  plan B\n', role: 'assistant', row_id: 4 }
      ],
      running: true
    })

    const state = getChildChat('sa-1')!
    // Persisted rows carry the completed content exactly once…
    expect(state.entries.map(entry => ({ reasoning: entry.reasoning, text: entry.text }))).toEqual([
      { reasoning: undefined, text: 'first reply. second reply.' },
      { reasoning: '  plan A\n  plan B\n', text: '' }
    ])
    // …and the live lanes keep only the uncovered in-flight deltas.
    expect(state.liveText).toBe(' third in-flight…')
    expect(state.liveReasoning).toBe('  plan C live')

    // The in-flight response flushes next: the poll's rows cover it exactly,
    // leaving empty live lanes (no duplicated reply, no frozen tail).
    applyChildChatPage('sa-1', {
      available: true,
      next_cursor: 'c3',
      reset: false,
      rows: [{ reasoning: '  plan C live', role: 'assistant', row_id: 5, text: 'third in-flight… done' }],
      running: true
    })

    const settled = getChildChat('sa-1')!
    expect(settled.entries.map(entry => entry.id)).toEqual(['r3', 'r4', 'r5'])
    expect(settled.liveText).toBe('')
    expect(settled.liveReasoning).toBe('')
  })

  it('reproduces the same transcript whether the chat was watched live or opened after the child finished', () => {
    // One child's stored rows: task, a reasoning-only response, a tool call with its
    // result, then the closing reply.
    const rows = [
      { role: 'user', row_id: 1, text: 'audit the wire contract' },
      { reasoning: '  plan A\n', role: 'assistant', row_id: 2, text: 'step one' },
      { args: { path: 'a.ts' }, content: 'file body', name: 'read_file', role: 'tool', row_id: 3, tool_call_id: 'c1' },
      { reasoning: '  plan B\n', role: 'assistant', row_id: 4, text: 'done' }
    ]

    // Watched from the start: the deltas arrive live, then each response's rows flush
    // mid-turn while the child keeps running.
    registerChildChat('live')
    applyChildLiveDelta('live', 'reasoning', '  plan A\n')
    applyChildLiveDelta('live', 'text', 'step one')
    applyChildToolStart('live', { subagent_id: 'live', tool_args: { path: 'a.ts' }, tool_call_id: 'c1', tool_name: 'read_file' })
    applyChildToolCompleted('live', { subagent_id: 'live', tool_call_id: 'c1', tool_name: 'read_file' })
    applyChildChatPage('live', {
      available: true,
      next_cursor: 'c1',
      reset: false,
      rows: rows.slice(0, 3),
      running: true
    })
    applyChildLiveDelta('live', 'reasoning', '  plan B\n')
    applyChildLiveDelta('live', 'text', 'done')
    applyChildChatPage('live', { available: true, next_cursor: 'c2', reset: false, rows: rows.slice(3), running: false })

    // Opened after it finished: only the stored rows, in one replay from the first page.
    registerChildChat('replay')
    applyChildChatPage('replay', { available: true, next_cursor: 'c2', reset: false, rows, running: false })

    const live = getChildChat('live')!
    const replay = getChildChat('replay')!

    // Same transcript, same order, each row exactly once…
    expect(live.entries.map(entry => entry.id)).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(replay.entries.map(entry => entry.id)).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(live.entries).toEqual(replay.entries)
    // …and the live lanes are empty on both sides once the rows cover every delta.
    expect(live.liveText).toBe('')
    expect(live.liveReasoning).toBe('')
    expect(live.liveTools).toEqual([])
    expect(replay.liveText).toBe('')
    expect(replay.liveReasoning).toBe('')
    expect(replay.liveTools).toEqual([])
    expect(live.status).toBe('ready')
    expect(replay.status).toBe('ready')
  })

  it('keeps whitespace and newlines verbatim through the mapper, including reasoning-only rows', () => {
    const entries = toChildChatEntries([
      { reasoning: '  think\n\tdeeply  ', role: 'assistant', row_id: 2 },
      { args: { command: 'ls -la' }, content: 'line1\nline2\n', name: 'terminal', role: 'tool', row_id: 3 },
      { role: 'assistant', row_id: 4, text: '  spaced  reply\n' }
    ])

    expect(entries).toEqual([
      {
        createdAt: undefined,
        id: 'r2',
        reasoning: '  think\n\tdeeply  ',
        role: 'assistant',
        text: '',
        truncated: false
      },
      {
        createdAt: undefined,
        id: 'r3',
        isError: false,
        role: 'tool',
        toolArgs: { command: 'ls -la' },
        toolCallId: undefined,
        toolComplete: true,
        toolContext: undefined,
        toolExitCode: undefined,
        toolName: 'terminal',
        toolPaired: true,
        toolResult: 'line1\nline2\n',
        toolSucceeded: undefined,
        truncated: false
      },
      {
        createdAt: undefined,
        id: 'r4',
        reasoning: undefined,
        role: 'assistant',
        text: '  spaced  reply\n',
        truncated: false
      }
    ])
  })

  it('pairs tool start/completion frames by call id and drops the live frame once its row flushes', () => {
    registerChildChat('sa-1')

    applyChildToolStart('sa-1', {
      subagent_id: 'sa-1',
      tool_args: { path: 'a.txt' },
      tool_call_id: 'call-1',
      tool_name: 'read_file',
      tool_preview: 'a.txt'
    })
    applyChildToolStart('sa-1', { subagent_id: 'sa-1', tool_call_id: 'call-1', tool_name: 'read_file' })
    expect(getChildChat('sa-1')!.liveTools).toHaveLength(1)

    applyChildToolCompleted('sa-1', {
      is_error: true,
      subagent_id: 'sa-1',
      tool_call_id: 'call-1',
      tool_name: 'read_file'
    })
    let state = getChildChat('sa-1')!
    expect(state.liveTools[0]).toMatchObject({ callId: 'call-1', done: true, isError: true })

    applyChildChatPage(
      'sa-1',
      page([{ content: 'file body', name: 'read_file', role: 'tool', row_id: 5, tool_call_id: 'call-1' }])
    )
    state = getChildChat('sa-1')!
    expect(state.liveTools).toEqual([])
    expect(state.entries.at(-1)).toMatchObject({ role: 'tool', toolResult: 'file body', toolName: 'read_file' })
  })

  it('isolates two concurrent children and a nested grandchild by subagent id', () => {
    registerChildChat('sa-a')
    registerChildChat('sa-b')

    applyChildLiveDelta('sa-a', 'text', 'alpha text ')
    applyChildLiveDelta('sa-b', 'text', 'beta text ')
    // A grandchild's frame carries its own id: routed there it reaches no
    // registered chat (the event handler keys by payload.subagent_id).
    applyChildLiveDelta('sa-grand', 'text', 'grand text')
    applyChildToolStart('sa-grand', { subagent_id: 'sa-grand', tool_call_id: 'gc-1', tool_name: 'terminal' })

    const a = getChildChat('sa-a')!
    const b = getChildChat('sa-b')!
    expect(a.liveText).toBe('alpha text ')
    expect(b.liveText).toBe('beta text ')
    expect(a.liveTools).toEqual([])
    expect(getChildChat('sa-grand')).toBeUndefined()
  })

  it('marks the chat settled on terminal status and caps the live lanes', () => {
    registerChildChat('sa-1')
    applyChildLiveDelta('sa-1', 'text', 'x'.repeat(70 * 1024))

    let state = getChildChat('sa-1')!
    expect(state.liveText.length).toBe(64 * 1024)
    expect(state.liveTextTruncated).toBe(true)

    markChildChatSettled('sa-1')
    state = getChildChat('sa-1')!
    expect(state.running).toBe(false)
  })

  it('keeps polling a child that is not readable yet but still running', async () => {
    registerChildChat('sa-queued')

    let calls = 0
    const client = {
      request: vi.fn(async () => {
        calls++

        // The roster knows the child, but its own session does not exist yet (queued behind
        // the concurrency cap): the read is unavailable while the child still runs.
        if (calls === 1) {
          return { available: false, next_cursor: null, reset: true, rows: [], running: true }
        }

        return {
          available: true,
          next_cursor: 'c1',
          reset: true,
          rows: [{ role: 'user', row_id: 1, text: 'queued task started' }],
          running: true
        }
      })
    }

    await loadChildChat(client, 'sess', 'sa-queued')
    // Not a dead end: the chat is still loading, so the view's poll keeps asking.
    expect(getChildChat('sa-queued')!.status).toBe('loading')

    await pollChildChat(client, 'sess', 'sa-queued')

    const state = getChildChat('sa-queued')!
    expect(state.status).toBe('ready')
    expect(state.entries.map(entry => entry.text)).toEqual(['queued task started'])
  })

  it('reports an unavailable child read and a failed read without corrupting state', async () => {
    registerChildChat('sa-1')
    const unavailable = {
      request: vi.fn(async () => ({ available: false, next_cursor: null, reset: true, rows: [], running: false }))
    }

    await loadChildChat(unavailable, 'sess', 'sa-1')
    expect(getChildChat('sa-1')!.status).toBe('unavailable')

    const failing = {
      request: vi.fn(async () => {
        throw new Error('older gateway refused')
      })
    }
    registerChildChat('sa-2')
    await loadChildChat(failing, 'sess', 'sa-2')

    const state = getChildChat('sa-2')!
    expect(state.status).toBe('error')
    expect(state.error).toContain('older gateway refused')
    // An errored chat no longer polls.
    await pollChildChat(failing, 'sess', 'sa-2')
    expect(failing.request).toHaveBeenCalledTimes(1)
  })

  it('downgrades to the compact projection when the contract refuses include_tool_results', async () => {
    registerChildChat('sa-1')

    const calls: Record<string, unknown>[] = []
    const client = {
      request: vi.fn(async (_method: string, params: Record<string, unknown>) => {
        calls.push(params)

        if ('include_tool_results' in params) {
          const refusal = new Error(
            'invalid params for session.transcript: include_tool_results: Extra inputs are not permitted'
          )
          ;(refusal as { code?: number }).code = 4001

          throw refusal
        }

        return {
          available: true,
          next_cursor: 'c1',
          reset: false,
          rows: [{ role: 'user', row_id: 1, text: 'task' }],
          running: false
        }
      })
    }

    await loadChildChat(client, 'sess', 'sa-1')

    // First call probed the opt-in; the refusal re-read without it and the
    // chat still loads.
    expect(calls[0]).toHaveProperty('include_tool_results', true)
    expect(calls[1]).not.toHaveProperty('include_tool_results')
    expect(getChildChat('sa-1')!.entries.map(entry => entry.id)).toEqual(['r1'])

    // The downgrade sticks for the process: later polls skip the opt-in.
    calls.length = 0
    await pollChildChat(client, 'sess', 'sa-1')
    expect(calls[0]).not.toHaveProperty('include_tool_results')
  })

  it('stripLiveCovered only strips an exact prefix and flags mismatches', () => {
    expect(stripLiveCovered('abcdef', 'abc')).toBe('def')
    expect(stripLiveCovered('abc', 'abc')).toBe('')
    expect(stripLiveCovered('abc', '')).toBe('abc')
    expect(stripLiveCovered('xyz', 'abc')).toBeNull()
  })

  it('fences a released chat’s in-flight page out of the reopened chat', async () => {
    // A slow read for generation N resolves after the chat closed and reopened. The
    // reopened chat is a NEW chat even under the same child id: its generation must
    // not repeat N, or the old parent's rows populate it.
    let release!: (value: unknown) => void
    const slow = {
      request: vi.fn(() => new Promise(resolve => {
        release = resolve
      }))
    }

    registerChildChat('sa-reopen')
    const flight = loadChildChat(slow, 'sess', 'sa-reopen')
    releaseChildChat('sa-reopen')
    const reopened = registerChildChat('sa-reopen')

    expect(reopened).toBeGreaterThan(1)

    release({
      available: true,
      next_cursor: null,
      reset: true,
      rows: [{ role: 'user', row_id: 1, text: 'old-parent-transcript' }],
      running: true
    })
    await flight

    const state = getChildChat('sa-reopen')!
    expect(state.generation).toBe(reopened)
    expect(state.entries).toEqual([])
    expect(state.status).toBe('loading')
  })

  it('renders a terminal tool result envelope as its readable output, not raw JSON', () => {
    const entries = toChildChatEntries([
      {
        content: '{"output":"a\\nb\\n","exit_code":0,"error":null}',
        name: 'terminal',
        role: 'tool',
        row_id: 1
      }
    ])

    expect(entries[0]?.toolResult).toBe('a\nb\n')
  })

  it('keeps an error-only terminal envelope readable and leaves other JSON verbatim', () => {
    const entries = toChildChatEntries([
      { content: '{"output":"","exit_code":2,"error":"boom"}', name: 'terminal', role: 'tool', row_id: 1 },
      { content: { ok: true, path: 'a.ts' }, name: 'read_file', role: 'tool', row_id: 2 },
      { content: '{"output":"","exit_code":0,"error":null}', name: 'terminal', role: 'tool', row_id: 3 }
    ])

    expect(entries[0]?.toolResult).toBe('boom\n[exit 2]')
    expect(entries[1]?.toolResult).toBe('{\n  "ok": true,\n  "path": "a.ts"\n}')
    expect(entries[2]?.toolResult).toBe('')
  })
})
