// @vitest-environment jsdom
// The classic shell has no explicit open request for a preview page: a page is brought back by
// the re-select that follows an explicit open. "Show Browser" must therefore be able to reopen
// the very page it closed a moment before.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

vi.mock('./right-rail/preview', () => ({ PreviewTilePane: () => null }))
vi.mock('./right-rail/preview-console-store', () => ({ forgetPreviewConsole: () => undefined }))

import '@/store/session-states'

import { group, split } from '@/components/pane-shell/tree/model'
import {
  $dismissedPanes,
  $hiddenTreePanes,
  $layoutTree,
  isPaneVisible,
  watchContributedPanes
} from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { registry } from '@/contrib/registry'
import { selectRightRailTab } from '@/store/layout'
import { $previewTabs, openPreview, toggleBrowserTab } from '@/store/preview'
import { $selectedStoredSessionId } from '@/store/session'
import { $sessionTiles } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'

import { paneMirror } from './pane-mirror'
import { watchPreviewTiles } from './preview-tile'

const urlTarget = (source: string) => ({ kind: 'url' as const, label: 'Browser', source, url: source })

const stops: (() => void)[] = []

beforeAll(() => {
  for (const [id, data] of [
    ['workspace', { placement: 'main', uncloseable: true }],
    ['sessions', { placement: 'left', collapsible: true }],
    ['portal-overview', { placement: 'right', collapsible: true }]
  ] as const) {
    stops.push(registry.register({ area: 'panes', data: { ...data }, id, render: () => null, title: id }))
  }

  watchContributedPanes()
  paneMirror({
    source: $sessionTiles,
    key: tile => tile.storedSessionId,
    prefix: 'session-tile',
    title: id => id,
    minWidth: '22vw',
    dir: () => 'center',
    anchor: () => 'workspace',
    render: () => null,
    close: () => undefined
  })()
  watchPreviewTiles()
})

afterAll(() => {
  stops.forEach(stop => stop())
})

/** Reset every store the scenario touches. */
function reset() {
  $previewTabs.set([])
  $hiddenTreePanes.set(new Set())
  $routeCollapsedPanes.set(new Set())
  $dismissedPanes.set(new Set())
  $layoutTree.set(null)
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([])
  $shellChoice.set(null)
  // The rail selection is a persisted atom; a stale id would rehome inside the next scenario.
  selectRightRailTab(null)
}

it('lets classic restore a Browser its own Show Browser dismissed', () => {
  $shellChoice.set(false)
  $layoutTree.set(
    split('row', [group(['sessions']), group(['workspace'], { id: 'main', active: 'workspace' }), group(['portal-overview'])])
  )
  $selectedStoredSessionId.set('chat-c1')
  openPreview(urlTarget('http://localhost:5174/c1'))

  const pane = `preview-tile:${$previewTabs.get()[0]!.id}`

  expect(isPaneVisible(pane)).toBe(true)

  // "Show Browser" with the page on screen folds it away, keeping the tab.
  toggleBrowserTab()
  expect($dismissedPanes.get().has(pane)).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  // Pressing it again is the explicit open that must bring the page back. The classic shell has
  // no open request of its own, so this rides the passive re-select.
  toggleBrowserTab()
  expect($dismissedPanes.get().has(pane)).toBe(false)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})
