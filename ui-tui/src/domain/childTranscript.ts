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
 *  protocol body, not something a reader wants to see: show output and status details. */
export interface ToolResultDetails {
  error?: boolean
  exitCode?: number
  succeeded?: boolean
  text?: string
}

/** Extra envelope fields (`status`, `duration_ms`, ...) as readable `label: value` lines. */
function terminalExtraLines(record: Record<string, unknown>): string[] {
  const lines: string[] = []

  for (const [key, extra] of Object.entries(record)) {
    if (key === 'output' || key === 'error' || key === 'exit_code' || extra == null || extra === '') {
      continue
    }

    const label = key.replaceAll('_', ' ')
    let text: string

    try {
      text = typeof extra === 'string' ? extra : (JSON.stringify(extra, null, 2) ?? String(extra))
    } catch {
      text = String(extra)
    }

    lines.push(`${label}: ${text}`)
  }

  return lines
}

/** The envelope's error text, trimmed; '' when absent or non-string. */
const terminalErrorText = (record: Record<string, unknown>): string =>
  typeof record.error === 'string' ? record.error.trim() : ''

/** `error` as one body part: its text when the output does not already carry it, else its JSON form. */
function terminalErrorPart(record: Record<string, unknown>, output: string): string | undefined {
  const error = terminalErrorText(record)

  if (error && !output.includes(error)) {
    return error
  }

  if (record.error != null && record.error !== false && typeof record.error !== 'string') {
    return `error: ${JSON.stringify(record.error, null, 2) ?? String(record.error)}`
  }

  return undefined
}

/** The exit-status part, when the envelope carries a nonzero or non-numeric exit code. */
function terminalExitPart(record: Record<string, unknown>, exitCode: number | undefined): string | undefined {
  if (exitCode !== undefined && exitCode !== 0) {
    return `[exit ${exitCode}]`
  }

  if (exitCode === undefined && record.exit_code != null) {
    return `exit code: ${String(record.exit_code)}`
  }

  return undefined
}

/** Whether the envelope reports a failed command. */
function terminalFailed(record: Record<string, unknown>, exitCode: number | undefined, error: string): boolean {
  const status = typeof record.status === 'string' ? record.status.toLowerCase() : ''
  const hasError = typeof record.error === 'string' ? error.length > 0 : Boolean(record.error)
  const explainedExit = typeof record.exit_code_meaning === 'string' && record.exit_code_meaning.trim().length > 0

  return (
    hasError ||
    (exitCode !== undefined && exitCode !== 0 && !explainedExit) ||
    ['error', 'failed', 'blocked'].includes(status)
  )
}

const terminalEnvelope = (value: unknown): ToolResultDetails | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }

  const record = value as Record<string, unknown>

  if (typeof record.output !== 'string' || (!('exit_code' in record) && !('error' in record))) {
    return undefined
  }

  const output = record.output
  const parts: string[] = []

  if (output) {
    parts.push(output)
  }

  const error = terminalErrorText(record)
  const errorPart = terminalErrorPart(record, output)

  if (errorPart !== undefined) {
    parts.push(errorPart)
  }

  const exit = record.exit_code
  const exitCode = typeof exit === 'number' && Number.isFinite(exit) ? exit : undefined
  const exitPart = terminalExitPart(record, exitCode)

  if (exitPart !== undefined) {
    parts.push(exitPart)
  }

  parts.push(...terminalExtraLines(record))

  const failed = terminalFailed(record, exitCode, error)

  return {
    ...(exitCode !== undefined && { exitCode }),
    ...(failed && { error: true }),
    ...(exitCode !== undefined && { succeeded: exitCode === 0 && !failed }),
    text: parts.join('\n')
  }
}

const RESULT_METADATA_LABELS: Record<string, string> = {
  _meta: 'Result metadata',
  structuredContent: 'Structured result'
}

const isTextBlock = (block: unknown): block is Record<string, unknown> =>
  Boolean(block && typeof block === 'object' && !Array.isArray(block)) &&
  (block as Record<string, unknown>).type === 'text' &&
  typeof (block as Record<string, unknown>).text === 'string'

/** The block lists a result body may carry: the value itself, `content`, `output`, or a direct
 *  text block. The first list holding a text block is the one rendered. */
function contentCandidates(
  value: unknown,
  record: Record<string, unknown> | undefined
): { blocks: unknown[]; source?: string }[] {
  const candidates: { blocks: unknown[]; source?: string }[] = []

  if (Array.isArray(value)) {
    candidates.push({ blocks: value })
  } else if (record) {
    if (Array.isArray(record.content)) {
      candidates.push({ blocks: record.content, source: 'content' })
    }

    if (Array.isArray(record.output)) {
      candidates.push({ blocks: record.output, source: 'output' })
    }

    if (isTextBlock(record)) {
      candidates.push({ blocks: [record], source: 'direct' })
    }
  }

  return candidates
}

/** `Text metadata:` lines for the annotations carried beside each text block. */
function annotatedBlockParts(textBlocks: Record<string, unknown>[]): string[] {
  const parts: string[] = []

  for (const block of textBlocks) {
    const annotations = Object.fromEntries(Object.entries(block).filter(([key]) => key !== 'type' && key !== 'text'))

    if (Object.keys(annotations).length) {
      parts.push(`Text metadata:\n${JSON.stringify(annotations, null, 2)}`)
    }
  }

  return parts
}

/** `label:` + body lines for the record's own metadata fields (the rendered block list's source
 *  and the error flags are excluded). */
function recordMetadataParts(record: Record<string, unknown>, source: string | undefined): string[] {
  const parts: string[] = []

  for (const [key, metadata] of Object.entries(record)) {
    if (
      key === source ||
      key === 'isError' ||
      key === 'is_error' ||
      (source === 'direct' && (key === 'type' || key === 'text' || key === 'annotations')) ||
      metadata == null
    ) {
      continue
    }

    const label = RESULT_METADATA_LABELS[key] ?? `${key.replace(/([A-Z])/g, ' $1').replaceAll('_', ' ')}: `
    const body = typeof metadata === 'string' ? metadata : (JSON.stringify(metadata, null, 2) ?? String(metadata))
    parts.push(`${label}${label.endsWith(': ') ? '' : ':'}\n${body}`)
  }

  return parts
}

const typedTextResult = (value: unknown): ToolResultDetails | undefined => {
  const record =
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  const candidates = contentCandidates(value, record)
  const candidate = candidates.find(({ blocks }) => blocks.some(isTextBlock))

  if (!candidate) {
    return undefined
  }

  const { blocks, source } = candidate
  const textBlocks = blocks.filter(isTextBlock)

  const parts = textBlocks.map(block => String(block.text))
  const additionalBlocks = blocks.filter(block => !textBlocks.includes(block as Record<string, unknown>))

  if (additionalBlocks.length) {
    parts.push(`Additional content:\n${JSON.stringify(additionalBlocks, null, 2) ?? String(additionalBlocks)}`)
  }

  parts.push(...annotatedBlockParts(textBlocks))

  if (record) {
    parts.push(...recordMetadataParts(record, source))
  }

  const error = record?.isError === true || record?.is_error === true || Boolean(record?.error)

  return { ...(error && { error: true, succeeded: false }), text: parts.join('\n') }
}

/** A tool result body the chat can show. The gateway's child read already
 * redacts and bounds it (`include_tool_results`); non-text content shapes ride
 * as their JSON form so the chat never renders `[object Object]`. A terminal
 * envelope is unwrapped to its readable output first. */
export const toolResultDetails = (content: unknown): ToolResultDetails => {
  if (typeof content === 'string') {
    if (!content.length) {
      return {}
    }

    // Stored tool content is usually the tool's JSON result string.
    try {
      const parsed = JSON.parse(content)
      const readable = terminalEnvelope(parsed) ?? typedTextResult(parsed)

      if (readable !== undefined) {
        return readable
      }
    } catch {
      // Not JSON: it is the tool's own text output.
    }

    return { text: content }
  }

  const readable = terminalEnvelope(content) ?? typedTextResult(content)

  if (readable !== undefined) {
    return readable
  }

  if (content == null) {
    return {}
  }

  try {
    const asJson = JSON.stringify(content, null, 2)

    return asJson && asJson !== '""' ? { text: asJson } : {}
  } catch {
    return { text: String(content) }
  }
}

/** A tool result body the chat can show. Terminal envelopes are unwrapped without
 * treating an empty successful command as its raw protocol JSON. */
export const toolResultText = (content: unknown): string | undefined => toolResultDetails(content).text

const toToolEntry = (r: ChildTranscriptRow, id: string, createdAt?: number): ChildChatEntry => {
  const result = toolResultDetails(r.content)

  return {
    createdAt,
    id,
    isError: result.error === true,
    role: 'tool',
    toolArgs: r.args ?? undefined,
    toolCallId: r.tool_call_id ?? undefined,
    toolComplete: r.content != null,
    toolContext: r.context ?? undefined,
    toolExitCode: result.exitCode,
    toolName: r.name ?? 'tool',
    toolPaired: Boolean(r.tool_call_id || r.args),
    toolResult: result.text,
    toolSucceeded: result.succeeded,
    truncated: Boolean(r.truncated)
  }
}

/** An assistant/user/system row, null when it has nothing to show (an empty or hidden row). */
const toMessageEntry = (r: ChildTranscriptRow, id: string, createdAt?: number): ChildChatEntry | null => {
  const text = typeof r.text === 'string' ? r.text : ''

  if (r.role === 'assistant') {
    const reasoning = assistantReasoning(r)

    // Keep reasoning-only responses: the child thought without replying.
    return text || reasoning
      ? { createdAt, id, reasoning, role: 'assistant', text, truncated: Boolean(r.truncated) }
      : null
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
