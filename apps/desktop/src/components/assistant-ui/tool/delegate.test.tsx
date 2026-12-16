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
  isPaneVisible
} from '@/components/pane-shell/tree/store'
import { ContribRender } from '@/contrib/react/boundary'
import { $registryVersion, registry } from '@/contrib/registry'
import { I18nProvider } from '@/i18n/context'
import type { ChatMessage } from '@/lib/chat-messages'
import { closeOverviewPane } from '@/store/overview-pane'
import { $activeSessionId } from '@/store/session'
import * as sessionStates from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { $subagentsBySession, clearSessionSubagents, upsertSubagent } from '@/store/subagents'

import { DelegateTool } from './delegate'
import { subagentPaneId } from './subagent-panel'

const SESSION = 'sess-delegate-test'
const CHILD = 'child-transcript-session'
const OVERVIEW = 'portal-overview'
const PANE_PREFIX = 'plugin-workspace:'

// The pane host's job, reduced: mount the render callback of the front side-panel pane.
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

function makeView(runtime: null | string = SESSION) {
  const $runtimeId = atom<null | string>(runtime)

  const view: SessionView = {
    kind: 'primary',
    $runtimeId,
    $storedId: atom<null | string>(null),
    $transcriptStoredId: atom<null | string>(null),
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

  return { $runtimeId, view }
}

function renderCard(
  args: unknown = { tasks: [{ goal: 'Inspect the delegate card' }] },
  result: unknown = undefined,
  toolCallId = 'call-1'
) {
  const session = makeView()

  const rendered = render(
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={session.view}>
        <ToolPanelOutlet />
        <DelegateTool args={args} result={result} toolCallId={toolCallId} />
      </SessionViewProvider>
    </I18nProvider>
  )

  return { ...rendered, $runtimeId: session.$runtimeId }
}

const nativePane = (childSessionId: string) => subagentPaneId(`hermes:subagent:native:${childSessionId}`)

const openPanes = () => registry.getArea('panes').filter(pane => pane.id.startsWith(PANE_PREFIX))

afterEach(() => {
  for (const pane of openPanes()) {
    closeTreePane(pane.id)
  }

  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  clearSessionSubagents(SESSION)
  clearSessionSubagents('runtime-new')
  $subagentsBySession.set({})
  $activeSessionId.set(null)
})

describe('delegate card fade', () => {
  // Scaffold opacity opens a stacking context. The activity ticker is a
  // transformed reel clipped to one line; when the mark sat on the wrapper
  // around both, the reel's clip degraded and every old activity line painted
  // through the current one (#105579). The mark belongs on the goal row; the
  // ticker stays outside it.
  it('does not put the activity ticker inside a scaffold fade', () => {
    $activeSessionId.set(SESSION)
    upsertSubagent(
      SESSION,
      {
        goal: 'Inspect the delegate card',
        status: 'running',
        subagent_id: 'delegate-tool:call-1:0',
        task_index: 0,
        text: 'Thinking about the card'
      },
      true,
      'subagent.thinking'
    )
    upsertSubagent(
      SESSION,
      {
        subagent_id: 'delegate-tool:call-1:0',
        task_index: 0,
        tool_name: 'terminal',
        tool_preview: 'git status'
      },
      false,
      'subagent.tool'
    )

    const { container } = renderCard()
    const ticker = container.querySelector('[data-tool-ticker]')
    const marked = container.querySelector('[data-conversation-scaffold]')

    expect(ticker).not.toBeNull()
    expect(marked).not.toBeNull()
    expect(ticker?.closest('[data-conversation-scaffold]')).toBeNull()
    // The card wrapper itself carries no mark — the fade is per surface, never
    // on a container (styles.css invariant).
    expect(container.querySelector('[data-delegate-card]')?.hasAttribute('data-conversation-scaffold')).toBe(false)
  })

  it('constrains the delegate card, row grid, and live ticker to a single column track', () => {
    $activeSessionId.set(SESSION)
    upsertSubagent(
      SESSION,
      {
        goal: 'Inspect the delegate card',
        status: 'running',
        subagent_id: 'delegate-tool:call-1:0',
        task_index: 0,
        text: 'Running checks'
      },
      true,
      'subagent.thinking'
    )

    const { container } = renderCard()
    const card = container.querySelector('[data-delegate-card]')
    const row = card?.firstElementChild
    const ticker = container.querySelector('[data-tool-ticker]')

    expect(card?.classList.contains('grid-cols-1')).toBe(true)
    expect(row?.classList.contains('grid-cols-1')).toBe(true)
    expect(ticker?.classList.contains('min-w-0')).toBe(true)
  })
})

// HADESK-597: the sweeping highlight on the activity line competed with the
// spinner beside the command that is actually running, and a second looping
// spinner on the card made several rows compete for the eye at once.
describe('delegate card animation budget', () => {
  it('keeps the live activity line steady and holds the status glyph still', () => {
    $activeSessionId.set(SESSION)
    upsertSubagent(
      SESSION,
      {
        goal: 'Inspect the delegate card',
        status: 'running',
        subagent_id: 'delegate-tool:call-1:0',
        task_index: 0,
        text: 'Running checks'
      },
      true,
      'subagent.thinking'
    )

    const { container } = renderCard()

    // The activity text reports progress by changing, not by sweeping.
    expect(container.querySelector('.shimmer')).toBeNull()
    expect(container.querySelector('[data-tool-ticker]')?.textContent).toBe('Running checks')
    // No looping glyph: the running command owns the only spinner on screen.
    expect(container.querySelector('.glyph-spinner')).toBeNull()
  })
})


describe('delegate card side panel', () => {
  let stopOverview: (() => void) | undefined
  const originalAnimate = Element.prototype.animate

  beforeEach(() => {
    // jsdom has no Web Animations API; SubagentRow's enter animation calls it.
    Element.prototype.animate = vi.fn(() => ({ cancel() {} }) as unknown as Animation)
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
    for (const pane of openPanes()) {
      closeTreePane(pane.id)
    }

    stopOverview?.()
    stopOverview = undefined
    Element.prototype.animate = originalAnimate
    $layoutTree.set(null)
    $collapsedTreeSides.set(new Set())
    $dismissedPanes.set(new Set())
    $hiddenTreePanes.set(new Set())
    $shellChoice.set(null)
    closeOverviewPane()
  })

  it('opens a native Hermes child in the side panel and re-fronts the same tab on a second click', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: true, text: 'child live output', truncated: false }
      }

      return { found: true, status: 'queued' }
    }) as never)

    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Audit the API surface',
      status: 'running',
      subagent_id: 'worker-1'
    })

    renderCard({ tasks: [{ goal: 'Audit the API surface' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))

    const panel = await screen.findByRole('region', { name: 'Audit the API surface' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(panel).getByRole('heading', { name: 'Audit the API surface' })).toBeTruthy()
    expect(within(panel).getByRole('textbox', { name: 'Instructions for this subagent' })).toBeTruthy()
    expect(await within(panel).findByText('child live output')).toBeTruthy()
    expect(request).toHaveBeenCalledWith(
      SESSION,
      expect.any(Function),
      'subagent.tail',
      expect.objectContaining({ session_id: SESSION, subagent_id: 'worker-1' })
    )
    // A live tail is the transcript: no stored read is piled on top of it.
    expect(request.mock.calls.some(call => call[2] === 'session.transcript')).toBe(false)

    const paneId = nativePane(CHILD)
    const [pane] = openPanes().filter(pane => pane.id === paneId)
    expect(openPanes().filter(pane => pane.id === paneId)).toHaveLength(1)
    expect(pane?.title).toBe('Audit the API surface')
    expect((pane?.data as { tabLead?: unknown })?.tabLead).toBeTypeOf('function')
    expect(isPaneVisible(paneId)).toBe(true)

    // A second click on the same child fronts the tab it already has instead of stacking another.
    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))
    expect(openPanes().filter(pane => pane.id === paneId)).toHaveLength(1)
    expect(screen.getAllByRole('region', { name: 'Audit the API surface' })).toHaveLength(1)
  })

  it('leaves a row without the child session id non-clickable', () => {
    upsertSubagent(SESSION, { goal: 'Unanchored work', status: 'running', subagent_id: 'worker-no-session' })
    renderCard({ tasks: [{ goal: 'Unanchored work' }] }, undefined, 'call-2')

    const row = screen.getByRole('button', { name: 'Unanchored work' }) as HTMLButtonElement
    expect(row.disabled).toBe(true)
    fireEvent.click(row)
    expect(openPanes()).toHaveLength(0)
  })

  it('stops the child transcript poll when the side-panel tab closes', async () => {
    vi.useFakeTimers()

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child live output',
      truncated: false
    } as never)

    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Audit the API surface',
      status: 'running',
      subagent_id: 'worker-1'
    })

    renderCard({ tasks: [{ goal: 'Audit the API surface' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))

    await act(async () => {
      await Promise.resolve()
    })
    const tailCalls = () => request.mock.calls.filter(([, , method]) => method === 'subagent.tail').length
    expect(tailCalls()).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(tailCalls()).toBe(2)

    act(() => closeTreePane(nativePane(CHILD)))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(tailCalls()).toBe(2)
    expect(screen.queryByRole('region', { name: 'Audit the API surface' })).toBeNull()
  })

  // A finished native child is no longer in the live roster, so `subagent.tail` answers
  // available:false. The panel must read the child's OWN stored transcript (row.sessionId) and
  // paint it read-only instead of dead-ending on "Live transcript unavailable".
  it("reads a finished native child's own stored transcript when the live tail is gone", async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: false, text: '', truncated: false }
      }

      return { found: true, rows: [{ role: 'assistant', text: 'stored child answer' }] }
    }) as never)

    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Finished work',
      status: 'completed',
      subagent_id: 'worker-done'
    })

    renderCard({ tasks: [{ goal: 'Finished work' }] }, undefined, 'call-done')
    fireEvent.click(screen.getByRole('button', { name: 'Finished work' }))

    const panel = await screen.findByRole('region', { name: 'Finished work' })
    expect(await within(panel).findByText('stored child answer')).toBeTruthy()
    expect(panel.textContent).not.toContain('Live transcript unavailable')
    expect(request).toHaveBeenCalledWith(
      SESSION,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ session_id: CHILD, order: 'oldest' }),
      30_000
    )
  })

  // The owner session moves (a re-home / a new runtime id under the same chat). The tab is keyed
  // by the CHILD, so a second click fronts it, and its reads follow the id the chat has now.
  it('follows the owner session id after a re-home instead of stacking a second tab', async () => {
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Audit the API surface',
      status: 'running',
      subagent_id: 'worker-1'
    })

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async () => {
      return { available: true, text: 'child live output', truncated: false }
    }) as never)

    const { $runtimeId } = renderCard({ tasks: [{ goal: 'Audit the API surface' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))
    await screen.findByRole('region', { name: 'Audit the API surface' })

    expect(openPanes().filter(pane => pane.id === nativePane(CHILD))).toHaveLength(1)

    act(() => {
      clearSessionSubagents(SESSION)
      upsertSubagent('runtime-new', {
        child_session_id: CHILD,
        goal: 'Audit the API surface',
        status: 'running',
        subagent_id: 'worker-1'
      })
      $runtimeId.set('runtime-new')
    })

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    const tailSessions = () =>
      new Set(
        request.mock.calls.filter(call => call[2] === 'subagent.tail').map(call => call[0] as string)
      )

    expect([...tailSessions()].at(-1)).toBe('runtime-new')

    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    expect(openPanes().filter(pane => pane.id === nativePane(CHILD))).toHaveLength(1)
    expect(screen.getAllByRole('region', { name: 'Audit the API surface' })).toHaveLength(1)
  })

  // The composer's Close affordance (a dialog) is gone; the tab itself must be closable without a
  // mouse — the Close button sits beside the heading and is in the tab order.
  it('closes the tab from a keyboard-reachable Close button inside the panel', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child live output',
      truncated: false
    } as never)

    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Audit the API surface',
      status: 'running',
      subagent_id: 'worker-1'
    })

    renderCard({ tasks: [{ goal: 'Audit the API surface' }] })
    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))

    const panel = await screen.findByRole('region', { name: 'Audit the API surface' })
    const close = within(panel).getByRole('button', { name: 'Close' })

    expect(close.tabIndex).toBe(0)
    close.focus()
    expect(window.document.activeElement).toBe(close)

    fireEvent.click(close)
    await waitFor(() => expect(openPanes().filter(pane => pane.id === nativePane(CHILD))).toHaveLength(0))
    expect(screen.queryByRole('region', { name: 'Audit the API surface' })).toBeNull()
  })
})
