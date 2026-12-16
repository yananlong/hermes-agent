// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

vi.mock('./right-rail/preview', () => ({ PreviewTilePane: () => null }))
vi.mock('./right-rail/preview-console-store', () => ({ forgetPreviewConsole: () => undefined }))

import '@/store/session-states'

import { allPaneIds, findGroupOfPane, group, split } from '@/components/pane-shell/tree/model'
import {
  $layoutTree,
  activateTreePane,
  declareDefaultTree,
  noteActiveTreeGroup,
  revealTreePane,
  watchContributedPanes
} from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { $previewTabs, $visiblePreviewTabs, openPreview } from '@/store/preview'
import { $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $sessionTiles } from '@/store/session-states'

import { paneMirror } from './pane-mirror'
import { watchPreviewTiles } from './preview-tile'

beforeAll(() => {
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

afterEach(() => {
  noteActiveTreeGroup(null)
  $previewTabs.set([])
  $sessionTiles.set([])
  $layoutTree.set(null)
  $selectedStoredSessionId.set(null)
})

it('keeps a chat preview pane in the side panel while the split chat beside it has focus', () => {
  registry.register({
    area: 'panes',
    data: { placement: 'main', uncloseable: true },
    id: 'workspace',
    render: () => null,
    title: 'workspace'
  })
  declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  $selectedStoredSessionId.set('chat-a')
  $sessionTiles.set([{ storedSessionId: 'chat-b' }])

  openPreview({
    kind: 'file',
    label: 'a.html',
    path: '/work/a.html',
    previewKind: 'html',
    source: '/work/a.html',
    url: 'file:///work/a.html'
  })
  const tabId = $previewTabs.get()[0]!.id
  const previewPane = `preview-tile:${tabId}`
  expect(allPaneIds($layoutTree.get()!)).toContain(previewPane)

  // Two chats side by side, and the side panel as its own column holding the preview tab, as the
  // window's tree has them. The split chat then takes focus.
  $layoutTree.set(
    split('row', [
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['session-tile:chat-b'], { active: 'session-tile:chat-b', id: 'grp-b' })
      ]),
      group([previewPane], { active: previewPane, id: 'grp-panel' })
    ])
  )
  noteActiveTreeGroup('grp-a')
  expect(allPaneIds($layoutTree.get()!)).toContain(previewPane)

  noteActiveTreeGroup('grp-b')
  expect($focusedStoredSessionId.get()).toBe('chat-b')
  // The preview the chat beside it opened is still a pane of the side panel.
  expect(allPaneIds($layoutTree.get()!)).toContain(previewPane)
  expect($visiblePreviewTabs.get().map(tab => tab.id)).toEqual([tabId])

  noteActiveTreeGroup('grp-a')
  expect(allPaneIds($layoutTree.get()!)).toContain(previewPane)
})

it('keeps chat ownership when a session-owned preview settles in the side panel', () => {
  registry.register({
    area: 'panes',
    data: { placement: 'main', uncloseable: true },
    id: 'workspace',
    render: () => null,
    title: 'workspace'
  })
  declareDefaultTree(group(['workspace'], { active: 'workspace', id: 'main' }))
  $selectedStoredSessionId.set('primary')
  $sessionTiles.set([{ storedSessionId: 'tile-a' }, { storedSessionId: 'tile-b' }])

  let focusChanges = 0

  const stop = $focusedStoredSessionId.listen(() => {
    if (++focusChanges > 20) {
      throw new Error('Session/preview focus did not settle')
    }
  })

  try {
    revealTreePane('session-tile:tile-a')
    noteActiveTreeGroup('main')
    openPreview({ kind: 'url', label: 'Browser', source: 'about:blank', url: 'about:blank' })
    const tabId = $previewTabs.get()[0]!.id
    $layoutTree.set(
      group(['workspace', 'session-tile:tile-a', 'session-tile:tile-b', `preview-tile:${tabId}`], {
        active: 'session-tile:tile-a',
        id: 'main'
      })
    )
    openPreview({ kind: 'url', label: 'Browser', source: 'about:blank', url: 'about:blank' })
    expect($focusedStoredSessionId.get()).toBe('tile-a')
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(tabId)

    const tree = $layoutTree.get()!
    const previewPane = `preview-tile:${tabId}`
    const previewGroup = findGroupOfPane(tree, previewPane)!
    const chatGroup = findGroupOfPane(tree, 'workspace')!

    // HADESK-409 hosts every wide-redesign page in the side panel, so the page
    // no longer lives in the chat's own group. What must not change with the
    // move is ownership: the chat group stays on the tile the open came from,
    // and the gathered page is fronted where it landed.
    expect(previewGroup.id).not.toBe(chatGroup.id)
    expect(previewGroup.panes).not.toContain('workspace')
    expect(previewGroup.active).toBe(previewPane)
    expect(chatGroup.active).toBe('session-tile:tile-a')

    for (let index = 0; index < 3; index++) {
      activateTreePane('main', 'session-tile:tile-b')
      expect($focusedStoredSessionId.get()).toBe('tile-b')
      expect($visiblePreviewTabs.get()).toEqual([])
      activateTreePane('main', 'session-tile:tile-a')
      expect($focusedStoredSessionId.get()).toBe('tile-a')
      expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(tabId)
    }
  } finally {
    stop()
  }
})
