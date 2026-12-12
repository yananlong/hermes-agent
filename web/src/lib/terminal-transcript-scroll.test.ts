import { describe, expect, it, vi } from "vitest";

import {
  installTerminalWheelScroll,
  transcriptScrollInput,
  wheelDeltaRows,
} from "./terminal-transcript-scroll";

describe("dashboard transcript scrolling", () => {
  it("maps wheel directions to the Shift+Up/Down keys handled by Ink", () => {
    expect(wheelDeltaRows(-100)).toBe(-2);
    expect(wheelDeltaRows(100)).toBe(2);
    expect(transcriptScrollInput(-2)).toBe("\u001b[1;2A\u001b[1;2A");
    expect(transcriptScrollInput(2)).toBe("\u001b[1;2B\u001b[1;2B");
    expect(wheelDeltaRows(0)).toBe(0);
  });

  it("sends wheel input to the PTY and prevents xterm from scrolling its output buffer", () => {
    let handleWheel: ((event: WheelEvent) => boolean) | undefined;
    const input = vi.fn();
    installTerminalWheelScroll({
      attachCustomWheelEventHandler: handler => {
        handleWheel = handler;
      },
      input,
    });

    const event = {
      deltaY: -50,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as WheelEvent;

    expect(handleWheel?.(event)).toBe(false);
    expect(input).toHaveBeenCalledWith("\u001b[1;2A", true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });
});
