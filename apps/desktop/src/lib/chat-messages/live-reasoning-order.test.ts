// Behaviour contracts for the live drawing of reasoning that arrives out of order: a message's
// parts while it streams must draw what a reload of the same stored turn draws.
import { describe, expect, it } from 'vitest'

import { toChatMessages } from './hydration'
import { appendAssistantTextPart, appendReasoningPart, replaceReasoningPart } from './parts'
import { upsertToolPart } from './tool-parts'
import type { ChatMessagePart } from './types'

/** The parts as `type` and words only — what the reader sees, not how it is stored. */
const drawn = (parts: ChatMessagePart[]) => parts.map(part => [part.type, 'text' in part ? part.text : ''] as const)

/** One model step that answered and then called a tool; the next step starts after it. */
const twoSteps = (firstAnswer = 'step one answer', secondAnswer = 'step two answer'): ChatMessagePart[] => {
  const parts = appendAssistantTextPart([], firstAnswer, 1)
  const withTool = upsertToolPart(parts, { name: 'read_file', tool_id: 'tc-1' }, 'running', 2)

  return appendAssistantTextPart(withTool, secondAnswer, 3)
}

describe('replacing a reasoning block in a message with several steps', () => {
  it("keeps an earlier step's reasoning and puts the block in the step being drawn", () => {
    let parts: ChatMessagePart[] = [
      { type: 'reasoning', text: 'step one thought', timestamp: 1 },
      { type: 'text', text: 'step one answer', timestamp: 2 }
    ]
    parts = upsertToolPart(parts, { name: 'read_file', tool_id: 'tc-1' }, 'running', 3)
    parts = appendAssistantTextPart(parts, 'step two answer', 4)

    parts = replaceReasoningPart(parts, 'step two thought', 5)

    expect(drawn(parts)).toEqual([
      ['reasoning', 'step one thought'],
      ['text', 'step one answer'],
      ['tool-call', ''],
      ['reasoning', 'step two thought'],
      ['text', 'step two answer']
    ])
  })

  it('inserts the block when an earlier step already shows the same words', () => {
    const first = replaceReasoningPart(appendAssistantTextPart([], 'step one answer', 1), 'the same thought', 2)
    const withTool = upsertToolPart(first, { name: 'read_file', tool_id: 'tc-1' }, 'running', 3)
    const earlier = appendAssistantTextPart(withTool, 'step two answer', 4)

    const later = replaceReasoningPart(earlier, 'the same thought', 5)

    // The repeat belongs to the second step's own position, so it is drawn there; the first
    // step's block is left in place, as the object it already was.
    expect(drawn(later)).toEqual([
      ['reasoning', 'the same thought'],
      ['text', 'step one answer'],
      ['tool-call', ''],
      ['reasoning', 'the same thought'],
      ['text', 'step two answer']
    ])
    expect(later[0]).toBe(earlier[0])
  })
})

describe('a reasoning piece that arrives after its step already shows text', () => {
  it("lands above the second step's text and below the tool that starts that step", () => {
    const parts = appendReasoningPart(twoSteps(), 'step two thought', 4)

    expect(drawn(parts)).toEqual([
      ['text', 'step one answer'],
      ['tool-call', ''],
      ['reasoning', 'step two thought'],
      ['text', 'step two answer']
    ])
    expect(parts[0]).toMatchObject({ type: 'text', text: 'step one answer', timestamp: 1 })
  })

  it('joins a re-started block exactly as the stored reasoning joins it', () => {
    let parts = appendReasoningPart([], 'first thought', 1)
    parts = appendAssistantTextPart(parts, 'Working on it.', 2)
    parts = appendReasoningPart(parts, 'second thought', 3)

    // The backend stores one response's reasoning as its pieces joined with nothing between
    // them (`_finish_chat_stream`'s `"".join(reasoning_parts)` in
    // agent/chat_completion_helpers.py; a summary-part boundary arrives already de-glued by
    // `separate_glued_reasoning_blocks`), so a reload of that turn draws the run-on text.
    const [reloaded] = toChatMessages([
      { content: 'Working on it.', reasoning: 'first thoughtsecond thought', role: 'assistant', timestamp: 1 }
    ])

    expect(drawn(parts)).toEqual(drawn(reloaded.parts))
  })

  it('reopens a sealed reasoning part when it grows again', () => {
    let parts = appendReasoningPart([], 'first half', 1)
    parts = appendAssistantTextPart(parts, 'The answer.', 2)

    expect(parts[0].completedAt).toBe(2)

    parts = appendReasoningPart(parts, ' second half', 3)

    // The seal marked the handoff to the text, not the end of the thought.
    expect(parts[0].completedAt).toBeUndefined()
    expect(drawn(parts)).toEqual([
      ['reasoning', 'first half second half'],
      ['text', 'The answer.']
    ])
  })
})
