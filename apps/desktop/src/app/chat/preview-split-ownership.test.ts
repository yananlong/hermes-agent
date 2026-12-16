// @vitest-environment jsdom
// A split chat owns its own preview tabs: what a user can and cannot close from each chat.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./right-rail/preview', () => ({ PreviewTilePane: () => null }))
vi.mock('./right-rail/preview-console-store', () => ({ forgetPreviewConsole: () => undefined }))

import '@/store/session-states'

import { group, split } from '@/components/pane-shell/tree/model'
import {
  $dismissedPanes,
  $hiddenTreePanes,
  $layoutTree,
  declareDefaultTree,
  isPaneVisible,
  noteActiveTreeGroup,
  setTreePaneHidden
} from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { resetRememberedActivePanes } from '@/components/pane-shell/workspace-scope'
import { registry } from '@/contrib/registry'
import { LAYOUT_KEYS } from '@/lib/layout-persistence'
import { $rightRailActiveTabId, selectRightRailTab } from '@/store/layout'
import {
  $previewTabs,
  $visiblePreviewTabs,
  closePreviewForSource,
  openBrowserTab,
  openPreview,
  previewTabsFor,
  type PreviewTarget,
  toggleBrowserTab
} from '@/store/preview'
import { $selectedStoredSessionId } from '@/store/session'
import { $focusedStoredSessionId, $visibleChatPaneIds } from '@/store/session-focus'
import { $sessionTiles } from '@/store/session-states'
import { $portalShell, $shellChoice } from '@/store/shell-variant'

import { paneMirror } from './pane-mirror'
import { watchPreviewTiles } from './preview-tile'

function fileTarget(source: string): PreviewTarget {
  return { kind: 'file', label: source, path: source, previewKind: 'html', source, url: `file://${source}` }
}

function urlTarget(source: string): PreviewTarget {
  return { kind: 'url', label: source, source, url: source }
}

const twoChats = () =>
  split('row', [
    group(['workspace'], { active: 'workspace', id: 'grp-a' }),
    group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' })
  ])

const oneChat = () =>
  split('row', [group(['workspace'], { active: 'workspace', id: 'grp-a' }), group(['files'], { id: 'grp-tools' })])

/** Every pane the real app registers for a normal chat window (apps/desktop/src/app/contrib/controller.tsx). */
function registerRealPanes() {
  for (const [id, data] of [
    ['workspace', { placement: 'main', uncloseable: true }],
    ['sessions', { placement: 'left', collapsible: true }],
    ['portal-overview', { placement: 'right', collapsible: true }],
    ['terminal', { placement: 'bottom' }],
    ['files', { placement: 'right', collapsible: true }],
    ['review', { placement: 'right', collapsible: true }]
  ] as const) {
    registry.register({ area: 'panes', data: { ...data }, id, render: () => null, title: id })
  }
}

beforeAll(() => {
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

beforeEach(() => {
  registerRealPanes()
  // The renderer's remembered front tab is window-wide module state (tree-group.tsx passes one key
  // for every zone); a test that leaves one behind would front it in the next test's zone.
  resetRememberedActivePanes()
})

afterEach(() => {
  $previewTabs.set([])
  noteActiveTreeGroup(null)
  $hiddenTreePanes.set(new Set())
  $routeCollapsedPanes.set(new Set())
  $dismissedPanes.set(new Set())
  $layoutTree.set(null)
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([])
  selectRightRailTab(null)
  $shellChoice.set(null)
})

describe('a split chat keeps its own preview tabs', () => {
  it('a gesture in the focused chat never closes the other chat tab of the SAME file', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(fileTarget('/work/a.html'), 'sess-1')
    const aTab = previewTabsFor('sess-1')[0]!
    openPreview(fileTarget('/work/a.html'), 'sess-2')
    const bTab = previewTabsFor('sess-2')[0]!

    $layoutTree.set(twoChats())
    noteActiveTreeGroup('grp-b')
    expect($focusedStoredSessionId.get()).toBe('sess-2')

    // The focused chat fronts its own copy of that file, then closes "that file".
    selectRightRailTab(bTab.id)
    expect(closePreviewForSource('/work/a.html')).toBe(true)

    expect(previewTabsFor('sess-2')).toEqual([])
    expect(previewTabsFor('sess-1').map(tab => tab.id)).toEqual([aTab.id])
  })

  it('a gesture in one chat never closes a tab only the OTHER chat opened', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(fileTarget('/work/a.html'), 'sess-1')
    const tabId = previewTabsFor('sess-1')[0]!.id

    $layoutTree.set(twoChats())
    noteActiveTreeGroup('grp-b')

    expect(closePreviewForSource('/work/a.html')).toBe(false)
    expect(previewTabsFor('sess-1').map(tab => tab.id)).toEqual([tabId])
    // The shared panel still LISTS it while the other chat is on screen beside it.
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(tabId)
  })

  it('the Browser toggle in one chat never hides the Browser pane the other chat stands in', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(urlTarget('http://localhost:5174/a'), 'sess-1')
    const aTab = previewTabsFor('sess-1')[0]!
    const aPane = `preview-tile:${aTab.id}`

    $layoutTree.set(
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' }),
        group([aPane], { active: aPane, id: 'grp-panel' })
      ])
    )
    noteActiveTreeGroup('grp-b')
    expect(isPaneVisible(aPane)).toBe(true)

    toggleBrowserTab()

    expect($dismissedPanes.get().has(aPane)).toBe(false)
    expect(isPaneVisible(aPane)).toBe(true)
    // ...and the focused chat got its own Browser instead.
    expect(previewTabsFor('sess-2').map(tab => tab.target.kind)).toEqual(['url'])
  })

  // "Show Browser" is the FOCUSED chat's Browser, not whichever Browser the shared drawer happens
  // to list: the other chat's page is not this chat's page, so a chat with none of its own lands on
  // a blank one.
  it('Show Browser in a chat with none opens its own blank page, never the other chat page', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(urlTarget('http://localhost:5174/a'), 'sess-1')
    const aTab = previewTabsFor('sess-1')[0]!

    $layoutTree.set(twoChats())
    noteActiveTreeGroup('grp-b')
    expect($focusedStoredSessionId.get()).toBe('sess-2')
    // The drawer lists the other chat's Browser while both chats are on screen...
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(aTab.id)

    openBrowserTab()

    // ...and this chat still opens nothing but its own blank Browser.
    expect(previewTabsFor('sess-2').map(tab => tab.target.source)).toEqual(['about:blank'])
    expect(previewTabsFor('sess-1').map(tab => tab.id)).toEqual([aTab.id])
  })

  it('keeps the fronted tab of the focused chat listed when the other chat takes focus', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(fileTarget('/work/a.html'), 'sess-1')
    const aTab = previewTabsFor('sess-1')[0]!
    $layoutTree.set(twoChats())
    noteActiveTreeGroup('grp-a')
    selectRightRailTab(aTab.id)

    noteActiveTreeGroup('grp-b')
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(aTab.id)
    expect($rightRailActiveTabId.get()).toBe(aTab.id)
  })

  it('keeps the preview fronted when the tool tab in front of it is closed', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set('sess-1')
    openPreview(fileTarget('/work/a.html'), 'sess-1')
    const aTab = previewTabsFor('sess-1')[0]!
    const aPane = `preview-tile:${aTab.id}`

    // The chat's zone holds its preview tab behind Files, and Files is what shows.
    $layoutTree.set(
      split('row', [
        group(['workspace', aPane, 'files'], { active: 'files', id: 'grp-a' }),
        group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' })
      ])
    )
    noteActiveTreeGroup('grp-a')
    selectRightRailTab(aTab.id)

    // The Files toggle closes it; the zone fronts the tab behind it.
    setTreePaneHidden('files', true)

    // The zone fronts the tab behind the closed tool — this chat's own preview — and the drawer
    // keeps listing and fronting it.
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(aTab.id)
    expect($rightRailActiveTabId.get()).toBe(aTab.id)

    // ...and the same in the OTHER chat, with focus on this one.
    noteActiveTreeGroup('grp-b')
    $layoutTree.set(
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['session-tile:sess-2', aPane], { active: aPane, id: 'grp-b' })
      ])
    )
    expect($rightRailActiveTabId.get()).toBe(aTab.id)
    expect($visiblePreviewTabs.get().map(tab => tab.id)).toContain(aTab.id)
  })

  it('lists a fresh draft chat tabs while it is on screen in a split', () => {
    declareDefaultTree(oneChat())
    $selectedStoredSessionId.set(null)
    openPreview(fileTarget('/work/draft.html'))
    const tabId = previewTabsFor(null)[0]!.id

    $layoutTree.set(
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-main' }),
        group(['session-tile:sess-1'], { active: 'session-tile:sess-1', id: 'grp-split' })
      ])
    )
    noteActiveTreeGroup('grp-split')
    expect($focusedStoredSessionId.get()).toBe('sess-1')

    expect($visiblePreviewTabs.get().map(tab => tab.id)).toEqual([tabId])
  })
})

describe('the visible chat-pane count in layouts the real app makes', () => {
  it('counts the chats on screen, with the panes the app really registers', () => {
    declareDefaultTree(oneChat())
    expect($visibleChatPaneIds.get()).toEqual(['workspace'])

    $layoutTree.set(twoChats())
    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:sess-2'])

    // A chat stacked behind a tool tab is NOT on screen.
    $layoutTree.set(
      split('row', [group(['workspace'], { id: 'x' }), group(['files', 'session-tile:b'], { active: 'files', id: 'y' })])
    )
    expect($visibleChatPaneIds.get()).toEqual(['workspace'])

    // Hiding that tool exposes the chat behind it: it IS on screen now.
    setTreePaneHidden('files', true)
    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:b'])

    // A minimized zone paints nothing.
    $hiddenTreePanes.set(new Set())
    $layoutTree.set(
      split('row', [group(['workspace'], { id: 'x' }), group(['session-tile:b'], { id: 'y', minimized: true })])
    )
    expect($visibleChatPaneIds.get()).toEqual(['workspace'])
  })

  it('does not take an unregistered leftover pane for a chat zone front tab', () => {
    declareDefaultTree(oneChat())
    // A tree restored from another profile still names a pane this session never registered.
    $layoutTree.set(
      split('row', [
        group(['workspace'], { id: 'x' }),
        group(['plugin-workspace:other-profile', 'session-tile:b'], {
          active: 'plugin-workspace:other-profile',
          id: 'y'
        })
      ])
    )
    // The strip cannot paint the stale pane, so the renderer fronts the chat behind it.
    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:b'])
  })
})

describe('a subagent tab is not restored as an empty entry', () => {
  const PORTAL_TREE_KEY = `${LAYOUT_KEYS.tree}.portal`

  it('persists every tab but the transient one', async () => {
    const { openPluginWorkspace } = await import('@/sdk/open-workspace')
    $shellChoice.set(true)
    expect($portalShell.get()).toBe(true)
    declareDefaultTree(oneChat())

    openPluginWorkspace('normal-feature', { render: () => null, title: 'Normal feature' })
    openPluginWorkspace('hermes:subagent:native:child-1', {
      render: () => null,
      title: 'Subagent',
      transient: true
    })

    const stored = localStorage.getItem(PORTAL_TREE_KEY) ?? ''
    expect(stored).toContain('plugin-workspace:normal-feature')
    expect(stored).not.toContain('plugin-workspace:hermes:subagent:native:child-1')
  })

  it('drops a transient pane that was alone in its own zone, leaving no empty column', async () => {
    const { openPluginWorkspace } = await import('@/sdk/open-workspace')
    const { normalize } = await import('@/components/pane-shell/tree/model')
    $shellChoice.set(true)
    declareDefaultTree(oneChat())
    openPluginWorkspace('hermes:subagent:native:child-1', {
      render: () => null,
      title: 'Subagent',
      transient: true
    })
    // The subagent tab dragged out into a zone of its own.
    $layoutTree.set(
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['plugin-workspace:hermes:subagent:native:child-1'], {
          active: 'plugin-workspace:hermes:subagent:native:child-1',
          id: 'grp-sub'
        })
      ])
    )

    const stored = localStorage.getItem(PORTAL_TREE_KEY) ?? ''
    expect(stored).not.toContain('hermes:subagent:native:child-1')
    const reloaded = normalize(JSON.parse(stored) as never)
    expect(JSON.stringify(reloaded)).not.toContain('"panes":[]')
    expect(JSON.stringify(reloaded)).toContain('workspace')
  })

  it('re-loads the saved layout without the empty entry, keeping the other tab', async () => {
    const { openPluginWorkspace } = await import('@/sdk/open-workspace')
    $shellChoice.set(true)
    declareDefaultTree(oneChat())
    openPluginWorkspace('other-feature', { render: () => null, title: 'Other' })
    openPluginWorkspace('hermes:subagent:codex:thread-1', { render: () => null, title: 'Codex', transient: true })

    const stored = localStorage.getItem(PORTAL_TREE_KEY) ?? ''
    expect(stored).not.toBe('')
    expect(stored).toContain('plugin-workspace:other-feature')
    expect(stored).not.toContain('plugin-workspace:hermes:subagent:codex:thread-1')
  })
})
