import { describe, expect, it } from 'vitest'

import { toChatMessages } from '@/lib/chat-messages'
import type { SessionMessage } from '@/types/hermes'

import { buildToolView } from './fallback-model'

/**
 * A linked Codex thread's tool rows are the native item projections
 * (`agent/transports/codex_event_projector.py`): an assistant call row and its tool result row,
 * with call ids shaped `codex_<itemType>_<itemId>`. Their outputs arrive as MCP content blocks and
 * must read as the tool's own words — never as an item count with the text buried in raw JSON.
 */

function linkedToolView(name: string, args: string, result: string, itemType = 'mcpToolCall') {
  const messages: SessionMessage[] = [
    {
      role: 'assistant',
      content: null,
      timestamp: 1000,
      codex_native_row_id: 'codex:call-row',
      tool_calls: [{ id: `codex_${itemType}_item-1`, type: 'function', function: { name, arguments: args } }]
    },
    {
      role: 'tool',
      content: result,
      timestamp: 1001,
      codex_native_row_id: 'codex:result-row',
      tool_call_id: `codex_${itemType}_item-1`,
      tool_name: name
    }
  ]
  const assistant = toChatMessages(messages).find(message => message.role === 'assistant')
  const part = assistant?.parts.find(item => item.type === 'tool-call')

  if (!part || part.type !== 'tool-call') {
    throw new Error('expected the linked tool pair to hydrate into a tool call')
  }

  return buildToolView(part as never, '')
}

describe('linked Codex tool output stays readable', () => {
  it('renders an MCP call result as its text, not an item count or the wrapper JSON', () => {
    const view = linkedToolView(
      'mcp.github.list_issues',
      '{"limit":5}',
      '{"content": [{"type": "text", "text": "issue #1 alpha"}]}'
    )

    expect(view.detail).toContain('issue #1 alpha')
    expect(view.detail).not.toContain('"type"')
    expect(view.detail).not.toContain('"content"')
    expect(view.detail).not.toMatch(/\b1 item\b/)
  })

  it('renders a dynamic tool call result (a bare content-block list) in the row body', () => {
    const view = linkedToolView(
      'send_message',
      '{"recipient":"bob"}',
      '[{"type": "text", "text": "sent to bob"}]',
      'dynamicToolCall'
    )

    expect(view.detail).toContain('sent to bob')
  })

  it('keeps a command execution output readable with its exit status', () => {
    const view = linkedToolView(
      'exec_command',
      '{"command":"ls","cwd":"/repo"}',
      '{"exit_code": 0, "output": "README.md\\nsrc\\n"}',
      'commandExecution'
    )

    expect(view.detail).toContain('README.md')
    expect(view.detail).toContain('src')
  })
})
