/** Convert already policy-filtered native display rows without losing tool or reasoning details. */
import { formatToolCall } from '../lib/text.js'
import type { LinkedToolActivity, Msg } from '../types.js'

import { toolResultDetails } from './childTranscript.js'
import { toTranscriptMessages } from './messages.js'

interface ToolCallEntry {
  activity: LinkedToolActivity
}

const CONTEXT_KEYS = ['command', 'cmd', 'query', 'url', 'path', 'file_path', 'filename', 'pattern', 'search'] as const

const displayValue = (value: unknown): string => {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2)
    } catch {
      return value
    }
  }

  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

const recordValue = (value: unknown): Record<string, unknown> | undefined => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }

  if (typeof value === 'string') {
    try {
      return recordValue(JSON.parse(value))
    } catch {
      return undefined
    }
  }

  return undefined
}

const contextFrom = (value: unknown): string => {
  const record = recordValue(value)

  for (const key of CONTEXT_KEYS) {
    if (typeof record?.[key] === 'string') {
      return record[key] as string
    }
  }

  return typeof value === 'string' ? value : ''
}

const callData = (raw: unknown): ToolCallEntry => {
  const call = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const fn = call.function && typeof call.function === 'object' ? (call.function as Record<string, unknown>) : {}
  const argumentValue = fn.arguments ?? call.arguments ?? call.args ?? raw
  const id = call.id ?? call.tool_call_id
  const name = typeof fn.name === 'string' ? fn.name : typeof call.name === 'string' ? call.name : 'tool'
  const args = argumentValue === undefined ? undefined : displayValue(argumentValue)

  return {
    activity: {
      ...(typeof id === 'string' && id.length > 0 && { callId: id }),
      args,
      complete: false,
      context: contextFrom(argumentValue),
      name,
      paired: false
    }
  }
}

const rowArgs = (row: Record<string, unknown>): unknown => {
  const args = row.args
  return args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0 ? undefined : args
}

const toolActivity = (
  name: unknown,
  context: unknown,
  args: unknown,
  content: unknown,
  callId: unknown,
  truncated: unknown
): LinkedToolActivity => {
  const result = toolResultDetails(content)
  const safeName = typeof name === 'string' && name ? name : 'tool'
  const safeContext = typeof context === 'string' && context ? context : contextFrom(args)

  return {
    ...(typeof callId === 'string' && callId.length > 0 && { callId }),
    ...(args !== undefined && args !== null && { args: displayValue(args) }),
    complete: true,
    context: safeContext,
    ...(result.error !== undefined && { error: result.error }),
    ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
    name: safeName,
    paired: false,
    ...(result.text !== undefined && { result: result.text }),
    ...(result.succeeded !== undefined && { succeeded: result.succeeded }),
    ...(truncated ? { truncated: true } : {})
  }
}

const activityMessage = (activity: LinkedToolActivity): Msg => ({
  linkedHistory: true,
  linkedTool: activity,
  role: 'tool',
  text: formatToolCall(activity.name, activity.context)
})

const isVisibleRow = (row: Record<string, unknown>): boolean => row.display_kind !== 'hidden'

/** Calls declared on visible assistant rows, indexed by their row and by call id. */
function collectToolCalls(rows: Record<string, unknown>[]) {
  const callsByRow = new Map<number, ToolCallEntry[]>()
  const callsById = new Map<string, ToolCallEntry[]>()

  for (const [rowIndex, row] of rows.entries()) {
    if (!isVisibleRow(row) || row.role !== 'assistant' || row.tool_calls == null) {
      continue
    }

    const rawCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [row.tool_calls]
    const entries = rawCalls.map(callData)
    callsByRow.set(rowIndex, entries)

    for (const entry of entries) {
      const id = entry.activity.callId

      if (id) {
        const queue = callsById.get(id) ?? []
        queue.push(entry)
        callsById.set(id, queue)
      }
    }
  }

  return { callsById, callsByRow }
}

/** Fill each call entry from its result row; returns the result rows that were consumed. */
function pairToolResults(
  rows: Record<string, unknown>[],
  callsById: Map<string, ToolCallEntry[]>
): Set<number> {
  const pairedResultRows = new Set<number>()

  for (const [rowIndex, row] of rows.entries()) {
    if (!isVisibleRow(row) || row.role !== 'tool') {
      continue
    }

    const id = typeof row.tool_call_id === 'string' ? row.tool_call_id : ''
    const entry = callsById.get(id)?.find(candidate => !candidate.activity.complete)

    if (!entry) {
      continue
    }

    const args = rowArgs(row) ?? entry.activity.args
    const result = toolResultDetails(row.content)

    entry.activity.args = args === undefined || args === null ? undefined : displayValue(args)
    entry.activity.complete = true
    entry.activity.context = typeof row.context === 'string' && row.context ? row.context : contextFrom(args)
    entry.activity.name = typeof row.name === 'string' && row.name ? row.name : entry.activity.name
    entry.activity.paired = true
    entry.activity.result = result.text
    entry.activity.truncated = Boolean(row.truncated)

    if (result.error !== undefined) {
      entry.activity.error = result.error
    }

    if (result.exitCode !== undefined) {
      entry.activity.exitCode = result.exitCode
    }

    if (result.succeeded !== undefined) {
      entry.activity.succeeded = result.succeeded
    }

    pairedResultRows.add(rowIndex)
  }

  return pairedResultRows
}

/** Pair calls with their result rows by call id before projecting the chronological window. */
const pairToolRows = (rows: Record<string, unknown>[]) => {
  const { callsById, callsByRow } = collectToolCalls(rows)

  return { callsByRow, pairedResultRows: pairToolResults(rows, callsById) }
}

export function toLinkedHistoryMessages(rows: Record<string, unknown>[]): Msg[] {
  const messages: Msg[] = []
  const { callsByRow, pairedResultRows } = pairToolRows(rows)

  for (const [rowIndex, row] of rows.entries()) {
    if (!isVisibleRow(row)) {
      continue
    }

    if (row.role === 'tool') {
      if (pairedResultRows.has(rowIndex)) {
        continue
      }

      const activity = toolActivity(row.name, row.context, rowArgs(row), row.content, row.tool_call_id, row.truncated)
      messages.push(activityMessage(activity))
      continue
    }

    const reasoning = row.reasoning ?? row.reasoning_content
    const normal = toTranscriptMessages([row])

    if (reasoning && normal.length === 0) {
      messages.push({ kind: 'trail', linkedHistory: true, role: 'system', text: '', thinking: displayValue(reasoning) })
    } else {
      messages.push(
        ...normal.map(message => ({
          ...message,
          linkedHistory: true,
          ...(reasoning ? { thinking: displayValue(reasoning) } : {})
        }))
      )
    }

    for (const entry of callsByRow.get(rowIndex) ?? []) {
      messages.push(activityMessage(entry.activity))
    }
  }

  return messages
}
