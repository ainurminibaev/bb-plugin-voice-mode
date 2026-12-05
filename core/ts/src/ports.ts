// Platform ports. The core owns the call; shells and platforms only plug these in.
// Every callback may arrive late: the core ignores callbacks of an older generation.

export type Handle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): Handle;
  clearTimeout(handle: Handle): void;
}

export type HttpResult = { status: number; body?: unknown };

export interface Http {
  /**
   * GET with the shell's BB credentials. Calls done exactly once, never synchronously:
   * with the status and parsed JSON body (if any), or with null on a network failure.
   */
  getJson(url: string, done: (result: HttpResult | null) => void): void;
}

export interface CoreSocketListener {
  open(): void;
  message(text: string): void;
  closed(code: number, reason: string): void;
}

export interface CoreSocket {
  send(text: string): boolean;
  close(code: number, reason: string): void;
}

export interface SocketFactory {
  /** Opens a WebSocket with the shell's BB credentials. Must not call the listener synchronously. */
  open(url: string, listener: CoreSocketListener): CoreSocket;
}

export type AudioFailure = "micDenied" | "audioFocusLost";

export interface AudioSink {
  /** Mic and player are running. */
  ready(): void;
  /** One captured PCM16LE frame, base64, and its sample count. */
  mic(base64Data: string, samples: number): void;
  /** Audible playback started (true) or ended (false). */
  playback(active: boolean): void;
  failed(reason: AudioFailure): void;
}

export interface AudioPort {
  start(config: { inputHz: number; outputHz: number }, sink: AudioSink): void;
  enqueue(base64Data: string, pts?: number): void;
  interrupt(): void;
  /** Releases mic, player and audio focus. Idempotent. */
  stop(): void;
}

export type AccessStatus = "paired" | "unpaired" | "host";

export interface AccessPort {
  status(): AccessStatus;
  /** Redeems a one-time code. Calls done(true) or done(false, reason). Codes never reach events. */
  pair(code: string, done: (ok: boolean, reason?: string) => void): void;
  unpair(): void;
}

export interface CorePorts {
  clock: Clock;
  http: Http;
  sockets: SocketFactory;
  audio: AudioPort;
  access: AccessPort;
}
