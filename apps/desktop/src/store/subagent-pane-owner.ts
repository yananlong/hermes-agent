/**
 * SUBAGENT PANE OWNER — the chat a subagent side-panel tab belongs to.
 *
 * A subagent tab renders in the window's side panel, OUTSIDE every chat tile's
 * `SessionViewProvider`, so `useSessionView()` there is the PRIMARY chat: whichever conversation
 * is focused when the panel re-renders, not the one that opened the tab. The opener captures the
 * opening chat's identity here, and the panel resolves every request through it.
 *
 * The runtime id is the live identity a child tail/steer addresses. The stored id is the durable
 * one, and auto-compression rotates it under the SAME runtime, so it is never frozen at open:
 * read the runtime's current slice first, then the captured id resolved through every rotation
 * alias — the ledger `sessionOwnsTab` uses for preview tabs.
 */

import type { ClientSessionState } from '@/app/types'
import { useStoresSelector } from '@/lib/use-session-slice'

import { $rotatedSessionIds, latestSessionId } from './preview-ownership'
import { $sessionStates } from './session-states'

/** The chat that opened a subagent tab, captured when its tab was opened. */
export interface SubagentPaneOwner {
  /** The chat's live runtime id; child tails and controls address it. */
  runtimeId: null | string
  /** The chat's stored id at open; the durable identity when no live slice carries one. */
  storedSessionId: null | string
}

/** The stored id `owner`'s conversation has now. */
export function storedSessionIdForOwner(
  owner: SubagentPaneOwner,
  states: Readonly<Record<string, ClientSessionState>>,
  rotated: ReadonlyMap<string, string>
): string {
  const live = owner.runtimeId ? states[owner.runtimeId]?.storedSessionId?.trim() : ''
  const captured = live || owner.storedSessionId?.trim() || owner.runtimeId?.trim() || ''

  return latestSessionId(captured, rotated) ?? ''
}

/** `storedSessionIdForOwner` against the live stores; re-renders only when the id changes. */
export function useOwnerStoredSessionId(owner: SubagentPaneOwner): string {
  return useStoresSelector([$sessionStates, $rotatedSessionIds], () =>
    storedSessionIdForOwner(owner, $sessionStates.get(), $rotatedSessionIds.get())
  )
}
