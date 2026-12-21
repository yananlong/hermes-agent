import { describe, expect, it } from 'vitest'

import type { ClientSessionState } from '@/app/types'

import { storedSessionIdForOwner, type SubagentPaneOwner } from './subagent-pane-owner'

const state = (storedSessionId: null | string): ClientSessionState => ({ storedSessionId }) as ClientSessionState

describe('storedSessionIdForOwner', () => {
  // Auto-compression rotates the stored id under the SAME runtime. The slice is the live answer;
  // the id captured when the tab opened is only a fallback.
  it('reads the captured runtime slice live so a compression rotation is never frozen', () => {
    const owner: SubagentPaneOwner = { runtimeId: 'runtime-a', storedSessionId: 'stored-old' }

    expect(storedSessionIdForOwner(owner, { 'runtime-a': state('stored-new') }, new Map())).toBe('stored-new')
  })

  // After a re-home the runtime slice is gone. The captured durable id resolves through the same
  // rotation ledger `sessionOwnsTab` uses, so a rotated conversation never reads its old tip.
  it('follows the captured stored id through every rotation alias when its runtime slice is gone', () => {
    const owner: SubagentPaneOwner = { runtimeId: 'runtime-gone', storedSessionId: 'stored-one' }
    const rotated = new Map([
      ['stored-one', 'stored-two'],
      ['stored-two', 'stored-three']
    ])

    expect(storedSessionIdForOwner(owner, {}, rotated)).toBe('stored-three')
  })

  it('falls back to the captured stored id, then to the runtime id, then to nothing', () => {
    expect(storedSessionIdForOwner({ runtimeId: 'runtime-only', storedSessionId: null }, {}, new Map())).toBe(
      'runtime-only'
    )
    expect(storedSessionIdForOwner({ runtimeId: null, storedSessionId: 'stored-only' }, {}, new Map())).toBe(
      'stored-only'
    )
    expect(storedSessionIdForOwner({ runtimeId: null, storedSessionId: null }, {}, new Map())).toBe('')
  })

  // A draft captures no stored id; once its runtime binds one the panel must read that, not the
  // runtime id it fell back to at open.
  it('picks up the stored id a draft binds after its tab opened', () => {
    expect(
      storedSessionIdForOwner(
        { runtimeId: 'runtime-draft', storedSessionId: null },
        { 'runtime-draft': state('stored-bound') },
        new Map()
      )
    ).toBe('stored-bound')
  })
})
