'use client'

import { type FC, useEffect, useId, useRef, useState } from 'react'

import { SubagentRow } from '@/app/agents'
import { SubagentControls } from '@/app/chat/composer/status-stack/subagent-controls'
import { SubagentTranscript } from '@/app/chat/composer/status-stack/subagent-transcript'
import { Codicon } from '@/components/ui/codicon'
import { useViewedInterval } from '@/hooks/use-viewed-interval'
import { useI18n } from '@/i18n'
import { useSessionSlice } from '@/lib/use-session-slice'
import { $subagentsBySession } from '@/store/subagents'

import { openSubagentPane } from './subagent-panel'

/** Tabs truncate their label, so keep the front of a long goal rather than a whole paragraph. */
const MAX_TITLE_CHARS = 64

function paneTitle(goal: string, fallback: string): string {
  const text = goal.trim() || fallback

  return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1)}…` : text
}

/** A native Hermes child in a side-panel tab: the same live controls, row, and transcript tail the
 *  composer's subagent shelf renders, keyed by the OWNER session (what `subagent.tail` reads). */
export const NativeSubagentView: FC<{
  goal: string
  ownerSessionId: string
  subagentId: string
}> = ({ goal, ownerSessionId, subagentId }) => {
  const { t } = useI18n()
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const items = useSessionSlice($subagentsBySession, ownerSessionId)
  const item = items.find(row => row.id === subagentId)
  const running = item?.status === 'running' || item?.status === 'queued'
  const [nowMs, setNowMs] = useState(Date.now)
  const [draft, setDraft] = useState('')

  useViewedInterval(() => setNowMs(Date.now()), 1000, Boolean(running))

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  return (
    <section
      aria-labelledby={headingId}
      className="grid min-h-0 content-start gap-2 overflow-y-auto overscroll-y-contain p-3 text-left"
      data-native-subagent-panel=""
    >
      <h2
        className="text-sm font-semibold text-(--ui-text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
      >
        {item?.goal || goal || t.statusStack.subagent}
      </h2>
      {item && (
        <>
          <SubagentControls
            key={`${ownerSessionId}:${subagentId}`}
            sessionId={ownerSessionId}
            setText={setDraft}
            subagentId={subagentId}
            text={draft}
          />
          <SubagentRow node={{ ...item, children: [] }} nowMs={nowMs} />
        </>
      )}
      <SubagentTranscript key={`tail:${ownerSessionId}:${subagentId}`} sessionId={ownerSessionId} subagentId={subagentId} />
    </section>
  )
}

/** Open (or re-front) a native Hermes child's tab in the right-hand side panel. */
export function openNativeSubagentPanel({
  goal,
  ownerSessionId,
  subagentId
}: {
  goal: string
  ownerSessionId: string
  subagentId: string
}): void {
  openSubagentPane({
    id: `hermes:subagent:native:${ownerSessionId}:${subagentId}`,
    render: () => <NativeSubagentView goal={goal} ownerSessionId={ownerSessionId} subagentId={subagentId} />,
    tabLead: () => <Codicon name="agent" size="0.8125rem" />,
    title: paneTitle(goal, subagentId)
  })
}
