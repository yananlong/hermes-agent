/**
 * Side-panel tabs for subagents — both a Codex child trace and a native Hermes child.
 *
 * One tab per subagent: opening the same child again fronts its existing tab instead of
 * stacking a duplicate, and closing the tab forgets it so the next open mounts a fresh
 * viewer (and a fresh poll). In the redesign shell `openPluginWorkspace` docks the pane
 * beside Overview/Files/Terminal; the classic shell keeps it as a main workspace tab.
 *
 * The tab is keyed by the CHILD's own identity (a Codex thread id, a native child's session
 * id) and is `transient`: its pane id names a child no reload can re-mount, so the saved layout
 * must not carry it (see `tree/store`'s `persist`).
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
  /** Stable per-subagent key: the child's own identity, never the parent conversation's. */
  id: string
  /** The viewer, handed the tab's own close so it can offer a keyboard way out (Tab → Close). */
  render: (close: () => void) => ReactNode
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

  // The viewer is rendered after `openPluginWorkspace` returns, and the closure reads the handle
  // when the button is pressed, so the close it holds is always the live one.
  const handle: { close: () => void } = { close: () => {} }

  handle.close = openPluginWorkspace(key, {
    minWidth: '22rem',
    onClose: () => openPanes.delete(key),
    render: () => render(() => handle.close()),
    surface: 'tool-panel',
    tabLead,
    title,
    transient: true
  })

  openPanes.set(key, handle.close)
}
