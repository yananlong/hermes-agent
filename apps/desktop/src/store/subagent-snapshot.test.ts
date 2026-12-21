import { afterEach, expect, it } from 'vitest'

import {
  $subagentsBySession,
  pruneFinishedSessionSubagents,
  reconcileSubagentSnapshot,
  upsertSubagent
} from './subagents'

afterEach(() => $subagentsBySession.set({}))
it('hydrates last tool activity without claiming it is active and preserves stream history on refresh', () => {
  const child = {
    subagent_id: 'worker',
    goal: 'Actual worker',
    status: 'running',
    started_at: 1001,
    last_tool: 'read_file'
  }

  reconcileSubagentSnapshot('owner', [child])
  const first = $subagentsBySession.get().owner
  expect(first[0].stream).toMatchObject([{ kind: 'tool', text: 'Read File' }])
  expect(first[0].currentTool).toBeUndefined()
  expect(first[0].startedAt).toBe(child.started_at * 1000)
  reconcileSubagentSnapshot('owner', [child])
  expect($subagentsBySession.get().owner).toBe(first)
  upsertSubagent('other', { subagent_id: 'worker', goal: 'Other owner' })
  const other = $subagentsBySession.get().other
  upsertSubagent('owner', { subagent_id: 'worker', text: 'New progress' }, false, 'subagent.progress')
  const stream = $subagentsBySession.get().owner[0].stream
  reconcileSubagentSnapshot('owner', [child])
  expect($subagentsBySession.get().owner[0].stream).toBe(stream)
  reconcileSubagentSnapshot('owner', [])
  expect($subagentsBySession.get().owner).toEqual([])
  expect($subagentsBySession.get().other).toBe(other)
})

it('hydrates resolved route identity from stored rows', () => {
  const stored = {
    child_session_id: 'child-tip',
    delegation_id: 'd-stored',
    ended_at: 1_700_000_120,
    goal: 'Finished routed work',
    model: 'requested-model',
    route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' },
    started_at: 1_700_000_000,
    status: 'completed',
    subagent_id: 'worker-routed'
  }

  reconcileSubagentSnapshot('owner', [], [], [stored])
  expect($subagentsBySession.get().owner[0]).toMatchObject({
    model: 'resolved-model',
    provider: 'openai-codex',
    reasoningEffort: 'high',
    sessionId: 'child-tip',
    status: 'completed'
  })
})

// The live roster forgets a child the moment it ends, and a renderer reload empties it outright:
// the `stored` rows of the same answer are all a reopened chat still knows. They have to land
// terminal AND carry the child's own session id — the handle its panel reads the transcript with.
it('lands stored children as terminal openable rows and never over a live row', () => {
  const stored = {
    child_session_id: 'child-tip',
    delegation_id: 'd-stored',
    ended_at: 1_700_000_120,
    goal: 'Finished work',
    parent_id: null,
    started_at: 1_700_000_000,
    status: 'completed',
    subagent_id: 'worker-done'
  }

  reconcileSubagentSnapshot('owner', [], [], [stored])
  const landed = $subagentsBySession.get().owner
  expect(landed).toMatchObject([
    {
      goal: 'Finished work',
      id: 'worker-done',
      sessionId: 'child-tip',
      startedAt: 1_700_000_000_000,
      status: 'completed',
      updatedAt: 1_700_000_120_000
    }
  ])
  // A stored row is an outcome, not activity.
  expect(landed[0].stream).toEqual([])

  // Repeated polls keep the same frame.
  const first = $subagentsBySession.get().owner
  reconcileSubagentSnapshot('owner', [], [], [stored])
  expect($subagentsBySession.get().owner).toBe(first)

  // The roster still naming the child means the child is live: its row is the richer one and wins.
  upsertSubagent('live', {
    child_session_id: 'child-live',
    goal: 'Finished work',
    status: 'running',
    subagent_id: 'worker-done'
  })
  reconcileSubagentSnapshot(
    'live',
    [{ goal: 'Finished work', status: 'running', subagent_id: 'worker-done' }],
    [],
    [stored]
  )
  expect($subagentsBySession.get().live).toMatchObject([{ sessionId: 'child-live', status: 'running' }])

  // A turn that pruned the row retired it: the durable copy cannot resurrect it.
  pruneFinishedSessionSubagents('owner')
  reconcileSubagentSnapshot('owner', [], [], [stored])
  expect($subagentsBySession.get().owner).toEqual([])
})

it('enriches terminal identity from a roster row without changing terminal status', () => {
  upsertSubagent(
    'owner',
    {
      goal: 'Finished routed work',
      model: 'requested-model',
      status: 'completed',
      subagent_id: 'worker-terminal-roster'
    },
    true,
    'subagent.complete'
  )

  reconcileSubagentSnapshot('owner', [
    {
      goal: 'Finished routed work',
      model: 'requested-model',
      route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' },
      status: 'running',
      subagent_id: 'worker-terminal-roster'
    }
  ])

  expect($subagentsBySession.get().owner[0]).toMatchObject({
    model: 'resolved-model',
    provider: 'openai-codex',
    reasoningEffort: 'high',
    status: 'completed'
  })
})

it('enriches an existing terminal row from a later stored route without resurrecting retired work', () => {
  upsertSubagent(
    'owner',
    {
      child_session_id: 'child-tip',
      goal: 'Finished routed work',
      model: 'requested-model',
      status: 'completed',
      subagent_id: 'worker-terminal'
    },
    true,
    'subagent.complete'
  )

  const stored = {
    child_session_id: 'child-tip',
    ended_at: 1_700_000_120,
    goal: 'Finished routed work',
    model: 'requested-model',
    route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' },
    started_at: 1_700_000_000,
    status: 'completed',
    subagent_id: 'worker-terminal'
  }
  reconcileSubagentSnapshot('owner', [], [], [stored])

  const enriched = $subagentsBySession.get().owner
  expect(enriched).toHaveLength(1)
  expect(enriched[0]).toMatchObject({
    model: 'resolved-model',
    provider: 'openai-codex',
    reasoningEffort: 'high',
    sessionId: 'child-tip',
    status: 'completed'
  })

  reconcileSubagentSnapshot('owner', [], [], [stored])
  expect($subagentsBySession.get().owner).toBe(enriched)

  pruneFinishedSessionSubagents('owner')
  reconcileSubagentSnapshot('owner', [], [], [stored])
  expect($subagentsBySession.get().owner).toEqual([])
})
