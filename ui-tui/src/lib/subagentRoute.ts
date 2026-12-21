export interface SubagentRoutePayload {
  effort?: null | string
  model?: null | string
  provider?: null | string
  reasoningEffort?: null | string
  reasoning_effort?: null | string
  route?: null | Record<string, unknown>
}

export interface ResolvedSubagentRoute {
  authoritative: boolean
  model?: string
  provider?: string
  reasoningEffort?: string
  route?: Record<string, unknown>
}

const routeRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

/** Resolve identity at the wire boundary. A route object is authoritative even when
 *  one of its fields is null: requested flat metadata must never fill that gap. */
export function resolveSubagentRoute(payload: SubagentRoutePayload): ResolvedSubagentRoute {
  const route = routeRecord(payload.route)
  const source = route ?? payload

  return {
    authoritative: route !== null,
    model: text(source.model),
    provider: text(source.provider),
    reasoningEffort:
      text(source.reasoning_effort) ||
      text(source.reasoningEffort) ||
      (route === null ? text(payload.effort) : undefined),
    route: route ?? undefined
  }
}

/** Preserve an already resolved route across older flat frames, while allowing a
 *  newer route-bearing completion to replace it. */
export function mergeSubagentRoute(
  previous:
    | {
        authoritative?: boolean
        model?: string
        provider?: string
        reasoningEffort?: string
        route?: Record<string, unknown>
        routeAuthoritative?: boolean
      }
    | undefined,
  payload: SubagentRoutePayload
): ResolvedSubagentRoute {
  const current = resolveSubagentRoute(payload)

  if (current.authoritative) {
    return current
  }
  if (previous?.routeAuthoritative || previous?.authoritative) {
    return {
      authoritative: true,
      model: previous.model,
      provider: previous.provider,
      reasoningEffort: previous.reasoningEffort,
      route: previous.route
    }
  }

  return {
    authoritative: false,
    model: current.model ?? previous?.model,
    provider: current.provider ?? previous?.provider,
    reasoningEffort: current.reasoningEffort ?? previous?.reasoningEffort,
    route: undefined
  }
}
