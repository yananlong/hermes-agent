// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { delegateRowsFromCall } from '@/components/assistant-ui/tool/delegate-model'
import { I18nProvider } from '@/i18n'
import type { SubagentPopoverTask } from '@/store/session-subagent-summary'
import { $sessionWorktreesBySession } from '@/store/session-worktrees'
import { setSubagentDestination } from '@/store/subagent-destination'
import { $subagentsBySession, upsertSubagent } from '@/store/subagents'

import { SubagentSection } from './subagent-section'

const openDelegatePanel = vi.hoisted(() => vi.fn())
const openNativePanel = vi.hoisted(() => vi.fn())
vi.mock('@/components/assistant-ui/tool/delegate', async importOriginal => ({
  ...(await importOriginal<typeof import('@/components/assistant-ui/tool/delegate')>()),
  openDelegateSubagentPanel: openDelegatePanel
}))
vi.mock('@/components/assistant-ui/tool/native-subagent-panel', () => ({
  openNativeSubagentPanel: openNativePanel
}))

const RUNTIME = 'rt-hydration'

function renderSection(seedCount: number, seedTasks: readonly SubagentPopoverTask[] = []) {
  return render(
    <I18nProvider configClient={null} initialLocale="en">
      <PaneVisibleContext.Provider value={false}>
        <SubagentSection defaultCollapsed={false} seedCount={seedCount} seedTasks={seedTasks} sessionId={RUNTIME} />
      </PaneVisibleContext.Provider>
    </I18nProvider>
  )
}

beforeAll(() => {
  // jsdom has no Web Animations API; the roster's enter animation would otherwise throw.
  Element.prototype.animate ??= (() => ({ cancel: () => {}, finished: Promise.resolve() })) as never
})

beforeEach(() => {
  openDelegatePanel.mockReset()
  openNativePanel.mockReset()
  $subagentsBySession.set({})
  $sessionWorktreesBySession.set({})
  upsertSubagent(RUNTIME, {
    child_session_id: 'stored-child',
    goal: 'Stored terminal',
    status: 'completed',
    subagent_id: 'stored-child'
  })
  setSubagentDestination('both')
})

afterEach(() => {
  cleanup()
  $subagentsBySession.set({})
  $sessionWorktreesBySession.set({})
  setSubagentDestination('card')
})

describe('SubagentSection partial hydration', () => {
  it('shows result-only children alongside native history in Card mode and opens their actual transcript', () => {
    setSubagentDestination('card')
    const rows = delegateRowsFromCall(
      { tasks: [{ goal: 'Result-only child' }] },
      { results: [{ child_session_id: 'actual-child-session', status: 'ok', summary: 'Final result' }] },
      'call-result-only'
    )
    render(
      <I18nProvider configClient={null} initialLocale="en">
        <PaneVisibleContext.Provider value={false}>
          <SubagentSection defaultCollapsed={false} delegateRows={rows} sessionId={RUNTIME} storedSessionId="parent" />
        </PaneVisibleContext.Provider>
      </I18nProvider>
    )

    expect(screen.getByRole('button', { name: /2 Subagents/ })).toBeTruthy()
    expect(screen.getByText('Stored terminal')).toBeTruthy()
    expect(screen.getByText('Final result')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Result-only child' }))
    expect(openNativePanel).toHaveBeenCalledWith(
      expect.objectContaining({
        childSessionId: 'actual-child-session',
        owner: { runtimeId: RUNTIME, storedSessionId: 'parent' }
      })
    )
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('does not count durable placeholders above the rows that are actually renderable', () => {
    renderSection(2, [
      { goal: 'Roster task one', id: 's1', startedAt: 1_000, status: 'running' },
      { goal: 'Roster task two', id: 's2', startedAt: 1_001, status: 'running' }
    ])

    expect(screen.getByRole('button', { name: /1 Subagent/ })).toBeTruthy()
    expect(screen.getByText('Stored terminal')).toBeTruthy()
    expect(screen.queryByText('Roster task one')).toBeNull()
    expect(screen.queryByText('Roster task two')).toBeNull()
  })
  it('merges a same-id identified seed into the terminal row and opens its panel', () => {
    $subagentsBySession.set({})
    upsertSubagent(RUNTIME, {
      goal: 'Stored terminal',
      status: 'completed',
      subagent_id: 'stored-child'
    })
    renderSection(1, [
      {
        goal: 'Stored terminal',
        id: 'stored-child',
        sessionId: 'hydrated-child',
        model: 'resolved-model',
        provider: 'provider-b',
        reasoningEffort: 'high',
        routeAuthoritative: true,
        startedAt: 1_000,
        status: 'running'
      }
    ])

    expect(screen.getByRole('button', { name: /1 Subagent/ })).toBeTruthy()
    const open = screen.getByRole('button', { name: 'Open side panel' }) as HTMLButtonElement
    expect(open.disabled).toBe(false)
    fireEvent.click(open)
    expect(openNativePanel).toHaveBeenCalledWith(
      expect.objectContaining({
        childSessionId: 'hydrated-child',
        model: 'resolved-model',
        provider: 'provider-b',
        reasoningEffort: 'high',
        routeAuthoritative: true,
        routeFinal: true
      })
    )
  })

  it('keeps an identified durable seed available beside an existing terminal row', () => {
    renderSection(1, [
      {
        goal: 'Hydrated live child',
        id: 'live-seed',
        sessionId: 'child-live-seed',
        startedAt: 1_000,
        status: 'running'
      }
    ])

    expect(screen.getByRole('button', { name: /2 Subagents/ })).toBeTruthy()
    expect(screen.getByText('Hydrated live child')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open side panel' }))
    expect(openDelegatePanel).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: expect.arrayContaining([
          expect.objectContaining({ goal: 'Hydrated live child', sessionId: 'child-live-seed' }),
          expect.objectContaining({ goal: 'Stored terminal', sessionId: 'stored-child' })
        ])
      })
    )
  })
})
