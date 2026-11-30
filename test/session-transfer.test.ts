import { afterEach, expect, it, vi } from "vitest";
import { sessionFor, undockedSession } from "../session";

afterEach(() => vi.unstubAllGlobals());

it("keeps a transfer notice available after the buffered socket closes until dismissed", async () => {
  let socket!: TestSocket;
  class TestSocket {
    constructor() { socket = this; }
    close = vi.fn();
    onmessage?: (frame: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
  }
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal("window", { location: { href: "https://bb.example/" } });
  const session = sessionFor("thr_transfer");
  await session.start();
  socket.onmessage?.({ data: JSON.stringify({ seq: 1, event: { type: "ENDED", reason: "transferred" } }) });
  socket.onclose?.({ code: 1000 });
  await vi.waitFor(() => expect(session.getState().phase).toBe("transferred"));
  expect(undockedSession()).toBe(session);
  await session.stop();
  expect(session.getState().phase).toBe("off");
  expect(undockedSession()).toBeNull();
});
