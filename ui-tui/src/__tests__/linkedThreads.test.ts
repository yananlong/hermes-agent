import { describe, expect, it, vi } from 'vitest'

import { agentLinkStates, listLinkedThreads } from '../app/slash/linkedThreads.js'

const capability = (agent: 'claude' | 'codex' | 'mistral', options: {
  cli?: boolean
  readable?: boolean
  writable?: boolean
} = {}) => ({
  agent,
  label: agent,
  store: { available: true, readable: options.readable ?? true },
  cli: { available: options.cli ?? true, command: agent },
  continue_status: { supported: true, writable: options.writable ?? true }
})

describe('linked thread discovery', () => {
  it('loads every page using the same agent method and cursor', async () => {
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) =>
      params.cursor
        ? { threads: [{ id: 'older', title: 'Older thread' }], next_cursor: null }
        : { threads: [{ id: 'newer', title: 'Newer thread' }], next_cursor: 'page-2' }
    )

    await expect(listLinkedThreads('codex', request)).resolves.toEqual([
      { id: 'newer', title: 'Newer thread' },
      { id: 'older', title: 'Older thread' }
    ])
    expect(request.mock.calls).toEqual([
      ['session.codex.list', { limit: 100 }],
      ['session.codex.list', { limit: 100, cursor: 'page-2' }]
    ])
  })

  it('rejects a repeating cursor instead of leaving the picker loading forever', async () => {
    const request = vi.fn(async () => ({ threads: [], next_cursor: 'same-page' }))

    await expect(listLinkedThreads('codex', request)).rejects.toThrow('Invalid cursor: session.codex.list')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('requires a readable store for browsing and keeps native append capability separate', () => {
    const states = agentLinkStates({
      agents: [
        capability('codex', { cli: true, readable: true, writable: false }),
        capability('claude', { cli: false, readable: true, writable: false }),
        capability('mistral', { readable: false, writable: false })
      ],
      host: 'profile-host'
    } as any)

    expect(states.find(state => state.agent === 'codex')).toMatchObject({ readable: true, writable: false })
    expect(states.find(state => state.agent === 'claude')).toMatchObject({ readable: true, writable: false })
    expect(states.find(state => state.agent === 'mistral')).toMatchObject({ readable: false, writable: false })

    // Codex discovery/history uses its app-server CLI; directory readability alone is not proof
    // that this profile can read the native thread projection.
    const noCodexCli = agentLinkStates({
      agents: [capability('codex', { cli: false, readable: true, writable: false })],
      host: 'profile-host'
    } as any)

    expect(noCodexCli.find(state => state.agent === 'codex')).toMatchObject({ readable: false, writable: false })
  })
})
