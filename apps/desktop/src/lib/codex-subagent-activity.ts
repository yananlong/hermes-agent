import type { ChatMessage } from './chat-messages/types'

export const CODEX_SUBAGENT_ACTIVITY_TOOL = 'codex_subagent_activity'

export type CodexSubagentActivityKind = 'completed' | 'interacted' | 'interrupted' | 'started'

export interface CodexSubagentActivity {
  agentThreadId?: string
  kind?: CodexSubagentActivityKind
  model?: string
  provider?: string
  reasoningEffort?: string
}

export interface LegacyCodexActivitySegment {
  activity: CodexSubagentActivity
  id: string
  type: 'activity'
}

export interface LegacyCodexTextSegment {
  text: string
  type: 'text'
}

export type LegacyCodexSegment = LegacyCodexActivitySegment | LegacyCodexTextSegment

const ACTIVITY_KINDS = new Set<CodexSubagentActivityKind>(['started', 'interacted', 'interrupted', 'completed'])
const LEGACY_MARKER = /^\[codex subAgentActivity\][ \t]+(.+)$/gm

const recordOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null

function stringField(record: Record<string, unknown>, names: string[], maxLength = 256): string | undefined {
  for (const name of names) {
    const value = record[name]

    if (typeof value === 'string' && value.trim()) {
      return value.trim().slice(0, maxLength)
    }
  }

  return undefined
}

export function codexSubagentActivityFromArgs(value: unknown): CodexSubagentActivity {
  let parsed = value

  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return {}
    }
  }

  const record = recordOf(parsed)

  if (!record) {
    return {}
  }

  const rawKind = stringField(record, ['kind', 'status'])

  const kind =
    rawKind && ACTIVITY_KINDS.has(rawKind as CodexSubagentActivityKind)
      ? (rawKind as CodexSubagentActivityKind)
      : undefined

  const agentThreadId = stringField(record, ['agent_thread_id', 'agentThreadId', 'thread_id', 'threadId'])
  const route = recordOf(record.route)
  const source = route ?? record
  const model = stringField(source, ['model'], 128)
  const provider = stringField(source, ['provider'], 128)
  const reasoningEffort =
    stringField(source, ['reasoning_effort', 'reasoningEffort'], 64) ||
    (!route ? stringField(record, ['effort'], 64) : undefined)

  return {
    ...(kind ? { kind } : {}),
    ...(agentThreadId ? { agentThreadId } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  }
}

export interface CodexSubagentActivityRow {
  activity: CodexSubagentActivity
  /** The native index names this child independently of transcript paging. */
  indexed?: boolean
  timestamp?: number
}

function activityRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }

  return recordOf(value)
}

function hasRouteObject(value: unknown): boolean {
  const record = activityRecord(value)

  return record !== null && recordOf(record.route) !== null
}

function mergeCodexActivity(
  previous: CodexSubagentActivity,
  current: CodexSubagentActivity,
  routePresent: boolean,
  previousRouteAuthoritative: boolean
): CodexSubagentActivity {
  if (routePresent) {
    return current
  }
  if (previousRouteAuthoritative) {
    return {
      ...current,
      model: previous.model,
      provider: previous.provider,
      reasoningEffort: previous.reasoningEffort
    }
  }

  return {
    ...current,
    model: current.model ?? previous.model,
    provider: current.provider ?? previous.provider,
    reasoningEffort: current.reasoningEffort ?? previous.reasoningEffort
  }
}

export function codexSubagentActivitiesFromMessages(messages: readonly ChatMessage[]): CodexSubagentActivityRow[] {
  const rows: CodexSubagentActivityRow[] = []
  const byThread = new Map<string, { index: number; routeAuthoritative: boolean }>()

  for (const message of messages) {
    if (message.hidden || message.interim) {
      continue
    }

    for (const part of message.parts) {
      if (part.type !== 'tool-call' || part.toolName !== CODEX_SUBAGENT_ACTIVITY_TOOL) {
        continue
      }

      const activity = codexSubagentActivityFromArgs(part.args)
      const current: CodexSubagentActivityRow = { activity, timestamp: part.timestamp }
      const threadId = activity.agentThreadId
      if (!threadId) {
        continue
      }

      const routePresent = hasRouteObject(part.args)
      const previous = byThread.get(threadId)
      if (!previous) {
        byThread.set(threadId, { index: rows.length, routeAuthoritative: routePresent })
        rows.push(current)
        continue
      }

      rows[previous.index] = {
        ...current,
        activity: mergeCodexActivity(
          rows[previous.index]!.activity,
          activity,
          routePresent,
          previous.routeAuthoritative
        )
      }
      byThread.set(threadId, { ...previous, routeAuthoritative: previous.routeAuthoritative || routePresent })
    }
  }

  return rows
}

/** Keep indexed children across transcript windows, overlaying their known lifecycle events. */
export function mergeCodexSubagentRoster(
  roster: readonly CodexSubagentActivity[],
  transcript: readonly CodexSubagentActivityRow[]
): CodexSubagentActivityRow[] {
  const rows = new Map<string | undefined, CodexSubagentActivityRow>(
    roster.map(activity => [activity.agentThreadId, { activity, indexed: true }])
  )

  for (const row of transcript) {
    const id = row.activity.agentThreadId
    const indexed = rows.get(id)?.activity
    rows.set(id, {
      ...row,
      indexed: Boolean(indexed),
      activity: {
        ...row.activity,
        model: row.activity.model ?? indexed?.model,
        reasoningEffort: row.activity.reasoningEffort ?? indexed?.reasoningEffort
      }
    })
  }

  return [...rows.values()]
}

function legacyActivitySegment(raw: string, index: number): LegacyCodexActivitySegment | null {
  let value: unknown

  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }

  const record = recordOf(value)

  if (!record) {
    return null
  }

  const activity = codexSubagentActivityFromArgs(record)
  if (!activity.agentThreadId) {
    return null
  }
  const id = stringField(record, ['id'], 128)

  return {
    type: 'activity',
    id: id ? `codex_subAgentActivity_${id}` : `codex_subAgentActivity_legacy_${index}`,
    activity
  }
}

/** Turn the old opaque Codex line into a display segment while leaving every other byte visible. */
export function splitLegacyCodexSubagentActivity(text: string): LegacyCodexSegment[] {
  const out: LegacyCodexSegment[] = []
  let cursor = 0
  let match: RegExpExecArray | null

  LEGACY_MARKER.lastIndex = 0

  while ((match = LEGACY_MARKER.exec(text))) {
    const activity = legacyActivitySegment(match[1], out.length)

    if (!activity) {
      continue
    }

    if (match.index > cursor) {
      out.push({ type: 'text', text: text.slice(cursor, match.index) })
    }

    out.push(activity)
    cursor = match.index + match[0].length
  }

  if (cursor === 0) {
    return [{ type: 'text', text }]
  }

  if (cursor < text.length) {
    out.push({ type: 'text', text: text.slice(cursor) })
  }

  return out
}
