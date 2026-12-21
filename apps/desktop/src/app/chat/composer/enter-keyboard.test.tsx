// @vitest-environment jsdom
import { AssistantRuntimeProvider, type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, createEvent, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'
import { I18nProvider } from '@/i18n'
import { $busyInputConfig } from '@/store/busy-input-mode'
import { clearComposerDraft, clearSessionDraft, mainComposerScope } from '@/store/composer'
import {
  $queuedPromptsBySession,
  enqueueQueuedPrompt,
  getQueuedPrompts,
  resetFrozenQueuedTransportsForTests
} from '@/store/composer-queue'
import { endReplyPause, markReplyPaused } from '@/store/paused-replies'
import { $activeGatewayProfile } from '@/store/profile'
import { clearAllPrompts, hasBlockingPromptRequest, setApprovalRequest } from '@/store/prompts'
import { setReactionsEnabled } from '@/store/reactions-enabled'
import { $connection, setGatewayState, setSessionsLoading } from '@/store/session'
import { clearAllSessionStates } from '@/store/session-states'

import { composerPlainText, RICH_INPUT_SLOT } from './rich-editor'
import type { ChatBarProps, ChatBarState } from './types'

import { ChatBar } from './index'

const state: ChatBarState = {
  model: { canSwitch: false, model: '', provider: '' },
  tools: { enabled: false, label: '' },
  voice: { enabled: false, active: false }
}

type Submit = ChatBarProps['onSubmit']
type Steer = NonNullable<ChatBarProps['onSteer']>

interface View {
  busy?: boolean
  disabled?: boolean
  onCancel: ChatBarProps['onCancel']
  onSteer: Steer
  onSubmit: Submit
}

function Harness({ busy = false, disabled = false, onCancel, onSteer, onSubmit }: View) {
  const runtime = useExternalStoreRuntime({
    convertMessage: (message: ThreadMessageLike) => message,
    isRunning: busy,
    messages: [] as ThreadMessageLike[],
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <ChatBar
            busy={busy}
            disabled={disabled}
            gateway={null}
            onCancel={onCancel}
            onSteer={onSteer}
            onSubmit={onSubmit}
            queueSessionKey="stored-keys"
            sessionId="rt-keys"
            state={state}
          />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

const settle = (ms = 0) => act(() => new Promise<void>(resolve => window.setTimeout(resolve, ms)))

function caretToEnd(editor: HTMLElement) {
  const range = window.document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function mount(view: Partial<View> = {}) {
  const onCancel = vi.fn<ChatBarProps['onCancel']>(async () => {})
  const onSteer = vi.fn<Steer>(async () => true)
  const onSubmit = vi.fn<Submit>(async () => true)
  const rendered = render(
    <Harness onCancel={onCancel} onSteer={onSteer} onSubmit={onSubmit} {...view} />
  )
  const editor = rendered.container.querySelector<HTMLElement>(`[data-slot="${RICH_INPUT_SLOT}"]`)!
  editor.tabIndex = 0

  return { editor, onCancel, onSteer, onSubmit, rendered }
}

async function type(editor: HTMLElement, text: string) {
  await act(async () => {
    editor.focus()
    editor.textContent = text
    caretToEnd(editor)
    fireEvent.input(editor)
  })
  await settle(50)
}

async function pressKey(
  editor: HTMLElement,
  init: Record<string, unknown> = {},
  { browserNewline = false }: { browserNewline?: boolean } = {}
) {
  const event = createEvent.keyDown(editor, { key: 'Enter', ...init })

  await act(async () => {
    editor.dispatchEvent(event)

    // jsdom has no contentEditable editing default. Emulate Chromium's newline
    // only when the real ChatBar handler leaves the key unprevented; a submit
    // or list handler that cancels it must not get a synthetic newline.
    if (browserNewline && !event.defaultPrevented) {
      editor.append(editor.ownerDocument.createTextNode('\n'))
      fireEvent.input(editor)
    }
  })
  await settle(50)

  return event
}

beforeEach(() => {
  window.localStorage.clear()
  clearSessionDraft('stored-keys')
  clearComposerDraft()
  resetFrozenQueuedTransportsForTests()
  setSessionsLoading(false)
  setGatewayState('open')
  $connection.set({ mode: 'local', wsUrl: 'ws://localhost/api/ws?native_dial=unminted' } as HermesConnection)
})

afterEach(() => {
  cleanup()
  mainComposerScope.clear()
  clearSessionDraft('stored-keys')
  clearComposerDraft()
  clearAllSessionStates()
  clearAllPrompts()
  endReplyPause('stored-keys')
  $queuedPromptsBySession.set({})
  resetFrozenQueuedTransportsForTests()
  $activeGatewayProfile.set('default')
  $connection.set(null)
  $busyInputConfig.set(null)
  setGatewayState('idle')
  setSessionsLoading(true)
  window.localStorage.clear()
})

describe('real ChatBar keyboard mapping', () => {
  it('plain Enter edits a newline without sending, steering, queueing, draining, or delivering', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    act(() => {
      enqueueQueuedPrompt('stored-keys', { attachments: [], text: 'already queued' })
    })
    await settle(50)
    onSubmit.mockClear()
    await type(editor, 'first line')

    const event = await pressKey(editor, {}, { browserNewline: true })

    expect(event.defaultPrevented).toBe(true)
    expect(composerPlainText(editor)).toBe('first line\n')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys').map(entry => entry.text)).toEqual(['already queued'])
  })

  it.each([{ ctrlKey: true }, { metaKey: true }])('Cmd/Ctrl+Enter sends a normal idle draft: %o', async modifier => {
    const { editor, onCancel, onSteer, onSubmit } = mount()
    await type(editor, 'send this')

    await pressKey(editor, modifier)

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toBe('send this')
    expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBeUndefined()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it.each([false, true])('plain Enter does not drain or deliver an empty draft (busy=%s)', async busy => {
    if (!busy) {
      markReplyPaused('stored-keys')
    }
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy })
    act(() => {
      enqueueQueuedPrompt('stored-keys', { attachments: [], text: 'already queued' })
    })
    onSubmit.mockClear()
    onSteer.mockClear()

    const event = await pressKey(editor, {}, { browserNewline: true })

    expect(event.defaultPrevented).toBe(true)
    expect(composerPlainText(editor)).toBe('\n')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys').map(entry => entry.text)).toEqual(['already queued'])
  })

  it('control: idle explicit Enter drains the next queued prompt', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount()
    act(() => {
      enqueueQueuedPrompt('stored-keys', { attachments: [], text: 'already queued' })
    })
    onSubmit.mockClear()

    const event = await pressKey(editor, { ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toBe('already queued')
    expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBe(true)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys')).toEqual([])
  })

  it.each(['interrupt', 'queue', 'steer', null] as const)(
    'busy explicit Enter delivers the queued draft to the live turn with mode steer (busyInputMode=%s)',
    async mode => {
      const connection = {
        connectionId: 'local-keys',
        mode: 'remote',
        wsUrl: 'wss://keys.example/api/ws'
      } as HermesConnection
      $connection.set(connection)
      $busyInputConfig.set(
        mode === null ? null : { connection, mode, owner: JSON.stringify(['local-keys', 'default']) }
      )
      const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
      act(() => {
        enqueueQueuedPrompt('stored-keys', { attachments: [], text: 'already queued' })
      })
      onSteer.mockClear()

      const event = await pressKey(editor, { ctrlKey: true })

      expect(event.defaultPrevented).toBe(true)
      await vi.waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1))
      expect(onSteer.mock.calls[0]?.[0]).toBe('already queued')
      expect(onSteer).toHaveBeenCalledWith('already queued', 'steer')
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
      expect(getQueuedPrompts('stored-keys')).toEqual([])
    }
  )

  it('plain Enter does not execute a slash command', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    await type(editor, '/status')

    const event = await pressKey(editor, {}, { browserNewline: true })

    expect(event.defaultPrevented).toBe(true)
    expect(composerPlainText(editor)).toBe('/status\n')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys')).toEqual([])
  })

  it('busy explicit Enter executes a slash command instead of steering or queueing', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    await type(editor, '/status')

    const event = await pressKey(editor, { ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toBe('/status')
    expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBeUndefined()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys')).toEqual([])
  })

  it('control: busy explicit Enter queues attachments instead of steering', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    act(() => {
      mainComposerScope.$attachments.set([{ id: 'notes', kind: 'file', label: 'notes.md' }])
    })
    await type(editor, 'with attachment')

    await pressKey(editor, { ctrlKey: true })

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[1]).toMatchObject({ fromQueue: true })
    expect(onSubmit.mock.calls[0]?.[1]?.attachments).toHaveLength(1)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('control: busy explicit Enter queues behind a blocking prompt without dismissing it', async () => {
    setApprovalRequest({ command: 'rm -rf /tmp/x', description: 'dangerous', sessionId: 'rt-keys' })
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    await type(editor, 'follow-up')

    await pressKey(editor, { ctrlKey: true })

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBe(true)
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(hasBlockingPromptRequest('rt-keys')).toBe(true)
  })

  it.each([
    { init: { isComposing: true }, label: 'composition' },
    { init: { keyCode: 229 }, label: 'keyCode 229' }
  ])('control: IME $label guard blocks explicit Enter', async ({ init }) => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    await type(editor, 'preedit')

    const event = await pressKey(editor, { ctrlKey: true, ...init })

    expect(event.defaultPrevented).toBe(false)
    expect(composerPlainText(editor)).toBe('preedit')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it.each([false, true])('Shift+Enter inserts one controlled newline without submission (busy=%s)', async busy => {
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy })
    await type(editor, 'first line')

    const event = await pressKey(editor, { shiftKey: true }, { browserNewline: true })

    expect(event.defaultPrevented).toBe(true)
    expect(composerPlainText(editor)).toBe('first line\n')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('Shift+Enter inserts one newline into an empty editor', async () => {
    const { editor, onCancel, onSteer, onSubmit } = mount()

    const event = await pressKey(editor, { shiftKey: true }, { browserNewline: true })

    expect(event.defaultPrevented).toBe(true)
    expect(composerPlainText(editor)).toBe('\n')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    'busy Cmd/Ctrl+Shift+Enter queues the draft: %o',
    async modifier => {
      const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
      await type(editor, 'queue this')

      const event = await pressKey(editor, { ...modifier, shiftKey: true })

      expect(event.defaultPrevented).toBe(true)
      await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(onSubmit.mock.calls[0]?.[0]).toBe('queue this')
      expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBe(true)
      expect(onSteer).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    }
  )

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    'idle Cmd/Ctrl+Shift+Enter is a prevented no-op: %o',
    async modifier => {
      const { editor, onCancel, onSteer, onSubmit } = mount()
      await type(editor, 'leave this draft')

      const event = await pressKey(editor, { ...modifier, shiftKey: true })

      expect(event.defaultPrevented).toBe(true)
      expect(composerPlainText(editor)).toBe('leave this draft')
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onSteer).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
      expect(getQueuedPrompts('stored-keys')).toEqual([])
    }
  )

  it.each([false, true])(
    'replyPaused queues Cmd/Ctrl+Shift+Enter while busy=false (disabled=%s)',
    async disabled => {
      markReplyPaused('stored-keys')
      const { editor, onCancel, onSteer, onSubmit } = mount({ busy: false, disabled })
      await type(editor, 'queue this')

      const event = await pressKey(editor, { ctrlKey: true, shiftKey: true })

      expect(event.defaultPrevented).toBe(true)
      expect(getQueuedPrompts('stored-keys').map(entry => entry.text)).toEqual(['queue this'])
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onSteer).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    }
  )

  it.each([
    { mode: 'interrupt', modifier: { ctrlKey: true } },
    { mode: 'queue', modifier: { ctrlKey: true } },
    { mode: 'interrupt', modifier: { metaKey: true } },
    { mode: 'queue', modifier: { metaKey: true } }
  ] as const)(
    'busy Cmd/Ctrl+Enter explicitly steers with mode steer, independent of busyInputMode=$mode and %o',
    async ({ mode, modifier }) => {
    $connection.set({ connectionId: 'local-keys', mode: 'remote', wsUrl: 'wss://keys.example/api/ws' } as HermesConnection)
    $busyInputConfig.set({
      connection: $connection.get(),
      mode,
      owner: JSON.stringify(['local-keys', 'default'])
    })
    const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
    await type(editor, 'correct course')

    await pressKey(editor, modifier)

    await vi.waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1))
    expect(onSteer).toHaveBeenCalledWith('correct course', 'steer')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    expect(getQueuedPrompts('stored-keys')).toEqual([])
  })

  describe('highlighted completion Enter routing', () => {
    const emojiData = [{ emoji: '😄', hexcode: '1F604', label: 'grinning face with smiling eyes', tags: ['smile'] }]
    const emojiCodes = { '1F604': ['smile'] }

    beforeEach(() => {
      setReactionsEnabled(true)
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input)

          return new Response(JSON.stringify(url.includes('shortcodes') ? emojiCodes : emojiData), {
            headers: { 'content-type': 'application/json' }
          })
        })
      )
    })

    afterEach(() => {
      setReactionsEnabled(false)
      vi.unstubAllGlobals()
    })

    async function openCompletion(editor: HTMLElement, explicit = true) {
      await type(editor, ':smi')
      await act(async () => {
        fireEvent.keyUp(editor, { key: 'i' })
      })
      await vi.waitFor(() => expect(editor.ownerDocument.querySelector('[role="listbox"] button')).not.toBeNull(), {
        timeout: 10_000
      })

      if (explicit) {
        await act(async () => {
          fireEvent.keyDown(editor, { key: 'ArrowDown' })
        })
        await settle(50)
        expect(editor.ownerDocument.querySelector('[data-highlighted]')).not.toBeNull()
      }
    }

    it.each([{ ctrlKey: true }, { metaKey: true }])(
      'modified Enter sends the typed draft instead of an explicitly highlighted completion: %o',
      async modifier => {
        const { editor, onCancel, onSteer, onSubmit } = mount()
        await openCompletion(editor)

        const event = await pressKey(editor, modifier)

        expect(event.defaultPrevented).toBe(true)
        expect(onSubmit).toHaveBeenCalledTimes(1)
        expect(onSubmit.mock.calls[0]?.[0]).toBe(':smi')
        expect(onSteer).not.toHaveBeenCalled()
        expect(onCancel).not.toHaveBeenCalled()
        expect(composerPlainText(editor)).not.toContain('😄')
      }
    )

    it.each([{ ctrlKey: true }, { metaKey: true }])(
      'busy modified Enter steers the typed draft instead of accepting an explicit completion: %o',
      async modifier => {
        const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
        await openCompletion(editor)

        const event = await pressKey(editor, modifier)

        expect(event.defaultPrevented).toBe(true)
        expect(onSteer).toHaveBeenCalledTimes(1)
        expect(onSteer).toHaveBeenCalledWith(':smi', 'steer')
        expect(onSubmit).not.toHaveBeenCalled()
        expect(onCancel).not.toHaveBeenCalled()
        expect(composerPlainText(editor)).not.toContain('😄')
      }
    )

    it.each([{ ctrlKey: true }, { metaKey: true }])(
      'busy modified Shift+Enter queues the typed draft instead of accepting an explicit completion: %o',
      async modifier => {
        const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
        await openCompletion(editor)

        const event = await pressKey(editor, { ...modifier, shiftKey: true })

        expect(event.defaultPrevented).toBe(true)
        expect(onSubmit).toHaveBeenCalledTimes(1)
        expect(onSubmit.mock.calls[0]?.[0]).toBe(':smi')
        expect(onSubmit.mock.calls[0]?.[1]?.fromQueue).toBe(true)
        expect(onSteer).not.toHaveBeenCalled()
        expect(onCancel).not.toHaveBeenCalled()
        expect(composerPlainText(editor)).not.toContain('😄')
      }
    )

    it.each([{ shiftKey: false }, { shiftKey: true }])(
      'control: Enter and Shift+Enter still insert a newline over an explicit completion: %o',
      async init => {
        const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
        await openCompletion(editor)

        const event = await pressKey(editor, init, { browserNewline: true })

        expect(event.defaultPrevented).toBe(true)
        expect(composerPlainText(editor)).toBe(':smi\n')
        expect(onSubmit).not.toHaveBeenCalled()
        expect(onSteer).not.toHaveBeenCalled()
        expect(onCancel).not.toHaveBeenCalled()
        expect(getQueuedPrompts('stored-keys')).toEqual([])
      }
    )

    it('control: an implicit completion highlight does not change modified Enter steering', async () => {
      const { editor, onCancel, onSteer, onSubmit } = mount({ busy: true })
      await openCompletion(editor, false)

      await pressKey(editor, { ctrlKey: true })

      expect(onSteer).toHaveBeenCalledTimes(1)
      expect(onSteer).toHaveBeenCalledWith(':smi', 'steer')
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    })

    it('control: interrupt form submission keeps redirect mode while the chord steers', async () => {
      const connection = {
        connectionId: 'local-keys',
        mode: 'remote',
        wsUrl: 'wss://keys.example/api/ws'
      } as HermesConnection
      $connection.set(connection)
      $busyInputConfig.set({ connection, mode: 'interrupt', owner: JSON.stringify(['local-keys', 'default']) })
      const { editor, onCancel, onSteer, onSubmit, rendered } = mount({ busy: true })
      await type(editor, 'click redirect')
      const form = rendered.container.querySelector('form')

      expect(form).not.toBeNull()
      await act(async () => {
        fireEvent.submit(form!)
      })

      await vi.waitFor(() => expect(onSteer).toHaveBeenCalledWith('click redirect', 'interrupt'))
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()
    })
  })
})
