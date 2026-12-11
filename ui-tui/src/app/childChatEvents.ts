import type { SubagentEventPayload } from '@hermes/shared/gateway-events'

import {
  applyChildLiveDelta,
  applyChildToolCompleted,
  applyChildToolStart,
  childChatIsTerminal,
  markChildChatSettled
} from './childChatStore.js'
import { turnController } from './turnController.js'

/** Verbatim reasoning kept per child on the roster row (most recent 8 Ki UTF-16 units). */
const REASONING_CAP = 8 * 1024

/** The `subagent.*` payload these helpers read; null when a frame carried none. */
type SubagentFrame = null | SubagentEventPayload | undefined

/** `subagent.reasoning`: a verbatim provider reasoning delta. An open child chat renders
 * it in its live lane and the roster keeps a bounded copy — never the activity preview. */
export const applySubagentReasoning = (payload: SubagentFrame): void => {
  const delta = payload?.text

  // Whitespace-only chunks are meaningful in this lane and must not be compacted.
  if (!payload || typeof delta !== 'string' || delta.length === 0) {
    return
  }

  if (payload.subagent_id) {
    applyChildLiveDelta(payload.subagent_id, 'reasoning', delta)
  }

  turnController.upsertSubagent(
    payload,
    current => {
      const combined = `${current.reasoning ?? ''}${delta}`
      const truncated = Boolean(current.reasoningTruncated) || combined.length > REASONING_CAP

      return {
        reasoning: truncated ? combined.slice(-REASONING_CAP) : combined,
        reasoningTruncated: truncated
      }
    },
    { createIfMissing: false }
  )
}

/** `subagent.text`: a child's ordinary reply delta (the transcript poll delivers the same
 * text once it flushes; an open chat shows it live meanwhile). */
export const applySubagentText = (payload: SubagentFrame): void => {
  if (payload?.subagent_id && typeof payload.text === 'string' && payload.text.length > 0) {
    applyChildLiveDelta(payload.subagent_id, 'text', payload.text)
  }
}

/** `subagent.tool`: seed the open chat's live call frame (paired by call id). */
export const noteSubagentToolStart = (payload: SubagentFrame): void => {
  if (payload?.subagent_id) {
    applyChildToolStart(payload.subagent_id, payload)
  }
}

/** `subagent.tool.completed`: settle the chat's live frame by call id. The roster's tool
 * lines stay as they are; the result body belongs to the transcript poll. */
export const noteSubagentToolCompleted = (payload: SubagentFrame): void => {
  if (payload?.subagent_id) {
    applyChildToolCompleted(payload.subagent_id, payload)
  }
}

/** `subagent.complete` (or any terminal status): stop the chat's live lanes so the last
 * flush is read and the view never freezes mid-word. */
export const noteSubagentSettled = (payload: SubagentFrame): void => {
  if (payload?.subagent_id && childChatIsTerminal(String(payload.status ?? 'completed'))) {
    markChildChatSettled(payload.subagent_id)
  }
}
