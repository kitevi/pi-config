# Browser (Playwright MCP)

pi's browser is headless Chromium, driven by [Playwright](https://playwright.dev) scripts that the model writes. [Playwright MCP](https://github.com/microsoft/playwright-mcp), Microsoft's own MCP server, runs them: this repo only configures it and has no browser code. This page is the spec and the record of the tests behind it; the web section of `APPEND_SYSTEM.md` tells the model when and how to use the browser.

Facts below were checked on 2026-12-25 with pi 1.11.0, `@playwright/mcp` 0.0.88, and its Chromium 160.0.8195.19 (build 1259) on Arch Linux x64. Playwright MCP also supports macOS and Windows, but this setup was not tested there.

## Files

| Path | Role |
|---|---|
| `settings.json` | Has pi install the package `npm:@playwright/mcp` |
| `mcp.json` | Starts it as the MCP server `browser` |
| `playwright-mcp.json` | Its settings, installed next to `mcp.json` in `~/.pi/agent/` |

## What the model gets

- `tools.mcp__browser__browser_run_code_unsafe({ code })` in codemode scripts. `code` is one function, `async (page) => { … }`, and the answer is what it returns. `console.log` prints nothing there, and Node's modules are not available.
- The browser stays open between scripts. The next one goes on with the same page, still signed in, so the model can look at a page, decide, and act.
- 24 more tools, listed by `api("browser")`. Scripts replace most of them. `browser_handle_dialog` is needed for dialogs such as `confirm()`, which Playwright MCP catches before a script can.
- "Unsafe" in the tool's name means that a script has the user's rights, as `bash` does.

## Settings in `playwright-mcp.json`

| Setting | Why |
|---|---|
| `browserName` without a `channel` | The small headless build of Chromium. The full one, which `--browser chromium` starts, takes 165 MB more memory with a page open and 130 MB more on disk |
| `isolated` | Cookies and sign-ins exist only in memory, and each pi session has its own |
| `chromiumSandbox` | On Linux, Playwright MCP turns Chromium's own sandbox off. Where a system does not allow the sandbox, as in some containers, Chromium starts only once this line is removed |
| `timeouts.idle` | Chromium closes after ten minutes without a call instead of an hour |
| `snapshot.mode`, `codegen` | Keep the page's tree and a copy of the script out of every answer |
| `allowUnrestrictedFileAccess` | Lets a script open `file://` pages |
| `outputDir`, `outputMaxSize` | Console logs and downloads go to `~/.cache/pi-browser` instead of the project, and the oldest are deleted above 100 MB |

`timeout` in `mcp.json` ends the wait for a script after five minutes. The longest script in the tests took 32 seconds.

## Install and updates

- pi installs the package when it next starts. Only the user updates it, with `pi update --all` or `pi update --extensions`; nothing here looks for updates.
- Every release belongs to one Chromium build, which it does not contain. The first browser call, and the first after an update with a new build, answers that the browser is not installed. The model then runs the command from `APPEND_SYSTEM.md`, which downloads 131 MB and deletes the old build.
- Chromium lives in Playwright's usual folder, `~/.cache/ms-playwright` on Linux, which projects with Playwright share. Playwright's installer deletes a build there once no installed Playwright needs it.
- `npm run setup` downloads nothing.

## What runs, and when it ends

- Each pi session starts one server, which takes 85 to 100 MB until pi ends, also when no browser is used, and no CPU while it waits. With a small page open, the server and Chromium take about 320 MB, and four sessions with a page each 750 MB. Nothing limits how many browsers are open across sessions.
- When pi quits, is killed, or loses its terminal, the server and Chromium are gone within a second.
- Esc stops pi, but a script that has started runs on to its end in the page.
- A script stuck in an endless loop blocks the browser. `/mcp reconnect browser` stops any script, closes Chromium, and starts afresh.
- After ten idle minutes Chromium closes. The next script then starts signed out on an empty page, as it does after a reconnect or `/reload`.
- A click on something that is not there waits 30 seconds, Playwright's default. The example in `APPEND_SYSTEM.md` lowers it to ten.

### Why it does not start on first use

pi has no setting for that. An extension that registers the server when a script first names the browser was tried on 2026-12-25. It works and saves the memory in sessions without a browser, but it takes about 50 lines of code and two workarounds for how pi works inside:

- pi's system prompt lists the tool groups that scripts can reach. The started browser adds a line, so with the next message the provider reads the whole conversation again uncached: 9,657 tokens instead of 233 in a test on `deploy`. A placeholder tool has to keep that list the same from the start.
- A script waits only for servers that pi knows to be starting when the script begins, so the extension has to hold the script back for a moment.

## Limits

- There is no window, so the user cannot take over a page that needs a person, such as a sign-in with 2FA or a CAPTCHA. The model is told to say so.
- Some sites refuse headless Chromium: Brave Search, X profiles, npm, and Reddit did. Of 38 public pages, Keenable alone read 30, and 34 with Chromium for the ones it could not read.
- A bare Linux server may lack libraries that Chromium needs. On Debian and Ubuntu, `npx playwright install-deps chromium` installs them. Not tested.

## Tests

DeepSeek Flash V4.1, at thinking `max`, worked on 19 tasks on local test pages: finding data, filling in forms, uploading a file, using a data grid, a calendar, and a text editor, correcting pages by their look, a failing API, a download, a PDF, and two signed-in users. On 2026-12-25, each setup ran them once on `deploy` and once on `opendesign`:

| Setup | Passed | Median turns | Input tokens | Total time |
|---|---|---|---|---|
| Playwright MCP, as configured here | 38 of 38 | 8 | 3.7M | 26 min |
| Playwright MCP with the full Chromium | 38 | 7 | 3.5M | 26 min |
| An own runner of 248 lines that keeps the page open | 37 | 7 | 3.4M | 21 min |
| [`pi-agent-browser-native`](https://www.npmjs.com/package/pi-agent-browser-native) with `agent-browser` | 37 | 10 | 7.5M | 25 min |
| [`bladebro`](https://github.com/dondai44423/bladebro) | 37 | 11 | 8.6M | 36 min |

- One failed run means little: a repeat of the same task differs as much. Turns, tokens, and what stays running differ clearly.
- After pi was killed, `agent-browser` left 17 Chrome processes, 15 of them still there after two minutes. `bladebro` left none then, but 20 when its own process was killed. It needs an installed Chrome and took 570 MB with a small page open.
- On a real web application, DeepSeek explored the site, took screenshots, and wrote a PDF guide in 6.5 minutes with Playwright MCP, 11 with the own runner, and 11.5 with a new browser for every script, in one run each.
- Until 2026-12-24, pi's browser was [Lightpanda](https://lightpanda.io). It passed 58 of 60 runs in a median of 14 turns, against 60 and 10 for Playwright MCP with all its tools. It draws no images, colors, or fonts, so DeepSeek looked for Chrome or built a workaround whenever a page's look mattered.
- On an empty machine, `npm run setup` and one question to pi were enough: pi installed the packages, DeepSeek the browser, and the answer came after 36 seconds. After an update from 0.0.86, build 1259 replaced build 1255 at the next browser call.
