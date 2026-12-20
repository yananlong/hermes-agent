import { displayModelName } from '@/lib/model-status-label'
import { reasoningEffortLabel } from '@/lib/reasoning-effort'

export interface SubagentRouteLabelCopy {
  effort: string
  model: string
  unknown: string
}

/** A visible, honest route identity for delegation cards and panels. Missing metadata is named,
 *  never replaced with an invented advanced-delegation route or a default effort. */
export function subagentRouteLabel(
  model: string | undefined,
  effort: string | undefined,
  copy: SubagentRouteLabelCopy
): string {
  const modelText = model ? displayModelName(model) : `${copy.model} ${copy.unknown}`
  const effortText = effort ? `${copy.effort}: ${reasoningEffortLabel(effort)}` : `${copy.effort} ${copy.unknown}`

  return `${modelText} · ${effortText}`
}
