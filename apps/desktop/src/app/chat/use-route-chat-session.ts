import { useMemo } from 'react'

import { resolveComposerSessionKey } from '@/store/session'
import type { SessionInfo } from '@/types/hermes'

import { primaryRouteSelectedSessionId } from '../routes'

import { routeOwnerForPrimarySession } from './route-session-state'

interface RouteChatSessionOptions {
  isPrimary: boolean
  location: { pathname: string; search: string }
  selectedSessionId: null | string
  sessions: readonly SessionInfo[]
}

/**
 * Route-derived state shared by linked capability, runtime ownership, and the durable composer key.
 * The primary URL is authoritative over a momentarily stale store selection; a tile uses its own
 * selection directly. The queue key stays on the lineage root across auto-compression tip rotation.
 */
export function useRouteChatSession({ isPrimary, location, selectedSessionId, sessions }: RouteChatSessionOptions) {
  const effectiveSelectedSessionId = isPrimary
    ? primaryRouteSelectedSessionId(location.pathname, selectedSessionId)
    : selectedSessionId
  const routeOwner = routeOwnerForPrimarySession(isPrimary, effectiveSelectedSessionId, location, sessions)
  const queueSessionKey = useMemo(
    () => resolveComposerSessionKey(effectiveSelectedSessionId, sessions),
    [effectiveSelectedSessionId, sessions]
  )

  return { effectiveSelectedSessionId, queueSessionKey, routeOwner }
}
