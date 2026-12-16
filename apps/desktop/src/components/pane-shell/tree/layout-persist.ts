/**
 * What the layout tree writes to storage, and which of its panes a reload can actually re-mount.
 *
 * Split out of `store.ts` (file-line ratchet): the tree store stays the live layout, this module
 * owns only the persisted shape.
 */

import { registry } from '@/contrib/registry'
import { LAYOUT_KEYS } from '@/lib/layout-persistence'
import { modeLayout } from '@/store/interface-mode'
import { isBrowserWindow, isSecondaryWindow } from '@/store/windows'

import type { LayoutNode } from './model'

export function persist(tree: LayoutNode | null) {
  // A secondary window (single-chat pop-out) shares the origin's localStorage;
  // writing its stripped-down DEFAULT tree back would wipe the primary's layout.
  // A popped-out Browser is the same class of window.
  if (isSecondaryWindow() || isBrowserWindow()) {
    return
  }

  modeLayout.write(LAYOUT_KEYS.tree, tree === null ? null : JSON.stringify(withoutTransientPanes(tree)))
}

/**
 * The tree a reload can actually re-mount: panes that declare themselves `transient` (a subagent
 * trace, a live child) name an id nothing rebuilds at boot, so saving one leaves a tab with no
 * pane behind it and no way to close it. Every other pane — including other plugins' tabs — is
 * written exactly as it sits in memory. Emptied groups are left for the loader's `normalize`.
 */
function withoutTransientPanes(tree: LayoutNode): LayoutNode {
  const transient = new Set(
    registry
      .getArea('panes')
      .filter(pane => (pane.data as { transient?: boolean } | undefined)?.transient === true)
      .map(pane => pane.id)
  )

  if (transient.size === 0) {
    return tree
  }

  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === 'group') {
      const panes = node.panes.filter(paneId => !transient.has(paneId))

      return panes.length === node.panes.length
        ? node
        : { ...node, panes, active: panes.includes(node.active) ? node.active : (panes[0] ?? '') }
    }

    const children = node.children.map(walk)

    return children.every((child, index) => child === node.children[index]) ? node : { ...node, children }
  }

  return walk(tree)
}
