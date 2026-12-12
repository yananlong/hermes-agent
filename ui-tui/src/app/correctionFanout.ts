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

import { correctionShown, markAdmissionShown, markCorrectionShown } from './pendingBubbles.js'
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
    // The turn ended before delivering the words; they run as the queued admission named
    // here, whose start would otherwise paint a second bubble for the same words.
    markCorrectionShown(correctionId)
    markAdmissionShown(payload.admission_id)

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
  appendMessage({ role: 'user', text })

  return true
}
