/** The per-view correction ledger: the identity that keeps one accepted mid-turn
 *  correction from being painted twice in one window.
 *
 *  The authority journals a `session.steer` / `session.redirect` acceptance and publishes a
 *  replayable `correction` frame to EVERY attached viewer (`gateway/session_corrections.py`).
 *  The words therefore have three possible painters in one window: the submitting client's own
 *  optimistic row, the live/replayed fanout frame, and the attach snapshot's `inflight`
 *  projection (`inflight.corrections` + `inflight.correction_ids`). They arrive in any order, so
 *  the ticket — the authority's `correction_id` — is what decides who paints and who does not.
 *
 *  Per session, because that is the scope a correction belongs to, and per view because each
 *  window keeps its own transcript: viewer B must paint what viewer A submitted.
 */

import { type ChatMessage, chatMessageText } from '@/lib/chat-messages'

/** Ids remembered per session. A session's correction traffic is small next to this cap
 *  (~20 KiB worst case at these sizes), and the bound keeps a long-lived renderer from growing
 *  with the process. It must comfortably exceed a replay ring's window, or an evicted ticket
 *  could let a replayed frame paint its words again. */
const LEDGER_CAP = 512

/** One session's correction bookkeeping for this view. */
export interface CorrectionLedger {
  /** Admissions whose words a user row already covers: a correction painted before the turn
   *  ended made its requeued admission's start a no-op. */
  admissions: Set<string>
  /** Requeued corrections this view never painted, by the admission that now owns their
   *  words. The admission's start paints them, then closes the ticket. */
  deferred: Map<string, { correctionId: string; text: string }>
  /** Newest execution generation this view has observed for the session. A frame from an
   *  older generation predates the turn on screen and must not repaint or reopen it. */
  generation?: number
  /** Correction ids whose user row this view painted, or whose words the attach snapshot
   *  showed. */
  painted: Set<string>
}

export function createCorrectionLedger(): CorrectionLedger {
  return { admissions: new Set(), deferred: new Map(), painted: new Set() }
}

/** Bounded insertion-ordered set: the oldest entry leaves once the cap is reached. */
function remember(set: Set<string>, id: string): void {
  set.delete(id)
  set.add(id)

  while (set.size > LEDGER_CAP) {
    set.delete(set.values().next().value as string)
  }
}

function rememberKeyed<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)

  while (map.size > LEDGER_CAP) {
    map.delete(map.keys().next().value as string)
  }
}

export function markCorrectionPainted(ledger: CorrectionLedger, correctionId: null | string | undefined): void {
  if (correctionId) {
    remember(ledger.painted, correctionId)
  }
}

export function correctionIsPainted(ledger: CorrectionLedger, correctionId: null | string | undefined): boolean {
  return correctionId ? ledger.painted.has(correctionId) : false
}

export function markAdmissionPainted(ledger: CorrectionLedger, admissionId: null | string | undefined): void {
  if (admissionId) {
    remember(ledger.admissions, admissionId)
  }
}

export function admissionIsPainted(ledger: CorrectionLedger, admissionId: null | string | undefined): boolean {
  return admissionId ? ledger.admissions.has(admissionId) : false
}

/** A requeued correction whose words this view never painted: its admission's start must
 *  paint them. Treating the admission as painted here was how those words disappeared. */
export function deferRequeuedCorrection(
  ledger: CorrectionLedger,
  admissionId: null | string | undefined,
  correctionId: null | string | undefined,
  text: string
): void {
  if (admissionId && correctionId) {
    rememberKeyed(ledger.deferred, admissionId, { correctionId, text })
  }
}

/** The correction waiting on this admission, when this view still owes its words. */
export function deferredCorrection(
  ledger: CorrectionLedger,
  admissionId: null | string | undefined
): null | { correctionId: string; text: string } {
  return (admissionId && ledger.deferred.get(admissionId)) || null
}

/** The admission painted the words a requeued correction deferred to it: the row is on screen,
 *  so the correction's own ticket is now shown for any later replayed frame. */
export function closeDeferredCorrection(ledger: CorrectionLedger, admissionId: string): void {
  const deferred = ledger.deferred.get(admissionId)

  ledger.deferred.delete(admissionId)

  if (deferred) {
    markCorrectionPainted(ledger, deferred.correctionId)
  }
}

/** The attach snapshot's journal ids, aligned with `corrections`. A strip that does not line up
 *  claims none: a misaligned id would dedupe the wrong words. */
export function snapshotCorrectionIds(
  inflight?: { correction_ids?: string[]; corrections?: string[] } | null
): string[] {
  const texts = inflight?.corrections
  const ids = inflight?.correction_ids

  if (!Array.isArray(texts) || !Array.isArray(ids) || ids.length !== texts.length) {
    return []
  }

  return ids.every(id => typeof id === 'string' && id.length > 0) ? ids : []
}

/** Whether this transcript already holds the correction's row: the authority's id on a painted
 *  row, or — before the ACK names one — this client's own unclaimed optimistic row with the
 *  same words. */
export function correctionRowPainted(messages: readonly ChatMessage[], correctionId: null | string | undefined, text: string): boolean {
  const body = text.trim()

  return messages.some(
    message =>
      message.role === 'user' &&
      message.correction === true &&
      (correctionId
        ? message.correctionId === correctionId
        : !message.correctionId && chatMessageText(message).trim() === body)
  )
}
