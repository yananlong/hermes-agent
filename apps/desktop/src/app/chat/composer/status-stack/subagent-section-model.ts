import {
  type DelegateRow,
  delegateRowFromSubagent,
  mergeDelegateRowIdentity
} from '@/components/assistant-ui/tool/delegate-model'
import type { SubagentPopoverTask } from '@/store/session-subagent-summary'
import type { SubagentProgress } from '@/store/subagents'

export interface SeedRowModel {
  goal: string
  id: string
  sourceId?: string
  startedAt: number
  status: 'queued' | 'running'
}

export interface HydratedSeedRow {
  delegate: DelegateRow
  display: SeedRowModel
}

/** Display-only placeholders used by the default card while no runtime slice is bound. */
export function seedRowModels(
  sessionId: null | string,
  seedCount: number,
  seedTasks: readonly SubagentPopoverTask[]
): SeedRowModel[] {
  const models: SeedRowModel[] = seedTasks.slice(0, seedCount).map(task => ({
    goal: task.goal,
    id: `roster-subagent:${task.id}`,
    sourceId: task.id,
    startedAt: task.startedAt,
    status: task.status === 'queued' ? 'queued' : 'running'
  }))

  for (let index = models.length; index < seedCount; index += 1) {
    models.push({
      goal: '',
      id: `roster-subagent:${sessionId ?? 'stored'}:${index}`,
      startedAt: 0,
      status: 'running'
    })
  }

  return models
}

/**
 * A durable task is only a real side-panel child when it carries the child's
 * own session id. Without that identity, adding a placeholder would create an
 * unopenable row and inflate the roster count.
 */
export function hydratedSeedRows(seedCount: number, seedTasks: readonly SubagentPopoverTask[]): HydratedSeedRow[] {
  return seedTasks.slice(0, seedCount).flatMap(task => {
    if (!task.sessionId) {
      return []
    }

    return [
      {
        delegate: {
          activity: [],
          delegationId: task.delegationId,
          goal: task.goal,
          id: task.id,
          model: task.model,
          provider: task.provider,
          reasoningEffort: task.reasoningEffort,
          routeAuthoritative: task.routeAuthoritative,
          sessionId: task.sessionId,
          status: task.status,
          subagentId: task.id
        },
        display: {
          goal: task.goal,
          id: `roster-subagent:${task.id}`,
          startedAt: task.startedAt,
          status: task.status === 'queued' ? ('queued' as const) : ('running' as const)
        }
      }
    ]
  })
}

export interface SubagentSectionProjection {
  canOpenPanel: boolean
  count: number
  delegateOnlyRows: DelegateRow[]
  hasLive: boolean
  live: SubagentProgress[]
  panelRows: DelegateRow[]
  rosterSeeds: SeedRowModel[]
  singleNativeTarget: DelegateRow | undefined
}

/** Build the render/open projection without adding branches to the React component. */
export function buildSubagentSectionProjection({
  delegateRows,
  items,
  seedCount,
  seedTasks,
  sessionId,
  showRoster
}: {
  delegateRows: readonly DelegateRow[]
  items: readonly SubagentProgress[]
  seedCount: number
  seedTasks: readonly SubagentPopoverTask[]
  sessionId: null | string
  showRoster: boolean
}): SubagentSectionProjection {
  const live = items.filter(item => item.status === 'running' || item.status === 'queued')
  const seeds = !showRoster && live.length === 0 && seedCount > 0 ? seedRowModels(sessionId, seedCount, seedTasks) : []
  const hydratedSeeds = hydratedSeedRows(seedCount, seedTasks)
  const mergePanelRows = (existing: DelegateRow, incoming: DelegateRow, preserveStatus = false): DelegateRow => {
    const identity = mergeDelegateRowIdentity(existing, incoming)

    return {
      ...existing,
      ...incoming,
      ...identity,
      activity: incoming.activity.length > 0 ? incoming.activity : existing.activity,
      delegationId: incoming.delegationId ?? existing.delegationId,
      durationSeconds: incoming.durationSeconds ?? existing.durationSeconds,
      goal: incoming.goal || existing.goal,
      sessionId: incoming.sessionId ?? existing.sessionId,
      status: preserveStatus ? existing.status : incoming.status
    }
  }

  const panelRows: DelegateRow[] = [...delegateRows]
  for (const item of items) {
    const incoming = delegateRowFromSubagent(item, item.id, item.goal)
    const index = panelRows.findIndex(row => row.id === item.id)

    if (index < 0) {
      panelRows.push(incoming)
    } else {
      panelRows[index] = mergePanelRows(panelRows[index]!, incoming)
    }
  }

  const nativeIds = new Set(items.map(item => item.id))
  const delegateOnlyRows = panelRows.filter(row => !nativeIds.has(row.id))
  const represented = new Set(panelRows.map(row => row.id))
  const existingPanelIds = new Set(represented)
  const mergedSeedIds = new Set<string>()
  const availableHydratedSeeds: HydratedSeedRow[] = []

  for (const seed of hydratedSeeds) {
    const id = seed.delegate.id

    if (represented.has(id)) {
      // A seed for an existing row enriches that row once. Later duplicate seeds,
      // and seeds repeated after a distinct seed was added, stay filtered out.
      if (existingPanelIds.has(id) && !mergedSeedIds.has(id)) {
        const index = panelRows.findIndex(row => row.id === id)

        if (index >= 0) {
          panelRows[index] = mergePanelRows(panelRows[index]!, seed.delegate, true)
          mergedSeedIds.add(id)
        }
      }
      continue
    }

    represented.add(id)
    availableHydratedSeeds.push(seed)
    panelRows.push(seed.delegate)
  }
  const seenSeeds = new Set(existingPanelIds)
  const rosterSeeds =
    showRoster || live.length > 0
      ? availableHydratedSeeds.map(seed => seed.display)
      : seeds.filter(seed => {
          if (seed.sourceId && seenSeeds.has(seed.sourceId)) {
            return false
          }
          if (seed.sourceId) {
            seenSeeds.add(seed.sourceId)
          }
          return true
        })
  const hasLive = live.length > 0
  const count = items.length + delegateOnlyRows.length + rosterSeeds.length
  const singleNativeTarget = delegateRows.length === 0 && panelRows.length === 1 ? panelRows[0] : undefined
  const canOpenPanel = Boolean(
    sessionId && panelRows.length > 0 && (!singleNativeTarget || singleNativeTarget.sessionId)
  )

  return { canOpenPanel, count, delegateOnlyRows, hasLive, live, panelRows, rosterSeeds, singleNativeTarget }
}
