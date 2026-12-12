# Browser (`extensions/lightpanda.ts`)

pi's browser is [Lightpanda](https://lightpanda.io), a headless browser built for automation that runs a page's JavaScript, reached through Lightpanda's own MCP server. `extensions/lightpanda.ts` registers that server as `browser` once the binary is on disk and keeps Lightpanda installed and current; Lightpanda maintains the browser, the server, and the tool descriptions the model reads. This page is the spec; the web section of `APPEND_SYSTEM.md` tells the model when to use the browser.

Facts about Lightpanda below were checked against Lightpanda 1.0.6 on macOS (arm64) on 2026-11-28.

## Files

| Path | Role |
|---|---|
| `extensions/lightpanda.ts` | Installs Lightpanda, keeps it current, and registers the MCP server `browser` (`~/.cache/pi-lightpanda/lightpanda mcp`) |
| `tests/lightpanda.test.ts` | Extension tests, and a check that `mcp.json` does not override the registered server |

## What the model gets

- The server `browser`: `lightpanda mcp` over stdio, with `codemode` exposure. Codemode scripts call its tools as `tools.mcp__browser__<tool>`, such as `goto`, `markdown`, `tree`, `links`, `click`, `fill`, `press`, `screenshot`, and `evaluate`. `api("mcp__browser")` lists them and `api(name)` returns each one's description and signature, which Lightpanda writes. The `codemode` section of the system prompt lists it as the namespace `mcp__browser` with its description from `extensions/lightpanda.ts`, marked connecting until its tools are there; a script that calls a browser tool before then waits for it, a minute at most.
- Four tools are hidden through `toolExposure`. `search` sends the query to the first search API it has a key for: Brave, Tavily, Exa, Parallel, then Keenable, which also answers without a key. With only `KEENABLE_API_KEY` set, it returned Keenable's results with none of the options of Keenable's own `search_web_pages` (date and site filters, up to 50 results). `classify`, `acceptCookies`, and `login` ask a third-party model that needs its own API key. A name a later release drops matches nothing.
- The web section of `APPEND_SYSTEM.md` keeps Keenable for searching and for reading public pages and PDFs, and Context7 for library documentation. It sends the model to the browser to act on pages, for screenshots and layout checks, for `localhost`, development, and test pages, for pages whose live state matters, and for pages Keenable could not read. It names the first calls (`goto`, then `markdown` or `tree`), `api("mcp__browser")` for the rest, what a screenshot shows and how `image()` shows it, that `file:` URLs need `localhost`, and to tell the user when a page needs a person.

## Install and updates

- When a session starts, the extension looks for Lightpanda's latest release (`releases/latest` on GitHub's API) at most once a day, in the background. When that release is not the installed one, it downloads the build for the platform (`lightpanda-{x86_64|aarch64}-{macos|linux}`, about 90 MB), refuses it unless its SHA-256 matches the digest GitHub lists for the asset, and renames it over `~/.cache/pi-lightpanda/lightpanda`. Sessions already running keep the binary they started, so a new release takes effect in the next session.
- Beside `~/.cache/pi-lightpanda/lightpanda`, `version` names the installed release and `checked-at` holds the last check's time in epoch seconds. A download is written to a `.install-*` file first, and one a dead run left behind is swept after an hour.
- The extension registers `browser` with `pi.registerMcpServer()` only once the binary exists on disk: right away on `session_start` when Lightpanda is already installed, or as soon as the first download finishes, which connects `browser` in that session without an `ENOENT` startup failure.
- During a first install, the extension declares `mcp__browser` with `pi.registerPendingNamespace()` until pi's MCP extension declares the registered server's own pending namespace, then settles with it. The model sees the browser as connecting from the start of the session, and a script's browser call waits for the download and the connect, a minute at most, instead of failing on an unknown tool. A failed install rejects it, so a waiting call fails with the reason.
- When GitHub cannot be reached or a download is refused, the installed release keeps running and the next check comes a day later. With nothing installed, the session shows a warning, does not register `browser`, and the next session tries again.
- `npm run setup` downloads nothing.
- Lightpanda builds for macOS and Linux on x64 and arm64. The Linux builds need glibc 2.35 (x64) or 2.38 (arm64). Elsewhere the session shows a warning and does not register `browser`.

## The process

- pi starts one `lightpanda mcp` per session, in the session's working directory, with the session's environment plus `LIGHTPANDA_DISABLE_TELEMETRY=true` (Lightpanda reports usage by default) and `LIGHTPANDA_DISABLE_CORE_DUMP=1` from `extensions/lightpanda.ts`. A `screenshot` or `download` given a relative `path` writes it there.
- The server gets no flags besides `mcp`, so it runs with Lightpanda's defaults and no release can break its start by renaming a flag: an unknown `--tools` name, for one, stops the server.
- Memory (RSS): 20 MB idle; 28 to 36 MB on example.com, a JavaScript-rendered page, and Hacker News; 125 to 185 MB on GitHub, react.dev, BBC News, Amazon, and a long Wikipedia article. Over 18 heavy page loads, RSS peaked at 184 MB, the memory footprint macOS's Activity Monitor shows at 139 MB, and RSS stayed near 120 MB between pages.
- pi stops it with the session: it closes Lightpanda's stdin, then sends SIGTERM and SIGKILL to its process group, and when pi exits without stopping it, pi's exit hook sends SIGTERM. Lightpanda also exits when its stdin closes, so a pi killed with SIGKILL leaves nothing running either.
- Cookies and storage live only in that process, so nothing persists between sessions and there is nothing to clear. `/mcp` shows the server's state, the end of its stderr, and reconnects it.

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
without `AGENTS.md`:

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
- Shutdown: Lightpanda was gone within 51 ms of pi ending normally, by SIGTERM,
  by SIGHUP, and by SIGKILL.
- From a removed `~/.cache/pi-lightpanda`: a 12-second `pi -p` session installed
  1.0.6 in the background, the next session had the browser from its start, and
  `pi mcp list` listed `browser` as connected with its 40 tools, four hidden.
