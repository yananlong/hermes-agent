'use client'

import { useStore } from '@nanostores/react'
import { type FC, useMemo } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { TimelineTimestamp } from '@/components/assistant-ui/thread/timeline-timestamp'
import { SubagentDestinationControl } from '@/components/assistant-ui/tool/subagent-destination-control'
import { SCAFFOLD_GLYPH_CLASS, SCAFFOLD_LABEL_CLASS, SCAFFOLD_META_CLASS } from '@/components/chat/scaffold-row'
import { StatusSection } from '@/components/chat/status-section'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import {
  useCodexComposerActivity,
  useCodexTranscriptActivityHidden
} from '@/lib/codex-activity-visibility'
import { codexSubagentActivityFromArgs, type CodexSubagentActivityRow } from '@/lib/codex-subagent-activity'
import { subagentRouteLabel } from '@/lib/subagent-route'
import { cn } from '@/lib/utils'
import { $subagentDestination, setSubagentDestination } from '@/store/subagent-destination'

import { codexTraceTitle, openCodexSubagentTrace } from './codex-subagent-panel'

export const CodexSubagentActivity: FC<{ args: unknown; composer?: boolean; timestamp?: number }> = ({
  args,
  composer = false,
  timestamp
}) => {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const sessionView = useSessionView()
  const storedSessionId = useStore(sessionView.$storedId)
  const transcriptStoredId = useStore(sessionView.$transcriptStoredId)
  const runtimeSessionId = useStore(sessionView.$runtimeId)
  const activity = useMemo(() => codexSubagentActivityFromArgs(args), [args])
  const destination = useStore($subagentDestination)
  const hiddenByComposer = useCodexTranscriptActivityHidden(runtimeSessionId)
  const parentSessionId = storedSessionId || runtimeSessionId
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
      owner: { runtimeId: runtimeSessionId, storedSessionId: transcriptStoredId || storedSessionId },
      title: [codexTraceTitle(copy.traceTitle, status), ...meta].filter(Boolean).join(' · ')
    })
  }

  if (destination === 'panel' || (hiddenByComposer && !composer)) {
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

/** Codex activities are transcript rows, not native child records. Project them into the same
 *  composer destination shelf so a Codex-only session has an explicit side-panel route too. */
export function CodexSubagentSection({
  activities,
  sessionId
}: {
  activities: readonly CodexSubagentActivityRow[]
  sessionId: string
}) {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const sessionView = useSessionView()
  const storedSessionId = useStore(sessionView.$storedId)
  const transcriptStoredId = useStore(sessionView.$transcriptStoredId)
  const runtimeSessionId = useStore(sessionView.$runtimeId)
  const destination = useStore($subagentDestination)
  const identifiedActivities = activities.filter(row => Boolean(row.activity.agentThreadId))
  useCodexComposerActivity(sessionId, identifiedActivities.length > 0)
  const hasPanelTarget = identifiedActivities.some(row => row.activity.agentThreadId)

  if (identifiedActivities.length === 0) {
    return null
  }

  const openPanel = () => {
    const parentSessionId = storedSessionId || runtimeSessionId || sessionId
    if (!parentSessionId) {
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
        owner: { runtimeId: runtimeSessionId || sessionId, storedSessionId: transcriptStoredId || storedSessionId },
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
                timestamp={row.timestamp}
              />
            ))}
          </div>
        )}
      </StatusSection>
    </div>
  )
}
