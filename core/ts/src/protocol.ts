import type { HttpResult } from "./ports";

export const CORE_VERSION = "1.0.0";
export const PROTOCOL = { major: 1, minor: 0 } as const;
/** Features this core understands. A server may only require these. */
export const KNOWN_FEATURES = ["callId", "resume.rotate", "resume.subject", "profile", "peer", "errorCodes", "endReasons", "transfer"] as const;

export const RETRY_BASE_MS = 120;
export const RETRY_MAX_MS = 1600;
export const RESUME_DEADLINE_MS = 7500;
export const MIC_BACKLOG_MS = 2000;
/** From start to READY with audio ready; past it the call fails as a retryable server error. */
export const CONNECT_DEADLINE_MS = 20000;
/** earlyMic: speech captured before READY, kept at most this long and sent after READY. */
export const EARLY_MIC_MS = 20000;
/** earlyMic starts audio before READY at the contract's fixed rate. */
export const CONTRACT_HZ = 24000;

export const CLOSE = { accessDenied: 4401, forbidden: 4403, resumeRejected: 4410, unsupported: 4426 } as const;

export const ERROR_CODES = [
  "unsupportedProtocol", "accessDenied", "targetUnavailable", "network", "server", "transportLost",
  "resumeExpired", "micDenied", "audioFocusLost", "pairingFailed",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/** Contract section 1: a code this core does not know is a server error. */
export function errorCode(value: unknown): ErrorCode {
  return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value) ? value as ErrorCode : "server";
}

export type EndReason = "user" | "transferred" | "serverEnded" | "error";

export interface Profile { profileId: string; revision: number; name: string }

export type Negotiated =
  | { kind: "v1"; major: number; minor: number; serverVersion: string; profile: Profile | null }
  | { kind: "legacy" }
  | { kind: "error"; code: ErrorCode; retryable: boolean };

type Capabilities = {
  service?: unknown;
  serverVersion?: unknown;
  protocols?: unknown;
  required?: unknown;
  target?: { status?: unknown; profile?: unknown };
};

export function parseProfile(value: unknown): Profile | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (typeof p.profileId !== "string" || typeof p.name !== "string" || !Number.isSafeInteger(p.revision)) return null;
  return { profileId: p.profileId, revision: p.revision as number, name: p.name };
}

/** Section 2 of the contract: one capabilities answer → one outcome. */
export function negotiate(result: HttpResult | null, allowLegacy: boolean): Negotiated {
  if (result === null) return { kind: "error", code: "network", retryable: true };
  if (result.status === 404) return allowLegacy ? { kind: "legacy" } : { kind: "error", code: "unsupportedProtocol", retryable: false };
  if (result.status === 401 || result.status === 403) return { kind: "error", code: "accessDenied", retryable: false };
  const body = result.body as Capabilities | undefined;
  if (result.status !== 200 || !body || typeof body !== "object" || body.service !== "bb-voice-mode" || !Array.isArray(body.protocols)) {
    return { kind: "error", code: "server", retryable: true };
  }
  let best: { major: number; minor: number } | null = null;
  for (const entry of body.protocols as Array<Record<string, unknown>>) {
    if (!entry || !Number.isSafeInteger(entry.major) || !Number.isSafeInteger(entry.minor)) continue;
    const major = entry.major as number;
    if (major !== PROTOCOL.major) continue;
    const minor = Math.min(entry.minor as number, PROTOCOL.minor);
    if (!best || minor > best.minor) best = { major, minor };
  }
  const required = Array.isArray(body.required) ? body.required : [];
  const known = new Set<string>(KNOWN_FEATURES);
  if (!best || required.some(feature => typeof feature !== "string" || !known.has(feature))) {
    return { kind: "error", code: "unsupportedProtocol", retryable: false };
  }
  const status = body.target?.status;
  // The caller is signed in; this target is not available to them. Not a pairing problem.
  if (status !== undefined && status !== "ok") return { kind: "error", code: "targetUnavailable", retryable: false };
  return {
    kind: "v1", ...best,
    serverVersion: typeof body.serverVersion === "string" ? body.serverVersion : "",
    profile: parseProfile(body.target?.profile),
  };
}

export function retryDelay(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 8));
}

/** Contract section 7: legacy AGENT_STATUS strings → peer state. */
export function peerFromStatus(status: string): "idle" | "working" | "waitingApproval" {
  if (status === "active" || status === "starting") return "working";
  if (status === "waiting for you") return "waitingApproval";
  return "idle";
}
