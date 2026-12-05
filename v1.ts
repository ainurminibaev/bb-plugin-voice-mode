// Protocol v1 session layer (contract/v1/protocol.md).
//
// Wraps the same call handler as the 0.2.9 path. The legacy path (resume.ts)
// is untouched; this file adds negotiation data, callId, a resume token that
// rotates on every use and is bound to the BB subject and target, and the v1
// event mapping. Nothing from the conversation is logged here.
import { createHash, randomUUID } from "node:crypto";
import type {
  ExperimentalPluginWebSocket as Socket,
  ExperimentalPluginWebSocketContext as Context,
  ExperimentalPluginWebSocketHandlers as Handlers,
} from "@get-bb/plugin-sdk";
import { publicProfile, type ResolvedTarget, type VoiceProfile } from "./profiles";

export const SERVER_VERSION = "0.3.0-dev";
export const PROTOCOLS = [{ major: 1, minor: 0 }] as const;
export const FEATURES = ["callId", "resume.rotate", "resume.subject", "profile", "peer", "errorCodes", "endReasons", "transfer"] as const;
export const AUDIO = { format: "pcm16le", channels: 1, sampleRate: 24000 } as const;
export const GRACE_MS = 8000;
export const MAX_REPLAY_BYTES = 1024 * 1024;
export const MAX_REPLAY_EVENTS = 512;
const CLOSE = { forbidden: 4403, resumeRejected: 4410, unsupported: 4426 } as const;

export type CallOptions = { threadId: string; profile: VoiceProfile | null };
export type StartCall = (context: Context, options?: CallOptions) => Handlers;

export function capabilities(resolved: ResolvedTarget | null) {
  return {
    service: "bb-voice-mode",
    serverVersion: SERVER_VERSION,
    protocols: PROTOCOLS,
    features: FEATURES,
    required: [],
    audio: AUDIO,
    resume: { windowMs: GRACE_MS, maxEvents: MAX_REPLAY_EVENTS, maxBytes: MAX_REPLAY_BYTES },
    ...(resolved && {
      target: resolved.status === "ok" ? { status: "ok", profile: publicProfile(resolved.profile) } : { status: resolved.status },
    }),
  };
}

/** BB session cookies (better-auth "session_token", "__Secure-" over https). Other cookies change freely. */
const SESSION_COOKIE = /(?:^|[._-])session[_-]?(?:token|id)$/iu;

/** The parts of the request that name the BB caller: session cookie, Authorization, plugin token. */
export function subjectParts(headers: Headers, url?: URL): Record<"cookie" | "authorization" | "pluginToken", string> {
  const cookie = (headers.get("cookie") ?? "").split(";").map(pair => pair.trim())
    .filter(pair => SESSION_COOKIE.test(pair.slice(0, Math.max(0, pair.indexOf("=")))))
    .sort().join(";");
  return {
    cookie,
    authorization: headers.get("authorization") ?? "",
    pluginToken: headers.get("x-bb-plugin-token") ?? url?.searchParams.get("token") ?? "",
  };
}

/**
 * The BB caller, hashed and kept in memory only; "" when the request names nobody
 * (then the one-time token alone guards the resume). Only the session cookie counts,
 * so unrelated cookies changing between the call and its resume do not break it.
 */
export function subjectOf(headers: Headers, url?: URL): string {
  const parts = subjectParts(headers, url);
  if (!parts.cookie && !parts.authorization && !parts.pluginToken) return "";
  return createHash("sha256").update(`${parts.cookie}\n${parts.authorization}\n${parts.pluginToken}`).digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return x.equals(y);
}

/** 0.2.9 call events → v1 events. clientEnded: the client sent END before this event. */
export function toV1(event: Record<string, unknown>, clientEnded = false): Record<string, unknown> {
  switch (event.type) {
    case "ERROR":
      return { type: "ERROR", code: "server", message: event.message, retryable: true };
    case "ENDED":
      return { type: "ENDED", reason: event.reason === "transferred" ? "transferred" : clientEnded ? "user" : "serverEnded" };
    case "AGENT_STATUS": {
      const status = String(event.status);
      const state = status === "active" || status === "starting" ? "working" : status === "waiting for you" ? "waitingApproval" : "idle";
      return { type: "PEER", state, status };
    }
    default:
      return event;
  }
}

export function parseProtocol(value: string | null): { major: number; minor: number } | null {
  const match = /^(\d{1,3})\.(\d{1,3})$/u.exec(value ?? "");
  if (!match) return null;
  const major = Number(match[1]);
  const supported = PROTOCOLS.find(p => p.major === major);
  if (!supported) return null;
  return { major, minor: Math.min(Number(match[2]), supported.minor) };
}

type Call = {
  callId: string;
  target: string;
  subject: string;
  token: string;
  attach(socket: Socket, after: number): boolean;
  receive(socket: Socket, data: string | Uint8Array): void;
  detach(socket: Socket): void;
};

export function v1Calls(start: StartCall, resolve: (target: string) => Promise<ResolvedTarget>, log: (message: string) => void) {
  const calls = new Map<string, Call>();

  return (context: Context): Handlers => {
    const protocol = parseProtocol(context.url.searchParams.get("protocol"));
    const target = context.url.searchParams.get("target") ?? "";
    const mode = context.url.searchParams.get("transport");
    const subject = subjectOf(context.headers, context.url);
    let call: Call | undefined;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    let gone = false;

    return {
      async onOpen(socket) {
        if (!protocol) return socket.close(CLOSE.unsupported, "Unsupported protocol");
        if (mode === "resume") {
          handshake = setTimeout(() => socket.close(CLOSE.resumeRejected, "Resume timed out"), GRACE_MS);
          return;
        }
        if (mode !== "buffered") return socket.close(CLOSE.unsupported, "Unsupported transport");
        const resolved = await resolve(target).catch((): ResolvedTarget => ({ status: "unknown" }));
        if (gone) return;
        if (resolved.status !== "ok") return socket.close(CLOSE.forbidden, "Target not allowed");

        const callId = randomUUID();
        const handler = start(context, { threadId: resolved.threadId, profile: resolved.profile });
        let peer: Socket | null = socket;
        let expiry: ReturnType<typeof setTimeout> | undefined;
        let seq = 0;
        let bytes = 0;
        let clientEnded = false;
        const history: Array<{ seq: number; wire: string; size: number }> = [];
        const release = () => {
          clearTimeout(expiry);
          calls.delete(callId);
          history.length = 0;
        };
        const relay: Socket = {
          get readyState() { return calls.has(callId) ? 1 : 3; },
          send(data) {
            const wire = JSON.stringify({ seq: ++seq, event: toV1(JSON.parse(String(data)) as Record<string, unknown>, clientEnded) });
            const size = Buffer.byteLength(wire);
            history.push({ seq, wire, size });
            bytes += size;
            while (bytes > MAX_REPLAY_BYTES || history.length > MAX_REPLAY_EVENTS) bytes -= history.shift()!.size;
            if (peer?.readyState === 1) peer.send(wire);
          },
          close(code, reason) {
            release();
            peer?.close(code, reason);
            peer = null;
          },
        };
        const created: Call = {
          callId, target, subject, token: randomUUID(),
          attach(next, after) {
            if (!Number.isSafeInteger(after) || after < (history[0]?.seq ?? seq + 1) - 1 || after > seq) return false;
            clearTimeout(expiry);
            const previous = peer;
            peer = next;
            previous?.close(1000, "Resumed");
            created.token = randomUUID();
            next.send(JSON.stringify({ type: "RESUMED", token: created.token }));
            for (const frame of history) if (frame.seq > after) next.send(frame.wire);
            return true;
          },
          receive(from, data) {
            if (peer !== from) return;
            // Short frames only: AUDIO is never parsed twice.
            if (typeof data === "string" && data.length < 512 && !data.includes('"AUDIO"')) {
              try { if ((JSON.parse(data) as { type?: unknown }).type === "END") clientEnded = true; } catch { /* Not JSON. */ }
            }
            void handler.onMessage?.(relay, data);
          },
          detach(from) {
            if (peer !== from || !calls.has(callId)) return;
            peer = null;
            expiry = setTimeout(() => {
              release();
              void handler.onClose?.(relay, { code: 1001, reason: "Resume window expired" });
            }, GRACE_MS);
          },
        };
        call = created;
        calls.set(callId, created);
        const profile = publicProfile(resolved.profile);
        // Which credential binds the resume (names only, never values).
        const parts = subjectParts(context.headers, context.url);
        const source = (Object.keys(parts) as Array<keyof typeof parts>).filter(key => parts[key]).join("+") || "none";
        log(`voice v1 call subject=${source} profile=${profile ? `${profile.profileId}@${profile.revision}` : "none"}`);
        socket.send(JSON.stringify({
          type: "HELLO", callId, protocol, serverVersion: SERVER_VERSION, profile,
          audio: { inputHz: AUDIO.sampleRate, outputHz: AUDIO.sampleRate },
          resume: { token: created.token, windowMs: GRACE_MS },
        }));
        return handler.onOpen?.(relay);
      },
      onMessage(socket, data) {
        if (call) return call.receive(socket, data);
        if (mode !== "resume") return;
        clearTimeout(handshake);
        if (typeof data === "string" && data.length <= 400) {
          try {
            const frame = JSON.parse(data) as { type?: unknown; callId?: unknown; token?: unknown; after?: unknown };
            const saved = typeof frame.callId === "string" ? calls.get(frame.callId) : undefined;
            if (
              frame.type === "RESUME" && saved && typeof frame.token === "string" && sameSecret(frame.token, saved.token) &&
              saved.target === target && sameSecret(saved.subject, subject) && saved.attach(socket, Number(frame.after))
            ) {
              call = saved;
              return;
            }
          } catch { /* Malformed resume frame. */ }
        }
        socket.close(CLOSE.resumeRejected, "Call no longer available");
      },
      onClose(socket) { gone = true; clearTimeout(handshake); call?.detach(socket); },
      onError(socket) { gone = true; clearTimeout(handshake); call?.detach(socket); },
    };
  };
}
