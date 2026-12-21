import { useStore } from '@nanostores/react'
import { useMemo, useState } from 'react'

import { SubagentRow } from '@/app/agents'
import { DelegateRowView } from '@/components/assistant-ui/tool/delegate'
import { type DelegateRow } from '@/components/assistant-ui/tool/delegate-model'
import { SubagentDestinationControl } from '@/components/assistant-ui/tool/subagent-destination-control'
import { StatusSection } from '@/components/chat/status-section'
import { Codicon } from '@/components/ui/codicon'
import { GlyphSpinner } from '@/components/ui/glyph-spinner'
import { useI18n } from '@/i18n'
import { subagentRouteLabel } from '@/lib/subagent-route'
import { useSessionSlice } from '@/lib/use-session-slice'
import type { SubagentPopoverTask } from '@/store/session-subagent-summary'
import { $subagentDestination, setSubagentDestination } from '@/store/subagent-destination'
import { $subagentsBySession, subagentsForComposer, type SubagentProgress } from '@/store/subagents'

import { SubagentControls } from './subagent-controls'
import { buildSubagentSectionProjection, type SeedRowModel } from './subagent-section-model'
import { openSubagentSectionPanel } from './subagent-section-open'
import { LiveSubagentDetailRow, presentSubagentRow } from './subagent-section-rows'
import { SubagentTranscript } from './subagent-transcript'
import { useSessionWorktrees } from './use-session-worktrees'

interface SubagentSectionProps {
  defaultCollapsed?: boolean
  delegateRows?: readonly DelegateRow[]
  sessionId: null | string
  /** Durable roster count for the STORED conversation, used while the live
   *  runtime slice is still empty after a session switch. */
  seedCount?: number
  /** Live roster tasks from `$sessionSubagentSummaryById` for the same gap. */
  seedTasks?: readonly SubagentPopoverTask[]
  storedSessionId?: null | string
}

interface SeededSubagentSectionProps {
  defaultCollapsed?: boolean
  delegateRows?: readonly DelegateRow[]
  durableId: null | string
  runtimeBelongsToRoute: boolean
  seeded: boolean
  sessionId: null | string
  storedSessionId?: null | string
  summary?: { activeCount: number; tasks: readonly SubagentPopoverTask[] }
}

/** The shelf's subagent group for the routed chat: live rows when the runtime
 *  is bound, otherwise the stored summary's roster rows paint at 0ms. */
export function SeededSubagentSection({
  defaultCollapsed,
  delegateRows,
  durableId,
  runtimeBelongsToRoute,
  seeded,
  sessionId,
  storedSessionId,
  summary
}: SeededSubagentSectionProps) {
  return (
    <SubagentSection
      defaultCollapsed={defaultCollapsed}
      delegateRows={delegateRows}
      key={(runtimeBelongsToRoute ? sessionId : null) ?? durableId ?? 'subagents'}
      seedCount={seeded ? (summary?.activeCount ?? 0) : 0}
      seedTasks={seeded ? (summary?.tasks ?? []) : []}
      sessionId={runtimeBelongsToRoute ? sessionId : null}
      storedSessionId={storedSessionId}
    />
  )
}

/** A composer-local roster: never borrow the global Agents panel's scope. */
export function SubagentSection({
  defaultCollapsed,
  delegateRows = [],
  seedCount = 0,
  seedTasks = [],
  sessionId,
  storedSessionId
}: SubagentSectionProps) {
  const { t } = useI18n()
  const liveItems = useSessionSlice($subagentsBySession, sessionId)
  const items = useMemo(() => subagentsForComposer(liveItems), [liveItems])
  // The branch each child works on, from the conversation's checkout record (`session.worktrees`).
  // Polled here too: the coding row (and its chip) is hidden while the chat's own folder is no checkout.
  const worktrees = useSessionWorktrees(sessionId)
  const [selected, setSelected] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const destination = useStore($subagentDestination)
  const showRoster = destination !== 'card'
  const { canOpenPanel, count, delegateOnlyRows, hasLive, live, panelRows, rosterSeeds, singleNativeTarget } =
    buildSubagentSectionProjection({ delegateRows, items, seedCount, seedTasks, sessionId, showRoster })

  if (count === 0) {
    return null
  }

  const openPanel = () =>
    openSubagentSectionPanel({
      panelRows,
      runtimeId: sessionId,
      singleNativeTarget,
      storedSessionId,
      title: t.statusStack.subagents(count)
    })

  const branchOf = (id: string) => worktrees.findLast(row => row.subagent_id === id && row.branch)?.branch

  const row = (item: SubagentProgress) =>
    presentSubagentRow({
      t,
      model: {
        branch: branchOf(item.id) ?? undefined,
        expanded: selected === item.id,
        goal: item.goal,
        id: item.id,
        line: item.stream.at(-1)?.text || (item.status === 'queued' ? t.agents.queued : t.agents.waitingActivity),
        onActivate: () => setSelected(selected === item.id ? null : item.id),
        route: subagentRouteLabel(item.model, item.reasoningEffort, {
          model: t.settings.sections.model,
          effort: t.shell.modelOptions.effort,
          unknown: t.modelPicker.unknown
        }),
        startedAt: item.startedAt,
        status: item.status === 'queued' ? 'queued' : 'running'
      }
    })

  // No onActivate: a seed has no live control surface or transcript to open,
  // and opening one would query a runtime id this stack does not own yet.
  const seedRow = (seed: SeedRowModel) =>
    presentSubagentRow({
      t,
      model: {
        goal: seed.goal || t.statusStack.subagent,
        id: seed.id,
        line: seed.status === 'queued' ? t.agents.queued : t.agents.waitingActivity,
        startedAt: seed.startedAt > 0 ? seed.startedAt : undefined,
        status: seed.status
      }
    })

  const detail = live.find(item => item.id === selected)

  return (
    <div className="composer-no-drag min-w-0" data-slot="composer-subagents">
      <StatusSection
        accessory={
          <SubagentDestinationControl
            destination={destination}
            onChange={setSubagentDestination}
            onOpenPanel={openPanel}
            openDisabled={!canOpenPanel}
          />
        }
        collapsedIndicator={
          (hasLive || rosterSeeds.length > 0) && (
            <GlyphSpinner
              ariaLabel={
                live.some(item => item.status === 'running') || rosterSeeds.length > 0
                  ? t.agents.running
                  : t.agents.queued
              }
              className="text-(--ui-purple)"
              spinner="braille"
            />
          )
        }
        defaultCollapsed={defaultCollapsed}
        icon={<Codicon className="text-(--ui-purple)" name="agent" size="0.8rem" />}
        label={t.statusStack.subagents(count)}
      >
        {destination !== 'panel' && (
          <>
            <div className="max-h-[25vh] overflow-y-auto overscroll-y-auto">
              {items.map(item =>
                item.status === 'running' || item.status === 'queued' ? (
                  row(item)
                ) : (
                  <SubagentRow key={item.id} node={{ ...item, children: [] }} nowMs={Date.now()} />
                )
              )}
              {delegateOnlyRows.map(item => (
                <DelegateRowView
                  key={item.id}
                  owner={{ runtimeId: sessionId, storedSessionId: storedSessionId ?? null }}
                  row={item}
                />
              ))}
              {rosterSeeds.map(seedRow)}
            </div>
            {detail && sessionId && (
              <div
                className="status-subagent-detail max-h-[25vh] overflow-y-auto overscroll-y-auto pr-3 py-2"
                data-slot="composer-subagent-detail"
              >
                <SubagentControls
                  key={`${sessionId}:${detail.id}`}
                  sessionId={sessionId}
                  setText={text => setDrafts(previous => ({ ...previous, [detail.id]: text }))}
                  subagentId={detail.id}
                  text={drafts[detail.id] ?? ''}
                />
                <LiveSubagentDetailRow detail={detail} />
                <SubagentTranscript
                  key={`tail:${sessionId}:${detail.id}`}
                  sessionId={sessionId}
                  subagentId={detail.id}
                />
              </div>
            )}
          </>
        )}
      </StatusSection>
    </div>
  )
}
