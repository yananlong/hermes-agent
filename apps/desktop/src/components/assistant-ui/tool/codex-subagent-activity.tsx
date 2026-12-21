'use client'

import { useStore } from '@nanostores/react'
import { atom, type ReadableAtom } from 'nanostores'
import { type FC, useEffect, useMemo } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { TimelineTimestamp } from '@/components/assistant-ui/thread/timeline-timestamp'
import { SubagentDestinationControl } from '@/components/assistant-ui/tool/subagent-destination-control'
import { SCAFFOLD_GLYPH_CLASS, SCAFFOLD_LABEL_CLASS, SCAFFOLD_META_CLASS } from '@/components/chat/scaffold-row'
import { StatusSection } from '@/components/chat/status-section'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { useCodexComposerActivity, useCodexTranscriptActivityHidden } from '@/lib/codex-activity-visibility'
import { codexSubagentActivityFromArgs, type CodexSubagentActivityRow } from '@/lib/codex-subagent-activity'
import { subagentRouteLabel } from '@/lib/subagent-route'
import { cn } from '@/lib/utils'
import { $subagentDestination, setSubagentDestination } from '@/store/subagent-destination'
import type { SubagentPaneOwner } from '@/store/subagent-pane-owner'
import { knownOwnerForSession } from '@/store/session-states'

import { codexTraceTitle, openCodexSubagentTrace } from './codex-subagent-panel'
import { openSubagentPane } from './subagent-panel'

export const CodexSubagentActivity: FC<{
  args: unknown
  composer?: boolean
  panelOwner?: SubagentPaneOwner
  timestamp?: number
}> = ({ args, composer = false, panelOwner, timestamp }) => {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const sessionView = useSessionView()
  const storedSessionId = useStore(sessionView.$storedId)
  const transcriptStoredId = useStore(sessionView.$transcriptStoredId)
  const runtimeSessionId = useStore(sessionView.$runtimeId)
  const activity = useMemo(() => codexSubagentActivityFromArgs(args), [args])
  const destination = useStore($subagentDestination)
  const hiddenByComposer = useCodexTranscriptActivityHidden(runtimeSessionId)
  const owner = panelOwner ?? { runtimeId: runtimeSessionId, storedSessionId: transcriptStoredId || storedSessionId }
  const parentSessionId = owner.storedSessionId || owner.runtimeId
  const canReadTrace = Boolean(parentSessionId && activity.agentThreadId)

  if (!activity.agentThreadId) {
    return null
  }

  const status = activity.kind ? copy.kinds[activity.kind] : copy.unknownKind

  const meta = [
    subagentRouteLabel(activity.model, activity.reasoningEffort, {
      model: t.settings.sections.model,
      effort: t.shell.modelOptions.effort,
      unknown: t.modelPicker.unknown
    })
  ]

  const label = canReadTrace ? copy.openTrace : copy.traceUnavailable

  // The trace lives in the side panel, not a dialog: one tab per child, titled by the
  // activity this card carries (a Codex thread has no goal text to name it with).
  const openRootTrace = () => {
    if (!parentSessionId || !activity.agentThreadId) {
      return
    }

    openCodexSubagentTrace({
      activity: { ...activity, agentThreadId: activity.agentThreadId },
      owner,
      title: [codexTraceTitle(copy.traceTitle, status), ...meta].filter(Boolean).join(' · ')
    })
  }

  if (!panelOwner && (destination === 'panel' || (hiddenByComposer && !composer))) {
    return null
  }

  return (
    <div className="my-1 min-w-0" data-codex-subagent-activity="">
      <TimelineTimestamp className="mb-0.5 block" timestamp={timestamp} />
      {canReadTrace ? (
        <button
          aria-label={copy.openTrace}
          className="flex w-full min-w-0 items-center gap-1.5 rounded-lg border border-(--ui-stroke-tertiary) px-3 py-2 text-left transition-colors hover:bg-(--ui-surface-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={openRootTrace}
          type="button"
        >
          <span className={SCAFFOLD_GLYPH_CLASS}>
            <Codicon className="text-(--ui-text-tertiary)" name="agent" size="0.8rem" />
          </span>
          <span className={cn(SCAFFOLD_LABEL_CLASS, 'min-w-0 truncate')}>{label}</span>
          <span className={SCAFFOLD_META_CLASS}>{status}</span>
          {meta.length > 0 && <span className={cn(SCAFFOLD_META_CLASS, 'hidden sm:inline')}>{meta.join(' · ')}</span>}
          <span aria-hidden className="ml-auto shrink-0 text-(--ui-text-tertiary)">
            ↗
          </span>
        </button>
      ) : (
        <div
          className="flex min-w-0 items-center gap-1.5 rounded-lg border border-(--ui-stroke-tertiary) px-3 py-2"
          role="status"
        >
          <span className={SCAFFOLD_GLYPH_CLASS}>
            <Codicon className="text-(--ui-text-tertiary)" name="agent" size="0.8rem" />
          </span>
          <span className={cn(SCAFFOLD_LABEL_CLASS, 'min-w-0 truncate')}>{copy.traceUnavailable}</span>
          <span className={SCAFFOLD_META_CLASS}>{status}</span>
        </div>
      )}
    </div>
  )
}

function CodexRosterPanel({
  close,
  owner,
  rows
}: {
  close: () => void
  owner: SubagentPaneOwner
  rows: ReadableAtom<readonly CodexSubagentActivityRow[]>
}) {
  const { t } = useI18n()
  const activities = useStore(rows)
  const title = t.statusStack.subagents(activities.length)

  return (
    <section aria-label={title} className="grid min-h-0 content-start gap-2 overflow-y-auto p-3 text-left">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <Button onClick={close} size="xs" type="button" variant="secondary">
          {t.common.close}
        </Button>
      </header>
      {activities.map(row => (
        <CodexSubagentActivity
          args={row.activity}
          key={row.activity.agentThreadId}
          panelOwner={owner}
          timestamp={row.timestamp}
        />
      ))}
    </section>
  )
}

/** The indexed roster is independent of transcript paging. Keep its rows directly readable
 *  from the composer or the side panel, with individual trace tabs opened on demand. */
export function CodexSubagentSection({
  activities,
  ownerStoredSessionId,
  sessionId
}: {
  activities: readonly CodexSubagentActivityRow[]
  ownerStoredSessionId?: null | string
  sessionId: string
}) {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const sessionView = useSessionView()
  const storedSessionId = useStore(sessionView.$storedId)
  const transcriptStoredId = useStore(sessionView.$transcriptStoredId)
  const runtimeSessionId = useStore(sessionView.$runtimeId)
  const destination = useStore($subagentDestination)
  const identifiedActivities = useMemo(
    () => activities.filter(row => Boolean(row.activity.agentThreadId)),
    [activities]
  )
  const capturedStoredId =
    ownerStoredSessionId === undefined ? transcriptStoredId || storedSessionId : ownerStoredSessionId
  const owner = {
    runtimeId: capturedStoredId ? null : runtimeSessionId || sessionId,
    storedSessionId: capturedStoredId
  }
  const ownerKey = JSON.stringify([
    owner.runtimeId,
    owner.storedSessionId,
    knownOwnerForSession(owner.storedSessionId || owner.runtimeId)
  ])
  const panelRows = useMemo(() => atom<readonly CodexSubagentActivityRow[]>([]), [ownerKey])
  useEffect(() => panelRows.set(identifiedActivities), [identifiedActivities, panelRows])
  useCodexComposerActivity(sessionId, identifiedActivities.length > 0)
  const hasPanelTarget = identifiedActivities.some(row => row.activity.agentThreadId)

  if (identifiedActivities.length === 0) {
    return null
  }

  const openPanel = () => {
    const title = t.statusStack.subagents(identifiedActivities.length)
    // A durable roster can contain dozens of older children. Open one chooser instead of
    // mounting a trace tab for each yet-unopened child. Live transcript activity keeps its tabs.
    if (identifiedActivities.length > 1 && identifiedActivities.some(row => row.indexed || !row.activity.kind)) {
      openSubagentPane({
        id: `hermes:subagent:codex-roster:${ownerKey}`,
        render: close => <CodexRosterPanel close={close} owner={owner} rows={panelRows} />,
        tabLead: () => <Codicon name="agent" size="0.8125rem" />,
        title
      })
      return
    }

    for (const row of identifiedActivities) {
      const activity = row.activity
      if (!activity.agentThreadId) {
        continue
      }
      const status = activity.kind ? copy.kinds[activity.kind] : copy.unknownKind
      const meta = subagentRouteLabel(activity.model, activity.reasoningEffort, {
        model: t.settings.sections.model,
        effort: t.shell.modelOptions.effort,
        unknown: t.modelPicker.unknown
      })
      openCodexSubagentTrace({
        activity: { ...activity, agentThreadId: activity.agentThreadId },
        owner,
        title: [codexTraceTitle(copy.traceTitle, status), meta].filter(Boolean).join(' · ')
      })
    }
  }

  return (
    <div className="composer-no-drag min-w-0" data-slot="composer-codex-subagents">
      <StatusSection
        accessory={
          <SubagentDestinationControl
            destination={destination}
            onChange={setSubagentDestination}
            onOpenPanel={openPanel}
            openDisabled={!hasPanelTarget}
          />
        }
        defaultCollapsed={false}
        icon={<Codicon className="text-(--ui-text-tertiary)" name="agent" size="0.8rem" />}
        label={t.statusStack.subagents(identifiedActivities.length)}
      >
        {destination !== 'panel' && (
          <div className="max-h-[25vh] overflow-y-auto overscroll-y-auto">
            {identifiedActivities.map((row, index) => (
              <CodexSubagentActivity
                args={row.activity}
                composer
                key={`${row.activity.agentThreadId ?? 'thread'}:${index}`}
                panelOwner={owner}
                timestamp={row.timestamp}
              />
            ))}
          </div>
        )}
      </StatusSection>
    </div>
  )
}
