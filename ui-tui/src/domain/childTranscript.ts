import type { ChildChatEntry } from '../types.js'

/** The `session.transcript` row shape the child chat consumes (see
 * `apps/shared/src/gateway-contract.generated.ts::StoredTranscriptRow`). Kept
 * structural + permissive: unknown-gateway rows and the projection's extra
 * assistant sidecars must pass through without breaking the chat. */
export interface ChildTranscriptRow {
  args?: Record<string, unknown> | null
  content?: unknown
  context?: string | null
  display_kind?: string | null
  display_metadata?: unknown
  name?: string | null
  reasoning?: string | null
  reasoning_content?: string | null
  role?: string | null
  row_id?: number | null
  row_kind?: 'compaction' | 'message' | null
  text?: string | null
  timestamp?: number | null
  tool_call_id?: string | null
  truncated?: boolean | null
}

/** A row identity for page-merge dedup: the durable stored row id when the
 * read carries one, else a content fingerprint. Stable across polls because
 * both inputs come from the same stored row. */
const rowIdentity = (row: ChildTranscriptRow, index: number): string => {
  if (typeof row.row_id === 'number' && Number.isSafeInteger(row.row_id) && row.row_id > 0) {
    return `r${row.row_id}`
  }

  const kind = row.row_kind === 'compaction' ? 'c' : (row.role ?? 'u')
  const stamp = typeof row.timestamp === 'number' && row.timestamp > 0 ? Math.round(row.timestamp) : ''
  const head = `${row.name ?? ''}|${typeof row.text === 'string' ? row.text.slice(0, 128) : ''}`

  return `x${kind}:${stamp}:${index}:${head}`
}

const assistantReasoning = (row: ChildTranscriptRow): string | undefined => {
  if (typeof row.reasoning === 'string' && row.reasoning.length > 0) {
    return row.reasoning
  }

  return typeof row.reasoning_content === 'string' && row.reasoning_content.length > 0
    ? row.reasoning_content
    : undefined
}

/** A terminal tool's stored result envelope (`{"output", "exit_code", "error"}`,
 *  `tools/terminal_tool_result.py` / `terminal_tool._error_json`). Its raw JSON is a
 *  protocol body, not something a reader wants to see: the child chat shows the output. */
const terminalEnvelopeText = (value: unknown): string | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }

  const record = value as Record<string, unknown>

  if (typeof record.output !== 'string' || (!('exit_code' in record) && !('error' in record))) {
    return undefined
  }

  const parts: string[] = []

  if (record.output) {
    parts.push(record.output)
  }

  const error = typeof record.error === 'string' ? record.error.trim() : ''

  if (error && !record.output.includes(error)) {
    parts.push(error)
  }

  const exit = record.exit_code

  if (typeof exit === 'number' && Number.isFinite(exit) && exit !== 0) {
    parts.push(`[exit ${exit}]`)
  }

  return parts.length ? parts.join('\n') : undefined
}

/** A tool result body the chat can show. The gateway's child read already
 * redacts and bounds it (`include_tool_results`); non-text content shapes ride
 * as their JSON form so the chat never renders `[object Object]`. A terminal
 * envelope is unwrapped to its readable output first. */
export const toolResultText = (content: unknown): string | undefined => {
  if (typeof content === 'string') {
    if (!content.length) {
      return undefined
    }

    // Stored tool content is usually the tool's JSON result string.
    try {
      const readable = terminalEnvelopeText(JSON.parse(content))

      if (readable !== undefined) {
        return readable
      }
    } catch {
      // Not JSON: it is the tool's own text output.
    }

    return content
  }

  const readable = terminalEnvelopeText(content)

  if (readable !== undefined) {
    return readable
  }

  if (content == null) {
    return undefined
  }

  try {
    const asJson = JSON.stringify(content, null, 2)

    return asJson && asJson !== '""' ? asJson : undefined
  } catch {
    return undefined
  }
}

const toToolEntry = (r: ChildTranscriptRow, id: string, createdAt?: number): ChildChatEntry => ({
  createdAt,
  id,
  isError: false,
  role: 'tool',
  toolArgs: r.args ?? undefined,
  toolCallId: r.tool_call_id ?? undefined,
  toolName: r.name ?? 'tool',
  toolResult: toolResultText(r.content),
  truncated: Boolean(r.truncated)
})

/** An assistant/user/system row, null when it has nothing to show (an empty or hidden row). */
const toMessageEntry = (r: ChildTranscriptRow, id: string, createdAt?: number): ChildChatEntry | null => {
  const text = typeof r.text === 'string' ? r.text : ''

  if (r.role === 'assistant') {
    const reasoning = assistantReasoning(r)

    // Keep reasoning-only responses: the child thought without replying.
    return text || reasoning ? { createdAt, id, reasoning, role: 'assistant', text, truncated: Boolean(r.truncated) } : null
  }

  // Hidden scaffolding rows (display_kind 'hidden', [System: markers) are already filtered
  // by the gateway projection; a residual hidden kind is skipped here so the chat never
  // shows model-facing wrapper text.
  if ((r.role !== 'user' && r.role !== 'system') || !text || r.display_kind === 'hidden') {
    return null
  }

  return { createdAt, id, role: r.role, text, truncated: Boolean(r.truncated) }
}

/** One `session.transcript` row → its chat entry, or null for a row with nothing to show. */
const toEntry = (row: unknown, index: number): ChildChatEntry | null => {
  if (!row || typeof row !== 'object') {
    return null
  }

  const r = row as ChildTranscriptRow
  const id = rowIdentity(r, index)
  const createdAt =
    typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) && r.timestamp > 0 ? r.timestamp : undefined

  if (r.row_kind === 'compaction') {
    return { createdAt, id, role: 'system', text: r.text ?? '', truncated: Boolean(r.truncated) }
  }

  return r.role === 'tool' ? toToolEntry(r, id, createdAt) : toMessageEntry(r, id, createdAt)
}

/** `session.transcript` rows (oldest first) → chronological chat entries.
 * Unlike `toTranscriptMessages` this is a CHILD projection: assistant rows
 * keep their reasoning sidecar even when their text is empty (a reasoning-only
 * response), tool rows keep their full redacted args and (with the child read's
 * `include_tool_results`) result body, and nothing is folded into trails.
 * Whitespace and newlines stay verbatim. */
export const toChildChatEntries = (rows: unknown): ChildChatEntry[] => {
  if (!Array.isArray(rows)) {
    return []
  }

  const entries: ChildChatEntry[] = []

  for (let i = 0; i < rows.length; i++) {
    const entry = toEntry(rows[i], i)

    if (entry) {
      entries.push(entry)
    }
  }

  return entries
}

/** `persisted` is one completed response's body that the live delta lane may
 * already hold a prefix of. Returns the live stream minus that covered prefix
 * (verbatim, in order), or null when the persisted body does not match the
 * live lane — the caller then decides between keeping or resetting the lane. */
export const stripLiveCovered = (live: string, persisted: string): null | string => {
  if (!persisted) {
    return live
  }

  if (live.startsWith(persisted)) {
    return live.slice(persisted.length)
  }

  return null
}
