import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React, { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { resetOverlayState } from '../app/overlayStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { useInputHandlers } from '../app/useInputHandlers.js'
import { TextInput } from '../components/textInput.js'
import { DEFAULT_VOICE_RECORD_KEY } from '../lib/platform.js'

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

const wait = () => new Promise(resolve => setTimeout(resolve, 70))
let cleanup = () => {}

afterEach(() => {
  cleanup()
  resetUiState()
  resetOverlayState()
})

it.each([
  ['kitty CSI-u', '\x1b[103;6u'],
  ['xterm modifyOtherKeys', '\x1b[27;6;71~'],
  ['tmux CSI-u', '\x1b[7;2u']
])('jumps to the transcript end for %s without changing the composer or Ctrl+G', async (_name, chord) => {
  resetUiState()
  resetOverlayState()
  patchUiState({ busy: false, sid: 'owner' })

  const stdin = new FakeInput()
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  const scrollToBottom = vi.fn()
  const openEditor = vi.fn(async () => {})
  let currentDraft = ''

  function Harness() {
    const [draft, setDraft] = useState('')
    currentDraft = draft
    useInputHandlers({
      actions: { countPrompts: () => 0, openBacktrack: vi.fn(), sys: vi.fn() },
      composer: {
        actions: { openEditor },
        refs: { historyRef: { current: [] }, queueRef: { current: [] } },
        state: { completions: [], input: draft, inputBuf: [], queueEditIdx: null, queuedDisplay: [], tokens: [] }
      },
      gateway: { gw: { isCanonical: true } },
      terminal: {
        hasSelection: false,
        scrollRef: { current: { scrollToBottom } },
        scrollWithSelection: vi.fn(),
        selection: { clearSelection: vi.fn() },
        stdout
      },
      voice: { enabled: false, recordKey: DEFAULT_VOICE_RECORD_KEY },
      wheelStep: 3
    } as any)
    return <TextInput columns={80} onChange={setDraft} value={draft} />
  }

  const instance = renderSync(<Harness />, {
    exitOnCtrlC: false,
    patchConsole: false,
    stdin: stdin as any,
    stdout: stdout as any
  })
  cleanup = () => {
    instance.unmount()
    instance.cleanup()
  }

  await wait()
  stdin.send('draft')
  await wait()
  stdin.send(chord)
  await wait()

  expect(scrollToBottom).toHaveBeenCalledTimes(1)
  expect(openEditor).not.toHaveBeenCalled()
  expect(currentDraft).toBe('draft')

  stdin.send('G')
  await wait()
  expect(currentDraft).toBe('draftG')

  stdin.send('\x1b[103;2u')
  await wait()
  expect(currentDraft).toBe('draftGG')

  stdin.send('\x07')
  await wait()
  expect(openEditor).toHaveBeenCalledTimes(1)
  expect(scrollToBottom).toHaveBeenCalledTimes(1)
  expect(currentDraft).toBe('draftGG')
})
