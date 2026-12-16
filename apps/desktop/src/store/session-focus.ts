import { atom, computed } from 'nanostores'

import { findGroup, findGroupOfPane, type LayoutNode } from '@/components/pane-shell/tree/model'
import { $activeTreeGroup, $hiddenTreePanes, $layoutTree } from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { $workspaceMode } from '@/components/pane-shell/workspace-scope'

import { $selectedStoredSessionId } from './session'
import { isRegisteredToolPanelPane } from './tool-panel-panes'
// A chat surface: the primary's workspace or a session tile. Everything else a
// zone can show — the sessions list, Files, Terminal, a preview tab — is chrome.
export const TILE_PANE_PREFIX = 'session-tile:'
const PLUGIN_PANE_PREFIX = 'plugin-workspace:'

const isChatPane = (paneId?: string): boolean => paneId === 'workspace' || Boolean(paneId?.startsWith(TILE_PANE_PREFIX))

// Chrome can own keyboard focus, but working in it (navigating the sessions
// list, browsing Files, typing in Terminal) must not replace the chat being
// worked in with the route's (possibly hidden) primary — the Files rail and
// statusbar follow this chat, so they would jump projects mid-click.
// Remember the pane: a preview can replace its group's active chat tab.
const $lastContentPane = atom<null | string>(null)
export const $lastApprovalContentPane = atom<null | string>(null)

export const isApprovalContentPane = (paneId?: string): paneId is string =>
  isChatPane(paneId) || Boolean(paneId?.startsWith(PLUGIN_PANE_PREFIX) && !isRegisteredToolPanelPane(paneId))

// Chrome owns focus: follow the remembered group when it fronts another
// content pane (⌘1..9, drag-to-split) so a preview covering it later keeps it.
const remember = (
  store: typeof $lastContentPane,
  isContent: (paneId?: string) => boolean,
  tree: ReturnType<typeof $layoutTree.get>,
  groupId: null | string | undefined,
  active?: string
) => {
  if (!groupId || isContent(active)) {
    store.set(active ?? null)

    return
  }

  const last = store.get()
  const content = last && tree ? findGroupOfPane(tree, last) : null

  if (content && isContent(content.active)) {
    store.set(content.active)
  }
}

const rememberContentPane = () => {
  const groupId = $activeTreeGroup.get()
  const tree = $layoutTree.get()
  const active = groupId && tree ? findGroup(tree, groupId)?.active : undefined

  remember($lastContentPane, isChatPane, tree, groupId, active)
  // `$lastContentPane` keeps chats only; approval scope also remembers plugin workspaces.
  remember($lastApprovalContentPane, isApprovalContentPane, tree, groupId, active)
}

$activeTreeGroup.subscribe(rememberContentPane)
$layoutTree.listen(rememberContentPane)

export const $focusedTreePaneId = computed(
  [$activeTreeGroup, $layoutTree, $workspaceMode, $lastContentPane],
  (groupId, tree, workspaceMode, lastContentPane) => {
    let active = groupId && tree ? findGroup(tree, groupId)?.active : undefined

    if (groupId && tree && !isChatPane(active)) {
      // Keep the remembered chat while chrome or a preview covers it.
      active =
        lastContentPane && findGroupOfPane(tree, lastContentPane)
          ? lastContentPane
          : findGroupOfPane(tree, 'workspace')?.active
    }

    if (active?.startsWith(TILE_PANE_PREFIX)) {
      return active
    }

    // Bot chats are tiles, never the primary selection. Sidebar roster focus
    // must not publish a null session and let the Bots home reclaim the chat.
    if (workspaceMode === 'bots' && tree) {
      const mainActive = findGroupOfPane(tree, 'workspace')?.active

      if (mainActive?.startsWith(TILE_PANE_PREFIX)) {
        return mainActive
      }
    }

    return active
  }
)

/** The stored id of the session the user is working in: a focused
 *  `session-tile:<storedId>` pane IS that session, anything else falls back to
 *  the route-driven primary selection.
 *
 *  Lives HERE, not in session-states.ts, because low-level stores (the preview
 *  rail) need it and session-states imports them — defining it there made
 *  `session-states` ⇄ `preview` a load cycle. The inputs (the layout tree and
 *  the primary selection) are both leaf stores, so every consumer can share one
 *  derivation without dragging session-states in. */
export const $focusedSessionIsTile = computed($focusedTreePaneId, active =>
  Boolean(active?.startsWith(TILE_PANE_PREFIX))
)

export const $focusedStoredSessionId = computed([$focusedTreePaneId, $selectedStoredSessionId], (active, selected) =>
  active?.startsWith(TILE_PANE_PREFIX) ? active.slice(TILE_PANE_PREFIX.length) : selected
)

/** The chat panes on screen in the layout tree, in tree order: `workspace` (the primary chat) and
 *  any `session-tile:` tiles. A zone answers with the pane it PAINTS — its front tab while that tab
 *  can show, else the first tab that can, the renderer's own fallback
 *  (renderer/strip-visibility.ts) — because a zone's front tab outlives its visibility: a tool
 *  stacked into a chat's strip and then closed leaves the chat on screen with `active` still naming
 *  the tool. Shared by the tool panel (it belongs to the chats on screen) and the preview drawer
 *  (it lists their tabs). */
function chatPaneIds(tree: LayoutNode, hidden: ReadonlySet<string>, routeCollapsed: ReadonlySet<string>): string[] {
  const panes: string[] = []

  const visit = (node: LayoutNode) => {
    if (node.type === 'split') {
      node.children.forEach(visit)

      return
    }

    if (node.minimized) {
      return
    }

    const showable = node.panes.filter(id => !hidden.has(id) && !routeCollapsed.has(id))
    const painted = node.active && showable.includes(node.active) ? node.active : showable[0]

    if (painted && isChatPane(painted)) {
      panes.push(painted)
    }
  }

  visit(tree)

  return panes
}

// Kept referentially stable while the shape holds: a sash drag rewrites the tree every frame, and a
// fresh array per write would re-run every subscriber (the preview drawer's mirror included).
let lastChatPanesKey = ''
let lastChatPanes: string[] = []

export const $visibleChatPaneIds = computed(
  [$layoutTree, $hiddenTreePanes, $routeCollapsedPanes],
  (tree, hidden, routeCollapsed) => {
    const next = tree ? chatPaneIds(tree, hidden, routeCollapsed) : []
    const key = next.join('\n')

    if (key !== lastChatPanesKey) {
      lastChatPanesKey = key
      lastChatPanes = next
    }

    return lastChatPanes
  }
)

/** The stored session each chat pane on screen shows: a tile's own id, or the primary selection
 *  behind `workspace`. */
export const $visibleChatSessionIds = computed([$visibleChatPaneIds, $selectedStoredSessionId], (paneIds, selected) =>
  [
    ...new Set(
      paneIds
        .map(paneId => (paneId.startsWith(TILE_PANE_PREFIX) ? paneId.slice(TILE_PANE_PREFIX.length) : selected))
        .filter((id): id is string => Boolean(id))
    )
  ]
)
