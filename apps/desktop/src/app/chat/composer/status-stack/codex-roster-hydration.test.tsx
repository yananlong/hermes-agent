import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessionOwnerHintsVersion,
  _resetSessionOwnerHintsForTests,
  setSessionOwnerHint
} from '@/store/session'
import * as sessionStates from '@/store/session-states'
import { $subagentsBySession } from '@/store/subagents'

import { useSubagentSnapshot } from './use-subagent-snapshot'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  $subagentsBySession.set({})
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  sessionStates.$sessionStates.set({})
  sessionStates.$sessionTiles.set([])
  _resetSessionOwnerHintsForTests()
})

it('drains every roster page and keeps one row per native child', async () => {
  setSessionOwnerHint('parent', { connectionId: 'owner', profile: 'research' })
  const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(
    async (_owner, _fallback, _method, params) =>
      (params?.codex_cursor
        ? {
            subagents: [],
            codex_subagents: [
              { agent_thread_id: 'child-b', reasoning_effort: 'high' },
              { agent_thread_id: 'child-c', model: 'older-model' }
            ],
            codex_next_cursor: null
          }
        : {
            subagents: [],
            codex_subagents: [
              { agent_thread_id: 'child-a', model: 'model-a' },
              { agent_thread_id: 'child-b', model: 'model-b' }
            ],
            codex_next_cursor: 'next-page'
          }) as never
  )

  const { result } = renderHook(() => useSubagentSnapshot('parent', false, 'stored-parent'))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['child-a', 'child-b', 'child-c']))
  expect(request).toHaveBeenCalledWith('parent', expect.any(Function), 'subagent.list', {
    session_id: 'parent',
    codex_cursor: 'next-page'
  })
})

it('does not publish an old route when a page resolves after the composer rebinds', async () => {
  setSessionOwnerHint('old', { connectionId: 'old-owner', profile: 'research' })
  setSessionOwnerHint('new', { connectionId: 'new-owner', profile: 'research' })
  let finishOld!: (value: unknown) => void
  let finishNew!: (value: unknown) => void
  vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(async (owner, _fallback, _method, params) => {
    if (owner === 'old' && !params?.codex_cursor) {
      return {
        subagents: [],
        codex_subagents: [{ agent_thread_id: 'old-first' }],
        codex_next_cursor: 'old-next'
      } as never
    }
    if (owner === 'old') {
      return (await new Promise<unknown>(resolve => {
        finishOld = resolve
      })) as never
    }
    return (await new Promise<unknown>(resolve => {
      finishNew = resolve
    })) as never
  })

  const { result, rerender } = renderHook(({ runtime, stored }) => useSubagentSnapshot(runtime, false, stored), {
    initialProps: { runtime: 'old', stored: 'stored-old' }
  })
  await waitFor(() => expect(finishOld).toBeTypeOf('function'))
  expect(result.current).toEqual([]) // A partial roster is never mistaken for the whole conversation.
  rerender({ runtime: 'new', stored: 'stored-new' })
  await waitFor(() => expect(finishNew).toBeTypeOf('function'))
  expect(result.current).toEqual([])
  await act(async () => finishNew({ subagents: [], codex_subagents: [{ agent_thread_id: 'new-child' }] }))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['new-child']))
  await act(async () => finishOld({ subagents: [], codex_subagents: [{ agent_thread_id: 'old-last' }] }))
  expect(result.current.map(row => row.agentThreadId)).toEqual(['new-child'])
})

it('keeps a failed continuation hidden and retries the complete roster on focus', async () => {
  setSessionOwnerHint('parent', { connectionId: 'owner', profile: 'research' })
  let failed = false
  vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(async (_owner, _fallback, _method, params) => {
    if (!params?.codex_cursor) {
      return { subagents: [], codex_subagents: [{ agent_thread_id: 'first' }], codex_next_cursor: 'next' } as never
    }
    if (!failed) {
      failed = true
      throw new Error('temporarily unavailable')
    }
    return { subagents: [], codex_subagents: [{ agent_thread_id: 'last' }] } as never
  })

  const { result } = renderHook(() => useSubagentSnapshot('parent', false, 'parent'))
  await waitFor(() => expect(failed).toBe(true))
  expect(result.current).toEqual([])
  act(() => window.dispatchEvent(new Event('focus')))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['first', 'last']))
})

it('refreshes and hides the old roster when an unchanged session id resolves to a different owner', async () => {
  let connectionId = 'owner-a'
  let finishNew!: (value: unknown) => void
  vi.spyOn(sessionStates, 'knownOwnerForSession').mockImplementation(() => ({ connectionId, profile: 'default' }))
  vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(async () => {
    if (connectionId === 'owner-a') {
      return { subagents: [], codex_subagents: [{ agent_thread_id: 'owner-a-child' }] } as never
    }
    return (await new Promise<unknown>(resolve => {
      finishNew = resolve
    })) as never
  })

  const { result } = renderHook(() => useSubagentSnapshot('same-session', false, 'same-session'))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['owner-a-child']))
  act(() => {
    connectionId = 'owner-b'
    $sessionOwnerHintsVersion.set($sessionOwnerHintsVersion.get() + 1)
  })
  await waitFor(() => expect(finishNew).toBeTypeOf('function'))
  expect(result.current).toEqual([])
  await act(async () => finishNew({ subagents: [], codex_subagents: [{ agent_thread_id: 'owner-b-child' }] }))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['owner-b-child']))
})

it('follows the selected stored session when a runtime has no mirror yet', async () => {
  sessionStates.$sessionStates.set({})
  sessionStates.$sessionTiles.set([])
  setSessionOwnerHint('stored-a', { connectionId: 'owner-a', profile: 'default' })
  setSessionOwnerHint('stored-b', { connectionId: 'owner-b', profile: 'default' })
  $activeSessionId.set('runtime')
  $selectedStoredSessionId.set('stored-a')
  let finishNew!: (value: unknown) => void
  vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(async () => {
    const owner = sessionStates.knownOwnerForSession('runtime')
    if (typeof owner === 'object' && owner?.connectionId === 'owner-a') {
      return { subagents: [], codex_subagents: [{ agent_thread_id: 'owner-a-child' }] } as never
    }
    return (await new Promise<unknown>(resolve => {
      finishNew = resolve
    })) as never
  })

  const { result } = renderHook(() => useSubagentSnapshot('runtime', false, null))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['owner-a-child']))
  act(() => $selectedStoredSessionId.set('stored-b'))
  await waitFor(() => expect(finishNew).toBeTypeOf('function'))
  expect(result.current).toEqual([])
  await act(async () => finishNew({ subagents: [], codex_subagents: [{ agent_thread_id: 'owner-b-child' }] }))
  await waitFor(() => expect(result.current.map(row => row.agentThreadId)).toEqual(['owner-b-child']))
})
