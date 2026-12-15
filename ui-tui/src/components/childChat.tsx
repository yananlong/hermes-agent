import { Box, Text } from '@hermes/ink'
import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import {
  $childChats,
  loadChildChat,
  pollChildChat,
  registerChildChat,
  releaseChildChat
} from '../app/childChatStore.js'
import type { GatewayClient } from '../gatewayClient.js'
import { useT } from '../i18n/useT.js'
import type { Theme } from '../theme.js'
import type { ChildChatEntry, LinkedToolActivity, SubagentProgress } from '../types.js'

import { ToolActivityRow } from './toolActivityRow.js'

/** Expanded child tool details stay bounded so one result cannot dominate the TUI render. */
const TOOL_DETAIL_RENDER_CAP = 8 * 1024
/** Poll cadence while the child runs, matching the operational tail view. */
const POLL_MS = 1500

const stringifyArgs = (args?: Record<string, unknown>): string | undefined => {
  if (!args || Object.keys(args).length === 0) {
    return undefined
  }

  try {
    return JSON.stringify(args, null, 2) ?? '{}'
  } catch {
    return String(args)
  }
}
const storedToolActivity = (entry: ChildChatEntry): LinkedToolActivity => ({
  ...(entry.toolCallId && { callId: entry.toolCallId }),
  ...(stringifyArgs(entry.toolArgs) && { args: stringifyArgs(entry.toolArgs) }),
  complete: entry.toolComplete ?? true,
  context: entry.toolContext ?? '',
  ...(entry.isError && { error: true }),
  ...(entry.toolExitCode !== undefined && { exitCode: entry.toolExitCode }),
  name: entry.toolName ?? 'tool',
  paired: entry.toolPaired ?? Boolean(entry.toolCallId || entry.toolArgs),
  ...(entry.toolResult !== undefined && { result: entry.toolResult }),
  ...(entry.toolSucceeded !== undefined && { succeeded: entry.toolSucceeded }),
  ...(entry.truncated && { truncated: true })
})

const EntryView = ({
  entry,
  expandToolDetails,
  showReasoning,
  showToolPreviews,
  showTools,
  t
}: {
  entry: ChildChatEntry
  expandToolDetails: boolean
  showReasoning: boolean
  showToolPreviews: boolean
  showTools: boolean
  t: Theme
}) => {
  if (entry.role === 'user') {
    return (
      <Text color={t.color.accent} wrap="wrap">
        ❯ {entry.text}
      </Text>
    )
  }

  if (entry.role === 'system') {
    return (
      <Text color={t.color.muted} wrap="wrap">
        ◈ {entry.text}
      </Text>
    )
  }

  if (entry.role === 'tool') {
    return showTools ? (
      <ToolActivityRow
        expandDetails={expandToolDetails}
        maxDetailChars={TOOL_DETAIL_RENDER_CAP}
        showPreview={showToolPreviews}
        theme={t}
        tool={storedToolActivity(entry)}
      />
    ) : null
  }

  // Assistant: reasoning sidecar under the display setting, then the reply.
  return (
    <Box flexDirection="column">
      {showReasoning && entry.reasoning ? (
        <Text color={t.color.muted} dim wrap="wrap">
          {entry.reasoning}
        </Text>
      ) : null}

      {entry.text ? (
        <Text color={t.color.text} wrap="wrap">
          {entry.text}
        </Text>
      ) : null}

      {entry.truncated ? <Text color={t.color.muted}>… (row truncated by the transcript page)</Text> : null}
    </Box>
  )
}

/**
 * The delegated child's own chat: the owner-authorized `session.transcript`
 * pages (task, steers, reasoning, tool calls with redacted args and results,
 * replies — oldest first) plus the parent stream's live `subagent.*` deltas,
 * reconciled by the child chat store. Esc (handled by the overlay) returns to
 * the roster; nothing here attaches or rehomes the parent session.
 */
export function ChildChatView({
  gw,
  id,
  item,
  expandToolDetails,
  showToolPreviews,
  showTools,
  showReasoning,
  sid,
  t
}: {
  gw: GatewayClient
  id: string
  item: SubagentProgress
  expandToolDetails: boolean
  showToolPreviews: boolean
  showTools: boolean
  showReasoning: boolean
  sid: string
  t: Theme
}) {
  const T = useT().hubs.childChat
  const chats = useStore($childChats)
  const state = chats[id]
  const storeRunning = state?.running ?? null

  useEffect(() => {
    registerChildChat(id)
    void loadChildChat(gw, sid, id)

    return () => {
      releaseChildChat(id)
    }
  }, [gw, id, sid])

  useEffect(() => {
    // Terminal once either the roster or the transcript read says the child
    // stopped: two delayed reads pick up the last flush (which lands right at
    // completion), then polling stops. While it runs: follow flushed rows.
    const terminal = storeRunning === false || (item.status !== 'running' && item.status !== 'queued')
    const late: ReturnType<typeof setTimeout>[] = []

    if (terminal) {
      for (const delay of [300, 1500]) {
        late.push(setTimeout(() => void pollChildChat(gw, sid, id), delay))
      }

      return () => late.forEach(clearTimeout)
    }

    const timer = setInterval(() => {
      void pollChildChat(gw, sid, id)
    }, POLL_MS)

    return () => clearInterval(timer)
  }, [gw, id, item.status, sid, storeRunning])

  const entries = state?.entries ?? []
  const running = state?.running ?? (item.status === 'running' || item.status === 'queued')

  return (
    <Box flexDirection="column">
      <Text bold color={t.color.text} wrap="wrap">
        <Text color={t.color.accent}>#{id} </Text>
        {item.goal}
      </Text>

      <Text color={t.color.muted} wrap="truncate-end">
        {`${T.headerStatus(item.status)}${item.model ? ` · ${item.model}` : ''}`}
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {state?.status === 'unavailable' ? <Text color={t.color.warn}>{T.unavailable}</Text> : null}

        {state?.error ? <Text color={t.color.error}>{T.loadFailed(state.error)}</Text> : null}

        {state?.status !== 'unavailable' && entries.length === 0 && !state?.error ? (
          <Text color={t.color.muted}>{state?.status === 'loading' ? T.loading : T.empty}</Text>
        ) : null}

        {entries.map(entry => (
          <EntryView
            entry={entry}
            expandToolDetails={expandToolDetails}
            key={entry.id}
            showReasoning={showReasoning}
            showToolPreviews={showToolPreviews}
            showTools={showTools}
            t={t}
          />
        ))}

        {/* Live lane: deltas that arrived after the last flushed row. The next
            page strips exactly the parts its rows now cover. */}
        {state?.liveReasoning && showReasoning ? (
          <Text color={t.color.muted} dim wrap="wrap">
            {`${state.liveReasoningTruncated ? '…\n' : ''}${state.liveReasoning}`}
          </Text>
        ) : null}

        {state?.liveText ? (
          <Text color={t.color.text} wrap="wrap">
            {`${state.liveTextTruncated ? '…\n' : ''}${state.liveText}`}
          </Text>
        ) : null}

        {showTools
          ? state?.liveTools.map(tool => (
              <ToolActivityRow
                expandDetails={expandToolDetails}
                inProgress={!tool.done}
                key={`${tool.callId ?? tool.name}:${tool.startedAt}`}
                maxDetailChars={TOOL_DETAIL_RENDER_CAP}
                resultPending={tool.done}
                showPreview={showToolPreviews}
                theme={t}
                tool={{
                  ...(tool.callId && { callId: tool.callId }),
                  ...(stringifyArgs(tool.args) && { args: stringifyArgs(tool.args) }),
                  complete: false,
                  context: tool.preview ?? '',
                  ...(tool.isError && { error: true }),
                  name: tool.name,
                  paired: true,
                  ...(tool.done && { succeeded: !tool.isError })
                }}
              />
            ))
          : null}

        {running && entries.length > 0 ? <Text color={t.color.muted}>{T.following}</Text> : null}
      </Box>
    </Box>
  )
}
