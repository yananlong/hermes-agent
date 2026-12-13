import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { toChatMessages } from '@/lib/chat-messages'
import { toRuntimeMessage } from '@/lib/chat-runtime'
import { setShowReasoningFromConfig } from '@/store/reasoning-disclosure'
import { $activeSessionId } from '@/store/session'
import { setShowToolActivityFromConfig } from '@/store/tool-activity'
import { $toolDisclosureStates } from '@/store/tool-view'
import type { SessionMessage } from '@/types/hermes'

import { stubThreadEnvironment, stubThreadViewportSize, ThreadRuntime } from '../test-utils'
import { Thread } from '../thread'

stubThreadEnvironment()
stubThreadViewportSize()

const SID = 'linked-codex-session'

/**
 * A linked Codex thread as the app receives it: native item projections, with the call ids and
 * result shapes produced by `agent/transports/codex_event_projector.py` (`commandExecution`,
 * `mcpToolCall`, `dynamicToolCall`). Selecting such a session must paint its history the way the
 * desktop transcript paints any thread: the user's prompt, the assistant's words and reasoning,
 * and tool rows whose expanded bodies are the tool's output.
 */
const linkedHistory: SessionMessage[] = [
  { role: 'user', content: 'List the repo files, then send the result to bob.' },
  {
    role: 'assistant',
    content: 'Checking the repository.',
    reasoning: 'The user wants the repository root listed before anything is sent.',
    codex_native_row_id: 'codex:assistant-1',
    display_metadata: { codex_native: true },
    tool_calls: [
      {
        id: 'codex_exec_item-1',
        type: 'function',
        function: { name: 'exec_command', arguments: JSON.stringify({ command: 'ls', cwd: '/repo' }) }
      }
    ]
  },
  {
    role: 'tool',
    content: JSON.stringify({ exit_code: 0, output: 'README.md\nsrc\n' }),
    codex_native_row_id: 'codex:result-1',
    display_metadata: { codex_native: true },
    tool_call_id: 'codex_exec_item-1',
    tool_name: 'exec_command'
  },
  {
    role: 'assistant',
    content: null,
    codex_native_row_id: 'codex:assistant-2',
    display_metadata: { codex_native: true },
    tool_calls: [
      {
        id: 'codex_mcp__github__list_issues_item-2',
        type: 'function',
        function: { name: 'mcp.github.list_issues', arguments: JSON.stringify({ limit: 5 }) }
      }
    ]
  },
  {
    role: 'tool',
    content: JSON.stringify({ content: [{ type: 'text', text: 'issue #7 is still open' }] }),
    codex_native_row_id: 'codex:result-2',
    display_metadata: { codex_native: true },
    tool_call_id: 'codex_mcp__github__list_issues_item-2',
    tool_name: 'mcp.github.list_issues'
  },
  {
    role: 'assistant',
    content: null,
    codex_native_row_id: 'codex:assistant-3',
    display_metadata: { codex_native: true },
    tool_calls: [
      {
        id: 'codex_dyn_send_message_item-3',
        type: 'function',
        function: { name: 'send_message', arguments: JSON.stringify({ recipient: 'bob' }) }
      }
    ]
  },
  {
    role: 'tool',
    content: JSON.stringify([{ type: 'text', text: 'sent to bob' }]),
    codex_native_row_id: 'codex:result-3',
    display_metadata: { codex_native: true },
    tool_call_id: 'codex_dyn_send_message_item-3',
    tool_name: 'send_message'
  },
  {
    role: 'assistant',
    content: 'The repository has README.md and src/; the message was sent to bob.',
    codex_native_row_id: 'codex:assistant-4'
  }
] as SessionMessage[]

function renderLinkedThread() {
  const runtimeMessages = toChatMessages(linkedHistory).map(toRuntimeMessage)

  return render(
    <ThreadRuntime messages={runtimeMessages}>
      <Thread />
    </ThreadRuntime>
  )
}

function openRow(row: Element) {
  fireEvent.click(row.querySelector('button[aria-expanded]')!)
}

beforeEach(() => {
  $activeSessionId.set(SID)
  setShowReasoningFromConfig(true)
  setShowToolActivityFromConfig(undefined)
  $toolDisclosureStates.set({})
})

afterEach(() => {
  cleanup()
  $activeSessionId.set(null)
  setShowReasoningFromConfig(true)
  setShowToolActivityFromConfig(undefined)
  $toolDisclosureStates.set({})
})

describe('linked Codex history in the desktop transcript', () => {
  it('paints the prompt, the reasoning, the native tool calls and their outputs', async () => {
    const { container } = renderLinkedThread()

    expect(await screen.findByText(/List the repo files, then send the result to bob/)).toBeTruthy()
    expect(await screen.findByText(/The repository has README\.md and src\//)).toBeTruthy()

    // A settled turn folds its work into one line; the user opens it to read the calls.
    fireEvent.click(await screen.findByRole('button', { name: /^Worked/ }))
    await waitFor(() => expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3))

    const thinking = container.querySelector('[data-slot="aui_thinking-disclosure"]')

    expect(thinking).not.toBeNull()
    fireEvent.click(thinking!.querySelector('button[aria-expanded]')!)
    expect(thinking!.textContent).toContain('The user wants the repository root listed before anything is sent.')

    const rows = [...container.querySelectorAll('[data-tool-row]')]

    expect(rows[0].textContent).toContain('Exec Command')
    openRow(rows[0])
    await waitFor(() => expect(rows[0].textContent).toContain('README.md'))
    expect(rows[0].textContent).toContain('src')

    openRow(rows[1])
    await waitFor(() => expect(rows[1].textContent).toContain('issue #7 is still open'))
    expect(rows[1].textContent).not.toMatch(/\b1 item\b/)

    expect(rows[2].textContent).toContain('Send Message')
    openRow(rows[2])
    await waitFor(() => expect(rows[2].textContent).toContain('sent to bob'))
  })
})
