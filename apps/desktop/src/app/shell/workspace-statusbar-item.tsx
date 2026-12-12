import { useStore } from '@nanostores/react'
import { useCallback, useMemo } from 'react'

import { type ProfileScope } from '@/api/client'
import type { CwdChangeTarget } from '@/app/session/hooks/use-cwd-actions'
import { useChangeWorkspaceItem } from '@/app/shell/hooks/use-change-workspace'
import type { StatusbarItem, StatusbarMenuItem } from '@/app/shell/statusbar-controls'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { displayPath, pathLeaf } from '@/lib/display-path'
import { FolderOpen } from '@/lib/icons'
import { isSamePath } from '@/lib/path-compare'
import { copyFilePath, revealFile } from '@/store/file-actions'
import { revealFileInTree } from '@/store/layout'
import {
  $projectTree,
  projectIdForCwd,
  projectNameForCwd,
  projectRootCwd,
  refreshProjectTree,
  requestStartHomeSession,
  scanAndRecordRepos,
  setActiveProject
} from '@/store/projects'
import { $gatewayState } from '@/store/session'

const MAX_PICKABLE_PROJECTS = 8

interface WorkspaceStatusbarItemOptions {
  busy: boolean
  changeSessionCwd: (cwd: string, sessionId?: string, target?: CwdChangeTarget) => Promise<void>
  currentCwd: string
  /** The stored id of the focused chat, when one is focused. */
  focusedStoredSessionId: null | string
  /** The focused chat is a linked Codex thread: addressable by its stored id even while cold. */
  focusedStoredSessionLinkedCodex: boolean
  /** The focused chat is owned by another gateway: its filesystem is not this machine's. */
  focusedWorkspaceOtherGateway: boolean
  focusedRowConnectionId: string
  focusedRuntimeId: null | string
  focusedWorkspaceRemote: boolean
  offerLocalReveal: boolean
  /** The runtime id of the chat shown in the main pane. */
  primaryRuntimeId: null | string
  primaryFocused: boolean
  /** The profile that owns the focused chat's stored row. */
  workspaceOwner?: ProfileScope
}

function markSectionStart(items: readonly StatusbarMenuItem[]): StatusbarMenuItem[] {
  let marked = false

  return items.map(item => {
    if (!marked && !item.hidden) {
      marked = true

      return { ...item, separatorBefore: true }
    }

    return item
  })
}

/**
 * The live workspace/folder chip in Classic's status bar, Portal's bottom status
 * bar, and Portal's System popover. Stays visible as Home when the focused chat
 * has no folder so users can always pick a project/folder or start a detached
 * Home session from one menu.
 */
export function useWorkspaceStatusbarItem({
  busy,
  changeSessionCwd,
  currentCwd,
  focusedStoredSessionId,
  focusedStoredSessionLinkedCodex,
  focusedWorkspaceOtherGateway,
  focusedRowConnectionId,
  focusedRuntimeId,
  focusedWorkspaceRemote,
  offerLocalReveal,
  primaryFocused,
  primaryRuntimeId,
  workspaceOwner
}: WorkspaceStatusbarItemOptions): StatusbarItem {
  const { t } = useI18n()
  const copy = t.shell.statusbar
  const fileMenu = t.fileMenu
  const homeLabel = t.sidebar.projects.home
  const projectTree = useStore($projectTree)

  const isHome = !currentCwd
  const projectName = isHome ? '' : projectNameForCwd(currentCwd)
  const activeProjectId = isHome ? null : projectIdForCwd(currentCwd)

  const hasRuntime = primaryFocused ? Boolean(primaryRuntimeId) : Boolean(focusedRuntimeId)
  const linkedStoredSession = Boolean(focusedStoredSessionId && focusedStoredSessionLinkedCodex)

  const changeWorkspaceItem = useChangeWorkspaceItem(changeSessionCwd, currentCwd, busy, {
    focusedStoredSessionId,
    focusedStoredSessionLinkedCodex,
    focusedWorkspaceOtherGateway,
    focusedRuntimeId,
    primaryFocused,
    primaryRuntimeId,
    workspaceOwner
  })
  // The project picker offers exactly what "Change working directory" offers: the helper owns the
  // rule (a linked Codex row is moved by its stored row even while cold, another gateway's chat is
  // never moved, an ordinary chat needs a runtime, and with no chat the choice applies to the next
  // one). Both pickers then re-home the same chat.
  const canChangeWorkspace = !changeWorkspaceItem.hidden
  const projectTargetId = linkedStoredSession
    ? focusedStoredSessionId
    : primaryFocused ? undefined : focusedRuntimeId || null

  const pickableProjects = useMemo(
    () =>
      projectTree
        .filter(project => !project.isNoProject)
        .map(project => ({ cwd: projectRootCwd(project), project }))
        .filter(entry => Boolean(entry.cwd))
        .slice(0, MAX_PICKABLE_PROJECTS),
    [projectTree]
  )

  const handleMenuOpenChange = useCallback((open: boolean) => {
    if (open && $gatewayState.get() === 'open' && $projectTree.get().length === 0) {
      void refreshProjectTree().finally(() => void scanAndRecordRepos())
    }
  }, [])

  return useMemo<StatusbarItem>(() => {
    const homeItem: StatusbarMenuItem = {
      checked: isHome,
      disabled: busy,
      icon: <Codicon name="home" size="0.875rem" />,
      id: 'workspace-home',
      label: homeLabel,
      onSelect: isHome ? undefined : () => requestStartHomeSession({ openTab: true })
    }

    const projectItems: StatusbarMenuItem[] = canChangeWorkspace
      ? pickableProjects.map(({ cwd: projectCwd, project }) => {
          const isCurrent = !isHome && project.id === activeProjectId
          // A worktree or subfolder chat belongs to the project without
          // sitting at its root, so picking the project still moves it.
          const atProjectRoot = !isHome && isSamePath(projectCwd, currentCwd)

          return {
            checked: isCurrent,
            disabled: busy,
            icon: <FolderOpen className="size-3.5" />,
            id: `workspace-project:${project.id}`,
            label: project.label,
            onSelect: atProjectRoot
              ? undefined
              : () => {
                  if (!project.isAuto) {
                    void setActiveProject(project.id).catch(() => undefined)
                  }

                  void changeSessionCwd(projectCwd, projectTargetId ?? undefined)
                },
            title: displayPath(projectCwd)
          }
        })
      : []

    const pathActions: StatusbarMenuItem[] = isHome
      ? [changeWorkspaceItem]
      : [
          changeWorkspaceItem,
          {
            id: 'copy-workspace-path',
            label: fileMenu.copyPath,
            onSelect: () => void copyFilePath(currentCwd),
            title: displayPath(currentCwd)
          },
          // The OS file manager needs the local filesystem; a remote backend's
          // workspace is not on this computer, and a row tagged with another
          // gateway is never local either.
          ...(focusedWorkspaceRemote || !offerLocalReveal
            ? []
            : [
                {
                  id: 'reveal-workspace-finder',
                  label: fileMenu.revealFileManager,
                  onSelect: () => void revealFile(currentCwd),
                  title: displayPath(currentCwd)
                }
              ]),
          {
            id: 'reveal-workspace-sidebar',
            label: fileMenu.revealInSidebar,
            onSelect: () => revealFileInTree(currentCwd),
            title: displayPath(currentCwd)
          }
        ]

    return {
      icon: isHome ? <Codicon name="home" size="0.75rem" /> : <FolderOpen className="size-3" />,
      id: 'workspace-cwd',
      // Prefer the named project; fall back to the cwd leaf, or Home when folderless.
      label: isHome ? homeLabel : projectName || pathLeaf(currentCwd),
      menuItems: [homeItem, ...projectItems, ...markSectionStart(pathActions)],
      onMenuOpenChange: handleMenuOpenChange,
      title: isHome ? homeLabel : displayPath(currentCwd),
      toggleLabel: copy.toggleWorkspace,
      variant: 'menu'
    }
  }, [
    activeProjectId,
    busy,
    canChangeWorkspace,
    changeSessionCwd,
    changeWorkspaceItem,
    copy.toggleWorkspace,
    currentCwd,
    fileMenu.copyPath,
    fileMenu.revealFileManager,
    fileMenu.revealInSidebar,
    focusedWorkspaceRemote,
    handleMenuOpenChange,
    homeLabel,
    isHome,
    offerLocalReveal,
    pickableProjects,
    projectName,
    projectTargetId
  ])
}
