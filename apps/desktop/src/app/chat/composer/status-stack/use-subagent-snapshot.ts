import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { codexSubagentActivityFromArgs, type CodexSubagentActivity } from '@/lib/codex-subagent-activity'
import { useStoresSelector } from '@/lib/use-session-slice'
import { $liveWorkRoster, latestRosterKindAt } from '@/store/live-work-roster'
import {
  $activeSessionId,
  $cronSessions,
  $gatewayState,
  $messagingSessions,
  $selectedStoredSessionId,
  $sessionOwnerHintsVersion,
  $sessions,
  $unlistedSessionOwnerRows,
  lineageAliases
} from '@/store/session'
import { $runtimeSessionOwnersVersion } from '@/store/session-runtime-owners'
import { $sessionStates, $sessionTiles, knownOwnerForSession, requestForOwnedSession } from '@/store/session-states'
import { $subagentsBySession, reconcileSubagentSnapshot, type SubagentPayload } from '@/store/subagents'

export const rejectUnownedSubagentRequest = async <T>(): Promise<T> => {
  throw new Error('Subagent owner unavailable')
}

const EMPTY_CODEX_ROSTER: readonly CodexSubagentActivity[] = []

interface SubagentSnapshot {
  codex_next_cursor?: null | string
  codex_subagents?: unknown[]
  delegations?: SubagentPayload[]
  stored?: SubagentPayload[]
  subagents: SubagentPayload[]
}

async function readCodexRoster(
  sessionId: string,
  first: SubagentSnapshot,
  isCurrent: () => boolean
): Promise<CodexSubagentActivity[] | null> {
  const activities = new Map<string, CodexSubagentActivity>()
  const seen = new Set<string>()
  let snapshot = first

  while (true) {
    if (snapshot.codex_subagents != null && !Array.isArray(snapshot.codex_subagents)) {
      throw new Error('Invalid Codex roster page')
    }
    for (const value of snapshot.codex_subagents ?? []) {
      const activity = codexSubagentActivityFromArgs(value)
      if (activity.agentThreadId) {
        activities.set(activity.agentThreadId, activity)
      }
    }
    const cursor = snapshot.codex_next_cursor
    if (cursor == null) {
      return [...activities.values()]
    }
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) {
      throw new Error('Invalid Codex roster cursor')
    }
    seen.add(cursor)
    snapshot = await requestForOwnedSession<SubagentSnapshot>(
      sessionId,
      rejectUnownedSubagentRequest,
      'subagent.list',
      { session_id: sessionId, codex_cursor: cursor }
    )
    if (!isCurrent()) {
      return null
    }
    if (!Array.isArray(snapshot.codex_subagents)) {
      throw new Error('Incomplete Codex roster page')
    }
  }
}

/** Hydrate even an empty composer; live events remain authoritative over reads.
 *  `poll` keeps the 5s safety-net refresh — armed only while live subagents
 *  exist; one-shot hydrate, focus refresh, and `$liveWorkRoster` backstop
 *  cover idle panes without periodic RPCs. */
export function useSubagentSnapshot(sessionId: string | null, poll = true, storedSessionId: string | null = null) {
  const gatewayState = useStore($gatewayState)
  const paneVisible = usePaneVisible()
  const owner = useStoresSelector(
    [
      $sessionStates,
      $sessionTiles,
      $activeSessionId,
      $selectedStoredSessionId,
      $sessions,
      $cronSessions,
      $messagingSessions,
      $unlistedSessionOwnerRows,
      $sessionOwnerHintsVersion,
      $runtimeSessionOwnersVersion
    ],
    () => JSON.stringify(knownOwnerForSession(sessionId)) ?? ''
  )
  const stateRef = useRef({ failures: 0, gen: 0, pending: false })
  const [codex, setCodex] = useState<{
    activities: CodexSubagentActivity[]
    owner: string
    sessionId: string
    storedSessionId: string | null
  } | null>(null)

  const refresh = useCallback(async () => {
    if (!sessionId) {
      return
    }

    const state = stateRef.current

    if (state.pending || state.failures >= 3) {
      return
    }

    const gen = state.gen
    state.pending = true
    const before = $subagentsBySession.get()[sessionId]
    const isCurrent = () => state.gen === gen && owner === (JSON.stringify(knownOwnerForSession(sessionId)) ?? '')

    try {
      const snapshot = await requestForOwnedSession<SubagentSnapshot>(
        sessionId,
        rejectUnownedSubagentRequest,
        'subagent.list',
        { session_id: sessionId }
      )

      if (!isCurrent()) {
        return
      }

      if (before === $subagentsBySession.get()[sessionId] && Array.isArray(snapshot.subagents)) {
        // `stored` carries the completed native Hermes children the live roster has retired.
        reconcileSubagentSnapshot(sessionId, snapshot.subagents, snapshot.delegations ?? [], snapshot.stored ?? [])
      }

      const roster = await readCodexRoster(sessionId, snapshot, isCurrent)
      if (!roster || !isCurrent()) {
        return
      }

      setCodex(roster.length > 0 ? { activities: roster, owner, sessionId, storedSessionId } : null)
      state.failures = 0
    } catch {
      // Older backends retain their event-fed frame; don't hot-loop a missing RPC.
      if (state.gen === gen) {
        state.failures++
      }
    } finally {
      if (state.gen === gen) {
        state.pending = false
      }
    }
  }, [owner, sessionId, storedSessionId])

  useEffect(() => {
    const state = stateRef.current
    state.gen += 1
    state.failures = 0
    state.pending = false

    if (!sessionId || !paneVisible) {
      // Keep-alive tiles stay mounted; only poll while this pane is the visible tab (reveal re-runs the effect).
      return
    }

    void refresh()

    const retry = () => {
      state.failures = 0
      void refresh()
    }

    window.addEventListener('focus', retry)

    return () => {
      state.gen += 1
      window.removeEventListener('focus', retry)
    }
  }, [sessionId, gatewayState, paneVisible, refresh])

  useEffect(() => {
    if (!sessionId || !paneVisible) {
      return
    }

    if (poll) {
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void refresh()
        }
      }, 5000)

      return () => {
        window.clearInterval(timer)
      }
    }

    const durableId = storedSessionId ?? sessionId
    let lastProbedAt = -Infinity

    const syncFromRoster = () => {
      const aliases = lineageAliases(durableId, $sessions.get())
      const rosterAt = latestRosterKindAt($liveWorkRoster.get(), 'subagents', aliases)

      if (rosterAt !== null && rosterAt > lastProbedAt) {
        lastProbedAt = rosterAt
        // A roster read that names this chat's running children proves the backend is answering
        // again (a re-attached socket, a rebuilt session record): let the hydration retry. Without
        // this the three-failure cap latches the chat's rows out for the rest of the visit, and the
        // only path that can rebuild a running child's row after a reload never runs again.
        stateRef.current.failures = 0
        void refresh()
      }
    }

    syncFromRoster()

    return $liveWorkRoster.listen(syncFromRoster)
  }, [paneVisible, poll, refresh, sessionId, storedSessionId])

  return sessionId &&
    codex?.sessionId === sessionId &&
    codex.storedSessionId === storedSessionId &&
    codex.owner === owner
    ? codex.activities
    : EMPTY_CODEX_ROSTER
}
