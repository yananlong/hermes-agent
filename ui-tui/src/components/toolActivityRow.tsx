import { Box, Text } from '@hermes/ink'
import { sanitizeAnsiForRender } from '@hermes/shared/ansi'
import { useEffect, useState } from 'react'

import { compactPreview, formatToolCall } from '../lib/text.js'
import type { Theme } from '../theme.js'
import type { LinkedToolActivity } from '../types.js'

/** The leading state glyph for a tool activity row. */
const statusGlyph = (inProgress: boolean, tool: LinkedToolActivity): string =>
  inProgress ? '◌' : tool.error ? '✗' : tool.succeeded ? '✓' : !tool.complete ? '?' : '·'

const toolStatusColor = (inProgress: boolean, tool: LinkedToolActivity, theme: Theme): string =>
  tool.error ? theme.color.error : tool.succeeded ? theme.color.ok : inProgress ? theme.color.accent : theme.color.muted

/** Compact tool activity shared by linked history and delegated chats. */
export function ToolActivityRow({
  expandDetails,
  inProgress = false,
  maxDetailChars,
  resultPending = false,
  showPreview,
  theme,
  tool
}: {
  expandDetails: boolean
  inProgress?: boolean
  maxDetailChars?: number
  resultPending?: boolean
  showPreview: boolean
  theme: Theme
  tool: LinkedToolActivity
}) {
  const [expanded, setExpanded] = useState(expandDetails)

  useEffect(() => setExpanded(expandDetails), [expandDetails])

  const status = statusGlyph(inProgress, tool)
  const statusColor = toolStatusColor(inProgress, tool, theme)
  const call = formatToolCall(tool.name, tool.context)
  const preview = compactPreview(tool.result ?? '', 180)
  const detailText = (value: string) => {
    if (maxDetailChars === undefined || value.length <= maxDetailChars) {
      return value
    }

    const remainder = value.length - maxDetailChars

    return `${value.slice(0, maxDetailChars)}\n… [+${remainder} chars; details clipped in this view]`
  }

  return (
    <Box
      alignSelf="flex-start"
      borderColor={tool.error ? theme.color.error : theme.color.muted}
      borderStyle="round"
      flexDirection="column"
      marginLeft={3}
      paddingX={1}
    >
      <Box onClick={() => setExpanded(value => !value)}>
        <Text color={statusColor}>
          {expanded ? '▾ ' : '▸ '}⚙ {sanitizeAnsiForRender(call)} {status}
        </Text>
        <Text color={theme.color.muted} dim>
          {`  ${expanded ? 'hide details' : 'click for details'}`}
        </Text>
      </Box>
      {!expanded && showPreview && preview ? (
        <Text color={theme.color.muted} wrap="wrap">
          {`↳ ${sanitizeAnsiForRender(preview)}`}
        </Text>
      ) : null}
      {expanded ? (
        <Box flexDirection="column" marginLeft={2}>
          {tool.args ? (
            <Text color={theme.color.muted} wrap="wrap">
              {`Arguments:\n${sanitizeAnsiForRender(detailText(tool.args))}`}
            </Text>
          ) : null}
          {tool.result !== undefined ? (
            <Text color={tool.error ? theme.color.error : theme.color.muted} wrap="wrap">
              {`Result:\n${sanitizeAnsiForRender(detailText(tool.result)) || '(no output)'}`}
            </Text>
          ) : null}
          {inProgress ? (
            <Text color={theme.color.muted} wrap="wrap">
              Tool call in progress.
            </Text>
          ) : resultPending ? (
            <Text color={theme.color.muted} wrap="wrap">
              Tool call completed; waiting for the transcript result.
            </Text>
          ) : !tool.complete ? (
            <Text color={theme.color.muted} wrap="wrap">
              Result is not present in this history window; outcome is unknown.
            </Text>
          ) : !tool.paired ? (
            <Text color={theme.color.muted} wrap="wrap">
              No matching tool call is present in this history window.
            </Text>
          ) : null}
          {tool.truncated ? (
            <Text color={theme.color.muted} wrap="wrap">
              Result was truncated by the gateway.
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}
