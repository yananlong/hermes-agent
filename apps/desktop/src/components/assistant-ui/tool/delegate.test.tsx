import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { atom, computed } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ComposerStatusStack } from '@/app/chat/composer/status-stack'
import { useSubagentSnapshot } from '@/app/chat/composer/status-stack/use-subagent-snapshot'
import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import type { ClientSessionState } from '@/app/types'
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
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import * as sessionStates from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { setSubagentDestination } from '@/store/subagent-destination'
import { $subagentsBySession, clearSessionSubagents, upsertSubagent } from '@/store/subagents'

import { DelegateTool } from './delegate'
import { openNativeSubagentPanel } from './native-subagent-panel'
import { subagentPaneId } from './subagent-panel'

vi.mock('@/lib/use-enter-animation', () => ({ useEnterAnimation: () => undefined }))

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

function makeView(
  runtime: null | string = SESSION,
  messages: ChatMessage[] = [],
  storedId: null | string = null,
  transcriptStoredId: null | string = null
) {
  const $runtimeId = atom<null | string>(runtime)

  const view: SessionView = {
    kind: 'primary',
    $runtimeId,
    $storedId: atom<null | string>(storedId),
    $transcriptStoredId: atom<null | string>(transcriptStoredId),
    $messages: atom<ChatMessage[]>(messages),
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

// The composer's hydrate path, reduced to its one read: the real hook, no poll.
function SubagentSnapshot({ sessionId }: { sessionId: string }) {
  useSubagentSnapshot(sessionId, false)

  return null
}

function renderCard(
  args: unknown = { tasks: [{ goal: 'Inspect the delegate card' }] },
  result: unknown = undefined,
  toolCallId = 'call-1',
  hydrate = false
) {
  const session = makeView()

  const rendered = render(
    <I18nProvider configClient={null} initialLocale="en">
      <SessionViewProvider value={session.view}>
        <ToolPanelOutlet />
        {hydrate && <SubagentSnapshot sessionId={SESSION} />}
        <DelegateTool args={args} result={result} toolCallId={toolCallId} />
      </SessionViewProvider>
    </I18nProvider>
  )

  return { ...rendered, $runtimeId: session.$runtimeId }
}

/** The side panel's real shape: no SessionViewProvider above the pane host, so nothing can supply
 *  a chat but the identity the opener captured. */
function renderCardBare(args: unknown, result: unknown = undefined, toolCallId = 'call-bare') {
  return render(
    <I18nProvider configClient={null} initialLocale="en">
      <ToolPanelOutlet />
      <DelegateTool args={args} result={result} toolCallId={toolCallId} />
    </I18nProvider>
  )
}

function renderComposer(
  messages: ChatMessage[] = [],
  storedId: null | string = null,
  transcriptStoredId: null | string = null
) {
  const session = makeView(SESSION, messages, storedId, transcriptStoredId)

  return render(
    <MemoryRouter initialEntries={['/settings']}>
      <I18nProvider configClient={null} initialLocale="en">
        <SessionViewProvider value={session.view}>
          <ToolPanelOutlet />
          <ComposerStatusStack queue={null} sessionId={SESSION} />
        </SessionViewProvider>
      </I18nProvider>
    </MemoryRouter>
  )
}

const clientState = (storedSessionId: null | string): ClientSessionState => ({ storedSessionId }) as ClientSessionState

function delegateMessage(goal: string, result: unknown, toolCallId = 'call-result-only'): ChatMessage {
  return {
    id: `message-${toolCallId}`,
    role: 'assistant',
    parts: [
      {
        type: 'tool-call',
        toolName: 'delegate_task',
        toolCallId,
        args: { tasks: [{ goal }] },
        result
      }
    ]
  } as ChatMessage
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
  $selectedStoredSessionId.set(null)
  sessionStates.$sessionStates.set({})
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


describe('delegate route identity', () => {
  const originalAnimate = Element.prototype.animate

  beforeEach(() => {
    Element.prototype.animate = vi.fn(() => ({ cancel() {} }) as unknown as Animation)
  })

  afterEach(() => {
    Element.prototype.animate = originalAnimate
  })

  it('shows resolved model and effort in the transcript card and native side panel', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child output',
      truncated: false
    } as never)
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Inspect the delegate card',
      status: 'completed',
      subagent_id: 'worker-route',
      model: 'resolved-model',
      provider: 'openai-codex',
      reasoningEffort: 'high'
    })

    renderCard(
      { tasks: [{ goal: 'Inspect the delegate card' }] },
      {
        results: [
          {
            status: 'completed',
            model: 'requested-model',
            route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' }
          }
        ]
      },
      'call-route'
    )

    expect(screen.getByText('Resolved Model · Effort: High')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect the delegate card' }))
    const panel = await screen.findByRole('region', { name: 'Inspect the delegate card' })
    expect(within(panel).getByText(/Resolved Model · Effort: High/)).toBeTruthy()
  })
  it('keeps resolved result identity in the card and panel over stale flat live metadata', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child output',
      truncated: false
    } as never)
    upsertSubagent(SESSION, {
      goal: 'Conflicting route',
      status: 'running',
      subagent_id: 'worker-conflict',
      model: 'requested-live',
      provider: 'requested-provider',
      reasoningEffort: 'low'
    })

    renderCard(
      { tasks: [{ goal: 'Conflicting route' }] },
      {
        results: [
          {
            status: 'completed',
            child_session_id: CHILD,
            subagent_id: 'worker-conflict',
            model: 'requested-result',
            route: { provider: 'provider-result', model: 'resolved-result', reasoning_effort: 'high' }
          }
        ]
      },
      'call-conflict'
    )

    expect(screen.getByText('Resolved Result · Effort: High')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Conflicting route' }))
    const panel = await screen.findByRole('region', { name: 'Conflicting route' })
    expect(within(panel).getByText(/Resolved Result · Effort: High/)).toBeTruthy()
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
    setSubagentDestination('card')
  })

  it('offers card, side-panel, and both destinations with the card as default', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child output',
      truncated: false
    } as never)
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Destination task',
      status: 'running',
      subagent_id: 'worker-destination',
      model: 'resolved-model',
      reasoningEffort: 'high'
    })

    const view = renderComposer()
    fireEvent.click(screen.getByRole('button', { name: /1 Subagent/ }))
    const composer = () => view.container.querySelector('[data-slot="composer-subagents"]')
    expect(composer()?.textContent).toContain('Destination task')
    expect(composer()?.textContent).toContain('Effort: High')

    fireEvent.click(screen.getByRole('button', { name: 'Side panel' }))
    expect(composer()?.textContent).not.toContain('Destination task')
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(await screen.findByRole('region', { name: 'Destination task' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Both' }))
    expect(composer()?.textContent).toContain('Destination task')
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(screen.getAllByRole('region', { name: 'Destination task' })).toHaveLength(1)
  })

  it.each([
    { destination: 'card' as const, inline: true },
    { destination: 'panel' as const, inline: false },
    { destination: 'both' as const, inline: true }
  ])('shows the resolved native route on the $destination surface', async ({ destination, inline }) => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: true, text: '', truncated: false }
      }
      return { found: true, rows: [] }
    }) as never)
    setSubagentDestination(destination)
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Native route task',
      model: 'requested-model',
      route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' },
      status: 'running',
      subagent_id: 'worker-native-route'
    })
    const view = renderComposer()
    const composer = () => view.container.querySelector('[data-slot="composer-subagents"]')

    if (inline) {
      fireEvent.click(screen.getByRole('button', { name: /1 Subagent/ }))
      expect(composer()?.textContent ?? '').toContain('Resolved Model · Effort: High')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const panel = await screen.findByRole('region', { name: 'Native route task' })
    expect(within(panel).getByText(/Resolved Model · Effort: High/)).toBeTruthy()
    if (inline) {
      expect(composer()?.textContent ?? '').toContain('Resolved Model · Effort: High')
    }
  })

  it('keeps the destination picker for completed native children after switching to Card', async () => {
    setSubagentDestination('panel')
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Completed destination task',
      status: 'completed',
      subagent_id: 'worker-completed-destination'
    })

    renderComposer()
    fireEvent.click(screen.getByRole('button', { name: 'Card' }))
    expect(screen.getByRole('button', { name: 'Card' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(await screen.findByRole('region', { name: 'Completed destination task' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Both' }))
    expect(screen.getByRole('button', { name: 'Both' }).getAttribute('aria-pressed')).toBe('true')
  })

  it.each([1, 2])('retains the chooser for %i completed native children without session ids', async count => {
    setSubagentDestination('panel')
    for (let index = 0; index < count; index += 1) {
      upsertSubagent(SESSION, {
        goal: `Unanchored child ${index + 1}`,
        status: 'completed',
        subagent_id: `unanchored-${index}`
      })
    }

    renderComposer()
    const opener = () => screen.getByRole('button', { name: 'Open side panel' }) as HTMLButtonElement
    expect(opener().disabled).toBe(count === 1)

    fireEvent.click(screen.getByRole('button', { name: 'Card' }))
    expect(screen.getByRole('button', { name: 'Card' }).getAttribute('aria-pressed')).toBe('true')
    expect(opener().disabled).toBe(count === 1)
    fireEvent.click(screen.getByRole('button', { name: 'Both' }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`${count} Subagent`) }))
    for (let index = 0; index < count; index += 1) {
      expect(screen.getByText(`Unanchored child ${index + 1}`)).toBeTruthy()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Side panel' }))
    expect(opener().disabled).toBe(count === 1)
    if (count > 1) {
      fireEvent.click(opener())
      for (let index = 0; index < count; index += 1) {
        const goal = `Unanchored child ${index + 1}`
        const region = await screen.findByRole('region', { name: goal })
        expect((within(region).getByRole('button', { name: goal }) as HTMLButtonElement).disabled).toBe(true)
      }
    }
  })

  it('keeps the panel opener available when only one of several native children has a session id', async () => {
    upsertSubagent(SESSION, {
      goal: 'Unanchored child',
      status: 'completed',
      subagent_id: 'unanchored'
    })
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Anchored child',
      status: 'completed',
      subagent_id: 'anchored'
    })
    renderComposer()

    const opener = screen.getByRole('button', { name: 'Open side panel' }) as HTMLButtonElement
    expect(opener.disabled).toBe(false)
    fireEvent.click(opener)
    const unanchored = await screen.findByRole('region', { name: 'Unanchored child' })
    const anchored = screen.getByRole('region', { name: 'Anchored child' })
    expect((within(unanchored).getByRole('button', { name: 'Unanchored child' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    expect((within(anchored).getByRole('button', { name: 'Anchored child' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps a result-only delegation available in the roster without inventing a child route', async () => {
    setSubagentDestination('panel')
    renderComposer([
      delegateMessage('Result without a child id', { results: [{ status: 'completed', summary: 'done' }] })
    ])

    const opener = screen.getByRole('button', { name: 'Open side panel' }) as HTMLButtonElement
    expect(opener.disabled).toBe(false)
    fireEvent.click(opener)
    const result = await screen.findByRole('region', { name: 'Result without a child id' })
    expect(
      (within(result).getByRole('button', { name: 'Result without a child id' }) as HTMLButtonElement).disabled
    ).toBe(true)
    expect(within(result).getByText('done')).toBeTruthy()
  })

  it('keeps result-only delegate rows openable after switching to Card', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'result child output',
      truncated: false
    } as never)
    setSubagentDestination('panel')
    renderComposer([
      delegateMessage('Result only task', {
        results: [
          {
            status: 'completed',
            summary: 'done',
            child_session_id: CHILD,
            subagent_id: 'worker-result-only'
          }
        ]
      })
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Card' }))
    expect(screen.getByRole('button', { name: 'Card' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const panel = await screen.findByRole('region', { name: 'Result only task' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Result only task' }))

    expect(await screen.findByText('result child output')).toBeTruthy()
    expect(request).toHaveBeenCalledWith(
      SESSION,
      expect.any(Function),
      'subagent.tail',
      expect.objectContaining({ subagent_id: 'worker-result-only' })
    )
  })

  it('keeps every child in a multi-child delegation accessible from the panel opener', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: false, text: '', truncated: false }
      }
      return { found: true, rows: [] }
    }) as never)
    setSubagentDestination('panel')
    upsertSubagent(SESSION, {
      child_session_id: 'child-a',
      goal: 'Child A',
      status: 'completed',
      subagent_id: 'worker-a'
    })
    upsertSubagent(SESSION, {
      child_session_id: 'child-b',
      goal: 'Child B',
      status: 'completed',
      subagent_id: 'worker-b'
    })

    renderComposer()
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))

    expect(await screen.findByRole('region', { name: 'Child B' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Child A' })).toBeTruthy()
  })

  it('keeps result-only route identity accessible in both mode', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({ found: true, rows: [] } as never)
    setSubagentDestination('both')
    renderComposer([
      delegateMessage('Result-only routed task', {
        results: [
          {
            status: 'completed',
            child_session_id: CHILD,
            subagent_id: 'worker-result-route',
            model: 'requested-model',
            route: { provider: 'openai-codex', model: 'resolved-model', reasoning_effort: 'high' }
          }
        ]
      })
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const panel = await screen.findByRole('region', { name: 'Result-only routed task' })
    expect(within(panel).getByText(/Resolved Model · Effort: High/)).toBeTruthy()
  })

  it('keeps every child and route accessible in both mode', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({ found: true, rows: [] } as never)
    setSubagentDestination('both')
    for (const [id, child, model] of [
      ['worker-a', 'child-a', 'model-a'],
      ['worker-b', 'child-b', 'model-b']
    ] as const) {
      upsertSubagent(SESSION, {
        child_session_id: child,
        goal: `Child ${id === 'worker-a' ? 'A' : 'B'}`,
        model,
        route: { provider: 'openai-codex', model, reasoning_effort: 'high' },
        status: 'completed',
        subagent_id: id
      })
    }
    renderComposer()

    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const childA = await screen.findByRole('region', { name: 'Child A' })
    const childB = screen.getByRole('region', { name: 'Child B' })
    expect(within(childA).getByText(/Model A · Effort: High/)).toBeTruthy()
    expect(within(childB).getByText(/Model B · Effort: High/)).toBeTruthy()
  })

  it('uses the durable composer owner id through compression and a missing live slice', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: false, text: '', truncated: false }
      }
      return { found: true, rows: [{ role: 'assistant', text: 'stored owner answer' }] }
    }) as never)
    setSubagentDestination('panel')
    upsertSubagent(SESSION, {
      child_session_id: CHILD,
      goal: 'Owned finished work',
      status: 'completed',
      subagent_id: 'worker-owner'
    })
    $activeSessionId.set(SESSION)
    renderComposer([], 'stored-fallback', 'transcript-stored')

    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(await screen.findByRole('region', { name: 'Owned finished work' })).toBeTruthy()
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'transcript-stored',
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ session_id: CHILD }),
        30_000
      )
    )

    act(() => {
      clearSessionSubagents(SESSION)
      sessionStates.$sessionStates.set({ [SESSION]: clientState('stored-after-compression') })
    })
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'stored-after-compression',
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ session_id: CHILD }),
        30_000
      )
    )
    const parents = request.mock.calls
      .filter(call => call[2] === 'session.transcript')
      .map(call => call[0])
    expect(parents).not.toContain(SESSION)
  })

  it('uses the stored id fallback for a result-only child with no live slice', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.tail') {
        return { available: false, text: '', truncated: false }
      }
      return { found: true, rows: [{ role: 'assistant', text: 'stored fallback answer' }] }
    }) as never)
    setSubagentDestination('panel')
    renderComposer(
      [
        delegateMessage('Stored fallback task', {
          results: [{ status: 'completed', child_session_id: CHILD, subagent_id: 'worker-result-only' }]
        })
      ],
      'stored-fallback',
      null
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    const panel = await screen.findByRole('region', { name: 'Stored fallback task' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Stored fallback task' }))

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'stored-fallback',
        expect.any(Function),
        'session.transcript',
        expect.objectContaining({ session_id: CHILD }),
        30_000
      )
    )
    expect(request.mock.calls.filter(call => call[2] === 'session.transcript').map(call => call[0])).not.toContain(
      SESSION
    )
  })

  it('uses the destination preference for the native transcript card', () => {
    setSubagentDestination('panel')
    renderCard({ tasks: [{ goal: 'Panel-only transcript' }] }, undefined, 'call-panel-only')
    expect(screen.queryByRole('button', { name: 'Panel-only transcript' })).toBeNull()

    act(() => setSubagentDestination('both'))
    expect(screen.getByRole('button', { name: 'Panel-only transcript' })).toBeTruthy()
  })

  it('keeps resolved route identity in the native panel when the roster row is absent', async () => {
    vi.spyOn(sessionStates, 'requestForOwnedSession').mockResolvedValue({
      available: true,
      text: 'child output',
      truncated: false
    } as never)

    renderCardBare({ tasks: [] })
    act(() =>
      openNativeSubagentPanel({
        childSessionId: CHILD,
        goal: 'Missing roster route',
        owner: { runtimeId: SESSION, storedSessionId: SESSION },
        subagentId: 'missing-roster-route',
        model: 'resolved-model',
        reasoningEffort: 'high'
      })
    )

    const panel = await screen.findByRole('region', { name: /Missing roster route/ })
    expect(within(panel).getByText(/Resolved Model · Effort: High/)).toBeTruthy()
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

  // After a reload nothing live is left: the gateway lists the children this chat already ran under
  // `stored`, each with its own session id. The row must be openable and read that stored transcript —
  // a disabled row is the whole defect.
  it('opens a finished child that only subagent.list stored rows remember', async () => {
    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      _sessionId: string,
      _request: unknown,
      method: string
    ) => {
      if (method === 'subagent.list') {
        return {
          delegations: [],
          stored: [
            {
              child_session_id: CHILD,
              delegation_id: 'deleg-stored',
              ended_at: 1_700_000_120,
              goal: 'Finished work',
              started_at: 1_700_000_000,
              status: 'completed',
              subagent_id: 'worker-stored'
            }
          ],
          subagents: []
        }
      }

      if (method === 'subagent.tail') {
        return { available: false, text: '', truncated: false }
      }

      return { found: true, rows: [{ role: 'assistant', text: 'stored child answer' }] }
    }) as never)

    renderCard(
      { tasks: [{ goal: 'Finished work' }] },
      { delegation_id: 'deleg-stored', goals: ['Finished work'], status: 'dispatched' },
      'call-stored',
      true
    )

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    const row = (await screen.findByRole('button', { name: 'Finished work' })) as HTMLButtonElement

    expect(row.disabled).toBe(false)
    expect($subagentsBySession.get()[SESSION]).toMatchObject([
      { goal: 'Finished work', sessionId: CHILD, status: 'completed' }
    ])

    fireEvent.click(row)

    const panel = await screen.findByRole('region', { name: 'Finished work' })

    expect(await within(panel).findByText('stored child answer')).toBeTruthy()
    expect(request).toHaveBeenCalledWith(
      SESSION,
      expect.any(Function),
      'session.transcript',
      expect.objectContaining({ order: 'oldest', session_id: CHILD }),
      30_000
    )
  })

  // The owner session moves (a re-home / a new runtime id under the live view). The tab belongs to
  // the chat that opened it, so a second click on the same child still fronts it instead of
  // stacking another — and its reads never jump to whichever chat the view now shows.
  it('keeps the tab on the chat that opened it when the live view moves on', async () => {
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
      new Set(request.mock.calls.filter(call => call[2] === 'subagent.tail').map(call => call[0] as string))

    expect([...tailSessions()]).toEqual([SESSION])

    fireEvent.click(screen.getByRole('button', { name: 'Audit the API surface' }))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    expect(openPanes().filter(pane => pane.id === nativePane(CHILD))).toHaveLength(1)
    expect(screen.getAllByRole('region', { name: 'Audit the API surface' })).toHaveLength(1)
  })

  // The side panel renders outside every chat tile, so `useSessionView()` there is the PRIMARY chat.
  // A tab must keep addressing the chat that opened it even after focus moves to another one.
  it('reads the child from the chat that opened the tab after another chat becomes primary', async () => {
    const OWNER = 'panel-owner-runtime'
    const OTHER = 'panel-other-runtime'

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (sessionId: string) => {
      if (sessionId === OWNER) {
        return { available: true, text: 'owner child output', truncated: false }
      }

      return { available: false, text: '', truncated: false }
    }) as never)

    upsertSubagent(OWNER, {
      child_session_id: CHILD,
      goal: 'Read the owner child',
      status: 'running',
      subagent_id: 'worker-owner'
    })

    $activeSessionId.set(OWNER)
    sessionStates.$sessionStates.set({ [OWNER]: clientState('owner-stored') })

    renderCardBare({ tasks: [{ goal: 'Read the owner child' }] }, undefined, 'call-owner')
    fireEvent.click(screen.getByRole('button', { name: 'Read the owner child' }))

    const panel = await screen.findByRole('region', { name: 'Read the owner child' })
    expect(await within(panel).findByText('owner child output')).toBeTruthy()

    // Another conversation becomes the primary one. The tab stays put; its reads must not follow.
    await act(async () => {
      $activeSessionId.set(OTHER)
      $selectedStoredSessionId.set('other-stored')
      sessionStates.$sessionStates.set({
        [OWNER]: clientState('owner-stored'),
        [OTHER]: clientState('other-stored')
      })
      await Promise.resolve()
    })

    expect(within(panel).getByText('owner child output')).toBeTruthy()

    const tailSessions = request.mock.calls.filter(call => call[2] === 'subagent.tail').map(call => call[0])
    expect(tailSessions.length).toBeGreaterThan(0)
    expect(tailSessions.every(sessionId => sessionId === OWNER)).toBe(true)
  })

  // Auto-compression rotates the stored id under the SAME runtime. The panel must read its
  // captured owner's CURRENT stored id, never the one the chat had when the tab opened.
  it("follows the captured owner's stored id through a compression rotation", async () => {
    const OWNER = 'panel-rotating-runtime'
    const OTHER = 'panel-focused-runtime'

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

    upsertSubagent(OWNER, {
      child_session_id: CHILD,
      goal: 'Finished owner work',
      status: 'completed',
      subagent_id: 'worker-done'
    })

    $activeSessionId.set(OWNER)
    sessionStates.$sessionStates.set({ [OWNER]: clientState('owner-stored-before') })

    renderCardBare({ tasks: [{ goal: 'Finished owner work' }] }, undefined, 'call-done')
    fireEvent.click(screen.getByRole('button', { name: 'Finished owner work' }))

    const panel = await screen.findByRole('region', { name: 'Finished owner work' })
    expect(await within(panel).findByText('stored child answer')).toBeTruthy()

    const transcriptParents = () =>
      request.mock.calls.filter(call => call[2] === 'session.transcript').map(call => call[0])

    expect(transcriptParents()).toContain('owner-stored-before')

    // Compression moves the owner's tip while another chat holds focus: the read follows the
    // owner's new stored id and never the focused chat.
    await act(async () => {
      $activeSessionId.set(OTHER)
      $selectedStoredSessionId.set('other-stored')
      sessionStates.$sessionStates.set({
        [OWNER]: clientState('owner-stored-after'),
        [OTHER]: clientState('other-stored')
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(transcriptParents()).toContain('owner-stored-after'))
    expect(transcriptParents().every(parent => parent !== 'other-stored')).toBe(true)
  })

  // The tab's identity comes from the opener, never from the primary chat: a tab opened for a chat
  // that is not the focused one still reads that chat's child.
  it('reads a tab opened from a chat that is not the primary one', async () => {
    const OWNER = 'tab-owner-runtime'
    const OTHER = 'tab-focused-runtime'

    const request = vi.spyOn(sessionStates, 'requestForOwnedSession').mockImplementation((async (
      sessionId: string
    ) => {
      if (sessionId === OWNER) {
        return { available: true, text: 'child of the owning chat', truncated: false }
      }

      return { available: false, text: '', truncated: false }
    }) as never)

    upsertSubagent(OWNER, {
      child_session_id: CHILD,
      goal: 'Owned elsewhere',
      status: 'running',
      subagent_id: 'worker-elsewhere'
    })

    $activeSessionId.set(OTHER)
    $selectedStoredSessionId.set('focused-stored')
    sessionStates.$sessionStates.set({
      [OWNER]: clientState('owner-stored'),
      [OTHER]: clientState('focused-stored')
    })

    render(
      <I18nProvider configClient={null} initialLocale="en">
        <ToolPanelOutlet />
      </I18nProvider>
    )

    act(() =>
      openNativeSubagentPanel({
        childSessionId: CHILD,
        goal: 'Owned elsewhere',
        owner: { runtimeId: OWNER, storedSessionId: 'owner-stored' },
        subagentId: 'worker-elsewhere'
      })
    )

    const panel = await screen.findByRole('region', { name: 'Owned elsewhere' })
    expect(await within(panel).findByText('child of the owning chat')).toBeTruthy()

    const tailSessions = request.mock.calls.filter(call => call[2] === 'subagent.tail').map(call => call[0])
    expect(tailSessions.length).toBeGreaterThan(0)
    expect(tailSessions.every(sessionId => sessionId === OWNER)).toBe(true)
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
