import { type RefObject, useEffect } from 'react'

import { saveThreadScrollPosition, type ThreadScrollState } from '@/store/thread-scroll'

/** The live scroll state and the two gates a position must still match to be the session's own. */
export interface ReadingPositionGates {
  liveScrollStateRef: RefObject<ThreadScrollState>
  loadSettledRef: RefObject<boolean>
  restoredContentKeyRef: RefObject<string | null | undefined>
}

/**
 * File the live scroll state under `storageKey`, but only for the session this
 * instance actually restored content for, and only once the swap SETTLED.
 *
 * The restored-content gate (cleanups run before the next instance's effect, so
 * a later cold-switch instance clearing the ref cannot spoof it) keeps an
 * empty-transcript instance from filing the PREVIOUS session's live state under
 * the new key. The settled gate keeps mid-settle metrics out: while the restore
 * loop is still writing targets into an arriving transcript the ref holds
 * transient clamped values, and persisting those corrupts the real position.
 */
export function recordSettledReadingPosition(
  sessionKey: string | null | undefined,
  storageKey: string,
  gates: ReadingPositionGates
): void {
  if (sessionKey && gates.loadSettledRef.current && gates.restoredContentKeyRef.current === sessionKey) {
    saveThreadScrollPosition(sessionKey, gates.liveScrollStateRef.current, storageKey)
  }
}

/**
 * Persist the live position on app close, so a reading position survives a quit
 * without a session switch (the restore effect's cleanup only runs on committed
 * switches).
 */
export function usePersistReadingPositionOnClose(
  sessionKey: string | null | undefined,
  storageKey: string,
  gates: ReadingPositionGates
): void {
  const { liveScrollStateRef, loadSettledRef, restoredContentKeyRef } = gates

  useEffect(() => {
    const flush = () =>
      recordSettledReadingPosition(sessionKey, storageKey, { liveScrollStateRef, loadSettledRef, restoredContentKeyRef })

    window.addEventListener('beforeunload', flush)

    return () => window.removeEventListener('beforeunload', flush)
    // The gates are refs: a close reads what they hold at that moment, never a render's snapshot.
  }, [liveScrollStateRef, loadSettledRef, restoredContentKeyRef, storageKey, sessionKey])
}
