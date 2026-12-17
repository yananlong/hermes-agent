import { useRef, useState } from 'react'
import type { Animation } from 'use-stick-to-bottom'

import { THREAD_SCROLL_BOTTOM, type ThreadScrollState } from '@/store/thread-scroll'

/**
 * The bookkeeping the transcript's scroll sequence coordinates on.
 *
 * A prepend, the switch settle loop, the budget backfill and the resize pin all
 * run in different commits and cannot read each other's state; these refs are
 * how they hand off (where to land, whether the load settled, which pages were
 * already spent). A ref, not state: they are written from scroll and resize
 * callbacks and must never trigger a render.
 */
export function useThreadRestoreLedger(isRunning: boolean, sessionKey: string | null | undefined) {
  // Where to land after a prepend, in distance-from-bottom (survives the
  // height change). Shared by "Show earlier" and the budget backfill.
  const restoreFromBottomRef = useRef<number | null>(null)
  // scrollHeight when the anchor was recorded. The restore effect also runs on
  // commits that do not grow the content (the transcript arriving under the
  // first-paint budget; a "Show earlier" whose page comes from the store a
  // commit later); consuming the anchor there spends it as a no-op and leaves
  // the real prepend unanchored. Only a taller tree is the prepend.
  const anchorHeightRef = useRef<number | null>(null)
  // False from a session switch until the settle loop parks the transcript at
  // its true bottom. While false, scrollTop is a way-point of a load in
  // progress, not a reading position anyone chose — never anchor to it.
  const loadSettledRef = useRef(false)
  // True while the switch settle loop is still writing scrollTop. Backfill
  // waits it out so the reveal frame only lays out the first paint.
  const settleActiveRef = useRef(false)
  // What the in-flight load is steering toward; decides whether a backfill
  // step may anchor while the load is still unsettled.
  const loadTargetRef = useRef<ThreadScrollState>(THREAD_SCROLL_BOTTOM)
  const cancelRestoreRef = useRef<(() => void) | null>(null)
  const applyRestoreRef = useRef<(() => void) | null>(null)
  // Pages auto-spent toward the current parked offset; reset at each park.
  const autoGrowPagesRef = useRef(0)
  // Bumped when the settle loop parks an offset, so the grow effect re-runs
  // with fresh state even when no other dependency changed.
  const [restoreGrowTick, setRestoreGrowTick] = useState(0)
  const windowRequestRef = useRef<object | null>(null)
  const windowCommitRef = useRef<string | null>(null)
  const jumpRestoreRef = useRef<((animation: Animation) => unknown) | null>(null)
  // Read by the resize-pin callback so a turn boundary doesn't rebuild its
  // scroll listener and ResizeObserver.
  const isRunningRef = useRef(isRunning)
  isRunningRef.current = isRunning
  const clearanceRef = useRef<HTMLDivElement>(null)
  // Session the settle loop last armed for, so a re-arm within the same load
  // is distinguishable from a switch to a different transcript.
  const settleKeyRef = useRef(sessionKey)

  return {
    anchorHeightRef,
    applyRestoreRef,
    autoGrowPagesRef,
    cancelRestoreRef,
    clearanceRef,
    isRunningRef,
    jumpRestoreRef,
    loadSettledRef,
    loadTargetRef,
    restoreFromBottomRef,
    restoreGrowTick,
    setRestoreGrowTick,
    settleActiveRef,
    settleKeyRef,
    windowCommitRef,
    windowRequestRef
  }
}

export type ThreadRestoreLedger = ReturnType<typeof useThreadRestoreLedger>
