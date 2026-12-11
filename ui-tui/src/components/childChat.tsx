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
import type { ChildChatEntry, SubagentProgress } from '../types.js'

/** Longest single entry body the chat renders inline. The full text stays in
 * the entry (and in the child's own transcript); this bounds one giant tool
 * result from owning the whole scroll viewport. */
const ENTRY_RENDER_CAP = 8 * 1024
/** Poll cadence while the child runs, matching the operational tail view. */
const POLL_MS = 1500

const renderBody = (body: string): { text: string; cut: number } =>
  body.length > ENTRY_RENDER_CAP
    ? { cut: body.length - ENTRY_RENDER_CAP, text: body.slice(0, ENTRY_RENDER_CAP) }
    : { cut: 0, text: body }

const ArgsLine = ({ args, name, t }: { args?: Record<string, unknown>; name: string; t: Theme }) => {
  if (!args || Object.keys(args).length === 0) {
    return null
  }

  let asJson: string

  try {
    asJson = JSON.stringify(args, null, 2) ?? '{}'
  } catch {
    asJson = String(args)
  }

  const { cut, text } = renderBody(asJson)

  return (
    <Box flexDirection="row" flexWrap="wrap">
      <Text color={t.color.muted}>{`${name} args:`}</Text>
      <Text color={t.color.muted} wrap="wrap">
        {` ${text}${cut > 0 ? ` … [+${cut} chars]` : ''}`}
      </Text>
    </Box>
  )
}

const EntryView = ({ entry, showReasoning, t }: { entry: ChildChatEntry; showReasoning: boolean; t: Theme }) => {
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
    const { cut, text } = renderBody(entry.toolResult ?? '')

    return (
      <Box flexDirection="column">
        <Text color={entry.isError ? t.color.error : t.color.text} wrap="wrap">
          <Text bold color={entry.isError ? t.color.error : t.color.label}>
            ⚙ {entry.toolName}
          </Text>{' '}
          <Text color={t.color.muted}>{entry.toolCallId ? `· ${entry.toolCallId}` : ''}</Text>
        </Text>

        <ArgsLine args={entry.toolArgs} name={entry.toolName!} t={t} />

        {text ? (
          <Text color={t.color.muted} wrap="wrap">
            {`${text}${cut > 0 ? ` … [+${cut} chars]` : ''}`}
          </Text>
        ) : null}

        {entry.truncated ? <Text color={t.color.muted}>… (row truncated by the transcript page)</Text> : null}
      </Box>
    )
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
  showReasoning,
  sid,
  t
}: {
  gw: GatewayClient
  id: string
  item: SubagentProgress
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
          <EntryView entry={entry} key={entry.id} showReasoning={showReasoning} t={t} />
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

        {state?.liveTools.map(tool => (
          <Text key={`${tool.callId ?? tool.name}:${tool.startedAt}`} wrap="wrap">
            <Text color={tool.done ? (tool.isError ? t.color.error : t.color.statusGood) : t.color.accent}>
              {tool.done ? (tool.isError ? '✗' : '✓') : '◌'}
            </Text>{' '}
            <Text color={t.color.text}>{tool.name}</Text>
            {tool.preview ? <Text color={t.color.muted}>{` ${compact(tool.preview)}`}</Text> : null}
          </Text>
        ))}

        {running && entries.length > 0 ? <Text color={t.color.muted}>{T.following}</Text> : null}
      </Box>
    </Box>
  )
}

const compact = (text: string) => (text.length > 96 ? `${text.slice(0, 96)}…` : text)
