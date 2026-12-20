// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $contextSuggestions,
  $currentCwd,
  $currentModel,
  $currentProvider,
  $freshDraftReady,
  $gatewayState,
  $messages,
  $selectedStoredSessionId,
  $sessions
} from '@/store/session'

import type * as Capability from '../session-import/capability'

import { type ComposerScope, ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from './composer/scope'
import { type SessionView, SessionViewProvider } from './session-view'

const capabilityProbe = vi.hoisted(() => ({ owners: [] as unknown[] }))

vi.mock('../session-import/capability', async importOriginal => {
  const actual = await importOriginal<typeof Capability>()

  return {
    ...actual,
    readHostCapability: async (owner: unknown) => {
      capabilityProbe.owners.push(owner)
      return {
        state: 'ready',
        status: {
          host: 'test-host',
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
              continue_status: { supported: true, writable: true, reason_code: null, reason: null }
            }
          ]
        }
      }
    }
  }
})

vi.mock('@/components/assistant-ui/thread', async () => {
  const React = await import('react')
  return { Thread: () => React.createElement('div', { 'data-testid': 'thread' }) }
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
    ChatBar: () => React.createElement('div', { 'data-testid': 'chat-bar' }),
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

function renderPrimaryLinkedChat(route = '/stored-1') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <ChatView {...props} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function tileView(): SessionView {
  return {
    kind: 'tile',
    $awaitingResponse: atom(false),
    $busy: atom(false),
    $cwd: atom('/work'),
    $fast: atom(false),
    $lastVisibleIsUser: atom(false),
    $messages: atom([]),
    $messagesEmpty: atom(true),
    $model: atom('test-model'),
    $provider: atom('test-provider'),
    $reasoningEffort: atom(''),
    $reasoningEffortPending: atom(false),
    $reasoningEffortWire: atom(''),
    $runtimeId: atom('runtime-1'),
    $storedId: atom('stored-1'),
    $transcriptStoredId: atom('stored-1'),
    $turnStartedAt: atom(null)
  }
}

function renderTileLinkedChat() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = tileView()
  const scope: ComposerScope = {
    ...MAIN_COMPOSER_SCOPE,
    $messages: view.$messages,
    connectionId: 'remote',
    profile: 'work',
    target: 'tile:stored-1'
  }

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/stored-1']}>
        <SessionViewProvider value={view}>
          <ComposerScopeProvider value={scope}>
            <ChatView {...props} />
          </ComposerScopeProvider>
        </SessionViewProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('linked composer owner routing', () => {
  beforeEach(() => {
    $activeSessionId.set('runtime-1')
    $awaitingResponse.set(false)
    $busy.set(false)
    $contextSuggestions.set([])
    $currentCwd.set('/work')
    $currentModel.set('test-model')
    $currentProvider.set('test-provider')
    $freshDraftReady.set(false)
    $gatewayState.set('open')
    $messages.set([])
    $selectedStoredSessionId.set('stored-1')
    $sessions.set([
      {
        id: 'stored-1',
        message_count: 1,
        title: 'Linked chat',
        codex_linked: true,
        connection_id: 'local',
        profile: 'default'
      } as never
    ])
  })

  afterEach(() => {
    cleanup()
    capabilityProbe.owners.length = 0
    $activeSessionId.set(null)
    $awaitingResponse.set(false)
    $busy.set(false)
    $contextSuggestions.set([])
    $currentCwd.set('')
    $currentModel.set('')
    $currentProvider.set('')
    $freshDraftReady.set(false)
    $gatewayState.set('idle')
    $messages.set([])
    $selectedStoredSessionId.set(null)
    $sessions.set([])
  })

  it('probes the linked row owner and shows the composer in the primary view', async () => {
    renderPrimaryLinkedChat()

    await waitFor(() => {
      expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('true')
    })
    expect(capabilityProbe.owners).toContainEqual({ connectionId: 'local', profile: 'default' })
    expect(screen.getByTestId('chat-bar')).toBeTruthy()
  })

  it('prefers the primary route owner over a stale linked row owner', async () => {
    renderPrimaryLinkedChat('/stored-1?connection=remote&profile=work')

    await waitFor(() => {
      expect(capabilityProbe.owners.length).toBeGreaterThan(0)
    })
    expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'work' })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
  })

  it('control: preserves an explicit tile scope owner over a different list-row owner', async () => {
    renderTileLinkedChat()

    await waitFor(() => {
      expect(screen.getByRole('note').getAttribute('data-linked-appendable')).toBe('true')
    })
    expect(capabilityProbe.owners).toContainEqual({ connectionId: 'remote', profile: 'work' })
    expect(capabilityProbe.owners).not.toContainEqual({ connectionId: 'local', profile: 'default' })
    expect(screen.getByTestId('chat-bar')).toBeTruthy()
  })

  it('control: keeps the composer for an ordinary session without a linked capability probe', () => {
    $sessions.set([
      {
        id: 'stored-1',
        message_count: 1,
        title: 'Ordinary chat',
        connection_id: 'local',
        profile: 'default'
      } as never
    ])

    renderPrimaryLinkedChat()

    expect(screen.getByTestId('chat-bar')).toBeTruthy()
    expect(screen.queryByRole('note')).toBeNull()
    expect(capabilityProbe.owners).toEqual([])
  })

  it('control: keeps a linked row with no exact owner read-only and does not probe', () => {
    $sessions.set([{ id: 'stored-1', message_count: 1, title: 'Linked chat', codex_linked: true } as never])

    renderPrimaryLinkedChat()

    const note = screen.getByRole('note')
    expect(note.getAttribute('data-linked-appendable')).toBe('false')
    expect(note.getAttribute('data-linked-reason')).toBe('capability_unknown')
    expect(screen.queryByTestId('chat-bar')).toBeNull()
    expect(capabilityProbe.owners).toEqual([])
  })
})
