import { describe, expect, it, vi } from "vitest";

import { installTerminalTouchScroll } from "./terminal-touch-scroll";

function touchEvent(type: string, y: number): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const touch = { clientY: y } as Touch;

  Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [touch] });
  Object.defineProperty(ev, "changedTouches", { value: [touch] });

  return ev;
}

function term() {
  return { input: vi.fn() };
}

describe("installTerminalTouchScroll", () => {
  it("routes one-finger vertical drags to Ink transcript scroll input", () => {
    const host = new EventTarget() as HTMLElement;
    const terminal = term();
    const cleanup = installTerminalTouchScroll(host, terminal);

    host.dispatchEvent(touchEvent("touchstart", 200));
    const move = touchEvent("touchmove", 164);
    host.dispatchEvent(move);

    expect(terminal.input).toHaveBeenCalledWith("\u001b[1;2B\u001b[1;2B", true);
    expect(move.defaultPrevented).toBe(true);

    cleanup();
  });

  it("keeps routing scroll input to Ink when xterm is at its buffer boundary", () => {
    const host = new EventTarget() as HTMLElement;
    const terminal = term();
    const cleanup = installTerminalTouchScroll(host, terminal);

    host.dispatchEvent(touchEvent("touchstart", 100));
    const move = touchEvent("touchmove", 136);
    host.dispatchEvent(move);

    expect(terminal.input).toHaveBeenCalledWith("\u001b[1;2A\u001b[1;2A", true);
    expect(move.defaultPrevented).toBe(true);

    cleanup();
  });

  it("removes listeners on cleanup", () => {
    const host = new EventTarget() as HTMLElement;
    const terminal = term();
    const cleanup = installTerminalTouchScroll(host, terminal);

    cleanup();

    host.dispatchEvent(touchEvent("touchstart", 200));
    host.dispatchEvent(touchEvent("touchmove", 164));

    expect(terminal.input).not.toHaveBeenCalled();
  });
});
