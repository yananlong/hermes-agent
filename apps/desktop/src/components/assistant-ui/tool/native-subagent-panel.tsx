'use client'

import { useStore } from '@nanostores/react'
import { type FC, useEffect, useId, useRef, useState } from 'react'

import { SubagentRow } from '@/app/agents'
import { SubagentControls } from '@/app/chat/composer/status-stack/subagent-controls'
import { SubagentTranscript } from '@/app/chat/composer/status-stack/subagent-transcript'
import { useSessionView } from '@/app/chat/session-view'
import { Button } from '@/components/ui/button'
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
 *  composer's subagent shelf renders. The OWNER session is read from the live view on every render
 *  (a re-home or a compression rotation moves it), and the child is named by its own session id, so
 *  a second open fronts this tab instead of stacking another one. */
export const NativeSubagentView: FC<{
  childSessionId: string
  close: () => void
  goal: string
  subagentId: string
}> = ({ childSessionId, close, goal, subagentId }) => {
  const { t } = useI18n()
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const ownerSessionId = useStore(useSessionView().$runtimeId) ?? ''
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
      <header className="flex min-w-0 items-start justify-between gap-2">
        <h2
          className="min-w-0 text-sm font-semibold text-(--ui-text-primary) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
        >
          {item?.goal || goal || t.statusStack.subagent}
        </h2>
        <Button onClick={close} size="xs" type="button" variant="secondary">
          {t.common.close}
        </Button>
      </header>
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
      {ownerSessionId && (
        <SubagentTranscript
          key={`tail:${ownerSessionId}:${subagentId}`}
          sessionId={ownerSessionId}
          storedFallback={{ parentSessionId: ownerSessionId, sessionId: childSessionId }}
          subagentId={subagentId}
        />
      )}
    </section>
  )
}

/** Open (or re-front) a native Hermes child's tab in the right-hand side panel. Keyed by the
 *  child's own session id — the parent's runtime id moves (re-home, compression), the child does
 *  not. */
export function openNativeSubagentPanel({
  childSessionId,
  goal,
  subagentId
}: {
  childSessionId: string
  goal: string
  subagentId: string
}): void {
  openSubagentPane({
    id: `hermes:subagent:native:${childSessionId}`,
    render: close => (
      <NativeSubagentView childSessionId={childSessionId} close={close} goal={goal} subagentId={subagentId} />
    ),
    tabLead: () => <Codicon name="agent" size="0.8125rem" />,
    title: paneTitle(goal, subagentId)
  })
}
