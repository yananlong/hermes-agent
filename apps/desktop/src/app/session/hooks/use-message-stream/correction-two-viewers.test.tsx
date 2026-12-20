// Two attached windows, one conversation: the full desktop path from the submitter's own action
// to the listener's rendered thread.
//
// Every window is its own renderer process in production, with its own session-state map, its own
// correction ledger inside it, and its own assistant-ui runtime. This mounts exactly that: two
// viewers of the same session over the REAL `useMessageStream` pipeline and the REAL `Thread`
// message list, one of which submits the correction through the REAL `usePromptActions` action
// while the other only listens.
//
// It covers the three painters requirement (2) names — the submitter's optimistic row, the live
// `correction` fanout frame, and the attach snapshot's `inflight` projection — plus a replay
// during streaming (a reconnect), and asserts each viewer shows the prompt, the output that had
// streamed, and the correction exactly once, in arrival order.
import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatBar } from '@/app/chat/composer'
import type { ChatBarState } from '@/app/chat/composer/types'
import { useRuntimeMessageRepository } from '@/app/chat/runtime-repository'
import { useMessageStream } from '@/app/session/hooks/use-message-stream'
import { STREAM_DELTA_FLUSH_MS } from '@/app/session/hooks/use-message-stream/utils'
import { usePromptActions } from '@/app/session/hooks/use-prompt-actions'
import { reconcileAuthoritativeMessages } from '@/app/session/hooks/use-session-actions/resume-reconcile'
import type { ClientSessionState } from '@/app/types'
import { stubThreadEnvironment, stubThreadViewportSize } from '@/components/assistant-ui/test-utils'
import { Thread } from '@/components/assistant-ui/thread'
import { TranscriptWindowProvider } from '@/components/assistant-ui/thread/transcript-window'
import type { HermesConnection } from '@/global'
import { I18nProvider } from '@/i18n'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $busyInputConfig } from '@/store/busy-input-mode'
import {
  $queuedPromptsBySession,
  enqueueQueuedPrompt,
  getQueuedPrompts,
  resetFrozenQueuedTransportsForTests
} from '@/store/composer-queue'
import { $connection, setGatewayState, setSessionsLoading } from '@/store/session'
import type { SessionResumeResult } from '@/types/hermes'

stubThreadEnvironment()
stubThreadViewportSize()

const SID = 'two-viewer-session'
const PROMPT = 'run the slow probe'
const STREAMED = 'Running the slow probe first.'
const CORRECTION = 'use the fast probe instead'
const AFTER = 'Now using the fast probe.'
const STARTED_AT = 1_790_000_000
const COMPOSER_STATE: ChatBarState = {
  model: { canSwitch: false, model: '', provider: '' },
  tools: { enabled: false, label: '' },
  voice: { enabled: false, active: false }
}

type GatewayEvent = Parameters<ReturnType<typeof useMessageStream>['handleGatewayEvent']>[0]

interface ViewerHandle {
  dispatch: (event: GatewayEvent) => void
  editor?: HTMLElement
  requests: Array<{ method: string; params?: unknown }>
  states: Map<string, ClientSessionState>
  submit?: (text: string) => Promise<boolean>
  update: (sessionId: string, updater: (state: ClientSessionState) => ClientSessionState) => void
}

/** A session whose prompt is already durable, with the turn about to start. */
function seededState(): ClientSessionState {
  return {
    ...createClientSessionState(SID),
    awaitingResponse: true,
    busy: true,
    messages: toChatMessages([{ content: PROMPT, id: 1, role: 'user', timestamp: STARTED_AT }]),
    turnLive: true,
    turnStartedAt: STARTED_AT * 1000
  }
}

/** One window: its own state map, its own event pipeline, its own rendered thread. */
function Viewer({
  label,
  onReady,
  submits = false
}: {
  label: string
  onReady: (handle: ViewerHandle) => void
  submits?: boolean
}) {
  const states = useRef(new Map([[SID, seededState()]])).current
  const containerRef = useRef<HTMLDivElement>(null)
  const requests = useRef<Array<{ method: string; params?: unknown }>>([])
  const [messages, setMessages] = useState<ChatMessage[]>(() => states.get(SID)?.messages ?? [])
  const queryClientRef = useRef(new QueryClient())
  const activeSessionIdRef = useRef<null | string>(SID)
  const selectedStoredSessionIdRef = useRef<null | string>(SID)
  const busyRef = useRef(true)
  const runtimeIdByStoredSessionIdRef = useRef(new Map<string, string>())
  const sessionStateByRuntimeIdRef = useRef(states)

  const updateSessionState = useCallback(
    (sessionId: string, updater: (state: ClientSessionState) => ClientSessionState) => {
      const next = updater(states.get(sessionId) ?? createClientSessionState())
      states.set(sessionId, next)
      setMessages(next.messages)

      return next
    },
    [states]
  )

  const stream = useMessageStream({
    activeSessionIdRef,
    hydrateFromStoredSession: vi.fn(async () => undefined),
    queryClient: queryClientRef.current,
    refreshHermesConfig: vi.fn(async () => undefined),
    refreshSessions: vi.fn(async () => undefined),
    sessionStateByRuntimeIdRef,
    updateSessionState
  })

  // The RPC boundary only: the authority answers the correction with its journal id.
  const requestGateway = useRef(
    (async (method: string, params?: unknown) => {
      requests.current.push({ method, params })

      return method === 'session.steer' || method === 'session.redirect'
        ? {
            correction_id: 'c-1',
            execution_generation: 1,
            status: method === 'session.steer' ? 'queued' : 'redirected',
            text: CORRECTION
          }
        : {}
    }) as unknown as Parameters<typeof usePromptActions>[0]['requestGateway']
  ).current

  const actions = usePromptActions({
    activeSessionId: SID,
    activeSessionIdRef,
    branchCurrentSession: async () => true,
    busyRef,
    createBackendSessionForSend: async () => SID,
    getRoutedStoredSessionId: () => SID,
    getRuntimeIdForStoredSession: () => SID,
    getRouteToken: () => 'route',
    handleSkinCommand: () => '',
    openMemoryGraph: () => undefined,
    refreshSessions: async () => undefined,
    requestGateway,
    resumeStoredSession: () => undefined,
    runtimeIdByStoredSessionIdRef,
    selectedStoredSessionIdRef,
    startFreshSessionDraft: () => undefined,
    sttEnabled: false,
    updateSessionState
  })

  useEffect(() => {
    onReady({
      dispatch: stream.handleGatewayEvent,
      editor: containerRef.current?.querySelector<HTMLElement>('[data-slot="composer-rich-input"]') ?? undefined,
      requests: requests.current,
      states,
      update: (sessionId, updater) => {
        updateSessionState(sessionId, updater)
      },
      ...(submits ? { submit: actions.redirectPrompt } : {})
    })
  }, [actions.redirectPrompt, onReady, states, stream.handleGatewayEvent, submits, updateSessionState])

  const repository = useRuntimeMessageRepository(messages)
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    isRunning: false,
    messages: repository.messages.map(item => item.message),
    onNew: async () => {}
  })

  return (
    <div data-testid={label} ref={containerRef}>
      <AssistantRuntimeProvider runtime={runtime}>
        <TranscriptWindowProvider value={{ expandWindow: () => {}, olderAvailable: false }}>
          <Thread sessionId={SID} sessionKey={SID} />
        </TranscriptWindowProvider>
        {submits ? (
          <MemoryRouter>
            <I18nProvider configClient={null} initialLocale="en">
              <ChatBar
                busy
                disabled={false}
                gateway={null}
                onCancel={vi.fn()}
                onSteer={actions.redirectPrompt}
                onSubmit={actions.submitText}
                queueSessionKey={SID}
                sessionId={SID}
                state={COMPOSER_STATE}
              />
            </I18nProvider>
          </MemoryRouter>
        ) : null}
      </AssistantRuntimeProvider>
    </div>
  )
}

function mountTwoViewers() {
  const handles: Record<string, ViewerHandle> = {}
  const ready = (label: string) => (handle: ViewerHandle) => {
    handles[label] = handle
  }

  render(
    <>
      <Viewer label="submitter" onReady={ready('submitter')} submits />
      <Viewer label="listener" onReady={ready('listener')} />
    </>
  )

  const submitter = handles.submitter
  const listener = handles.listener

  return {
    both: (event: GatewayEvent) =>
      act(() => {
        submitter.dispatch(event)
        listener.dispatch(event)
      }),
    listener,
    submitter
  }
}

const flushDeltas = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STREAM_DELTA_FLUSH_MS)
  })
}

function screenText(label: string): string {
  return screen.getByTestId(label).textContent ?? ''
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

const correctionFrame = (overrides: Record<string, unknown> = {}): GatewayEvent =>
  ({
    authority_epoch: 1,
    execution_generation: 1,
    payload: {
      correction_id: 'c-1',
      execution_generation: 1,
      status: 'accepted',
      text: CORRECTION,
      verb: 'redirect',
      ...overrides
    },
    session_id: SID,
    type: 'correction' as GatewayEvent['type']
  }) as GatewayEvent

describe('two attached desktop viewers of one correction', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
    $queuedPromptsBySession.set({})
    resetFrozenQueuedTransportsForTests()
    $connection.set(null)
    $busyInputConfig.set(null)
    setGatewayState('open')
    setSessionsLoading(false)
  })

  afterEach(() => {
    cleanup()
    $queuedPromptsBySession.set({})
    resetFrozenQueuedTransportsForTests()
    $connection.set(null)
    $busyInputConfig.set(null)
    setGatewayState('idle')
    setSessionsLoading(true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shows the prompt, the streamed output and the correction once each, in order, in BOTH windows', async () => {
    const { both, listener, submitter } = mountTwoViewers()

    both({ payload: {}, session_id: SID, type: 'message.start' })
    both({ payload: { text: STREAMED }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    // The submitter's own action paints its row optimistically; the authority also fans the
    // acceptance out to every attached viewer, this one included.
    await act(async () => {
      await expect(submitter.submit?.(CORRECTION)).resolves.toBe(true)
    })
    both(correctionFrame())
    both({ payload: { text: AFTER }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    for (const label of ['submitter', 'listener']) {
      const text = screenText(label)

      expect(occurrences(text, PROMPT), `${label} shows the prompt once`).toBe(1)
      expect(occurrences(text, STREAMED), `${label} shows the streamed output once`).toBe(1)
      expect(occurrences(text, CORRECTION), `${label} shows the correction once`).toBe(1)
      // Arrival order: the correction lands after the output the user had already watched and
      // the rest of the turn continues below it.
      expect(text.indexOf(PROMPT), label).toBeLessThan(text.indexOf(STREAMED))
      expect(text.indexOf(STREAMED), label).toBeLessThan(text.indexOf(CORRECTION))
      expect(text.indexOf(CORRECTION), label).toBeLessThan(text.indexOf(AFTER))
    }

    // One identity in both transcripts: the ticket the next resume, replay or ACK dedupes on.
    for (const viewer of [submitter, listener]) {
      const rows = (viewer.states.get(SID)?.messages ?? []).filter(message => message.correction === true)

      expect(rows).toHaveLength(1)
      expect(rows[0]?.correctionId).toBe('c-1')
    }
  })

  it('does not duplicate the correction when a window resumes between acceptance and start', async () => {
    const { both, listener } = mountTwoViewers()

    both({ payload: {}, session_id: SID, type: 'message.start' })
    both({ payload: { text: STREAMED }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    act(() => listener.dispatch(correctionFrame()))

    // The attach snapshot the resume read lists the same correction: it was accepted between the
    // attach watermark and the journal read. The projection must recognise the row already shown.
    const inflight: SessionResumeResult['inflight'] = {
      assistant: STREAMED,
      correction_ids: ['c-1'],
      correction_offsets: [STREAMED.length],
      corrections: [CORRECTION],
      streaming: true,
      user: PROMPT
    }

    act(() => {
      listener.update(SID, state => ({
        ...state,
        messages: reconcileAuthoritativeMessages(
          [{ content: PROMPT, id: 1, role: 'user', timestamp: STARTED_AT }],
          state.messages,
          { inflight, queued: null, session_id: SID }
        )
      }))
    })

    // The ring then replays the acceptance once more, and the turn keeps streaming below it.
    act(() => listener.dispatch(correctionFrame({ replayed: true })))
    act(() => listener.dispatch({ payload: { text: AFTER }, session_id: SID, type: 'message.delta' }))
    await flushDeltas()

    const rows = (listener.states.get(SID)?.messages ?? []).filter(message => message.correction === true)

    expect(rows).toHaveLength(1)
    expect(rows[0]?.correctionId).toBe('c-1')
    expect(occurrences(screenText('listener'), CORRECTION)).toBe(1)
    expect(occurrences(screenText('listener'), PROMPT)).toBe(1)
  })

  it('keeps one row when a reconnect replays the acceptance mid-stream', async () => {
    const { both } = mountTwoViewers()

    both({ payload: {}, session_id: SID, type: 'message.start' })
    both({ payload: { text: STREAMED }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    both(correctionFrame())
    // The socket drops and the ring replay delivers the same acceptance to both windows.
    both(correctionFrame({ replayed: true }))
    both({ payload: { text: AFTER }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    for (const label of ['submitter', 'listener']) {
      const text = screenText(label)

      expect(occurrences(text, CORRECTION), label).toBe(1)
      // Order survives the reconnect: the correction is above the output that followed it.
      expect(text.indexOf(CORRECTION), label).toBeLessThan(text.indexOf(AFTER))
    }
  })

  it.each(['interrupt', 'queue', 'steer', null] as const)(
    'control: real ChatBar empty busy queued Enter emits one steer RPC (busyInputMode=%s)',
    async mode => {
      const connection = {
        connectionId: 'two-viewer-connection',
        mode: 'remote',
        wsUrl: 'wss://keys.example/api/ws'
      } as HermesConnection
      $connection.set(connection)
      $busyInputConfig.set(
        mode === null
          ? null
          : { connection, mode, owner: JSON.stringify([connection.connectionId, 'default']) }
      )
      const { submitter } = mountTwoViewers()

      act(() => {
        enqueueQueuedPrompt(SID, { attachments: [], text: CORRECTION })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })

      const editor = submitter.editor
      expect(editor).toBeDefined()
      await act(async () => {
        fireEvent.keyDown(editor!, { key: 'Enter', ctrlKey: true })
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect({
        redirect: submitter.requests.filter(request => request.method === 'session.redirect').length,
        steer: submitter.requests.filter(request => request.method === 'session.steer').length
      }).toEqual({ redirect: 0, steer: 1 })
      expect(getQueuedPrompts(SID)).toEqual([])
    }
  )

  it('control: real ChatBar explicit steer emits one RPC and renders one correction row', async () => {
    const { both, submitter } = mountTwoViewers()
    both({ payload: {}, session_id: SID, type: 'message.start' })
    both({ payload: { text: STREAMED }, session_id: SID, type: 'message.delta' })
    await flushDeltas()

    const editor = submitter.editor
    expect(editor).toBeDefined()
    await act(async () => {
      editor!.textContent = CORRECTION
      fireEvent.input(editor!)
      await vi.advanceTimersByTimeAsync(50)
    })
    await act(async () => {
      fireEvent.keyDown(editor!, { key: 'Enter', ctrlKey: true })
      await Promise.resolve()
    })
    both(correctionFrame({ verb: 'steer' }))

    expect(submitter.requests.filter(request => request.method === 'session.steer')).toHaveLength(1)
    expect(submitter.requests.filter(request => request.method === 'session.redirect')).toHaveLength(0)
    const rows = (submitter.states.get(SID)?.messages ?? []).filter(message => message.correction === true)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.correctionId).toBe('c-1')
    expect(occurrences(screenText('submitter'), CORRECTION)).toBe(1)
  })
})
