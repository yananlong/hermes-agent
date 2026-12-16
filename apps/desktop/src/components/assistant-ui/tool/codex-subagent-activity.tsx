'use client'

import { useStore } from '@nanostores/react'
import { type FC, useMemo } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { TimelineTimestamp } from '@/components/assistant-ui/thread/timeline-timestamp'
import { SCAFFOLD_GLYPH_CLASS, SCAFFOLD_LABEL_CLASS, SCAFFOLD_META_CLASS } from '@/components/chat/scaffold-row'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { codexSubagentActivityFromArgs } from '@/lib/codex-subagent-activity'
import { displayModelName } from '@/lib/model-status-label'
import { cn } from '@/lib/utils'

import { codexTraceTitle, openCodexSubagentTrace } from './codex-subagent-panel'

export const CodexSubagentActivity: FC<{ args: unknown; timestamp?: number }> = ({ args, timestamp }) => {
  const { t } = useI18n()
  const copy = t.assistant.tool.codexSubagentActivity
  const sessionView = useSessionView()
  const storedSessionId = useStore(sessionView.$storedId)
  const transcriptStoredId = useStore(sessionView.$transcriptStoredId)
  const runtimeSessionId = useStore(sessionView.$runtimeId)
  const activity = useMemo(() => codexSubagentActivityFromArgs(args), [args])
  const parentSessionId = storedSessionId || runtimeSessionId
  const canReadTrace = Boolean(parentSessionId && activity.agentThreadId)

  const status = activity.kind ? copy.kinds[activity.kind] : copy.unknownKind

  const meta = [activity.model ? displayModelName(activity.model) : '', activity.reasoningEffort].filter(Boolean)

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
