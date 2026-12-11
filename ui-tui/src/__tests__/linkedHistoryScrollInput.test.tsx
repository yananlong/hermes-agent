import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { resetOverlayState } from '../app/overlayStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { useInputHandlers } from '../app/useInputHandlers.js'

class FakeInput extends EventEmitter {
  chunks: string[] = []
  isRaw = false
  isTTY = true
  readableLength = 0
  ref = vi.fn()
  unref = vi.fn()
  setEncoding = vi.fn()
  setRawMode = vi.fn()

  read() {
    const next = this.chunks.shift() ?? null
    this.readableLength = this.chunks.length

    return next
  }

  send(data: string) {
    this.chunks.push(data)
    this.readableLength = this.chunks.length
    this.emit('readable')
  }
}

const settleInput = () => new Promise(resolve => setTimeout(resolve, 70))

let unmount = () => {}

afterEach(() => {
  unmount()
  resetUiState()
  resetOverlayState()
})

it('routes the dashboard Shift+Up PTY input into Ink transcript scrolling', async () => {
  resetUiState()
  resetOverlayState()
  patchUiState({ busy: false, sid: 'linked' })

  const scrollWithSelection = vi.fn()
  const stdin = new FakeInput()
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })

  function Harness() {
    useInputHandlers({
      actions: { countPrompts: () => 0, openBacktrack: vi.fn(), sys: vi.fn() },
      composer: {
        actions: {},
        refs: { historyRef: { current: [] }, queueRef: { current: [] } },
        state: { completions: [], input: '', inputBuf: [], queueEditIdx: null, queuedDisplay: [], tokens: [] }
      },
      gateway: { gw: { isCanonical: true } },
      terminal: {
        hasSelection: false,
        scrollRef: { current: null },
        scrollWithSelection,
        selection: {},
        stdout
      },
      voice: { enabled: false, recordKey: 'ctrl+b' },
      wheelStep: 3
    } as any)

    return null
  }

  const instance = renderSync(<Harness />, {
    exitOnCtrlC: false,
    patchConsole: false,
    stdin: stdin as any,
    stdout: stdout as any
  })

  unmount = () => instance.unmount()

  await settleInput()
  stdin.send('\u001B[1;2A')
  await settleInput()

  expect(scrollWithSelection).toHaveBeenCalledWith(-1)
})
