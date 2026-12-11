import { LinkedHistoryChangedError } from '@/api/native-session-history'
import { getLatestSessionMessages, type ProfileScope } from '@/hermes'
import { sameTranscriptScope, type TranscriptTailScope } from '@/store/transcript-tail-cache'
import type { SessionMessagesResponse, SessionResumeResult } from '@/types/hermes'

export interface HoistedTranscriptPrefetch {
  promise: Promise<SessionMessagesResponse | null>
  scope: TranscriptTailScope | undefined
}

export interface HoistedPrefetchGate {
  authoritativeSnapshot?: boolean
  watchWindow: boolean
  warmAtEntry: boolean
}

/**
 * Dispatch the cold REST read before the owner lookup / gateway swap
 * (HADESK-427), so the click-time `GET /messages` overlaps profile resolution
 * instead of being sent after it. The ambient/listed scope is a best-effort
 * probe; `reuseHoistedTranscriptPrefetch` only reuses it when the RESOLVED scope matches
 * exactly, so a cross-profile session still reads its backend.
 */
export function startHoistedTranscriptPrefetch(
  storedSessionId: string,
  scope: TranscriptTailScope | undefined,
  gate: HoistedPrefetchGate
): HoistedTranscriptPrefetch | null {
  // An undefined scope proves nothing about the owner, and the ambient
  // connection may change across `openResumeGateway`. Never hoist that probe.
  if (!scope || gate.warmAtEntry || gate.authoritativeSnapshot || gate.watchWindow) {
    return null
  }

  return {
    promise: (async () => getLatestSessionMessages(storedSessionId, scope, { handoff: 'consume' }))().catch(() => null),
    scope
  }
}

/** Join the early read when its scope matches, else read the resolved scope. */
export function reuseHoistedTranscriptPrefetch(
  storedSessionId: string,
  hoisted: HoistedTranscriptPrefetch | null,
  resolvedScope: ProfileScope
): Promise<SessionMessagesResponse | null> {
  if (hoisted && sameTranscriptScope(hoisted.scope, resolvedScope)) {
    return hoisted.promise.then(
      page =>
        // A pre-dial failure (no owner yet) must not leave the chat blank: retry
        // once on the RESOLVED owner with a fresh read.
        page ?? getLatestSessionMessages(storedSessionId, resolvedScope)
    )
  }

  return (async () => getLatestSessionMessages(storedSessionId, resolvedScope, { handoff: 'consume' }))()
}

/** The cold prefetch decision: no read for watch windows or authoritative
 *  snapshots; otherwise join the hoisted read or start one on the resolved scope.
 *  A linked Codex row forces the read: its native pager pages from this page. */
export function coldTranscriptPrefetch(
  storedSessionId: string,
  hoisted: HoistedTranscriptPrefetch | null,
  resolvedScope: ProfileScope,
  gate: Pick<HoistedPrefetchGate, 'authoritativeSnapshot' | 'watchWindow'> & { force?: boolean }
): Promise<SessionMessagesResponse | null> | null {
  if (!gate.force && (gate.watchWindow || gate.authoritativeSnapshot)) {
    return null
  }

  return reuseHoistedTranscriptPrefetch(storedSessionId, hoisted, resolvedScope)
}

/**
 * Settlement of the concurrent REST prefetch and `session.resume` attach.
 *
 * The two run in parallel so a big session's wall time is `max(read, attach)`
 * instead of their sum, but only the attach establishes a linked pointer's
 * native identity. That makes the read provisional until the attach lands:
 *
 * - The pointer may have become linked while an ordinary REST read was in
 *   flight. The attach decides; the caller drops what it had painted.
 * - A linked pointer can be retargeted between the read and the attach, so the
 *   page is published only when the owner confirms the same native thread. A
 *   mismatch is a changed history, never a graft.
 * - The socket can drop and redial while the read is in flight. A failed
 *   replay barrier forces a fresh page read, so the new socket's replay and
 *   the persisted snapshot describe the same tail.
 */
export interface PrefetchAgainstAttach {
  /** The attach snapshot, already awaited. */
  attached: SessionResumeResult
  /** True when the attach revealed a linked pointer the caller had not seen. */
  becameLinked: boolean
  /** The publishable page, or null when it was never read or was dropped. */
  page: null | SessionMessagesResponse
  /** The read's own failure, for a linked pointer that ends up with no page. */
  readError: unknown
}

/** The profile a captured resume scope names, for the post-attach page guard. */
export function resumeScopeProfile(scope: ProfileScope | undefined): string | undefined {
  return typeof scope === 'string' ? scope : scope?.profile || undefined
}

function assertAttachedPageIdentity(
  page: null | SessionMessagesResponse,
  linkedIdentity: string | undefined,
  linkedCodex: boolean,
  expectedProfile?: string
): void {
  if (page && (linkedIdentity || page.native_history) && linkedIdentity !== page.native_history?.identity) {
    throw new LinkedHistoryChangedError()
  }

  if (linkedCodex && !page?.native_history) {
    throw new LinkedHistoryChangedError()
  }

  if (page?.native_history && expectedProfile && page.profile && page.profile !== expectedProfile) {
    throw new LinkedHistoryChangedError()
  }
}

export async function prefetchAgainstAttach(options: {
  /** Whether the row was known to be a linked pointer before the attach. */
  linkedCodex: boolean
  /** The concurrent REST read, or null when this resume skips the prefetch. */
  prefetch: null | Promise<SessionMessagesResponse>
  /** Re-read after the attach, when it revealed a linked pointer. */
  readAgain: () => Promise<SessionMessagesResponse>
  /** The pending attach; awaited here so both settle before anything publishes. */
  resume: Promise<SessionResumeResult>
  /** Resolves false when the redialed socket dropped this read. */
  replayBarrier: () => Promise<boolean> | undefined
  /** Force a post-attach native read for replay-gap snapshots. */
  refreshAfterAttach?: boolean
  /** The profile the captured request must have reached. */
  expectedProfile?: string
}): Promise<PrefetchAgainstAttach> {
  let page: null | SessionMessagesResponse = null
  let readError: unknown = null

  try {
    if (options.prefetch) {
      page = await options.prefetch
    }
  } catch (error) {
    readError = error
  }

  const attached = await options.resume
  const linkedIdentity = attached.linked_history_identity
  // The pointer turned linked only on this attach: the caller had read it as an
  // ordinary session, so whatever it painted is not this thread's transcript.
  const becameLinked = Boolean(linkedIdentity) && !options.linkedCodex

  const refreshNativeAfterAttach = Boolean(
    options.refreshAfterAttach && (options.linkedCodex || linkedIdentity || page?.native_history)
  )

  if (refreshNativeAfterAttach || (linkedIdentity && !page?.native_history)) {
    page = await options.readAgain()
  }

  // A linked pointer with neither a page nor a live projection is a failed
  // native read, and must not resume into an empty transcript silently.
  if (options.linkedCodex && !page && readError) {
    throw readError
  }

  const replay = options.replayBarrier()

  if (page && replay && !(await replay)) {
    page = await options.readAgain()
  }

  assertAttachedPageIdentity(page, linkedIdentity, options.linkedCodex, options.expectedProfile)

  return { attached, becameLinked, page, readError }
}
