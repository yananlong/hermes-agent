import { type DelegateRow, delegateRowFromSubagent } from '@/components/assistant-ui/tool/delegate-model'
import type { SubagentPopoverTask } from '@/store/session-subagent-summary'
import type { SubagentProgress } from '@/store/subagents'

export interface SeedRowModel {
  goal: string
  id: string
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
export function hydratedSeedRows(
  seedCount: number,
  seedTasks: readonly SubagentPopoverTask[]
): HydratedSeedRow[] {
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
  const seeds = !showRoster && live.length === 0 && seedCount > 0
    ? seedRowModels(sessionId, seedCount, seedTasks)
    : []
  const hydratedSeeds = showRoster ? hydratedSeedRows(seedCount, seedTasks) : []
  const represented = new Set([...delegateRows.map(row => row.id), ...items.map(item => item.id)])
  const availableHydratedSeeds = hydratedSeeds.filter(seed => {
    if (represented.has(seed.delegate.id)) {
      return false
    }
    represented.add(seed.delegate.id)
    return true
  })
  const panelRows = [
    ...delegateRows,
    ...items
      .filter(item => !delegateRows.some(row => row.id === item.id))
      .map(item => delegateRowFromSubagent(item, item.id, item.goal)),
    ...availableHydratedSeeds.map(seed => seed.delegate)
  ]
  const rosterSeeds = showRoster ? availableHydratedSeeds.map(seed => seed.display) : seeds
  const hasLive = live.length > 0
  const count = showRoster ? panelRows.length : hasLive ? live.length : seedCount
  const singleNativeTarget = delegateRows.length === 0 && panelRows.length === 1 ? panelRows[0] : undefined
  const canOpenPanel = Boolean(
    sessionId && panelRows.length > 0 && (!singleNativeTarget || singleNativeTarget.sessionId)
  )

  return { canOpenPanel, count, hasLive, live, panelRows, rosterSeeds, singleNativeTarget }
}
