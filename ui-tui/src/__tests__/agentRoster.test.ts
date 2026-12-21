import { expect, it } from 'vitest'

import { $agentSnapshot, applyAgentSnapshot, mergeAgentRoster } from '../app/agentRoster.js'
import { shouldPassThroughToGlobalHandler } from '../components/textInput.js'
import type { SubagentProgress } from '../types.js'

it('never rolls event progress back when an older live snapshot arrives', () => {
  const event: SubagentProgress = {
    id: 'child',
    goal: 'inspect',
    depth: 0,
    index: 0,
    parentId: null,
    notes: [],
    thinking: [],
    tools: ['read_file'],
    taskCount: 1,
    status: 'running',
    toolCount: 5
  }

  const stale = {
    subagents: [{ subagent_id: event.id, status: 'queued', tool_count: 1 }],
    delegations: []
  }

  for (const status of ['running', 'completed', 'error', 'interrupted'] as const) {
    const latest = { ...event, status }
    const [row] = mergeAgentRoster([latest], stale)
    expect(row?.status).toBe(latest.status)
    expect(row?.toolCount).toBe(latest.toolCount)
  }
})

it('lets the agents shortcut leave the composer without stealing redo', () => {
  const key = { ctrl: true, shift: false, meta: false } as Parameters<typeof shouldPassThroughToGlobalHandler>[1]
  expect(shouldPassThroughToGlobalHandler('t', key)).toBe(true)
  expect(shouldPassThroughToGlobalHandler('y', key)).toBe(false)
})

it('lists stored children when the live registry is empty after a restart', () => {
  const data = {
    subagents: [],
    stored: [
      {
        subagent_id: 'sa-1',
        child_session_id: 'kid-1',
        parent_id: null,
        depth: 0,
        goal: 'audit the live log',
        delegation_id: 'del-1',
        model: 'glm-5.3',
        started_at: 100.5,
        ended_at: 160.25,
        status: 'completed'
      },
      {
        subagent_id: 'sa-2',
        child_session_id: 'kid-2',
        parent_id: 'sa-1',
        depth: 1,
        goal: null,
        status: 'failed'
      }
    ],
    delegations: []
  }

  const rows = mergeAgentRoster([], data)
  expect(rows.map(r => r.id)).toEqual(['sa-1', 'sa-2'])
  expect(rows[0]).toMatchObject({
    depth: 0,
    delegationId: 'del-1',
    durationSeconds: 59.75,
    goal: 'audit the live log',
    model: 'glm-5.3',
    parentId: null,
    startedAt: 100_500,
    status: 'completed'
  })
  // A stored row without a goal still gets a chat-openable label; nesting is kept.
  expect(rows[1]).toMatchObject({ depth: 1, goal: 'subagent', parentId: 'sa-1', status: 'failed' })
})

it('keeps the live or event row when a stored row repeats its id', () => {
  const event: SubagentProgress = {
    id: 'child',
    goal: 'inspect',
    depth: 0,
    index: 0,
    parentId: null,
    notes: [],
    thinking: [],
    tools: ['read_file'],
    taskCount: 1,
    status: 'completed',
    summary: 'done',
    toolCount: 5
  }
  const data = {
    subagents: [{ subagent_id: 'live-child', status: 'running', tool_count: 2 }],
    stored: [
      { subagent_id: event.id, goal: 'stored view', status: 'completed' },
      { subagent_id: 'live-child', goal: 'stored view', status: 'completed' }
    ],
    delegations: []
  }

  const rows = mergeAgentRoster([event], data)
  const byId = new Map(rows.map(r => [r.id, r]))
  // The event row (summary, tools) and the live row (running) both win over stored.
  expect(byId.get('child')).toMatchObject({ summary: 'done', toolCount: 5 })
  expect(byId.get('live-child')?.status).toBe('running')
})

it('reads an unknown stored status as completed', () => {
  const data = {
    subagents: [],
    stored: [
      { subagent_id: 'sa-x', status: 'weird-future-status' },
      { subagent_id: 'sa-y', status: null }
    ],
    delegations: []
  }

  expect(mergeAgentRoster([], data).map(r => r.status)).toEqual(['completed', 'completed'])
})

it('merges one row per actual child and does not notify unchanged snapshots', () => {
  const data = {
    subagents: [{ subagent_id: 'child', delegation_id: 'batch', goal: 'inspect', started_at: 1 }],
    delegations: [{ delegation_id: 'batch-1', status: 'running', subagent_ids: [] }]
  }

  applyAgentSnapshot('session', data)
  const previous = $agentSnapshot.get()
  applyAgentSnapshot('session', structuredClone(data))
  expect($agentSnapshot.get()).toBe(previous)
  expect(mergeAgentRoster([], data).map(s => s.id)).toEqual(['child'])
  applyAgentSnapshot('next')
  expect($agentSnapshot.get().data.subagents).toEqual([])
})

it('uses resolved route identity for live and stored rows and keeps null route fields unknown', () => {
  const data: any = {
    subagents: [
      {
        subagent_id: 'live-route',
        goal: 'live route',
        model: 'requested-model',
        route: { provider: 'provider-b', model: 'resolved-model', reasoning_effort: 'high' }
      }
    ],
    stored: [
      {
        subagent_id: 'stored-route',
        goal: 'stored route',
        model: 'requested-stored',
        route: { provider: 'provider-stored', model: 'resolved-stored', reasoning_effort: 'medium' }
      },
      {
        subagent_id: 'unknown-route',
        goal: 'unknown route',
        model: 'requested-unknown',
        route: { model: null, provider: null, reasoning_effort: null }
      }
    ],
    delegations: []
  }

  const rows = mergeAgentRoster([], data)
  const byId = new Map(rows.map(row => [row.id, row]))

  expect(byId.get('live-route')).toMatchObject({
    model: 'resolved-model',
    provider: 'provider-b',
    reasoningEffort: 'high'
  })
  expect(byId.get('stored-route')).toMatchObject({
    model: 'resolved-stored',
    provider: 'provider-stored',
    reasoningEffort: 'medium'
  })
  expect(byId.get('unknown-route')).toMatchObject({
    model: undefined,
    provider: undefined,
    reasoningEffort: undefined
  })
})
