'use client'

import { type FC, useEffect, useId, useRef, useState } from 'react'

import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import type { CodexSubagentActivity as ActivityData } from '@/lib/codex-subagent-activity'
import { subagentRouteLabel } from '@/lib/subagent-route'
import { requestForOwnedSession } from '@/store/session-states'
import { type SubagentPaneOwner, useOwnerStoredSessionId } from '@/store/subagent-pane-owner'

import { openSubagentPane } from './subagent-panel'
import { ambientRequest, isRecord, SubagentTraceRows } from './subagent-trace'

const PAGE_SIZE = 100
const LIVE_REFRESH_MS = 2000

interface TracePage {
  available?: boolean
  next_cursor?: null | string
  reset?: boolean
  rows?: unknown[]
  running?: boolean
}

interface TraceState {
  error: boolean
  loading: boolean
  rows: Record<string, unknown>[]
  unavailable: boolean
  running: boolean
}

const EMPTY_TRACE: TraceState = { error: false, loading: false, rows: [], unavailable: false, running: false }

/** The label a trace tab and its heading carry: the surface plus the activity kind that identifies
 *  which child it is (Codex threads have no goal text to name them with). */
export const codexTraceTitle = (traceTitle: string, status: string): string =>
  [traceTitle, status].filter(Boolean).join(' · ')

type ReadableActivity = ActivityData & { agentThreadId: string }

/** A Codex child's read-only trace, rendered in a side-panel tab: the old dialog body, with
 *  nested traces pushed on its own stack so "Back to parent trace" stays inside the tab.
 *
 *  The parent session is the chat that opened the tab, captured with it: the panel renders outside
 *  every chat tile, so the live `useSessionView()` there would be whichever chat is focused now.
 *  Its stored id is read live from the owner's slice — compression rotates it under the same
 *  runtime, and a tab holding the old one would poll a conversation that no longer exists. */
export const CodexSubagentTraceView: FC<{
  close: () => void
  owner: SubagentPaneOwner
  root: ReadableActivity
}> = ({ close, owner, root }) => {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const parentSessionId = useOwnerStoredSessionId(owner)
  const paneVisible = usePaneVisible()
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [traceStack, setTraceStack] = useState<ReadableActivity[]>([root])
  const [trace, setTrace] = useState<TraceState>({ ...EMPTY_TRACE, loading: true })
  const currentActivity = traceStack.at(-1) ?? root
  const currentThreadId = currentActivity.agentThreadId

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!parentSessionId || !currentThreadId) {
      setTrace({ ...EMPTY_TRACE, unavailable: true })

      return
    }

    if (!paneVisible) {
      // A kept-alive tab stays mounted; only the visible tab polls (a reveal re-runs this effect).
      return
    }

    let cancelled = false
    let inFlight = false
    let cursor: string | undefined
    let rows: Record<string, unknown>[] = []
    let timer: number | undefined
    let requestController: AbortController | undefined

    setTrace({ ...EMPTY_TRACE, loading: true })

    const fetchPage = async () => {
      if (cancelled || inFlight || document.visibilityState === 'hidden') {
        return
      }

      inFlight = true
      const controller = new AbortController()
      requestController = controller

      try {
        const page = await requestForOwnedSession<TracePage>(
          parentSessionId,
          ambientRequest,
          'session.transcript',
          {
            session_id: parentSessionId,
            codex_subagent_thread_id: currentThreadId,
            order: 'oldest',
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {})
          },
          30_000,
          controller.signal
        )

        if (cancelled) {
          return
        }

        if (page.available !== true) {
          setTrace({ ...EMPTY_TRACE, unavailable: true })

          return
        }

        const incoming = Array.isArray(page.rows) ? page.rows.filter(isRecord) : []
        // The transcript cursor guarantees non-overlapping pages. Keep every row as returned:
        // native tool calls often share timestamps and have no durable row_id, so guessed keys
        // can collapse distinct calls and their results.
        rows = page.reset ? incoming : [...rows, ...incoming]
        cursor = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : undefined
        const running = page.running === true
        const shouldDrainPage = incoming.length > 0 && Boolean(cursor)

        setTrace({ error: false, loading: false, rows, unavailable: false, running })

        // Drain any non-empty page before stopping. The backend may cap a page below `limit`
        // at its byte budget, so row count alone cannot mean the cursor reached the end. An
        // empty page is the boundary between paging and live polling for oldest-order reads.
        if (running || shouldDrainPage) {
          timer = window.setTimeout(() => void fetchPage(), shouldDrainPage ? 0 : LIVE_REFRESH_MS)
        }
      } catch {
        if (!cancelled) {
          setTrace(previous => ({ ...previous, error: true, loading: false }))
        }
      } finally {
        inFlight = false

        if (requestController === controller) {
          requestController = undefined
        }
      }
    }

    void fetchPage()

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchPage()
      }
    }

    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      cancelled = true
      requestController?.abort()

      if (timer !== undefined) {
        window.clearTimeout(timer)
      }

      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [currentThreadId, paneVisible, parentSessionId, refreshKey])

  const status = currentActivity.kind ? copy.kinds[currentActivity.kind] : copy.unknownKind

  const meta = [
    subagentRouteLabel(currentActivity.model, currentActivity.reasoningEffort, {
      model: t.settings.sections.model,
      effort: t.shell.modelOptions.effort,
      unknown: t.modelPicker.unknown
    })
  ]

  const openNestedTrace = (nestedActivity: ActivityData) => {
    const threadId = nestedActivity.agentThreadId

    if (!threadId || threadId === currentThreadId) {
      return
    }

    setTrace({ ...EMPTY_TRACE, loading: true })
    setTraceStack(stack => [...stack, { ...nestedActivity, agentThreadId: threadId }])
  }

  const returnToParentTrace = () => {
    setTrace({ ...EMPTY_TRACE, loading: true })
    setTraceStack(stack => stack.slice(0, -1))
  }

  return (
    <section
      aria-labelledby={headingId}
      className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-2 p-3 text-left"
      data-codex-subagent-trace=""
    >
      <header className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <h2
            className="text-sm font-semibold text-(--ui-text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
          >
            {codexTraceTitle(copy.traceTitle, status)}
          </h2>
          <p className="mt-1 text-xs text-(--ui-text-tertiary)">
            {meta.length > 0 ? `${copy.traceDescription} ${meta.join(' · ')}` : copy.traceDescription}
          </p>
        </div>
        <Button onClick={close} size="xs" type="button" variant="secondary">
          {t.common.close}
        </Button>
      </header>

      <div className="grid min-h-0 gap-2 overflow-y-auto overscroll-y-contain">
        {trace.loading && trace.rows.length === 0 && (
          <p className="text-sm text-(--ui-text-tertiary)">{copy.loading}</p>
        )}
        {trace.unavailable && <p className="text-sm text-(--ui-text-tertiary)">{copy.traceUnavailable}</p>}
        {trace.error && (
          <p className="text-sm text-destructive" role="alert">
            {copy.loadFailed}
          </p>
        )}
        {!trace.loading && !trace.unavailable && !trace.error && trace.rows.length === 0 && (
          <p className="text-sm text-(--ui-text-tertiary)">{trace.running ? copy.waiting : copy.empty}</p>
        )}
        <SubagentTraceRows onOpenNested={openNestedTrace} rows={trace.rows} />
        {trace.running && trace.rows.length > 0 && (
          <p className="text-xs text-(--ui-text-tertiary)" role="status">
            {copy.updating}
          </p>
        )}
      </div>

      <footer className="flex flex-row justify-end gap-2">
        {traceStack.length > 1 && (
          <Button onClick={returnToParentTrace} type="button" variant="secondary">
            {copy.backToParent}
          </Button>
        )}
        {(trace.error || trace.unavailable) && (
          <Button onClick={() => setRefreshKey(key => key + 1)} type="button" variant="secondary">
            {copy.retry}
          </Button>
        )}
      </footer>
    </section>
  )
}

/** Open (or re-front) this Codex child's trace tab in the right-hand side panel. Keyed by the
 *  child's own thread id, which no compression of the parent can change. `owner` is the chat that
 *  opened the tab, captured here so the panel never reads whichever chat is focused later. */
export function openCodexSubagentTrace({
  activity,
  owner,
  title
}: {
  activity: ReadableActivity
  owner: SubagentPaneOwner
  title: string
}): void {
  openSubagentPane({
    id: `hermes:subagent:codex:${activity.agentThreadId}`,
    render: close => <CodexSubagentTraceView close={close} owner={owner} root={activity} />,
    tabLead: () => <Codicon name="agent" size="0.8125rem" />,
    title
  })
}
