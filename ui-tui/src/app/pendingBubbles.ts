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

export const markBubbleShown = (inputId?: string) => { if (inputId) { shown.add(inputId) } }
export const resetBubbleLedger = () => {
  shown.clear()
  corrections.clear()
  admittedCorrections.clear()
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

// Rows the authority just moved queued → started whose bubble nobody painted.
// Only a transition observed by THIS client counts: a resume snapshot's started
// row already lives in the replayed history.
export function newlyStartedRows(previous: PendingRow[] | undefined, incoming: PendingRow[] | undefined): PendingRow[] {
  if (!previous || !incoming) { return [] }
  const wasQueued = new Set(previous.filter(row => row.status === 'queued').map(row => row.admission_id))

  return incoming.filter(row => row.status === 'started' && wasQueued.has(row.admission_id) &&
    !(row.input_id && shown.has(row.input_id)) && !wasAdmissionShown(row.admission_id))
}

export const isServerQueued = (row: PendingRow) => row.status === 'queued' || row.status === 'unknown'
