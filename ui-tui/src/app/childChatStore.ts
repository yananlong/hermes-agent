import { map } from 'nanostores'

import { stripLiveCovered, toChildChatEntries } from '../domain/childTranscript.js'
import type { ChildChatEntry } from '../types.js'

/** Structural payload of the parent-stream `subagent.*` frames the chat consumes.
 * `subagent.text` is declared in the events contract and the generated TS union;
 * the chat still reads these fields structurally so an older gateway that does
 * not emit it degrades gracefully (the transcript poll still delivers the reply). */
export interface ChildLivePayload {
  duration_seconds?: number | null
  is_error?: boolean | null
  subagent_id?: string | null
  text?: string | null
  tool_args?: Record<string, unknown> | null
  tool_call_id?: string | null
  tool_name?: string | null
  tool_preview?: string | null
}

/** One tool call the child started live (before its transcript row is flushed). */
export interface ChildLiveTool {
  args?: Record<string, unknown>
  callId?: string
  done: boolean
  isError?: boolean
  name: string
  preview?: string
  startedAt: number
}

export interface ChildChatState {
  /** Fence for async page loads: a register/reset during a flight invalidates it. */
  generation: number
  entries: ChildChatEntry[]
  error?: string
  cursor: null | string
  liveReasoning: string
  liveReasoningTruncated: boolean
  liveText: string
  liveTextTruncated: boolean
  liveTools: ChildLiveTool[]
  /** Terminal statuses stop the poll loop; `null` while the first page is out. */
  running: boolean | null
  status: 'error' | 'loading' | 'ready' | 'unavailable'
}

interface ChildChatPage {
  available?: boolean | null
  next_cursor?: null | string
  reset?: boolean | null
  rows: readonly unknown[]
  running?: boolean | null
}

/** Anything with the TUI gateway client's `request` (tests inject a stub). */
export interface ChildChatReader {
  request(method: string, params?: unknown): Promise<unknown>
}

const LIVE_LANE_CAP = 64 * 1024
/** Backfill bound: pages per load/catch-up burst (rows per page are the read's). */
const PAGE_BURST_CAP = 40
export const CHILD_CHAT_PAGE_ROWS = 100

/** Full tool result bodies need the child read's `include_tool_results` opt-in.
 * The declared `StoredTranscriptParams` contract and the regenerated TS already
 * carry the field, so current gateways accept it on every child read; the probe
 * below only catches an OLDER gateway that refuses it as an unknown key and
 * then downgrades this client to the compact projection for the rest of the
 * process (args + context previews, results only for the small set the default
 * projection preserves). */
let fullToolResults = true

/** Test seam: restore the probe so a suite can exercise both paths. */
export const resetFullToolResultsProbe = () => {
  fullToolResults = true
}

const paramsRejection = (error: unknown): boolean => {
  const code = (error as { code?: number } | null)?.code
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''

  return (
    code === 4000 ||
    code === 4001 ||
    code === -32602 ||
    message.includes('include_tool_results') ||
    /invalid params?/i.test(message)
  )
}

export const $childChats = map<Record<string, ChildChatState>>({})

export const getChildChat = (subagentId: string): ChildChatState | undefined => $childChats.get()[subagentId]

const initialState = (generation: number): ChildChatState => ({
  cursor: null,
  entries: [],
  generation,
  liveReasoning: '',
  liveReasoningTruncated: false,
  liveText: '',
  liveTextTruncated: false,
  liveTools: [],
  running: null,
  status: 'loading'
})

const patchChat = (subagentId: string, patch: (state: ChildChatState) => ChildChatState) => {
  const current = $childChats.get()

  if (!(subagentId in current)) {
    return
  }

  $childChats.setKey(subagentId, patch(current[subagentId]!))
}

/** Monotonic across the process, NOT per chat entry: releasing a chat deletes its state,
 * and a generation reused by the next registration would let an in-flight read for the
 * closed chat (same child id) pass the fence and populate the reopened one. */
let nextGeneration = 0

/** Open a chat: creates the fenced loading state. Live deltas and pages for a
 * child nobody registered are dropped, so memory stays bounded to open chats. */
export const registerChildChat = (subagentId: string): number => {
  const generation = ++nextGeneration
  $childChats.setKey(subagentId, initialState(generation))

  return generation
}

/** Close a chat: drops its rows. Reopening starts fresh from the first page. */
export const releaseChildChat = (subagentId: string) => {
  const chats = { ...$childChats.get() }
  delete chats[subagentId]
  $childChats.set(chats)
}

export const releaseAllChildChats = () => $childChats.set({})

const appendLane = (lane: string, delta: string): { text: string; truncated: boolean } => {
  const combined = `${lane}${delta}`
  const truncated = combined.length > LIVE_LANE_CAP

  return { text: truncated ? combined.slice(-LIVE_LANE_CAP) : combined, truncated }
}

/** A verbatim live delta (reply text or reasoning). Whitespace-only chunks are
 * meaningful in these lanes and are appended as-is. */
export const applyChildLiveDelta = (subagentId: string, kind: 'reasoning' | 'text', delta: string) => {
  if (!delta) {
    return
  }

  patchChat(subagentId, state => {
    if (kind === 'text') {
      const lane = appendLane(state.liveText, delta)

      return { ...state, liveText: lane.text, liveTextTruncated: lane.truncated || state.liveTextTruncated }
    }

    const lane = appendLane(state.liveReasoning, delta)

    return {
      ...state,
      liveReasoning: lane.text,
      liveReasoningTruncated: lane.truncated || state.liveReasoningTruncated
    }
  })
}

/** `subagent.tool`: the call is live until its transcript rows flush; args are
 * already display-redacted server-side. */
export const applyChildToolStart = (subagentId: string, p: ChildLivePayload) => {
  const name = p.tool_name ?? 'tool'

  patchChat(subagentId, state => {
    // A re-emitted start for the same call id (relay retry) never duplicates.
    const callId = p.tool_call_id ?? undefined
    const dup =
      (callId !== undefined && state.liveTools.some(tool => tool.callId === callId)) ||
      (callId === undefined && state.liveTools.some(tool => tool.name === name && !tool.done))

    if (dup) {
      return state
    }

    return {
      ...state,
      liveTools: [
        ...state.liveTools,
        {
          args: p.tool_args ?? undefined,
          callId,
          done: false,
          name,
          preview: p.tool_preview ?? (typeof p.text === 'string' ? p.text : undefined),
          startedAt: Date.now()
        }
      ]
    }
  })
}

/** `subagent.tool.completed`: settles the live frame by call id (falling back
 * to the oldest open call of that name); the result body stays with the
 * transcript poll. */
export const applyChildToolCompleted = (subagentId: string, p: ChildLivePayload) => {
  const name = p.tool_name ?? 'tool'

  patchChat(subagentId, state => {
    const index = state.liveTools.findIndex(tool =>
      tool.callId !== undefined && p.tool_call_id !== undefined
        ? tool.callId === p.tool_call_id
        : !tool.done && tool.name === name
    )

    if (index < 0) {
      return state
    }

    const liveTools = [...state.liveTools]
    liveTools[index] = {
      ...liveTools[index]!,
      done: true,
      isError: p.is_error === true
    }

    return { ...state, liveTools }
  })
}

/** A settled child no longer streams: clear the in-flight lanes (their content
 * is the next poll's rows) so the chat never freezes mid-word. */
export const markChildChatSettled = (subagentId: string) => {
  patchChat(subagentId, state => ({ ...state, running: false }))
}

const dropLiveToolCoveredBy = (liveTools: ChildLiveTool[], entry: ChildChatEntry) => {
  const callId = entry.toolCallId
  const index = liveTools.findIndex(tool =>
    callId !== undefined && tool.callId !== undefined ? tool.callId === callId : tool.name === entry.toolName
  )

  if (index < 0) {
    return liveTools
  }

  return [...liveTools.slice(0, index), ...liveTools.slice(index + 1)]
}

/** Merge one transcript page. The page's rows are the authority: new rows
 * append in order, and the live lanes shed exactly the parts the rows now
 * cover (a completed response's text/reasoning, a tool call's row), so live
 * content is never duplicated and in-flight deltas are never dropped. */
export const applyChildChatPage = (subagentId: string, page: ChildChatPage) => {
  patchChat(subagentId, state => {
    const available = page.available !== false
    const rows = toChildChatEntries(page.rows)
    let { entries, liveReasoning, liveText, liveTools } = state
    let liveReasoningTruncated = state.liveReasoningTruncated
    let liveTextTruncated = state.liveTextTruncated

    if (page.reset) {
      entries = []
      liveReasoning = ''
      liveText = ''
      liveTools = []
      liveReasoningTruncated = false
      liveTextTruncated = false
    }

    const seen = new Set(entries.map(entry => entry.id))
    let appended = 0

    for (const entry of rows) {
      // A cursor quirk can re-serve the page edge: page-level dedup by row id.
      if (seen.has(entry.id)) {
        continue
      }

      seen.add(entry.id)
      entries = [...entries, entry]
      appended++

      if (entry.role === 'assistant') {
        // Strip what this completed response covers from the live lanes; a
        // mismatch resets the lane to the transcript's authority (the only
        // content at risk is the not-yet-flushed tail, which the next poll
        // re-delivers).
        if (entry.text) {
          const stripped = stripLiveCovered(liveText, entry.text)
          liveText = stripped ?? ''
          liveTextTruncated = stripped === null ? false : liveTextTruncated
        }

        if (entry.reasoning) {
          const stripped = stripLiveCovered(liveReasoning, entry.reasoning)
          liveReasoning = stripped ?? ''
          liveReasoningTruncated = stripped === null ? false : liveReasoningTruncated
        }
      } else if (entry.role === 'tool') {
        liveTools = dropLiveToolCoveredBy(liveTools, entry)
      }
    }

    const running = typeof page.running === 'boolean' ? page.running : state.running

    return {
      ...state,
      cursor: page.next_cursor ?? null,
      entries,
      liveReasoning,
      liveReasoningTruncated,
      liveText,
      liveTextTruncated,
      liveTools: running === false ? [] : liveTools,
      running,
      // An unavailable read is only a dead end once the child stopped: a child the roster
      // knows but whose own session does not exist yet (queued behind the concurrency cap)
      // answers unavailable WHILE RUNNING, and the view must keep polling it into existence.
      status: !available ? (running === false ? 'unavailable' : 'loading') : 'ready'
    }
  })
}

export const setChildChatError = (subagentId: string, error: string) => {
  patchChat(subagentId, state => ({ ...state, error, status: state.status === 'loading' ? 'error' : state.status }))
}

const transcriptRequest = (gw: ChildChatReader, sid: string, subagentId: string, cursor: null | string) =>
  gw.request('session.transcript', {
    cursor: cursor ?? undefined,
    ...(fullToolResults ? { include_tool_results: true } : {}),
    limit: CHILD_CHAT_PAGE_ROWS,
    order: 'oldest',
    session_id: sid,
    subagent_id: subagentId
  }) as Promise<unknown>

const asPage = (value: unknown): ChildChatPage | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const page = value as Record<string, unknown>

  return {
    available: typeof page.available === 'boolean' ? page.available : null,
    next_cursor: typeof page.next_cursor === 'string' ? page.next_cursor : null,
    reset: page.reset === true,
    rows: Array.isArray(page.rows) ? page.rows : [],
    running: typeof page.running === 'boolean' ? page.running : null
  }
}

/** One page read merged (or the unavailable/error state set). Returns the page
 * so callers can loop catch-up. Respects the current generation fence. */
const readPage = async (gw: ChildChatReader, sid: string, subagentId: string, generation: number) => {
  const state = getChildChat(subagentId)

  if (!state || state.generation !== generation) {
    return null
  }

  let raw: unknown

  try {
    raw = await transcriptRequest(gw, sid, subagentId, state.cursor)
  } catch (error) {
    // The contract has not declared `include_tool_results` yet (the canonical
    // dispatcher refuses unknown keys): downgrade once and read again without
    // it rather than failing the chat.
    if (fullToolResults && paramsRejection(error)) {
      fullToolResults = false

      return readPage(gw, sid, subagentId, generation)
    }

    const current = getChildChat(subagentId)

    if (current && current.generation === generation) {
      setChildChatError(
        subagentId,
        error instanceof Error ? error.message : typeof error === 'string' ? error : 'transcript read failed'
      )
    }

    return null
  }

  if (getChildChat(subagentId)?.generation !== generation) {
    return null
  }

  const page = asPage(raw)

  if (page) {
    applyChildChatPage(subagentId, page)
  } else {
    setChildChatError(subagentId, 'transcript read failed')
  }

  return page
}

/** Backfill: read oldest pages forward until caught up (an empty page), the
 * child read is unavailable, or the burst cap is hit. `reset: true` restarts
 * from the first page inside the same flight. */
export const loadChildChat = async (gw: ChildChatReader, sid: string, subagentId: string) => {
  const generation = getChildChat(subagentId)?.generation

  if (generation === undefined) {
    return
  }

  for (let fetched = 0; fetched < PAGE_BURST_CAP; fetched++) {
    const page = await readPage(gw, sid, subagentId, generation)

    if (page === null || page.available === false || page.rows.length === 0) {
      return
    }
  }
}

/** Follow-up poll: continue after the held cursor. Loops while pages carry new
 * rows so a burst of writes cannot outrun the poll cadence. */
export const pollChildChat = async (gw: ChildChatReader, sid: string, subagentId: string) => {
  for (let read = 0; read < PAGE_BURST_CAP; read++) {
    const state = getChildChat(subagentId)

    if (!state || state.status === 'unavailable' || state.status === 'error') {
      return
    }

    const generation = state.generation
    const page = await readPage(gw, sid, subagentId, generation)

    if (page === null || page.available === false || page.rows.length === 0) {
      return
    }
  }
}

/** A complete-style terminal event for the child: schedule a final settle so
 * the last flush is read; the component's poll loop does the read itself. */
export const childChatIsTerminal = (status: string) =>
  status === 'completed' ||
  status === 'error' ||
  status === 'failed' ||
  status === 'interrupted' ||
  status === 'timeout'
