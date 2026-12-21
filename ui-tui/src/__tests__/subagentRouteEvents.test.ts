import { beforeEach, expect, it, vi } from 'vitest'

import { createGatewayEventHandler } from '../app/createGatewayEventHandler.js'
import { turnController } from '../app/turnController.js'
import { getTurnState, resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'

const ref = <T>(current: T) => ({ current })

const buildCtx = () =>
  ({
    composer: {
      dequeue: () => undefined,
      queueEditRef: ref<null | number>(null),
      sendQueued: vi.fn(),
      setInput: vi.fn()
    },
    gateway: {
      gw: { request: vi.fn(async () => null) },
      rpc: vi.fn(async () => null)
    },
    session: {
      STARTUP_RESUME_ID: '',
      colsRef: ref(80),
      newSession: vi.fn(),
      resetSession: vi.fn(),
      resumeById: vi.fn(),
      setCatalog: vi.fn()
    },
    submission: { submitRef: { current: vi.fn() } },
    system: { bellOnComplete: false, sys: vi.fn() },
    transcript: {
      appendMessage: vi.fn(),
      panel: vi.fn(),
      setHistoryItems: vi.fn()
    },
    voice: {
      setProcessing: vi.fn(),
      setRecording: vi.fn(),
      setVoiceEnabled: vi.fn()
    }
  }) as any

beforeEach(() => {
  resetTurnState()
  resetUiState()
  turnController.fullReset()
  patchUiState({ showReasoning: true })
})

it('maps resolved route identity through the real subagent event consumer', () => {
  const onEvent = createGatewayEventHandler(buildCtx())
  const emit = (type: string, payload: any) => onEvent({ type, payload, session_id: 'owner' } as any)

  emit('subagent.start', {
    goal: 'route child',
    subagent_id: 'sa-route',
    task_index: 0,
    model: 'requested-model',
    route: { provider: 'provider-a', model: 'model-a', reasoning_effort: 'low' }
  })
  emit('subagent.complete', {
    goal: 'route child',
    subagent_id: 'sa-route',
    task_index: 0,
    status: 'completed',
    model: 'requested-final',
    route: { provider: 'provider-b', model: 'model-b', reasoning_effort: 'high' }
  })
  emit('subagent.start', {
    goal: 'unknown child',
    subagent_id: 'sa-unknown',
    task_index: 1,
    model: 'requested-unknown',
    route: { model: null, provider: null, reasoning_effort: null }
  })

  expect(getTurnState().subagents.find(s => s.id === 'sa-route')).toMatchObject({
    model: 'model-b',
    provider: 'provider-b',
    reasoningEffort: 'high'
  })
  expect(getTurnState().subagents.find(s => s.id === 'sa-unknown')).toMatchObject({
    model: undefined,
    provider: undefined,
    reasoningEffort: undefined
  })
})
