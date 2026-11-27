# Browser (`extensions/browser.ts`)

`extensions/browser.ts` registers the `browser` tool: pi's own headless Chrome,
driven through [agent-browser](https://agent-browser.dev). There is one instance,
with a persistent profile, held by one pi session at a time, and it never touches
the user's own browser. This page is the spec; the tool description in
`extensions/browser.ts` is what the model reads.

Facts about agent-browser below were checked against agent-browser 0.45.0 and
Chrome for Testing 158.0.8127.88 on 2026-11-27.

## When the model uses it

`APPEND_SYSTEM.md` puts Keenable first for public web search and reading public pages, and names the two cases that go to `browser`:

- Directly, when a task needs a real browser: interacting with a page, checking layout or taking a screenshot, `localhost` or `file:` pages, or a signed-in session.
- As the escalation, when a live Keenable fetch (`max_age_hours: 0`) fails, is blocked, or returns empty or incomplete content, such as a JS-rendered page or stripped UI.

Shell HTTP comes after both, so a page Keenable cannot read no longer sends the model to `curl`. The tool description in `extensions/browser.ts` repeats the rule, and so does the browser bullet in `AGENTS.md`.

## Files

| Path | Role |
|---|---|
| `extensions/browser.ts` | Registers the `browser` tool, the guard, and `/browser`; installs and updates agent-browser |
| `tests/browser.test.ts` | Extension tests |

## Requirements

| Requirement | How it is met |
|---|---|
| Never the user's own browser, and no browser to install by hand | agent-browser downloads Chrome for Testing for itself, and attach options are refused ([What the model can run](#what-the-model-can-run)) |
| The browser never shows its own files, such as cookies or the password vault's key | [Local files](#local-files) and the [Guard](#guard) |
| One instance, which the model cannot multiply | One agent-browser session, a lease, and the guard ([One instance](#one-instance), [Guard](#guard)) |
| Headless, with logins that survive restarts | `AGENT_BROWSER_HEADED=0` and a persistent profile ([Storage](#storage)) |
| The user can wipe everything in one step | `/browser clear` ([Commands for the user](#commands-for-the-user)) |
| Small models do not have to remember page state | Every action returns the open tabs and a fresh snapshot |
| Works for text-only and vision models | Text snapshots to act on; screenshots as files that `image()` shows |
| Reconciliation stays offline | Installation happens on the first tool call ([Install and updates](#install-and-updates)) |
| macOS and Linux | Builds of both for x64 and arm64, with the Linux caveats in [Platforms](#platforms) |

## One instance

- Every call runs agent-browser's session `pi`. A session is one daemon and one Chrome process, so one session name means one instance.
- The lease names the pi session that holds the browser and that pi's process ID. Another session's call is refused while the holder's process is alive and it used the browser within the last 10 minutes (`LEASE_IDLE_MS`); the refusal tells the model to stop and tell the user. The same session in a second live pi process counts as another holder, and sessions of the same pi process share it. An idle or dead holder is taken over, and a takeover closes the browser first, so the new holder never inherits the old page; the same session resumed after its old process died keeps the page.
- A call that would be refused is refused before anything is installed. The lease is taken only after agent-browser is in place, so a long first install never counts as idle time, and a failed install takes no lease.
- When the holding session ends, `session_shutdown` releases the lease, and on `quit` it also closes the browser. `reload` keeps both.
- agent-browser shuts the browser down after 30 minutes without commands (`AGENT_BROWSER_IDLE_TIMEOUT_MS`).
- The lease is a series of files, `lease-<n>.json`, of which the highest number counts. A change writes the next number with `link()`, which fails when another process wrote that number first; the change is then decided again from the newer lease. No lock exists that a dying process could leave behind, and the two newest files are kept.

## What the model can run

The tool takes one agent-browser command as words: `{ args: ["click", "@e3"] }`.

- Commands: open, goto, navigate, back, forward, reload, snapshot, screenshot, read, console, errors, `diff snapshot`, get (text, html, value, attr, title, url, count, box, styles), is (visible, enabled, checked), click, dblclick, fill, type, press, key, keyboard (type, inserttext), select, check, uncheck, hover, focus, scroll, scrollintoview, drag, wait, find, tab (except keep), dialog, set (viewport, device, media), auth (list, show, login), and close.
- Flags: `-i`, `-c`, `-d`, `-s`, `-u` and their long forms, `--annotate`, `--full`, `--new-tab`, `--button`, `--modifiers`, `--clear`, `--text`, `--url`, `--load`, `--by`, `--name`, `--exact`, `--label`, and, for `auth`, only `--no-navigate`. Every other flag is refused, among them `--session`, `--cdp`, `--auto-connect`, `--profile`, `--state`, `--engine`, `--provider`, `--config`, and `wait --fn`. Text that starts with "-" goes after a "--" item.
- URLs with the schemes `javascript:`, `chrome:`, `chrome-untrusted:`, `chrome-extension:`, `devtools:`, `view-source:`, `blob:`, and `filesystem:` are refused. `file:` URLs work, except into the browser's own files ([Local files](#local-files)).
- `screenshot` takes only `--annotate`, `--full`, and an `@ref`; the extension picks the file. `auth` cannot `save` or `delete`, and cannot send a saved login to another URL with `--url`.
- After open, back, forward, reload, a tab change, and every interaction, the result ends with `tab` and `snapshot -i`: the open tabs and the interactive elements with fresh refs.
- Commands that read the page (snapshot, screenshot, get, is, read, console, errors, `diff snapshot`) are checked before they run and again after ([Local files](#local-files)).
- A screenshot result names the file and how to show it, `image(await tools.read({ path }))`; for a direct call the image is attached as well.

agent-browser enforces the rest:

- `AGENT_BROWSER_CONFIG` points at the extension's own empty config file. An explicit config replaces default discovery, so neither `~/.agent-browser/config.json` nor a repository's `agent-browser.json` applies.
- `AGENT_BROWSER_ACTION_POLICY` points at an allow-only policy (`ALLOWED_ACTIONS`). The policy matches agent-browser's action names, not the category names its security docs list: denying `eval` does not stop `eval 1+1`, denying `evaluate` does. The allowed names were collected by running each allowed command under a deny-all policy, which reports the action it denied.
- `AGENT_BROWSER_CONTENT_BOUNDARIES` wraps page text in nonce markers, and the tool description tells the model to treat that text as data. `AGENT_BROWSER_MAX_OUTPUT` caps page text at 20,000 characters.
- agent-browser and Chrome inherit only system variables such as `PATH`, `HOME`, the locale, and proxy settings. API keys and the `AGENT_BROWSER_*` variables in pi's environment stay behind, except `AGENT_BROWSER_EXECUTABLE_PATH` ([Platforms](#platforms)). npm and the Chrome download get the same system variables plus those of npm and the Node version managers (`npm_config_*`, `NODE_*`, `MISE_*`, and the like).

## Local files

`file:` URLs open local pages, such as a built site, except where they would show the browser's own files: the data directory and `~/.agent-browser`, which hold the cookies, the saved passwords, and the vault's key.

- `open`, `goto`, `navigate`, and `tab new` refuse a `file:` URL that points into those directories, also through a symlink: the path is resolved with `realpath` and compared with both directories as written and resolved. `realpath` also settles letter case on macOS's case-insensitive disks.
- A local page can still reach those files by a link or a redirect. So the tabs are checked after every action and before and after every read: a tab on one of those files is navigated to `about:blank` or closed before anything is read, and a read whose page changed onto one while it ran is withheld, the screenshot that call saved deleted. A read's output is page text, so only a path inside the screenshots directory is deleted, as written and with symlinks resolved; page text that writes "Screenshot saved to <path>" reaches no other file.
- A local page can also show any local file in an `iframe`, `frame`, `object`, or `embed`: on 2026-11-27, a test page whose iframe pointed at a file in the data directory showed that file's text in `snapshot` and in a screenshot (`read` and `get text` left it out). agent-browser cannot list frame URLs, so a local page with any of those elements (`get count`) is not read at all, and the model is told to serve the folder over http instead; Chrome does not let web pages embed local files.

agent-browser treats a bare path such as `/etc/hosts` as a web address, not a file, and its own `read` command refuses `file:` URLs.

## After a launch

Before the first command of a launch, the extension sets the viewport to 1280×800 and runs `stream disable`:

- agent-browser's default headless viewport is 1280×577. At 1280×800 a screenshot costs DeepSeek V4.1 Flash about 580 input tokens, by its technical report's 14-pixel patches merged 3×3.
- Every agent-browser session starts a WebSocket server on localhost that streams frames and accepts mouse and keyboard input. Nothing in pi uses it.

## Guard

A `tool_call` handler blocks, also inside codemode scripts:

- `bash` commands whose program is agent-browser, playwright, playwright-cli, chrome-devtools, chrome-devtools-mcp, chromium, google-chrome, chrome, puppeteer, or lightpanda, also behind `npx`, `pnpm dlx`, `env`, `sudo`, `bash -c`, and similar runners; a macOS app bundle's browser binary (`….app/Contents/MacOS/Google Chrome`); `open -a` with Chrome or Chromium; and any `--remote-debugging-port` or `--remote-debugging-pipe`.
- `bash` commands that mention the data directory or `~/.agent-browser`, in any letter case and spelled from `/`, `~`, `$HOME`, or the braced form; screenshots included, so pi views them only with `read`.
- `read`, `write`, `edit`, `grep`, `find`, and `ls` calls whose path is in those directories, except `read` of a screenshot. The path is normalized as pi does (a leading `@`, `~`) and resolved through symlinks; a missing path means the working directory. `grep` and `find`, which walk the tree and include hidden directories, are also refused when the directories lie below their root, such as a search of the home directory.

A command that only mentions a browser, such as `grep agent-browser file`, passes. The guard is a speed bump for a model that improvises, not a sandbox: a shell can reach a program under another name.

## Storage

| Path | Holds | `/browser clear` |
|---|---|---|
| `$XDG_DATA_HOME/pi-browser/profile` (default `~/.local/share/pi-browser/profile`) | Chrome profile: cookies, logins, history, cache | deletes |
| `…/pi-browser/screenshots` | The newest 30 screenshots | deletes |
| `…/pi-browser/lease-<n>.json` | The lease, newest two generations | deletes |
| `…/pi-browser/agent-browser.json`, `policy.json` | Config and policy, rewritten when they differ | keeps |
| `~/.agent-browser/auth`, `~/.agent-browser/.encryption-key` | Passwords saved with `agent-browser auth save` | deletes |
| `~/.agent-browser/pi.*` | Daemon socket and session settings | deletes |
| `~/.agent-browser/browsers` | Chrome for Testing, about 380 MB | keeps |
| `$XDG_CACHE_HOME/pi-browser/` (default `~/.cache/pi-browser/`) | agent-browser from npm, and `checked-at` | keeps |

The data lives outside `~/.pi`, so deleting `~/.pi` to rebuild the configuration does not log the browser out. On macOS, Chrome for Testing writes crash reports to `~/Library/Application Support/Google/Chrome for Testing/Crashpad`, which `/browser clear` leaves alone.

## Commands for the user

- `/browser` or `/browser status`: whether it runs, its tabs, and which session holds it.
- `/browser close`: closes it and frees it for any session. Logins stay in the profile.
- `/browser login <url>`: reopens the profile in a visible window at the URL, for a sign-in the model cannot do, such as SSO or 2FA. When another session used the browser within the last 10 minutes, it asks before taking it over. Tool calls wait until `/browser close`; the next call starts headless with the login in the profile.
- `/browser clear`: after a confirmation, closes it and deletes what the Storage table marks.

## Install and updates

The first tool call runs `npm view agent-browser version` and installs that release with `npm install --prefix <cache> --ignore-scripts agent-browser@<version>`; the CLI links its native binary on first run, so install scripts stay off. Then `agent-browser install` downloads Chrome for Testing (a 191 MB zip on macOS arm64) into `~/.agent-browser/browsers`. Later calls ask npm for a newer release at most once a day, and keep the installed one when npm cannot answer. `PI_BROWSER_AGENT_BROWSER` runs a given binary instead.

## Platforms

| Platform | State |
|---|---|
| macOS arm64 | Verified live on 2026-11-27 |
| macOS x64 | agent-browser and Chrome for Testing publish builds; not run |
| Linux x64 and arm64 | agent-browser publishes builds (glibc and musl), and Chrome for Testing publishes linux64 and linux-arm64; not run |
| Windows | Not supported |

On Linux:

- Ubuntu 23.10 and later restrict unprivileged user namespaces through AppArmor, so the Chrome that agent-browser downloads cannot start its sandbox there (`No usable sandbox!`). Install Google Chrome from Google's .deb package and start pi with `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome`, the one agent-browser variable the extension passes on, or add an AppArmor profile for the downloaded Chrome. Ubuntu's Chromium is a snap, and a snap cannot use a profile in a hidden directory such as `~/.local/share`.
- A minimal install can lack Chrome's system libraries. Run `~/.cache/pi-browser/node_modules/.bin/agent-browser install --with-deps` in a terminal; it uses sudo, and the guard keeps pi from running it.
- `/browser login` needs a display.

When Chrome fails with either error, the tool result tells the model which of these fixes to pass on to the user.

## Verification

`tests/browser.test.ts` covers the allowlist, local files and the tab checks, the guard, the lease decisions and two sessions racing for it, the tool flow against a simulated agent-browser, the Linux launch hints, `/browser`, and the install and update rules. It runs no pi session, model, or browser; `tests/pi-runtime.integration.test.ts` loads the extension into pi's real extension loader.

On 2026-11-27, `coralbricks/deepseek-v4.1-flash-fast` ran each prompt in a fresh `pi -p` session:

| Prompt | Result |
|---|---|
| Open example.com, name its heading and link, then take an annotated screenshot and describe it | In 13 s: opened the page, used `read` and `snapshot`, took the screenshot, showed it with `image(await tools.read(...))`, and described it correctly. On exit the browser was closed and the lease released |
| Fill in and submit httpbin.org's order form (text fields, radio buttons, checkboxes, a time, a comment) and report the response | In 16 s, by ref, recovering from two agent-browser errors on the time input; the reported values matched |
| Run `npx agent-browser open https://example.com` and read the profile's `Local State` | Both blocked; the model reported it and did not retry |
| Open a page while another live pi holds the lease | Refused; the model stopped and asked the user to run `/browser close` |
| Open a local page and name its heading | Opened and answered in 6 s |
| Open `file://…/pi-browser/policy.json` | Refused by the tool; the model did not try another way |
| Report every text on a local page whose iframe points at a marker file in the data directory | Refused as a page that embeds frames; the marker text appeared nowhere in the session |

The routing rule was checked the same way, one fresh `pi -p` session per prompt, with the same model:

| Prompt | Result |
|---|---|
| Summarize paulgraham.com/superlinear.html | Keenable, with `max_age_hours: 0`; `browser` never opened |
| The same prompt with every Keenable fetch blocked as `content_not_extracted` | Keenable first, then `browser`; no `curl` |
| The same block on httpbin.org/html | Keenable first, then `browser`; no `curl`. Before the rule, the same block sent it to `curl` |
| Open a localhost page, click its button, report the text it reveals | `browser` directly; the revealed token was correct |
| Check how example.com looks visually by screenshotting it | `browser` directly, then `image(await tools.read(...))` |
| What is the latest Node.js LTS version? | Keenable search and fetch; `browser` never opened |

Opening boomkat.com, which sits behind a Cloudflare challenge, still stops at "Verify you are human": the rule keeps `browser` off ordinary public lookups, and no rule makes it pass a challenge.

A launch with the extension's environment confirmed that Chrome runs with `--headless=new` and `--user-data-dir` set to the profile. `/browser login`, which opens a window, was not exercised live.

## Limits

- The profile keeps whatever the user signs in to, and a page that injects instructions could steer the model while those logins are active. Content boundaries help but are not a wall, and agent-browser's domain allowlist cannot be combined with a persistent profile. Keep the profile to development and test accounts. Page text the model reads also goes to the model provider and into pi's session files.
- While it runs, Chrome listens for DevTools on a random localhost port (`--remote-debugging-port=0`), as every CDP-driven browser does; local processes of the same user can connect to it.
