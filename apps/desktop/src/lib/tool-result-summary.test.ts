import { describe, expect, it } from 'vitest'

import { extractToolErrorMessage, formatToolResultSummary } from './tool-result-summary'

describe('formatToolResultSummary', () => {
  it('unwraps wrapper payloads into structured key-value lines', () => {
    const summary = formatToolResultSummary({
      success: true,
      result: {
        data: {
          path: '/tmp/demo.txt',
          status: 'ok',
          lines_written: 12,
          checksum: 'abc123'
        }
      }
    })

    expect(summary).toContain('- Path: /tmp/demo.txt')
    expect(summary).toContain('- Status: ok')
    expect(summary).toContain('- Lines Written: 12')
    expect(summary).not.toContain('"path"')
  })

  it('summarizes object arrays as readable list items', () => {
    const summary = formatToolResultSummary([
      { title: 'First result', snippet: 'alpha preview text' },
      { title: 'Second result', status: 'cached' },
      { title: 'Third result', summary: 'more details' },
      { title: 'Fourth result', summary: 'line 4' },
      { title: 'Fifth result', summary: 'line 5' },
      { title: 'Sixth result', summary: 'line 6' },
      { title: 'Seventh result', summary: 'line 7' }
    ])

    expect(summary).toContain('- First result - alpha preview text')
    expect(summary).toContain('- Second result (cached)')
    expect(summary).toContain('- … 1 more item')
  })

  it('truncates long field values for compact display', () => {
    const summary = formatToolResultSummary({
      message: 'ok',
      details: `prefix ${'x'.repeat(500)}`
    })

    const detailsLine = summary.split('\n').find(line => line.startsWith('- Details:'))

    expect(detailsLine).toBeTruthy()
    expect(detailsLine?.length).toBeLessThan(230)
    expect(detailsLine).toContain('…')
  })

  it('formats stringified json payloads without raw dumps', () => {
    const summary = formatToolResultSummary(
      JSON.stringify({
        data: {
          title: 'Build report',
          completed: true
        }
      })
    )

    expect(summary).toContain('- Title: Build report')
    expect(summary).toContain('- Completed: true')
  })

  // Codex (and any MCP server) returns tool output as typed content blocks. An item/field count
  // there is not a summary: it hides the only thing the tool said.
  it('reads an MCP content envelope as its text instead of an item count', () => {
    expect(formatToolResultSummary({ content: [{ type: 'text', text: 'issue #1 alpha' }] })).toBe('issue #1 alpha')
    expect(
      formatToolResultSummary(
        JSON.stringify({
          content: [
            { type: 'text', text: 'line one' },
            { type: 'text', text: 'line two' }
          ]
        })
      )
    ).toBe('line one\n\nline two')
  })

  it('names a non-text MCP block so the reader knows the result carried one', () => {
    const summary = formatToolResultSummary({
      content: [{ type: 'text', text: 'chart attached' }, { type: 'image' }]
    })

    expect(summary).toContain('chart attached')
    expect(summary).toContain('[image]')
  })

  it('reads a bare content-block list, the shape a Codex dynamic tool call reports', () => {
    expect(formatToolResultSummary([{ type: 'text', text: 'sent to bob' }])).toBe('sent to bob')
  })

  it('keeps the key-value path for a record that is more than an MCP envelope', () => {
    const summary = formatToolResultSummary({ content: [{ type: 'text', text: 'payload' }], status: 'ok' })

    expect(summary).toContain('- Status: ok')
    expect(summary).toContain('- Content:')
  })
})

describe('extractToolErrorMessage', () => {
  it('requires a failure envelope before interpreting returned data as an error', () => {
    const payload = { output: { error: { message: 'Connection refused' } } }

    for (const result of [payload, { meta: payload }, { success: true, result: payload }]) {
      expect(extractToolErrorMessage(result)).toBe('')
    }

    expect(extractToolErrorMessage({ success: false, result: payload })).toBe('Connection refused')
  })

  it('finds nested error messages through wrappers', () => {
    const error = extractToolErrorMessage({
      success: false,
      result: {
        output: {
          error: {
            message: 'Permission denied writing /tmp/demo.txt'
          }
        }
      }
    })

    expect(error).toBe('Permission denied writing /tmp/demo.txt')
  })

  it('does not treat successful payload messages as errors', () => {
    const error = extractToolErrorMessage({
      success: true,
      message: 'Completed successfully',
      data: { count: 3 }
    })

    expect(error).toBe('')
  })

  it('ignores placeholder error fields in successful payloads', () => {
    const error = extractToolErrorMessage({
      success: true,
      data: {
        error: 'none',
        status: 'ok'
      }
    })

    expect(error).toBe('')
  })
})
