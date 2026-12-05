# Voice Mode client contract v1.0

One contract for every Voice Mode shell (BB web, the BB app compact host, Android car clients, server-side proxies).
Two headless implementations follow it: `core/ts` (TypeScript) and `core/jvm` (Kotlin/JVM with a Java API).
Both run the same fixtures in `contract/v1/fixtures`. If code and this file disagree, the fixtures decide.

## 1. Versions

| Item | Where | Rule |
|---|---|---|
| Contract | `protocolMajor.protocolMinor`, now `1.0` | New optional field, event or feature → minor. Removed field or changed meaning → major. |
| Client core | `clientCore`, e.g. `ts/1.0.0`, `jvm/1.0.0` | Semver of the library. Both libraries ship the same version. |
| Server plugin | `serverVersion` | Semver of the Voice Mode plugin. |

Unknown values, the same in both libraries and on the server:

- An unknown sequenced event is skipped, but its `seq` still advances the cursor. Unknown fields are ignored.
- An unknown unsequenced frame (no `seq`) is skipped. Heartbeats in 1.1 rely on this.
- An unknown `ERROR.code` is treated as `server`; `retryable` is taken from the frame.
- An unknown `ENDED.reason` is treated as `serverEnded`. An unknown `PEER.state` is skipped.
- The server skips unknown client frames and fields.

## 2. Negotiation

`GET /api/v1/plugins/voice-mode/http/capabilities[?target=<target>]` with the shell's normal BB credentials.

```json
{
  "service": "bb-voice-mode",
  "serverVersion": "0.3.0",
  "protocols": [{ "major": 1, "minor": 0 }],
  "features": ["callId", "resume.rotate", "resume.subject", "profile", "peer", "errorCodes", "endReasons", "transfer"],
  "required": [],
  "audio": { "format": "pcm16le", "channels": 1, "sampleRate": 24000 },
  "resume": { "windowMs": 8000, "maxEvents": 512, "maxBytes": 1048576 },
  "target": { "status": "ok", "profile": { "profileId": "demo-host", "revision": 3, "name": "Demo Host" } }
}
```

The client picks the highest server major it supports, then `minor = min(clientMinor, serverMinor)` for that major.
Every entry of `required` must be in the client's known features.

| Capabilities result | Outcome |
|---|---|
| 200, common major, `required` known | v1 call with the chosen version. |
| 200, no common major or unknown required feature | `error(unsupportedProtocol, retryable=false)` before any audio. |
| 404 and the shell set `allowLegacy` | Legacy 0.2.9 call (section 7). |
| 404 without `allowLegacy` | `error(unsupportedProtocol)`. |
| 401, 403 | `error(accessDenied)`. The client never switches to legacy. |
| Network failure, timeout | `error(network, retryable=true)`. The client never switches to legacy. |
| Other status or malformed body | `error(server, retryable=true)`. The client never switches to legacy. |

`target.status` is `ok`, `forbidden` or `unknown`; both refusals → `error(targetUnavailable, retryable=false)`. The caller is signed in, so this never asks for pairing.

## 3. Session socket

`wss://<host>/api/v1/plugins/voice-mode/http/session?protocol=1.0&clientCore=ts/1.0.0&target=<target>&transport=buffered`

The server verifies the BB session before the upgrade. It resolves `target` to a thread and a profile.
The first frame is an unsequenced `HELLO`:

```json
{ "type": "HELLO", "callId": "…", "protocol": { "major": 1, "minor": 0 }, "serverVersion": "0.3.0",
  "profile": { "profileId": "demo-host", "revision": 3, "name": "Demo Host" },
  "audio": { "inputHz": 24000, "outputHz": 24000 },
  "resume": { "token": "<opaque>", "windowMs": 8000 } }
```

`profile` is `null` when the target has no profile. The revision is fixed for the whole call.

**Who speaks.** Voice Mode keeps no persona texts. The identity of the call is the identity of the
target thread, read by the server from BB at call start: the agent's name and role from the agent
list (when the agent-roster plugin is installed), the project name, the start of the project's
`AGENTS.md` (or a non-pointer `CLAUDE.md`) and the thread's first task. The block is at most 2000
characters, read with a 1.5 s deadline, cached per thread for 5 minutes, and only its size is
logged. It applies to legacy calls too. A profile is a shell overlay only: display `name`, `voices`,
`language` and which threads or integration targets it covers. The user's name and the form of
address are plugin settings (`userName`, `addressForm`, default formal).
Then every server event is wrapped as `{ "seq": n, "event": { … } }`, with `seq` from 1 and no gaps.

Close codes before or instead of `HELLO`: `4403` target forbidden (→ `targetUnavailable`), `4426` unsupported protocol, `4410` resume rejected.
`4401` is never sent by the server: the Android port reports an HTTP 401/403 on the upgrade with it. On a fresh open it means `accessDenied`. On a resume it means `resumeExpired` (retryable), unless the access port now reports `unpaired`.

### Server events (inside the envelope)

| Event | Fields | Notes |
|---|---|---|
| `READY` | `inputHz, outputHz, badge?` | Model route is up. The client starts audio, then sends `CLIENT_READY`. |
| `AUDIO` | `base64Data, pts?` | PCM16LE mono. Empty data with `pts` marks a silent stretch. |
| `INTERRUPTION` | | Flush playback now. |
| `ROUTE` | `message, switching` | `switching=true` means the model route is being replaced. |
| `TRANSCRIPT` | `role, text` | Optional display text. Never logged by the core. |
| `TOOL` | `name, detail` | Display only. `send_to_agent` means the request went to the thread. |
| `PEER` | `state, status` | `state`: `idle`, `working`, `waitingApproval`. `status` is the raw thread status. |
| `ERROR` | `code, message, retryable` | `code`: see section 6. |
| `ENDED` | `reason` | `user`, `transferred`, `serverEnded`, `error`. |

### Client frames

`{type:"AUDIO", base64Data}` (≤ 256 KiB base64), `{type:"CLIENT_READY"}`, `{type:"END"}`.

## 4. Resume

On a socket drop the client reconnects with `transport=resume` and the same query.
Its first frame is `{type:"RESUME", callId, token, after}`, where `after` is the last applied `seq`.
The server accepts the frame only if all of these hold: the call is alive, the token matches, the target matches, and the BB subject matches the one that opened the call. The subject is a SHA-256 of the BB session
cookie (a cookie named `…session_token` or `…session_id`, other cookies are ignored), the `Authorization`
header and the plugin token (`x-bb-plugin-token` or `?token=`). It lives in memory only. When the request
carries none of these, the call is not bound and the one-time rotating token alone guards the resume.
Then it answers `{type:"RESUMED", token:<next token>}` and replays the events after `after`.
Each token works once. A rejected resume closes with `4410`, and the client ends with `resumeExpired`.

Client timing, the same in both libraries:

- Retry delays are `min(1600, 120·2^n)` ms with n = 0, 1, 2, …
- The call is lost 7500 ms after the first drop if no resume succeeded → `error(transportLost, retryable=true)`.
- While detached, mic frames queue up to `micBacklogMs` = 2000 ms of audio. The oldest frames go first. The queue is sent in order after `RESUMED`. `CLIENT_READY` requested while detached is sent after `RESUMED`.
- A mic frame that a live socket refuses (send buffer full) is dropped, never queued: old speech must not reach the model after a later drop.
- From `start` until READY with the audio port ready, the call has `connectDeadlineMs` = 20000 ms; past it → `error(server, retryable=true)`.
  A shell may raise it (the car uses 60000 ms: some networks take ~12 s per request to BB).
- `earlyMic` (off by default): audio starts with the call at 24000/24000 Hz, before READY, so people can talk at once. Mic frames before the first READY are kept, newest `earlyMicMs` = 20000 ms. `CLIENT_READY` waits for READY; then it goes first and the kept frames follow in order. Later READY frames (route switch) send nothing again. Trace 30.
- A frame with `seq ≤ last` is dropped as a duplicate. A gap (`seq > last+1`) is treated as a transport drop: the client closes the socket and resumes from `last`.
- Close `1000` or `1008`, or no resume token yet → no resume. The call is lost at once.

## 5. Core API and states

API: `snapshot()`, `subscribe(listener)`, `check(target)`, `pair(code)`, `unpair()`, `start(target)`, `setMuted(bool)`, `end()`.
Events: `state(snapshot)`, `transcript(role, text)`, `error(code, retryable)`, `ended(reason)`, `extension(event)`.
`extension` passes a call event through to the shell unchanged: every `TOOL` (with its `detail`) and every optional event the core does not know (for example `RESULT_MATERIALS`). The core gives it no meaning. Shells add their own features on it without changing the core.

Snapshot: `generation, phase, reason, retryable, target, callId, profile, peerState, muted, protocol, serverVersion`.
`generation` grows by one on every `start`. Socket and audio callbacks of an older generation are ignored.

| Phase | Set when |
|---|---|
| `needsPairing` | The access port reports no credentials: before a call, or after `accessDenied` once the port has revoked the pairing. A refused target or an expired call never leads here. |
| `checking` | `reason`: `check`, `pair`, `connect` (capabilities, socket or waiting for READY and audio), `resume` (socket drop inside the window), `route` (ROUTE switching). |
| `available` | `reason`: `unchecked` (initial), `checked`, `ended`, `transferred`, `serverEnded`, `paired`. |
| `listening` | READY received and the audio port is ready, nothing playing, nothing pending. |
| `thinking` | Same as listening, but the peer (thread) is `working` because of this call: `send_to_agent` was seen, or `PEER working` arrived. |
| `speaking` | The audio port reports audible playback. |
| `error` | `reason` = error code, `retryable` set. Audio is stopped. |

The in-call phase is derived, in this order: route switching → `checking/route`; not ready → `checking/connect`; playing → `speaking`; peer working → `thinking`; otherwise `listening`.

Rules:
- `start(target)` with an active call to the same target is a no-op. With a different target it throws `callActive` and the state stays the same.
- `end()` is idempotent. It sends `END` if connected, closes the socket, stops audio, cancels timers and emits `ended(user)`. The phase becomes `available/ended`.
- `setMuted(true)` drops mic frames before they are sent or queued.
- `INTERRUPTION` calls `audio.interrupt()`. The port then reports playback idle.
- `ENDED transferred` → `available/transferred`. Other `ENDED` → `available/serverEnded`. `ERROR` → `error/<code>`.
- A mic or focus failure from the audio port → `error/micDenied` or `error/audioFocusLost`, and the call ends with that reason.

## 6. Error codes

`unsupportedProtocol`, `accessDenied`, `targetUnavailable`, `network`, `server`, `transportLost`, `resumeExpired`, `micDenied`, `audioFocusLost`, `callActive` (thrown, not a phase), `pairingFailed`.

## 7. Legacy 0.2.9 adapter

Used only when capabilities returned 404 and the shell allowed legacy.
URL: `…/session?threadId=<thread>&transport=buffered`. No `HELLO`. `RESUME_TOKEN{token}` arrives unsequenced. Resume is `transport=resume` with first frame `{token, after}`, and the answer is `RESUMED` without a new token.
Mapping: `AGENT_STATUS active|starting` → peer `working`; `waiting for you` → `waitingApproval`; other statuses → `idle`. `TOOL send_to_agent` → peer `working`; `TOOL stop_agent` → `idle`. `ERROR{message}` → `error/server, retryable=true`. `ENDED{}` → `serverEnded`, and `ENDED{transferred}` → `transferred`.
`callId` and `profile` stay `null`. `protocol` = `legacy-0.2`.

## 8. Audio algorithm

PCM16LE mono at 24 kHz. Decode `s / 32768`. Encode `x < 0 ? x·32768 : x·32767`, truncated toward zero, after clamping to [-1, 1].
Playback uses `JitterBuffer`, ported line by line from the web client. Vectors in `fixtures/audio` pin its output, quantised to int16 and hashed with FNV-1a 32. The `Audibility` gate uses rms > 0.004 to switch on and 0.35 s of quiet to switch off.
