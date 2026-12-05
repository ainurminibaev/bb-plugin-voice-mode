// Headless Voice Mode client core. One call at a time per instance.
// The Kotlin implementation in core/jvm mirrors this file step by step;
// contract/v1/fixtures pins the behaviour both must share.
import type { AudioFailure, AudioSink, CorePorts, CoreSocket, Handle, HttpResult } from "./ports";
import {
  CLOSE, CONNECT_DEADLINE_MS, CONTRACT_HZ, CORE_VERSION, EARLY_MIC_MS, MIC_BACKLOG_MS, PROTOCOL, RESUME_DEADLINE_MS,
  errorCode, negotiate, parseProfile, peerFromStatus, retryDelay,
  type EndReason, type ErrorCode, type Negotiated, type Profile,
} from "./protocol";

export type Phase = "needsPairing" | "checking" | "available" | "listening" | "thinking" | "speaking" | "error";
export type PeerState = "idle" | "working" | "waitingApproval";

export interface Snapshot {
  generation: number;
  phase: Phase;
  reason: string | null;
  retryable: boolean;
  target: string | null;
  callId: string | null;
  profile: Profile | null;
  peerState: PeerState;
  muted: boolean;
  protocol: string | null;
  serverVersion: string | null;
}

export type CoreEvent =
  | { type: "state"; snapshot: Snapshot }
  | { type: "transcript"; role: "user" | "assistant"; text: string }
  | { type: "error"; code: ErrorCode; retryable: boolean }
  | { type: "ended"; reason: EndReason }
  /**
   * A call event the core passes through for the shell: TOOL (with its detail) and any
   * optional event this core does not know (e.g. RESULT_MATERIALS). The core keeps no meaning.
   */
  | { type: "extension"; event: Record<string, unknown> };

export interface CoreConfig {
  /** https://host of the BB server. */
  baseUrl: string;
  runtime: "ts" | "jvm";
  pluginId?: string;
  /** Allow the 0.2.9 path when capabilities is missing (404). */
  allowLegacy?: boolean;
  micBacklogMs?: number;
  /**
   * Start audio with the call instead of at READY, so the user can talk at once. Speech before
   * READY is kept (newest earlyMicMs) and sent right after CLIENT_READY. For shells where people
   * speak right after the tap (the car); off by default.
   */
  earlyMic?: boolean;
  earlyMicMs?: number;
  /** From start to READY with audio ready. Slow networks (the car) need more than the default. */
  connectDeadlineMs?: number;
}

export class CoreError extends Error {
  constructor(readonly code: "callActive") {
    super(code);
  }
}

type Call = {
  generation: number;
  target: string;
  mode: "v1" | "legacy";
  socket: CoreSocket | null;
  token: string | null;
  lastSeq: number;
  attempt: number;
  retry: Handle | null;
  deadline: Handle | null;
  /** Start → READY with audio ready; cleared once the call is up. */
  connectDeadline: Handle | null;
  connected: boolean;
  detached: boolean;
  pendingReady: boolean;
  backlog: Array<{ wire: string; samples: number }>;
  backlogSamples: number;
  /** earlyMic: speech before the first READY. */
  preroll: Array<{ wire: string; samples: number }>;
  prerollSamples: number;
  inputHz: number;
  ready: boolean;
  audioStarted: boolean;
  audioReady: boolean;
  playing: boolean;
  routeSwitching: boolean;
  ended: boolean;
};

export class VoiceCore {
  private snap: Snapshot;
  private readonly listeners = new Set<(event: CoreEvent) => void>();
  private call: Call | null = null;
  /** Invalidates async results of an older check, pair or start. */
  private op = 0;
  private readonly pluginId: string;
  private readonly backlogMs: number;

  constructor(private readonly ports: CorePorts, private readonly config: CoreConfig) {
    this.pluginId = config.pluginId ?? "voice-mode";
    this.backlogMs = config.micBacklogMs ?? MIC_BACKLOG_MS;
    const unpaired = ports.access.status() === "unpaired";
    this.snap = {
      generation: 0, phase: unpaired ? "needsPairing" : "available", reason: unpaired ? "unpaired" : "unchecked",
      retryable: false, target: null, callId: null, profile: null, peerState: "idle", muted: false,
      protocol: null, serverVersion: null,
    };
  }

  snapshot(): Snapshot {
    return this.snap;
  }

  subscribe(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // ---- API -------------------------------------------------------------

  check(target: string): void {
    if (this.call) return;
    const op = ++this.op;
    this.set({ phase: "checking", reason: "check", retryable: false, target });
    this.ports.http.getJson(this.capabilitiesUrl(target), result => {
      if (op !== this.op || this.call) return;
      const outcome = this.outcome(result);
      if (outcome.kind === "error") return this.failIdle(outcome.code, outcome.retryable);
      this.set({
        phase: "available", reason: "checked",
        protocol: outcome.kind === "v1" ? `${outcome.major}.${outcome.minor}` : "legacy-0.2",
        serverVersion: outcome.kind === "v1" ? outcome.serverVersion : null,
        profile: outcome.kind === "v1" ? outcome.profile : null,
      });
    });
  }

  pair(code: string): void {
    if (this.call) this.end();
    const op = ++this.op;
    this.set({ phase: "checking", reason: "pair", retryable: false });
    this.ports.access.pair(code, (ok) => {
      if (op !== this.op) return;
      if (ok) this.set({ phase: "available", reason: "paired" });
      else {
        this.set({ phase: "needsPairing", reason: "pairingFailed", retryable: true });
        this.emit({ type: "error", code: "pairingFailed", retryable: true });
      }
    });
  }

  unpair(): void {
    this.end();
    ++this.op;
    this.ports.access.unpair();
    this.set({ phase: "needsPairing", reason: "unpaired", retryable: false, callId: null, profile: null });
  }

  start(target: string): void {
    if (this.call) {
      if (this.call.target === target) return;
      throw new CoreError("callActive");
    }
    if (this.ports.access.status() === "unpaired") {
      this.set({ phase: "needsPairing", reason: "unpaired", retryable: false, target });
      return;
    }
    const op = ++this.op;
    const call: Call = {
      generation: this.snap.generation + 1, target, mode: "v1", socket: null, token: null, lastSeq: 0, attempt: 0,
      preroll: [], prerollSamples: 0, retry: null, deadline: null, connectDeadline: null, connected: false, detached: false, pendingReady: false, backlog: [], backlogSamples: 0,
      inputHz: 24000, ready: false, audioStarted: false, audioReady: false, playing: false, routeSwitching: false, ended: false,
    };
    this.call = call;
    this.set({
      generation: call.generation, phase: "checking", reason: "connect", retryable: false, target,
      callId: null, profile: null, peerState: "idle", protocol: null, serverVersion: null,
    });
    call.connectDeadline = this.ports.clock.setTimeout(() => {
      call.connectDeadline = null;
      if (this.call === call && !call.ended) this.fail("server", true);
    }, this.config.connectDeadlineMs ?? CONNECT_DEADLINE_MS);
    if (this.config.earlyMic) {
      call.audioStarted = true;
      this.ports.audio.start({ inputHz: CONTRACT_HZ, outputHz: CONTRACT_HZ }, this.sink(call));
      // A synchronous mic failure already ended the call.
      if (this.call !== call) return;
    }
    this.ports.http.getJson(this.capabilitiesUrl(target), result => {
      if (op !== this.op || this.call !== call) return;
      const outcome = this.outcome(result);
      if (outcome.kind === "error") return this.fail(outcome.code, outcome.retryable);
      if (outcome.kind === "legacy" && !target.startsWith("thr_")) return this.fail("unsupportedProtocol", false);
      call.mode = outcome.kind;
      this.set(outcome.kind === "v1"
        ? { protocol: `${outcome.major}.${outcome.minor}`, serverVersion: outcome.serverVersion, profile: outcome.profile }
        : { protocol: "legacy-0.2" });
      this.open(call, false);
    });
  }

  setMuted(muted: boolean): void {
    this.set({ muted });
  }

  end(): void {
    const call = this.call;
    if (!call) return;
    if (call.connected) this.sendNow(call, { type: "END" });
    this.teardown(call);
    this.set({ phase: "available", reason: "ended", retryable: false });
    this.emit({ type: "ended", reason: "user" });
  }

  // ---- Transport -------------------------------------------------------

  private open(call: Call, resume: boolean): void {
    const url = this.sessionUrl(call, resume);
    let socket: CoreSocket | null = null;
    const current = () => socket !== null && call.socket === socket && this.call === call && !call.ended;
    socket = this.ports.sockets.open(url, {
      open: () => {
        if (!current()) return;
        if (!resume) {
          call.connected = true;
          return;
        }
        const hello = call.mode === "v1"
          ? { type: "RESUME", callId: this.snap.callId, token: call.token, after: call.lastSeq }
          : { token: call.token, after: call.lastSeq };
        socket!.send(JSON.stringify(hello));
      },
      message: text => {
        if (!current()) return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        this.frame(call, socket!, frame);
      },
      closed: code => {
        if (!current()) return;
        this.closed(call, code, resume);
      },
    });
    call.socket = socket;
  }

  private frame(call: Call, socket: CoreSocket, frame: Record<string, unknown>): void {
    if (frame.type === "HELLO" && call.mode === "v1") {
      const resumeInfo = frame.resume as { token?: unknown } | undefined;
      if (typeof resumeInfo?.token === "string") call.token = resumeInfo.token;
      this.set({
        callId: typeof frame.callId === "string" ? frame.callId : null,
        profile: parseProfile(frame.profile),
        serverVersion: typeof frame.serverVersion === "string" ? frame.serverVersion : this.snap.serverVersion,
      });
      return;
    }
    if (frame.type === "RESUME_TOKEN" && call.mode === "legacy") {
      if (typeof frame.token === "string") call.token = frame.token;
      return;
    }
    if (frame.type === "RESUMED") {
      if (call.mode === "v1" && typeof frame.token === "string") call.token = frame.token;
      call.connected = true;
      call.detached = false;
      call.attempt = 0;
      this.clear(call.deadline);
      call.deadline = null;
      if (call.pendingReady) this.sendNow(call, { type: "CLIENT_READY" });
      call.pendingReady = false;
      for (const item of call.backlog.splice(0)) socket.send(item.wire);
      call.backlogSamples = 0;
      this.derive(call);
      return;
    }
    if (frame.seq === undefined) {
      // A rolling upgrade can still reach a 0.2.x server using the original wire format.
      if (call.mode === "legacy" && typeof frame.type === "string") this.event(call, frame);
      return;
    }
    const seq = frame.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= call.lastSeq) return;
    if (seq !== call.lastSeq + 1) {
      // A gap: resume from the last applied event and let the server replay.
      call.connected = false;
      call.socket = null;
      socket.close(4000, "Sequence gap");
      this.drop(call);
      return;
    }
    call.lastSeq = seq;
    const event = frame.event;
    if (event && typeof event === "object") this.event(call, event as Record<string, unknown>);
  }

  private closed(call: Call, code: number, wasResume: boolean): void {
    call.connected = false;
    call.socket = null;
    if (code === CLOSE.forbidden) return this.fail("targetUnavailable", false);
    // 4401 comes from the Android port (HTTP 401 on the upgrade). On a resume it usually means the
    // cookie of the original open expired; only a revoked pairing (access says so) asks to pair again.
    if (code === CLOSE.accessDenied) {
      return wasResume && this.ports.access.status() !== "unpaired" ? this.fail("resumeExpired", true) : this.fail("accessDenied", false);
    }
    if (code === CLOSE.unsupported) return this.fail("unsupportedProtocol", false);
    if (code === CLOSE.resumeRejected || (wasResume && code === 1008)) return this.fail("resumeExpired", true);
    if (!call.token || code === 1000 || code === 1008) return this.fail("transportLost", true);
    this.drop(call);
  }

  private drop(call: Call): void {
    call.detached = true;
    if (call.deadline === null) {
      call.deadline = this.ports.clock.setTimeout(() => {
        if (this.call === call && !call.ended) this.fail("transportLost", true);
      }, RESUME_DEADLINE_MS);
    }
    call.retry = this.ports.clock.setTimeout(() => {
      call.retry = null;
      if (this.call === call && !call.ended) this.open(call, true);
    }, retryDelay(call.attempt++));
    this.derive(call);
  }

  private send(call: Call, message: Record<string, unknown>, samples = 0): void {
    if (!call.ready && message.type === "AUDIO") {
      // earlyMic: keep the newest earlyMicMs of speech until READY.
      call.preroll.push({ wire: JSON.stringify(message), samples });
      call.prerollSamples += samples;
      const limit = Math.round((this.config.earlyMicMs ?? EARLY_MIC_MS) * CONTRACT_HZ / 1000);
      while (call.preroll.length && call.prerollSamples > limit) call.prerollSamples -= call.preroll.shift()!.samples;
      return;
    }
    if (call.connected && call.socket) {
      if (call.socket.send(JSON.stringify(message))) return;
      // Refused on a live socket (send buffer full): stale speech is dropped, never replayed later.
      if (message.type === "AUDIO") return;
    }
    if (call.detached && call.token && message.type === "AUDIO") {
      call.backlog.push({ wire: JSON.stringify(message), samples });
      call.backlogSamples += samples;
      const limit = Math.round(this.backlogMs * call.inputHz / 1000);
      while (call.backlog.length && call.backlogSamples > limit) call.backlogSamples -= call.backlog.shift()!.samples;
    } else if (message.type === "CLIENT_READY") call.pendingReady = true;
  }

  private sendNow(call: Call, message: Record<string, unknown>): void {
    call.socket?.send(JSON.stringify(message));
  }

  // ---- Events ----------------------------------------------------------

  private event(call: Call, event: Record<string, unknown>): void {
    switch (event.type) {
      case "READY": {
        const first = !call.ready;
        call.ready = true;
        if (typeof event.inputHz === "number") call.inputHz = event.inputHz;
        if (!call.audioStarted) {
          call.audioStarted = true;
          this.ports.audio.start({ inputHz: call.inputHz, outputHz: typeof event.outputHz === "number" ? event.outputHz : 24000 }, this.sink(call));
        } else if (first && call.audioReady) {
          // earlyMic: audio was ready before READY; now the server may hear it, oldest first.
          this.send(call, { type: "CLIENT_READY" });
          for (const item of call.preroll.splice(0)) call.socket?.send(item.wire);
          call.prerollSamples = 0;
        }
        break;
      }
      case "AUDIO":
        if (call.audioStarted && typeof event.base64Data === "string") {
          this.ports.audio.enqueue(event.base64Data, typeof event.pts === "number" ? event.pts : undefined);
        }
        break;
      case "INTERRUPTION":
        if (call.audioStarted) this.ports.audio.interrupt();
        call.playing = false;
        break;
      case "ROUTE":
        if (event.switching === true) {
          if (call.audioStarted) this.ports.audio.interrupt();
          call.playing = false;
          call.routeSwitching = true;
        } else call.routeSwitching = false;
        break;
      case "TRANSCRIPT":
        if ((event.role === "user" || event.role === "assistant") && typeof event.text === "string") {
          this.emit({ type: "transcript", role: event.role, text: event.text });
        }
        break;
      case "TOOL":
        if (event.name === "send_to_agent") this.set({ peerState: "working" });
        else if (event.name === "stop_agent") this.set({ peerState: "idle" });
        this.emit({ type: "extension", event });
        break;
      case "AGENT_STATUS":
        if (call.mode === "legacy" && typeof event.status === "string") this.set({ peerState: peerFromStatus(event.status) });
        break;
      case "PEER":
        if (call.mode === "v1" && (event.state === "idle" || event.state === "working" || event.state === "waitingApproval")) {
          this.set({ peerState: event.state });
        }
        break;
      case "ERROR": {
        const code = call.mode === "v1" ? errorCode(event.code) : "server";
        const retryable = call.mode === "v1" && typeof event.retryable === "boolean" ? event.retryable : true;
        return this.fail(code, retryable);
      }
      case "ENDED": {
        const transferred = event.reason === "transferred";
        this.teardown(call);
        this.set({ phase: "available", reason: transferred ? "transferred" : "serverEnded", retryable: !transferred });
        this.emit({ type: "ended", reason: transferred ? "transferred" : "serverEnded" });
        return;
      }
      default:
        // Unknown optional event: the cursor already advanced; the shell may use it.
        if (typeof event.type === "string") this.emit({ type: "extension", event });
        return;
    }
    this.derive(call);
  }

  private sink(call: Call): AudioSink {
    const live = () => this.call === call && !call.ended;
    return {
      ready: () => {
        if (!live()) return;
        call.audioReady = true;
        // Before READY (earlyMic) the server is not listening yet: READY sends it.
        if (call.ready) this.send(call, { type: "CLIENT_READY" });
        this.derive(call);
      },
      mic: (base64Data, samples) => {
        if (!live() || this.snap.muted) return;
        this.send(call, { type: "AUDIO", base64Data }, samples);
      },
      playback: active => {
        if (!live()) return;
        call.playing = active;
        this.derive(call);
      },
      failed: (reason: AudioFailure) => {
        if (live()) this.fail(reason, reason === "audioFocusLost");
      },
    };
  }

  private derive(call: Call): void {
    if (this.call !== call || call.ended) return;
    if (call.routeSwitching) return this.set({ phase: "checking", reason: "route" });
    if (call.detached) return this.set({ phase: "checking", reason: "resume" });
    if (!call.ready || !call.audioReady) return this.set({ phase: "checking", reason: "connect" });
    if (call.connectDeadline !== null) {
      this.clear(call.connectDeadline);
      call.connectDeadline = null;
    }
    if (call.playing) return this.set({ phase: "speaking", reason: null });
    if (this.snap.peerState === "working") return this.set({ phase: "thinking", reason: null });
    this.set({ phase: "listening", reason: null });
  }

  // ---- Endings ---------------------------------------------------------

  private fail(code: ErrorCode, retryable: boolean): void {
    const call = this.call;
    if (call) this.teardown(call);
    this.failIdle(code, retryable);
    if (call) this.emit({ type: "ended", reason: "error" });
  }

  private failIdle(code: ErrorCode, retryable: boolean): void {
    // Only the access port knows the pairing was revoked; a refused target or call is not that.
    const pairing = code === "accessDenied" && this.ports.access.status() === "unpaired";
    this.set({ phase: pairing ? "needsPairing" : "error", reason: code, retryable });
    this.emit({ type: "error", code, retryable });
  }

  private teardown(call: Call): void {
    call.ended = true;
    this.call = null;
    ++this.op;
    this.clear(call.retry);
    this.clear(call.deadline);
    this.clear(call.connectDeadline);
    call.retry = call.deadline = call.connectDeadline = null;
    call.backlog.length = 0;
    call.preroll.length = 0;
    const socket = call.socket;
    call.socket = null;
    call.connected = false;
    socket?.close(1000, "Ended");
    if (call.audioStarted) this.ports.audio.stop();
  }

  // ---- Helpers ---------------------------------------------------------

  private outcome(result: HttpResult | null): Negotiated {
    return negotiate(result, this.config.allowLegacy === true);
  }

  private clear(handle: Handle | null): void {
    if (handle !== null) this.ports.clock.clearTimeout(handle);
  }

  private capabilitiesUrl(target: string): string {
    return `${this.config.baseUrl}/api/v1/plugins/${this.pluginId}/http/capabilities?target=${encodeURIComponent(target)}`;
  }

  private sessionUrl(call: Call, resume: boolean): string {
    const base = this.config.baseUrl.replace(/^http/, "ws") + `/api/v1/plugins/${this.pluginId}/http/session`;
    const transport = resume ? "resume" : "buffered";
    const target = encodeURIComponent(call.target);
    if (call.mode === "legacy") return `${base}?threadId=${target}&transport=${transport}`;
    const protocol = this.snap.protocol ?? `${PROTOCOL.major}.${PROTOCOL.minor}`;
    return `${base}?protocol=${protocol}&clientCore=${this.config.runtime}%2F${CORE_VERSION}&target=${target}&transport=${transport}`;
  }

  private set(patch: Partial<Snapshot>): void {
    const next = { ...this.snap, ...patch };
    let changed = false;
    for (const key of Object.keys(next) as Array<keyof Snapshot>) {
      if (next[key] !== this.snap[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snap = next;
    this.emit({ type: "state", snapshot: next });
  }

  private emit(event: CoreEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}
