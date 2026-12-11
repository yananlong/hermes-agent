import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  $childChats,
  applyChildToolStart,
  getChildChat,
  registerChildChat,
  releaseAllChildChats
} from '../app/childChatStore.js'
import { createGatewayEventHandler } from '../app/createGatewayEventHandler.js'
import { turnController } from '../app/turnController.js'
import { getTurnState, resetTurnState } from '../app/turnStore.js'
import { resetUiState } from '../app/uiStore.js'
import type { Msg } from '../types.js'

const ref = <T>(current: T) => ({ current })

const buildCtx = (appended: Msg[]) =>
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
    submission: {
      submitRef: { current: vi.fn() }
    },
    system: {
      bellOnComplete: false,
      sys: vi.fn()
    },
    transcript: {
      appendMessage: (msg: Msg) => appended.push(msg),
      panel: vi.fn(),
      setHistoryItems: vi.fn()
    },
    voice: {
      setProcessing: vi.fn(),
      setRecording: vi.fn(),
      setVoiceEnabled: vi.fn()
    }
  }) as any

describe('child chat live event routing', () => {
  let onEvent: (ev: any) => void

  beforeEach(() => {
    releaseAllChildChats()
    resetUiState()
    resetTurnState()
    turnController.fullReset()
    onEvent = createGatewayEventHandler(buildCtx([]))
  })

  it('routes reasoning deltas verbatim, keyed by the child id', () => {
    registerChildChat('sa-r')
    registerChildChat('sa-other')

    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-r', task_index: 0 },
      type: 'subagent.start'
    })
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-r', task_index: 0, text: '  line one\n' },
      type: 'subagent.reasoning'
    })
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-other', task_index: 1, text: 'other child' },
      type: 'subagent.reasoning'
    })

    expect(getChildChat('sa-r')!.liveReasoning).toBe('  line one\n')
    expect(getChildChat('sa-other')!.liveReasoning).toBe('other child')
    // The roster lane keeps its own bounded copy (8 Ki UTF-16 cap).
    const roster = getTurnState().subagents.find(s => s.id === 'sa-r')
    expect(roster?.reasoning).toBe('  line one\n')
  })

  it('ignores reasoning deltas for children without an open chat', () => {
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-none', task_index: 0, text: 'thinking' },
      type: 'subagent.reasoning'
    })

    expect($childChats.get()).toEqual({})
  })

  it('pairs tool start and completion frames by call id in the open chat', () => {
    registerChildChat('sa-t')

    onEvent({
      payload: {
        goal: 'g',
        subagent_id: 'sa-t',
        task_index: 0,
        text: 'listing files',
        tool_args: { path: '.' },
        tool_call_id: 'call-7',
        tool_name: 'terminal',
        tool_preview: 'ls'
      },
      type: 'subagent.tool'
    })
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-t', task_index: 0, tool_call_id: 'call-7', tool_name: 'terminal' },
      type: 'subagent.tool.completed'
    })

    const state = getChildChat('sa-t')!
    expect(state.liveTools).toEqual([
      expect.objectContaining({ args: { path: '.' }, callId: 'call-7', done: true, name: 'terminal', preview: 'ls' })
    ])
  })

  it('routes the undeclared subagent.text reply deltas structurally', () => {
    registerChildChat('sa-x')

    // Current gateways emit `subagent.text` although the generated contract has
    // not declared it: the handler reads it before the typed switch.
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-x', task_index: 0, text: 'partial reply ' },
      type: 'subagent.text'
    })
    onEvent({
      payload: { goal: 'g', subagent_id: 'sa-x', task_index: 0, text: 'continued' },
      type: 'subagent.text'
    })

    expect(getChildChat('sa-x')!.liveText).toBe('partial reply continued')
  })

  it('marks the chat settled when a terminal complete arrives, keeping non-terminal frames live', () => {
    registerChildChat('sa-c')

    onEvent({
      payload: { goal: 'g', status: 'completed', subagent_id: 'sa-c', task_index: 0 },
      type: 'subagent.complete'
    })
    expect(getChildChat('sa-c')!.running).toBe(false)

    registerChildChat('sa-d')
    onEvent({
      payload: { goal: 'g', status: 'running', subagent_id: 'sa-d', task_index: 0 },
      type: 'subagent.complete'
    })
    expect(getChildChat('sa-d')!.running).toBe(null)
  })

  it('keeps reasoning separate from the activity preview in the roster row', () => {
    onEvent({ payload: { goal: 'child one', subagent_id: 'child-one', task_index: 0 }, type: 'subagent.start' })
    onEvent({ payload: { goal: 'child two', subagent_id: 'child-two', task_index: 1 }, type: 'subagent.start' })
    onEvent({ payload: { subagent_id: 'child-one', task_index: 0, text: '  first line\n' }, type: 'subagent.reasoning' })
    onEvent({ payload: { subagent_id: 'child-one', task_index: 0, text: '  reply preview  ' }, type: 'subagent.thinking' })
    onEvent({ payload: { subagent_id: 'child-two', task_index: 1, text: 'other child' }, type: 'subagent.reasoning' })
    onEvent({ payload: { subagent_id: 'child-one', task_index: 0, text: '\tsecond line  ' }, type: 'subagent.reasoning' })

    const first = getTurnState().subagents.find(s => s.id === 'child-one')
    const second = getTurnState().subagents.find(s => s.id === 'child-two')
    expect(first?.reasoning).toBe('  first line\n\tsecond line  ')
    expect(first?.thinking).toEqual(['reply preview'])
    expect(second?.reasoning).toBe('other child')
  })

  it('bounds child reasoning and marks the omitted prefix', () => {
    onEvent({ payload: { goal: 'long child', subagent_id: 'long-child', task_index: 0 }, type: 'subagent.start' })
    onEvent({ payload: { subagent_id: 'long-child', task_index: 0, text: 'a'.repeat(8190) }, type: 'subagent.reasoning' })
    onEvent({ payload: { subagent_id: 'long-child', task_index: 0, text: '\n tail' }, type: 'subagent.reasoning' })

    const child = getTurnState().subagents.find(s => s.id === 'long-child')
    expect(child?.reasoning).toHaveLength(8 * 1024)
    expect(child?.reasoning?.endsWith('\n tail')).toBe(true)
    expect(child?.reasoningTruncated).toBe(true)
  })

  it('keeps every nesting level its own id, parent and title — and its own live chat', () => {
    registerChildChat('sa-child')
    registerChildChat('sa-grand')

    const emit = (type: string, payload: Record<string, unknown>) => onEvent({ payload, type })

    emit('subagent.start', { depth: 0, goal: 'child task', parent_id: null, subagent_id: 'sa-child', task_index: 0 })
    emit('subagent.start', {
      depth: 1,
      goal: 'grandchild task',
      parent_id: 'sa-child',
      subagent_id: 'sa-grand',
      task_index: 0
    })
    emit('subagent.reasoning', { subagent_id: 'sa-grand', text: 'grand thought' })
    emit('subagent.reasoning', { subagent_id: 'sa-child', text: 'child thought' })
    emit('subagent.tool', {
      subagent_id: 'sa-grand',
      tool_args: { command: 'ls' },
      tool_call_id: 'gc-1',
      tool_name: 'terminal',
      tool_preview: 'ls'
    })
    emit('subagent.text', { subagent_id: 'sa-grand', text: 'grand reply' })

    const rows = getTurnState().subagents
    const child = rows.find(row => row.id === 'sa-child')
    const grand = rows.find(row => row.id === 'sa-grand')

    // Each level keeps its own identity, parent and goal — the grandchild is never
    // folded into the middle child.
    expect(child).toMatchObject({ depth: 0, goal: 'child task', parentId: null })
    expect(grand).toMatchObject({ depth: 1, goal: 'grandchild task', parentId: 'sa-child' })
    expect(child?.reasoning).toBe('child thought')
    expect(grand?.reasoning).toBe('grand thought')

    // …and each open chat holds only its own child's frames.
    expect(getChildChat('sa-child')!.liveReasoning).toBe('child thought')
    expect(getChildChat('sa-child')!.liveText).toBe('')
    expect(getChildChat('sa-child')!.liveTools).toEqual([])
    expect(getChildChat('sa-grand')!.liveReasoning).toBe('grand thought')
    expect(getChildChat('sa-grand')!.liveText).toBe('grand reply')
    expect(getChildChat('sa-grand')!.liveTools).toMatchObject([{ callId: 'gc-1', name: 'terminal' }])
  })

  it('does not let a live tool start leak into another child via duplicate frames', () => {
    registerChildChat('sa-a')
    registerChildChat('sa-b')

    applyChildToolStart('sa-a', { subagent_id: 'sa-a', tool_call_id: 'c1', tool_name: 'read' })
    applyChildToolStart('sa-a', { subagent_id: 'sa-a', tool_call_id: 'c1', tool_name: 'read' })
    applyChildToolStart('sa-b', { subagent_id: 'sa-b', tool_call_id: 'c2', tool_name: 'read' })

    expect(getChildChat('sa-a')!.liveTools).toHaveLength(1)
    expect(getChildChat('sa-b')!.liveTools).toHaveLength(1)
    expect(getChildChat('sa-a')!.liveTools[0]!.callId).toBe('c1')
    expect(getChildChat('sa-b')!.liveTools[0]!.callId).toBe('c2')
  })
})
