import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { MessageLine } from '../components/messageLine.js'
import { DEFAULT_THEME } from '../theme.js'
import type { Msg } from '../types.js'

const unmounts: Array<() => void> = []

afterEach(() => {
  unmounts.splice(0).forEach(fn => fn())
})

const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const mount = (msg: Msg) => {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: 100, isTTY: false, rows: 40 })
  Object.assign(stdin, { isTTY: false })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSync(<MessageLine cols={100} msg={msg} t={DEFAULT_THEME} />, {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  unmounts.push(() => {
    instance.unmount()
    instance.cleanup()
  })

  return { output: () => output }
}

describe('linked history tool rows', () => {
  it('renders a linked history row that carries no linkedTool activity payload', async () => {
    const { output } = mount({ linkedHistory: true, role: 'tool', text: 'linked tool output' })

    await settle()

    expect(output()).toContain('linked tool output')
  })
})
