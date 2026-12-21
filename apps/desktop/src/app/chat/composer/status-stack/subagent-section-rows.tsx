import { useState } from 'react'

import { SubagentRow } from '@/app/agents'
import { ActivityTimerText } from '@/components/chat/activity-timer-text'
import { StatusRow } from '@/components/chat/status-row'
import { GlyphSpinner } from '@/components/ui/glyph-spinner'
import { OverflowTip } from '@/components/ui/tooltip'
import { useViewedInterval } from '@/hooks/use-viewed-interval'
import type { Translations } from '@/i18n'
import type { SubagentProgress } from '@/store/subagents'

function ElapsedSince({ startedAt }: { startedAt: number }) {
  const [nowMs, setNowMs] = useState(Date.now)
  useViewedInterval(() => setNowMs(Date.now()), 1000, true)

  return (
    <ActivityTimerText
      className="shrink-0 text-[0.65rem]"
      seconds={Math.max(0, Math.floor((nowMs - startedAt) / 1000))}
    />
  )
}

export function LiveSubagentDetailRow({ detail }: { detail: SubagentProgress }) {
  const [nowMs, setNowMs] = useState(Date.now)
  useViewedInterval(() => setNowMs(Date.now()), 1000, true)

  return <SubagentRow node={{ ...detail, children: [] }} nowMs={nowMs} />
}

export interface PresentSubagentRowModel {
  branch?: string
  expanded?: boolean
  goal: string
  id: string
  line: string
  onActivate?: () => void
  route?: string
  startedAt?: number
  status: 'queued' | 'running'
}

export function presentSubagentRow({
  model,
  t
}: {
  model: PresentSubagentRowModel
  t: Translations
}) {
  return (
    <StatusRow
      expanded={model.expanded}
      key={model.id}
      leading={
        <GlyphSpinner
          ariaLabel={model.status === 'queued' ? t.agents.queued : t.agents.running}
          className="text-(--ui-purple)"
          spinner="braille"
        />
      }
      onActivate={model.onActivate}
      trailing={
        model.branch === undefined && model.startedAt === undefined ? undefined : (
          <>
            {model.branch && (
              <span
                className="max-w-32 shrink truncate text-[0.65rem] text-(--ui-text-tertiary)"
                data-slot="composer-subagent-branch"
              >
                {model.branch}
              </span>
            )}
            {model.startedAt !== undefined && <ElapsedSince startedAt={model.startedAt} />}
          </>
        )
      }
      trailingVisible
    >
      <span className="min-w-0 flex-1">
        <OverflowTip label={model.goal}>
          <span className="block truncate text-xs text-(--ui-text-primary)">{model.goal}</span>
        </OverflowTip>
        <span className="block truncate text-[0.68rem] text-(--ui-text-tertiary)">{model.line}</span>
        {model.route && <span className="block truncate text-[0.68rem] text-(--ui-text-tertiary)">{model.route}</span>}
      </span>
    </StatusRow>
  )
}
