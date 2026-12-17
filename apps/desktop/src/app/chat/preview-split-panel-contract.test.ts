// @vitest-environment jsdom
// Contracts for the side panel a split layout shares between the chats on screen: it can be
// closed and stays closed across focus moves, comes back when it should, and a page closed
// through "Show Browser" stays closed until it is opened again.
// Each scenario uses distinct chat ids so the module-level hide records of one test cannot colour
// the next (the map has no reset hook).
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

vi.mock('./right-rail/preview', () => ({ PreviewTilePane: () => null }))
vi.mock('./right-rail/preview-console-store', () => ({ forgetPreviewConsole: () => undefined }))

import '@/store/session-states'

import { adoptDraftToolPanel } from '@/app/redesign/chat-tool-panel'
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
import { selectRightRailTab } from '@/store/layout'
import { $previewTabs, $visiblePreviewTabs, openPreview, toggleBrowserTab } from '@/store/preview'
import { adoptDraftPreviewTabs } from '@/store/preview'
import { $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId, $visibleChatSessionIds } from '@/store/session-focus'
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

/** Reset every store a scenario touches. The hide record map is module state and is NOT reset here:
 *  scenarios use distinct chat ids instead. */
function reset() {
  $previewTabs.set([])
  $hiddenTreePanes.set(new Set())
  $routeCollapsedPanes.set(new Set())
  $dismissedPanes.set(new Set())
  $layoutTree.set(null)
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([])
  $shellChoice.set(null)
  // The rail selection is a persisted atom; a stale id from the previous scenario would rehome
  // inside the next one.
  selectRightRailTab(null)
}

function panelWithChats(chatPaneGroups: { groupId: string; panes: string[] }[], panelPane: string) {
  $shellChoice.set(true)
  declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  $layoutTree.set(
    split('row', [
      group(['sessions'], { id: 'grp-sessions' }),
      split(
        'row',
        chatPaneGroups.map(chat => group(chat.panes, { active: chat.panes[0]!, id: chat.groupId }))
      ),
      group(['portal-overview', panelPane], { active: panelPane, id: 'grp-panel' })
    ])
  )
}

function openInSplit(target: Parameters<typeof openPreview>[0]) {
  openPreview(target)

  const pane = `preview-tile:${$previewTabs.get()[0]!.id}`

  return pane
}

// ---------------------------------------------------------------------------------------------------
// The earlier fix's invariant, in a split: the side must not vanish because focus moved.
// ---------------------------------------------------------------------------------------------------
it('keeps the side shown when focus moves beside it in a split (the earlier fix)', () => {
  $selectedStoredSessionId.set('chat-a0')
  $sessionTiles.set([{ storedSessionId: 'chat-b0' }])
  const pane = openInSplit(fileTarget('/work/a0.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b0'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-a')

  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b0')
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  noteActiveTreeGroup('grp-a')
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

// ---------------------------------------------------------------------------------------------------
// three chats side by side.
// ---------------------------------------------------------------------------------------------------
it('keeps the side closed across two focus moves in a three-chat split, and Show restores it', () => {
  $selectedStoredSessionId.set('chat-a1')
  $sessionTiles.set([{ storedSessionId: 'chat-b1' }, { storedSessionId: 'chat-c1' }])
  const pane = openInSplit(fileTarget('/work/a1.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b1'] },
      { groupId: 'grp-c', panes: ['session-tile:chat-c1'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-a')

  expect($visibleChatSessionIds.get()).toEqual(['chat-a1', 'chat-b1', 'chat-c1'])
  expect(isPaneVisible(pane)).toBe(true)
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(false)

  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b1')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  noteActiveTreeGroup('grp-c')
  expect($focusedStoredSessionId.get()).toBe('chat-c1')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  // Show from the third chat brings the panel back.
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

// ---------------------------------------------------------------------------------------------------
// the chat that hid the panel leaves the split.
// ---------------------------------------------------------------------------------------------------
it('brings the side back once the chat that hid it leaves a two-chat split', () => {
  $selectedStoredSessionId.set('chat-a2')
  $sessionTiles.set([{ storedSessionId: 'chat-b2' }])
  const pane = openInSplit(fileTarget('/work/a2.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b2'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-b')

  expect($visibleChatSessionIds.get()).toEqual(['chat-a2', 'chat-b2'])
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  // The chat that hid it closes: chat-a2 is alone on screen and never hid anything.
  $sessionTiles.set([])

  expect($visibleChatSessionIds.get()).toEqual(['chat-a2'])
  expect($focusedStoredSessionId.get()).toBe('chat-a2')
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

it('brings the side back once the chat that hid it leaves a three-chat split', () => {
  $selectedStoredSessionId.set('chat-a2b')
  $sessionTiles.set([{ storedSessionId: 'chat-b2b' }, { storedSessionId: 'chat-c2b' }])
  const pane = openInSplit(fileTarget('/work/a2b.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b2b'] },
      { groupId: 'grp-c', panes: ['session-tile:chat-c2b'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-b')

  expect(toggleDeveloperToolPanel()).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  $sessionTiles.set([{ storedSessionId: 'chat-c2b' }])

  expect($visibleChatSessionIds.get()).toEqual(['chat-a2b', 'chat-c2b'])
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

// ---------------------------------------------------------------------------------------------------
// the draft's first send moves the record off the null key.
// ---------------------------------------------------------------------------------------------------
it('keeps the side closed when the draft on screen becomes a stored session', () => {
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([{ storedSessionId: 'chat-b3' }])
  const pane = openInSplit(fileTarget('/work/draft3.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b3'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-a')

  expect($focusedStoredSessionId.get()).toBe(null)
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  // The created chat's first send, in the app's order (publish-created-view): the draft's tabs and
  // tool panel adopt the stored id BEFORE the selection names it.
  adoptDraftPreviewTabs('chat-d3')
  adoptDraftToolPanel('chat-d3')
  $selectedStoredSessionId.set('chat-d3')

  expect($focusedStoredSessionId.get()).toBe('chat-d3')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  // And it stays closed for the chat beside it too.
  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b3')
  expect($developerToolShown.get()).toBe(false)
  expect(isPaneVisible(pane)).toBe(false)

  reset()
})

// ---------------------------------------------------------------------------------------------------
// a dismissed Browser page and the explicit opens that must bring it back.
// ---------------------------------------------------------------------------------------------------
it('brings a dismissed Browser back through "Show Browser", and leaves it closed otherwise', () => {
  $selectedStoredSessionId.set('chat-a5')
  $sessionTiles.set([{ storedSessionId: 'chat-b5' }])
  const pane = openInSplit(urlTarget('http://localhost:5174/a5'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b5'] }
    ],
    pane
  )
  noteActiveTreeGroup('grp-a')

  expect(isPaneVisible(pane)).toBe(true)
  toggleBrowserTab()
  expect($dismissedPanes.get().has(pane)).toBe(true)
  expect(isPaneVisible(pane)).toBe(false)

  // A passive re-select must not un-dismiss it...
  noteActiveTreeGroup('grp-b')
  expect(isPaneVisible(pane)).toBe(false)
  noteActiveTreeGroup('grp-a')
  expect(isPaneVisible(pane)).toBe(false)

  // ...and "Show Browser" must.
  toggleBrowserTab()
  expect($dismissedPanes.get().has(pane)).toBe(false)
  expect(isPaneVisible(pane)).toBe(true)

  reset()
})

// ---------------------------------------------------------------------------------------------------
// which record Show picks, and what it does to the others.
// ---------------------------------------------------------------------------------------------------
it('restores the page the chat beside hid, and the record does not outlive the Show', () => {
  $selectedStoredSessionId.set('chat-a6')
  $sessionTiles.set([{ storedSessionId: 'chat-b6' }])
  const paneA = openInSplit(fileTarget('/work/a6.html'))
  const paneB = `preview-tile:${$previewTabs.get().at(-1)!.id}`

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b6'] }
    ],
    paneA
  )
  noteActiveTreeGroup('grp-a')

  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(false)

  // The neighbour focuses and presses Show: the page the other chat hid comes back, in front.
  noteActiveTreeGroup('grp-b')
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(paneA)).toBe(true)

  // A second Hide/Show round in the neighbour still restores the same page: the record was cleared
  // by the Show above (a stale record would have restored nothing).
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(false)
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(paneA)).toBe(true)
  expect(paneB).toBeTruthy()

  reset()
})

// ---------------------------------------------------------------------------------------------------
// a passive re-select that SHOULD reveal, while another on-screen chat holds a hide record.
// ---------------------------------------------------------------------------------------------------
it('still fronts a page a neighbour opens while the panel is hidden for another chat', () => {
  $selectedStoredSessionId.set('chat-a7')
  $sessionTiles.set([{ storedSessionId: 'chat-b7' }])
  const paneA = openInSplit(fileTarget('/work/a7.html'))

  panelWithChats(
    [
      { groupId: 'grp-a', panes: ['workspace'] },
      { groupId: 'grp-b', panes: ['session-tile:chat-b7'] }
    ],
    paneA
  )
  noteActiveTreeGroup('grp-a')
  expect(toggleDeveloperToolPanel()).toBe(true)
  expect($developerToolShown.get()).toBe(false)

  // An agent turn in the neighbour opens a file there: an explicit open, which must show the panel.
  noteActiveTreeGroup('grp-b')
  openPreview(fileTarget('/work/b7.html'), 'chat-b7')
  const paneB = `preview-tile:${$previewTabs.get().find(tab => tab.target.url === 'file:///work/b7.html')!.id}`

  expect($visiblePreviewTabs.get().some(tab => `preview-tile:${tab.id}` === paneB)).toBe(true)
  expect($developerToolShown.get()).toBe(true)
  expect(isPaneVisible(paneB)).toBe(true)

  reset()
})
