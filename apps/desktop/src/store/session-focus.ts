import { atom, computed } from 'nanostores'

import { findGroup, findGroupOfPane, type LayoutNode } from '@/components/pane-shell/tree/model'
import { resolveDisplayedGroupPanes } from '@/components/pane-shell/tree/renderer/strip-visibility'
import { $activeTreeGroup, $hiddenTreePanes, $layoutTree, $narrowViewport } from '@/components/pane-shell/tree/store'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { $workspaceMode, $workspaceOwnerKey, workspaceScopeKey } from '@/components/pane-shell/workspace-scope'
import { registry } from '@/contrib/registry'
import type { Contribution } from '@/contrib/types'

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

/** The `paneFor` the count feeds the renderer's resolver. Every ordinary pane answers from the
 *  registry, so a stale tool pane the strip cannot paint is never taken for the zone's front tab.
 *  A CHAT pane answers by its id: `workspace` and the `session-tile:`s the mirror owns ARE the
 *  chats, and their contribution is registered with the pane — a tree that still names one for the
 *  beat after its entry left is a teardown, not a chat that vanished from the screen, and reading it
 *  as one would drop that chat's previews mid-sweep. */
function paneFor(registered: readonly Contribution[], id: string): Contribution | undefined {
  return registered.find(contribution => contribution.id === id) ?? (isChatPane(id) ? { area: 'panes', id } : undefined)
}

/** The chat panes on screen in the layout tree, in tree order: `workspace` (the primary chat) and
 *  any `session-tile:` tiles. A zone answers with the pane it PAINTS — its front tab while that tab
 *  can show, else the pane the renderer falls back to — and "can show" is the RENDERER's rule: it
 *  comes from the renderer's own resolver (`resolveDisplayedGroupPanes`) with the inputs the
 *  renderer passes, never a copy of it. A pane the strip does not paint — unregistered (a pane left
 *  over from another profile's tree), chrome-hidden, route-collapsed, narrow-collapsed, or not the
 *  zone's remembered front tab — is not the chat on screen. Shared by the tool panel (it belongs to
 *  the chats on screen) and the preview drawer (it lists their tabs). A minimized zone paints
 *  nothing and the renderer never mounts it, so it is skipped here. */
function chatPaneIds(tree: LayoutNode, hidden: ReadonlySet<string>, routeCollapsed: ReadonlySet<string>): string[] {
  const panes: string[] = []
  const narrow = $narrowViewport.get()
  const memoryKey = workspaceScopeKey($workspaceMode.get(), $workspaceOwnerKey.get())
  const registered = registry.getArea('panes')

  const visit = (node: LayoutNode) => {
    if (node.type === 'split') {
      node.children.forEach(visit)

      return
    }

    if (node.minimized) {
      return
    }

    const { activeId } = resolveDisplayedGroupPanes(node, {
      hiddenPanes: hidden,
      memoryKey,
      narrow,
      paneFor: id => paneFor(registered, id),
      routeCollapsed
    })

    if (activeId && isChatPane(activeId)) {
      panes.push(activeId)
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
  [$layoutTree, $hiddenTreePanes, $routeCollapsedPanes, $narrowViewport, $workspaceMode, $workspaceOwnerKey],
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
