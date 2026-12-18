import { describe, expect, it } from 'vitest'

import type { ChatMessage, ChatMessagePart } from '@/lib/chat-messages'

import { chatMessagesEquivalent, chatPartsEquivalent } from './utils'

const message = (nativeRowIds: string[]): ChatMessage =>
  ({
    id: 'codex:first',
    role: 'assistant',
    parts: [{ type: 'text', text: 'answer' }],
    nativeRowIds
  }) as ChatMessage

describe('native source identity equivalence', () => {
  it('compares native source identity on visible text parts', () => {
    const first: ChatMessagePart = { type: 'text', text: 'same', sourceNativeRowId: 'row-a' }
    const second: ChatMessagePart = { ...first, sourceNativeRowId: 'row-b' }

    expect(chatPartsEquivalent(first, second)).toBe(false)
  })

  it('publishes changes to folded native source identities', () => {
    expect(chatMessagesEquivalent(message(['first', 'final-a']), message(['first', 'final-b']))).toBe(false)
  })
})
