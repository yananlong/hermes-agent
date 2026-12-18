import type { SessionInfo } from '@hermes/shared/gateway-types'

export type PendingRow = NonNullable<SessionInfo['pending_submissions']>[number]

// Ids remembered per lease: a session's correction/requeue traffic is small next to this cap
// (~20 KiB worst case), and the bound keeps a long-lived renderer's ledger from growing with
// the process. It must comfortably exceed a replay ring's window, or an evicted ticket could
// let a replayed frame paint its words again.
const LEDGER_CAP = 512

/** A bounded insertion-ordered id set: the oldest entry leaves once the cap is reached. */
const remember = <T extends Set<string>>(ledger: T, id: string) => {
  ledger.add(id)

  while (ledger.size > LEDGER_CAP) {
    ledger.delete(ledger.values().next().value!)
  }
}

// Inputs whose transcript bubble this client already painted at submit time.
// A busy-time admission defers its bubble until the authority starts it, so
// the bubble lands after the in-flight assistant reply instead of inside it.
const shown = new Set<string>()

// Accepted corrections whose user bubble this client already painted: its own reply's
// optimistic paint, or an `accepted` fanout frame applied here. The authority publishes
// that frame to EVERY attached viewer including the submitter, so this ticket is the
// dedupe key — a replayed or echoed frame never paints the words twice.
const corrections = new Set<string>()

// Admissions whose bubble a requeued correction already painted: the words were on screen
// when the turn ended without delivering them, and the requeue makes them the next queued
// prompt. Starting that admission must not paint a second bubble for the same words.
const admittedCorrections = new Set<string>()

// Requeued corrections this client has NOT painted, by the admission that now owns their
// words. The admission's start paints the bubble, then this ticket closes the correction
// so a replayed `accepted` frame cannot paint it again.
const unpaintedRequeues = new Map<string, string>()

const rememberRequeue = (admissionId: string, correctionId: string) => {
  unpaintedRequeues.set(admissionId, correctionId)

  while (unpaintedRequeues.size > LEDGER_CAP) {
    unpaintedRequeues.delete(unpaintedRequeues.keys().next().value!)
  }
}

export const markBubbleShown = (inputId?: string) => { if (inputId) { shown.add(inputId) } }
export const resetBubbleLedger = () => {
  shown.clear()
  corrections.clear()
  admittedCorrections.clear()
  unpaintedRequeues.clear()
}

export const markCorrectionShown = (correctionId?: null | string) => {
  if (correctionId) {
    remember(corrections, correctionId)
  }
}

export const correctionShown = (correctionId?: null | string) =>
  correctionId ? corrections.has(correctionId) : false

export const markAdmissionShown = (admissionId?: null | string) => {
  if (admissionId) {
    remember(admittedCorrections, admissionId)
  }
}

export const wasAdmissionShown = (admissionId?: null | string) =>
  admissionId ? admittedCorrections.has(admissionId) : false

/** A requeued correction whose words this client never painted: its admission's start
 *  must paint them. Marking the admission shown here was how those words disappeared. */
export const markRequeueAwaitingPaint = (admissionId?: null | string, correctionId?: null | string) => {
  if (admissionId && correctionId) {
    rememberRequeue(admissionId, correctionId)
  }
}

/** The admission painted the bubble a requeued correction deferred to it: the words are on
 *  screen, so the correction's ticket is now shown for any later replayed frame. */
export const markAdmissionPainted = (admissionId?: null | string) => {
  const correctionId = admissionId ? unpaintedRequeues.get(admissionId) : undefined

  if (!admissionId || !correctionId) {
    return
  }

  unpaintedRequeues.delete(admissionId)
  remember(corrections, correctionId)
}

// Rows the authority just moved queued → started whose bubble nobody painted.
// Only a transition observed by THIS client counts: a resume snapshot's started
// row already lives in the replayed history.
export function newlyStartedRows(previous: PendingRow[] | undefined, incoming: PendingRow[] | undefined): PendingRow[] {
  if (!previous || !incoming) { return [] }
  const wasQueued = new Set(previous.filter(row => row.status === 'queued').map(row => row.admission_id))

  return incoming.filter(row => {
    if (row.status !== 'started' || !wasQueued.has(row.admission_id)) {
      return false
    }

    if (row.input_id && shown.has(row.input_id)) {
      return false
    }

    if (wasAdmissionShown(row.admission_id)) {
      return false
    }

    // A requeued correction can be painted by a late accepted frame after the requeue
    // frame arrived; the admission's start must then not paint its words again.
    const deferred = unpaintedRequeues.get(row.admission_id)

    return !(deferred && corrections.has(deferred))
  })
}

export const isServerQueued = (row: PendingRow) => row.status === 'queued' || row.status === 'unknown'
