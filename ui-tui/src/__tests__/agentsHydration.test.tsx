import { PassThrough } from 'node:stream'

import { Box, renderSync } from '@hermes/ink'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { expect, it, vi } from 'vitest'

import { $delegationState, resetDelegationState } from '../app/delegationStore.js'
import { patchTurnState } from '../app/turnStore.js'
import { AgentsOverlay } from '../components/agentsOverlay.js'
import type { GatewayClient } from '../gatewayClient.js'
import { DEFAULT_THEME } from '../theme.js'

it('does not undo an acknowledged pause when opening status resolves late', async () => {
  resetDelegationState()
  let resolveStatus!: (value: unknown) => void

  const status = new Promise(resolve => {
    resolveStatus = resolve
  })

  const request = vi.fn(async (method: string) => (method === 'delegation.status' ? status : { paused: true }))
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 16, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })

  const view = renderSync(
    <Box height={16}>
      <AgentsOverlay gw={{ request } as unknown as GatewayClient} onClose={() => {}} t={DEFAULT_THEME} />
    </Box>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      patchConsole: false
    }
  )

  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('delegation.status', {}))
    stdin.write('p')
    await vi.waitFor(() => expect($delegationState.get().paused).toBe(true))
    resolveStatus({ paused: false, max_spawn_depth: 4 })
    await status
    await new Promise(resolve => setTimeout(resolve, 50))
    expect($delegationState.get().paused).toBe(true)
  } finally {
    view.unmount()
    view.cleanup()
    resetDelegationState()
  }
})

it('renders live child reasoning in the ordinary /agents detail pane', async () => {
  resetDelegationState()
  patchTurnState({
    subagents: [
      {
        depth: 0,
        goal: 'Review the wire contract',
        id: 'child-reasoning',
        index: 0,
        notes: [],
        parentId: null,
        reasoning: '  Check the event fields first.\nThen verify the child identity.',
        reasoningTruncated: false,
        model: 'resolved-model',
        provider: 'provider-b',
        reasoningEffort: 'high',
        status: 'running',
        taskCount: 1,
        thinking: [],
        toolCount: 0,
        tools: []
      }
    ]
  })

  const request = vi.fn(async () => ({}))
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 20, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  let output = ''
  stdout.on('data', chunk => {
    output += stripAnsi(chunk.toString())
  })

  const view = renderSync(
    <Box height={20}>
      <AgentsOverlay gw={{ request } as unknown as GatewayClient} onClose={() => {}} t={DEFAULT_THEME} />
    </Box>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      patchConsole: false
    }
  )

  try {
    await vi.waitFor(() => expect(output).toContain('Review the wire contract'))
    stdin.write('d')
    await vi.waitFor(() => expect(output).toContain('Check the event fields first.'))
    await vi.waitFor(() => expect(output).toContain('Then verify the child identity.'))
    await vi.waitFor(() => expect(output).toContain('resolved-model'))
    await vi.waitFor(() => expect(output).toContain('provider-b'))
    await vi.waitFor(() => expect(output).toContain('high'))
  } finally {
    view.unmount()
    view.cleanup()
    patchTurnState({ subagents: [] })
  }
})
