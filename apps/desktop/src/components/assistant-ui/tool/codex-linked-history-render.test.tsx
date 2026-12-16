import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { computed } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeTreePane } from '@/components/pane-shell/tree/store'
import { ContribRender } from '@/contrib/react/boundary'
import { $registryVersion, registry } from '@/contrib/registry'
import { toChatMessages } from '@/lib/chat-messages'
import { toRuntimeMessage } from '@/lib/chat-runtime'
import { setShowReasoningFromConfig } from '@/store/reasoning-disclosure'
import { $activeSessionId } from '@/store/session'
import * as sessionStates from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { setShowToolActivityFromConfig } from '@/store/tool-activity'
import { $toolDisclosureStates } from '@/store/tool-view'
import type { SessionMessage } from '@/types/hermes'

import { stubThreadEnvironment, stubThreadViewportSize, ThreadRuntime } from '../test-utils'
import { Thread } from '../thread'

import { subagentPaneId } from './subagent-panel'

stubThreadEnvironment()
stubThreadViewportSize()

const SID = 'linked-codex-session'
const CHILD_THREAD_ID = '019e1a94-352b-71e1-b214-e5c67c9ec190'

// The pane host's job, reduced: mount the render callback of the front side-panel pane.
const $panelPanes = computed([$registryVersion], () =>
  registry.getArea('panes').filter(pane => pane.id.startsWith('plugin-workspace:'))
)

function ToolPanelOutlet() {
  const panes = useStore($panelPanes)
  const pane = panes.at(-1)

  if (!pane?.render) {
    return null
  }

  return <ContribRender key={pane.id} render={pane.render} />
}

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

function renderLinkedThread(history: SessionMessage[] = linkedHistory, live = false) {
  const runtimeMessages = toChatMessages(history).map(toRuntimeMessage)

  if (live && runtimeMessages.length > 0) {
    const tail = runtimeMessages.at(-1)!
    runtimeMessages[runtimeMessages.length - 1] = { ...tail, status: { type: 'running' } }
  }

  return render(
    <ThreadRuntime messages={runtimeMessages}>
      <Thread />
      <ToolPanelOutlet />
    </ThreadRuntime>
  )
}

function openRow(row: Element) {
  fireEvent.click(row.querySelector('button[aria-expanded]')!)
}

function subagentActivityRows(): SessionMessage[] {
  const callId = 'codex_subagent_activity_activity-1'

  return [
    {
      role: 'assistant',
      content: null,
      codex_native_row_id: 'codex:subagent-activity',
      tool_calls: [{
        id: callId,
        type: 'function',
        function: {
          name: 'codex_subagent_activity',
          arguments: JSON.stringify({
            kind: 'started',
            agent_thread_id: CHILD_THREAD_ID,
            agent_path: '/private/agent/config',
            model: 'gpt-6-luna'
          })
        }
      }]
    },
    {
      role: 'tool',
      content: '',
      codex_native_row_id: 'codex:subagent-result',
      tool_call_id: callId,
      tool_name: 'codex_subagent_activity'
    }
  ] as SessionMessage[]
}

beforeEach(() => {
  $activeSessionId.set(SID)
  $shellChoice.set(true)
  setShowReasoningFromConfig(true)
  setShowToolActivityFromConfig(undefined)
  $toolDisclosureStates.set({})
})

afterEach(() => {
  for (const pane of registry.getArea('panes').filter(pane => pane.id.startsWith('plugin-workspace:'))) {
    closeTreePane(pane.id)
  }

  cleanup()
  vi.restoreAllMocks()
  $activeSessionId.set(null)
  $shellChoice.set(null)
  setShowReasoningFromConfig(true)
  setShowToolActivityFromConfig(undefined)
  $toolDisclosureStates.set({})
})

describe('linked Codex history in the desktop transcript', () => {
  it('keeps child traces accessible when the finished turn\'s other work is folded', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      next_cursor: null,
      rows: [{ role: 'assistant', content: 'Child investigated the failure.' }]
    } as never)

    const { container } = renderLinkedThread([
      ...linkedHistory.slice(0, 3),
      ...subagentActivityRows(),
      ...linkedHistory.slice(3)
    ])

    expect(await screen.findByRole('button', { name: /^Worked/ })).toBeTruthy()
    expect(container.querySelector('[data-codex-subagent-activity]')).not.toBeNull()
    expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
    expect(container.textContent).not.toContain(CHILD_THREAD_ID)
    expect(container.textContent).not.toContain('/private/agent/config')

    const trace = await screen.findByRole('button', { name: 'Open subagent trace' })
    fireEvent.click(trace)
    expect(await screen.findByText('Child investigated the failure.')).toBeTruthy()

    // The trace lives in the side panel now: closing that tab (not a dialog) drops it.
    act(() => closeTreePane(subagentPaneId(`hermes:subagent:codex:${SID}:${CHILD_THREAD_ID}`)))
    await waitFor(() => expect(screen.queryByText('Child investigated the failure.')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: /^Worked/ }))
    await waitFor(() => expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3))
    expect(screen.getByRole('button', { name: 'Open subagent trace' })).toBeTruthy()
    expect(request).toHaveBeenCalledWith(
      SID,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ session_id: SID, codex_subagent_thread_id: CHILD_THREAD_ID }),
      30_000,
      expect.any(AbortSignal)
    )
  })

  it('splits live subagent activity out of adjacent ordinary tool runs', () => {
    const { container } = renderLinkedThread([
      ...linkedHistory.slice(0, 3),
      ...subagentActivityRows(),
      ...linkedHistory.slice(3)
    ], true)

    expect(screen.queryByRole('button', { name: /^Worked/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open subagent trace' })).toBeTruthy()
    expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3)

    const groups = [...container.querySelectorAll('[data-tool-group]')]
    expect(groups).toHaveLength(2)
    expect(groups.map(group => group.querySelectorAll('[data-tool-row]').length)).toEqual([1, 2])

    const adjacentWork = [...container.querySelectorAll('[data-tool-group], [data-codex-subagent-activity]')]
    expect(adjacentWork).toHaveLength(3)
    expect(adjacentWork[1]).toBe(container.querySelector('[data-codex-subagent-activity]'))
  })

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
