// Runs contract/v1/fixtures/traces against the TypeScript core with fake ports.
// core/jvm runs the same files with the same rules; see contract/v1/fixtures/README.md.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CoreError, VoiceCore, type CoreEvent } from "../src/core";
import type { AccessStatus, AudioSink, CorePorts, CoreSocketListener } from "../src/ports";

const FIXTURES = join(__dirname, "../../../contract/v1/fixtures");
const BASE = "https://bb.test";

type Step = Record<string, any>;
type Trace = { name: string; config?: { allowLegacy?: boolean; access?: AccessStatus; micBacklogMs?: number; earlyMic?: boolean; earlyMicMs?: number; connectDeadlineMs?: number }; steps: Step[] };

class Harness {
  now = 0;
  timers: Array<{ id: number; due: number; fn: () => void }> = [];
  nextTimer = 1;
  requests: Array<{ url: string; done: (r: any) => void; answered: boolean }> = [];
  requestLog: string[] = [];
  sockets: Array<{ url: string; listener: CoreSocketListener; sent: string[]; closedBy: number | null; full: boolean }> = [];
  openedLog: string[] = [];
  sentLog: unknown[] = [];
  closedLog: number[] = [];
  audioLog: string[] = [];
  sink: AudioSink | null = null;
  events: CoreEvent[] = [];
  pairing: ((ok: boolean) => void) | null = null;
  access: AccessStatus;
  core: VoiceCore;

  constructor(trace: Trace) {
    this.access = trace.config?.access ?? "host";
    const ports: CorePorts = {
      clock: {
        now: () => this.now,
        setTimeout: (fn, ms) => {
          const id = this.nextTimer++;
          this.timers.push({ id, due: this.now + ms, fn });
          return id;
        },
        clearTimeout: handle => {
          this.timers = this.timers.filter(t => t.id !== handle);
        },
      },
      http: {
        getJson: (url, done) => {
          this.requests.push({ url, done, answered: false });
          this.requestLog.push(url.slice(BASE.length));
        },
      },
      sockets: {
        open: (url, listener) => {
          const record = { url, listener, sent: [] as string[], closedBy: null as number | null, full: false };
          this.sockets.push(record);
          this.openedLog.push(url);
          return {
            send: text => {
              if (record.closedBy !== null || record.full) return false;
              record.sent.push(text);
              this.sentLog.push(JSON.parse(text));
              return true;
            },
            close: code => {
              if (record.closedBy !== null) return;
              record.closedBy = code;
              this.closedLog.push(code);
            },
          };
        },
      },
      audio: {
        start: (config, sink) => {
          this.sink = sink;
          this.audioLog.push(`start:${config.inputHz}/${config.outputHz}`);
        },
        enqueue: (data, pts) => this.audioLog.push(`enqueue:${data}${pts === undefined ? "" : `@${pts}`}`),
        interrupt: () => this.audioLog.push("interrupt"),
        stop: () => this.audioLog.push("stop"),
      },
      access: {
        status: () => this.access,
        pair: (_code, done) => {
          this.pairing = ok => {
            if (ok) this.access = "paired";
            done(ok, ok ? undefined : "rejected");
          };
        },
        unpair: () => {
          this.access = "unpaired";
        },
      },
    };
    this.core = new VoiceCore(ports, { baseUrl: BASE, runtime: "ts", allowLegacy: trace.config?.allowLegacy, micBacklogMs: trace.config?.micBacklogMs, earlyMic: trace.config?.earlyMic, earlyMicMs: trace.config?.earlyMicMs, connectDeadlineMs: trace.config?.connectDeadlineMs });
    this.core.subscribe(event => this.events.push(event));
  }

  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers.filter(t => t.due <= end).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter(t => t !== due);
      this.now = due.due;
      due.fn();
    }
    this.now = end;
  }

  socket(index?: number) {
    const record = this.sockets[index ?? this.sockets.length - 1];
    if (!record) throw new Error("no socket");
    return record;
  }

  run(step: Step, at: number) {
    const where = `step ${at}: ${JSON.stringify(step)}`;
    if ("call" in step) {
      const thrown = (() => {
        try {
          switch (step.call) {
            case "start": this.core.start(step.target); break;
            case "check": this.core.check(step.target); break;
            case "end": this.core.end(); break;
            case "setMuted": this.core.setMuted(step.value); break;
            case "pair": this.core.pair(step.code); break;
            case "unpair": this.core.unpair(); break;
            default: throw new Error(`unknown call ${step.call}`);
          }
          return null;
        } catch (error) {
          if (error instanceof CoreError) return error.code;
          throw error;
        }
      })();
      expect(thrown, where).toBe(step.throws ?? null);
    } else if ("http" in step) {
      const pending = this.requests.find(r => !r.answered);
      if (!pending) throw new Error(`${where}: no pending request`);
      pending.answered = true;
      if (step.http === null) pending.done(null);
      else {
        const body = step.http.bodyRef ? JSON.parse(readFileSync(join(FIXTURES, `${step.http.bodyRef}.json`), "utf8")) : step.http.body;
        pending.done({ status: step.http.status, body });
      }
    } else if ("access" in step && step.access === "revoke") {
      this.access = "unpaired";
    } else if ("access" in step) {
      const pairing = this.pairing;
      this.pairing = null;
      if (!pairing) throw new Error(`${where}: no pending pairing`);
      pairing(step.access === "ok");
    } else if ("socket" in step) {
      const record = this.socket(step.index);
      if (step.socket === "open") record.listener.open();
      else if (step.socket === "full" || step.socket === "drained") record.full = step.socket === "full";
      else record.listener.closed(step.code, step.reason ?? "");
    } else if ("server" in step) {
      this.socket(step.index).listener.message(JSON.stringify(step.server));
    } else if ("audio" in step) {
      const sink = this.sink!;
      switch (step.audio) {
        case "ready": sink.ready(); break;
        case "playing": sink.playback(true); break;
        case "idle": sink.playback(false); break;
        case "micDenied": sink.failed("micDenied"); break;
        case "focusLost": sink.failed("audioFocusLost"); break;
        default: throw new Error(`unknown audio ${step.audio}`);
      }
    } else if ("mic" in step) {
      this.sink!.mic(step.mic.data, step.mic.samples);
    } else if ("advance" in step) {
      this.advance(step.advance);
    } else if ("expect" in step) {
      const snapshot = this.core.snapshot() as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(step.expect)) expect(snapshot[key], `${where} key ${key}`).toEqual(value);
    } else if ("expectSent" in step) {
      expect(this.sentLog.splice(0), where).toEqual(step.expectSent);
    } else if ("expectOpened" in step) {
      const opened = this.openedLog.splice(0).map(url => new URL(url));
      expect(opened.length, where).toBe(step.expectOpened.length);
      step.expectOpened.forEach((want: { path?: string; query: Record<string, string> }, i: number) => {
        expect(opened[i].origin + opened[i].pathname, where).toBe(`wss://bb.test/api/v1/plugins/voice-mode/http/${want.path ?? "session"}`);
        for (const [key, value] of Object.entries(want.query)) expect(opened[i].searchParams.get(key), `${where} query ${key}`).toBe(value);
      });
    } else if ("expectRequests" in step) {
      expect(this.requestLog.splice(0), where).toEqual(step.expectRequests);
    } else if ("expectAudio" in step) {
      expect(this.audioLog.splice(0), where).toEqual(step.expectAudio);
    } else if ("expectEvents" in step) {
      const events = this.events.splice(0).filter(e => e.type !== "state");
      expect(events, where).toEqual(step.expectEvents);
    } else if ("expectClosed" in step) {
      expect(this.closedLog.splice(0), where).toEqual(step.expectClosed);
    } else {
      throw new Error(`${where}: unknown step`);
    }
  }
}

const traceDir = join(FIXTURES, "traces");
const files = readdirSync(traceDir).filter(f => f.endsWith(".json")).sort();

describe("contract v1 traces (ts core)", () => {
  it("has traces", () => expect(files.length).toBeGreaterThan(10));
  for (const file of files) {
    const trace = JSON.parse(readFileSync(join(traceDir, file), "utf8")) as Trace;
    it(`${file}: ${trace.name}`, () => {
      const harness = new Harness(trace);
      trace.steps.forEach((step, i) => harness.run(step, i));
    });
  }
});
