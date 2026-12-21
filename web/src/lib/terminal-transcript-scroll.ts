/** xterm-to-Ink scroll routing for the dashboard's real PTY-backed TUI. */

const WHEEL_PIXELS_PER_ROW = 50
export const MAX_TRANSCRIPT_SCROLL_ROWS_PER_EVENT = 20
const SHIFT_UP = '\u001b[1;2A'
const SHIFT_DOWN = '\u001b[1;2B'

interface TranscriptScrollableTerminal {
  attachCustomWheelEventHandler: (handler: (event: WheelEvent) => boolean) => void
  input: (data: string, wasUserInput?: boolean) => void
}

/** The TUI binds Shift+Up/Down to transcript scrolling and linked-history paging. */
export function transcriptScrollInput(rows: number): string {
  if (!Number.isFinite(rows) || rows === 0) return ''

  const direction = rows < 0 ? SHIFT_UP : SHIFT_DOWN
  const count = Math.min(MAX_TRANSCRIPT_SCROLL_ROWS_PER_EVENT, Math.max(1, Math.round(Math.abs(rows))))
  return direction.repeat(count)
}

export function wheelDeltaRows(deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0

  const rows = Math.max(1, Math.round(Math.abs(deltaY) / WHEEL_PIXELS_PER_ROW))
  return Math.sign(deltaY) * Math.min(MAX_TRANSCRIPT_SCROLL_ROWS_PER_EVENT, rows)
}

/** Route browser wheel input into Ink, so its own viewport can request older native pages. */
export function installTerminalWheelScroll(terminal: TranscriptScrollableTerminal): void {
  terminal.attachCustomWheelEventHandler(event => {
    const input = transcriptScrollInput(wheelDeltaRows(event.deltaY))

    if (input) {
      terminal.input(input, true)
      event.preventDefault()
      event.stopPropagation()
    }

    return false
  })
}
