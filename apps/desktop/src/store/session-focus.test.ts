// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import { group, split } from '@/components/pane-shell/tree/model'
import {
  $hiddenTreePanes,
  $layoutTree,
  $narrowViewport,
  noteActiveTreeGroup
} from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { registry } from '@/contrib/registry'

import { $visibleChatPaneIds } from './session-focus'

const twoChats = () =>
  split('row', [
    group(['workspace'], { active: 'workspace', id: 'grp-a' }),
    group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' })
  ])

afterEach(() => {
  noteActiveTreeGroup(null)
  $layoutTree.set(null)
  $hiddenTreePanes.set(new Set())
  $routeCollapsedPanes.set(new Set())
  $narrowViewport.set(false)
})

// The count is the renderer's answer, so it goes through `resolveDisplayedGroupPanes` with the
// renderer's inputs — not a copy that only filters hidden/route-collapsed panes.
describe('visible chat panes are the panes the renderer PAINTS', () => {
  it('counts the chat a stale unregistered tool tab in front of it exposes', () => {
    // A plugin pane left in a persisted tree after its contribution went away: the strip does not
    // paint it, so the zone paints the chat behind it — this zone still holds a chat on screen.
    $layoutTree.set(
      split('row', [
        group(['workspace', 'plugin:gone'], { active: 'plugin:gone', id: 'grp-a' }),
        group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' })
      ])
    )

    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:sess-2'])
  })

  it('counts the chat a narrow-collapsed collapsible tab in front of it exposes', () => {
    registry.register({
      area: 'panes',
      data: { collapsible: true, placement: 'right' },
      id: 'files',
      render: () => null,
      title: 'Files'
    })
    // Files dragged into the chat's strip and fronted; in a narrow window a collapsible pane leaves
    // the grid for an overlay, so the zone paints the chat again.
    $layoutTree.set(
      split('row', [
        group(['workspace', 'files'], { active: 'files', id: 'grp-a' }),
        group(['session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-b' })
      ])
    )

    expect($visibleChatPaneIds.get()).toEqual(['session-tile:sess-2'])
    $narrowViewport.set(true)
    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:sess-2'])
  })

  it('does not count a chat the renderer paints behind a REGISTERED tool tab', () => {
    // The realistic shape of the reviewer's stacked case: `files` is a registered pane, so the strip
    // paints it and the chat behind it is not on screen. (Only an UNREGISTERED front pane — the case
    // above — exposes the chat.)
    registry.register({
      area: 'panes',
      data: { collapsible: true, placement: 'right' },
      id: 'files',
      render: () => null,
      title: 'Files'
    })
    $layoutTree.set(
      split('row', [
        group(['workspace'], { active: 'workspace', id: 'grp-a' }),
        group(['files', 'session-tile:sess-2'], { active: 'files', id: 'grp-b' })
      ])
    )

    expect($visibleChatPaneIds.get()).toEqual(['workspace'])
  })

  it('counts a zone once, by the chat it paints, however many chat tabs it stacks', () => {
    $layoutTree.set(group(['session-tile:sess-1', 'session-tile:sess-2'], { active: 'session-tile:sess-2', id: 'grp-a' }))

    expect($visibleChatPaneIds.get()).toEqual(['session-tile:sess-2'])
  })

  it('keeps the split chat counted when it only takes focus', () => {
    $layoutTree.set(twoChats())
    noteActiveTreeGroup('grp-b')

    expect($visibleChatPaneIds.get()).toEqual(['workspace', 'session-tile:sess-2'])
  })
})
