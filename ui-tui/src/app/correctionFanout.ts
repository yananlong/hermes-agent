/** The cross-client fanout of an accepted mid-turn correction.
 *
 * The authority journals a `session.steer` / `session.redirect` acceptance and publishes a
 * replayable `correction` frame to every attached viewer (`gateway/session_corrections.py`).
 * The submitting client already paints the words from its own reply; every other viewer
 * paints them here, at the same arrival boundary: seal the output already streamed into the
 * transcript, then the user's row, so the rest of the turn continues below it.
 */
import type { CanonicalCorrection } from '@hermes/shared/gateway-types'

import type { Msg } from '../types.js'

import { takePastes } from './pasteStore.js'
import { correctionShown, markAdmissionShown, markCorrectionShown, markRequeueAwaitingPaint } from './pendingBubbles.js'
import { turnController } from './turnController.js'

/** One `correction` frame. Returns true when it painted a user row. */
export function applyCorrectionFanout(
  payload: CanonicalCorrection | undefined,
  appendMessage: (msg: Msg) => void
): boolean {
  const correctionId = payload?.correction_id

  if (!correctionId) {
    return false
  }

  if (payload.status === 'requeued') {
    if (correctionShown(correctionId)) {
      // The turn ended before delivering the words; they already are on screen and run as
      // the queued admission named here, whose start would otherwise paint a second bubble.
      markAdmissionShown(payload.admission_id)
    } else {
      // This client never painted the accepted words (its replay window missed the frame):
      // the admission's start must paint them. Marking it shown here made them disappear.
      markRequeueAwaitingPaint(payload.admission_id, correctionId)
    }

    return false
  }

  if (payload.status !== 'accepted' || correctionShown(correctionId)) {
    return false
  }

  const text = typeof payload.text === 'string' ? payload.text : ''

  if (!text.trim()) {
    return false
  }

  markCorrectionShown(correctionId)
  turnController.sealLiveArchive(appendMessage)
  // The submitter's own paste bodies are staged under the model text this frame carries
  // (the authority never sees the chip display). Taking them here keeps the row the client
  // typed — and consumes them, as the submitter's own reply would have — because the fanout
  // usually lands before that reply and its ledger ticket then suppresses the second paint.
  const pastes = takePastes(text)
  appendMessage({ role: 'user', text: pastes?.display ?? text, ...(pastes && { pastes: pastes.pastes }) })

  return true
}
