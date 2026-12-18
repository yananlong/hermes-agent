// @vitest-environment jsdom
// Own file: the preview mirror and its listeners outlive the test (a store listener has no unbind).
// A SPLIT shares ONE side panel: a Hide (or a dismissed page) must survive the chat beside it taking
// focus — and Show, pressed there, must bring back what Hide closed.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

vi.mock('./right-rail/preview', () => ({ PreviewTilePane: () => null }))
vi.mock('./right-rail/preview-console-store', () => ({ forgetPreviewConsole: () => undefined }))

import '@/store/session-states'

import { $developerToolShown, toggleDeveloperToolPanel } from '@/app/redesign/developer-tool-panel'
import { group, split } from '@/components/pane-shell/tree/model'
import {
  $dismissedPanes,
  $hiddenTreePanes,
  $layoutTree,
  declareDefaultTree,
  isPaneVisible,
  noteActiveTreeGroup,
  watchContributedPanes
} from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { registry } from '@/contrib/registry'
import { $previewTabs, openPreview, toggleBrowserTab } from '@/store/preview'
import { $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $sessionTiles } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'

import { paneMirror } from './pane-mirror'
import { watchPreviewTiles } from './preview-tile'

const fileTarget = (source: string) => ({
  kind: 'file' as const,
  label: source,
  path: source,
  previewKind: 'html' as const,
  source,
  url: `file://${source}`
})

const urlTarget = (source: string) => ({ kind: 'url' as const, label: 'Browser', source, url: source })

const stops: (() => void)[] = []

beforeAll(() => {
  for (const [id, data] of [
    ['workspace', { placement: 'main', uncloseable: true }],
    ['sessions', { placement: 'left', collapsible: true }],
    ['portal-overview', { placement: 'right', collapsible: true }],
    ['files', { placement: 'right', collapsible: true }]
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

/** The window's tree: a sessions rail, two chats side by side, and the side panel as its own column
 *  holding the chat's page. */
function splitWithPage(pane: string) {
  $shellChoice.set(true)
  declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  $sessionTiles.set([{ storedSessionId: 'chat-b' }])
  $layoutTree.set(
    split('row', [
      group(['sessions'], { id: 'grp-sessions' }),
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['session-tile:chat-b'], { active: 'session-tile:chat-b', id: 'grp-b' })
      ]),
      group(['portal-overview', pane], { active: pane, id: 'grp-panel' })
    ])
  )
}

function reset() {
  $previewTabs.set([])
  $hiddenTreePanes.set(new Set())
  $routeCollapsedPanes.set(new Set())
  $dismissedPanes.set(new Set())
  $layoutTree.set(null)
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([])
  $shellChoice.set(null)
}

/** Opens a page in chat A and lays the split out around it. */
function openInSplit(target: Parameters<typeof openPreview>[0]) {
  openPreview(target)

  const pane = `preview-tile:${$previewTabs.get()[0]!.id}`

  splitWithPage(pane)
  noteActiveTreeGroup('grp-a')

  return pane
}

it('keeps the side closed when the chat beside it takes focus', () => {
  $selectedStoredSessionId.set('chat-a')
  const pane = openInSplit(fileTarget('/work/a.html'))

  expect(isPaneVisible(pane)).toBe(true)
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  // The split chat beside it takes focus: the panel is the window's, and it stays closed.
  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  reset()
})

it('Show in the split chat beside restores the page Hide closed', () => {
  $selectedStoredSessionId.set('chat-a')
  const pane = openInSplit(fileTarget('/work/a.html'))

  expect(toggleDeveloperToolPanel()).toBe(true)
  noteActiveTreeGroup('grp-b')
  expect($developerToolShown.get()).toBe(false)

  // Show is the window's toggle: it brings back the page the other chat hid, in front.
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

it('keeps the side closed when a draft in the main pane gives the split chat focus', () => {
  $selectedStoredSessionId.set(null)
  const pane = openInSplit(fileTarget('/work/draft.html'))

  expect(isPaneVisible(pane)).toBe(true)
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  reset()
})

it('keeps a Browser the chat toggle dismissed closed when the chat beside it takes focus', () => {
  $selectedStoredSessionId.set('chat-a')
  const pane = openInSplit(urlTarget('http://localhost:5174/a'))

  expect(isPaneVisible(pane)).toBe(true)
  // "Show Browser" in the chat bar, pressed to hide it.
  toggleBrowserTab()
  expect($dismissedPanes.get().has(pane)).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b')
  expect(isPaneVisible(pane)).toBe(false)

  reset()
})
