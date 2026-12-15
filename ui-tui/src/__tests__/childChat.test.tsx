import { PassThrough } from 'node:stream'

import { Box, renderSync } from '@hermes/ink'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { applyAgentSnapshot } from '../app/agentRoster.js'
import {
  applyChildLiveDelta,
  applyChildToolCompleted,
  applyChildToolStart,
  releaseAllChildChats
} from '../app/childChatStore.js'
import { resetDelegationState } from '../app/delegationStore.js'
import { patchTurnState } from '../app/turnStore.js'
import { getUiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { AgentsOverlay } from '../components/agentsOverlay.js'
import type { GatewayClient } from '../gatewayClient.js'
import { DEFAULT_THEME } from '../theme.js'

const liveChild = (id: string, status: 'completed' | 'running' = 'running') => ({
  depth: 0,
  goal: `Audit the ${id} wire contract`,
  id,
  index: 0,
  notes: [],
  parentId: null,
  status,
  taskCount: 1,
  thinking: [],
  toolCount: 1,
  tools: []
})

const transcriptRows = [
  { role: 'user', row_id: 1, text: 'Audit the sa-live wire contract' },
  { reasoning: '  check the fields\n  then the identity\n', role: 'assistant', row_id: 2 },
  {
    args: { pattern: 'subagent', path: 'src' },
    content: 'src/app/childChatStore.ts:1:10',
    name: 'search_files',
    role: 'tool',
    row_id: 3,
    tool_call_id: 'call-1'
  },
  { role: 'assistant', row_id: 4, text: 'The wire contract keeps child identity on every frame.' }
]

const buildGateway = (requests: { delegation?: unknown; transcript?: unknown } = {}) => {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'delegation.status') {
      return requests.delegation ?? { paused: false }
    }

    if (method === 'session.transcript') {
      if (typeof params.subagent_id !== 'string') {
        throw new Error('session.transcript without subagent_id')
      }

      return (
        requests.transcript ?? {
          available: true,
          next_cursor: 'c1',
          reset: false,
          rows: transcriptRows,
          running: false
        }
      )
    }

    return {}
  })

  return { request } as unknown as GatewayClient
}

const mount = async (gw: GatewayClient, rows: number) => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  let output = ''
  stdout.on('data', chunk => {
    output += stripAnsi(chunk.toString())
  })

  const view = renderSync(
    <Box height={rows}>
      <AgentsOverlay gw={gw} onClose={() => {}} t={DEFAULT_THEME} />
    </Box>,
    {
      patchConsole: false,
      stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  return { output: () => output, stdin, view }
}

const latestFrame = (output: string) => {
  const start = output.lastIndexOf('Spawn tree')

  return start >= 0 ? output.slice(start) : output
}

describe('agents overlay child chat', () => {
  beforeEach(() => {
    resetDelegationState()
    resetUiState()
    releaseAllChildChats()
    applyAgentSnapshot(null)
    patchUiState({ sid: 'parent-session' })
  })

  it('Enter opens the child chat with the owner-authorized transcript; Esc returns to the roster', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    patchUiState({ showReasoning: true })
    const gw = buildGateway()
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-live wire contract'))

      harness.stdin.write('\r')
      await vi.waitFor(() =>
        expect(harness.output()).toContain('The wire contract keeps child identity on every frame.')
      )

      // The read is the owner-authorized child pager, oldest-first, full results.
      expect((gw as unknown as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith(
        'session.transcript',
        {
          cursor: undefined,
          include_tool_results: true,
          limit: 100,
          order: 'oldest',
          session_id: 'parent-session',
          subagent_id: 'sa-live'
        }
      )

      // Chronology: task, reasoning, compact tool box, reply. Full arguments and
      // result remain available without flooding the chat by default.
      const out = latestFrame(harness.output())
      expect(out).toContain('❯ Audit the sa-live wire contract')
      expect(out).toContain('check the fields')
      expect(out).toContain('▸ ⚙ Search Files')
      expect(out).not.toContain('"pattern": "subagent"')
      expect(out).toContain('src/app/childChatStore.ts:1:10')

      // Keyboard users can expand and collapse tool details without leaving
      // the child chat; no additional transcript read should be necessary.
      harness.stdin.write('v')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('"pattern": "subagent"'))
      expect(latestFrame(harness.output())).toContain('Result:')

      harness.stdin.write('v')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('▸ ⚙ Search Files'))
      expect(latestFrame(harness.output())).not.toContain('"pattern": "subagent"')

      // Nothing attached or rehomed the parent session to open the chat.
      const methods = (gw as unknown as { request: ReturnType<typeof vi.fn> }).request.mock.calls.map(call => call[0])
      expect(methods).toEqual(expect.arrayContaining(['delegation.status', 'session.transcript']))
      expect(methods).not.toContain('session.resume')
      expect(getUiState().sid).toBe('parent-session')

      // Esc: back to the roster, the child row still listed.
      harness.stdin.write('\x1b')
      await vi.waitFor(() => expect(harness.output()).toContain('↑↓/jk move'))
      expect(harness.output()).toContain('Audit the sa-live wire contract')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('jumps to the end with Ctrl+Shift+G after scrolling to the start', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    const rows = Array.from({ length: 80 }, (_, index) => ({
      role: 'assistant',
      row_id: index + 1,
      text: `child transcript item ${String(index).padStart(2, '0')}`
    }))
    const gw = buildGateway({ transcript: { available: true, next_cursor: 'c1', reset: false, rows, running: false } })
    const harness = await mount(gw, 20)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-live wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(harness.output()).toContain('child transcript item 79'))

      const afterLoad = harness.output().length
      harness.stdin.write('g')
      await vi.waitFor(() => expect(harness.output().slice(afterLoad)).toContain('child transcript item 00'))

      const afterOpening = harness.output().length
      harness.stdin.write('\x1b[7;2u')
      await vi.waitFor(() => expect(harness.output().slice(afterOpening)).toContain('child transcript item 79'))

      const afterJump = harness.output().length
      harness.stdin.write('g')
      await vi.waitFor(() => expect(harness.output().slice(afterJump)).toContain('child transcript item 00'))

      const afterTop = harness.output().length
      harness.stdin.write('G')
      await vi.waitFor(() => expect(harness.output().slice(afterTop)).toContain('child transcript item 79'))
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('renders the live reply and reasoning lanes before the child’s rows flush', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    patchUiState({ showReasoning: true })
    const gw = buildGateway()
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-live wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(harness.output()).toContain('Search Files'))

      // Deltas the parent stream relays while the child runs; the rows that will cover them
      // are not in the page yet, so the chat owns the in-flight text.
      applyChildLiveDelta('sa-live', 'reasoning', 'weighing the identity fields')
      applyChildLiveDelta('sa-live', 'text', 'and the reply is still streaming')

      await vi.waitFor(() => expect(harness.output()).toContain('weighing the identity fields'))
      expect(harness.output()).toContain('and the reply is still streaming')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('shows live tool details on demand and keeps an unfinished result explicitly pending', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    const gw = buildGateway({ transcript: { available: true, next_cursor: null, reset: true, rows: [], running: true } })
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('Audit the sa-live wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('No transcript rows yet'))

      applyChildToolStart('sa-live', {
        subagent_id: 'sa-live',
        tool_args: { path: 'safe.txt' },
        tool_call_id: 'call-live',
        tool_name: 'read_file',
        tool_preview: 'safe.txt'
      })

      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('◌'))
      expect(latestFrame(harness.output())).not.toContain('"path": "safe.txt"')

      harness.stdin.write('v')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('"path": "safe.txt"'))
      expect(latestFrame(harness.output())).toContain('Tool call in progress.')

      applyChildToolCompleted('sa-live', {
        is_error: true,
        subagent_id: 'sa-live',
        tool_call_id: 'call-live',
        tool_name: 'read_file'
      })

      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('✗'))
      expect(latestFrame(harness.output())).toContain('Tool call completed; waiting for the transcript result.')
      expect(latestFrame(harness.output())).not.toContain('Result:')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('renders a stored tool failure compactly, then exposes its readable result on expansion', async () => {
    patchTurnState({ subagents: [liveChild('sa-failed', 'completed')] })
    const gw = buildGateway({
      transcript: {
        available: true,
        next_cursor: null,
        reset: true,
        rows: [
          {
            args: { command: 'false' },
            content: '{"output":"","exit_code":2,"error":"boom"}',
            context: 'false',
            name: 'terminal',
            role: 'tool',
            row_id: 1,
            tool_call_id: 'call-fail'
          }
        ],
        running: false
      }
    })
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('Audit the sa-failed wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('✗'))
      expect(latestFrame(harness.output())).toContain('▸ ⚙ Terminal("false")')
      expect(latestFrame(harness.output())).not.toContain('"command": "false"')

      harness.stdin.write('v')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('"command": "false"'))
      expect(latestFrame(harness.output())).toContain('boom')
      expect(latestFrame(harness.output())).toContain('[exit 2]')
      expect(latestFrame(harness.output())).not.toContain('✓')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('lets the keyboard collapse details that were explicitly expanded by settings', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    patchUiState({ sections: { tools: 'expanded' } })
    const harness = await mount(buildGateway(), 30)

    try {
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('Audit the sa-live wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('"pattern": "subagent"'))

      harness.stdin.write('v')
      await vi.waitFor(() => expect(latestFrame(harness.output())).toContain('▸ ⚙ Search Files'))
      expect(latestFrame(harness.output())).not.toContain('"pattern": "subagent"')
      expect(latestFrame(harness.output())).toContain('v expand tool details')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('hides persisted reasoning when the reasoning display setting is off', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    patchUiState({ showReasoning: false })
    const gw = buildGateway()
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-live wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() =>
        expect(harness.output()).toContain('The wire contract keeps child identity on every frame.')
      )

      const out = harness.output()
      expect(out).toContain('Search Files')
      expect(out).not.toContain('check the fields')
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('keeps d detail and t tail working alongside the chat', async () => {
    patchTurnState({ subagents: [liveChild('sa-live')] })
    const gw = buildGateway()
    const harness = await mount(gw, 40)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-live wire contract'))

      harness.stdin.write('d')
      await vi.waitFor(() => expect(harness.output()).toContain('depth ·'))

      // Back, then the operational tail still opens with t.
      harness.stdin.write('\x1b')
      await vi.waitFor(() => expect(harness.output()).toContain('↑↓/jk move'))
      harness.stdin.write('t')
      await vi.waitFor(() =>
        expect((gw as unknown as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith('subagent.tail', {
          session_id: 'parent-session',
          subagent_id: 'sa-live'
        })
      )
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('opens a completed (replay-row) child through the same chat read', async () => {
    patchTurnState({ subagents: [liveChild('sa-done', 'completed')] })
    const gw = buildGateway()
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-done wire contract'))
      harness.stdin.write('\r')

      await vi.waitFor(() => {
        expect((gw as unknown as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith(
          'session.transcript',
          {
            cursor: undefined,
            include_tool_results: true,
            limit: 100,
            order: 'oldest',
            session_id: 'parent-session',
            subagent_id: 'sa-done'
          }
        )
      })
      await vi.waitFor(() =>
        expect(harness.output()).toContain('The wire contract keeps child identity on every frame.')
      )
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('shows the unavailable notice for a child the gateway cannot read', async () => {
    patchTurnState({ subagents: [liveChild('sa-foreign')] })
    const gw = buildGateway({
      transcript: { available: false, next_cursor: null, reset: true, rows: [], running: false }
    })
    const harness = await mount(gw, 30)

    try {
      await vi.waitFor(() => expect(harness.output()).toContain('Audit the sa-foreign wire contract'))
      harness.stdin.write('\r')
      await vi.waitFor(() => expect(harness.output()).toContain('Child transcript unavailable'))
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })

  it('lists and opens a stored child after a reload, with no live roster and no turn events', async () => {
    // A reconnected session: the gateway's live roster is empty (the child ended long
    // ago), so only `subagent.list`'s stored rows name what this conversation ran.
    patchTurnState({ subagents: [] })
    applyAgentSnapshot('parent-session', {
      delegations: [],
      stored: [
        {
          child_session_id: 'kid-stored-2',
          depth: 0,
          ended_at: 160.25,
          goal: 'audit the stored roster',
          model: 'glm-5.3',
          parent_id: null,
          started_at: 100.5,
          status: 'completed',
          subagent_id: 'sa-stored'
        },
        {
          child_session_id: 'kid-nested',
          depth: 1,
          goal: 'nested worker task',
          parent_id: 'sa-stored',
          status: 'completed',
          subagent_id: 'sa-nested'
        }
      ],
      subagents: []
    })
    const gw = buildGateway()
    const harness = await mount(gw, 30)

    try {
      // Both levels are listed, the nested one under its parent.
      await vi.waitFor(() => expect(harness.output()).toContain('audit the stored roster'))
      expect(harness.output()).toContain('nested worker task')

      harness.stdin.write('\r')
      // Enter opens the stored child through the same owner-authorized read, at the
      // child's current stored segment.
      await vi.waitFor(() =>
        expect((gw as unknown as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith(
          'session.transcript',
          {
            cursor: undefined,
            include_tool_results: true,
            limit: 100,
            order: 'oldest',
            session_id: 'parent-session',
            subagent_id: 'sa-stored'
          }
        )
      )
      await vi.waitFor(() =>
        expect(harness.output()).toContain('The wire contract keeps child identity on every frame.')
      )
    } finally {
      harness.view.unmount()
      harness.view.cleanup()
      releaseAllChildChats()
    }
  })
})
