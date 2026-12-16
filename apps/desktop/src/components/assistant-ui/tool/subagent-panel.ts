/**
 * Side-panel tabs for subagents — both a Codex child trace and a native Hermes child.
 *
 * One tab per subagent: opening the same child again fronts its existing tab instead of
 * stacking a duplicate, and closing the tab forgets it so the next open mounts a fresh
 * viewer (and a fresh poll). In the redesign shell `openPluginWorkspace` docks the pane
 * beside Overview/Files/Terminal; the classic shell keeps it as a main workspace tab.
 */

import type { ReactNode } from 'react'

import { revealTreePane } from '@/components/pane-shell/tree/store'
import { openPluginWorkspace } from '@/sdk/open-workspace'

/** Every `openWorkspace` id becomes this pane id (see sdk/open-workspace.ts). */
const PANE_PREFIX = 'plugin-workspace:'

/** Open tabs by subagent key — the record that makes a second open a re-front, not a duplicate. */
const openPanes = new Map<string, () => void>()

export const subagentPaneId = (key: string): string => `${PANE_PREFIX}${key}`

interface SubagentPaneOptions {
  /** Stable per-subagent key: kind, owning session, and the child's own id. */
  id: string
  render: () => ReactNode
  tabLead: () => ReactNode
  title: string
}

export function openSubagentPane({ id, render, tabLead, title }: SubagentPaneOptions): void {
  const key = id.trim()

  if (!key) {
    return
  }

  if (openPanes.has(key)) {
    revealTreePane(subagentPaneId(key))

    return
  }

  const close = openPluginWorkspace(key, {
    minWidth: '22rem',
    onClose: () => openPanes.delete(key),
    render,
    surface: 'tool-panel',
    tabLead,
    title
  })

  openPanes.set(key, close)
}
