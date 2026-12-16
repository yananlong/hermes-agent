// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import { group, type LayoutNode, split } from '@/components/pane-shell/tree/model'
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

  // The layouts a window actually grows: nested splits, a minimized chat, a chat hidden by chrome
  // or by its route, and a chat stacked behind a tool. The chats counted are the ones the strip
  // PAINTS, in tree order — which is why the stale-tool row lists the chat the dead pane exposes.
  it('counts the chats the renderer paints across nested, stacked and hidden layouts', () => {
    // The panes the real app registers at boot (src/app/contrib/controller.tsx): a layout naming
    // one of them while its contribution is gone is not a window the app can draw.
    registry.register({
      area: 'panes',
      data: { placement: 'main', uncloseable: true },
      id: 'workspace',
      render: () => null,
      title: 'workspace'
    })
    registry.register({
      area: 'panes',
      data: { collapsible: true, placement: 'right' },
      id: 'files',
      render: () => null,
      title: 'files'
    })
    registry.register({
      area: 'panes',
      data: { placement: 'bottom' },
      id: 'terminal',
      render: () => null,
      title: 'terminal'
    })

    const cases: [string, LayoutNode, string[], string[], string[]][] = [
      ['one chat', group(['workspace'], { active: 'workspace', id: 'grp-a' }), [], [], ['workspace']],
      ['row split', twoChats(), [], [], ['workspace', 'session-tile:sess-2']],
      [
        'nested column',
        split('row', [
          split('column', [
            group(['workspace'], { active: 'workspace', id: 'x' }),
            group(['session-tile:b'], { active: 'session-tile:b', id: 'y' })
          ]),
          group(['terminal'], { id: 'z' })
        ]),
        [],
        [],
        ['workspace', 'session-tile:b']
      ],
      [
        'minimized chat',
        split('row', [
          group(['workspace'], { active: 'workspace', id: 'x' }),
          group(['session-tile:b'], { active: 'session-tile:b', id: 'y', minimized: true })
        ]),
        [],
        [],
        ['workspace']
      ],
      ['hidden chat', twoChats(), ['session-tile:sess-2'], [], ['workspace']],
      ['route-collapsed chat', twoChats(), [], ['session-tile:sess-2'], ['workspace']],
      // A REGISTERED tool in front is painted, so the chat behind it is not on screen.
      [
        'stacked chat behind a tool',
        split('row', [
          group(['workspace'], { id: 'x' }),
          group(['files', 'session-tile:b'], { active: 'files', id: 'y' })
        ]),
        [],
        [],
        ['workspace']
      ],
      // A persisted zone can still name a pane whose contribution is gone (a plugin pane left over
      // from another profile's tree). The strip cannot paint it, so the zone paints the chat behind
      // it — THIS is the one move off the old counter, which trusted the recorded front tab.
      [
        'stacked chat behind a stale tool',
        split('row', [
          group(['workspace'], { id: 'x' }),
          group(['plugin:gone', 'session-tile:b'], { active: 'plugin:gone', id: 'y' })
        ]),
        [],
        [],
        ['workspace', 'session-tile:b']
      ],
      [
        'three chats',
        split('row', [
          group(['workspace'], { id: 'x' }),
          group(['session-tile:a'], { id: 'y' }),
          group(['session-tile:b'], { id: 'z' })
        ]),
        [],
        [],
        ['workspace', 'session-tile:a', 'session-tile:b']
      ],
      [
        'only a tile',
        split('row', [group(['session-tile:a'], { id: 'y' }), group(['files'], { id: 'z' })]),
        [],
        [],
        ['session-tile:a']
      ]
    ]

    for (const [name, tree, hidden, collapsed, chats] of cases) {
      $layoutTree.set(tree)
      $hiddenTreePanes.set(new Set(hidden))
      $routeCollapsedPanes.set(new Set(collapsed))

      expect({ chats: $visibleChatPaneIds.get(), name }).toEqual({ chats, name })
    }
  })
})
