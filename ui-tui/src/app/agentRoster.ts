import type { SubagentListResponse } from '@hermes/shared/gateway-types'
import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useMemo } from 'react'

import { mergeSubagentRoute, resolveSubagentRoute } from '../lib/subagentRoute.js'
import type { SubagentProgress } from '../types.js'

import { useTurnSelector } from './turnStore.js'
import { $uiState } from './uiStore.js'

// Session-local presentation only; never persisted to config.
export const $agentDockCollapsed = atom(false)

const EMPTY: SubagentListResponse = { subagents: [], delegations: [] }
export const $agentSnapshot = atom<{ sid: string | null; data: SubagentListResponse }>({ sid: null, data: EMPTY })

export function applyAgentSnapshot(sid: string | null, data: SubagentListResponse = EMPTY) {
  const previous = $agentSnapshot.get()

  if (previous.sid !== sid || JSON.stringify(previous.data) !== JSON.stringify(data)) {
    $agentSnapshot.set({ sid, data })
  }
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'error',
  'failed',
  'interrupted',
  'queued',
  'running',
  'timeout'
])

/** A stored row's wire status into the roster vocabulary; an unknown or missing
 * value still names a child that stopped, so it reads `completed`. */
const storedStatus = (raw: string | null | undefined): SubagentProgress['status'] =>
  typeof raw === 'string' && KNOWN_STATUSES.has(raw) ? (raw as SubagentProgress['status']) : 'completed'

/** One `subagent.list` `stored` row as a roster row: identity, nesting, label, model
 * and the root-to-tip duration the durable markers give it. */
const storedRow = (s: NonNullable<SubagentListResponse['stored']>[number], index: number): SubagentProgress => {
  const started = typeof s.started_at === 'number' ? s.started_at : undefined
  const ended = typeof s.ended_at === 'number' ? s.ended_at : undefined
  const identity = resolveSubagentRoute(s)

  return {
    depth: s.depth ?? 0,
    delegationId: s.delegation_id ?? undefined,
    durationSeconds: started != null && ended != null ? Math.max(0, ended - started) : undefined,
    goal: s.goal || 'subagent',
    id: s.subagent_id,
    index,
    model: identity.model,
    provider: identity.provider,
    reasoningEffort: identity.reasoningEffort,
    route: identity.route,
    routeAuthoritative: identity.authoritative || undefined,
    sessionId: s.child_session_id ?? undefined,
    notes: [],
    parentId: s.parent_id ?? null,
    startedAt: started != null ? started * 1000 : undefined,
    status: storedStatus(s.status),
    summary: undefined,
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: []
  }
}

/** Merge the durable `stored` rows beside the live ones; a child the live roster or the
 * turn events already name keeps that richer row and is never repeated. */
const mergeStoredRows = (
  merged: Map<string, SubagentProgress>,
  stored: SubagentListResponse['stored']
): void => {
  for (const [index, s] of stored?.entries() ?? []) {
    if (!merged.has(s.subagent_id)) {
      merged.set(s.subagent_id, storedRow(s, index))
    }
  }
}

export function mergeAgentRoster(events: SubagentProgress[], data: SubagentListResponse): SubagentProgress[] {
  const merged = new Map(events.map(s => [s.id, s]))

  for (const [index, s] of data.subagents.entries()) {
    const previous = merged.get(s.subagent_id)
    const identity = mergeSubagentRoute(previous, s)
    merged.set(s.subagent_id, {
      depth: s.depth ?? 0,
      index,
      parentId: s.parent_id ?? null,
      notes: [],
      thinking: [],
      taskCount: 1,
      ...previous,
      id: s.subagent_id,
      goal: s.goal || previous?.goal || 'Starting agent',
      delegationId: s.delegation_id ?? previous?.delegationId,
      model: identity.model,
      provider: identity.provider,
      reasoningEffort: identity.reasoningEffort,
      route: identity.route,
      routeAuthoritative: identity.authoritative || undefined,
      sessionId: s.child_session_id ?? previous?.sessionId,
      startedAt: s.started_at != null ? s.started_at * 1000 : previous?.startedAt,
      // Snapshot replies may predate progress/completion events already rendered.
      status: previous && previous.status !== 'queued' ? previous.status : s.status === 'queued' ? 'queued' : 'running',
      toolCount: Math.max(s.tool_count ?? 0, previous?.toolCount ?? 0),
      tools: previous?.tools.length ? previous.tools : s.last_tool ? [s.last_tool] : []
    })
  }

  // Stored rows: the durable roster of children this conversation already ran
  // (gateway/subagent_stored_roster.py). After a restart or renderer reload the
  // live registry and the in-process turn events are empty, so these rows are
  // the only way a reopened parent can still find and reopen a finished child
  // — Enter opens the same authorized `session.transcript(subagent_id)` chat.
  mergeStoredRows(merged, data.stored)

  // Async records are completion units, not agents. Independent completions can
  // give them different IDs from the actual children; never invent extra rows.

  return [...merged.values()]
}

export function useAgentRoster() {
  const events = useTurnSelector(s => s.subagents)
  const snapshot = useStore($agentSnapshot)
  const { sid } = useStore($uiState)

  return useMemo(() => mergeAgentRoster(events, snapshot.sid === sid ? snapshot.data : EMPTY), [events, snapshot, sid])
}
