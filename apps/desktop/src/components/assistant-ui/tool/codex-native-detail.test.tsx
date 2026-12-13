import { cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toChatMessages } from '@/lib/chat-messages'
import { $toolDisclosureStates, setHideCodeDiffs, setToolDisclosureOpen, setToolViewMode } from '@/store/tool-view'
import type { SessionMessage } from '@/types/hermes'

import { toolEntryDisclosureId } from './fallback-model/targets'

vi.mock('@assistant-ui/react', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuiState: (select: (state: unknown) => unknown) =>
    select({ message: { id: 'msg-1', status: { type: 'complete' } }, thread: { isRunning: false } })
}))

const { ToolFallback } = await import('./fallback')

/**
 * Native Codex item projections (`agent/transports/codex_event_projector.py`) for a linked
 * thread: an assistant call row and its tool result row. The tool result carries the output
 * exactly as the projector stores it — a JSON object for `commandExecution`, an MCP
 * content-block envelope for `mcpToolCall`, a bare block list for `dynamicToolCall`.
 */
function nativeRows(toolName: string, callId: string, argumentsText: string, resultText: string): SessionMessage[] {
  return [
    { role: 'user', content: 'Continue the native thread.' },
    {
      role: 'assistant',
      content: null,
      display_metadata: { codex_native: true },
      tool_calls: [{ id: callId, type: 'function', function: { name: toolName, arguments: argumentsText } }]
    },
    {
      role: 'tool',
      content: resultText,
      display_metadata: { codex_native: true },
      tool_call_id: callId,
      tool_name: toolName
    }
  ] as SessionMessage[]
}

/** Mount the real row component in its expanded state, as a user who opens the row sees it. */
function renderExpandedRow(messages: SessionMessage[]) {
  const assistant = toChatMessages(messages).find(message => message.role === 'assistant')
  const part = assistant?.parts.find(item => item.type === 'tool-call')

  if (!part || part.type !== 'tool-call') {
    throw new Error('Expected the native tool pair to hydrate into an assistant tool call')
  }

  setToolDisclosureOpen(toolEntryDisclosureId('msg-1', part), true)

  return render(<ToolFallback {...(part as unknown as ComponentProps<typeof ToolFallback>)} />)
}

beforeEach(() => {
  setToolViewMode('product')
  setHideCodeDiffs(false)
})

afterEach(() => {
  cleanup()
  $toolDisclosureStates.set({})
  setToolViewMode('product')
  setHideCodeDiffs(false)
})

describe('linked Codex tool rows read as their output', () => {
  it('paints a command execution result in the expanded row body, not only inside the payload JSON', () => {
    const { container } = renderExpandedRow(
      nativeRows(
        'exec_command',
        'codex_exec_item-1',
        JSON.stringify({ command: 'ls', cwd: '/repo' }),
        JSON.stringify({ exit_code: 0, output: 'README.md\nsrc\n' })
      )
    )

    const body = container.querySelector('[data-slot="tool-entry-body"]')

    expect(body).not.toBeNull()
    expect(body?.textContent).toContain('README.md')
    expect(body?.textContent).toContain('src')
  })

  it('paints an MCP tool result (content blocks) in the expanded row body', () => {
    const { container } = renderExpandedRow(
      nativeRows(
        'mcp.github.list_issues',
        'codex_mcp__github__list_issues_item-2',
        JSON.stringify({ limit: 5 }),
        JSON.stringify({ content: [{ type: 'text', text: 'issue #1 alpha' }] })
      )
    )

    const body = container.querySelector('[data-slot="tool-entry-body"]')

    expect(body?.textContent).toContain('issue #1 alpha')
    expect(body?.textContent).not.toMatch(/\b1 item\b/)
  })

  it('paints a dynamic tool call result (a bare content-block list) in the expanded row body', () => {
    const { container } = renderExpandedRow(
      nativeRows(
        'send_message',
        'codex_dyn_send_message_item-3',
        JSON.stringify({ recipient: 'bob' }),
        JSON.stringify([{ type: 'text', text: 'sent to bob' }])
      )
    )

    const body = container.querySelector('[data-slot="tool-entry-body"]')

    expect(body?.textContent).toContain('sent to bob')
  })
})
