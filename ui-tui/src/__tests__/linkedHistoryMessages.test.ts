import { expect, it } from 'vitest'

import { toolResultDetails } from '../domain/childTranscript.js'
import { toLinkedHistoryMessages } from '../domain/linkedHistoryMessages.js'

it('preserves policy-filtered reasoning and full redacted tool data, but hides protected rows', () => {
  const messages = toLinkedHistoryMessages([
    { role: 'assistant', text: '', reasoning: 'safe reasoning' },
    {
      role: 'tool',
      name: 'terminal',
      args: { command: 'run the full command' },
      content: `result ${'x'.repeat(1000)} result-end`
    },
    { role: 'assistant', display_kind: 'hidden', text: 'SECRET', reasoning: 'SECRET' }
  ])

  expect(messages[0]).toMatchObject({ kind: 'trail', thinking: 'safe reasoning', linkedHistory: true })
  expect(messages[1]?.text).toContain('Terminal')
  expect(messages[1]?.linkedTool?.args).toContain('run the full command')
  expect(messages[1]?.linkedTool?.result).toContain('result-end')
  expect(JSON.stringify(messages)).not.toContain('SECRET')
})

it('pairs a native Codex command once and unwraps its terminal envelope', () => {
  const messages = toLinkedHistoryMessages([
    { role: 'user', text: 'Check the source' },
    {
      role: 'assistant',
      text: '',
      reasoning: 'Inspecting the source',
      tool_calls: [
        {
          id: 'cmd-1',
          type: 'function',
          function: { name: 'exec_command', arguments: '{"command":"rg hello src","cwd":"/repo"}' }
        }
      ]
    },
    {
      role: 'tool',
      tool_call_id: 'cmd-1',
      name: 'exec_command',
      context: 'rg hello src',
      args: { command: 'rg hello src', cwd: '/repo' },
      content: '{"exit_code":0,"output":"src/app.ts: hello\\n"}'
    },
    { role: 'assistant', text: 'Found it.' }
  ])

  expect(messages.map(message => message.role)).toEqual(['user', 'system', 'tool', 'assistant'])
  expect(messages[1]).toMatchObject({ kind: 'trail', thinking: 'Inspecting the source' })
  expect(messages[2]).toMatchObject({
    linkedTool: {
      complete: true,
      context: 'rg hello src',
      paired: true,
      succeeded: true
    }
  })
  expect(messages[2]?.linkedTool?.args).toContain('"cwd": "/repo"')
  expect(messages[2]?.linkedTool?.result).toContain('src/app.ts: hello')
  expect(messages[2]?.text).toContain('rg hello src')
  expect(messages[2]?.linkedTool?.result).not.toContain('"exit_code"')
  expect(JSON.stringify(messages)).not.toContain('"tool_calls"')
  expect(messages[3]?.text).toBe('Found it.')
})

it('keeps a call without a page-local result and an unpaired failure visible without claiming success', () => {
  const messages = toLinkedHistoryMessages([
    {
      role: 'assistant',
      text: '',
      tool_calls: [{ id: 'missing', function: { name: 'exec_command', arguments: '{"command":"echo pending"}' } }]
    },
    { role: 'tool', name: 'exec_command', args: { command: 'false' }, content: '{"exit_code":2,"output":"problem\\n"}' }
  ])

  expect(messages).toHaveLength(2)
  expect(messages[0]?.text).toContain('echo pending')
  expect(messages[0]?.linkedTool).toMatchObject({ complete: false, paired: false })
  expect(messages[0]?.linkedTool?.result).toBeUndefined()
  expect(messages[1]?.linkedTool).toMatchObject({ complete: true, error: true, exitCode: 2, paired: false })
  expect(messages[1]?.linkedTool?.result).toContain('problem')
  expect(messages[1]?.linkedTool?.result).toContain('2')
  expect(messages[1]?.linkedTool?.result).not.toContain('"exit_code"')
  expect(messages[1]?.linkedTool?.succeeded).toBe(false)
})

it('pairs multiple calls by id even when results arrive in a different order and preserves unknown shapes', () => {
  const messages = toLinkedHistoryMessages([
    {
      role: 'assistant',
      text: 'I will inspect both sources.',
      tool_calls: [
        { id: 'first', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { id: 'second', name: 'custom_lookup', args: { query: 'match' } }
      ]
    },
    { role: 'tool', tool_call_id: 'second', name: 'custom_lookup', content: { items: ['one', 'two'] } },
    { role: 'tool', tool_call_id: 'first', name: 'read_file', content: 'file contents' }
  ])

  expect(messages.map(message => message.role)).toEqual(['assistant', 'tool', 'tool'])
  expect(messages[0]?.text).toBe('I will inspect both sources.')
  expect(messages[1]?.linkedTool).toMatchObject({ callId: 'first', complete: true, paired: true, name: 'read_file' })
  expect(messages[1]?.linkedTool?.result).toBe('file contents')
  expect(messages[2]?.linkedTool).toMatchObject({
    callId: 'second',
    complete: true,
    paired: true,
    name: 'custom_lookup'
  })
  expect(messages[2]?.linkedTool?.args).toContain('match')
  expect(messages[2]?.linkedTool?.result).toContain('"items"')
  expect(messages[2]?.linkedTool?.result).toContain('one')
})

it('does not reveal hidden tool calls and keeps a visible result without its hidden call', () => {
  const messages = toLinkedHistoryMessages([
    {
      role: 'assistant',
      display_kind: 'hidden',
      text: 'SECRET',
      tool_calls: [{ id: 'hidden-call', function: { name: 'private_tool', arguments: '{"token":"SECRET"}' } }]
    },
    { role: 'tool', tool_call_id: 'hidden-call', name: 'private_tool', content: 'visible result' }
  ])

  expect(messages).toHaveLength(1)
  expect(messages[0]?.linkedTool).toMatchObject({ complete: true, paired: false })
  expect(messages[0]?.linkedTool?.result).toBe('visible result')
  expect(JSON.stringify(messages)).not.toContain('SECRET')
})

it('unwraps empty terminal success and keeps JSON command output as the command output', () => {
  const empty = toolResultDetails('{"exit_code":0,"output":""}')
  const jsonOutput = toolResultDetails('{"exit_code":0,"output":"{\\"ok\\":true,\\"count\\":3}"}')

  expect(empty).toMatchObject({ succeeded: true, text: '' })
  expect(jsonOutput).toMatchObject({ succeeded: true, text: '{"ok":true,"count":3}' })
})

it('unwraps MCP typed text blocks while retaining structured and non-text result metadata', () => {
  const result = toolResultDetails(
    JSON.stringify({
      content: [
        { type: 'text', text: '{"matches":["a.ts"]}', annotations: { audience: ['user'] } },
        { type: 'resource_link', uri: 'file:///a.ts' }
      ],
      structuredContent: { count: 1 },
      _meta: { source: 'workspace search' },
      isError: false
    })
  )
  const failure = toolResultDetails({ content: [{ type: 'text', text: 'lookup failed' }], isError: true })

  expect(result.text).toContain('{"matches":["a.ts"]}')
  expect(result.text).toContain('Text metadata:')
  expect(result.text).toContain('Additional content:')
  expect(result.text).toContain('Structured result:')
  expect(result.text).toContain('workspace search')
  expect(result.text).not.toContain('"content":')
  expect(result.succeeded).toBeUndefined()
  expect(failure).toMatchObject({ error: true, succeeded: false, text: 'lookup failed' })
})
