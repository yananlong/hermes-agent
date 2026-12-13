// Requirement (4): a resume closes the tickets for every correction its own snapshot already
// shows, BEFORE any held or replayed `correction` frame is applied.
//
// The dangerous window is the one the TUI hit: a correction accepted between the attach
// watermark and the journal read is in the snapshot's `inflight.correction_ids` AND still in the
// socket's replay ring. The transcript already shows its words (durable, untagged), so nothing
// else would stop the replayed frame from painting a second bubble.
//
// Drives the REAL `useSessionActions.resumeSession` — the same path a reconnect re-entry takes.
import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { chatMessageText, toChatMessages } from '@/lib/chat-messages'
import { $activeGatewayProfile } from '@/store/profile'
import {
  $messages,
  _resetSessionOwnerHintsForTests,
  setActiveSessionId,
  setAwaitingResponse,
  setBusy,
  setConnection,
  setMessages,
  setSelectedStoredSessionId,
  setSessions
} from '@/store/session'
import { clearAllSessionStates } from '@/store/session-states'
import type { SessionMessage, SessionResumeResult } from '@/types/hermes'

import { useMessageStream } from './use-message-stream'
import { useSessionActions } from './use-session-actions'
import { useSessionStateCache } from './use-session-state-cache'


const storedId = 'correction-resume-stored'
const runtimeId = 'correction-resume-runtime'
const PROMPT = 'run the slow probe'
const CORRECTION = 'use the fast probe instead'
const STARTED_AT = 1_790_000_000

type GatewayEvent = Parameters<ReturnType<typeof useMessageStream>['handleGatewayEvent']>[0]

/** The turn as the durable page holds it: the correction is already a real user row (accepted
 *  before the page was read), with no identity this view ever assigned it. */
const persisted: SessionMessage[] = [
  { content: PROMPT, id: 1, role: 'user', timestamp: STARTED_AT },
  { content: 'Running the slow probe first.', id: 2, role: 'assistant', timestamp: STARTED_AT + 1 },
  { content: CORRECTION, id: 3, role: 'user', timestamp: STARTED_AT + 2 },
  { content: 'Now using the fast probe.', id: 4, role: 'assistant', timestamp: STARTED_AT + 3 }
]

const snapshot: SessionResumeResult = {
  inflight: {
    assistant: 'Running the slow probe first.',
    correction_ids: ['c-ring'],
    correction_offsets: [26],
    corrections: [CORRECTION],
    streaming: true,
    user: PROMPT
  },
  message_count: persisted.length,
  messages: persisted,
  resumed: storedId,
  running: true,
  session_id: runtimeId,
  turn_started_at: STARTED_AT
}

let dispatch: ((event: GatewayEvent) => void) | null = null
let states: Map<string, ClientSessionState> | null = null

async function mountAndResume() {
  const requestGateway = vi.fn(async (method: string) => {
    if (method === 'session.resume' || method === 'session.activate') {
      return snapshot
    }

    if (method === 'session.messages') {
      return { messages: persisted, session_id: runtimeId }
    }

    return {}
  })

  const hook = renderHook(() => {
    const busyRef = useRef(false)
    const creatingSessionRef = useRef(false)
    const queryClient = new QueryClient()

    const cache = useSessionStateCache({
      activeSessionId: null,
      busyRef,
      selectedStoredSessionId: null,
      setAwaitingResponse,
      setBusy,
      setMessages
    })

    const actions = useSessionActions({
      ...cache,
      activeSessionId: null,
      busyRef,
      creatingSessionRef,
      getRouteToken: () => 'A',
      getRoutedStoredSessionId: () => null,
      navigate: vi.fn(),
      requestGateway: requestGateway as unknown as Parameters<typeof useSessionActions>[0]['requestGateway'],
      routedSessionId: null,
      selectedStoredSessionId: null
    })

    const stream = useMessageStream({
      ...cache,
      hydrateFromStoredSession: async () => undefined,
      queryClient,
      refreshHermesConfig: async () => undefined,
      refreshSessions: async () => undefined
    })

    dispatch = stream.handleGatewayEvent
    states = cache.sessionStateByRuntimeIdRef.current as unknown as Map<string, ClientSessionState>

    return { actions, cache }
  })

  await act(async () => {
    await hook.result.current.actions.resumeSession(storedId, true)
  })

  return { requestGateway, ...hook }
}

beforeEach(() => {
  localStorage.clear()
  clearAllSessionStates()
  _resetSessionOwnerHintsForTests()
  $activeGatewayProfile.set('default')
  setConnection(null)
  setMessages([])
  setActiveSessionId(null)
  setSelectedStoredSessionId(null)
  setBusy(false)
  setAwaitingResponse(false)
  setSessions([
    {
      ended_at: null,
      id: storedId,
      input_tokens: 0,
      is_active: true,
      last_active: 1,
      message_count: persisted.length,
      model: null,
      output_tokens: 0,
      preview: null,
      source: 'desktop',
      started_at: 1,
      title: storedId,
      tool_call_count: 0
    }
  ])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  dispatch = null
  states = null
})

const acceptedFrame = (): GatewayEvent =>
  ({
    authority_epoch: 1,
    execution_generation: 1,
    payload: { correction_id: 'c-ring', execution_generation: 1, status: 'accepted', text: CORRECTION, verb: 'steer' },
    replayed: true,
    session_id: runtimeId,
    type: 'correction' as GatewayEvent['type']
  }) as GatewayEvent

it('closes the attach snapshot’s correction tickets before a replayed frame can paint them again', async () => {
  await mountAndResume()

  const resumed = states?.get(runtimeId)
  const resumedCorrections = (resumed?.messages ?? []).filter(
    message => message.role === 'user' && chatMessageText(message) === CORRECTION
  )

  // The snapshot's own words are on screen (the durable row the page carried), exactly once.
  expect(resumedCorrections).toHaveLength(1)
  // …and the snapshot named their journal id, which the view's ledger now holds.
  expect(resumed?.correctionLedger?.painted.has('c-ring')).toBe(true)

  // The ring then replays the acceptance for that same correction.
  act(() => dispatch?.(acceptedFrame()))

  const afterReplay = (states?.get(runtimeId)?.messages ?? []).filter(
    message => message.role === 'user' && chatMessageText(message) === CORRECTION
  )

  expect(afterReplay).toHaveLength(1)
  expect($messages.get().filter(message => chatMessageText(message) === CORRECTION)).toHaveLength(1)
  expect(toChatMessages(persisted).length).toBe(4)
})
