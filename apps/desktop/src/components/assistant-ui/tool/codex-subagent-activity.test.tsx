import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { atom, computed } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ComposerStatusStack } from '@/app/chat/composer/status-stack'
import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import type { ClientSessionState } from '@/app/types'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { group, split } from '@/components/pane-shell/tree/model'
import {
  $collapsedTreeSides,
  $dismissedPanes,
  $hiddenTreePanes,
  $layoutTree,
  closeTreePane,
  isPaneVisible,
  revealTreePane
} from '@/components/pane-shell/tree/store'
import { ContribRender } from '@/contrib/react/boundary'
import { $registryVersion, registry } from '@/contrib/registry'
import { I18nProvider } from '@/i18n/context'
import type { ChatMessage } from '@/lib/chat-messages'
import { codexSubagentActivitiesFromMessages } from '@/lib/codex-subagent-activity'
import { openPluginWorkspace } from '@/sdk/open-workspace'
import { closeOverviewPane } from '@/store/overview-pane'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import * as sessionStates from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { setSubagentDestination } from '@/store/subagent-destination'

import { CodexSubagentActivity, CodexSubagentSection } from './codex-subagent-activity'
import { openCodexSubagentTrace } from './codex-subagent-panel'
import { subagentPaneId } from './subagent-panel'

const PARENT = 'linked-parent-session'
const OVERVIEW = 'portal-overview'
const PANE_PREFIX = 'plugin-workspace:'

// The pane host's job, reduced: mount the render callback of EVERY side-panel pane, so a
// duplicate tab is visible as a second mounted viewer (the real host mounts each kept-alive tab).
const $panelPanes = computed([$registryVersion], () =>
  registry.getArea('panes').filter(pane => pane.id.startsWith(PANE_PREFIX))
)

function ToolPanelOutlet() {
  const panes = useStore($panelPanes)

  return (
    <>
      {panes.map(pane =>
        pane.render ? <ContribRender key={pane.id} render={pane.render} /> : null
      )}
    </>
  )
}

let stopOverview: (() => void) | undefined

function makeView(runtime: string | null = PARENT, stored: string | null = PARENT) {
  const $runtimeId = atom<string | null>(runtime)
  const $storedId = atom<string | null>(stored)

  const view: SessionView = {
    kind: 'primary',
    $runtimeId,
    $storedId,
    $transcriptStoredId: atom<string | null>(stored),
    $messages: atom<ChatMessage[]>([]),
    $busy: atom(false),
    $awaitingResponse: atom(false),
    $messagesEmpty: atom(true),
    $lastVisibleIsUser: atom(false),
    $turnStartedAt: atom<null | number>(null),
    $cwd: atom(''),
    $model: atom(''),
    $provider: atom(''),
    $fast: atom(false),
    $reasoningEffort: atom(''),
    $reasoningEffortPending: atom(false),
    $reasoningEffortWire: atom('')
  } satisfies SessionView

  return { $runtimeId, $storedId, view }
}

function renderCard(
  args: unknown = { kind: 'completed', agent_thread_id: 'child-private-id', model: 'gpt-6.2-codex' },
  options: { paneVisible?: boolean } = {}
) {
  const session = makeView()

  const tree = (cardArgs: unknown, paneVisible: boolean) => (
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={session.view}>
        <PaneVisibleContext.Provider value={paneVisible}>
          <ToolPanelOutlet />
          <CodexSubagentActivity args={cardArgs} timestamp={1_700_000_000} />
        </PaneVisibleContext.Provider>
      </SessionViewProvider>
    </I18nProvider>
  )

  const rendered = render(tree(args, options.paneVisible ?? true))

  return {
    ...rendered,
    $storedId: session.$storedId,
    rerenderCard: (cardArgs: unknown, paneVisible = true) => rendered.rerender(tree(cardArgs, paneVisible))
  }
}

/** The side panel's real shape: no SessionViewProvider above the pane host, so nothing can supply
 *  a chat but the identity the opener captured. */
function renderCardBare(args: unknown) {
  return render(
    <I18nProvider configClient={null} initialLocale="en">
      <ToolPanelOutlet />
      <CodexSubagentActivity args={args} timestamp={1_700_000_000} />
    </I18nProvider>
  )
}

function renderComposer(args: unknown, messages?: ChatMessage[]) {
  const session = makeView()
  session.view.$messages = atom<ChatMessage[]>(
    messages ?? [
      {
        id: 'codex-composer-message',
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-codex-composer',
            toolName: 'codex_subagent_activity',
            args,
            timestamp: 1_700_000_000
          }
        ]
      } as ChatMessage
    ]
  )

  return render(
    <MemoryRouter initialEntries={['/settings']}>
      <I18nProvider configClient={null} initialLocale="en">
        <SessionViewProvider value={session.view}>
          <ToolPanelOutlet />
          <ComposerStatusStack queue={null} sessionId={PARENT} />
        </SessionViewProvider>
      </I18nProvider>
    </MemoryRouter>
  )
}

function renderCardAndComposer() {
  const session = makeView()
  const args = {
    kind: 'completed',
    agent_thread_id: 'child-route',
    model: 'resolved-model',
    reasoning_effort: 'high'
  }
  const activities = codexSubagentActivitiesFromMessages([
    {
      id: 'codex-card-and-composer',
      role: 'assistant',
      parts: [{ type: 'tool-call', toolName: 'codex_subagent_activity', args }]
    } as ChatMessage
  ])

  return render(
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={session.view}>
        <PaneVisibleContext.Provider value={true}>
          <ToolPanelOutlet />
          <CodexSubagentActivity args={args} timestamp={1_700_000_000} />
          <CodexSubagentSection activities={activities} sessionId={PARENT} />
        </PaneVisibleContext.Provider>
      </SessionViewProvider>
    </I18nProvider>
  )
}

const clientState = (storedSessionId: null | string): ClientSessionState => ({ storedSessionId }) as ClientSessionState

const codexPane = (threadId: string) => subagentPaneId(`hermes:subagent:codex:${threadId}`)

const panesWithId = (paneId: string) => registry.getArea('panes').filter(pane => pane.id === paneId)

/** Panes whose id names this child, whatever the id's surrounding shape — a duplicate tab shows here. */
const panesForThread = (threadId: string) =>
  registry.getArea('panes').filter(pane => pane.id.startsWith(PANE_PREFIX) && pane.id.endsWith(`:${threadId}`))

/** Every value the layout persistence wrote, so a test can prove what a reload would restore. */
const savedLayout = () => {
  const values: string[] = []

  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index) ?? ''
    values.push(`${key}=${window.localStorage.getItem(key) ?? ''}`)
  }

  return values.join('\n')
}


beforeEach(() => {
  setSubagentDestination('card')
  $shellChoice.set(true)
  $layoutTree.set(split('row', [group(['sessions']), group(['workspace']), group([OVERVIEW, 'files'])]))
  stopOverview = registry.register({
    area: 'panes',
    data: { placement: 'right', uncloseable: true },
    id: OVERVIEW,
    render: () => null
  })
})

afterEach(() => {
  for (const paneId of registry.getArea('panes').map(pane => pane.id).filter(id => id.startsWith(PANE_PREFIX))) {
    closeTreePane(paneId)
  }

  stopOverview?.()
  stopOverview = undefined
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  $layoutTree.set(null)
  $collapsedTreeSides.set(new Set())
  $dismissedPanes.set(new Set())
  $hiddenTreePanes.set(new Set())
  $shellChoice.set(null)
  closeOverviewPane()
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  sessionStates.$sessionStates.set({})
})

describe('Codex subagent trace card', () => {
  it('merges every roster page with recorded children and opens one side-panel chooser', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(
      async (_owner, _fallback, method, params) =>
        (method === 'subagent.list'
          ? params?.codex_cursor
            ? { subagents: [], codex_subagents: [{ agent_thread_id: 'older-child-c', model: 'gpt-6.1-terra' }] }
            : {
                subagents: [],
                codex_next_cursor: 'next',
                codex_subagents: [
                  { agent_thread_id: 'older-child-a', model: 'gpt-6.2-sol' },
                  { agent_thread_id: 'older-child-b', model: 'gpt-6.1-terra' }
                ]
              }
          : { available: true, running: false, reset: false, next_cursor: null, rows: [] }) as never
    )

    const view = renderComposer(undefined, [
      {
        id: 'recorded-activity',
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolName: 'codex_subagent_activity',
            args: { agent_thread_id: 'transcript-child', kind: 'completed' }
          }
        ]
      } as ChatMessage
    ])
    expect(await screen.findByRole('button', { name: /4 Subagents/ })).toBeTruthy()
    expect(view.container.querySelector('[data-slot="composer-codex-subagents"]')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Side panel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const chooser = await screen.findByRole('region', { name: '4 Subagents' })
    expect(request.mock.calls.some(([, , method]) => method === 'session.transcript')).toBe(false)
    fireEvent.click(within(chooser).getAllByRole('button', { name: 'Open subagent trace' })[2]!)
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        PARENT,
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ codex_subagent_thread_id: 'older-child-c' }),
        expect.any(Number),
        expect.any(AbortSignal)
      )
    )
  })

  it('keeps one chooser current even when indexed children also have transcript lifecycle events', async () => {
    let includeLaterChild = false
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation(
      async (_owner, _fallback, method) =>
        (method === 'subagent.list'
          ? {
              subagents: [],
              codex_subagents: [
                { agent_thread_id: 'child-a' },
                { agent_thread_id: 'child-b' },
                ...(includeLaterChild ? [{ agent_thread_id: 'child-c' }] : [])
              ]
            }
          : { available: true, running: false, reset: false, next_cursor: null, rows: [] }) as never
    )
    const messages = [
      {
        id: 'indexed-activities',
        role: 'assistant',
        parts: ['child-a', 'child-b'].map(id => ({
          type: 'tool-call',
          toolName: 'codex_subagent_activity',
          args: { agent_thread_id: id, kind: 'completed' }
        }))
      }
    ] as ChatMessage[]
    setSubagentDestination('panel')
    renderComposer(undefined, messages)
    await screen.findByRole('button', { name: /2 Subagents/ })
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(PARENT, expect.any(Function), 'subagent.list', { session_id: PARENT })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(await screen.findByRole('region', { name: '2 Subagents' })).toBeTruthy()
    expect(request.mock.calls.some(([, , method]) => method === 'session.transcript')).toBe(false)

    includeLaterChild = true
    act(() => window.dispatchEvent(new Event('focus')))
    const chooser = await screen.findByRole('region', { name: '3 Subagents' })
    expect(within(chooser).getAllByRole('button', { name: 'Open subagent trace' })).toHaveLength(3)
    fireEvent.click(within(chooser).getAllByRole('button', { name: 'Open subagent trace' })[2]!)
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        PARENT,
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ codex_subagent_thread_id: 'child-c' }),
        expect.any(Number),
        expect.any(AbortSignal)
      )
    )
  })

  it('opens a roster child under the routed durable session while the prior transcript is still mounted', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)
    const session = makeView('runtime-new', 'stored-new')
    session.view.$transcriptStoredId = atom('stored-old')
    sessionStates.$sessionStates.set({ 'runtime-new': clientState('another-session') })
    render(
      <I18nProvider configClient={null} initialLocale="en">
        <SessionViewProvider value={session.view}>
          <ToolPanelOutlet />
          <CodexSubagentSection
            activities={[{ indexed: true, activity: { agentThreadId: 'routed-child' } }]}
            ownerStoredSessionId="stored-new"
            sessionId="runtime-new"
          />
        </SessionViewProvider>
      </I18nProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'stored-new',
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ session_id: 'stored-new', codex_subagent_thread_id: 'routed-child' }),
        expect.any(Number),
        expect.any(AbortSignal)
      )
    )
  })

  it('offers Codex card, side-panel, and both destinations with the card as default', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)

    const view = renderComposer({ kind: 'completed', agent_thread_id: 'child-destination' })
    const composer = () => view.container.querySelector('[data-slot="composer-codex-subagents"]')
    expect(composer()?.textContent ?? '').toContain('Open subagent trace')

    fireEvent.click(screen.getByRole('button', { name: 'Side panel' }))
    expect(composer()?.textContent ?? '').not.toContain('Open subagent trace')
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(await screen.findByRole('region', { name: /Codex subagent trace/ })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Both' }))
    expect(composer()?.textContent ?? '').toContain('Open subagent trace')
  })

  it.each([
    { destination: 'card' as const, inline: true },
    { destination: 'panel' as const, inline: false },
    { destination: 'both' as const, inline: true }
  ])('shows the resolved Codex route on the $destination surface', async ({ destination, inline }) => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)
    setSubagentDestination(destination)
    const view = renderComposer({
      kind: 'completed',
      agent_thread_id: 'child-route-composer',
      model: 'requested-model',
      route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' }
    })
    const composer = () => view.container.querySelector('[data-slot="composer-codex-subagents"]')

    if (inline) {
      expect(composer()?.textContent ?? '').toContain('Resolved Model · Effort: High')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(within(panel).getByText(/Resolved Model · Effort: High/)).toBeTruthy()
    if (inline) {
      expect(composer()?.textContent ?? '').toContain('Resolved Model · Effort: High')
    }
  })

  it('opens every current Codex thread from the panel opener', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)
    const part = (args: unknown) => ({
      type: 'tool-call' as const,
      toolCallId: `call-${args}`,
      toolName: 'codex_subagent_activity',
      args
    })
    const messages = [
      {
        id: 'codex-multiple-threads',
        role: 'assistant',
        parts: [
          part({ kind: 'started', agent_thread_id: 'thread-a' }),
          part({ kind: 'completed', agent_thread_id: 'thread-a' }),
          part({ kind: 'started', agent_thread_id: 'thread-b' })
        ]
      }
    ] as ChatMessage[]
    setSubagentDestination('panel')
    renderComposer(undefined, messages)

    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))

    expect(await screen.findByRole('region', { name: /Codex subagent trace · Started/ })).toBeTruthy()
    expect(screen.getByRole('region', { name: /Codex subagent trace · Completed/ })).toBeTruthy()
  })

  it('counts current Codex rows instead of lifecycle parts', () => {
    const part = (args: unknown) => ({
      type: 'tool-call' as const,
      toolCallId: `call-${args}`,
      toolName: 'codex_subagent_activity',
      args
    })
    const messages = [
      {
        id: 'codex-lifecycle-message',
        role: 'assistant',
        parts: [
          part({ kind: 'started', agent_thread_id: 'thread-a' }),
          part({ kind: 'completed', agent_thread_id: 'thread-a' }),
          part({ kind: 'started', agent_thread_id: 'thread-b' })
        ]
      }
    ] as ChatMessage[]

    renderComposer(undefined, messages)

    expect(screen.getByRole('button', { name: /2 Subagents/ })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Open subagent trace' })).toHaveLength(2)
  })

  it('keeps one current card when the composer and transcript are both mounted', () => {
    const { container } = renderCardAndComposer()

    expect(container.querySelectorAll('[data-codex-subagent-activity]')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Open subagent trace' })).toHaveLength(1)
  })

  it('shows the real Codex thread model and effort in the card and side panel', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)

    renderCard({
      kind: 'completed',
      agent_thread_id: 'child-route',
      model: 'gpt-6-astra',
      reasoning_effort: 'high'
    })

    expect(screen.getByText(/Effort: High/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(within(panel).getByText(/Effort: High/)).toBeTruthy()
  })

  it('fails closed to honest model and effort labels when Codex metadata is missing', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)

    renderCard({ kind: 'completed', agent_thread_id: 'child-missing' })
    expect(screen.getByText(/Model \(unknown\) · Effort \(unknown\)/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(within(panel).getByText(/Model \(unknown\) · Effort \(unknown\)/)).toBeTruthy()
  })

  it('shows Codex lifecycle kinds from activity data rather than the enclosing tool settlement', () => {
    const { rerenderCard } = renderCard({ kind: 'started', status: 'completed', agent_thread_id: 'child-live' })

    expect(screen.getByText('Started')).toBeTruthy()
    rerenderCard({ kind: 'completed', status: 'completed', agent_thread_id: 'child-live' })
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.queryByText('Started')).toBeNull()
  })

  it('opens the parent-authorized child transcript in the side panel, not a dialog', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [
        {
          role: 'assistant',
          text: 'I will inspect the changed file.',
          reasoning: 'Check the latest diff first.',
          timestamp: 12
        },
        {
          role: 'assistant',
          content: '',
          timestamp: 13,
          tool_calls: [
            {
              id: 'child-call-1',
              type: 'function',
              function: { name: 'terminal', arguments: JSON.stringify({ command: 'git diff --stat' }) }
            }
          ]
        },
        {
          role: 'tool',
          name: 'terminal',
          tool_name: 'terminal',
          tool_call_id: 'child-call-1',
          content: JSON.stringify({
            output: '1 file changed',
            agent_thread_id: 'hidden-child-id',
            agent_path: '/private/path'
          }),
          timestamp: 14
        }
      ]
    } as never)

    renderCard({
      kind: 'completed',
      agent_thread_id: 'child-private-id',
      agent_path: '/private/agent/config',
      model: 'gpt-6.2-codex'
    })

    expect(screen.getByRole('button', { name: 'Open subagent trace' })).toBeTruthy()
    expect(window.document.body.textContent).not.toContain('child-private-id')
    expect(window.document.body.textContent).not.toContain('/private/agent/config')
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(panel).getByRole('heading', { name: /Codex subagent trace/ })).toBeTruthy()
    expect(await within(panel).findByText('I will inspect the changed file.')).toBeTruthy()
    expect(within(panel).getByText('Reasoning summary')).toBeTruthy()
    expect(within(panel).getByText('Check the latest diff first.')).toBeTruthy()
    expect(within(panel).getByText('terminal')).toBeTruthy()
    expect([...panel.querySelectorAll('pre')].some(node => node.textContent?.includes('1 file changed'))).toBe(true)
    expect(window.document.body.textContent).not.toContain('hidden-child-id')
    expect(window.document.body.textContent).not.toContain('/private/path')
    expect(panesWithId(codexPane('child-private-id'))).toHaveLength(1)
    expect(panesWithId(codexPane('child-private-id'))[0]?.data).toMatchObject({
      dock: { pane: OVERVIEW, pos: 'center' },
      placement: 'right'
    })
    expect(isPaneVisible(codexPane('child-private-id'))).toBe(true)
    expect(request).toHaveBeenCalledWith(
      PARENT,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({
        session_id: PARENT,
        codex_subagent_thread_id: 'child-private-id',
        order: 'oldest',
        limit: 100
      }),
      30_000,
      expect.any(AbortSignal)
    )

    act(() => closeTreePane(codexPane('child-private-id')))
    await waitFor(() => expect(screen.queryByRole('region', { name: /Codex subagent trace/ })).toBeNull())
  })

  it('opens nested child traces and returns to the parent trace inside the panel', async () => {
    const request = vi
      .spyOn(sessionStates, 'requestForOwnedSession')
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: null,
        rows: [
          {
            role: 'assistant',
            content: '',
            timestamp: 11,
            tool_calls: [
              {
                id: 'nested-activity-1',
                type: 'function',
                function: {
                  name: 'codex_subagent_activity',
                  arguments: JSON.stringify({ kind: 'started', agent_thread_id: 'nested-child-private-id' })
                }
              }
            ]
          },
          {
            role: 'assistant',
            content: '',
            timestamp: 11,
            tool_calls: [
              {
                id: 'nested-activity-2',
                type: 'function',
                function: {
                  name: 'codex_subagent_activity',
                  arguments: JSON.stringify({ kind: 'started', agent_thread_id: 'another-nested-child-id' })
                }
              }
            ]
          }
        ]
      } as never)
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: null,
        rows: [{ role: 'assistant', text: 'Nested child trace.' }]
      } as never)
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: null,
        rows: [{ role: 'assistant', text: 'Parent child trace.' }]
      } as never)

    renderCard({ kind: 'started', agent_thread_id: 'parent-child-private-id' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    await waitFor(() => expect(within(panel).getAllByRole('button', { name: 'Open subagent trace' })).toHaveLength(2))
    expect(within(panel).queryByText('Result')).toBeNull()
    fireEvent.click(within(panel).getAllByRole('button', { name: 'Open subagent trace' })[0]!)

    expect(await within(panel).findByText('Nested child trace.')).toBeTruthy()
    expect(request).toHaveBeenNthCalledWith(
      2,
      PARENT,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ session_id: PARENT, codex_subagent_thread_id: 'nested-child-private-id' }),
      30_000,
      expect.any(AbortSignal)
    )
    expect(window.document.body.textContent).not.toContain('nested-child-private-id')
    // The nested trace stays in the same tab: one pane, not one per depth.
    expect(within(panel).getAllByRole('button', { name: 'Back to parent trace' })).toHaveLength(1)

    const back = within(panel).getByRole('button', { name: 'Back to parent trace' })
    back.focus()
    expect(window.document.activeElement).toBe(back)
    fireEvent.click(back)

    expect(await within(panel).findByText('Parent child trace.')).toBeTruthy()
    expect(request).toHaveBeenNthCalledWith(
      3,
      PARENT,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ session_id: PARENT, codex_subagent_thread_id: 'parent-child-private-id' }),
      30_000,
      expect.any(AbortSignal)
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('fails closed without rendering an unopenable activity card', () => {
    const { container } = renderCard({ kind: 'completed', agent_path: '/private/path' })

    expect(container.querySelector('[data-codex-subagent-activity]')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(window.document.body.textContent).not.toContain('/private/path')
  })

  it('does not count malformed activities in the composer', () => {
    const view = renderComposer({ kind: 'completed' })

    expect(view.container.querySelector('[data-slot="composer-codex-subagents"]')).toBeNull()
    expect(screen.queryByText(/Subagent trace unavailable/)).toBeNull()
  })

  it('reports unavailable history when the backend cannot authorize or read the child trace', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({ available: false } as never)

    renderCard({ kind: 'interrupted', agent_thread_id: 'child-no-longer-readable' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(await within(panel).findByText('Subagent trace unavailable')).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('drains short cursor pages and preserves distinct native tool calls with the same timestamp', async () => {
    vi.useFakeTimers()

    const toolCall = (id: string) => ({
      role: 'assistant',
      content: '',
      timestamp: 11,
      tool_calls: [
        {
          id,
          type: 'function',
          function: { name: 'terminal', arguments: '{}' }
        }
      ]
    })

    const request = vi
      .spyOn(sessionStates, 'requestForOwnedSession')
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: 'cursor-1',
        rows: [toolCall('native-call-1')]
      } as never)
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: 'cursor-2',
        rows: [toolCall('native-call-2')]
      } as never)
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: 'cursor-2',
        rows: []
      } as never)

    renderCard({ kind: 'started', agent_thread_id: 'child-paged' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      await vi.runAllTimersAsync()
    })

    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenNthCalledWith(
      2,
      PARENT,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ cursor: 'cursor-1', codex_subagent_thread_id: 'child-paged' }),
      30_000,
      expect.any(AbortSignal)
    )
    expect(screen.getAllByText('terminal')).toHaveLength(2)
  })

  it('shows a retryable error when history fails, then loads the trace on retry', async () => {
    const request = vi
      .spyOn(sessionStates, 'requestForOwnedSession')
      .mockRejectedValueOnce(new Error('native history unavailable'))
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: null,
        rows: [{ role: 'assistant', text: 'Recovered child history.' }]
      } as never)

    renderCard({ kind: 'interrupted', agent_thread_id: 'child-retry' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(await within(panel).findByRole('alert')).toBeTruthy()
    const retry = within(panel).getByRole('button', { name: 'Retry' })
    retry.focus()
    expect(window.document.activeElement).toBe(retry)
    fireEvent.click(retry)

    expect(await within(panel).findByText('Recovered child history.')).toBeTruthy()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('refreshes a live trace until the backend reports that the child has finished', async () => {
    vi.useFakeTimers()

    const request = vi
      .spyOn(sessionStates, 'requestForOwnedSession')
      .mockResolvedValueOnce({
        available: true,
        running: true,
        reset: false,
        next_cursor: 'cursor-1',
        rows: []
      } as never)
      .mockResolvedValueOnce({
        available: true,
        running: false,
        reset: false,
        next_cursor: 'cursor-2',
        rows: []
      } as never)

    renderCard({ kind: 'started', agent_thread_id: 'child-live' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    await act(async () => {
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith(
      PARENT,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ cursor: 'cursor-1', codex_subagent_thread_id: 'child-live' }),
      30_000,
      expect.any(AbortSignal)
    )
  })

  it('shows the loading, waiting and empty states inside the panel', async () => {
    let resolveFirstPage: (value: unknown) => void = () => {}
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirstPage = resolve
        }) as never
    )

    renderCard({ kind: 'started', agent_thread_id: 'child-states' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(within(panel).getByText('Loading trace…')).toBeTruthy()

    await act(async () => {
      resolveFirstPage({ available: true, running: true, reset: false, next_cursor: null, rows: [] })
      await Promise.resolve()
    })
    expect(await within(panel).findByText('Waiting for the subagent trace…')).toBeTruthy()

    request.mockResolvedValueOnce({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: []
    } as never)
    act(() => {
      window.document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(await within(panel).findByText('No trace entries were returned.')).toBeTruthy()
  })

  it('keeps one side-panel tab per subagent, titled and fronted on a second open', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [{ role: 'assistant', text: 'Trace body.' }]
    } as never)

    renderCard({ kind: 'completed', agent_thread_id: 'child-one', model: 'gpt-6.2-codex' })
    const openTrace = screen.getByRole('button', { name: 'Open subagent trace' })
    fireEvent.click(openTrace)

    await screen.findByText('Trace body.')
    const paneId = codexPane('child-one')
    const [pane] = panesWithId(paneId)
    expect(panesWithId(paneId)).toHaveLength(1)
    expect(pane?.title).toContain('Codex subagent trace')
    expect(pane?.title).toContain('Completed')
    expect((pane?.data as { tabLead?: unknown })?.tabLead).toBeTypeOf('function')
    expect(isPaneVisible(paneId)).toBe(true)

    // Another tab takes the visible slot; opening the same subagent again fronts it, never duplicates it.
    revealTreePane(OVERVIEW)
    expect(isPaneVisible(paneId)).toBe(false)
    fireEvent.click(openTrace)

    expect(panesWithId(paneId)).toHaveLength(1)
    expect(isPaneVisible(paneId)).toBe(true)
  })

  it('stops polling and forgets the tab when the side-panel tab is closed', async () => {
    vi.useFakeTimers()

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: true,
      reset: false,
      next_cursor: 'cursor-1',
      rows: []
    } as never)

    renderCard({ kind: 'started', agent_thread_id: 'child-closed' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    await act(async () => {
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(1)

    const paneId = codexPane('child-closed')
    act(() => closeTreePane(paneId))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(panesWithId(paneId)).toHaveLength(0)

    // The next open is a fresh tab and a fresh read, not a stale fronted one.
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(panesWithId(paneId)).toHaveLength(1)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('opens a main workspace tab instead in the classic shell', async () => {
    $shellChoice.set(false)
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [{ role: 'assistant', text: 'Classic trace.' }]
    } as never)

    renderCard({ kind: 'completed', agent_thread_id: 'child-classic' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    await screen.findByText('Classic trace.')
    expect(panesWithId(codexPane('child-classic'))[0]?.data).toMatchObject({ placement: 'main' })
  })

  // A hidden tab stays MOUNTED behind the one on screen (tree-group keeps every ever-active pane
  // alive); it must not keep reading the child's transcript while nobody can see it.
  it('keeps a hidden side-panel tab quiet until it is revealed', async () => {
    vi.useFakeTimers()

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: true,
      reset: false,
      next_cursor: 'cursor-1',
      rows: []
    } as never)

    const { rerenderCard } = renderCard(
      { kind: 'started', agent_thread_id: 'child-hidden' },
      { paneVisible: false }
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(request).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(request).not.toHaveBeenCalled()

    // Becoming the visible tab re-arms the poll (the effect depends on visibility).
    rerenderCard({ kind: 'started', agent_thread_id: 'child-hidden' }, true)
    await act(async () => {
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  // Auto-compression forks a continuation and rotates the STORED id under the same runtime. The
  // tab must key on the child (its thread id), so a second click fronts it, and must read with the
  // id the conversation has NOW.
  it('fronts one tab across a compression rotation and reads with the rotated id', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [{ role: 'assistant', text: 'Trace body.' }]
    } as never)

    const { $storedId, rerenderCard } = renderCard({ kind: 'completed', agent_thread_id: 'child-rot' })

    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await screen.findByText('Trace body.')
    expect(panesForThread('child-rot')).toHaveLength(1)

    act(() => {
      $storedId.set('stored-after-compression')
      // Compression republishes the conversation's rotated tip under the SAME runtime; that live
      // slice is what the tab reads, so the tab never holds the pre-rotation id.
      sessionStates.$sessionStates.set({ [PARENT]: clientState('stored-after-compression') })
    })
    rerenderCard({ kind: 'completed', agent_thread_id: 'child-rot' })

    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await waitFor(() =>
      expect(screen.getAllByRole('region', { name: /Codex subagent trace/ })).toHaveLength(1)
    )

    expect(panesForThread('child-rot')).toHaveLength(1)
    expect(request).toHaveBeenLastCalledWith(
      'stored-after-compression',
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ session_id: 'stored-after-compression' }),
      30_000,
      expect.any(AbortSignal)
    )
  })

  // A subagent tab names a child no reload can re-mount, so the saved layout must not carry it —
  // while every other feature's plugin tab keeps persisting exactly as before.
  it('keeps a subagent tab out of the saved layout and leaves other plugin tabs in it', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [{ role: 'assistant', text: 'Trace body.' }]
    } as never)

    renderCard({ kind: 'completed', agent_thread_id: 'child-persisted' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await screen.findByText('Trace body.')

    expect(savedLayout()).not.toContain('hermes:subagent:codex:child-persisted')

    const close = openPluginWorkspace('hermes-bots:screen:demo', {
      render: () => null,
      surface: 'tool-panel',
      title: 'Demo bot'
    })

    await waitFor(() => expect(savedLayout()).toContain('plugin-workspace:hermes-bots:screen:demo'))

    close()
  })

  // The dialog this replaced closed with a Close button; the tab must offer the same from inside,
  // and the button must be in the tab order (no mouse required).
  it('closes the tab from a keyboard-reachable Close button inside the panel', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      running: false,
      reset: false,
      next_cursor: null,
      rows: [{ role: 'assistant', text: 'Trace body.' }]
    } as never)

    renderCard({ kind: 'completed', agent_thread_id: 'child-close' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    const close = within(panel).getByRole('button', { name: 'Close' })

    expect(close.tabIndex).toBe(0)
    close.focus()
    expect(window.document.activeElement).toBe(close)

    fireEvent.click(close)
    await waitFor(() => expect(panesWithId(codexPane('child-close'))).toHaveLength(0))
    expect(screen.queryByRole('region', { name: /Codex subagent trace/ })).toBeNull()

    // Closing from inside forgets the tab too: the next open is a fresh one, not a dead handle.
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))
    await waitFor(() => expect(panesWithId(codexPane('child-close'))).toHaveLength(1))
  })

  // The side panel renders outside every chat tile, so `useSessionView()` there is the PRIMARY chat.
  // The trace must stay tied to the chat that opened its tab after focus moves elsewhere.
  it('keeps the trace on the chat that opened its tab after another chat becomes primary', async () => {
    const OWNER = 'trace-owner-runtime'
    const OWNER_STORED = 'trace-owner-stored'
    const OTHER = 'trace-other-runtime'
    const OTHER_STORED = 'trace-other-stored'

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (sessionId: string) => {
      if (sessionId === OWNER_STORED) {
        return {
          available: true,
          running: false,
          reset: false,
          next_cursor: null,
          rows: [{ role: 'assistant', text: 'owner trace body' }]
        }
      }

      return { available: false, running: false, reset: false, next_cursor: null, rows: [] }
    }) as never)

    $activeSessionId.set(OWNER)
    $selectedStoredSessionId.set(OWNER_STORED)
    sessionStates.$sessionStates.set({ [OWNER]: clientState(OWNER_STORED) })

    renderCardBare({ kind: 'completed', agent_thread_id: 'child-owner' })
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent trace' }))

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(await within(panel).findByText('owner trace body')).toBeTruthy()

    // Another conversation becomes the primary one. A reveal asks the still-visible tab to read
    // again; it must ask its own chat, not the focused one.
    await act(async () => {
      $activeSessionId.set(OTHER)
      $selectedStoredSessionId.set(OTHER_STORED)
      sessionStates.$sessionStates.set({
        [OWNER]: clientState(OWNER_STORED),
        [OTHER]: clientState(OTHER_STORED)
      })
      await Promise.resolve()
    })

    act(() => {
      window.document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(within(panel).getByText('owner trace body')).toBeTruthy()
    expect(within(panel).queryByText('Subagent trace unavailable')).toBeNull()

    const reads = request.mock.calls.filter(call => call[2] === 'session.transcript')
    expect(reads.length).toBeGreaterThan(1)
    expect(reads.every(call => call[0] === OWNER_STORED)).toBe(true)
    expect(reads.every(call => (call[3] as { session_id?: string }).session_id === OWNER_STORED)).toBe(true)
  })

  // The tab's identity comes from the opener, never from the primary chat: a trace tab opened for
  // a chat that is not the focused one still reads that chat.
  it('reads a trace tab opened from a chat that is not the primary one', async () => {
    const OWNER = 'direct-owner-runtime'
    const OWNER_STORED = 'direct-owner-stored'

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      sessionId: string
    ) => {
      return sessionId === OWNER_STORED
        ? {
            available: true,
            running: false,
            reset: false,
            next_cursor: null,
            rows: [{ role: 'assistant', text: 'direct owner trace' }]
          }
        : { available: false, running: false, reset: false, next_cursor: null, rows: [] }
    }) as never)

    $activeSessionId.set('direct-other-runtime')
    $selectedStoredSessionId.set('direct-other-stored')
    sessionStates.$sessionStates.set({ [OWNER]: clientState(OWNER_STORED) })

    render(
      <I18nProvider configClient={null} initialLocale="en">
        <ToolPanelOutlet />
      </I18nProvider>
    )

    act(() =>
      openCodexSubagentTrace({
        activity: { agentThreadId: 'child-direct', kind: 'completed' },
        owner: { runtimeId: OWNER, storedSessionId: OWNER_STORED },
        title: 'Codex subagent trace · Completed'
      })
    )

    const panel = await screen.findByRole('region', { name: /Codex subagent trace/ })
    expect(await within(panel).findByText('direct owner trace')).toBeTruthy()

    const reads = request.mock.calls.filter(call => call[2] === 'session.transcript')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every(call => call[0] === OWNER_STORED)).toBe(true)
  })
})
