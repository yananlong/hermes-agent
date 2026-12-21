import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { I18nProvider } from '@/i18n'
import { $backgroundStatusBySession, resetBackgroundPollingGuard } from '@/store/composer-status'
import { $gateway } from '@/store/gateway'
import { setInterfaceMode } from '@/store/interface-mode'
import { $liveWorkRoster } from '@/store/live-work-roster'
import { $gatewayState } from '@/store/session'
import { setSubagentDestination } from '@/store/subagent-destination'
import { $subagentsBySession, pruneFinishedSessionSubagents, upsertSubagent } from '@/store/subagents'

import { ComposerStatusStack } from './index'

vi.mock('@/lib/use-enter-animation', () => ({ useEnterAnimation: () => undefined }))

vi.stubGlobal(
  'ResizeObserver',
  class {
    disconnect() {}
    observe() {}
    unobserve() {}
  }
)

const SID = 'sess-simple-tasks'

function stubGateway(processes: object[]) {
  const request = vi.fn(async (method: string) => {
    if (method === 'process.list') {
      return { processes }
    }

    if (method === 'session.control.read') {
      return { control: null }
    }

    return {}
  })

  $gateway.set({ request } as never)
  $gatewayState.set('open')
}

function stack(sessionId: string) {
  return (
    <MemoryRouter initialEntries={['/settings']}>
      <I18nProvider configClient={null} initialLocale="en">
        <PaneVisibleContext.Provider value>
          <ComposerStatusStack queue={null} sessionId={sessionId} />
        </PaneVisibleContext.Provider>
      </I18nProvider>
    </MemoryRouter>
  )
}

function renderStack() {
  return render(stack(SID))
}

describe('Simple layout tasks-running line', () => {
  beforeEach(() => {
    vi.spyOn(window.document, 'visibilityState', 'get').mockReturnValue('visible')
    $backgroundStatusBySession.set({})
    $liveWorkRoster.set({})
    $subagentsBySession.set({})
    resetBackgroundPollingGuard()
    setInterfaceMode('simple')
    setSubagentDestination('card')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    setInterfaceMode('advanced')
    $gateway.set(null as never)
    $backgroundStatusBySession.set({})
    $liveWorkRoster.set({})
    $subagentsBySession.set({})
    $gatewayState.set('idle')
    resetBackgroundPollingGuard()
    setSubagentDestination('card')
  })

  it('keeps the background disclosure separate from the foldable subagent bar', async () => {
    stubGateway([{ command: 'sleep 120', session_id: 'bg-1', status: 'running' }])
    upsertSubagent(SID, { goal: 'Research the docs', subagent_id: 'sub-1' })
    renderStack()

    const line = await screen.findByRole('button', { name: /^1 task running$/ })
    const subagents = screen.getByRole('button', { name: /1 Subagent/ })
    expect(line.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('1 Background')).toBeNull()
    expect(screen.queryByText('Research the docs')).toBeNull()

    fireEvent.click(line)

    expect(line.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('1 Background')).toBeTruthy()
    expect(screen.getByText('sleep 120')).toBeTruthy()
    expect(screen.queryByText('Research the docs')).toBeNull()
    fireEvent.click(subagents)
    expect(screen.getByText('Research the docs')).toBeTruthy()

    fireEvent.click(line)
    expect(screen.queryByText('1 Background')).toBeNull()
    expect(screen.getByText('Research the docs')).toBeTruthy()
  })

  it('keeps the roster open after settlement and lets the user fold and reopen it', async () => {
    stubGateway([])
    renderStack()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('button', { name: /1 Subagent/ })).toBeNull()

    act(() => upsertSubagent(SID, { goal: 'Summarise', subagent_id: 'sub-2' }))
    const subagents = screen.getByRole('button', { name: /1 Subagent/ })
    fireEvent.click(subagents)
    expect(screen.getByText('Summarise')).toBeTruthy()

    act(() => upsertSubagent(SID, { status: 'completed', subagent_id: 'sub-2' }, false, 'subagent.complete'))
    expect(screen.getByRole('button', { name: /1 Subagent/ })).toBe(subagents)
    expect(subagents.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Summarise')).toBeTruthy()
    fireEvent.click(subagents)
    expect(subagents.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Summarise')).toBeNull()
    fireEvent.click(subagents)
    expect(screen.getByText('Summarise')).toBeTruthy()

    // A new turn retires the finished row from the live roster, not the composer.
    act(() => pruneFinishedSessionSubagents(SID))
    expect($subagentsBySession.get()[SID]).toEqual([])
    expect(screen.getByRole('button', { name: /1 Subagent/ })).toBe(subagents)
    expect(screen.getByText('Summarise')).toBeTruthy()
  })

  it.each([
    { childSessionId: 'stored-child', destination: 'card' as const, expand: false, label: 'Card' },
    { childSessionId: 'stored-child', destination: 'card' as const, expand: true, label: 'Card' },
    { childSessionId: undefined, destination: 'card' as const, expand: false, label: 'Card' },
    { childSessionId: undefined, destination: 'card' as const, expand: true, label: 'Card' },
    { childSessionId: 'stored-child', destination: 'panel' as const, expand: false, label: 'Side panel' },
    { childSessionId: 'stored-child', destination: 'both' as const, expand: true, label: 'Both' }
  ])(
    'retains $destination after completion in Simple and Advanced: $childSessionId, expanded=$expand',
    async ({ childSessionId, destination, expand, label }) => {
      stubGateway([])
      setSubagentDestination(destination)
      upsertSubagent(SID, { child_session_id: childSessionId, goal: 'Finished task', subagent_id: 'finished-child' })
      renderStack()

      const subagents = await screen.findByRole('button', { name: /1 Subagent/ })
      if (expand) {
        fireEvent.click(subagents)
        expect(screen.getByRole('button', { name: 'Card' })).toBeTruthy()
      }
      act(() => upsertSubagent(SID, { status: 'completed', subagent_id: 'finished-child' }, false, 'subagent.complete'))
      expect(screen.queryByRole('button', { name: /tasks? running/ })).toBeNull()
      expect(screen.getByRole('button', { name: /1 Subagent/ })).toBe(subagents)
      expect(subagents.getAttribute('aria-expanded')).toBe(String(expand))
      expect(screen.getByRole('button', { name: label }).getAttribute('aria-pressed')).toBe('true')

      act(() => setInterfaceMode('advanced'))
      expect(screen.getByRole('button', { name: label }).getAttribute('aria-pressed')).toBe('true')
      const opener = screen.getByRole('button', { name: 'Open side panel' }) as HTMLButtonElement
      expect(opener.disabled).toBe(!childSessionId)
    }
  )

  it('keeps a completed roster independent of another chat starting or finishing work', () => {
    stubGateway([])
    upsertSubagent(SID, { goal: 'Alpha', status: 'completed', subagent_id: 'a1' })
    const a = within(render(stack(SID)).container)
    const b = within(render(stack('sess-other')).container)
    const aDisclosure = a.getByRole('button', { name: /1 Subagent/ })
    expect(b.queryByRole('button', { name: /1 Subagent/ })).toBeNull()

    act(() => upsertSubagent('sess-other', { goal: 'Beta', subagent_id: 'b1' }))
    fireEvent.click(b.getByRole('button', { name: /1 Subagent/ }))
    expect(b.getByText('Beta')).toBeTruthy()
    expect(a.getByRole('button', { name: /1 Subagent/ })).toBe(aDisclosure)
    expect(aDisclosure.getAttribute('aria-expanded')).toBe('false')
    expect(a.queryByText('Beta')).toBeNull()
    act(() => upsertSubagent('sess-other', { status: 'completed', subagent_id: 'b1' }, false, 'subagent.complete'))
    expect(a.getByRole('button', { name: /1 Subagent/ })).toBe(aDisclosure)
  })

  it('counts and displays completed children alongside running children', () => {
    stubGateway([])
    upsertSubagent(SID, { goal: 'Finished earlier', status: 'completed', subagent_id: 'old-child' })
    upsertSubagent(SID, { goal: 'Still working', status: 'running', subagent_id: 'new-child' })
    renderStack()

    fireEvent.click(screen.getByRole('button', { name: /2 Subagents/ }))
    expect(screen.getByText('Finished earlier')).toBeTruthy()
    expect(screen.getByText('Still working')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /tasks? running/ })).toBeNull()
  })
})
