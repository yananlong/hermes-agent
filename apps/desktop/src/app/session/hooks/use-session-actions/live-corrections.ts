/** The correction half of a live `inflight` projection.
 *
 *  `inflight.corrections` are the mid-turn steer/redirect words the owner journaled for the turn
 *  still running, in arrival order, with `correction_offsets` (how much assistant text had
 *  streamed when each was accepted) and — on owners that carry it — `correction_ids`, the
 *  authority's journal identity for each.
 *
 *  A view can already show one of them: its own optimistic row, a `correction` fanout frame, or
 *  the durable row an earlier page read carried. Painting it again is the duplicate this module
 *  exists to prevent, so the decision lives here, out of the projection's own body.
 */
import { type ChatMessage, chatMessageText } from '@/lib/chat-messages'
import { correctionRowPainted } from '@/lib/correction-ledger'

import { latestPromptRunOf } from './optimistic-user-dedup'

/** One correction the snapshot carries, with whatever identity it could be paired with. */
export interface LiveCorrectionEntry {
  /** The authority's `correction_id`, when the snapshot's ids line up with its texts. */
  id?: string
  /** Assistant-text length already streamed when it was accepted, when the owner sent it. */
  offset?: number
  text: string
}

/** The snapshot's corrections in arrival order.
 *
 *  A `correction_ids` strip that does not line up with `corrections` claims none: a misaligned id
 *  would tag — and therefore dedupe — the wrong words. Older owners send no ids at all.
 */
export function liveCorrectionEntries(inflight?: null | {
  correction_ids?: string[]
  correction_offsets?: number[]
  corrections?: string[]
}): LiveCorrectionEntry[] {
  const texts = inflight?.corrections ?? []
  const offsets = inflight?.correction_offsets
  const rawIds = inflight?.correction_ids
  const ids = Array.isArray(rawIds) && rawIds.length === texts.length ? rawIds : undefined

  return texts
    .map((correction, index) => ({
      ...(typeof ids?.[index] === 'string' ? { id: ids[index] as string } : {}),
      offset: offsets?.[index],
      text: correction?.trim() ?? ''
    }))
    .filter(entry => entry.text)
}

/** Whether the turn's own correction slots are already on screen.
 *
 *  Two rules, both identity-shaped:
 *  * the authority's journal id, when this transcript already carries it (the fanout frame or
 *    this view's own ACK-tagged row);
 *  * otherwise the correction's ORDINAL in the turn's user run — the run is the opening prompt
 *    followed by its corrections in arrival order, so slot `index` here is where this correction
 *    would land. A row already there IS this correction (a durable row the page carried, or a
 *    frame's row from before the attach), even when its words repeat the prompt — which is why
 *    matching the run by text anywhere let such a correction vanish on resume.
 */
export function shownCorrection({
  entry,
  index,
  inflightUser,
  messages,
  previousMessages
}: {
  entry: LiveCorrectionEntry
  index: number
  inflightUser: string
  messages: ChatMessage[]
  previousMessages: ChatMessage[]
}): boolean {
  if (entry.id && correctionRowPainted([...previousMessages, ...messages], entry.id, entry.text)) {
    return true
  }

  const onScreen = previousMessages.length ? previousMessages : messages
  const runUsers = latestUserRun(onScreen, inflightUser)
  const shown = runUsers[index]

  return Boolean(shown && chatMessageText(shown).trim() === entry.text)
}

/** The user rows of the turn's run AFTER its opening prompt, which is what anchors them: a
 *  durable page's last user row IS the turn's prompt, so the anchor on `inflight.user` is what
 *  keeps that row from being mistaken for a correction slot. */
function latestUserRun(messages: ChatMessage[], inflightUser: string): ChatMessage[] {
  const run = latestPromptRunOf(messages).latestPromptRun.filter(message => message.role === 'user')
  const promptIndex = inflightUser ? run.findIndex(message => chatMessageText(message).trim() === inflightUser) : -1

  return promptIndex >= 0 ? run.slice(promptIndex + 1) : run
}

/** The correction row a projection paints. */
export function projectedCorrectionRow({
  correction,
  index,
  sessionId
}: {
  correction: LiveCorrectionEntry
  index: number
  sessionId: string
}): ChatMessage {
  return {
    correction: true,
    ...(correction.id ? { correctionId: correction.id } : {}),
    id: correction.id ? `user-correction-${correction.id}` : `user-inflight-correction-${index}-${sessionId}`,
    parts: [{ text: correction.text, type: 'text' }],
    role: 'user'
  }
}
