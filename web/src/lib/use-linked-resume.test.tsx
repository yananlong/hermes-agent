// @vitest-environment jsdom
/**
 * The chat pane's linked-session verdict, driven through the real hook and the
 * real gate (web/src/lib/linked-session.ts). Only the transport is mocked: the
 * single-session lookup (`GET /api/sessions/{id}`) and the host-capability
 * socket. Everything these assertions describe — fail closed on an unanswered
 * lookup, read-only exactly for a verified pointer — is decided in this module.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ getSessionDetail: vi.fn() }));

vi.mock("@/lib/api", () => ({ api: apiMocks }));
// The capability note opens its own gateway socket; this test is about the
// verdict, so the host answer is absent (a gateway that predates the RPC).
vi.mock("@/lib/use-foreign-capability", () => ({ useForeignCapability: () => undefined }));
vi.mock("@/i18n", () => ({
  useI18n: () => ({
    t: {
      sessions: {
        linkedHostStore: "{agent} store unavailable on {host}",
        linkedHostUnnamed: "the host",
        linkedHostWritable: "{agent} can append",
        linkedResumeUnverified: "Could not verify this session",
      },
    },
  }),
}));

import { useLinkedChatState } from "./use-linked-resume";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ProbeState {
  agent: string | null;
  gate: boolean;
  overlay: string;
  pending: boolean;
  readOnly: boolean;
  unverifiedNote: string | null | undefined;
}

function Probe({ id }: { id: string | null }) {
  const state = useLinkedChatState(id, "worker_beta");
  const view: ProbeState = {
    agent: state.agent,
    gate: state.gate,
    overlay: state.overlay,
    pending: state.pending,
    readOnly: state.readOnly,
    unverifiedNote: state.unverifiedNote,
  };

  return <output data-testid="state">{JSON.stringify(view)}</output>;
}

let container: HTMLDivElement;
let root: Root;

async function render(id: string | null): Promise<ProbeState> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Probe id={id} />));
  return JSON.parse(container.querySelector("output")?.textContent ?? "{}") as ProbeState;
}

beforeEach(() => {
  apiMocks.getSessionDetail.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

describe("useLinkedChatState", () => {
  it("fails closed with a loading state until the lookup answers", async () => {
    apiMocks.getSessionDetail.mockReturnValue(new Promise(() => {}));

    const state = await render("codex-thread");

    expect(state).toMatchObject({ gate: true, overlay: "loading", pending: true, readOnly: false });
    expect(apiMocks.getSessionDetail).toHaveBeenCalledWith("codex-thread", "worker_beta");
  });

  it("opens a verified Codex pointer read-only instead of refusing it", async () => {
    apiMocks.getSessionDetail.mockResolvedValue({ id: "codex-thread", codex_linked: true });

    const state = await render("codex-thread");

    expect(state).toMatchObject({
      agent: "codex",
      gate: false,
      overlay: "none",
      pending: false,
      readOnly: true,
      unverifiedNote: null,
    });
  });

  it("keeps an ordinary row writable", async () => {
    apiMocks.getSessionDetail.mockResolvedValue({ id: "normal", title: "Normal" });

    const state = await render("normal");

    expect(state).toMatchObject({ agent: null, gate: false, readOnly: false });
  });

  it("refuses a lookup that could not answer, and says so", async () => {
    apiMocks.getSessionDetail.mockRejectedValue(
      Object.assign(new Error("store busy"), { status: 503 }),
    );

    const state = await render("unreadable");

    expect(state).toMatchObject({
      gate: true,
      overlay: "blocked",
      pending: false,
      readOnly: false,
      unverifiedNote: "Could not verify this session",
    });
  });

  it("treats a definitive 404 as an ordinary (missing) session, not a pointer", async () => {
    apiMocks.getSessionDetail.mockRejectedValue(
      Object.assign(new Error("not found"), { status: 404 }),
    );

    const state = await render("gone");

    expect(state).toMatchObject({ agent: null, gate: false, overlay: "none", readOnly: false });
  });
});
