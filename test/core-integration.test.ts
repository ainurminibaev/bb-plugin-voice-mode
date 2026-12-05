// The TypeScript core against the real server plugin in the fake BB host.
// contract/v1/tools/matrix.sh also runs this file inside a v0.2.9 (f126f8b) checkout,
// where capabilities is missing and the core must take the legacy path.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "../server";
import { VoiceCore, type CoreEvent } from "../core/ts/src/core";
import type { AudioSink, CorePorts } from "../core/ts/src/ports";

const EXPECT = process.env.EXPECT_PROTOCOL ?? "1.0";
const THREAD = "thr_matrix1";
const PREFIX = "https://bb.test/api/v1/plugins/voice-mode/http";

class FakeUpstream {
  static all: FakeUpstream[] = [];
  readyState = 0;
  sent: Record<string, any>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string, readonly init: unknown) { FakeUpstream.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  emit(event: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(event) }); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
}

vi.mock("../codex-voice-socket", () => ({
  CodexVoiceSocket: class { constructor() { return new FakeUpstream("codex-app-server", {}); } },
}));

beforeEach(() => {
  FakeUpstream.all = [];
  vi.stubGlobal("WebSocket", Object.assign(FakeUpstream, { OPEN: 1 }));
});
afterEach(() => vi.unstubAllGlobals());

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function settle() {
  for (let i = 0; i < 6; i++) await tick();
}

function setup(cookie: string) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "voice-mode",
    settings: { connection: "auto", profiles: JSON.stringify([{ profileId: "demo-host", revision: 1, name: "Demo Host", threads: [THREAD] }]) },
    sdk: {
      threads: {
        get: async () => ({ status: "idle", title: "Matrix" }),
        output: async () => ({ output: "" }),
        send: async () => ({}),
        events: { list: async () => [] },
        stop: async () => ({}),
        interactions: { list: async () => [] },
      },
      subscribe: () => () => {},
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "codex-realtime", method: "realtimeConnection" }],
        callRpc: async () => ({ protocol: "openai-realtime", url: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1", headers: {}, model: "gpt-realtime-2.1" }),
      },
    } as never,
  });
  plugin(bb);
  const audioOps: string[] = [];
  let sink: AudioSink | null = null;
  const sockets: Array<{ pump(): void; drop(): Promise<void>; session: Awaited<ReturnType<typeof harness.experimental_openWebSocket>> | null }> = [];
  const ports: CorePorts = {
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: h => clearTimeout(h as never) },
    http: {
      getJson: (url, done) => {
        void harness.fetchHttp("GET", url.slice(PREFIX.length)).then(
          async response => done({ status: response.status, body: response.status === 200 ? await response.json() : undefined }),
          // The fake host throws for an unregistered route; real BB answers 404
          // ("plugin has no GET route"), as a real BB host does for Voice Mode 0.2.9.
          error => done(/no http route/u.test(String(error)) ? { status: 404 } : null),
        );
      },
    },
    sockets: {
      open: (url, listener) => {
        const path = url.replace(/^wss:\/\/bb\.test\/api\/v1\/plugins\/voice-mode\/http/u, "");
        let delivered = 0;
        let closed = false;
        const entry = {
          session: null as Awaited<ReturnType<typeof harness.experimental_openWebSocket>> | null,
          pump() {
            const s = entry.session;
            if (!s) return;
            while (delivered < s.sent.length) listener.message(String(s.sent[delivered++]));
            const serverClose = s.closeCalls.find(c => c.code !== null);
            if (serverClose && !closed) {
              closed = true;
              listener.closed(serverClose.code ?? 1006, serverClose.reason ?? "");
            }
          },
          /** The network drops the socket: the server sees a close, the core gets 1006. */
          async drop() {
            closed = true;
            await entry.session?.close(1006);
            listener.closed(1006, "");
          },
        };
        sockets.push(entry);
        void harness.experimental_openWebSocket(path, { headers: { cookie } }).then(session => {
          entry.session = session;
          listener.open();
          entry.pump();
        });
        return {
          send: text => {
            if (!entry.session || closed) return false;
            void entry.session.receive(text);
            return true;
          },
          close: (code) => {
            if (closed) return;
            closed = true;
            void entry.session?.close(code);
          },
        };
      },
    },
    audio: {
      start: (config, s) => { sink = s; audioOps.push(`start:${config.inputHz}`); },
      enqueue: data => audioOps.push(`enqueue:${data}`),
      interrupt: () => audioOps.push("interrupt"),
      stop: () => audioOps.push("stop"),
    },
    access: { status: () => "host", pair: () => {}, unpair: () => {} },
  };
  const core = new VoiceCore(ports, { baseUrl: "https://bb.test", runtime: "ts", allowLegacy: true });
  const events: CoreEvent[] = [];
  core.subscribe(e => events.push(e));
  const pump = async () => {
    await settle();
    for (const s of sockets) s.pump();
    await settle();
    for (const s of sockets) s.pump();
  };
  return { core, audioOps, sink: () => sink!, pump, events, sockets };
}

it(`completes a call through the core on protocol ${EXPECT}`, async () => {
  const { core, audioOps, sink, pump, events } = setup("better-auth.session_token=owner");
  core.start(THREAD);
  await pump();
  expect(core.snapshot()).toMatchObject({ phase: "checking", protocol: EXPECT === "1.0" ? "1.0" : "legacy-0.2" });
  if (EXPECT === "1.0") expect(core.snapshot()).toMatchObject({ profile: { profileId: "demo-host", revision: 1, name: "Demo Host" } });
  expect(core.snapshot().callId === null).toBe(EXPECT !== "1.0");
  const up = FakeUpstream.all.at(-1)!;
  up.open();
  up.emit({ type: "session.updated" });
  await pump();
  expect(audioOps).toEqual(["start:24000"]);
  sink().ready();
  await pump();
  expect(core.snapshot().phase).toBe("listening");
  sink().mic("AAAA", 2);
  await pump();
  expect(up.sent.filter(m => m.type === "input_audio_buffer.append").map(m => m.audio)).toEqual(["AAAA"]);
  up.emit({ type: "response.output_audio.delta", delta: "AQID" });
  await pump();
  expect(audioOps.at(-1)).toBe("enqueue:AQID");
  sink().playback(true);
  expect(core.snapshot().phase).toBe("speaking");
  sink().playback(false);
  core.end();
  await pump();
  expect(up.readyState).toBe(3);
  expect(core.snapshot()).toMatchObject({ phase: "available", reason: "ended" });
  expect(events.filter(e => e.type === "ended")).toEqual([{ type: "ended", reason: "user" }]);
});

it(`resumes a dropped call through the core on protocol ${EXPECT}`, async () => {
  const { core, sink, pump, sockets } = setup("better-auth.session_token=owner");
  core.start(THREAD);
  await pump();
  const up = FakeUpstream.all.at(-1)!;
  up.open();
  up.emit({ type: "session.updated" });
  await pump();
  sink().ready();
  await pump();
  await sockets[0].drop();
  expect(core.snapshot()).toMatchObject({ phase: "checking", reason: "resume" });
  up.emit({ type: "response.output_audio.delta", delta: "BBBB" });
  await new Promise(resolve => setTimeout(resolve, 150));
  await pump();
  expect(sockets).toHaveLength(2);
  expect(core.snapshot().phase).toBe("listening");
  expect(up.readyState).toBe(1);
  core.end();
  await pump();
});
