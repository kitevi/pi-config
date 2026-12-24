# OpenCode Free (`extensions/opencode-free.ts`)

OpenCode Zen serves its zero-cost models only to requests that look like the official OpenCode CLI. `extensions/opencode-free.ts` registers a separate `opencode-free` provider for those models in pi, leaving the paid `opencode-go` provider and `OPENCODE_API_KEY` untouched. It sends `Authorization: Bearer public`, so no OpenCode login or API key is involved.

Facts below were checked on 2026-12-20 against the OpenCode 2.6.6 source cloned to `/tmp/opencode`, the official v2.6.6 release binary, and live requests to `https://opencode.ai/inference/openai/v1`.

Treat the wire shape as an invariant: keep it in sync with upstream OpenCode. Local behavior fixes stay outside it (transport, session cwd, toolless tool choice, and response shaping).

## Files

| Path | Role |
|---|---|
| `extensions/opencode-free.ts` | Registers `opencode-free` with the zero-cost chat models from pi-ai's built-in OpenCode catalog and shapes every request for the free-tier gate |
| `tests/opencode-free.test.ts` | Provider registration, identity headers, session id, env block, read tool and result shaping, cipher list, proxy selection/tunnel, timeout, session cwd, and toolless tool choice tests |

## Models

The provider copies pi-ai's built-in `opencode` chat models whose input and output costs are zero, keeping their existing API (`openai-completions` or `openai-responses`) and metadata. At the time of writing that is 10 models, including `deepseek-v4.1-flash-free`, `big-pickle`, `flint-v1.1-free`, `hy4-flash-free`, `iceman-free`, `mimo-v2.6-flash-free`, `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`, `muse-ember-1.1-free`, and `subq-savant-1.4-free`. They appear as `opencode-free/<id>` and are separate from `opencode-go`.

`extensions/disable-opencode-zen.ts` still empties the built-in `opencode` provider and filters `opencode-go`; this provider does not change either.

## What the free-tier gate checks

- **Endpoint**: `https://opencode.ai/inference/openai/v1` (`/chat/completions` or `/responses`, per model). The old `/zen/v1` path is refused for anonymous free requests.
- **TLS**: the ClientHello must offer the same 17 cipher suites as Bun's BoringSSL, in order. Node's default cipher list is refused with `429 FreeUsageLimitError`, even with an identical request body. The provider passes a custom `node:https` fetch with that list for its own requests only.
- **System prompt**: must contain an `<env>` block with a `Working directory:` line. The provider appends one if absent.
- **Tools**: must declare OpenCode's official `read` tool with its exact description and parameter schema. The provider replaces pi's `read` declaration with OpenCode's (both take `path`, `offset`, `limit`) and adds it to tool-less requests such as compaction.
- **Identity**: `User-Agent: opencode/latest/2.6.6/cli`, `x-opencode-client: cli`, a 40-hex `x-opencode-project`, one descending `ses_` SortableID per process under `x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`, and `x-session-id`, plus `Accept: */*`. No `x-opencode-request` header (it is refused).
- **Auth**: the literal token `public` as `Bearer public`.

The extension handles both `openai-completions` and `openai-responses` models through pi-ai's built-in APIs, wrapping them only to transform the transcript and supply the custom fetch.

## Transport and client behavior

The wire shape above stays unchanged; these fixes only affect how the extension carries and executes requests.

- **Idle timeout**: the custom `node:https` fetch enforces the timeout pi passes as `options.timeoutMs` (pi's `httpIdleTimeoutMs`, default 5 minutes). The timer covers connect, headers, and body, resets on response chunks, and destroys the stream with a "timed out" error so pi-retry can retry it.
- **End of a response**: the fetch closes the connection once pi has read the last event. If the server leaves the response open after it, the socket and the idle timer would otherwise keep `pi -p` running for up to five minutes after the answer.
- **Proxy**: `HTTPS_PROXY`/`HTTP_PROXY` and `NO_PROXY` are honored (including the variables pi derives from its `httpProxy` setting). HTTPS targets go through an HTTP `CONNECT` tunnel; the TLS handshake to OpenCode still uses the 17 OpenCode cipher suites, so the gate sees the same ClientHello.
- **Session directory**: the `<env>` block uses the current session's `cwd` captured from pi's `session_start` and `before_agent_start` events, so resuming a session from another directory reports the session's directory rather than the launch directory.
- **Toolless requests**: branch summaries and compaction still declare OpenCode's `read` tool, but the extension passes `toolChoice: "none"` (and a `tool_choice: "none"` payload guard) when the original context had no tools, so the model cannot answer with a tool call that pi would reject.
- **Read behavior**: the request keeps OpenCode's exact `read` declaration. For direct model `read` calls on this provider, the extension shapes results to match it: directory entries are listed with 1-based offset and a 2000-entry cap, text lines get `<line>: <content>` prefixes while preserving pi's trailing notices, and PDFs return a short note because pi's `read` does not decode them. The system prompt also carries that PDF note. Nested `read` calls from codemode scripts and other providers are left untouched.

## Verification

- Captured an official `opencode run` request for `deepseek-v4.1-flash-free` and `muse-ember-1.1-free` against a local mock server: the CLI sent 12 tools including OpenCode's `read` and `shell`, the `<env>` block in the system/developer message, and the identity headers above.
- Live probe on the captured chat request with `Bearer public`: Bun fetch returned `200`; Node default `fetch`/`https` returned `429 FreeUsageLimitError`; Node with the 17 cipher suites returned `200`. The same held for the Responses endpoint.
- Minimal request (helper system prompt + `<env>` + OpenCode's official `read` only) returned `200` on both endpoints; removing `<env>` returned `429`.
- Through this provider via pi-ai, `deepseek-v4.1-flash-free` (chat) and `muse-ember-1.1-free` (responses) both completed live requests.

## Limits and maintenance

- Free-tier quota is shared per egress IP and managed by OpenCode; `429 FreeUsageLimitError` can also mean the current shared window is exhausted, not that the request shape is wrong. `403 FreeTierError` means the client fingerprint was rejected.
- The pin lives in `OPENCODE_USER_AGENT` and `OPENCODE_READ_TOOL`. When OpenCode rotates its CLI version or tool schema, capture a fresh `opencode run` request (the same mock-server method used above) and update those constants.
- The model list follows pi-ai's built-in OpenCode catalog, so it updates with pi-ai rather than with OpenCode's live catalog.
- The timeout and proxy behavior apply to this provider's custom fetch only; pi's global dispatcher is untouched.
