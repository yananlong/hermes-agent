import { describe, expect, it } from 'vitest'

import type { SessionInfo } from '@/hermes'

import { sameCronSignature, sessionMessagesSignature } from './session-signatures'

const session = (id: string, title: string | null, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, title, ...extra }) as SessionInfo

describe('sameCronSignature', () => {
  it('is false when the lengths differ', () => {
    expect(sameCronSignature([session('a', 't')], [])).toBe(false)
  })

  it.each(['cwd', 'git_repo_root', 'git_branch'] as const)('compares %s including cleared metadata', field => {
    const populated = [session('a', 't', { [field]: 'workspace' })]
    const cleared = [session('a', 't', { [field]: null })]
    expect(sameCronSignature(populated, cleared)).toBe(false)
    expect(sameCronSignature(cleared, populated)).toBe(false)
    expect(sameCronSignature(cleared, [session('a', 't', { [field]: null })])).toBe(true)
    expect(sameCronSignature(populated, [session('a', 't', { [field]: 'workspace' })])).toBe(true)
  })

  it('is true when ids and titles match in order', () => {
    const a = [session('a', 'one'), session('b', 'two')]
    const b = [session('a', 'one'), session('b', 'two')]
    expect(sameCronSignature(a, b)).toBe(true)
  })

  it('is false when a title changed', () => {
    const a = [session('a', 'one')]
    const b = [session('a', 'renamed')]
    expect(sameCronSignature(a, b)).toBe(false)
  })

  it('is false when order differs', () => {
    const a = [session('a', 't'), session('b', 't')]
    const b = [session('b', 't'), session('a', 't')]
    expect(sameCronSignature(a, b)).toBe(false)
  })

  // A pin-only page must reach $sessions: session-pin-sync treats the row as
  // authoritative and releases its write guard when a page confirms the value
  // it wrote. Gating that page out froze the row and re-pinned what the user
  // had just unpinned (#76919).
  it('is false when only the pinned flag changed', () => {
    const a = [session('a', 't', { pinned: true })]
    const b = [session('a', 't', { pinned: false })]
    expect(sameCronSignature(a, b)).toBe(false)
  })

  it('is false when only the archived flag changed', () => {
    const a = [session('a', 't', { archived: false })]
    const b = [session('a', 't', { archived: true })]
    expect(sameCronSignature(a, b)).toBe(false)
  })

  it('is false when linked-Codex workspace capability arrives on refresh', () => {
    const before = [session('a', 't')]
    const after = [session('a', 't', { codex_linked: true })]

    expect(sameCronSignature(before, after)).toBe(false)
  })

  it.each(['claude_linked', 'mistral_linked'] as const)('is false when %s arrives on refresh', flag => {
    const before = [session('a', 't')]
    const after = [session('a', 't', { [flag]: true })]

    expect(sameCronSignature(before, after)).toBe(false)
    expect(sameCronSignature(after, [session('a', 't', { [flag]: true })])).toBe(true)
  })

  it('is false when a linked flag flips between foreign agents', () => {
    const codex = [session('a', 't', { codex_linked: true })]
    const claude = [session('a', 't', { claude_linked: true })]

    expect(sameCronSignature(codex, claude)).toBe(false)
  })

  // Another device filing, detaching or un-filing a chat changes only project_id; a page
  // gated out on that froze this window's row on the old project until something else moved.
  it.each([
    ['moved to another project', { project_id: 'p_a' }, { project_id: 'p_b' }],
    ['detached', { project_id: 'p_a' }, { project_id: '' }],
    ['returned to folder inference', { project_id: 'p_a' }, { project_id: null }],
    ['first reported by a capable backend', {}, { project_id: null }]
  ])('is false when only project membership changed: %s', (_label, before, after) => {
    expect(sameCronSignature([session('a', 't', before)], [session('a', 't', after)])).toBe(false)
    expect(sameCronSignature([session('a', 't', after)], [session('a', 't', before)])).toBe(false)
    expect(sameCronSignature([session('a', 't', after)], [session('a', 't', { ...after })])).toBe(true)
  })
})

describe('sessionMessagesSignature', () => {
  const msg = (role: string, content: string) =>
    ({ role, content }) as Parameters<typeof sessionMessagesSignature>[0][number]

  it('is stable for identical transcripts', () => {
    expect(sessionMessagesSignature([msg('user', 'hi')])).toBe(sessionMessagesSignature([msg('user', 'hi')]))
  })

  it('changes when content changes', () => {
    expect(sessionMessagesSignature([msg('user', 'hi')])).not.toBe(sessionMessagesSignature([msg('user', 'yo')]))
  })

  it('changes when a message is appended', () => {
    const one = [msg('user', 'hi')]
    expect(sessionMessagesSignature(one)).not.toBe(sessionMessagesSignature([...one, msg('assistant', 'hey')]))
  })

  it('uses native row identity when linked messages have identical text and timestamps', () => {
    const first = { ...msg('user', 'same'), timestamp: 1000, codex_native_row_id: 'row-a' }
    const second = { ...msg('user', 'same'), timestamp: 1000, codex_native_row_id: 'row-b' }

    expect(sessionMessagesSignature([first])).not.toBe(sessionMessagesSignature([second]))
  })

  it('notices native text changes even when the native row id stays stable', () => {
    const before = { ...msg('assistant', ''), codex_native_row_id: 'row-a', text: 'first' }
    const after = { ...msg('assistant', ''), codex_native_row_id: 'row-a', text: 'updated' }

    expect(sessionMessagesSignature([before])).not.toBe(sessionMessagesSignature([after]))
  })
})
