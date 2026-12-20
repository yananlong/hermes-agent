import { type ReactNode } from 'react'

import type { SubmitTextOptions } from '@/app/session/hooks/use-prompt-actions/utils'
import { CodexSubagentSection } from '@/components/assistant-ui/tool/codex-subagent-activity'
import type { DelegateRow } from '@/components/assistant-ui/tool/delegate-model'
import { BillingBanner } from '@/components/billing-banner'
import { StatusSection } from '@/components/chat/status-section'
import { FreeTierNoticeStrip } from '@/components/free-tier/notice-strip'
import { SharedMetricsConsentStrip } from '@/components/shared-metrics/consent-strip'
import { Codicon } from '@/components/ui/codicon'
import { GlyphSpinner } from '@/components/ui/glyph-spinner'
import type { Translations } from '@/i18n'
import { type CodexSubagentActivityRow } from '@/lib/codex-subagent-activity'
import { type TodoItem, todoTree } from '@/lib/todos'
import type { ActiveBillingBlock } from '@/store/billing-block'
import type { ComposerStatusItem, StatusGroup } from '@/store/composer-status'
import type { SessionControlEntry } from '@/store/session-control'
import type { SubagentPopoverTask } from '@/store/session-subagent-summary'
import type { SubagentDestination } from '@/store/subagent-destination'
import type { SubagentProgress } from '@/store/subagents'

import { SessionControlSections } from './session-control'
import { StatusItemRow } from './status-row'
import { SeededSubagentSection } from './subagent-section'
import { insertTasksLine, type SimpleTasks } from './tasks-running-line'

export interface StatusSectionNode {
  key: string
  node: ReactNode
}

interface StatusSectionsOptions {
  actionSessionId: null | string
  billing: ActiveBillingBlock | null
  busy: boolean
  codexActivities: readonly CodexSubagentActivityRow[]
  controlEntry: SessionControlEntry | undefined
  delegateRows: readonly DelegateRow[]
  destination: SubagentDestination
  durableId: null | string
  freeTierNotice: boolean
  groups: readonly StatusGroup[]
  onDismissStatus: ((id: string) => void) | undefined
  onStopStatus: ((id: string) => void) | undefined
  onSubmit: ((value: string, options?: SubmitTextOptions) => Promise<boolean> | boolean) | undefined
  openSubagent: (item: ComposerStatusItem) => void
  previewRows: readonly ReactNode[]
  queue: ReactNode
  retainedTodos: readonly TodoItem[]
  seededSubagents: boolean
  sessionId: null | string
  sharedMetricsOffer: boolean
  storedSessionId: null | string
  subagentSummary: { activeCount: number; tasks: readonly SubagentPopoverTask[] } | undefined
  subagentsBySession: Record<string, readonly SubagentProgress[]>
  tasks: SimpleTasks
  t: Translations
  transcriptStoredId: null | string
}

const GROUP_ICON: Record<StatusGroup['type'], string> = {
  goal: 'target',
  todo: 'checklist',
  subagent: 'agent',
  background: 'server-process'
}

function groupLabel(group: StatusGroup, s: Translations['statusStack']) {
  if (group.type === 'goal') {
    const status = group.items[0]?.goalStatus

    return status === 'paused'
      ? s.goalPaused
      : status === 'waiting'
        ? s.goalWaiting
        : status === 'done'
          ? s.goalDone
          : s.goalActive
  }

  if (group.type === 'todo') {
    return s.todos(group.items.filter(i => i.todoStatus === 'completed').length, group.items.length)
  }

  return group.type === 'subagent' ? s.subagents(group.items.length) : s.background(group.items.length)
}

const hasRunningTodo = (group: StatusGroup) =>
  group.type === 'todo' && group.items.some(item => item.todoStatus === 'in_progress' && item.state === 'running')

function leadingStatusSections(options: StatusSectionsOptions): StatusSectionNode[] {
  const { billing, codexActivities, controlEntry, freeTierNotice, sessionId, sharedMetricsOffer } = options
  const sections: StatusSectionNode[] = []

  if (sessionId && codexActivities.length > 0) {
    sections.push({
      key: 'codex-subagents',
      node: <CodexSubagentSection activities={codexActivities} sessionId={sessionId} />
    })
  }
  if (billing && sessionId && billing.sessionId === sessionId) {
    sections.push({ key: 'billing', node: <BillingBanner sessionId={sessionId} /> })
  }
  if (freeTierNotice) {
    sections.push({ key: 'free-tier', node: <FreeTierNoticeStrip /> })
  }
  if (sharedMetricsOffer) {
    sections.push({ key: 'shared-metrics', node: <SharedMetricsConsentStrip /> })
  }

  const hasControlContent = Boolean(
    controlEntry &&
      (controlEntry.error ||
        controlEntry.snapshot?.goal ||
        controlEntry.snapshot?.loop ||
        controlEntry.snapshot?.heartbeat)
  )
  if (sessionId && controlEntry && hasControlContent) {
    sections.push({
      key: 'session-control',
      node: (
        <SessionControlSections
          entry={controlEntry}
          onSubmit={options.onSubmit}
          sessionBusy={options.busy}
          sessionId={sessionId}
        />
      )
    })
  }

  return sections
}

function subagentStatusSections(options: StatusSectionsOptions): StatusSectionNode[] {
  const {
    actionSessionId,
    delegateRows,
    destination,
    durableId,
    groups,
    seededSubagents,
    sessionId,
    storedSessionId,
    subagentSummary,
    subagentsBySession,
    tasks,
    transcriptStoredId
  } = options
  const sections: StatusSectionNode[] = []
  const subagentNode = (
    <SeededSubagentSection
      defaultCollapsed={!tasks.expanded}
      delegateRows={delegateRows}
      durableId={durableId}
      runtimeBelongsToRoute={Boolean(actionSessionId)}
      seeded={seededSubagents}
      sessionId={sessionId}
      storedSessionId={transcriptStoredId || storedSessionId}
      summary={subagentSummary}
    />
  )

  if (
    sessionId &&
    destination !== 'card' &&
    !groups.some(group => group.type === 'subagent') &&
    ((subagentsBySession[sessionId]?.length ?? 0) > 0 || delegateRows.length > 0)
  ) {
    sections.push({ key: 'subagent', node: subagentNode })
  }

  for (const group of groups) {
    if (group.type === 'subagent') {
      sections.push({ key: group.type, node: subagentNode })
      continue
    }

    sections.push({
      key: group.type,
      node: (
        <StatusSection
          collapsedIndicator={
            hasRunningTodo(group) ? (
              <GlyphSpinner
                ariaLabel={options.t.statusStack.running}
                className="text-[0.8rem] leading-none text-muted-foreground/80"
                spinner="braille"
              />
            ) : undefined
          }
          defaultCollapsed={tasks.groupCollapsed(group.type)}
          icon={<Codicon className="text-muted-foreground/70" name={GROUP_ICON[group.type]} size="0.8rem" />}
          label={groupLabel(group, options.t.statusStack)}
        >
          {group.items.map(item => (
            <StatusItemRow
              interactive={Boolean(actionSessionId)}
              item={item}
              key={item.id}
              onDismiss={options.onDismissStatus}
              onOpen={() => options.openSubagent(item)}
              onStop={options.onStopStatus}
            />
          ))}
        </StatusSection>
      )
    })
  }

  return sections
}

function trailingStatusSections(options: StatusSectionsOptions): StatusSectionNode[] {
  const { busy, groups, previewRows, queue, retainedTodos, sessionId } = options
  const sections: StatusSectionNode[] = []

  if (!busy && retainedTodos.length > 0 && !groups.some(group => group.type === 'todo')) {
    const done = retainedTodos.filter(todo => todo.status === 'completed').length
    sections.push({
      key: 'retained-todo',
      node: (
        <StatusSection
          defaultCollapsed
          icon={<Codicon className="text-muted-foreground/70" name="checklist" size="0.8rem" />}
          label={options.t.statusStack.previousTodos(done, retainedTodos.length)}
        >
          {todoTree(retainedTodos).map(([todo, depth]) => (
            <StatusItemRow
              historical
              item={{
                depth,
                id: `retained-todo:${todo.id}`,
                state: 'done',
                title: todo.content,
                todoStatus: todo.status,
                type: 'todo'
              }}
              key={todo.id}
            />
          ))}
        </StatusSection>
      )
    })
  }
  if (queue) {
    sections.push({ key: 'queue', node: queue })
  }
  if (previewRows.length > 0) {
    sections.push({ key: 'preview', node: <div className="status-artifacts">{previewRows}</div> })
  }

  return sections
}

/** Build the shelf in phases so route-specific sections stay out of the hook's complexity. */
export function buildStatusSections(options: StatusSectionsOptions): StatusSectionNode[] {
  const sections = leadingStatusSections(options)
  sections.push(...subagentStatusSections(options))
  insertTasksLine(sections, options.tasks)
  sections.push(...trailingStatusSections(options))

  return sections
}
