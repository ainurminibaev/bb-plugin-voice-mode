// The 0.2.9 wire must stay byte-for-byte for old web clients and APK 0.2.
// test/fixtures/legacy-wire-0.2.9.json was recorded by running this file
// against v0.2.9 (f126f8b) with RECORD_LEGACY_WIRE=1. Random tokens are masked.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "../server";

const FILE = join(__dirname, "fixtures/legacy-wire-0.2.9.json");

class FakeUpstream {
  static all: FakeUpstream[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string, readonly init: unknown) { FakeUpstream.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  emit(event: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(event) }); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
}

vi.mock("../codex-voice-socket", () => ({
  CodexVoiceSocket: class { constructor() { return new FakeUpstream("codex-app-server", {}); } },
}));

beforeEach(() => {
  FakeUpstream.all = [];
  vi.stubGlobal("WebSocket", Object.assign(FakeUpstream, { OPEN: 1 }));
  vi.spyOn(Math, "random").mockReturnValue(0.25);
  // Barge-in trimming depends on elapsed milliseconds; a frozen clock keeps the wire deterministic.
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function host(settings: Record<string, string | number | boolean>) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "voice-mode",
    settings,
    sdk: {
      threads: {
        get: async () => ({ status: "idle", title: "Fix the build" }),
        output: async () => ({ output: "Build is green." }),
        send: async () => ({}),
        events: { list: async () => [] },
        stop: async () => ({}),
        interactions: { list: async () => [] },
      },
      subscribe: () => () => {},
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "codex-realtime", method: "realtimeConnection" }],
        callRpc: async () => ({ protocol: "openai-realtime", url: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1", headers: { authorization: "Bearer proxy-token" }, model: "gpt-realtime-2.1" }),
      },
    } as never,
  });
  plugin(bb);
  return harness;
}

function mask(frames: readonly (string | Uint8Array)[]): string[] {
  return frames.map(frame => String(frame).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<uuid>"));
}

async function realtimeCall() {
  const harness = host({ connection: "auto" });
  const browser = await harness.experimental_openWebSocket("/session?threadId=thr_test123&transport=buffered");
  await flush();
  const up = FakeUpstream.all.at(-1)!;
  up.open();
  up.emit({ type: "session.updated" });
  await browser.receive(JSON.stringify({ type: "CLIENT_READY" }));
  await browser.receive(JSON.stringify({ type: "AUDIO", base64Data: "AAAA" }));
  up.emit({ type: "response.created" });
  up.emit({ type: "response.output_audio.delta", delta: "AQID", item_id: "i1" });
  up.emit({ type: "input_audio_buffer.speech_started" });
  up.emit({ type: "input_audio_buffer.committed", item_id: "u1" });
  up.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "привет" });
  up.emit({ type: "response.output_audio_transcript.done", transcript: "Здравствуйте" });
  up.emit({ type: "response.done", response: { output: [] } });
  await flush();
  await browser.receive(JSON.stringify({ type: "END" }));
  await flush();
  return { browser: mask(browser.sent), upstream: mask(up.sent) };
}

async function liveCall() {
  const harness = host({ connection: "codex-live-first", codexLiveVoice: "cove" });
  const browser = await harness.experimental_openWebSocket("/session?threadId=thr_test123&transport=buffered");
  await flush();
  const live = FakeUpstream.all.at(-1)!;
  live.open();
  live.emit({ type: "session.started" });
  await browser.receive(JSON.stringify({ type: "CLIENT_READY" }));
  live.emit({ type: "session.output_audio.delta", delta: "AQID", pts: 0 });
  await flush();
  await browser.close(1006);
  const resumed = await harness.experimental_openWebSocket("/session?threadId=thr_test123&transport=resume");
  const token = JSON.parse(String((await Promise.resolve(browser)).sent[0])).token;
  await resumed.receive(JSON.stringify({ token, after: 1 }));
  await resumed.receive(JSON.stringify({ type: "END" }));
  await flush();
  return { browser: mask(browser.sent), resumed: mask(resumed.sent), upstream: mask(live.sent) };
}

it("keeps the 0.2.9 wire byte-for-byte for legacy clients", async () => {
  const recorded = { realtime: await realtimeCall(), live: await liveCall() };
  if (process.env.RECORD_LEGACY_WIRE === "1") {
    mkdirSync(join(__dirname, "fixtures"), { recursive: true });
    writeFileSync(FILE, JSON.stringify(recorded, null, 1) + "\n");
  }
  const golden = JSON.parse(readFileSync(FILE, "utf8"));
  expect(recorded.realtime.browser.length).toBeGreaterThan(3);
  expect(recorded.live.resumed[0]).toBe('{"type":"RESUMED"}');
  expect(recorded).toEqual(golden);
});
