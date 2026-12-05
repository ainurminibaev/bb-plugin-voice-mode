import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { parseProtocol, subjectOf, toV1 } from "../v1";
import { addressInstruction, parseProfiles, resolveTarget } from "../profiles";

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
  ofType(type: string) { return this.sent.filter(m => m.type === type); }
}

vi.mock("../codex-voice-socket", () => ({
  CodexVoiceSocket: class { constructor() { return new FakeUpstream("codex-app-server", {}); } },
}));

beforeEach(() => {
  FakeUpstream.all = [];
  vi.stubGlobal("WebSocket", Object.assign(FakeUpstream, { OPEN: 1 }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const THREAD = "thr_profile1";
const PROFILES = JSON.stringify([{
  profileId: "demo-host", revision: 3, name: "Demo Host", language: "ru",
  voices: { live: "juniper", realtime: "cedar" },
  threads: [THREAD], integrations: [{ targetId: "tgt_meeting_demo", threadId: "thr_meeting1" }],
}]);
const COOKIE = { headers: { cookie: "theme=dark; better-auth.session_token=owner" } };

function host(settings: Record<string, string | number | boolean> = {}, bbData: { roster?: unknown; agentsMd?: string; firstPrompt?: string; slow?: boolean } = {}) {
  const later = <T,>(value: T) => (bbData.slow ? new Promise<T>(resolve => setTimeout(() => resolve(value), 5000)) : Promise.resolve(value));
  const { bb, harness } = createFakePluginHost({
    pluginId: "voice-mode",
    settings: { profiles: PROFILES, ...settings },
    sdk: {
      threads: {
        get: async () => ({ status: "idle", title: "Voice", projectId: "proj_demo1", environmentId: "env_demo1" }),
        promptHistory: async () => later(bbData.firstPrompt ? [
          { id: "m2", createdAt: 2, input: [{ type: "text", text: "later message" }] },
          { id: "m1", createdAt: 1, input: [{ type: "text", text: bbData.firstPrompt }] },
        ] : []),
        output: async () => ({ output: "" }),
        send: async () => ({}),
        events: { list: async () => [] },
        stop: async () => ({}),
        interactions: { list: async () => [] },
      },
      subscribe: () => () => {},
      plugins: {
        experimental_discoverRpc: async ({ method }: { method: string }) => method === "roster_list"
          ? (bbData.roster ? [{ pluginId: "agent-roster", method }] : [])
          : [{ pluginId: "codex-realtime", method: "realtimeConnection" }],
        callRpc: async ({ method }: { method: string }) => method === "roster_list"
          ? later(bbData.roster)
          : ({ protocol: "openai-realtime", url: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1", headers: {}, model: "gpt-realtime-2.1" }),
      },
      projects: {
        get: async () => ({ id: "proj_demo1", name: "Demo Project" }),
        fileContent: async ({ path }: { path: string }) => {
          if (path !== "AGENTS.md" || !bbData.agentsMd) throw new Error("not found");
          return later({ content: bbData.agentsMd, contentEncoding: "utf8", mimeType: "text/markdown", sizeBytes: bbData.agentsMd.length });
        },
      },
    } as never,
  });
  plugin(bb);
  return harness;
}

const frames = (socket: { sent: readonly (string | Uint8Array)[] }) => socket.sent.map(f => JSON.parse(String(f)));

async function open(harness: ReturnType<typeof host>, query: string, init = COOKIE) {
  const socket = await harness.experimental_openWebSocket(`/session?${query}`, init);
  await flush();
  return socket;
}

describe("capabilities", () => {
  it("answers negotiation data and the target's profile without the instruction", async () => {
    const harness = host();
    const answer = async (path: string) => (await harness.fetchHttp("GET", path)).json() as Promise<Record<string, any>>;
    const plain = await answer("/capabilities");
    expect(plain).toMatchObject({ service: "bb-voice-mode", protocols: [{ major: 1, minor: 0 }], required: [], audio: { sampleRate: 24000 } });
    expect(plain.target).toBeUndefined();
    const profiled = await answer(`/capabilities?target=${THREAD}`);
    expect(profiled.target).toEqual({ status: "ok", profile: { profileId: "demo-host", revision: 3, name: "Demo Host" } });
    expect(Object.keys(profiled.target.profile)).toEqual(["profileId", "revision", "name"]);
    expect((await answer("/capabilities?target=thr_other1")).target).toEqual({ status: "ok", profile: null });
    expect((await answer("/capabilities?target=tgt_unknown")).target).toEqual({ status: "forbidden" });
    expect((await answer("/capabilities?target=../x")).target).toEqual({ status: "unknown" });
  });
});

describe("v1 session", () => {
  it("sends HELLO, then sequenced v1 events with peer state and error codes", async () => {
    const harness = host({ connection: "auto" });
    const socket = await open(harness, `protocol=1.0&clientCore=ts%2F1.0.0&target=${THREAD}&transport=buffered`);
    const [hello] = frames(socket);
    expect(hello).toMatchObject({
      type: "HELLO", protocol: { major: 1, minor: 0 }, profile: { profileId: "demo-host", revision: 3, name: "Demo Host" },
      audio: { inputHz: 24000, outputHz: 24000 }, resume: { windowMs: 8000 },
    });
    expect(hello.callId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(hello.resume.token).toMatch(/^[0-9a-f-]{36}$/u);
    const up = FakeUpstream.all.at(-1)!;
    up.open();
    up.emit({ type: "session.updated" });
    await flush();
    up.onclose?.({ code: 1011, reason: "boom" });
    await flush();
    const events = frames(socket).slice(1);
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.map(e => e.event.type)).toEqual(["READY", "PEER", "ERROR", "ENDED"]);
    expect(events[1].event).toEqual({ type: "PEER", state: "idle", status: "idle" });
    expect(events[2].event).toMatchObject({ type: "ERROR", code: "server", retryable: true });
    expect(events[3].event).toEqual({ type: "ENDED", reason: "serverEnded" });
  });

  it("applies the profile's voices to Realtime and Live 1.1", async () => {
    const harness = host({ connection: "auto", voice: "marin" });
    await open(harness, `protocol=1.0&target=${THREAD}&transport=buffered`);
    const rt = FakeUpstream.all.at(-1)!;
    rt.open();
    expect(rt.ofType("session.update")[0].session.audio.output.voice).toBe("cedar");

    const liveHost = host({ connection: "codex-live-first", codexLiveVoice: "cove" });
    await open(liveHost, `protocol=1.0&target=${THREAD}&transport=buffered`);
    const live = FakeUpstream.all.at(-1)!;
    live.open();
    expect(live.ofType("session.start")[0].session.audio.output.voice).toBe("juniper");
  });

  const ROSTER = { roles: [
    { name: "Demo Agent", responsibility: "answers demo questions", active: { kind: "thread", threadId: "thr_plain1" } },
    { name: "Other Agent", responsibility: "other work", active: { kind: "thread", threadId: "thr_other1" } },
  ] };

  it("speaks as the target thread's agent, read from BB, on Live 1.1 and Realtime", async () => {
    const bbData = { roster: ROSTER, agentsMd: "# Demo\nDemo project for tests.\n\n## Agent rules\nUse subthreads.", firstPrompt: "You keep the demo calendar." };
    const liveHost = host({ connection: "codex-live-first", codexLiveVoice: "cove" }, bbData);
    await open(liveHost, "threadId=thr_plain1&transport=buffered");
    const live = FakeUpstream.all.at(-1)!;
    live.open();
    const [start] = live.ofType("session.start");
    const identity = start.session.input[0].content[0].text as string;
    expect(start.session.input[0].role).toBe("developer");
    expect(start.session.persona).toBe(identity);
    expect(identity).toContain("Ты — Demo Agent, answers demo questions. Если спросят, кто ты, называйся Demo Agent.");
    expect(identity).toContain("<задание_треда>\nYou keep the demo calendar.\n</задание_треда>");
    expect(identity).toContain("Ты говоришь за проект «Demo Project».");
    expect(identity).toContain("<о_проекте>\nDemo project for tests.\n</о_проекте>");
    expect(identity).not.toContain("Use subthreads");
    expect(identity).not.toContain("Other Agent");
    expect(identity).not.toContain("later message");
    expect(identity.length).toBeLessThanOrEqual(2000);
    expect(start.session.instructions).not.toContain("Demo Agent");

    const rtHost = host({ connection: "auto" }, bbData);
    await open(rtHost, `protocol=1.0&target=thr_plain1&transport=buffered`);
    const rt = FakeUpstream.all.at(-1)!;
    rt.open();
    const instructions = rt.ofType("session.update")[0].session.instructions as string;
    expect(instructions).toContain("\n\nКто ты в этом звонке.\n");
    expect(instructions.indexOf("Кто ты в этом звонке")).toBeGreaterThan(100);
  });

  it("starts without identity when BB is slower than the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const harness = host({ connection: "codex-live-first", codexLiveVoice: "cove" }, { roster: ROSTER, slow: true });
    const socket = harness.experimental_openWebSocket("/session?threadId=thr_plain1&transport=buffered", COOKIE);
    await vi.advanceTimersByTimeAsync(1499);
    expect(FakeUpstream.all.length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await socket;
    const live = FakeUpstream.all.at(-1)!;
    live.open();
    const [start] = live.ofType("session.start");
    expect(start.session.persona).toBeUndefined();
  });

  it("adds the user's name and informal address to both models, on legacy calls too", async () => {
    const settings = { userName: "Alex", addressForm: "informal" };
    const harness = host({ connection: "auto", ...settings });
    await open(harness, "threadId=thr_plain1&transport=buffered");
    const rt = FakeUpstream.all.at(-1)!;
    rt.open();
    const [update] = rt.ofType("session.update");
    expect(update.session.instructions.endsWith("\n\nСобеседника зовут Alex. Можно обращаться по имени. Обращайся к собеседнику на «ты».")).toBe(true);

    const liveHost = host({ connection: "codex-live-first", codexLiveVoice: "cove", ...settings });
    await open(liveHost, "threadId=thr_plain1&transport=buffered");
    const live = FakeUpstream.all.at(-1)!;
    live.open();
    const [start] = live.ofType("session.start");
    expect(start.session.instructions).toContain("Собеседника зовут Alex.");
    expect(start.session.instructions).toContain("на «ты»");
    expect(start.session.persona).toBeUndefined();
  });

  it("adds nothing about address with default settings", async () => {
    const harness = host({ connection: "auto" });
    await open(harness, "threadId=thr_plain1&transport=buffered");
    const rt = FakeUpstream.all.at(-1)!;
    rt.open();
    const [update] = rt.ofType("session.update");
    expect(update.session.instructions).not.toMatch(/Собеседника зовут|на «ты»/u);
  });

  it("does not apply profiles to legacy calls on the same thread", async () => {
    const harness = host({ connection: "codex-live-first", codexLiveVoice: "cove" });
    await open(harness, `threadId=${THREAD}&transport=buffered`);
    const live = FakeUpstream.all.at(-1)!;
    live.open();
    const [start] = live.ofType("session.start");
    expect(start.session.persona).toBeUndefined();
    expect(start.session.audio.output.voice).toBe("cove");
  });

  it("routes an integration target to its thread and refuses unknown targets and majors", async () => {
    const harness = host();
    const meeting = await open(harness, "protocol=1.0&target=tgt_meeting_demo&transport=buffered");
    expect(frames(meeting)[0]).toMatchObject({ type: "HELLO", profile: { profileId: "demo-host" } });
    const unknown = await open(harness, "protocol=1.0&target=tgt_nope&transport=buffered");
    expect(unknown.closeCalls.at(-1)?.code).toBe(4403);
    expect(unknown.sent).toHaveLength(0);
    const future = await open(harness, `protocol=2.0&target=${THREAD}&transport=buffered`);
    expect(future.closeCalls.at(-1)?.code).toBe(4426);
  });

  it("reports a client END as ended by the user", async () => {
    const harness = host();
    const socket = await open(harness, `protocol=1.0&target=${THREAD}&transport=buffered`);
    await socket.receive(JSON.stringify({ type: "END" }));
    await flush();
    expect(frames(socket).at(-1)).toMatchObject({ event: { type: "ENDED", reason: "user" } });
  });

  it("transfers the call when a second v1 client opens the same thread", async () => {
    const harness = host();
    const first = await open(harness, `protocol=1.0&target=${THREAD}&transport=buffered`);
    await open(harness, `protocol=1.0&target=${THREAD}&transport=buffered`);
    expect(frames(first).at(-1)).toMatchObject({ event: { type: "ENDED", reason: "transferred" } });
  });
});

describe("v1 resume", () => {
  async function dropped(fakeTimers = false) {
    const harness = host({ connection: "auto" });
    const socket = await open(harness, `protocol=1.0&target=${THREAD}&transport=buffered`);
    const [hello] = frames(socket);
    const up = FakeUpstream.all.at(-1)!;
    up.open();
    up.emit({ type: "session.updated" });
    await flush();
    const after = frames(socket).at(-1).seq as number;
    if (fakeTimers) vi.useFakeTimers();
    await socket.close(1006);
    up.emit({ type: "response.output_audio.delta", delta: "AQID" });
    return { harness, hello, after, up };
  }
  const resumeQuery = `protocol=1.0&target=${THREAD}&transport=resume`;

  it("resumes once per token, rotates it and replays only missing events", async () => {
    const { harness, hello, after } = await dropped();
    const next = await open(harness, resumeQuery);
    await next.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    const [resumed, ...replay] = frames(next);
    expect(resumed.type).toBe("RESUMED");
    expect(resumed.token).not.toBe(hello.resume.token);
    expect(replay).toEqual([{ seq: after + 1, event: { type: "AUDIO", base64Data: "AQID" } }]);
    await next.close(1006);
    const reused = await open(harness, resumeQuery);
    await reused.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    expect(reused.closeCalls.at(-1)?.code).toBe(4410);
    const rotated = await open(harness, resumeQuery);
    await rotated.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: resumed.token, after: after + 1 }));
    expect(frames(rotated)[0].type).toBe("RESUMED");
  });

  it("refuses a resume from another BB subject or for another target", async () => {
    const { harness, hello, after, up } = await dropped();
    const stranger = await open(harness, resumeQuery, { headers: { cookie: "theme=dark; better-auth.session_token=someone-else" } });
    await stranger.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    expect(stranger.closeCalls.at(-1)?.code).toBe(4410);
    const otherTarget = await open(harness, "protocol=1.0&target=thr_other1&transport=resume");
    await otherTarget.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    expect(otherTarget.closeCalls.at(-1)?.code).toBe(4410);
    expect(up.readyState).toBe(1);
    // Other cookies of the origin may change between the call and its resume.
    const owner = await open(harness, resumeQuery, { headers: { cookie: "better-auth.session_token=owner; theme=light; better-auth.session_data=new" } });
    await owner.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    expect(frames(owner)[0].type).toBe("RESUMED");
  });

  it("refuses a resume after the window and ends the upstream", async () => {
    const { harness, hello, after, up } = await dropped(true);
    vi.advanceTimersByTime(7999);
    expect(up.readyState).toBe(1);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    expect(up.readyState).toBe(3);
    const late = await open(harness, resumeQuery);
    await late.receive(JSON.stringify({ type: "RESUME", callId: hello.callId, token: hello.resume.token, after }));
    expect(late.closeCalls.at(-1)?.code).toBe(4410);
  });
});

describe("v1 helpers", () => {
  it("binds the subject to the BB session cookie, Authorization or plugin token only", () => {
    const h = (init: Record<string, string>) => new Headers(init);
    expect(subjectOf(h({}))).toBe("");
    expect(subjectOf(h({ cookie: "theme=dark; _ga=1" }))).toBe("");
    const session = subjectOf(h({ cookie: "__Secure-better-auth.session_token=a; theme=dark" }));
    expect(session).toMatch(/^[0-9a-f]{64}$/u);
    expect(subjectOf(h({ cookie: "theme=light; __Secure-better-auth.session_token=a; x=1" }))).toBe(session);
    expect(subjectOf(h({ cookie: "__Secure-better-auth.session_token=b" }))).not.toBe(session);
    expect(subjectOf(h({ authorization: "Bearer x" }))).not.toBe(subjectOf(h({ authorization: "Bearer y" })));
    expect(subjectOf(h({}), new URL("http://h/s?token=t1"))).not.toBe(subjectOf(h({}), new URL("http://h/s?token=t2")));
    expect(subjectOf(h({ "x-bb-plugin-token": "t1" }))).toBe(subjectOf(h({}), new URL("http://h/s?token=t1")));
  });

  it("negotiates the minor down and rejects other majors", () => {
    expect(parseProtocol("1.0")).toEqual({ major: 1, minor: 0 });
    expect(parseProtocol("1.9")).toEqual({ major: 1, minor: 0 });
    expect(parseProtocol("2.0")).toBeNull();
    expect(parseProtocol("1")).toBeNull();
    expect(parseProtocol(null)).toBeNull();
  });

  it("maps 0.2.9 events to v1", () => {
    expect(toV1({ type: "AGENT_STATUS", status: "starting" })).toEqual({ type: "PEER", state: "working", status: "starting" });
    expect(toV1({ type: "AGENT_STATUS", status: "waiting for you" })).toMatchObject({ state: "waitingApproval" });
    expect(toV1({ type: "ENDED" })).toEqual({ type: "ENDED", reason: "serverEnded" });
    expect(toV1({ type: "ENDED", reason: "transferred" })).toEqual({ type: "ENDED", reason: "transferred" });
    expect(toV1({ type: "ENDED" }, true)).toEqual({ type: "ENDED", reason: "user" });
    expect(toV1({ type: "ENDED", reason: "transferred" }, true)).toEqual({ type: "ENDED", reason: "transferred" });
    expect(toV1({ type: "AUDIO", base64Data: "x" })).toEqual({ type: "AUDIO", base64Data: "x" });
  });

  it("ignores a broken profiles setting without logging its text", () => {
    const warnings: string[] = [];
    expect(parseProfiles('[{"profileId":"Bad Id","instruction":"SECRET-PERSONA"}]', m => warnings.push(m))).toEqual([]);
    expect(warnings.join(" ")).not.toContain("SECRET-PERSONA");
    expect(parseProfiles("not json", m => warnings.push(m))).toEqual([]);
    expect(resolveTarget("thr_x1", [])).toEqual({ status: "ok", threadId: "thr_x1", profile: null });
  });
});

describe("address settings", () => {
  it("is empty by default and sanitizes the name", () => {
    expect(addressInstruction("", "formal", "ru")).toBe("");
    expect(addressInstruction(undefined, undefined, "en")).toBe("");
    expect(addressInstruction("  Al\nex\u0007 «}] ", "formal", "ru")).toBe("Собеседника зовут Al ex. Можно обращаться по имени.");
    expect(addressInstruction("x".repeat(200), "formal", "en")).toBe(`The caller's name is ${"x".repeat(60)}. You may address them by name.`);
    expect(addressInstruction("", "informal", "en")).toBe("Use the informal form of address where the language has one.");
  });
});
