# Browser (`mcp.json`, `extensions/browser.ts`)

pi's browser is [Lightpanda](https://lightpanda.io), a headless browser built for automation that runs a page's JavaScript, reached through Lightpanda's own MCP server. `mcp.json` declares that server as `browser`, and `extensions/browser.ts` keeps Lightpanda installed and current; Lightpanda maintains the browser, the server, and the tool descriptions the model reads. This page is the spec; the web section of `APPEND_SYSTEM.md` tells the model when to use the browser.

Facts about Lightpanda below were checked against Lightpanda 1.0.6 on macOS (arm64) on 2026-11-28.

## Files

| Path | Role |
|---|---|
| `mcp.json` | Declares the MCP server `browser`: `~/.cache/pi-lightpanda/lightpanda mcp` |
| `extensions/browser.ts` | Installs Lightpanda and keeps it current |
| `tests/browser.test.ts` | Extension tests, and a check that `mcp.json` runs the binary the extension installs |

## What the model gets

- The server `browser`: `lightpanda mcp` over stdio, with `codemode` exposure. Codemode scripts call its tools as `tools.mcp__browser__<tool>`, such as `goto`, `markdown`, `tree`, `links`, `click`, `fill`, `press`, `screenshot`, and `evaluate`. `describeNamespace("mcp__browser")` lists them and `describeTool(name)` returns each one's description and input schema, which Lightpanda writes. The `mcp_servers` section of the system prompt lists the server with its description from `mcp.json`.
- Four tools are hidden through `toolExposure`. `search` sends the query to the first search API it has a key for: Brave, Tavily, Exa, Parallel, then Keenable, which also answers without a key. With only `KEENABLE_API_KEY` set, it returned Keenable's results with none of the options of Keenable's own `search_web_pages` (date and site filters, up to 50 results). `classify`, `acceptCookies`, and `login` ask a third-party model that needs its own API key. A name a later release drops matches nothing.
- The web section of `APPEND_SYSTEM.md` keeps Keenable for searching and for reading public pages and PDFs, and Context7 for library documentation. It sends the model to the browser to act on pages, for screenshots and layout checks, for `localhost`, development, and test pages, for pages whose live state matters, and for pages Keenable could not read. It names the first calls (`goto`, then `markdown` or `tree`), `describeNamespace("mcp__browser")` for the rest, what a screenshot shows and how `image()` shows it, that `file:` URLs need `localhost`, and to tell the user when a page needs a person.

## Install and updates

- When a session starts, the extension looks for Lightpanda's latest release (`releases/latest` on GitHub's API) at most once a day, in the background. When that release is not the installed one, it downloads the build for the platform (`lightpanda-{x86_64|aarch64}-{macos|linux}`, about 90 MB), refuses it unless its SHA-256 matches the digest GitHub lists for the asset, and renames it over `~/.cache/pi-lightpanda/lightpanda`. Sessions already running keep the binary they started, so a new release takes effect in the next session.
- The path is fixed rather than under `$XDG_CACHE_HOME`, because `mcp.json`'s `command` expands `~/` but no variables. Beside the binary, `version` names the installed release and `checked-at` holds the last check's time in epoch seconds. A download is written to a `.install-*` file first, and one a dead run left behind is swept after an hour.
- pi starts the servers in `mcp.json` when a session starts, before a first download can finish, so the session that installs Lightpanda reports `browser` as failed. When the download lands, the extension says that `/mcp reconnect browser` starts it in that session; every later session has it from the start.
- When GitHub cannot be reached or a download is refused, the installed release keeps running and the next check comes a day later. With nothing installed, the session shows a warning and the next session tries again.
- `npm run setup` downloads nothing.
- Lightpanda builds for macOS and Linux on x64 and arm64. The Linux builds need glibc 2.35 (x64) or 2.38 (arm64). Elsewhere the session shows a warning, and pi reports `browser` as failed.

## The process

- pi starts one `lightpanda mcp` per session, in the session's working directory, with the session's environment plus `LIGHTPANDA_DISABLE_TELEMETRY=true` (Lightpanda reports usage by default) and `LIGHTPANDA_DISABLE_CORE_DUMP=1` from `mcp.json`. A `screenshot` or `download` given a relative `path` writes it there.
- The server gets no flags besides `mcp`, so it runs with Lightpanda's defaults and no release can break its start by renaming a flag: an unknown `--tools` name, for one, stops the server.
- Memory (RSS): 20 MB idle; 28 to 36 MB on example.com, a JavaScript-rendered page, and Hacker News; 125 to 185 MB on GitHub, react.dev, BBC News, Amazon, and a long Wikipedia article. Over 18 heavy page loads, RSS peaked at 184 MB, the memory footprint macOS's Activity Monitor shows at 139 MB, and RSS stayed near 120 MB between pages.
- pi stops it with the session: it closes Lightpanda's stdin, then sends SIGTERM and SIGKILL to its process group, and when pi exits without stopping it, pi's exit hook sends SIGTERM. Lightpanda also exits when its stdin closes, so a pi killed with SIGKILL leaves nothing running either.
- Cookies and storage live only in that process, so nothing persists between sessions and there is nothing to clear. `/mcp` and `pi mcp list` show the server's state; `/mcp` also shows the end of its stderr and reconnects it.

## Limits

- Screenshots are wireframes: `mode: "layout"` draws each box where Lightpanda's layout puts it, with its text, and the default `reader` mode flows the text into one column. Neither shows images, colors, or fonts.
- Lightpanda cannot send a browser's user agent: `--user-agent` refuses any value containing "Mozilla", and `Network.setUserAgentOverride` ignores one. Pages see `Lightpanda/1.0` and a `Sec-Ch-Ua` brand of `Lightpanda`, so Cloudflare challenges stop it, as on stackoverflow.com and scrapingcourse.com's challenge page.
- It has no WebGL: booking.com came back empty and twitch.tv partly. YouTube came back empty, frame.work answered 408, and arXiv's PDFs answer 403.
- `file:` URLs fail with `UnsupportedProtocol`; `localhost` works.
- There is no window, so the user cannot take over a page that needs a person, such as a sign-in with 2FA or a CAPTCHA.
- Iframes load only with `--load-resources iframe`, which the server does not pass; `goto` then says how many were not loaded.

## Verification

On 2026-11-28, Lightpanda 1.0.6 through its MCP server:

- Acting on pages: it read quotes.toscrape.com's JavaScript-rendered quotes; added two items to the React TodoMVC and ticked one; signed in to saucedemo.com's React shop and added an item to the cart; waited for the-internet.herokuapp.com's delayed text; listed Hacker News's links and clicked to its second page; filled in and submitted httpbin.org's order form, its time field included; and followed a link on a `localhost` page. Each action took a few milliseconds and each page load 0.2 to 2.3 s.
- Of 28 public sites, 17 loaded fully, among them react.dev, nextjs.org, GitHub, vuejs.org, angular.dev, svelte.dev, BBC News, Linear, Notion, Discord, open.spotify.com, and boomkat.com behind Cloudflare. The failures are under [Limits](#limits); airbnb.com loaded partly, and Google's pages showed their consent wall.
- Against Keenable and Context7: `search` returned Keenable's results; Keenable's `fetch_page_content` read the arXiv PDF and the Stack Overflow question Lightpanda could not, and returned BBC News's headlines without its menus; Context7 answered a React and a Tailwind question with the docs' own snippets in about 4 KB, where Lightpanda's search turned up blog posts and the docs pages opened with menus.
- Shutdown: Lightpanda was gone within 51 ms of pi ending normally, by SIGTERM, by SIGHUP (a closed terminal), and by SIGKILL.
- From a removed `~/.cache/pi-lightpanda`: a 12-second `pi -p` session installed 1.0.6 in the background, the next session had the browser from its start, and `pi mcp list` listed `browser` as connected with its 40 tools, four of them hidden.

`coralbricks/deepseek-v4.1-flash-fast` ran these tasks in fresh `pi -p` sessions, in a directory without `AGENTS.md`:

| Task | Result |
|---|---|
| The first three quotes on quotes.toscrape.com's JavaScript page | `goto`, then `markdown`; correct in 4 s |
| Fill in and submit httpbin.org's order form | Every field right, 19:30 included, in 11 to 16 s; in one run it took four tries to read the echoed form with `extract`, whose `schema` is a JSON string, until `describeTool` showed it |
| Follow example.com's only link and name the next page's heading | Opened the link's URL with `goto` and answered "Example Domains" in 4 to 5 s |
| A screenshot of Hacker News and its layout | Showed the wireframe with `image()` and described the layout in 9 to 21 s; one run first called `screenshot` before `goto` and recovered from `FrameNotLoaded` |
| The latest Node.js release | Read nodejs.org's release index with curl, without the browser |

`pi -p --mode json` can end without its last events when they carry images, as one screenshot run's did; the session file (`--session-dir`) has them.
