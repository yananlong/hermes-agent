import type { KeyboardEvent } from 'react'

import { deleteChipBeforeCaret, deleteSelectionInEditor } from './rich-editor'

/**
 * The deletions the composer performs itself, both on the editor's own undo
 * stack.
 *
 * A plain Backspace right after a directive chip removes the chip AND its
 * auto-inserted trailing space as one unit, so deleting a directive never
 * leaves an orphaned space (modified backspaces stay native). A non-collapsed
 * Backspace/Delete deletes the selection in one edit, because native
 * selection-delete is ~O(n²) on large drafts (Ctrl+A → Delete froze ~1.3s);
 * collapsed carets fall through to the browser.
 *
 * @returns true when the key was consumed.
 */
export function handleComposerDeleteKey(
  event: KeyboardEvent<HTMLDivElement>,
  withUndoPoint: (edit: () => boolean) => boolean
): boolean {
  if (
    event.key === 'Backspace' &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    withUndoPoint(() => deleteChipBeforeCaret(event.currentTarget))
  ) {
    return true
  }

  return (
    (event.key === 'Backspace' || event.key === 'Delete') &&
    withUndoPoint(() => deleteSelectionInEditor(event.currentTarget))
  )
}
