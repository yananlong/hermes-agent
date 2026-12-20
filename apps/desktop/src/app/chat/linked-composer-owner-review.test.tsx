// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom, computed } from 'nanostores'
import type * as React from 'react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assistantTextPart, type ChatMessage } from '@/lib/chat-messages'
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
  setConnection,
  setSessionOwnerHint
} from '@/store/session'
import { $sessionTiles } from '@/store/session-states'

import type * as Capability from '../session-import/capability'

import { type ComposerScope, ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from './composer/scope'
import { type SessionView, SessionViewProvider } from './session-view'

type Owner = { connectionId: string; profile: string; targetProfile?: string }

const capabilityProbe = vi.hoisted(() => ({
  key: (owner: Owner) => JSON.stringify([owner.connectionId, owner.profile, owner.targetProfile ?? null]),
  owners: [] as Owner[],
  writableOwners: null as null | string[]
}))

const chatBarProbe = vi.hoisted(() => ({ renders: 0 }))

vi.mock('../session-import/capability', async importOriginal => {
  const actual = await importOriginal<typeof Capability>()

  return {
    ...actual,
    readHostCapability: async (owner: unknown) => {
      const typed = owner as Owner
      capabilityProbe.owners.push(typed)
      const writable =
        capabilityProbe.writableOwners === null || capabilityProbe.writableOwners.includes(capabilityProbe.key(typed))

      return {
        state: 'ready',
        status: {
          host: 'stress-host',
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

vi.mock('@/components/assistant-ui/thread', async () => {
  const React = await import('react')
  const { useComposerScope } = await import('./composer/scope')

  return {
    Thread: () => {
      const scope = useComposerScope()
      return React.createElement('div', {
        'data-scope-connection': scope.connectionId ?? '',
        'data-scope-profile': scope.profile ?? '',
        'data-testid': 'thread'
      })
    }
  }
})

vi.mock('@/components/Backdrop', async () => {
  const React = await import('react')
  return { Backdrop: () => React.createElement('div', { 'data-testid': 'backdrop' }) }
})

vi.mock('@/components/prompt-overlays', () => ({ PromptOverlays: () => null }))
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
      chatBarProbe.renders += 1
      return React.createElement('div', { 'data-testid': 'chat-bar' })
    },
    ChatBarFallback: () => null
  }
})
vi.mock('./hooks/use-file-drop-zone', () => ({
  useFileDropZone: () => ({ dragKind: null, dropHandlers: {} })
}))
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

function tileView(storedId: string): SessionView {
  const $tileMessages = atom<ChatMessage[]>([message('tile-message')])

  return {
    kind: 'tile',
    $awaitingResponse: atom(false),
    $busy: atom(false),
    $cwd: atom('/work'),
    $fast: atom(false),
    $lastVisibleIsUser: atom(false),
    $messages: $tileMessages,
    $messagesEmpty: computed($tileMessages, value => value.length === 0),
    $model: atom('test-model'),
    $provider: atom('test-provider'),
    $reasoningEffort: atom(''),
    $reasoningEffortPending: atom(false),
    $reasoningEffortWire: atom(''),
    $runtimeId: atom('runtime-tile'),
    $storedId: atom(storedId),
    $transcriptStoredId: atom(storedId),
    $turnStartedAt: atom(null)
  }
}

function NavigationButtons() {
  const navigate = useNavigate()

  return (
    <>
      <button
        data-testid="navigate-b"
        onClick={() => navigate('/stored-2?connection=remote&profile=work')}
        type="button"
      >
        B
      </button>
      <button
        data-testid="navigate-blocked"
        onClick={() => navigate('/stored-1?connection=remote&profile=blocked')}
        type="button"
      >
        blocked
      </button>
      <button data-testid="navigate-new" onClick={() => navigate('/')} type="button">
        new
      </button>
    </>
  )
}

let activeQueryClient: QueryClient | null = null

function renderChat(route = '/stored-1', tile?: { scope: ComposerScope; view: SessionView }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  activeQueryClient = queryClient
  const chat = <ChatView {...props} />

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <NavigationButtons />
        {tile ? (
          <SessionViewProvider value={tile.view}>
            <ComposerScopeProvider value={tile.scope}>{chat}</ComposerScopeProvider>
          </SessionViewProvider>
        ) : (
          chat
        )}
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

function expectThreadOwner(owner: Owner) {
  expect(screen.getByTestId('thread').getAttribute('data-scope-connection')).toBe(owner.connectionId)
  expect(screen.getByTestId('thread').getAttribute('data-scope-profile')).toBe(owner.profile)
}

async function expectWritable(owner: Owner) {
  await waitFor(() => {
    expect(capabilityProbe.owners).toContainEqual(owner)
    expectThreadOwner(owner)
    expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('true')
    expect(screen.getByTestId('chat-bar')).toBeTruthy()
  })
}

describe('stress linked composer owner routing', () => {
  beforeEach(() => {
    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = null
    chatBarProbe.renders = 0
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
    chatBarProbe.renders = 0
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

  it('probes local/default and renders the writable primary composer', async () => {
    renderChat()

    await expectWritable({ connectionId: 'local', profile: 'default' })
  })

  it('uses remote/work from the URL over a stale local/default row and renders the composer', async () => {
    renderChat('/stored-1?connection=remote&profile=work')

    await expectWritable({ connectionId: 'remote', profile: 'work' })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
  })

  it('control: uses an explicit tile scope over a different row owner and renders the tile composer', async () => {
    const scope: ComposerScope = {
      ...MAIN_COMPOSER_SCOPE,
      connectionId: 'remote',
      profile: 'work',
      target: 'tile:stored-1'
    }
    renderChat('/', { scope, view: tileView('stored-1') })

    await expectWritable({ connectionId: 'remote', profile: 'work' })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
  })

  it('control: fails closed without a probe or composer when the row has no owner fields', async () => {
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    renderChat()
    await flushQueries()

    expect.soft(capabilityProbe.owners).toEqual([])
    expect.soft(screen.queryByTestId('chat-bar')).toBeNull()
    expect.soft(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
  })

  it('control: profile-only row fails closed (RED against the initial writer diff)', async () => {
    $sessions.set([linkedRow({ connection_id: undefined, profile: 'work' })])
    renderChat()
    await flushQueries()

    expect.soft(capabilityProbe.owners).toEqual([])
    expect.soft(screen.queryByTestId('chat-bar')).toBeNull()
    expect.soft(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
  })

  it('preserves the alias pool key and targetProfile in the capability owner', async () => {
    const expected = { connectionId: 'remote', profile: 'desktop-alias', targetProfile: 'work' }
    capabilityProbe.writableOwners = [capabilityProbe.key(expected)]
    $activeGatewayProfile.set('desktop-alias')
    $activeProfile.set('desktop-alias')
    $primaryGatewayRoute.set({ connectionId: 'remote', mode: 'remote' })
    setConnection({ connectionId: 'remote', mode: 'remote', profile: 'desktop-alias' } as never)
    $sessions.set([linkedRow({ connection_id: undefined, profile: undefined })])
    setSessionOwnerHint('stored-1', expected)
    renderChat()

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual(expected)
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'remote', profile: 'work' })
  })

  it('uses the URL owner when a durable lineage root names the selected tip conversation', async () => {
    const expected = { connectionId: 'remote', profile: 'work' }
    capabilityProbe.writableOwners = [capabilityProbe.key(expected)]
    $activeSessionId.set('runtime-tip')
    $selectedStoredSessionId.set('tip-2')
    $sessions.set([linkedRow({ id: 'tip-2', _lineage_root_id: 'root-1' })])
    renderChat('/root-1?connection=remote&profile=work')

    expect.soft(screen.getByTestId('thread').getAttribute('data-scope-connection')).toBe('remote')
    expect.soft(screen.getByTestId('thread').getAttribute('data-scope-profile')).toBe('work')
    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual(expected)
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
  })

  it('does not leave the old row writable when navigation to another linked row outruns selection', async () => {
    const oldOwner = { connectionId: 'local', profile: 'default' }
    const nextOwner = { connectionId: 'remote', profile: 'work' }
    $sessions.set([linkedRow(), linkedRow({ id: 'stored-2', connection_id: 'remote', profile: 'work' })])
    renderChat()
    await expectWritable(oldOwner)

    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = []
    fireEvent.click(screen.getByTestId('navigate-b'))
    await flushQueries()

    expect.soft(capabilityProbe.owners).toContainEqual(nextOwner)
    expect.soft(screen.getByTestId('thread').getAttribute('data-scope-connection')).toBe('remote')
    expect.soft(screen.getByTestId('thread').getAttribute('data-scope-profile')).toBe('work')
    expect.soft(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
    expect.soft(screen.queryByTestId('chat-bar')).toBeNull()
  })

  it('treats an explicit new-chat URL as ordinary immediately despite a stale linked selection', async () => {
    capabilityProbe.writableOwners = []
    renderChat()
    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual({ connectionId: 'local', profile: 'default' })
      expect(screen.queryByTestId('chat-bar')).toBeNull()
    })

    capabilityProbe.owners.length = 0
    fireEvent.click(screen.getByTestId('navigate-new'))
    await flushQueries()

    expect.soft(capabilityProbe.owners).toEqual([])
    expect.soft(screen.queryByTestId('chat-bar')).toBeTruthy()
    expect.soft(screen.queryByRole('note')).toBeNull()
  })

  it('re-probes and hides the composer when the same session URL changes to a non-writable owner', async () => {
    renderChat('/stored-1?connection=remote&profile=work')
    await expectWritable({ connectionId: 'remote', profile: 'work' })

    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = []
    fireEvent.click(screen.getByTestId('navigate-blocked'))

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'blocked' })
      expectThreadOwner({ connectionId: 'remote', profile: 'blocked' })
      expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
      expect(screen.queryByTestId('chat-bar')).toBeNull()
    })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
  })

  it('re-probes and hides the composer when a stale list row refresh changes the owner', async () => {
    renderChat()
    await expectWritable({ connectionId: 'local', profile: 'default' })

    capabilityProbe.owners.length = 0
    capabilityProbe.writableOwners = []
    act(() => $sessions.set([linkedRow({ connection_id: 'remote', profile: 'work' })]))

    await waitFor(() => {
      expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'work' })
      expectThreadOwner({ connectionId: 'remote', profile: 'work' })
      expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('false')
      expect(screen.queryByTestId('chat-bar')).toBeNull()
    })
  })

  it('control: keeps an ordinary session composer present without a linked capability probe', async () => {
    $sessions.set([linkedRow({ codex_linked: false })])
    renderChat()
    await flushQueries()

    expect(screen.getByTestId('chat-bar')).toBeTruthy()
    expect(screen.queryByRole('note')).toBeNull()
    expect(capabilityProbe.owners).toEqual([])
  })

  it('preserves hook ordering and subscriptions across linked, ordinary, and linked row updates', async () => {
    renderChat()
    await expectWritable({ connectionId: 'local', profile: 'default' })

    act(() => $sessions.set([linkedRow({ codex_linked: false })]))
    await waitFor(() => {
      expect(screen.queryByRole('note')).toBeNull()
      expect(screen.getByTestId('chat-bar')).toBeTruthy()
    })
    const ordinaryProbeCount = capabilityProbe.owners.length

    act(() => $sessions.set([linkedRow({ connection_id: 'remote', profile: 'work' })]))
    await expectWritable({ connectionId: 'remote', profile: 'work' })
    expect(capabilityProbe.owners.length).toBeGreaterThan(ordinaryProbeCount)
  })

  it('control: does not re-render the mocked ChatBar for an unrelated cron-list update', async () => {
    $sessions.set([linkedRow({ codex_linked: false })])
    renderChat()
    await waitFor(() => expect(screen.getByTestId('chat-bar')).toBeTruthy())
    await flushQueries()
    const renders = chatBarProbe.renders

    act(() => $cronSessions.set([{ id: 'unrelated-cron', message_count: 0, title: 'Cron' } as never]))
    await flushQueries()

    expect(chatBarProbe.renders).toBe(renders)
  })

  it('control: does not re-render the mocked ChatBar or re-probe on a streaming message replacement', async () => {
    $sessions.set([linkedRow({ codex_linked: false })])
    renderChat()
    await waitFor(() => expect(screen.getByTestId('chat-bar')).toBeTruthy())
    await flushQueries()
    const renders = chatBarProbe.renders
    const probes = capabilityProbe.owners.length

    act(() => $messages.set([message('message-2')]))
    await flushQueries()

    expect(chatBarProbe.renders).toBe(renders)
    expect(capabilityProbe.owners.length).toBe(probes)
  })
})
