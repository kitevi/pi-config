# Browser (`extensions/lightpanda.ts`)

pi's browser is [Lightpanda](https://lightpanda.io), a headless browser built for automation that runs a page's JavaScript, reached through Lightpanda's own MCP server. `mcporter.json` declares that server as `browser`, which Pi Fabric reaches through mcporter, and `extensions/lightpanda.ts` keeps Lightpanda installed and current; Lightpanda maintains the browser, the server, and the tool descriptions the model reads. This page is the spec; the web section of `APPEND_SYSTEM.md` tells the model when to use the browser.

Facts about Lightpanda below were checked against Lightpanda 1.0.6 on macOS (arm64) on 2026-11-28. The Pi Fabric wiring was checked on Linux x86-64 on 2026-12-04 with Lightpanda 1.0.6 and 1.0.7 ([Verification](#verification)).

## Files

| Path | Role |
|---|---|
| `extensions/lightpanda.ts` | Installs Lightpanda and keeps it current at `~/.cache/pi-lightpanda/lightpanda` |
| `mcporter.json` | Declares the MCP server `browser` (`lightpanda mcp` from that path), its environment, and the four hidden tools; installed to `~/.mcporter/mcporter.json` |
| `tests/lightpanda.test.ts` | Extension tests, and a check that `mcporter.json` runs the binary the extension installs |

## What the model gets

- The server `browser`: `lightpanda mcp` over stdio, started by mcporter on the first call. `fabric_exec` programs call its tools as `mcp.browser.<tool>`, such as `goto`, `markdown`, `tree`, `links`, `click`, `fill`, `press`, `screenshot`, and `evaluate`. `tools.list({ provider: "mcp", namespace: "browser" })` lists them and `tools.describe({ ref })` returns each one's description and input schema, which Lightpanda writes. A result carries the page text in `.text`, and `screenshot` returns an image block, so a program that returns it shows the model the picture. Pi Fabric's prompt does not list the server and its discovery output does not show the `description` in `mcporter.json`, so the web section of `APPEND_SYSTEM.md` is what tells the model the browser exists.
- Four tools are hidden through `blockedTools`. `search` sends the query to the first search API it has a key for: Brave, Tavily, Exa, Parallel, then Keenable, which also answers without a key. With only `KEENABLE_API_KEY` set, it returned Keenable's results with none of the options of Keenable's own `search_web_pages` (date and site filters, up to 50 results). `classify`, `acceptCookies`, and `login` ask a third-party model that needs its own API key. A name a later release drops matches nothing.
- The web section of `APPEND_SYSTEM.md` keeps Keenable for searching and for reading public pages and PDFs, and Context7 for library documentation. It sends the model to the browser to act on pages, for screenshots and layout checks, for `localhost`, development, and test pages, for pages whose live state matters, and for pages Keenable could not read. It names the first calls (`goto`, then `markdown` or `tree`), `tools.list` for the rest, that `file:` URLs need `localhost`, and to tell the user when a page needs a person.

## Install and updates

- When a session starts, the extension looks for Lightpanda's latest release (`releases/latest` on GitHub's API) at most once a day, in the background. When that release is not the installed one, it downloads the build for the platform (`lightpanda-{x86_64|aarch64}-{macos|linux}`, about 90 MB), refuses it unless its SHA-256 matches the digest GitHub lists for the asset, and renames it over `~/.cache/pi-lightpanda/lightpanda`. Sessions already running keep the binary they started, so a new release takes effect in the next session.
- Beside `~/.cache/pi-lightpanda/lightpanda`, `version` names the installed release and `checked-at` holds the last check's time in epoch seconds. A download is written to a `.install-*` file first, and one a dead run left behind is swept after an hour.
- mcporter starts `lightpanda mcp` on the first `mcp.browser.*` call, so the binary has to exist by then. In a session that starts with nothing installed, Pi Fabric has no `browser` tools until the first download finishes: a call before that fails with `Unknown Fabric action: mcp.browser.goto`, and the same session's calls work once the download is done.
- When GitHub cannot be reached or a download is refused, the installed release keeps running and the next check comes a day later. With nothing installed, the session shows a warning, `browser` stays unavailable, and the next session tries again.
- `npm run setup` downloads nothing.
- Lightpanda builds for macOS and Linux on x64 and arm64. The Linux builds need glibc 2.35 (x64) or 2.38 (arm64). Elsewhere the session shows a warning and `browser` stays unavailable.

## The process

- mcporter starts one `lightpanda mcp` per session, on the first call, with pi's environment plus `LIGHTPANDA_DISABLE_TELEMETRY=true` (Lightpanda reports usage by default) and `LIGHTPANDA_DISABLE_CORE_DUMP=1` from `mcporter.json`. It runs in `~/.mcporter`, the directory of `mcporter.json`, not in the session's working directory: mcporter's `cwd` option takes a fixed path, so a `screenshot` or `download` given a relative `path` writes under `~/.mcporter`; give it an absolute `path`. The process lives as long as the session, so the page one `fabric_exec` call opens is still open in the next.
- The server gets no flags besides `mcp`, so it runs with Lightpanda's defaults and no release can break its start by renaming a flag: an unknown `--tools` name, for one, stops the server.
- Memory (RSS): 20 MB idle; 28 to 36 MB on example.com, a JavaScript-rendered page, and Hacker News; 125 to 185 MB on GitHub, react.dev, BBC News, Amazon, and a long Wikipedia article. Over 18 heavy page loads, RSS peaked at 184 MB, the memory footprint macOS's Activity Monitor shows at 139 MB, and RSS stayed near 120 MB between pages.
- It stops with the session. Lightpanda exits when its stdin closes, so a pi that ends normally or is killed, SIGKILL included, leaves nothing running ([Verification](#verification)).
- Cookies and storage live only in that process, so nothing persists between sessions and there is nothing to clear. Pi's `/mcp` command belongs to the built-in MCP extension, which `settings.json` disables.

## Limits

- Screenshots are wireframes: `mode: "layout"` draws each box where Lightpanda's layout puts it, with its text, and the default `reader` mode flows the text into one column. Neither shows images, colors, or fonts.
- Lightpanda cannot send a browser's user agent: `--user-agent` refuses any value containing "Mozilla", and `Network.setUserAgentOverride` ignores one. Pages see `Lightpanda/1.0` and a `Sec-Ch-Ua` brand of `Lightpanda`, so Cloudflare challenges stop it, as on stackoverflow.com and scrapingcourse.com's challenge page.
- It has no WebGL: booking.com came back empty and twitch.tv partly. YouTube came back empty, frame.work answered 408, and arXiv's PDFs answer 403.
- `file:` URLs fail with `UnsupportedProtocol`; `localhost` works.
- There is no window, so the user cannot take over a page that needs a person, such as a sign-in with 2FA or a CAPTCHA.
- Iframes load only with `--load-resources iframe`, which the server does not pass; `goto` then says how many were not loaded.

## Verification

Checked on 2026-11-28 with Lightpanda 1.0.6 through its MCP server, and with
`coralbricks/deepseek-v4.1-flash-fast` in fresh `pi -p` sessions in a directory
without `AGENTS.md`, while Pi's built-in MCP and codemode still carried the
server:

- It read a JavaScript-rendered page, drove a React todo list and a React shop,
  waited for delayed text, paged through Hacker News, filled in and submitted
  httpbin.org's order form, and followed a link on a `localhost` page. Each
  action took a few milliseconds and each page load 0.2 to 2.3 s.
- Of 28 public sites, 17 loaded fully, among them react.dev, nextjs.org, GitHub,
  vuejs.org, angular.dev, svelte.dev, BBC News, Linear, Notion, and Discord; the
  failures are under [Limits](#limits).
- Keenable's `fetch_page_content` read the arXiv PDF and the Stack Overflow
  question Lightpanda could not, and Context7 answered a React and a Tailwind
  question with the docs' own snippets, where Lightpanda's `search` turned up
  blog posts.
- The model completed each of five tasks — quotes, the httpbin form, following
  example.com's link, a Hacker News screenshot, and the latest Node.js release —
  the last with curl rather than the browser. It recovered from a
  `FrameNotLoaded` after calling `screenshot` before `goto`.

Checked on 2026-12-04 on Linux x86-64, after the move to Pi Fabric and mcporter,
with Lightpanda 1.0.6 and 1.0.7, a scripted offline model, and an isolated
`HOME`:

- `tools.list({ provider: "mcp", namespace: "browser" })` listed 36 tools, none of
  the four in `blockedTools`.
- `goto` in one `fabric_exec` call and `markdown({})` in the next read the same
  page, and `screenshot({ mode: "layout" })` returned an image block.
- The server ran in `~/.mcporter` with both `LIGHTPANDA_*` variables set and
  pi's own environment.
- Shutdown: Lightpanda was gone within 2 ms of pi ending normally, within 0.4 s
  of SIGTERM and of SIGHUP, and within 55 ms of SIGKILL.
- From a removed `~/.cache/pi-lightpanda` in a fresh project: the first
  `mcp.browser.goto` failed with `Unknown Fabric action`, the extension
  installed 1.0.7 in the background, and the same session's next call loaded
  example.com.
