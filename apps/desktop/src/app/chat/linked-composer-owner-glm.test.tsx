// @vitest-environment jsdom
// Regression probes for linked composer ownership, capability wiring, and lineage history.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type * as React from 'react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { stubThreadEnvironment } from '@/components/assistant-ui/test-utils'
import type { TranscriptWindowValue } from '@/components/assistant-ui/thread/transcript-window'
import type * as HermesApi from '@/hermes'
import { getOlderSessionMessages } from '@/hermes'
import { assistantTextPart, type ChatMessage } from '@/lib/chat-messages'
import { RENDER_WEIGHT_CHARS } from '@/lib/render-weight'
import { $primaryGatewayRoute } from '@/store/gateway-primary-route'
import { $activeGatewayProfile, $activeProfile } from '@/store/profile'
import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $contextSuggestions,
  $cronSessions,
  $currentCwd,
  $currentModel,
  $currentProvider,
  $freshDraftReady,
  $gatewayState,
  $messages,
  $messagingSessions,
  $selectedStoredSessionId,
  $sessions,
  $unlistedSessionOwnerRows,
  _resetSessionOwnerHintsForTests,
  getSessionOwnerHint,
  setConnection,
  setSessionOwnerHint
} from '@/store/session'
import type * as SessionStates from '@/store/session-states'
import { $sessionTiles, sessionTileDelegate } from '@/store/session-states'
import { $transcriptTailBySessionId, recordTranscriptTail, transcriptTailState } from '@/store/transcript-tail'

import type * as RoutesModule from '../routes'
import type * as Capability from '../session-import/capability'

import { _resetTranscriptBackfillForTests } from './transcript-backfill'

type Owner = { connectionId: string; profile: string; targetProfile?: string }

const capabilityProbe = vi.hoisted(() => ({
  owners: [] as Owner[],
  writableOwners: null as null | string[]
}))

const shellProbe = vi.hoisted(() => ({ chatBar: 0, shell: 0, thread: 0 }))
const historyProbe = vi.hoisted(() => ({ enabled: false, window: null as TranscriptWindowValue | null }))

const ownerKey = (owner: Owner) => JSON.stringify([owner.connectionId, owner.profile, owner.targetProfile ?? null])

vi.mock('../session-import/capability', async importOriginal => {
  const actual = await importOriginal<typeof Capability>()

  return {
    ...actual,
    readHostCapability: async (owner: unknown) => {
      const typed = owner as Owner
      capabilityProbe.owners.push(typed)
      const writable =
        capabilityProbe.writableOwners === null || capabilityProbe.writableOwners.includes(ownerKey(typed))

      return {
        state: 'ready',
        status: {
          host: 'glm-host',
          agents: [
            {
              agent: 'codex',
              label: 'Codex',
              store: { available: true, readable: true, reason_code: null, reason: null },
              cli: {
                available: true,
                command: 'codex',
                path: '~/.local/bin/codex',
                version: null,
                source: 'path',
                reason_code: null,
                reason: null
              },
              continue_status: { supported: true, writable, reason_code: null, reason: null }
            }
          ]
        }
      }
    }
  }
})

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<typeof HermesApi>()),
  getOlderSessionMessages: vi.fn()
}))
vi.mock('@/store/session-states', async importOriginal => ({
  ...(await importOriginal<typeof SessionStates>()),
  sessionTileDelegate: vi.fn()
}))

vi.mock('@/components/assistant-ui/thread', async () => {
  const React = await import('react')
  const { useTranscriptWindow } = await import('@/components/assistant-ui/thread/transcript-window')
  const { useComposerScope } = await import('./composer/scope')

  function HistoryObserver() {
    historyProbe.window = useTranscriptWindow()

    return null
  }

  return {
    Thread: () => {
      const scope = useComposerScope()
      shellProbe.thread += 1

      return React.createElement(
        React.Fragment,
        null,
        React.createElement('div', {
          'data-scope-connection': scope.connectionId ?? '',
          'data-scope-profile': scope.profile ?? '',
          'data-testid': 'thread'
        }),
        historyProbe.enabled ? React.createElement(HistoryObserver) : null
      )
    }
  }
})

vi.mock('@/components/Backdrop', async () => {
  const React = await import('react')

  return { Backdrop: () => React.createElement('div', { 'data-testid': 'backdrop' }) }
})

vi.mock('@/components/prompt-overlays', () => ({ PromptOverlays: () => null }))
// The shell reads the route on every render: a direct count of its render passes.
vi.mock('../routes', async importOriginal => {
  const actual = await importOriginal<typeof RoutesModule>()

  return {
    ...actual,
    routeSessionId: (pathname: string) => {
      shellProbe.shell += 1

      return actual.routeSessionId(pathname)
    }
  }
})
vi.mock('@/components/chat/vibe-hearts', () => ({ COMPOSER_HEART_CONFIG: {}, HeartField: () => null }))
vi.mock('@/lib/model-options', () => ({
  currentModelCapabilities: () => undefined,
  modelOptionsQueryKey: (...parts: unknown[]) => ['model-options', ...parts],
  requestModelOptions: vi.fn(async () => ({ models: [] }))
}))
vi.mock('./chat-drop-overlay', () => ({ ChatDropOverlay: () => null }))
vi.mock('./chat-switch-indicator', () => ({ ChatSwitchIndicator: () => null }))
vi.mock('./composer', async () => {
  const React = await import('react')

  return {
    ChatBar: () => {
      shellProbe.chatBar += 1

      return React.createElement('div', { 'data-testid': 'chat-bar' })
    },
    ChatBarFallback: () => null
  }
})
vi.mock('./hooks/use-file-drop-zone', () => ({ useFileDropZone: () => ({ dragKind: null, dropHandlers: {} }) }))
vi.mock('./sidebar/session-actions-menu', async () => {
  const React = await import('react')

  return {
    SessionActionsMenu: ({ children }: { children: React.ReactNode }) =>
      React.createElement('div', { 'data-testid': 'session-actions-menu' }, children)
  }
})

const { ChatView } = await import('./index')

const props = {
  gateway: null,
  onAddContextRef: vi.fn(),
  onAddUrl: vi.fn(),
  onAttachDroppedItems: vi.fn(),
  onAttachImageBlob: vi.fn(),
  onBranchInNewChat: vi.fn(),
  onCancel: vi.fn(),
  onDeleteSelectedSession: vi.fn(),
  onEdit: vi.fn(),
  onPasteClipboardImage: vi.fn(),
  onPickFiles: vi.fn(),
  onPickFolders: vi.fn(),
  onPickImages: vi.fn(),
  onReload: vi.fn(),
  onRemoveAttachment: vi.fn(),
  onRetryResume: vi.fn(),
  onSteer: vi.fn(),
  onSubmit: vi.fn(),
  onThreadMessagesChange: vi.fn(),
  onToggleSelectedPin: vi.fn(),
  onTranscribeAudio: vi.fn()
}

function message(id: string): ChatMessage {
  return { id, parts: [assistantTextPart('hello')], role: 'assistant' }
}

function linkedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'stored-1',
    message_count: 1,
    title: 'Linked chat',
    codex_linked: true,
    connection_id: 'local',
    profile: 'default',
    ...overrides
  } as never
}

function NavigationButtons() {
  const navigate = useNavigate()

  return (
    <>
      <button data-testid="glm-new" onClick={() => navigate('/')} type="button">
        new
      </button>
      <button data-testid="glm-other" onClick={() => navigate('/stored-2')} type="button">
        other
      </button>
    </>
  )
}

let activeQueryClient: QueryClient | null = null

function renderChat(route = '/stored-1') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  activeQueryClient = queryClient

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <NavigationButtons />
        <ChatView {...props} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

async function flushQueries() {
  const client = activeQueryClient
  if (client) {
    await waitFor(() => expect(client.isFetching()).toBe(0))
  }
  await act(async () => {})
}

function threadOwner(): Owner {
  const thread = screen.getByTestId('thread')

  return {
    connectionId: thread.getAttribute('data-scope-connection') ?? '',
    profile: thread.getAttribute('data-scope-profile') ?? ''
  }
}

function resetShellProbe() {
  shellProbe.chatBar = 0
  shellProbe.shell = 0
  shellProbe.thread = 0
}

describe('glm review: linked composer owner routing', () => {
  beforeEach(() => {
    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = null
    resetShellProbe()
    historyProbe.enabled = false
    historyProbe.window = null
    $transcriptTailBySessionId.set({})
    _resetTranscriptBackfillForTests()
    vi.mocked(getOlderSessionMessages).mockReset()
    vi.mocked(sessionTileDelegate).mockReset()
    _resetSessionOwnerHintsForTests({ storage: true })
    $activeGatewayProfile.set('default')
    $activeProfile.set('default')
    $primaryGatewayRoute.set({ connectionId: 'local', mode: 'local' })
    setConnection({ connectionId: 'local', mode: 'local', profile: 'default' } as never)
    $sessionTiles.set([])
    $cronSessions.set([])
    $messagingSessions.set([])
    $unlistedSessionOwnerRows.set([])
    $activeSessionId.set('runtime-1')
    $awaitingResponse.set(false)
    $busy.set(false)
    $contextSuggestions.set([])
    $currentCwd.set('/work')
    $currentModel.set('test-model')
    $currentProvider.set('test-provider')
    $freshDraftReady.set(false)
    $gatewayState.set('open')
    $messages.set([message('message-1')])
    $selectedStoredSessionId.set('stored-1')
    $sessions.set([linkedRow()])
  })

  afterEach(() => {
    cleanup()
    activeQueryClient = null
    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = null
    historyProbe.enabled = false
    historyProbe.window = null
    $transcriptTailBySessionId.set({})
    _resetSessionOwnerHintsForTests({ storage: true })
    $activeSessionId.set(null)
    $awaitingResponse.set(false)
    $busy.set(false)
    $contextSuggestions.set([])
    $cronSessions.set([])
    $currentCwd.set('')
    $currentModel.set('')
    $currentProvider.set('')
    $freshDraftReady.set(false)
    $gatewayState.set('idle')
    $messages.set([])
    $messagingSessions.set([])
    $selectedStoredSessionId.set(null)
    $sessions.set([])
    $unlistedSessionOwnerRows.set([])
    $sessionTiles.set([])
    $primaryGatewayRoute.set({ connectionId: null, mode: null })
    setConnection(null)
    $activeGatewayProfile.set('default')
    $activeProfile.set('default')
  })

  it('glm regression (perf): unrelated list updates leave the ordinary chat shell untouched', async () => {
    $sessions.set([linkedRow({ codex_linked: false })])
    renderChat()
    await waitFor(() => expect(screen.getByTestId('chat-bar')).toBeTruthy())
    await flushQueries()
    resetShellProbe()

    const updates: [string, () => void][] = [
      ['cronSessions', () => $cronSessions.set([{ id: 'glm-cron', message_count: 0, title: 'Cron' } as never])],
      ['messagingSessions', () => $messagingSessions.set([linkedRow({ id: 'glm-msg', codex_linked: false })])],
      ['unlistedSessionOwnerRows', () => $unlistedSessionOwnerRows.set([linkedRow({ id: 'glm-hidden' })])],
      ['sessionTiles', () => $sessionTiles.set([{ storedSessionId: 'glm-other-session' }])]
    ]
    const deltas: Record<string, { chatBar: number; shell: number; thread: number }> = {}

    for (const [name, update] of updates) {
      const before = { ...shellProbe }

      act(update)
      await flushQueries()

      deltas[name] = {
        chatBar: shellProbe.chatBar - before.chatBar,
        shell: shellProbe.shell - before.shell,
        thread: shellProbe.thread - before.thread
      }
    }

    // Positive control (measured last, so the updates above land on an ordinary chat): the shell
    // already follows the session list itself, which the render probe must therefore count.
    const controlBefore = { shell: shellProbe.shell, threadOwner: threadOwner() }
    act(() => $sessions.set([linkedRow({ connection_id: 'remote', profile: 'work' })]))
    await flushQueries()
    const control = { shell: shellProbe.shell - controlBefore.shell, threadOwner: threadOwner() }

    expect({ control, before: controlBefore.threadOwner }, 'GLM_SHELL_RENDER_DELTAS ' + JSON.stringify(deltas)).toEqual(
      {
        control: { shell: expect.any(Number), threadOwner: { connectionId: 'remote', profile: 'work' } },
        before: { connectionId: 'local', profile: 'default' }
      }
    )
    expect(control.shell, 'render probe must count the positive control').toBeGreaterThan(0)

    // Desired: none of these lists changes what the ordinary chat shell shows.
    for (const [name, delta] of Object.entries(deltas)) {
      expect
        .soft(delta, `${name} re-rendered the chat shell: GLM_SHELL_RENDER_DELTAS ${JSON.stringify(deltas)}`)
        .toEqual({ chatBar: 0, shell: 0, thread: 0 })
    }
  })

  it('glm residual: a late owner hint reaches the capability probe without a list change', async () => {
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    renderChat()
    await flushQueries()

    // Fail closed until an owner is known.
    expect(capabilityProbe.owners).toEqual([])
    expect(screen.queryByTestId('chat-bar')).toBeNull()

    // The resume path records the owner of an untagged row only once it resolved it.
    act(() => setSessionOwnerHint('stored-1', { connectionId: 'remote', profile: 'work' }))
    await flushQueries()

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'work' })
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
  })

  it('glm residual: after a late owner hint the probe and the composer scope name one owner', async () => {
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    renderChat()
    await flushQueries()

    act(() => setSessionOwnerHint('stored-1', { connectionId: 'remote', profile: 'work' }))
    // An unrelated shell re-render (the runtime binding landing) must not split the two owners.
    const shellBefore = shellProbe.shell
    act(() => $activeSessionId.set('runtime-2'))
    await flushQueries()

    expect(
      {
        hint: getSessionOwnerHint('stored-1') ?? null,
        shellRenderStarts: shellProbe.shell - shellBefore
      },
      'GLM_LATE_HINT_STATE'
    ).toEqual({ hint: { connectionId: 'remote', profile: 'work' }, shellRenderStarts: expect.any(Number) })
    expect(shellProbe.shell - shellBefore, 'the runtime binding must re-render the shell').toBeGreaterThan(0)

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual(threadOwner())
    })
    expect(screen.getByTestId('chat-bar')).toBeTruthy()
  })

  it('glm control: a late owner hint is picked up once the session list is republished', async () => {
    // Bound of the two residual cases above: the hint itself is read fresh, but nothing
    // re-evaluates it until the list array changes identity.
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    renderChat()
    await flushQueries()
    expect(capabilityProbe.owners).toEqual([])

    act(() => setSessionOwnerHint('stored-1', { connectionId: 'remote', profile: 'work' }))
    act(() => $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })]))
    await flushQueries()

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'work' })
      expect(threadOwner()).toEqual({ connectionId: 'remote', profile: 'work' })
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
  })

  it('glm residual: an alias hint keeps its pool key aligned with scope and preserves targetProfile', async () => {
    // Ambient door is local/default; the chat belongs to remote's "work" agent, named
    // "desktop-alias" on this desktop. The URL carries no owner parameters.
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    setSessionOwnerHint('stored-1', { connectionId: 'remote', profile: 'desktop-alias', targetProfile: 'work' })
    renderChat()
    await flushQueries()

    const scope = threadOwner()

    await waitFor(() => {
      expect(capabilityProbe.owners.length).toBeGreaterThan(0)
    })

    for (const probed of capabilityProbe.owners) {
      expect
        .soft(
          { connectionId: probed.connectionId, profile: probed.profile },
          'capability pool key differs from the composer scope'
        )
        .toEqual(scope)
      expect.soft(probed.targetProfile, 'capability targetProfile wire parameter').toBe('work')
    }
  })

  it('glm control: two owner hints for one untagged row fail closed', async () => {
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    setSessionOwnerHint('stored-1', { connectionId: 'local', profile: 'default' })
    setSessionOwnerHint('stored-1', { connectionId: 'remote', profile: 'work' })
    renderChat()
    await flushQueries()

    // Preservation control: an owner that cannot be named exactly is no owner.
    expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
    expect(screen.queryByTestId('chat-bar')).toBeNull()
  })

  it('glm regression: an ordinary row opened after a linked row keeps no linked note and probes nothing new', async () => {
    $sessions.set([linkedRow(), linkedRow({ id: 'stored-2', codex_linked: false })])
    renderChat()
    await waitFor(() => {
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
    capabilityProbe.owners.length = 0

    fireEvent.click(screen.getByTestId('glm-other'))
    await flushQueries()

    await waitFor(() => {
      expect(screen.queryByRole('note')).toBeNull()
    })
    expect(screen.getByTestId('chat-bar')).toBeTruthy()
    expect(capabilityProbe.owners).toEqual([])
  })

  it('glm regression: durable root URL preserves tip history paging and retention', async () => {
    const owner = { connectionId: 'remote', profile: 'work' }
    const rows = Array.from({ length: 60 }, (_, index) => ({
      id: `m${index}`,
      parts: [{ type: 'text' as const, text: 'x'.repeat(RENDER_WEIGHT_CHARS * 100) }],
      role: 'assistant' as const,
      rowId: index + 1,
      serverRowSpan: 3
    }))
    $messages.set(rows)
    $activeSessionId.set('runtime-tip')
    $selectedStoredSessionId.set('tip-2')
    $sessions.set([linkedRow({ id: 'tip-2', _lineage_root_id: 'root-1' })])

    const tailPage = {
      messages: Array.from({ length: 120 }, (_, index) => ({
        id: index,
        role: 'user' as const,
        content: 'tail',
        timestamp: index + 2000
      })),
      pagination: { limit: 120, offset: 0, order: 'latest' as const, returned: 120 }
    }
    recordTranscriptTail('root-1', tailPage, owner)
    recordTranscriptTail('tip-2', tailPage, owner)

    let state = { messages: $messages.get() }
    vi.mocked(sessionTileDelegate).mockReturnValue({
      updateSession: (_id: string, update: (previous: typeof state) => typeof state) => {
        state = update(state)
        if (state.messages !== $messages.get()) {
          $messages.set(state.messages)
        }

        return state
      }
    } as never)
    historyProbe.enabled = true
    stubThreadEnvironment()
    renderChat('/root-1?connection=remote&profile=work')

    await waitFor(() => expect(state.messages.length).toBeLessThan(60))
    const released = 60 - state.messages.length
    const rewoundOffset = 120 - released * 3
    expect(released).toBeGreaterThan(1)
    expect(transcriptTailState('root-1', owner)).toMatchObject({
      nextOffset: rewoundOffset,
      possiblyTruncated: true
    })
    await waitFor(() => expect(historyProbe.window?.olderAvailable).toBe(true))

    vi.mocked(getOlderSessionMessages).mockResolvedValue({
      session_id: 'tip-2',
      messages: Array.from({ length: released }, (_, index) => ({
        id: index + 1,
        content: 'restored',
        role: 'user',
        timestamp: index
      })),
      pagination: { limit: 120, offset: rewoundOffset, order: 'latest', returned: released }
    } as never)

    for (let click = 0; click < 8 && vi.mocked(getOlderSessionMessages).mock.calls.length === 0; click += 1) {
      await act(async () => {
        expect(await historyProbe.window!.expandWindow()).toBe(true)
      })
    }

    expect(getOlderSessionMessages).toHaveBeenCalledTimes(1)
    expect(vi.mocked(getOlderSessionMessages).mock.calls[0][2]).toBe(rewoundOffset)
    expect($messages.get()).toHaveLength(60)
  })
})
