import { useStore } from '@nanostores/react'
import { AnimatePresence, motion, type Transition } from 'motion/react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'

import { blurComposerInput } from '@/app/chat/composer/focus'
import { useComposerSurfaceId } from '@/app/chat/composer/scope'
import { useSessionView } from '@/app/chat/session-view'
import { AGENTS_ROUTE } from '@/app/routes'
import type { SubmitTextOptions } from '@/app/session/hooks/use-prompt-actions/utils'
import { delegateRowsFromMessages } from '@/components/assistant-ui/tool/delegate-model'
import { composerDockCard } from '@/components/chat/composer-dock'
import { useFreeTierNoticeOwner } from '@/components/free-tier/notice-strip'
import { useSharedMetricsStripShown } from '@/components/shared-metrics/consent-strip'
import { useI18n } from '@/i18n'
import { codexSubagentActivitiesFromMessages, mergeCodexSubagentRoster } from '@/lib/codex-subagent-activity'
import { useSessionSlice, useStoreSelector } from '@/lib/use-session-slice'
import { cn } from '@/lib/utils'
import { $billingBlock } from '@/store/billing-block'
import {
  type ComposerStatusItem,
  dismissBackgroundProcess,
  groupStatusItems,
  type StatusGroup,
  stopBackgroundProcess
} from '@/store/composer-status'
import { $freeTierRoute, $freeTierStatus, freeTierStripPending } from '@/store/free-tier'
import { $interfaceMode, shownInMode, type Tiered } from '@/store/interface-mode'
import { $previewStatusBySession, dismissPreviewArtifact } from '@/store/preview-status'
import { $sessions, lineageAliases } from '@/store/session'
import { $sessionControlBySession, refreshSessionControl } from '@/store/session-control'
import { $sessionSubagentSummaryById } from '@/store/session-subagent-summary'
import { usePortalShell } from '@/store/shell-variant'
import { $subagentsBySession, subagentsForComposer } from '@/store/subagents'
import { $threadScrolledUpBySession } from '@/store/thread-scroll'
import { $retainedTodosBySession } from '@/store/todos'
import { openSessionInNewWindow } from '@/store/windows'

import { useAnimationsDisabled } from '../portal/portal-placeholder'

import { buildVisibleGroups, durableStatusTarget, useDurableStatusItems } from './durable-status'
import { PreviewStatusRow } from './preview-row'
import { useSessionValue } from './session-control-utils'
import { buildStatusSections } from './status-sections'
import { useSimpleTasks } from './tasks-running-line'
import { useBackgroundProcessSync } from './use-background-process-sync'
import { useSubagentSnapshot } from './use-subagent-snapshot'

// A localhost/loopback preview is only meaningful while its dev server is up, so
// we tie it to a live background process rather than persisting dismissals or
// letting dead URLs pile up. File previews (a real on-disk artifact) stand alone.
const isLocalhostPreview = (target: string): boolean => /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b/i.test(target)

// Background processes are tucked behind a disclosure in Simple mode. The
// subagent roster is part of the conversation and remains available in both modes.
const GROUP_TIER: Record<StatusGroup['type'], Tiered> = {
  goal: {},
  todo: {},
  subagent: {},
  background: { tier: 'advanced' }
}

/** The redesign's tray motion (HADESK-465): it grows up out of the composer in 340ms and folds
 *  back in 260ms, the fade always the shorter of the two, on a curve with no overshoot. */
const TRAY_MOTION = {
  collapse: { ease: [0.4, 0, 0.2, 1], height: 0.26, opacity: 0.16 },
  reveal: { ease: [0.25, 0.8, 0.25, 1], height: 0.34, opacity: 0.2 }
} as const

/** Instant when motion is off: Classic, the OS reduced-motion setting, or the app's animation pause. */
function trayTransition(phase: keyof typeof TRAY_MOTION, animate: boolean): Transition {
  if (!animate) {
    return { duration: 0 }
  }

  const { ease, height, opacity } = TRAY_MOTION[phase]

  return { height: { duration: height, ease: [...ease] }, opacity: { duration: opacity, ease: 'easeOut' } }
}

interface ComposerStatusStackProps {
  onSubmit?: (value: string, options?: SubmitTextOptions) => Promise<boolean> | boolean
  /** The queue, built by the composer (it owns the queue's callbacks). */
  queue: ReactNode
  sessionId: null | string
}

/**
 * The status "sink" above the composer: one card (the queue's chrome) holding
 * every session-scoped status — subagents, background tasks, queue — grouped by
 * type and separated by light dividers. Collapses to nothing when empty.
 */
export function ComposerStatusStack({ onSubmit, queue, sessionId }: ComposerStatusStackProps) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const view = useSessionView()
  const messages = useStore(view.$messages)
  const storedSessionId = useStore(view.$storedId)
  const transcriptStoredId = useStore(view.$transcriptStoredId)
  const statusTarget = durableStatusTarget(view.kind, location.pathname, storedSessionId, sessionId)
  const durableId = statusTarget.durableId
  const interfaceMode = useStore($interfaceMode)
  const shown = useMemo(() => shownInMode(interfaceMode), [interfaceMode])
  // Subscribe to THIS session's slice only; both maps churn on other
  // sessions' activity, and the durable stored-id projection covers the
  // rebind gap where the route names a chat whose runtime is not bound yet.
  const { actionSessionId, items, seededSubagents } = useDurableStatusItems(sessionId, statusTarget)
  const liveSubagents = useSessionSlice($subagentsBySession, actionSessionId)
  const subagentRows = useMemo(() => subagentsForComposer(liveSubagents), [liveSubagents])
  const transcriptBelongsToRoute = Boolean(actionSessionId || (durableId && transcriptStoredId === durableId))
  const codexTranscriptBelongsToRoute = useStoreSelector($sessions, sessions =>
    Boolean(
      actionSessionId &&
      (durableId
        ? transcriptStoredId && lineageAliases(durableId, sessions).includes(transcriptStoredId)
        : !transcriptStoredId)
    )
  )
  const delegateRows = useMemo(
    () => (transcriptBelongsToRoute ? delegateRowsFromMessages(messages, subagentRows) : []),
    [messages, subagentRows, transcriptBelongsToRoute]
  )
  const subagentSummary = useStoreSelector($sessionSubagentSummaryById, map => (durableId ? map[durableId] : undefined))
  const retainedTodos = useSessionSlice($retainedTodosBySession, sessionId)
  const busy = useStore(view.$busy)
  const previews = useSessionSlice($previewStatusBySession, sessionId)
  const controlEntry = useSessionValue($sessionControlBySession, sessionId)

  const surfaceId = useComposerSurfaceId()
  const scrollSessionId = sessionId ?? surfaceId

  const scrolledUp = useStoreSelector($threadScrolledUpBySession, map =>
    Boolean(scrollSessionId && map[scrollSessionId])
  )

  const billing = useStore($billingBlock)
  const freeTierStatus = useStore($freeTierStatus)
  const freeTierRoute = useStore($freeTierRoute)
  // One claimed owner across every mounted composer, so a split view shows the
  // notice once — and a non-owning stack adds no empty row to its card.
  const ownsFreeTierNotice = useFreeTierNoticeOwner()
  const freeTierNotice = ownsFreeTierNotice && freeTierStripPending(freeTierStatus, freeTierRoute)
  // Same single owner, one offer at a time: the metrics question waits for the free-tier notice.
  const sharedMetricsOffer = useSharedMetricsStripShown(ownsFreeTierNotice && !freeTierNotice)

  const isStructuredSupported = controlEntry?.capability === 'supported'

  // Every group, before the shelf decides what to SHOW: whether a dev server is
  // running is a fact about the session (it keeps its localhost preview chip
  // alive) even when Simple keeps the background group itself off screen.
  const allGroups = useMemo(() => groupStatusItems(items), [items])

  const groupShown = useMemo(() => (type: StatusGroup['type']) => shown(GROUP_TIER[type]), [shown])

  const tasks = useSimpleTasks({
    actionSessionId,
    allGroups,
    durableId,
    groupShown,
    seededSubagents,
    sessionId,
    subagentSummary
  })

  const hasRunningBackground = tasks.runningBackground > 0

  const groups = useMemo(
    () =>
      buildVisibleGroups(allGroups, {
        seededSubagents,
        shown: tasks.showGroup,
        structuredSupported: isStructuredSupported,
        subagentSummary
      }),
    [allGroups, isStructuredSupported, seededSubagents, subagentSummary, tasks.showGroup]
  )

  // Hydrate always (delegate cards and session dots read the same store after
  // a reload); keep POLLING only while live subagents exist for this session.
  const codexRoster = useSubagentSnapshot(actionSessionId, tasks.pollSubagents, durableId)
  const codexActivities = useMemo(
    () =>
      mergeCodexSubagentRoster(
        codexRoster,
        codexTranscriptBelongsToRoute ? codexSubagentActivitiesFromMessages(messages) : []
      ),
    [codexRoster, codexTranscriptBelongsToRoute, messages]
  )

  useBackgroundProcessSync(sessionId, hasRunningBackground, storedSessionId)

  useEffect(() => {
    if (sessionId) {
      void refreshSessionControl(sessionId)
    }
  }, [sessionId])

  // Drop localhost previews once no dev server is left running — that's what made
  // dead `localhost:5174` chips stick around. On-disk file previews are kept.
  const visiblePreviews = previews.filter(item => hasRunningBackground || !isLocalhostPreview(item.target))

  const onDismissStatus = actionSessionId ? (id: string) => dismissBackgroundProcess(actionSessionId, id) : undefined
  const onStopStatus = actionSessionId ? (id: string) => void stopBackgroundProcess(actionSessionId, id) : undefined

  const openAgents = () => navigate(AGENTS_ROUTE)

  const openSubagent = (item: ComposerStatusItem) =>
    item.sessionId
      ? void openSessionInNewWindow(item.sessionId, { watch: true, parentSessionId: storedSessionId ?? sessionId })
      : openAgents()

  const previewRows =
    visiblePreviews.length > 0 && sessionId
      ? visiblePreviews.map(item => (
          <PreviewStatusRow
            item={item}
            key={item.id}
            onDismiss={id => dismissPreviewArtifact(sessionId, id, storedSessionId ?? sessionId)}
          />
        ))
      : []

  const sections = buildStatusSections({
    actionSessionId,
    billing,
    busy,
    codexActivities,
    controlEntry,
    delegateRows,
    durableId,
    freeTierNotice,
    groups,
    onDismissStatus,
    onStopStatus,
    onSubmit,
    openSubagent,
    previewRows,
    queue,
    retainedTodos,
    seededSubagents,
    sessionId,
    sharedMetricsOffer,
    storedSessionId,
    subagentSummary,
    subagentRows,
    tasks,
    t,
    transcriptStoredId
  })

  // Micro actions are the TOP-MOST thing in the whole overlay lane — above the
  // status card, above the billing wall, above everything. They're the only
  // rows up here you press instead of read, so nothing may ever stack on top
  // of them. Rendered outside the card (below) so the pills float.

  // No height to publish: the stack is an in-flow child of the composer dock,
  // so the dock's own measurement (--composer-measured-height) already covers
  // it and the thread clears both with one number.
  return (
    <StatusTray outputs={previewRows.length > 0} scrolledUp={scrolledUp} sections={sections} sessionId={sessionId} />
  )
}

interface StatusTrayProps {
  /** Whether an agent output is among the rows: only that earns the grow and fold. */
  outputs: boolean
  scrolledUp: boolean
  sections: { key: string; node: ReactNode }[]
  sessionId: null | string
}

/**
 * A tray that empties without motion must leave in the same render, not linger a frame while
 * `AnimatePresence` plays a zero-length exit: bumping the epoch remounts the presence with the tray
 * already gone. A tray whose last present render animated keeps its epoch, so it folds.
 */
function useInstantExitEpoch(present: boolean, animate: boolean): number {
  const [seen, setSeen] = useState({ animated: animate, epoch: 0, present })

  if (present !== seen.present || (present && animate !== seen.animated)) {
    const instantExit = !present && !seen.animated
    setSeen({ animated: present ? animate : seen.animated, epoch: seen.epoch + (instantExit ? 1 : 0), present })
  }

  return seen.epoch
}

/**
 * In flow in the dock column, directly above the composer. The dock is bottom-anchored, so the tray
 * grows upward over the thread without needing to be positioned, and it shares the dock's left edge
 * for free. Collapses to nothing when every status is empty.
 *
 * Only an agent output animates: the queue flashes in for a frame on every send, and animating that
 * turned a blink into a ~400ms flicker. The exit reads `outputs` from the last render the tray was
 * present in, so dismissing the last output folds it. Keyed by session: a chat switch is
 * navigation, which never animates, so the tray of the chat you land on is simply there.
 */
function StatusTray({ outputs, scrolledUp, sections, sessionId }: StatusTrayProps) {
  const portal = usePortalShell()
  const motionOff = useAnimationsDisabled()
  const animate = portal && !motionOff && outputs
  const present = sections.length > 0
  const epoch = useInstantExitEpoch(present, animate)

  return (
    <AnimatePresence initial={false} key={`${sessionId ?? ''}:${epoch}`}>
      {present && (
        <motion.div
          animate={{ height: 'auto', opacity: 1, transition: trayTransition('reveal', animate) }}
          className="flex max-h-[40vh] min-h-0 flex-col overflow-hidden"
          data-slot="composer-status-stack"
          exit={{ height: 0, opacity: 0, transition: trayTransition('collapse', animate) }}
          initial={animate ? { height: 0, opacity: 0 } : false}
          key="tray"
          onPointerDownCapture={() => blurComposerInput()}
        >
          <StatusTrayCard scrolledUp={scrolledUp} sections={sections} />
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * The card paints the shared --composer-fill (rest / scrolled / focused all
 * match the composer surface by construction); on scroll we only ghost the
 * CONTENT, since element opacity on the card would kill the blur. Rounded top,
 * square bottom; the bottom border is TRANSPARENT: the composer surface's
 * visible top border (which sits at a higher z) is the single shared seam, so
 * the two read as one fused capsule.
 */
function StatusTrayCard({
  scrolledUp,
  sections
}: {
  scrolledUp: boolean
  sections: { key: string; node: ReactNode }[]
}) {
  return (
    <div
      className={cn(
        composerDockCard('top'),
        // Inset (mx-2) so the stack reads slightly narrower than the composer
        // surface below it: the classic look. The redesign joins it edge to edge.
        'mx-2 flex min-h-0 max-h-[inherit] shrink flex-col overflow-hidden rounded-b-none border-b border-b-transparent'
      )}
    >
      <div className="min-h-0 overflow-y-auto overscroll-y-contain" data-slot="status-stack-scroll">
        <div
          className={cn(
            'transition-opacity duration-200 ease-out',
            scrolledUp
              ? 'opacity-30 group-hover/composer-dock:opacity-100 group-focus-within/composer-dock:opacity-100'
              : 'opacity-100'
          )}
          data-slot="status-stack-content"
        >
          {sections.map(section => (
            <div data-slot="status-stack-section" key={section.key}>
              {section.node}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
