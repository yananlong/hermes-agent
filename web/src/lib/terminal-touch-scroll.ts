import { MAX_TRANSCRIPT_SCROLL_ROWS_PER_EVENT, transcriptScrollInput } from "./terminal-transcript-scroll";

interface ScrollableTerminal {
  input: (data: string, wasUserInput?: boolean) => void;
}

const TOUCH_SCROLL_PX_PER_LINE = 18;
const TOUCH_SCROLL_MIN_PX = 2;
const CAPTURE = { capture: true } as const;
const PASSIVE_CAPTURE = { capture: true, passive: true } as const;
const ACTIVE_CAPTURE = { capture: true, passive: false } as const;

function firstTouchY(ev: TouchEvent): number | null {
  const touch = ev.touches[0] ?? ev.changedTouches[0];

  return touch ? touch.clientY : null;
}

/**
 * Route touch drags through Ink's transcript viewport rather than xterm scrollback.
 *
 * iPadOS WebKit does not translate a finger drag inside the terminal into wheel
 * events or native scrollbar dragging. Convert each drag into the Shift+Up/Down
 * sequences that the embedded TUI uses for transcript scrolling and linked
 * history paging.
 */
export function installTerminalTouchScroll(host: HTMLElement, term: ScrollableTerminal): () => void {
  let lastY: number | null = null;
  let residualPx = 0;

  const reset = () => {
    lastY = null;
    residualPx = 0;
  };

  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) {
      reset();
      return;
    }

    lastY = firstTouchY(ev);
    residualPx = 0;
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 1 || lastY === null) {
      reset();
      return;
    }

    const nextY = firstTouchY(ev);
    if (nextY === null) {
      reset();
      return;
    }

    const deltaPx = lastY - nextY;
    lastY = nextY;

    if (Math.abs(deltaPx) < TOUCH_SCROLL_MIN_PX) {
      return;
    }

    residualPx += deltaPx;
    const lines = residualPx / TOUCH_SCROLL_PX_PER_LINE;
    const wholeLines = lines < 0 ? Math.ceil(lines) : Math.floor(lines);

    if (wholeLines === 0) {
      return;
    }

    const rows = Math.sign(wholeLines) * Math.min(Math.abs(wholeLines), MAX_TRANSCRIPT_SCROLL_ROWS_PER_EVENT);
    residualPx -= rows * TOUCH_SCROLL_PX_PER_LINE;
    term.input(transcriptScrollInput(rows), true);
    ev.preventDefault();
    ev.stopPropagation();
  };

  host.addEventListener("touchstart", onTouchStart, PASSIVE_CAPTURE);
  host.addEventListener("touchmove", onTouchMove, ACTIVE_CAPTURE);
  host.addEventListener("touchcancel", reset, CAPTURE);
  host.addEventListener("touchend", reset, CAPTURE);

  return () => {
    host.removeEventListener("touchstart", onTouchStart, PASSIVE_CAPTURE);
    host.removeEventListener("touchmove", onTouchMove, ACTIVE_CAPTURE);
    host.removeEventListener("touchcancel", reset, CAPTURE);
    host.removeEventListener("touchend", reset, CAPTURE);
  };
}
