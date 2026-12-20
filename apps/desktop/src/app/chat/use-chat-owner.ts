import { useStore } from '@nanostores/react'
import { useMemo } from 'react'

import { tileOwnerRoute } from '@/app/chat/session-tile-owner'
import { useStoresSelector } from '@/lib/use-session-slice'
import { $primaryGatewayRoute } from '@/store/gateway-primary-route'
import { $activeGatewayProfile, $newChatRoute } from '@/store/profile'
import {
  $cronSessions,
  $messagingSessions,
  $sessionOwnerHintsVersion,
  $sessions,
  $unlistedSessionOwnerRows,
  knownSessionOwner,
  sessionMatchesStoredId
} from '@/store/session'
import { isSessionOwnerRoute, type SessionOwnerRoute } from '@/store/session-request-router'
import { $sessionTiles } from '@/store/session-states'
import type { SessionInfo } from '@/types/hermes'

export interface ChatOwner {
  /** The chat's list row, when a list has it. */
  row: SessionInfo | undefined
  /** The agent (profile) that owns the chat; undefined while an existing chat's owner is unknown. */
  profile: string | undefined
  /** The connection that owns it (undefined: the ambient source). */
  connectionId: string | undefined
}

/**
 * A chat's display owner as a matched pair: the route the user navigated to
 * outranks a resume hint, which may lag the open or name an older open of the
 * same id on another gateway. A hint supplies whichever half the route lacks.
 */
export function chatOwnerRoute(
  routeOwner: null | { connectionId: string; profile: string } | undefined,
  hintedOwner: SessionOwnerRoute | undefined
): Pick<ChatOwner, 'connectionId' | 'profile'> {
  return {
    connectionId: routeOwner?.connectionId ?? hintedOwner?.connectionId,
    profile: routeOwner?.profile ?? hintedOwner?.targetProfile ?? hintedOwner?.profile
  }
}

type ExactOwnerKey = [string, string, null | string, 'local' | 'remote' | null]

/** Exact owner route for capability RPCs. Bare profile strings and ambient connections never qualify. */
export function useChatExactOwner(sessionId: null | string): SessionOwnerRoute | undefined {
  const ownerKey = useStoresSelector(
    [$sessionTiles, $sessions, $cronSessions, $messagingSessions, $unlistedSessionOwnerRows, $sessionOwnerHintsVersion],
    () => {
      $sessionOwnerHintsVersion.get()
      if (!sessionId) {
        return ''
      }

      const rows = [
        ...$sessions.get(),
        ...$cronSessions.get(),
        ...$messagingSessions.get(),
        ...$unlistedSessionOwnerRows.get()
      ]
      const scope = tileOwnerRoute($sessionTiles.get(), rows, sessionId) ?? knownSessionOwner(rows, sessionId)
      if (!isSessionOwnerRoute(scope)) {
        return ''
      }

      const connectionId = scope.connectionId.trim()
      if (!connectionId) {
        return ''
      }

      const owner: SessionOwnerRoute = {
        ...scope,
        connectionId,
        profile: scope.profile.trim() || 'default',
        ...(scope.targetProfile !== undefined ? { targetProfile: scope.targetProfile.trim() || 'default' } : {})
      }

      return JSON.stringify([owner.connectionId, owner.profile, owner.targetProfile ?? null, owner.mode ?? null])
    }
  )

  return useMemo(() => {
    if (!ownerKey) {
      return undefined
    }

    const [connectionId, profile, targetProfile, mode] = JSON.parse(ownerKey) as ExactOwnerKey

    return {
      connectionId,
      profile,
      ...(targetProfile ? { targetProfile } : {}),
      ...(mode ? { mode } : {})
    }
  }, [ownerKey])
}

// The version is an explicit memo input: hint-map writes recompute the route, while message flushes do not.
function routeForOwnerHintVersion(
  tiles: Parameters<typeof tileOwnerRoute>[0],
  rows: Parameters<typeof tileOwnerRoute>[1],
  sessionId: string,
  _ownerHintsVersion: number
): ReturnType<typeof knownSessionOwner> {
  return tileOwnerRoute(tiles, rows, sessionId) ?? knownSessionOwner(rows, sessionId)
}

/** Who owns a chat (or the draft when `sessionId` is null): the tile's own route, else the owner the
 *  lists know, else for a draft the agent pinned for it. An unresolved existing chat never borrows
 *  the ambient agent. */
export function useChatOwner(sessionId: null | string): ChatOwner {
  const tiles = useStore($sessionTiles)
  const profile = useStore($activeGatewayProfile)
  const primary = useStore($primaryGatewayRoute)
  // A draft belongs to the agent pinned for it (session.create reads the same route), which the
  // ambient profile only follows once that agent's backend is in front.
  const draft = useStore($newChatRoute)
  const ownerHintsVersion = useStore($sessionOwnerHintsVersion)

  const sessions = useStore($sessions)
  const cronSessions = useStore($cronSessions)
  const messagingSessions = useStore($messagingSessions)
  const unlistedSessionOwnerRows = useStore($unlistedSessionOwnerRows)

  const rows = useMemo(
    () => [...sessions, ...cronSessions, ...messagingSessions, ...unlistedSessionOwnerRows],
    [sessions, cronSessions, messagingSessions, unlistedSessionOwnerRows]
  )
  const row = sessionId ? rows.find(session => sessionMatchesStoredId(session, sessionId)) : undefined
  const route = useMemo(
    () => (sessionId ? routeForOwnerHintVersion(tiles, rows, sessionId, ownerHintsVersion) : undefined),
    [ownerHintsVersion, rows, sessionId, tiles]
  )

  const ownerProfile =
    typeof route === 'string' ? route : (route?.profile ?? (!sessionId ? (draft?.profile ?? profile) : undefined))

  const connectionId =
    route && typeof route === 'object'
      ? route.connectionId
      : sessionId
        ? (primary.connectionId ?? undefined)
        : (draft?.connectionId ?? undefined)

  return { row, profile: ownerProfile, connectionId }
}
