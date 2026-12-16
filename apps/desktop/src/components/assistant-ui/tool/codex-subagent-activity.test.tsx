import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { atom, computed } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'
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
import { closeOverviewPane } from '@/store/overview-pane'
import * as sessionStates from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'

import { CodexSubagentActivity } from './codex-subagent-activity'
import { subagentPaneId } from './subagent-panel'

const PARENT = 'linked-parent-session'
const OVERVIEW = 'portal-overview'
const PANE_PREFIX = 'plugin-workspace:'

// The pane host's job, reduced: mount the render callback of the front side-panel pane. Real
// register/reveal/close behaviour is the SDK's, so these tests exercise the actual pane tab.
const $panelPanes = computed([$registryVersion], () =>
  registry.getArea('panes').filter(pane => pane.id.startsWith(PANE_PREFIX))
)

function ToolPanelOutlet() {
  const panes = useStore($panelPanes)
  const pane = panes.at(-1)

  if (!pane?.render) {
    return null
  }

  return <ContribRender key={pane.id} render={pane.render} />
}

let stopOverview: (() => void) | undefined

function view(): SessionView {
  return {
    kind: 'primary',
    $runtimeId: atom<string | null>(PARENT),
    $storedId: atom<string | null>(PARENT),
    $transcriptStoredId: atom<string | null>(PARENT),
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
}

function renderCard(
  args: unknown = { kind: 'completed', agent_thread_id: 'child-private-id', model: 'gpt-6.2-codex' }
) {
  const tree = (cardArgs: unknown) => (
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={view()}>
        <ToolPanelOutlet />
        <CodexSubagentActivity args={cardArgs} timestamp={1_700_000_000} />
      </SessionViewProvider>
    </I18nProvider>
  )

  const rendered = render(tree(args))

  return { ...rendered, rerenderCard: (cardArgs: unknown) => rendered.rerender(tree(cardArgs)) }
}

const codexPane = (threadId: string) => subagentPaneId(`hermes:subagent:codex:${PARENT}:${threadId}`)

const panesWithId = (paneId: string) => registry.getArea('panes').filter(pane => pane.id === paneId)

beforeEach(() => {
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
})

describe('Codex subagent trace card', () => {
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

  it('honestly shows an unavailable trace when the activity has no readable target', () => {
    renderCard({ kind: 'completed', agent_path: '/private/path' })

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Subagent trace unavailable')
    expect(window.document.body.textContent).not.toContain('/private/path')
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
})
