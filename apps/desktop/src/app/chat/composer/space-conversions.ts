import type { KeyboardEvent } from 'react'

import { composerListMarkerOnSpace } from './composer-lists'
import { chipTypedPathOnSpace } from './path-refs'
import { chipTypedUrlOnSpace } from './url-refs'

/**
 * The conversions a Space can finish: a typed link or a bare `@path` chips like
 * a pasted one (the space itself rides along inside the insert), and a typed
 * list marker (`- `, `* `, `+ `) opens a bullet.
 *
 * All three run on Space only and bail before mutating otherwise, so ONE undo
 * snapshot covers them: taking it per attempt cloned the draft's whole snapshot
 * twice per keystroke for edits that immediately returned false. A bare marker
 * line can never be a URL or a path, so the list attempt goes first, and the
 * pair that follows records its own undo point.
 *
 * @returns true when the space was consumed by one of them.
 */
export function convertComposerSpace(
  event: KeyboardEvent<HTMLDivElement>,
  withUndoPoint: (convert: () => boolean) => boolean
): boolean {
  return withUndoPoint(
    () =>
      composerListMarkerOnSpace(event.currentTarget) ||
      chipTypedUrlOnSpace(event) ||
      chipTypedPathOnSpace(event)
  )
}
