import type { CanonicalCorrection } from '@hermes/shared/gateway-types'

import { latestPromptRunOf } from '@/app/session/hooks/use-session-actions/optimistic-user-dedup'
import type { ChatMessage } from '@/lib/chat-messages'
import { chatMessageText } from '@/lib/chat-messages'
import {
  admissionIsPainted,
  closeDeferredCorrection,
  correctionIsPainted,
  type CorrectionLedger,
  correctionRowPainted,
  createCorrectionLedger,
  deferredCorrection,
  deferRequeuedCorrection,
  markAdmissionPainted,
  markCorrectionPainted
} from '@/lib/correction-ledger'

import type { ClientSessionState } from '../../../../types'
import { appendMidTurnUserMessage } from '../../use-prompt-actions/rewind'

import type { GatewayEventContext, GatewayEventDeps } from './types'

/** One `correction` frame: the authority's journaled fanout of an accepted mid-turn
 *  steer/redirect (`gateway/session_corrections.py::publish_accepted` / `settle`).
 *
 *  The canonical event type is lane E's `CanonicalCorrection` (`@hermes/shared/gateway-types`,
 *  regenerated from `tui_gateway/contracts`); parsing is tolerant of a peer that omits the
 *  generation/verb, which is why those two stay optional here rather than a second hand-written
 *  contract drifting from the shared one. */
export type CorrectionFrame = Omit<CanonicalCorrection, 'execution_generation' | 'verb'> &
  Partial<Pick<CanonicalCorrection, 'execution_generation' | 'verb'>>

/** The frame's payload when it is one this handler can act on, else null. */
export function readCorrectionFrame(payload: unknown): CorrectionFrame | null {
  const raw = payload as Partial<CorrectionFrame> | undefined

  if (!raw || typeof raw !== 'object') {
    return null
  }

  const { status } = raw

  if (typeof raw.correction_id !== 'string' || !raw.correction_id || (status !== 'accepted' && status !== 'requeued')) {
    return null
  }

  return {
    admission_id: typeof raw.admission_id === 'string' && raw.admission_id ? raw.admission_id : null,
    correction_id: raw.correction_id,
    ...(typeof raw.execution_generation === 'number' ? { execution_generation: raw.execution_generation } : {}),
    status,
    text: typeof raw.text === 'string' ? raw.text : '',
    ...(raw.verb === 'steer' || raw.verb === 'redirect' ? { verb: raw.verb } : {})
  }
}

/** The session's ledger, created on first use. Mutating it never needs a store write: it is a
 *  ticket book, not rendered state, and the transcript row is the only thing that paints.
 *  `mutate` returns the next state when the paint itself changed the transcript. */
export function withCorrectionLedger(
  deps: GatewayEventDeps,
  sessionId: string,
  mutate: (ledger: CorrectionLedger, state: ClientSessionState) => ClientSessionState | void
): ClientSessionState {
  return deps.updateSessionState(sessionId, state => {
    const existing = state.correctionLedger
    const ledger = existing ?? createCorrectionLedger()
    const next = mutate(ledger, state)

    if (next) {
      return next.correctionLedger === ledger ? next : { ...next, correctionLedger: ledger }
    }

    return existing ? state : { ...state, correctionLedger: ledger }
  })
}

/** Close a `requeued` correction's ticket: the admission named by the frame now owns the words
 *  this view already shows, so its start must not paint a second bubble. */
function settleRequeue(ledger: CorrectionLedger, state: ClientSessionState, frame: CorrectionFrame): void {
  const shown =
    correctionIsPainted(ledger, frame.correction_id) ||
    correctionRowPainted(state.messages, frame.correction_id, frame.text)

  if (shown) {
    markAdmissionPainted(ledger, frame.admission_id)

    return
  }

  // This view never painted the accepted words (its replay window missed the frame, or the
  // words were accepted and the turn ended before the row landed): the admission's start owes
  // them. Marking it painted here was how those words disappeared.
  deferRequeuedCorrection(ledger, frame.admission_id, frame.correction_id, frame.text)
}

/** Whether the live turn's prompt run already says these words (a durable row the resume
 *  replayed, or a prompt that happens to repeat them). The row would be a second bubble with
 *  nothing new in it; the run's own row is a boundary, not a place to insert above. */
function runHoldsText(messages: readonly ChatMessage[], text: string): boolean {
  const body = text.trim()

  return latestPromptRunOf([...messages]).latestPromptRun.some(message => chatMessageText(message).trim() === body)
}

/** A correction row this view paints itself (a fanout frame, or a deferred admission's start). */
function correctionRow(correctionId: string, text: string): ChatMessage {
  return {
    correction: true,
    correctionId,
    id: `user-correction-${correctionId}`,
    parts: [{ text, type: 'text' }],
    role: 'user'
  }
}

/** Give this view's own optimistic row (painted at submit, before the ACK named its id) the
 *  frame's identity instead of painting a second bubble below it. Returns the next state, or
 *  undefined when no row matched. */
function adoptOptimisticRow(
  ledger: CorrectionLedger,
  state: ClientSessionState,
  frame: CorrectionFrame
): ClientSessionState | undefined {
  const body = frame.text.trim()
  const index = state.messages.findLastIndex(
    message =>
      message.role === 'user' &&
      message.correction === true &&
      !message.correctionId &&
      chatMessageText(message).trim() === body
  )

  if (index < 0) {
    return undefined
  }

  const messages = [...state.messages]
  messages[index] = { ...messages[index], correctionId: frame.correction_id }

  return { ...state, correctionLedger: ledger, messages }
}

/**
 * The `correction` family: the authority's live fanout of an accepted mid-turn correction.
 *
 * Every attached viewer paints `text` as the user's row at the same arrival boundary — the
 * output already streamed is sealed above it, the rest of the turn continues below. The
 * submitting client's own optimistic row and the attach snapshot's `inflight` projection are
 * the other two painters; `correction_id` is the ticket that keeps it to one.
 */
export function handleCorrectionEvent(ctx: GatewayEventContext): boolean {
  const type: string = ctx.event.type

  if (type !== 'correction') {
    return false
  }

  const frame = readCorrectionFrame(ctx.payload)
  const sessionId = ctx.sessionId

  // A correction with no routed session has no transcript here to land in.
  if (!frame || !sessionId) {
    return true
  }

  if (frame.status === 'requeued') {
    // Not generation-fenced: the requeue is the settlement that made its generation older, and
    // the bookkeeping it carries (which admission now owns the words) is what the turn's end
    // left owed.
    withCorrectionLedger(ctx.deps, sessionId, (ledger, state) => settleRequeue(ledger, state, frame))

    return true
  }

  withCorrectionLedger(ctx.deps, sessionId, (ledger, state) => {
    const generation = frame.execution_generation
    const authority = ctx.authority

    // An older execution's frame describes a turn this view is no longer on: it must neither
    // paint into the current turn nor reopen one that already sealed. Generations are monotonic
    // per owner, so "older" is a plain comparison — never a repaint by arrival order.
    if (typeof generation === 'number' && Number.isFinite(generation)) {
      const newest = Math.max(ledger.generation ?? generation, authority?.generation ?? generation)

      if (generation < newest) {
        return
      }

      ledger.generation = generation

      // The same generation already sealed: the words stay in the durable transcript (or the
      // gateway requeues them), but painting now would append a user row after a finished reply.
      if (authority?.terminal && generation <= authority.generation) {
        return
      }
    }

    if (!frame.text.trim()) {
      return
    }

    // This view's own optimistic row (painted at submit, before any ACK named its id) IS the
    // correction: give it the identity instead of painting the same words below it.
    const adopted = adoptOptimisticRow(ledger, state, frame)

    if (adopted) {
      markCorrectionPainted(ledger, frame.correction_id)

      return adopted
    }

    if (
      correctionIsPainted(ledger, frame.correction_id) ||
      correctionRowPainted(state.messages, frame.correction_id, frame.text)
    ) {
      // A replay, or a second frame for one acceptance: the row is already on screen.
      markCorrectionPainted(ledger, frame.correction_id)

      return
    }

    markCorrectionPainted(ledger, frame.correction_id)

    return appendMidTurnUserMessage(
      { ...state, correctionLedger: ledger },
      correctionRow(frame.correction_id, frame.text)
    )
  })

  return true
}

/**
 * Pay the corrections a `requeued` frame deferred to admissions the owner has now started.
 *
 * The words were accepted but never painted (this view missed the accepted frame), so the
 * queued prompt that now runs is where they belong on screen. Called from `session.info`, whose
 * `pending_submissions` is the only place a queued→started transition is visible here.
 */
export function paintDeferredCorrections(ctx: GatewayEventContext): void {
  const { deps, payload, sessionId } = ctx
  const rows = (payload as { pending_submissions?: unknown } | undefined)?.pending_submissions

  if (!sessionId || !Array.isArray(rows)) {
    return
  }

  const listed = rows.filter(
    (row): row is { admission_id: string; status: string } =>
      Boolean(row) && typeof row === 'object' && typeof (row as { admission_id?: unknown }).admission_id === 'string'
  )

  withCorrectionLedger(deps, sessionId, (ledger, state) => {
    let messages = state.messages
    let painted = false

    for (const row of listed) {
      if (row.status !== 'started' || admissionIsPainted(ledger, row.admission_id)) {
        continue
      }

      const deferred = deferredCorrection(ledger, row.admission_id)

      if (!deferred) {
        continue
      }

      // The words land as this turn's prompt run only when the transcript does not already
      // hold them (a resume that replayed the durable row, or a prompt that repeats them).
      if (
        !correctionIsPainted(ledger, deferred.correctionId) &&
        !correctionRowPainted(state.messages, deferred.correctionId, deferred.text) &&
        !runHoldsText(messages, deferred.text)
      ) {
        messages = [...messages, correctionRow(deferred.correctionId, deferred.text)]
        painted = true
      }

      closeDeferredCorrection(ledger, row.admission_id)
      markAdmissionPainted(ledger, row.admission_id)
    }

    return painted ? { ...state, correctionLedger: ledger, messages } : undefined
  })
}
