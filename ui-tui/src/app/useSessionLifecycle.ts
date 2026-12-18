import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

import type { ScrollBoxHandle } from '@hermes/ink'
import { evictInkCaches } from '@hermes/ink'
import type { InflightTurn, SessionResumeResult, Usage } from '@hermes/shared/gateway-events'
import type {
  SessionActivateResponse,
  SessionCloseResponse,
  SessionCreateResponse,
  SessionDetachResponse,
  SessionInfo,
  SessionTitleResponse,
  SetupStatusResponse
} from '@hermes/shared/gateway-types'
import { type RefObject, useCallback, useEffect, useMemo, useRef } from 'react'

import { STARTUP_WORKSPACE_CWD } from '../config/env.js'
import { buildSetupRequiredSections, setupRequiredTitle } from '../content/setup.js'
import { toLinkedHistoryMessages } from '../domain/linkedHistoryMessages.js'
import { introMsg, toTranscriptMessages } from '../domain/messages.js'
import { ZERO } from '../domain/usage.js'
import { type GatewayClient } from '../gatewayClient.js'
import { t } from '../i18n/runtime.js'
import { launchRouteServes, localCreationOptions } from '../launchOptions.js'
import { migratePendingInputs } from '../lib/pendingInputs.js'
import { markSessionPersisted } from '../lib/programResume.js'
import { asRpcResult } from '../lib/rpc.js'
import type { Msg, PanelSection } from '../types.js'

import { noteBackgroundHandoff } from './backgroundSessionNotices.js'
import { applyConnectionRequest, clearConnectionOperation } from './connectionOperationStore.js'
import type { ComposerActions, GatewayRpc, StateSetter } from './interfaces.js'
import { type HistoryRequest, linkedHistoryPage, LinkedHistoryWindow } from './linkedHistory.js'
import { patchOverlayState } from './overlayStore.js'
import { markCorrectionShown } from './pendingBubbles.js'
import { scheduleResumeScrollToBottom } from './sessionResumeView.js'
import { renameCanonicalSession } from './slash/canonicalSessionCommands.js'
import { captureDestination } from './submissionDestination.js'
import { turnController } from './turnController.js'
import { patchTurnState } from './turnStore.js'
import { getUiState, patchUiState } from './uiStore.js'
import { describeCredentialWarning, describeRpcError } from './userMessages.js'

export { refreshSessionView, scheduleResumeScrollToBottom } from './sessionResumeView.js'

const usageFrom = (info: null | SessionInfo): Usage => (info?.usage ? { ...ZERO, ...info.usage } : ZERO)

/**
 * The newest-first native window for a just-attached linked session, plus the
 * one honest line a failed read prints instead of blocking the attach.
 *
 * Both attach paths (`session.resume` and `session.activate`) answer the same
 * `linked_codex` marker, and Codex being unavailable is a normal state (it may
 * be running elsewhere, or not at all) — so neither path may turn a failed
 * native read into a refused resume.
 */
const openLinkedWindow = async (
  request: HistoryRequest,
  sessionId: string
): Promise<{ error: string; window: LinkedHistoryWindow }> => {
  const window = new LinkedHistoryWindow(request, sessionId)

  try {
    await window.loadInitial(await linkedHistoryPage(request, sessionId))
  } catch (error) {
    return {
      error: t('session.linked.historyUnavailable', error instanceof Error ? error.message : String(error)),
      window
    }
  }

  return { error: '', window }
}

/**
 * The rows an attach publishes for one snapshot: the native window for a
 * linked pointer (plus its one-line read failure), the snapshot's own messages
 * otherwise, then the live in-flight tail.
 *
 * Typed against the two fields it reads, not a whole response shape:
 * `session.resume` and `session.activate` both answer these but disagree on
 * `message_count` (optional on activate), and this helper never reads it.
 */
const attachedTranscript = (
  r: Pick<SessionResumeResult, 'inflight' | 'messages'>,
  opened: null | { error: string; window: LinkedHistoryWindow },
  isLinked: boolean
) => {
  const durable = isLinked ? toLinkedHistoryMessages(opened?.window.rows ?? []) : toTranscriptMessages(r.messages)

  return [
    ...durable,
    ...(opened?.error ? [{ role: 'system' as const, text: opened.error }] : []),
    ...liveSessionInflightMessages(r.inflight, durable)
  ]
}

/** True when a linked attach awaited long enough for another attach to supersede it. */
const staleLinkedAttach = (isLinked: boolean, flight: number, current: number) =>
  isLinked && flight !== current

const statusFromLiveSession = (status?: string, running = false) => {
  if (status === 'waiting') {
    return t('session.status.waitingForInput')
  }

  if (status === 'starting') {
    return t('session.status.startingAgent')
  }

  return running || status === 'working' ? 'running…' : 'ready'
}

/** Session-start notices, in their original order: credential, config, then the caller's message. */
const reportNewSessionNotices = (info: null | SessionInfo, msg: string | undefined, sys: (text: string) => void) => {
  if (info?.credential_warning) {
    sys(`warning: ${describeCredentialWarning(info.credential_warning)}`)
  }

  if (info?.config_warning) {
    sys(`warning: ${info.config_warning}`)
  }

  if (msg) {
    sys(msg)
  }
}

// Session id -> the storage cause once one of its replies was not saved (message.complete). Kept
// for the process so a later write of the same session (reconnect, resume) still carries it.
const unsavedCauses = new Map<string, string>()

// `unsaved` reaches the shell epilogue, which then offers no resume command that would come back
// without that reply.
export const writeActiveSessionFile = (
  sessionId: null | string,
  file = process.env.HERMES_TUI_ACTIVE_SESSION_FILE,
  unsaved: null | string = null
) => {
  if (!sessionId) {
    return
  }

  if (unsaved) {
    unsavedCauses.set(sessionId, unsaved)
  }

  const cause = unsavedCauses.get(sessionId)

  if (!file) {
    return
  }

  try {
    writeFileSync(file, JSON.stringify(cause ? { session_id: sessionId, unsaved: cause } : { session_id: sessionId }), {
      mode: 0o600
    })
  } catch {
    // Best-effort shell epilogue hint only; never break live session changes.
  }
}

/** An accepted mid-turn correction's arrival boundary on a legacy live turn: the rows a
 *  resume rebuilds (each correction's sealed pre-boundary assistant text, then the
 *  correction itself, in arrival order) and the post-boundary tail the streaming buffer
 *  continues from. `correction_offsets` (assistant chars already streamed when each
 *  correction landed) carry the boundary; when the pairing is not trustworthy (an older
 *  gateway) the corrections still render as user rows following the prompt — the exact
 *  boundary is unknowable, but the words stay visible instead of vanishing. */
export interface InflightCorrectionPlan {
  rows: Array<{ role: 'assistant' | 'user'; text: string }>
  tail: string
  /** Journal tickets this snapshot account for: their words are either already durable in
   *  history or painted by `rows`. A held/replayed `accepted` frame for any of them is a
   *  duplicate of what this snapshot already shows. Empty when the gateway sent no ids. */
  correctionIds: string[]
}

/** How many LEADING journal corrections already have their durable user row in *messages*.
 *  Corrections persist in arrival order, so only a prefix of the journal can be on disk. A
 *  durable row counts only when the projection tagged it as a correction row
 *  (`correction: true` — a steer row's `display_kind`, a redirect row's interrupted-response
 *  sidecar): an ordinary user row is the turn's opening prompt and a boundary, even when its
 *  text happens to equal the correction's words. Comparing text alone let a correction that
 *  repeated the prompt disappear on resume. */
export const persistedCorrectionPrefix = (corrections: string[], messages: Msg[] = []): number => {
  if (!corrections.length || !messages.length) {
    return 0
  }

  const run: string[] = []

  for (let index = messages.length - 1; index >= 0 && run.length < corrections.length; index -= 1) {
    const message = messages[index]!

    if (message.role === 'assistant') {
      continue
    }

    if (message.role === 'user' && message.correction === true) {
      run.unshift(String(message.text ?? '').trim())

      continue
    }

    break
  }

  for (let length = Math.min(corrections.length, run.length); length > 0; length -= 1) {
    const tail = run.slice(run.length - length)

    if (corrections.slice(0, length).every((text, index) => tail[index] === text)) {
      return length
    }
  }

  return 0
}

/** Journal tickets parallel to `corrections`, or [] when the snapshot is not aligned. */
const snapshotCorrectionIds = (inflight?: null | InflightTurn): string[] => {
  const texts = inflight?.corrections ?? []
  const raw = inflight?.correction_ids

  if (!Array.isArray(raw) || raw.length !== texts.length) {
    return []
  }

  return raw.every(id => typeof id === 'string' && id.length > 0) ? raw.map(id => String(id)) : []
}

export const planInflightCorrections = (inflight?: null | InflightTurn, messages: Msg[] = []): InflightCorrectionPlan => {
  const assistant = String(inflight?.assistant ?? '')
  const all = (inflight?.corrections ?? []).map(text => String(text ?? '').trim()).filter(Boolean)
  const correctionIds = snapshotCorrectionIds(inflight)
  // A dropped blank entry would misalign texts and tickets; claim no ids for such a snapshot.
  const ids = correctionIds.length === (inflight?.corrections ?? []).length && all.length === correctionIds.length
    ? correctionIds
    : []
  const persisted = persistedCorrectionPrefix(all, messages)
  const corrections = all.slice(persisted)
  const rawOffsets = inflight?.correction_offsets
  const paired =
    rawOffsets?.length === all.length &&
    rawOffsets.every(offset => typeof offset === 'number' && offset >= 0)

  if (!corrections.length) {
    // Everything the journal carries is already on disk: history alone rebuilds the turn.
    return { correctionIds: ids, rows: [], tail: assistant }
  }

  if (!paired) {
    return { correctionIds: ids, rows: corrections.map(text => ({ role: 'user' as const, text })), tail: assistant }
  }

  // The persisted prefix's own boundary is where this projection starts: the assistant text
  // before it is durable history too, so it must not be painted again from the tail.
  const shift = persisted > 0 ? rawOffsets![persisted - 1]! : 0
  const offsets = rawOffsets!.slice(persisted).map(offset => offset - shift)
  const remaining = assistant.slice(shift)
  const rows: InflightCorrectionPlan['rows'] = []
  let cursor = 0

  for (const [index, text] of corrections.entries()) {
    // Clamp like the desktop projection: offsets never move backwards past content
    // already sealed, nor beyond the snapshot's own text.
    const boundary = Math.min(Math.max(offsets[index]!, cursor), remaining.length)
    const segment = remaining.slice(cursor, boundary)

    if (segment.trim()) {
      rows.push({ role: 'assistant', text: segment })
    }

    rows.push({ role: 'user', text })
    cursor = boundary
  }

  return { correctionIds: ids, rows, tail: remaining.slice(cursor) }
}

export const liveSessionInflightMessages = (inflight?: null | InflightTurn, messages: Msg[] = []): Msg[] => {
  const user = String(inflight?.user ?? '').trim()
  const plan = planInflightCorrections(inflight, messages)

  // The snapshot's corrections are on screen now (durable rows or the rows below). Their
  // tickets are the identity that makes a buffered `accepted` frame for the same
  // correction — accepted between the attach watermark and the journal read — a no-op.
  for (const id of plan.correctionIds) {
    markCorrectionShown(id)
  }

  return toTranscriptMessages([
    ...(user
      ? [{
          role: 'user',
          text: user,
          ...(inflight?.display_kind ? { display_kind: inflight.display_kind } : {}),
          ...(inflight?.display_metadata ? { display_metadata: inflight.display_metadata } : {})
        }]
      : []),
    ...plan.rows
  ])
}

export const hydrateLiveSessionInflight = (inflight?: null | InflightTurn, messages: Msg[] = []) => {
  const tail = planInflightCorrections(inflight, messages).tail

  if (!tail && !inflight?.streaming) {
    return
  }

  turnController.hydrateStreamingText(tail)
}

export const signalFreshSessionBoundary = (
  previousSid: null | string,
  nextSid: null | string,
  onFreshSessionStarted?: (sessionId: string) => void
) => {
  if (!previousSid || !nextSid || previousSid === nextSid || !onFreshSessionStarted) {
    return false
  }

  onFreshSessionStarted(nextSid)

  return true
}

const trimTail = (items: Msg[]) => {
  const q = [...items]

  while (q.at(-1)?.role === 'assistant' || q.at(-1)?.role === 'tool') {
    q.pop()
  }

  if (q.at(-1)?.role === 'user') {
    q.pop()
  }

  return q
}

type CanonicalEndReason = 'tui_close' | 'tui_shutdown'

export interface UseSessionLifecycleOptions {
  colsRef: { current: number }
  composerActions: ComposerActions
  gw: GatewayClient
  onFreshSessionStarted?: (sessionId: string) => void
  panel: (title: string, sections: PanelSection[]) => void
  rpc: GatewayRpc
  scrollRef: RefObject<null | ScrollBoxHandle>
  setLinkedHistoryMode?: (linked: boolean) => void
  setHistoryItems: StateSetter<Msg[]>
  setLastUserMsg: StateSetter<string>
  setSessionStartedAt: StateSetter<number>
  setStickyPrompt: StateSetter<string>
  setVoiceProcessing: StateSetter<boolean>
  setVoiceRecording: StateSetter<boolean>
  sys: (text: string) => void
}

/** The subscription a view hands back when it leaves *sid*. A session left mid-turn while it stays
 * live (`/new`, the switcher) keeps working in the background and keeps this view's subscription:
 * the owner asks its questions (clarify, sudo, secret, vault) only while a viewer is attached and
 * settles them as unanswered otherwise, so they must stay routed here until the user answers. */
function releasedOnLeave(sid: null | string, held: Map<string, string>, staysLive: boolean): string | undefined {
  if (!sid) {
    return undefined
  }

  if (staysLive && getUiState().busy) {
    noteBackgroundHandoff(sid)

    return undefined
  }

  return held.get(sid)
}

export function useSessionLifecycle(opts: UseSessionLifecycleOptions) {
  const {
    colsRef,
    composerActions,
    gw,
    onFreshSessionStarted,
    panel,
    rpc,
    scrollRef,
    setLinkedHistoryMode,
    setHistoryItems,
    setLastUserMsg,
    setSessionStartedAt,
    setStickyPrompt,
    setVoiceProcessing,
    setVoiceRecording,
    sys
  } = opts

  // Plugin on_session_finalize text comes back on the close result and is shown as system lines (never a
  // model turn). `deferMessages`: the caller resets the transcript next and shows them itself afterwards.
  // A canonical session is the gateway's: the view detaches, it never closes the owner's session.
  const closeSession = useCallback(
    async (targetSid?: null | string, deferMessages = false) => {
      const closed =
        targetSid && !gw.isCanonical ? await rpc<SessionCloseResponse>('session.close', { session_id: targetSid }) : null

      if (!deferMessages) {
        closed?.messages?.forEach(message => sys(message))
      }

      return closed
    },
    [gw.isCanonical, rpc, sys]
  )

  const cancelResumeScrollRef = useRef<null | (() => void)>(null)
  const attachmentFlight = useRef(0)
  const linkedHistory = useRef<null | { sessionId: string; window: LinkedHistoryWindow; loading: boolean }>(null)
  // Bumped by every linked-window reset/switch: a page that resolves afterwards is dropped instead
  // of splicing into a different session's transcript (out-of-order responses never win).
  const linkedHistoryGeneration = useRef(0)
  const anchorTimers = useRef(new Set<ReturnType<typeof setTimeout>>())
  const keepLinkedHistory = (opened: null | { window: LinkedHistoryWindow }, sessionId: string) => {
    if (opened) {
      linkedHistory.current = { sessionId, window: opened.window, loading: false }
    }
  }
  const pendingAttachments = useRef(new Set<number>())
  const canonicalSubscriptions = useRef(new Map<string, string>())
  const canonicalDetachFlights = useRef(new Map<string, Promise<void>>())
  const staleAttachments = useRef(new Map<string, { session_id: string; subscription_id: string }>())

  // `endReason`: main's `session.close` stamp for a view this TUI closes for good (`tui_close` on /new or
  // a resume switch, `tui_shutdown` on exit); the owner applies it once no other viewer remains.
  // The one path that sends `session.detach`: it serializes detaches per session (flight tracking) and
  // forgets the subscription only while it is still the one this view holds. Resolves the owner's
  // reply, or null when nothing was sent; a failed RPC resolves null unless `surfaceErrors` asks for
  // the rejection (the switcher's close reports it; background detaches never do). `onlyIfHeld`: when
  // its turn in the flight comes, send only if this view still holds that subscription (a close that
  // queued behind another close of the same row has nothing left to end).
  const detachCanonical = useCallback(
    (
      sessionId?: null | string,
      subscriptionId?: null | string,
      endReason?: CanonicalEndReason,
      { onlyIfHeld = false, surfaceErrors = false }: { onlyIfHeld?: boolean; surfaceErrors?: boolean } = {}
    ): Promise<null | SessionDetachResponse> => {
      if (!gw.isCanonical || !sessionId || !subscriptionId) {
        return Promise.resolve(null)
      }

      const detach = (): Promise<null | SessionDetachResponse> =>
        onlyIfHeld && canonicalSubscriptions.current.get(sessionId) !== subscriptionId
          ? Promise.resolve(null)
          : rpc<SessionDetachResponse>('session.detach', {
              session_id: sessionId,
              subscription_id: subscriptionId,
              ...(endReason ? { end_reason: endReason } : {})
            }).then(raw => {
              const result = asRpcResult<SessionDetachResponse>(raw)

              if (result?.detached && canonicalSubscriptions.current.get(sessionId) === subscriptionId) {
                canonicalSubscriptions.current.delete(sessionId)
              }

              return result
            })

      const previous = canonicalDetachFlights.current.get(sessionId)
      const run = previous ? previous.then(detach) : detach()

      const pending: Promise<void> = run.then(
        () => undefined,
        () => undefined
      )

      canonicalDetachFlights.current.set(sessionId, pending)
      void pending.then(() => {
        if (canonicalDetachFlights.current.get(sessionId) === pending) {
          canonicalDetachFlights.current.delete(sessionId)
        }
      })

      return surfaceErrors ? run : run.catch(() => null)
    },
    [gw.isCanonical, rpc]
  )

  // Exit (`/quit`, Ctrl+D): main's sidecar stamped every session it held `tui_shutdown` at shutdown.
  const closeForExit = useCallback(async () => {
    const open = [...canonicalSubscriptions.current.entries()]

    await Promise.all(open.map(([sessionId, subscriptionId]) => detachCanonical(sessionId, subscriptionId, 'tui_shutdown')))
  }, [detachCanonical])

  // The Ink session switcher's `^d` close of a live row. On the legacy transport it is main's
  // `session.close`; on a canonical gateway that method is not in the contract (-32601), so the view
  // can only drop its own hold with main's `tui_close` stamp: the owner ends the idle local session
  // once the last viewer leaves, which is what takes the row out of the live feed.
  const closeLiveView = useCallback(
    async (targetSid: string): Promise<null | SessionCloseResponse> => {
      if (!gw.isCanonical) {
        const closed = await rpc<SessionCloseResponse>('session.close', { session_id: targetSid })

        closed?.messages?.forEach(message => sys(message))

        return closed
      }

      // An in-flight detach for this row (a resume switch, /new) wins: this view no longer holds it.
      await canonicalDetachFlights.current.get(targetSid)

      const subscriptionId = canonicalSubscriptions.current.get(targetSid)

      if (!subscriptionId) {
        // A live row this view holds nothing for is not ours to end (another viewer's session, or an
        // ownerless row the gateway kept): nothing is sent, and the caller reports no close at all.
        return null
      }

      const result = await detachCanonical(targetSid, subscriptionId, 'tui_close', {
        onlyIfHeld: true,
        surfaceErrors: true
      })

      if (!result?.detached) {
        // The subscription was already stale: main had dropped this view's hold, so nothing was closed.
        return null
      }

      return { closed: true }
    },
    [detachCanonical, gw.isCanonical, rpc, sys]
  )

  const disposeStaleAttachments = useCallback(() => {
    // In-flight attaches can share a token before either result is adopted.
    // Decide disposal only after their handlers have adopted (or refused) it.
    if (pendingAttachments.current.size) {
      return
    }

    const stale = [...staleAttachments.current.values()]
    staleAttachments.current.clear()

    for (const result of stale) {
      if (canonicalSubscriptions.current.get(result.session_id) !== result.subscription_id) {
        detachCanonical(result.session_id, result.subscription_id)
      }
    }
  }, [detachCanonical])

  const finishAttachment = useCallback(
    (flight: number) => {
      pendingAttachments.current.delete(flight)
      disposeStaleAttachments()
    },
    [disposeStaleAttachments]
  )

  const discardStaleAttachment = useCallback(
    (result?: null | { session_id: string; subscription_id?: string }) => {
      if (result?.subscription_id) {
        staleAttachments.current.set(JSON.stringify([result.session_id, result.subscription_id]), {
          session_id: result.session_id,
          subscription_id: result.subscription_id
        })
      }

      disposeStaleAttachments()
    },
    [disposeStaleAttachments]
  )

  const adoptAttachment = useCallback(
    (
      result: { session_id: string; subscription_id?: string },
      previousSid?: null | string,
      previousSubscription?: null | string,
      closePrevious = false
    ) => {
      if (!gw.isCanonical || !result.subscription_id) {
        return
      }

      canonicalSubscriptions.current.set(result.session_id, result.subscription_id)

      if (
        previousSid &&
        previousSubscription &&
        (previousSid !== result.session_id || previousSubscription !== result.subscription_id)
      ) {
        detachCanonical(previousSid, previousSubscription, closePrevious && previousSid !== result.session_id ? 'tui_close' : undefined)
      }
    },
    [detachCanonical, gw.isCanonical]
  )

  const resetSession = useCallback(() => {
    cancelResumeScrollRef.current?.()
    cancelResumeScrollRef.current = null
    turnController.fullReset()
    linkedHistoryGeneration.current++
    for (const timer of anchorTimers.current) {
      clearTimeout(timer)
    }
    anchorTimers.current.clear()
    linkedHistory.current = null
    setLinkedHistoryMode?.(false)
    setVoiceRecording(false)
    setVoiceProcessing(false)
    patchUiState({ bgTasks: new Set(), info: null, sid: null, storedSid: null, usage: ZERO })
    setHistoryItems([])
    setLastUserMsg('')
    setStickyPrompt('')
    composerActions.setComposerTokens([])
    // Half-prune: new session has new keys, but keep a warm pool in case
    // the user resumes back to the prior session.
    evictInkCaches('half')
  }, [composerActions, setHistoryItems, setLastUserMsg, setLinkedHistoryMode, setStickyPrompt, setVoiceProcessing, setVoiceRecording])

  /** Splice one linked page into the transcript, preserving the visible rows' position.
   *
   *  Runs after Ink re-measures. Every async boundary re-checks the generation, the window and the
   *  scroll handle: a page that resolved after a reset or session switch must not splice into the
   *  new transcript, and a viewport the user took off the anchor must not be moved under them. */
  const spliceLinkedPage = useCallback(
    (active: NonNullable<typeof linkedHistory.current>, generation: number, scroll: ScrollBoxHandle | null, oldHeight: number) => {
      const current = () => linkedHistoryGeneration.current === generation &&
        linkedHistory.current === active && getUiState().sid === active.sessionId
      if (!current()) {
        return
      }

      const messages = toLinkedHistoryMessages(active.window.rows)
      setHistoryItems(previous =>
        previous[0]?.kind === 'intro'
          ? [previous[0], ...messages, ...previous.slice(1).filter(message => !message.linkedHistory)]
          : [...messages, ...previous.filter(message => !message.linkedHistory)]
      )
      // After Ink measures the spliced rows, move the viewport by exactly the height the prepend
      // added: the currently visible content stays put instead of jumping.
      const anchor = setTimeout(() => {
        if (!current() || scrollRef.current !== scroll || !scroll || scroll.isSticky()) {
          return
        }
        scroll.adjustScrollTop(Math.max(0, scroll.getScrollHeight() - oldHeight))
      }, 50)
      anchorTimers.current.add(anchor)
    },
    [scrollRef, setHistoryItems]
  )

  const loadLinkedHistory = useCallback(async (direction: 'older' | 'newer') => {
    const active = linkedHistory.current

    if (!active || active.loading || getUiState().sid !== active.sessionId) {
      return
    }
    if (direction === 'older' && !active.window.cursor) {
      return
    }
    if (direction === 'newer' && !active.window.hasNewer) {
      if (active.window.newerLost) {
        sys(t('session.linked.reopen'))
      }
      return
    }

    // One fetch at a time per window, and a response only lands on the scroll position it was
    // requested from: `generation` is bumped by every reset/session switch, so a page that
    // resolves after the user left must not splice into the new transcript.
    const generation = ++linkedHistoryGeneration.current
    active.loading = true
    const scroll = scrollRef.current
    const oldHeight = scroll?.getScrollHeight() ?? 0

    try {
      if (direction === 'older') {
        await active.window.loadOlder()
      } else {
        await active.window.loadNewer()
      }
      spliceLinkedPage(active, generation, scroll, oldHeight)
    } catch (error) {
      if (linkedHistory.current === active && linkedHistoryGeneration.current === generation) {
        const reason = error instanceof Error ? error.message : String(error)
        sys(t(direction === 'older' ? 'session.linked.olderUnavailable' : 'session.linked.newerUnavailable', reason))
      }
    } finally {
      active.loading = false
    }
  }, [scrollRef, spliceLinkedPage, sys])

  useEffect(
    () => () => {
      attachmentFlight.current++
      cancelResumeScrollRef.current?.()
      cancelResumeScrollRef.current = null
      linkedHistoryGeneration.current++
      for (const timer of anchorTimers.current) {
        clearTimeout(timer)
      }
      anchorTimers.current.clear()
    },
    []
  )

  const resetVisibleHistory = useCallback(
    (info: null | SessionInfo = null) => {
      turnController.idle()
      turnController.clearReasoning()
      turnController.turnTools = []
      turnController.persistedToolLabels.clear()

      setHistoryItems(info ? [introMsg(info)] : [])
      setStickyPrompt('')
      setLastUserMsg('')
      composerActions.setComposerTokens([])
      patchTurnState({ activity: [] })
      patchUiState({ info, usage: usageFrom(info) })
    },
    [composerActions, setHistoryItems, setLastUserMsg, setStickyPrompt]
  )

  const startNewSession = useCallback(
    async (msg?: string, title?: string, keepCurrent = false) => {
      const flight = ++attachmentFlight.current
      const previousSid = getUiState().sid
      const previousSubscription = releasedOnLeave(previousSid, canonicalSubscriptions.current, keepCurrent)
      pendingAttachments.current.add(flight)

      try {
        const setup = await rpc<SetupStatusResponse>('setup.status', {})

        const ready =
          setup?.provider_configured !== false || (gw.isCanonical && (await launchRouteServes(rpc)))

        if (flight !== attachmentFlight.current) {
          return null
        }

        if (!ready) {
          panel(setupRequiredTitle(), buildSetupRequiredSections())
          patchUiState({ status: t('session.status.setupRequired') })

          return null
        }

        const closed = keepCurrent ? null : await closeSession(previousSid, true)

        if (flight !== attachmentFlight.current) {
          return null
        }

        // HERMES_TUI_CWD is the dashboard-picked workspace: an explicit cwd on
        // session.create on both transports, so /new stays in that workspace.
        const workspaceCwd = STARTUP_WORKSPACE_CWD ? { cwd: STARTUP_WORKSPACE_CWD } : {}

        const r = await rpc<SessionCreateResponse>(
          'session.create',
          gw.isCanonical
            ? { request_id: randomUUID(), ...localCreationOptions(), ...workspaceCwd }
            : { cols: colsRef.current, ...workspaceCwd }
        )

        if (flight !== attachmentFlight.current) {
          discardStaleAttachment(r)

          return null
        }

        if (!r) {
          patchUiState({ status: 'ready' })

          return null
        }

        // The durable id lives on the create result; the lazy-create `info` does
        // not carry it, and session.resume / the exit epilogue need the stored id.
        const storedSid = r.stored_session_id || r.info?.stored_session_id || r.session_id
        const info = r.info ? { ...r.info, stored_session_id: storedSid } : null
        const requestedTitle = title?.trim() ?? ''

        resetSession()
        setSessionStartedAt(Date.now())

        writeActiveSessionFile(storedSid)
        patchUiState({
          gatewayConnected: true,
          info,
          sid: r.session_id,
          status: gw.isCanonical || info?.version ? 'ready' : t('session.status.startingAgent'),
          storedSid,
          usage: usageFrom(info)
        })

        if (info) {
          setHistoryItems([introMsg(info)])
        }

        reportNewSessionNotices(info, msg, sys)

        // After the reset above, so the closed session's plugin messages stay visible.
        closed?.messages?.forEach(message => sys(message))

        if (requestedTitle) {
          ;(gw.isCanonical
            ? renameCanonicalSession(gw, r.session_id, requestedTitle).then(title =>
                title === undefined ? null : ({ title } as SessionTitleResponse)
              )
            : rpc<SessionTitleResponse>('session.title', { session_id: r.session_id, title: requestedTitle })
          )
            .then(result => {
              if (!result || getUiState().sid !== r.session_id) {
                return
              }

              const nextTitle = (result.title ?? requestedTitle).trim()
              const suffix = result.pending ? t('session.lifecycle.titleQueuedSuffix') : ''
              patchUiState({ sessionTitle: nextTitle })
              sys(`${t('session.lifecycle.sessionTitleSet', nextTitle)}${suffix}`)
            })
            .catch((err: unknown) => {
              if (getUiState().sid !== r.session_id) {
                return
              }

              sys(`warning: ${t('session.lifecycle.failedToSetTitle', describeRpcError(err))}`)
            })
        }

        signalFreshSessionBoundary(previousSid, r.session_id, onFreshSessionStarted)
        // Main closed the previous session here (`closeSession` → `tui_close`) unless kept live.
        adoptAttachment(r, previousSid, previousSubscription, !keepCurrent)

        return r.session_id
      } finally {
        finishAttachment(flight)
      }
    },
    [
      adoptAttachment,
      closeSession,
      colsRef,
      discardStaleAttachment,
      finishAttachment,
      gw,
      onFreshSessionStarted,
      panel,
      resetSession,
      rpc,
      setHistoryItems,
      setSessionStartedAt,
      sys
    ]
  )

  const newSession = useCallback(
    (msg?: string, title?: string) => startNewSession(msg, title, false),
    [startNewSession]
  )

  const newLiveSession = useCallback(
    (msg = t('session.lifecycle.newLiveSessionStarted'), title?: string) => {
      patchOverlayState({ sessions: false })

      return startNewSession(msg, title, true)
    },
    [startNewSession]
  )

  const activateLiveSession = useCallback(
    (id: string) => {
      const flight = ++attachmentFlight.current
      pendingAttachments.current.add(flight)
      const previousSid = getUiState().sid
      const previousSubscription = releasedOnLeave(previousSid, canonicalSubscriptions.current, previousSid !== id)
      patchOverlayState({ sessions: false })
      patchUiState({ status: t('session.status.switchingSession') })
      // The card belongs to the session being left; the activated one answers with its own.
      clearConnectionOperation()

      const pendingDetach = canonicalDetachFlights.current.get(id)
      // Arm the fence before the attach request; it is released by the chain's `finally`.
      const hold = gw.holdAttach?.(id) ?? null
      const requestHistory = <T,>(method: string, params: Record<string, unknown>) => gw.request<T>(method, params)
      const activate = () => {
        const request = pendingDetach
          ? pendingDetach.then(() => flight === attachmentFlight.current
              ? gw.request<SessionActivateResponse>('session.activate', { session_id: id }) : null)
          : gw.request<SessionActivateResponse>('session.activate', { session_id: id })
        return request.then(raw => ({ raw }))
      }

      const request = activate()

      request
        .then(async prepared => {
          const r = asRpcResult<SessionActivateResponse>(prepared?.raw)

          if (flight !== attachmentFlight.current) {
            discardStaleAttachment(r)

            return
          }

          if (!r) {
            sys(`error: ${t('session.common.invalidResponse', 'session.activate')}`)

            return patchUiState({ status: 'ready' })
          }

          // Agent-less (lazy) activations answer with `_fallback_session_info`, which
          // has no stored_session_id; the durable id is the response's session_key
          // (canonical snapshots carry it as stored_session_id).
          const storedSid = r.session_key || r.stored_session_id || r.info?.stored_session_id || r.session_id
          const info = r.info ? { ...r.info, stored_session_id: storedSid } : null
          const running = Boolean(r.running || r.status === 'working' || r.status === 'waiting')

          // `session.activate` answers the same linked marker `session.resume` does, so neither
          // path needs a probe before or after the attach.
          const isLinked = (r as { linked_codex?: boolean }).linked_codex === true
          const opened = isLinked ? await openLinkedWindow(requestHistory, id) : null

          if (isLinked && flight !== attachmentFlight.current) {
            discardStaleAttachment(r)
            return
          }

          const linkedWindow = opened?.window ?? null

          resetSession()
          setLinkedHistoryMode?.(isLinked)
          if (linkedWindow) {
            linkedHistory.current = { sessionId: r.session_id, window: linkedWindow, loading: false }
          }
          setSessionStartedAt(r.started_at ? r.started_at * 1000 : Date.now())
          const transcript = attachedTranscript(r, opened, isLinked)
          setHistoryItems(info ? [introMsg(info), ...transcript] : transcript)
          writeActiveSessionFile(storedSid)
          patchUiState({
            busy: running,
            gatewayConnected: true,
            info,
            sid: r.session_id,
            status: statusFromLiveSession(r.status, running),
            storedSid,
            usage: usageFrom(info)
          })
          // resetSession dropped the previous session's controls; the snapshot's
          // still-pending approval/clarify prompts are the only way they come back.
          gw.hydrateSharedPrompts?.(r)
          hydrateLiveSessionInflight(r.inflight, toTranscriptMessages(r.messages))
          gw.settleAttach?.(hold, r)

          if (r.pending_connection) {
            applyConnectionRequest(r.pending_connection)
          }

          cancelResumeScrollRef.current?.()
          cancelResumeScrollRef.current = scheduleResumeScrollToBottom(scrollRef)
          adoptAttachment(r, previousSid, previousSubscription)
        })
        .catch((e: Error) => {
          if (flight !== attachmentFlight.current) {
            return
          }

          sys(`error: ${describeRpcError(e)}`)
          patchUiState({ status: 'ready' })
        })
        .finally(() => {
          // A failed or superseded attach releases what it held (no-op after a settled snapshot).
          gw.settleAttach?.(hold)
          finishAttachment(flight)
        })
    },
    [
      adoptAttachment,
      discardStaleAttachment,
      finishAttachment,
      gw,
      resetSession,
      scrollRef,
      setHistoryItems,
      setLinkedHistoryMode,
      setSessionStartedAt,
      sys
    ]
  )

  const resumeById = useCallback(
    (id: string) => {
      const flight = ++attachmentFlight.current
      pendingAttachments.current.add(flight)
      const current = captureDestination()
      const previousSid = current.sid
      const previousSubscription = previousSid ? canonicalSubscriptions.current.get(previousSid) : undefined

      const destination =
        current.sid === id || current.storedSid === id ? current : { ...current, sid: id, storedSid: id }

      patchOverlayState({ sessions: false })
      patchUiState({ status: t('session.status.resuming') })

      // The legacy transport builds the resumed agent from the profile's config. On the shared gateway
      // the stored session's frozen policy carries its own route, so only a failed resume asks.
      return (gw.isCanonical ? Promise.resolve(null) : rpc<SetupStatusResponse>('setup.status', {}))
        .then(async setup => {
          if (flight !== attachmentFlight.current) {
            return
          }

          if (setup?.provider_configured === false) {
            panel(setupRequiredTitle(), buildSetupRequiredSections())
            patchUiState({ status: t('session.status.setupRequired') })

            return
          }

          // Arm the B2-19 frame fence BEFORE any await: the hold must span the whole attach, or a
          // fanout frame that beats the reply escapes the fence and is published before the
          // snapshot resets the transcript.
          const hold = gw.holdAttach?.(id) ?? null
          const requestHistory = <T,>(method: string, params: Record<string, unknown>) => gw.request<T>(method, params)
          const resumeParams = { cols: colsRef.current, session_id: id }

          const pendingDetach = canonicalDetachFlights.current.get(id)

          const request = pendingDetach
            ? pendingDetach.then(() =>
                flight === attachmentFlight.current
                  ? gw.request<SessionResumeResult>('session.resume', resumeParams)
                  : null
              )
            : gw.request<SessionResumeResult>('session.resume', resumeParams)

          return request
            .then(async raw => {
              const r = asRpcResult<SessionResumeResult>(raw)

              if (flight !== attachmentFlight.current) {
                discardStaleAttachment(r)

                return
              }

              if (!r) {
                sys(`error: ${t('session.common.invalidResponse', 'session.resume')}`)

                return patchUiState({ status: 'ready' })
              }

              const storedSid = r.session_key || r.info?.stored_session_id || r.stored_session_id || r.resumed || id
              const info = r.info ? { ...r.info, stored_session_id: storedSid } : null

              const running = Boolean(r.running || r.status === 'working' || r.status === 'waiting')

              // The canonical owner's snapshot marks a linked pointer (`CanonicalSnapshot.linked_codex`);
              // the stdio transport never serves a linked row's transcript, so its absent marker is
              // correct there. One read for both: a linked row's own `messages` were suppressed by
              // the gateway, so the native window below is its transcript.
              const isLinked = (r as { linked_codex?: boolean }).linked_codex === true
              const opened = isLinked ? await openLinkedWindow(requestHistory, id) : null

              if (staleLinkedAttach(isLinked, flight, attachmentFlight.current)) {
                discardStaleAttachment(r)
                return
              }

              // A successful resume authorizes the requested source → canonical
              // successor mapping; ordinary focus changes never migrate input.
              migratePendingInputs(destination, r.session_id, info?.stored_session_id)
              resetSession()
              setLinkedHistoryMode?.(isLinked)
              keepLinkedHistory(opened, r.session_id)
              setSessionStartedAt(r.started_at ? r.started_at * 1000 : Date.now())

              const resumed = attachedTranscript(r, opened, isLinked)

              setHistoryItems(info ? [introMsg(info), ...resumed] : resumed)
              writeActiveSessionFile(storedSid)

              if (r.messages?.length || r.message_count) {
                markSessionPersisted(storedSid) // stored history (message_count covers a hydrating resume)
              }

              patchUiState({
                busy: running,
                info,
                sid: r.session_id,
                gatewayConnected: true,
                status: statusFromLiveSession(r.status ?? undefined, running),
                storedSid,
                usage: usageFrom(info)
              })
              gw.hydrateSharedPrompts?.(r)
              hydrateLiveSessionInflight(r.inflight, toTranscriptMessages(r.messages))
              gw.settleAttach?.(hold, r)

              if (r.pending_connection) {
                applyConnectionRequest(r.pending_connection)
              } else {
                clearConnectionOperation()
              }

              cancelResumeScrollRef.current?.()
              cancelResumeScrollRef.current = scheduleResumeScrollToBottom(scrollRef)

              if (previousSid && previousSid !== r.session_id) {
                void closeSession(previousSid)
              }

              adoptAttachment(r, previousSid, previousSubscription, true)
            })
            .catch(async (e: Error) => {
              if (flight !== attachmentFlight.current) {
                return
              }

              sys(`error: ${describeRpcError(e)}`)

              const setup = gw.isCanonical ? await rpc<SetupStatusResponse>('setup.status', {}) : null

              if (flight !== attachmentFlight.current) {
                return
              }

              if (setup?.provider_configured === false) {
                panel(setupRequiredTitle(), buildSetupRequiredSections())

                return patchUiState({ status: t('session.status.setupRequired') })
              }

              patchUiState({ status: 'ready' })
            })
            .finally(() => gw.settleAttach?.(hold))
        })
        .finally(() => finishAttachment(flight))
    },
    [
      adoptAttachment,
      closeSession,
      colsRef,
      discardStaleAttachment,
      finishAttachment,
      gw,
      panel,
      resetSession,
      rpc,
      scrollRef,
      setHistoryItems,
      setLinkedHistoryMode,
      setSessionStartedAt,
      sys
    ]
  )

  const guardBusySessionSwitch = useCallback(
    (what = t('session.lifecycle.switchSessions')) => {
      if (!getUiState().busy) {
        return false
      }

      sys(t('session.lifecycle.interruptBeforeSwitch', what))

      return true
    },
    [sys]
  )

  return useMemo(
    () => ({
      activateLiveSession,
      closeForExit,
      closeLiveView,
      closeSession,
      guardBusySessionSwitch,
      loadLinkedHistory,
      newLiveSession,
      newSession,
      resetSession,
      resetVisibleHistory,
      resumeById,
      trimLastExchange: trimTail
    }),
    [
      activateLiveSession,
      closeForExit,
      closeLiveView,
      closeSession,
      guardBusySessionSwitch,
      loadLinkedHistory,
      newLiveSession,
      newSession,
      resetSession,
      resetVisibleHistory,
      resumeById
    ]
  )
}
