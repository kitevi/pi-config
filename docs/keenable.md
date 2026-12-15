# Keenable (`extensions/keenable.ts`)

[Keenable](https://keenable.ai) is pi's web search and page reader, reached through Keenable's remote MCP server. `extensions/keenable.ts` registers that server as `keenable`, with Keenable's API key when the machine has one and without it otherwise, and tells the user when Keenable rate-limits a keyless session. This page is the spec; the web section of `APPEND_SYSTEM.md` tells the model when to use Keenable.

Facts about Keenable below were checked against keenable-mcp-server 0.4.0 and pi 1.10.0 on Linux on 2026-12-15.

## Files

| Path | Role |
|---|---|
| `extensions/keenable.ts` | Registers the MCP server `keenable` (`https://api.keenable.ai/mcp`), with `X-API-Key` only when `KEENABLE_API_KEY` is set, and adds the rate-limit notice |
| `tests/keenable.test.ts` | Extension tests, and a check that `mcp.json` does not override the registered server |

## What the model gets

- The server `keenable` with `hidden` exposure, except `search_web_pages` and `fetch_page_content`, which have `codemode` exposure: codemode scripts call them as `tools.mcp__keenable__search_web_pages` and `tools.mcp__keenable__fetch_page_content`, with or without a key. The server's other tools stay hidden: `get_billing`, plus eight Monitors tools with a key whose organization has Monitors on.
- The `codemode` section of the system prompt lists the namespace `mcp__keenable` with the description from `extensions/keenable.ts`. Nothing the model reads says whether a key is set.

## With and without a key

- With `KEENABLE_API_KEY` set to a non-empty value in pi's environment, the server sends `X-API-Key: ${KEENABLE_API_KEY}`, which pi resolves when it connects, so the key itself never enters the registered config. Calls run for the key's organization: 10 requests per second by default, with no hourly cap.
- Without it, the header is left out and Keenable serves its public tier at the same URL, with the same two tools and parameters. Keyless limits apply per IP address and may change: search and fetch calls share an hourly limit, and every MCP request, `initialize` and `tools/list` included, counts toward a per-second limit.
- A key Keenable rejects gets `401` (`invalid_api_key`), not the public tier.
- The extension reads the variable when pi loads it, so a key exported later takes effect in the next pi process.

## Rate-limit notice

- Keenable answers a tool call over a limit with an MCP error result (`isError: true`) whose text gives the wait as `Retry after: Ns`. Other requests over the limit get HTTP `429`, which pi retries twice while connecting, after 250 ms and 1 s.
- Without a key, the first such error from a `mcp__keenable__*` tool in a session adds a custom entry, `keenable-rate-limit`, to the TUI chat: "Keenable rate-limited a keyless call (retry after 42s).", that keyless calls share a per-IP limit with an hourly cap, and that starting pi with `KEENABLE_API_KEY` set gives your own limit and no hourly cap, with the link to Keenable's API keys page. Waits of two minutes or more show in minutes. Custom entries never reach the model, which sees only Keenable's error.
- A session shows one notice; a new, resumed, or forked session can show another. Sessions with a key show none, and so do print, JSON, and RPC modes.
- The renderer is registered with or without a key, so a keyless session's notices still draw when it is resumed on a machine with a key.

## Why an extension, not `mcp.json`

- pi resolves each `headers` value of an MCP server when it connects and fails the whole server when a value names an unset variable. The former `mcp.json` entry, `"X-API-Key": "${KEENABLE_API_KEY}"`, left Keenable unreachable on a machine without the key. A `!command` value that prints nothing fails the same way, and Keenable answers any value that is not a valid key with `401`, so no `mcp.json` entry serves both cases.
- A server in `mcp.json` with the same name takes precedence over a registered one, so `mcp.json` must not declare `keenable`; `tests/keenable.test.ts` checks it.
- `pi mcp list` and the other `pi mcp` shell commands do not load extensions, so they do not list `keenable`. `/mcp` inside a session lists it with the extension as its source.

## Endpoint

Keenable serves `/mcp`, `/mcp-oauth`, and `/mcp-public`. `/mcp` takes a key or none. `/mcp-public` omits the `mode` parameter of `search_web_pages` and publishes no OAuth metadata, for clients that start a sign-in when they find it. pi starts one only when a server answers `401`, and it connected to keyless `/mcp` without one, so both cases use `/mcp` and the model sees the same tools.

## Verification

Checked on 2026-12-15 with pi 1.10.0:

- `pi mcp list` with an agent directory of its own and the former `mcp.json` entry, without `KEENABLE_API_KEY`: `failed`, with `Failed to resolve MCP server "keenable" header "X-API-Key" from environment variable: KEENABLE_API_KEY`.
- The same entry without `headers`, without the variable: connected, 3 tools, `search_web_pages` and `fetch_page_content` as `codemode`. With `headers` and the variable: connected, 11 tools.
- An SDK session that loaded `extensions/keenable.ts` with pi's MCP extension, with the variable: connected, the two tools reachable from codemode and the other nine hidden, and `fetch_page_content` read example.com.
- `curl` to `/mcp` without a key: `initialize`, `tools/list`, and `fetch_page_content` answered `200`; with `X-API-Key: invalid-placeholder`, `401`.
