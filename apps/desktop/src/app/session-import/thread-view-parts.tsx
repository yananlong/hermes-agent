import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { Loader } from '@/components/ui/loader'

/**
 * Status block for the native-thread lists: scanning, a failed scan with retry, or the
 * no-threads / no-matches empty state. Extracted so both the Codex and the Claude/Vibe view
 * keep one shape and one set of copy.
 */
interface ThreadListStatusProps {
  emptyTitle: string
  failed: boolean
  hasRows: boolean
  labels: { retry: string; scanError: string; scanHelp: string; scanning: string }
  noMatchTitle: string
  onRetry: () => void
  pending: boolean
  searching: boolean
}

export function ThreadListStatus({
  emptyTitle,
  failed,
  hasRows,
  labels,
  noMatchTitle,
  onRetry,
  pending,
  searching
}: ThreadListStatusProps) {
  if (pending) {
    return <Loader className="mx-auto my-12" label={labels.scanning} />
  }

  if (failed) {
    return (
      <ErrorState className="p-5" description={labels.scanHelp} title={labels.scanError}>
        <Button onClick={onRetry} variant="secondary">
          {labels.retry}
        </Button>
      </ErrorState>
    )
  }

  if (hasRows) {
    return null
  }

  return (
    <div className="p-5">
      <EmptyState title={searching ? noMatchTitle : emptyTitle} />
    </div>
  )
}

/**
 * The link action under a selected native thread. Read-only while a link is in flight, and
 * disabled when the connected host cannot read that tool's store.
 */
interface ThreadLinkFooterProps {
  blockedText: string
  error: string
  handoff: string
  linkBlocked: boolean
  linkError: string
  linkLabel: string
  linkingLabel: string
  onLink: () => void
  pending: boolean
}

export function ThreadLinkFooter({
  blockedText,
  error,
  handoff,
  linkBlocked,
  linkError,
  linkLabel,
  linkingLabel,
  onLink,
  pending
}: ThreadLinkFooterProps) {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-4 border-t border-(--ui-stroke-tertiary) px-8 py-5">
      <p className="max-w-xs text-xs leading-5 text-(--ui-text-secondary)">{handoff}</p>
      <Button disabled={pending || Boolean(linkBlocked)} onClick={onLink} title={blockedText || undefined}>
        {pending ? linkingLabel : linkLabel}
        <Codicon name="arrow-right" />
      </Button>
      {error && (
        <div className="w-full text-sm text-destructive" role="alert">
          {linkError} {error}
        </div>
      )}
    </footer>
  )
}
