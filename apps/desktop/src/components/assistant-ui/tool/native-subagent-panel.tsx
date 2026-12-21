'use client'

import { type FC, useEffect, useId, useRef, useState } from 'react'

import { SubagentRow } from '@/app/agents'
import { SubagentControls } from '@/app/chat/composer/status-stack/subagent-controls'
import { SubagentTranscript } from '@/app/chat/composer/status-stack/subagent-transcript'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useViewedInterval } from '@/hooks/use-viewed-interval'
import { useI18n } from '@/i18n'
import { subagentRouteLabel } from '@/lib/subagent-route'
import { useSessionSlice } from '@/lib/use-session-slice'
import { type SubagentPaneOwner, useOwnerStoredSessionId } from '@/store/subagent-pane-owner'
import { $subagentsBySession } from '@/store/subagents'

import { type DelegateRow, mergeDelegateRowIdentity } from './delegate-model'
import { openSubagentPane } from './subagent-panel'

/** Tabs truncate their label, so keep the front of a long goal rather than a whole paragraph. */
const MAX_TITLE_CHARS = 64

function paneTitle(goal: string, fallback: string): string {
  const text = goal.trim() || fallback

  return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1)}…` : text
}

/** A native Hermes child in a side-panel tab: the same live controls, row, and transcript tail the
 *  composer's subagent shelf renders. The OWNER is the chat that opened the tab, captured with the
 *  tab: the panel lives outside every chat tile, so reading the live view here would address
 *  whichever chat is focused now. The child is named by its own session id, so a second open
 *  fronts this tab instead of stacking another one. */
export const NativeSubagentView: FC<{
  childSessionId: string
  close: () => void
  goal: string
  model?: string
  owner: SubagentPaneOwner
  provider?: string
  reasoningEffort?: string
  routeAuthoritative?: boolean
  routeFinal?: boolean
  subagentId: string
}> = ({ childSessionId, close, goal, model, owner, provider, reasoningEffort, routeAuthoritative, routeFinal, subagentId }) => {
  const { t } = useI18n()
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const ownerSessionId = owner.runtimeId ?? ''
  const ownerStoredSessionId = useOwnerStoredSessionId(owner)
  const items = useSessionSlice($subagentsBySession, ownerSessionId)
  const item = items.find(row => row.id === subagentId)
  const capturedRow: DelegateRow | undefined =
    routeAuthoritative || model !== undefined || provider !== undefined || reasoningEffort !== undefined
      ? {
          activity: [],
          goal,
          id: subagentId,
          model,
          provider,
          reasoningEffort,
          routeAuthoritative,
          status: routeFinal ? 'completed' : 'running'
        }
      : undefined
  const liveRow: DelegateRow | undefined = item
    ? {
        activity: [],
        goal: item.goal,
        id: item.id,
        model: item.model,
        provider: item.provider,
        reasoningEffort: item.reasoningEffort,
        routeAuthoritative: item.routeAuthoritative,
        status: item.status
      }
    : undefined
  const identity = capturedRow && liveRow ? mergeDelegateRowIdentity(capturedRow, liveRow) : undefined
  const displayItem = item && identity ? { ...item, ...identity } : item
  const running = displayItem?.status === 'running' || displayItem?.status === 'queued'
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
          {displayItem?.goal || goal || t.statusStack.subagent}
        </h2>
        <Button onClick={close} size="xs" type="button" variant="secondary">
          {t.common.close}
        </Button>
      </header>
      {!item && (
        <div
          className="text-xs text-(--ui-text-tertiary)"
          data-slot="native-subagent-route"
        >
          {subagentRouteLabel(model, reasoningEffort, {
            model: t.settings.sections.model,
            effort: t.shell.modelOptions.effort,
            unknown: t.modelPicker.unknown
          })}
        </div>
      )}
      {item && (
        <>
          <SubagentControls
            key={`${ownerSessionId}:${subagentId}`}
            sessionId={ownerSessionId}
            setText={setDraft}
            subagentId={subagentId}
            text={draft}
          />
          <SubagentRow node={{ ...displayItem!, children: [] }} nowMs={nowMs} />
        </>
      )}
      {ownerSessionId && (
        <SubagentTranscript
          key={`tail:${ownerSessionId}:${subagentId}`}
          sessionId={ownerSessionId}
          storedFallback={{ parentSessionId: ownerStoredSessionId || ownerSessionId, sessionId: childSessionId }}
          subagentId={subagentId}
        />
      )}
    </section>
  )
}

/** Open (or re-front) a native Hermes child's tab in the right-hand side panel. Keyed by the
 *  child's own session id — the parent's runtime id moves (re-home, compression), the child does
 *  not. `owner` is the chat that opened the tab, captured here so the panel never reads whichever
 *  chat is focused when it re-renders. */
export function openNativeSubagentPanel({
  childSessionId,
  goal,
  model,
  owner,
  provider,
  reasoningEffort,
  routeAuthoritative,
  routeFinal,
  subagentId
}: {
  childSessionId: string
  goal: string
  model?: string
  owner: SubagentPaneOwner
  provider?: string
  reasoningEffort?: string
  routeAuthoritative?: boolean
  routeFinal?: boolean
  subagentId: string
}): void {
  openSubagentPane({
    id: `hermes:subagent:native:${childSessionId}`,
    render: close => (
      <NativeSubagentView
        childSessionId={childSessionId}
        close={close}
        goal={goal}
        model={model}
        owner={owner}
        provider={provider}
        reasoningEffort={reasoningEffort}
        routeAuthoritative={routeAuthoritative}
        routeFinal={routeFinal}
        subagentId={subagentId}
      />
    ),
    tabLead: () => <Codicon name="agent" size="0.8125rem" />,
    title: paneTitle(goal, subagentId)
  })
}
