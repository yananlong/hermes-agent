'use client'

/**
 * The one read-only viewer for a stored subagent transcript, plus the stored read behind it.
 *
 * Two children arrive here: a Codex child thread (`session.transcript` with
 * `codex_subagent_thread_id`, paged live by `codex-subagent-panel`) and a native Hermes child
 * whose live tail is gone or was never available (`session.transcript` by its own session id).
 * Both render through `SubagentTraceRows`, and private trace fields are dropped before display.
 */

import { type FC, useEffect, useMemo, useState } from 'react'

import { MarkdownTextContent } from '@/components/assistant-ui/markdown-text'
import { SCAFFOLD_META_CLASS } from '@/components/chat/scaffold-row'
import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { useI18n } from '@/i18n'
import { type ChatMessage, type ChatMessagePart, toChatMessages } from '@/lib/chat-messages'
import {
  type CodexSubagentActivity as ActivityData,
  CODEX_SUBAGENT_ACTIVITY_TOOL,
  codexSubagentActivityFromArgs
} from '@/lib/codex-subagent-activity'
import { displayModelName } from '@/lib/model-status-label'
import { cn } from '@/lib/utils'
import { $gateway } from '@/store/gateway'
import { requestForOwnedSession } from '@/store/session-states'
import type { SessionMessage } from '@/types/hermes'

const STORED_PAGE_SIZE = 100
const MAX_TRACE_VALUE_CHARS = 65_536
const PRIVATE_TRACE_KEYS = /(?:encrypted|agent.?thread.?id|thread.?id|agent.?path|receiver.?thread.?ids)/i

interface StoredPage {
  next_cursor?: null | string
  reset?: boolean
  rows?: unknown[]
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The ambient socket as a requester: `requestForOwnedSession` routes the call to the owner. */
export async function ambientRequest<T>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<T> {
  const gateway = $gateway.get()

  if (!gateway) {
    throw new Error('Gateway unavailable')
  }

  return gateway.request<T>(method, params, timeoutMs, signal)
}

function sessionMessages(rows: Record<string, unknown>[]): SessionMessage[] {
  return rows.map(row => ({
    ...row,
    content: row.content ?? row.text ?? '',
    role: (row.role === 'user' || row.role === 'tool' || row.role === 'system'
      ? row.role
      : 'assistant') as SessionMessage['role']
  })) as SessionMessage[]
}

function safeTraceValue(value: unknown, depth = 0): unknown {
  if (depth > 12) {
    return '[nested detail omitted]'
  }

  if (Array.isArray(value)) {
    return value.map(item => safeTraceValue(item, depth + 1))
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !PRIVATE_TRACE_KEYS.test(key))
        .map(([key, child]) => [key, safeTraceValue(child, depth + 1)])
    )
  }

  return value
}

function traceValue(value: unknown): string {
  const safeValue = safeTraceValue(value)
  let text: string

  if (typeof safeValue === 'string') {
    const trimmed = safeValue.trim()

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)

        text = parsed && typeof parsed === 'object' ? JSON.stringify(safeTraceValue(parsed), null, 2) : safeValue
      } catch {
        text = safeValue
      }
    } else {
      text = safeValue
    }
  } else {
    try {
      text = JSON.stringify(safeValue, null, 2) ?? String(safeValue)
    } catch {
      text = String(safeValue)
    }
  }

  return text.length > MAX_TRACE_VALUE_CHARS ? `${text.slice(0, MAX_TRACE_VALUE_CHARS)}\n[display truncated]` : text
}

function TraceToolPart({
  onOpenNested,
  part
}: {
  onOpenNested?: (activity: ActivityData) => void
  part: Extract<ChatMessagePart, { type: 'tool-call' }>
}) {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity

  const nestedActivity =
    part.toolName === CODEX_SUBAGENT_ACTIVITY_TOOL ? codexSubagentActivityFromArgs(part.args) : undefined

  const nestedStatus = nestedActivity?.kind ? copy.kinds[nestedActivity.kind] : copy.unknownKind

  const nestedMeta = [
    nestedActivity?.model ? displayModelName(nestedActivity.model) : '',
    nestedActivity?.reasoningEffort
  ].filter(Boolean)

  return (
    <div className="mt-2 min-w-0 rounded-lg border border-(--ui-stroke-tertiary) px-3 py-2" data-trace-tool="">
      {nestedActivity?.agentThreadId && onOpenNested ? (
        <button
          aria-label={copy.openTrace}
          className="flex w-full min-w-0 items-center gap-2 text-left text-sm font-medium text-(--ui-text-secondary) hover:text-(--ui-text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenNested(nestedActivity)}
          type="button"
        >
          <span className="truncate">{copy.openTrace}</span>
          <span className={SCAFFOLD_META_CLASS}>{nestedStatus}</span>
          {nestedMeta.length > 0 && (
            <span className={cn(SCAFFOLD_META_CLASS, 'hidden sm:inline')}>{nestedMeta.join(' · ')}</span>
          )}
          <span aria-hidden className="ml-auto shrink-0 text-(--ui-text-tertiary)">
            ↗
          </span>
        </button>
      ) : (
        <div className="text-sm font-medium text-(--ui-text-secondary)">
          {part.toolName}
          {part.isError ? <span className="ml-2 text-destructive">{t.assistant.tool.statusError}</span> : null}
        </div>
      )}
      {part.args !== undefined && (
        <details className="mt-2 min-w-0">
          <summary className="cursor-pointer text-xs text-(--ui-text-tertiary)">{copy.arguments}</summary>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-black/5 p-2 font-mono text-xs dark:bg-white/5">
            {traceValue(part.args)}
          </pre>
        </details>
      )}
      {part.result !== undefined && part.result !== '' && (
        <details className="mt-2 min-w-0">
          <summary className="cursor-pointer text-xs text-(--ui-text-tertiary)">{copy.result}</summary>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-black/5 p-2 font-mono text-xs dark:bg-white/5">
            {traceValue(part.result)}
          </pre>
        </details>
      )}
    </div>
  )
}

function TraceMessage({
  assistantRole,
  message,
  onOpenNested
}: {
  assistantRole?: string
  message: ChatMessage
  onOpenNested?: (activity: ActivityData) => void
}) {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity

  const role =
    message.role === 'user'
      ? copy.userRole
      : message.role === 'system'
        ? copy.systemRole
        : (assistantRole ?? copy.assistantRole)

  return (
    <article className="min-w-0 rounded-lg border border-(--ui-stroke-tertiary) px-3 py-2.5" data-trace-message="">
      <h3 className="mb-2 text-xs font-semibold text-(--ui-text-secondary)">{role}</h3>
      {message.parts.map((part, index) => {
        if (part.type === 'text') {
          return <MarkdownTextContent isRunning={false} key={`${message.id}:${index}`} text={part.text} />
        }

        if (part.type === 'reasoning') {
          return (
            <details className="mb-2 rounded-md bg-black/5 px-2.5 py-2 dark:bg-white/5" key={`${message.id}:${index}`}>
              <summary className="cursor-pointer text-xs font-medium text-(--ui-text-tertiary)">
                {copy.reasoningSummary}
              </summary>
              <div className="mt-2">
                <MarkdownTextContent isRunning={false} text={part.text} />
              </div>
            </details>
          )
        }

        if (part.type === 'tool-call') {
          return <TraceToolPart key={`${message.id}:${index}`} onOpenNested={onOpenNested} part={part} />
        }

        return null
      })}
    </article>
  )
}

export function traceMessages(rows: Record<string, unknown>[]): ChatMessage[] {
  return toChatMessages(sessionMessages(rows))
}

/** Read-only stored rows: what a finished child's transcript is painted with. */
export const SubagentTraceRows: FC<{
  assistantRole?: string
  onOpenNested?: (activity: ActivityData) => void
  rows: Record<string, unknown>[]
}> = ({ assistantRole, onOpenNested, rows }) => {
  const messages = useMemo(() => traceMessages(rows), [rows])

  return (
    <>
      {messages.map(message => (
        <TraceMessage assistantRole={assistantRole} key={message.id} message={message} onOpenNested={onOpenNested} />
      ))}
    </>
  )
}

/**
 * A native child's OWN stored transcript, read by its session id through the parent's owner (the
 * child has no routable owner of its own) and painted read-only — the fallback for a child whose
 * live tail is over: `subagent.tail` answers `available: false` once it ends.
 */
export const StoredSubagentTranscript: FC<{ parentSessionId: null | string; sessionId: null | string }> = ({
  parentSessionId,
  sessionId
}) => {
  const { t } = useI18n()
  const paneVisible = usePaneVisible()
  const [rows, setRows] = useState<Record<string, unknown>[]>([])
  const [status, setStatus] = useState<'error' | 'loading' | 'ready'>('loading')

  useEffect(() => {
    if (!parentSessionId || !sessionId || !paneVisible) {
      return
    }

    let cancelled = false
    let cursor: string | undefined
    let collected: Record<string, unknown>[] = []

    setRows([])
    setStatus('loading')

    const readNext = async (): Promise<void> => {
      try {
        const page = await requestForOwnedSession<StoredPage>(
          parentSessionId,
          ambientRequest,
          'session.transcript',
          {
            session_id: sessionId,
            order: 'oldest',
            limit: STORED_PAGE_SIZE,
            ...(cursor ? { cursor } : {})
          },
          30_000
        )

        if (cancelled) {
          return
        }

        const incoming = Array.isArray(page.rows) ? page.rows.filter(isRecord) : []
        collected = page.reset ? incoming : [...collected, ...incoming]
        cursor = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : undefined
        setRows(collected)

        // An empty page is the end: a finished child writes nothing more.
        if (incoming.length > 0 && cursor) {
          await readNext()

          return
        }

        setStatus('ready')
      } catch {
        if (!cancelled) {
          setStatus('error')
        }
      }
    }

    void readNext()

    return () => {
      cancelled = true
    }
  }, [paneVisible, parentSessionId, sessionId])

  if (status === 'loading' && rows.length === 0) {
    return <p className="text-(--ui-text-tertiary)">{t.agents.waitingActivity}</p>
  }

  if (status === 'error' && rows.length === 0) {
    return (
      <p className="text-(--ui-text-tertiary)" role="alert">
        {t.agents.transcriptUnavailable}
      </p>
    )
  }

  return (
    <div className="grid min-w-0 gap-2">
      <SubagentTraceRows assistantRole={t.statusStack.subagent} rows={rows} />
    </div>
  )
}
