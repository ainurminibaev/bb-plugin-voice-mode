# Contract v1 fixtures

`traces/*.json` are executable call scripts. Each runner (core/ts/test/conformance.test.ts and
core/jvm/voice-core/src/test/.../ConformanceTest.kt) feeds the steps into fake ports and checks the expectations.
Both runners must pass every file. Fake ports: a manual clock, an HTTP port that answers only on an `http` step,
sockets opened only on a `socket` step, and an audio port that records operations.

Step keys (one action or expectation per step):

| Step | Meaning |
|---|---|
| `call` | `start`/`check` (with `target`), `end`, `setMuted` (`value`), `pair` (`code`), `unpair`. `throws` names the expected error code. |
| `http` | Answers the oldest pending GET: `{status, bodyRef?}` (body from `fixtures/<bodyRef>.json`) or `null` for a network failure. |
| `access` | Answers the pending pairing: `ok` or `fail`. |
| `socket` | `open` or `close` (with `code`) on the latest socket. |
| `server` | One JSON frame from the server on the latest socket. |
| `audio` | Port callback: `ready`, `playing`, `idle`, `micDenied`, `focusLost`. |
| `mic` | `{data, samples}`: one captured frame. |
| `advance` | Moves the clock by n ms and runs due timers in order. |
| `expect` | Partial snapshot. Only listed keys are compared. |
| `expectSent` | Frames sent by the client on any socket since the last `expectSent`, in order. |
| `expectOpened` | Sockets opened since the last check: `[{query}]`. Only listed query keys are compared. |
| `expectRequests` | GET URLs since the last check, as path + query after the base URL. |
| `expectAudio` | Audio operations since the last check: `start:<in>/<out>`, `enqueue:<data>[@pts]`, `interrupt`, `stop`. |
| `expectEvents` | Non-state events since the last check: `error`, `ended`, `transcript`. |
| `expectClosed` | Close codes the client used on its sockets since the last check. |

The base URL is `https://bb.test` and the plugin id is `voice-mode`.
