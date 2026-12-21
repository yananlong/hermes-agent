import { describe, expect, it } from 'vitest'

import type { ChatMessage } from './chat-messages/types'
import {
  CODEX_SUBAGENT_ACTIVITY_TOOL,
  codexSubagentActivitiesFromMessages,
  codexSubagentActivityFromArgs,
  splitLegacyCodexSubagentActivity
} from './codex-subagent-activity'

describe('Codex subagent activity parsing', () => {
  it('keeps the child trace target and readable lifecycle metadata without promoting private fields', () => {
    expect(
      codexSubagentActivityFromArgs({
        agentThreadId: 'child-private-thread',
        agentPath: '/home/private/agent-config',
        kind: 'interacted',
        model: 'gpt-6.2-codex',
        reasoningEffort: 'high'
      })
    ).toEqual({
      agentThreadId: 'child-private-thread',
      kind: 'interacted',
      model: 'gpt-6.2-codex',
      reasoningEffort: 'high'
    })
  })

  it('uses the resolved nested route identity before flat requested metadata', () => {
    expect(
      codexSubagentActivityFromArgs({
        agent_thread_id: 'child-route',
        kind: 'completed',
        model: 'requested-model',
        reasoning_effort: 'low',
        route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' }
      })
    ).toEqual({
      agentThreadId: 'child-route',
      kind: 'completed',
      model: 'resolved-model',
      provider: 'openai-codex',
      reasoningEffort: 'high'
    })
  })

  it('keeps null nested route fields unknown instead of requesting metadata', () => {
    expect(
      codexSubagentActivityFromArgs({
        agent_thread_id: 'child-unknown-route',
        kind: 'completed',
        model: 'requested-model',
        provider: 'requested-provider',
        reasoning_effort: 'low',
        route: { model: null, provider: null, reasoning_effort: null }
      })
    ).toEqual({
      agentThreadId: 'child-unknown-route',
      kind: 'completed'
    })
  })

  it('collapses lifecycle history to the latest row per thread and excludes hidden or interim messages', () => {
    const part = (args: unknown) => ({
      type: 'tool-call' as const,
      toolName: CODEX_SUBAGENT_ACTIVITY_TOOL,
      args
    })
    const messages = [
      {
        id: 'visible',
        role: 'assistant',
        parts: [
          part({ kind: 'started', agent_thread_id: 'thread-a', model: 'model-a' }),
          part({ kind: 'interacted', agent_thread_id: 'thread-a', model: 'model-b' }),
          part({ kind: 'completed', agent_thread_id: 'thread-a', model: 'model-c' }),
          part({ kind: 'started', agent_thread_id: 'thread-b' })
        ]
      },
      {
        id: 'hidden',
        role: 'assistant',
        hidden: true,
        parts: [part({ kind: 'completed', agent_thread_id: 'thread-hidden' })]
      },
      {
        id: 'interim',
        role: 'assistant',
        interim: true,
        parts: [part({ kind: 'completed', agent_thread_id: 'thread-interim' })]
      }
    ] as ChatMessage[]

    expect(codexSubagentActivitiesFromMessages(messages).map(row => row.activity)).toEqual([
      { agentThreadId: 'thread-a', kind: 'completed', model: 'model-c' },
      { agentThreadId: 'thread-b', kind: 'started' }
    ])
  })

  it('drops malformed activities without a trace target while retaining valid identified rows', () => {
    const part = (args: unknown) => ({
      type: 'tool-call' as const,
      toolName: CODEX_SUBAGENT_ACTIVITY_TOOL,
      args
    })
    const messages = [
      {
        id: 'visible',
        role: 'assistant',
        parts: [part({ kind: 'completed' }), part({ kind: 'started', agent_thread_id: 'thread-valid' })]
      }
    ] as ChatMessage[]

    expect(codexSubagentActivitiesFromMessages(messages).map(row => row.activity)).toEqual([
      { agentThreadId: 'thread-valid', kind: 'started' }
    ])
  })

  it.each([null, [], 'not json', { kind: 'unknown', agent_thread_id: 42, model: ' ' }])(
    'fails closed on malformed or missing activity fields: %j',
    value => {
      expect(codexSubagentActivityFromArgs(value)).toEqual({})
    }
  )

  it('replaces valid legacy opaque rows and preserves surrounding assistant prose', () => {
    const payload = JSON.stringify({
      id: 'item-1',
      kind: 'completed',
      agentThreadId: 'child-thread',
      agentPath: 'root/worker',
      model: 'gpt-6.2-codex',
      reasoningEffort: 'medium'
    })

    const segments = splitLegacyCodexSubagentActivity(`Before.\n[codex subAgentActivity] ${payload}\nAfter.`)

    expect(segments).toEqual([
      { type: 'text', text: 'Before.\n' },
      {
        type: 'activity',
        id: 'codex_subAgentActivity_item-1',
        activity: {
          agentThreadId: 'child-thread',
          kind: 'completed',
          model: 'gpt-6.2-codex',
          reasoningEffort: 'medium'
        }
      },
      { type: 'text', text: '\nAfter.' }
    ])
  })

  it('keeps malformed legacy rows visible and still renders valid records with incomplete metadata', () => {
    expect(splitLegacyCodexSubagentActivity('[codex subAgentActivity] {broken')).toEqual([
      { type: 'text', text: '[codex subAgentActivity] {broken' }
    ])

    expect(splitLegacyCodexSubagentActivity('[codex subAgentActivity] {"kind":"completed"}')).toEqual([
      { type: 'text', text: '[codex subAgentActivity] {"kind":"completed"}' }
    ])
  })
})
