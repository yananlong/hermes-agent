/** Copy for the history error notice and the Show earlier affordance. */
export interface HistoryCopy {
  historyChanged: string
  historyLoadFailed: string
  reloadHistory: string
  showEarlier: string
}

export function historyErrorNoticeText(error: string, copy: HistoryCopy): string {
  return error === 'changed' ? copy.historyChanged : copy.historyLoadFailed
}

export function historyErrorLabel(error: null | string | undefined, copy: HistoryCopy): string {
  return error === 'changed' ? copy.reloadHistory : copy.showEarlier
}

export function historyErrorVisible(
  renderEmpty: boolean,
  error: null | string | undefined,
  hiddenCount: number,
  olderAvailable: boolean
): boolean {
  return (!renderEmpty || Boolean(error)) && (hiddenCount > 0 || olderAvailable)
}

/**
 * History that failed to load must not page on its own: wheel/PageUp at the top edge stay
 * inert while an error is showing, so the explicit Show earlier button keeps being the retry
 * path.
 */
export function guardedShowEarlier(error: null | string | undefined, showEarlier: () => void): () => void {
  return () => {
    if (!error) {
      showEarlier()
    }
  }
}

export function HistoryErrorNotice({ copy, error }: { copy: HistoryCopy; error: null | string | undefined }) {
  if (!error) {
    return null
  }
  return (
    <p className="mx-auto mb-2 text-xs text-muted-foreground text-center" role="status">
      {historyErrorNoticeText(error, copy)}
    </p>
  )
}
