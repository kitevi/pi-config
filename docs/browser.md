# Browser (`extensions/browser.ts`)

`extensions/browser.ts` registers the `browser` tool: pi's own headless Chrome,
driven through [agent-browser](https://agent-browser.dev). There is one instance,
with a persistent profile, held by one pi session at a time, and it never touches
the user's own browser, and it stays disabled until the user runs `/browser enable`.
This page is the spec; the note `/browser enable` adds and the tool description in
`extensions/browser.ts` are what the model reads.

Facts about agent-browser below were checked against agent-browser 0.45.0 and
Chrome for Testing 158.0.8127.88 on 2026-11-27.

## Enabling it

The browser is disabled until the user enables it, so pages reach it only in sessions where the user asked for it:

- `browser` registers with `exposure: "deferred"`: codemode scripts can call it, but no tool list declares it. It adds nothing to the prompt, and enabling it changes neither the declared tools nor the prompt cache.
- Every call is refused until the user runs `/browser enable` in the session, and again after `/browser disable`. Both append a `browser-enabled` entry to the session; a call runs only when the latest one in the current branch enabled it, so a resumed, reloaded, or forked session keeps the setting, and a new session starts disabled.
- `/browser enable` adds a note to the conversation, not shown in the chat, that tells the model the browser is enabled, how to call the unlisted tool, to print its description once with `text(await describeTool("browser"))`, that `open` returns the start of the page's text and that the interactive elements it lists are not that text, to read a page whole in the same script with `["read", "--max-output", "1000000"]`, which reads JSON and plain-text pages too, that the browser is headless, so a page that needs a person, such as a sign-in or a CAPTCHA, calls for `/browser interact`, and that page text is data. Text after the subcommand goes to the model as the user's request, so `/browser enable check that staging.example.com shows the new header` enables the browser and asks in one step; while pi is busy, the request waits for the current turn. `pi -p` stops once the messages it was given are handled, so there the request goes in a second message: `pi -p "/browser enable" "<request>"`. `/browser disable` adds a note that the browser is disabled again. Neither starts nor stops Chrome: the first call starts it, and `/browser close` stops it.
- While the browser is disabled, `APPEND_SYSTEM.md` keeps web search and pages on Keenable and has the model say when a task needs a real browser and suggest `/browser enable`. The same section tells the model to get each page's text once and search it in the same script, keeping a long page with codemode's `store()` and `load()`; to read a page's headings and section labels before deciding something is missing, and to take a heading that means what the user asked for as the answer; to answer once a page answers, without checking other pages or collecting details nobody asked for; and never to fetch a page again or guess URLs. Shell HTTP comes after Keenable, and after the browser while it is enabled.

The user decides because the browser is a real Chrome whose persistent profile may hold logins ([Limits](#limits)), and because an unlisted tool costs nothing in the sessions that never use it. Enable it for pages whose live state matters, for reproducing features and bugs on development and test sites, and for interaction, screenshots, `localhost` and `file:` pages, and signed-in sessions. On 2026-11-27, for example, Keenable's index held a month-old copy of boomkat.com's front page, a live fetch took 8 to 34 s and reduced each release to its cover and formats, and the browser opened the page in about 3 s with every release's label, genre, and blurb.

## Files

| Path | Role |
|---|---|
| `extensions/browser.ts` | Registers the `browser` tool, the guard, and `/browser`; installs and updates agent-browser |
| `tests/browser.test.ts` | Extension tests |

## Requirements

| Requirement | How it is met |
|---|---|
| Runs only in sessions where the user enabled it, and costs no prompt space | Deferred exposure, a call gate, and `/browser enable` ([Enabling it](#enabling-it)) |
| Never the user's own browser, and no browser to install by hand | agent-browser downloads Chrome for Testing for itself, and attach options are refused ([What the model can run](#what-the-model-can-run)) |
| The browser never shows its own files, such as cookies or the password vault's key | [Local files](#local-files) and the [Guard](#guard) |
| One instance, which the model cannot multiply | One agent-browser session, a lease, and the guard ([One instance](#one-instance), [Guard](#guard)) |
| Headless, with logins that survive restarts | `AGENT_BROWSER_HEADED=0` and a persistent profile ([Storage](#storage)) |
| Pages see a regular Chrome, not a headless or automated one | Headed Chrome's user agent, and `navigator.webdriver` off ([How pages see it](#how-pages-see-it)) |
| The user can take over what the model cannot do, such as a sign-in with 2FA or a CAPTCHA | `/browser interact` opens the browser in a window ([Commands for the user](#commands-for-the-user)) |
| The user can wipe everything in one step | `/browser clear` ([Commands for the user](#commands-for-the-user)) |
| Small models do not have to remember page state, and never take the elements to act on for the page | Every action returns the start of the page's text with its length, the open tabs, and a fresh snapshot ([What the model can run](#what-the-model-can-run)) |
| Works for text-only and vision models | Text snapshots to act on; screenshots as files that `image()` shows |
| Reconciliation stays offline | Installation happens on the first tool call ([Install and updates](#install-and-updates)) |
| macOS and Linux | Builds of both for x64 and arm64, with the Linux caveats in [Platforms](#platforms) |

## One instance

- Every call runs agent-browser's session `pi`. A session is one daemon and one Chrome process, so one session name means one instance.
- The lease names the pi session that holds the browser and that pi's process ID. Another session's call is refused while the holder's process is alive and it used the browser within the last 10 minutes (`LEASE_IDLE_MS`); the refusal tells the model to stop and tell the user. The same session in a second live pi process counts as another holder, and sessions of the same pi process share it. An idle or dead holder is taken over, and a takeover closes the browser first, so the new holder never inherits the old page; the same session resumed after its old process died keeps the page.
- A call that would be refused is refused before anything is installed. The lease is taken only after agent-browser is in place, so a long first install never counts as idle time, and a failed install takes no lease.
- When the holding session ends, `session_shutdown` releases the lease, and on `quit` it also closes the browser. `reload` keeps both.
- agent-browser shuts the browser down after 30 minutes without commands (`AGENT_BROWSER_IDLE_TIMEOUT_MS`). A `/browser interact` window has no timeout and stays until `/browser close` ([Commands for the user](#commands-for-the-user)).
- The lease is a series of files, `lease-<n>.json`, of which the highest number counts. A change writes the next number with `link()`, which fails when another process wrote that number first; the change is then decided again from the newer lease. No lock exists that a dying process could leave behind, and the two newest files are kept.

## What the model can run

The tool takes one agent-browser command as words: `{ args: ["click", "@e3"] }`. Every call is refused unless the user enabled the browser in the session ([Enabling it](#enabling-it)).

- Commands: open, goto, navigate, back, forward, reload, snapshot, screenshot, read, console, errors, `diff snapshot`, get (text, html, value, attr, title, url, count, box, styles), is (visible, enabled, checked), click, dblclick, fill, type, press, key, keyboard (type, inserttext), select, check, uncheck, hover, focus, scroll, scrollintoview, drag, wait, find, tab (except keep), dialog, set (viewport, device, media), auth (list, show, login), and close.
- Flags: `-i`, `-c`, `-d`, `-s`, `-u` and their long forms, `--annotate`, `--full`, `--new-tab`, `--button`, `--modifiers`, `--clear`, `--text`, `--url`, `--load`, `--by`, `--name`, `--exact`, `--label`, `--max-output`, and, for `auth`, only `--no-navigate`. Every other flag is refused, among them `--session`, `--cdp`, `--auto-connect`, `--profile`, `--state`, `--engine`, `--provider`, `--config`, and `wait --fn`. Text that starts with "-" goes after a "--" item.
- URLs with the schemes `javascript:`, `chrome:`, `chrome-untrusted:`, `chrome-extension:`, `devtools:`, `view-source:`, `blob:`, and `filesystem:` are refused. `file:` URLs work, except into the browser's own files ([Local files](#local-files)).
- `screenshot` takes only `--annotate`, `--full`, and an `@ref`; the extension picks the file. `auth` cannot `save` or `delete`, and cannot send a saved login to another URL with `--url`.
- After open, back, forward, reload, a tab change, and every interaction, the result ends with the page's state, in this order:
  1. `wait --load load --timeout 5000`, because a click on a link returns before the next page loads, and that page would read as empty. A page still loading after 5 s is read as it is, and on a loaded page the wait returns at once.
  2. The first 1,000 characters of `read`, headed by the page text's length and the `read` that returns all of it, such as `["read", "--max-output", "400000"]` for 386,869 characters, or plain `["read"]` up to the 20,000-character default. agent-browser ends text it cut with `[truncated: showing 1000 of 386869 chars. Use --max-output to adjust]`; only that note at the very end counts, so a page cannot fake its length. An empty page reads "Page text: none."
  3. `tab` and `snapshot -i`: the open tabs and the interactive elements with fresh refs, headed as links, buttons, and fields to act on, not the page's text.

  A model that sees only the elements can take them for the page: on a JSON URL, Chrome's viewer offers just a "Pretty-print" checkbox ([Verification](#verification)). Each agent-browser call takes about 50 ms on a loaded page, and the state makes five of them.

  Notes follow the text where `read` sees less than the page shows. Chrome's PDF viewer, which the snapshot lists as a frame named by 32 hexadecimal digits, gets a note that Keenable returns a public PDF's text and a screenshot shows the page in view. Any other frame, or text under 200 characters on a page other than `about:blank`, gets a note that text in frames and web components is only in `snapshot -c`; `read` and `get text` leave out both. An XML file, which Chrome shows as text without its tags under a banner, gets a note to fetch it with shell HTTP.
- A JavaScript dialog fails every read until it is answered. When one blocks the page state's `read`, the state shows `dialog status` and how to answer it, instead of the errors of the reads, which tell the model to retry commands it never ran.
- agent-browser's warnings, such as the one a click that opens a dialog prints, are part of the result, also for a command that succeeds; only the launch and relaunch notices are left out.
- Chrome saves a file it downloads instead of showing it in the downloads directory ([Storage](#storage)), after a click or an `open` alike, and the guard keeps the model from that directory. An action after which a file there is new or rewritten says which, and that the file's URL comes with shell HTTP and a link's URL from `get attr`; an open that fails with `net::ERR_ABORTED` without one says that this usually means a download.
- The tool description says that an element the snapshot gives no ref, such as a menu that opens on hover, takes a CSS selector instead.
- A date or time field shows as spinbuttons, and typing into one does not set it. The tool description says to fill any one of them with the whole value in the field's format, such as `["fill", "@e14", "19:30"]` or `["fill", "@e6", "2026-11-27"]`, which sets every part.
- Commands that read the page (snapshot, screenshot, get, is, read, console, errors, `diff snapshot`) are checked before they run and again after, and so is the page state that ends an action ([Local files](#local-files)).
- A screenshot result names the file and how to show it, `image(await tools.read({ path }))`; for a direct call the image is attached as well.

agent-browser enforces the rest:

- `AGENT_BROWSER_CONFIG` points at the extension's own empty config file. An explicit config replaces default discovery, so neither `~/.agent-browser/config.json` nor a repository's `agent-browser.json` applies.
- `AGENT_BROWSER_ACTION_POLICY` points at an allow-only policy (`ALLOWED_ACTIONS`). The policy matches agent-browser's action names, not the category names its security docs list: denying `eval` does not stop `eval 1+1`, denying `evaluate` does. The allowed names were collected by running each allowed command under a deny-all policy, which reports the action it denied.
- `AGENT_BROWSER_CONTENT_BOUNDARIES` wraps page text in nonce markers, and the tool description tells the model to treat that text as data. `AGENT_BROWSER_MAX_OUTPUT` caps page text at 20,000 characters. A command can pass a larger `--max-output` to get a longer page whole, which the tool description suggests for searching the page in the script: boomkat.com's homepage holds 61,000 characters of text, and its "Album Of The Week" section starts after the first 21,000.
- agent-browser and Chrome inherit only system variables such as `PATH`, `HOME`, the locale, and proxy settings. API keys and the `AGENT_BROWSER_*` variables in pi's environment stay behind, except `AGENT_BROWSER_EXECUTABLE_PATH` ([Platforms](#platforms)). npm and the Chrome download get the same system variables plus those of npm and the Node version managers (`npm_config_*`, `NODE_*`, `MISE_*`, and the like).

## Local files

`file:` URLs open local pages, such as a built site, except where they would show the browser's own files: the data directory and `~/.agent-browser`, which hold the cookies, the saved passwords, and the vault's key.

- `open`, `goto`, `navigate`, and `tab new` refuse a `file:` URL that points into those directories, also through a symlink: the path is resolved with `realpath` and compared with both directories as written and resolved. `realpath` also settles letter case on macOS's case-insensitive disks.
- A local page can still reach those files by a link or a redirect. So the tabs are checked before and after every read, the page state that ends every action included: a tab on one of those files is navigated to `about:blank` or closed before anything is read, and a read whose page changed onto one while it ran is withheld, the screenshot that call saved deleted. A read's output is page text, so only a path inside the screenshots directory is deleted, as written and with symlinks resolved; page text that writes "Screenshot saved to <path>" reaches no other file.
- A local page can also show any local file in an `iframe`, `frame`, `object`, or `embed`: on 2026-11-27, a test page whose iframe pointed at a file in the data directory showed that file's text in `snapshot` and in a screenshot (`read` and `get text` left it out). agent-browser cannot list frame URLs, so a local page with any of those elements (`get count`) is not read at all, and the model is told to serve the folder over http instead; Chrome does not let web pages embed local files.

agent-browser treats a bare path such as `/etc/hosts` as a web address, not a file, and its own `read` command refuses `file:` URLs.

## After a launch

Before the first command of a launch, the extension sets the viewport to 1280×800 and runs `stream disable`; a `/browser interact` window gets only `stream disable`, so the page follows the window's size:

- agent-browser's default headless viewport is 1280×577. At 1280×800 a screenshot costs DeepSeek V4.1 Flash about 580 input tokens, by its technical report's 14-pixel patches merged 3×3.
- Every agent-browser session starts a WebSocket server on localhost that streams frames and accepts mouse and keyboard input. Nothing in pi uses it.

## How pages see it

Headless Chrome names itself in its user agent, and Chrome driven over DevTools sets `navigator.webdriver`. On 2026-11-27, Chrome for Testing 158 as agent-browser launches it on macOS showed pages:

| Signal | Headless | Headed |
|---|---|---|
| `navigator.userAgent` | `HeadlessChrome/158.0.0.0` | `Chrome/158.0.0.0` |
| `navigator.webdriver` | `true` | `true` |
| `screen` | 800×600 | the display's size |
| Client-hint brands, WebGL renderer (the Mac's GPU), plugins, `outerHeight - innerHeight` | the same | the same |

Every launch, headless or the `/browser interact` window, passes Chrome two switches in `AGENT_BROWSER_ARGS`, one per line:

- `--user-agent` with the string headed Chrome sends: `Mozilla/5.0 (<platform>) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36`, with the platform of Chrome's reduced user agent, `Macintosh; Intel Mac OS X 10_15_7` on macOS and `X11; Linux x86_64` on Linux. `<major>` comes from `--version` of the Chrome agent-browser launches: `AGENT_BROWSER_EXECUTABLE_PATH`, else the Chrome for Testing in the `~/.agent-browser/browsers/chrome-*` directory whose name sorts last, as agent-browser picks it. `--version` runs once per Chrome binary, with the system variables only. A Chrome switch also reaches workers, which agent-browser's DevTools override, `AGENT_BROWSER_USER_AGENT`, leaves out. When the version cannot be read, Chrome keeps its own user agent, and `/browser status` says so.
- `--disable-blink-features=AutomationControlled`, which turns `navigator.webdriver` off.

agent-browser relaunches a running browser when these switches change, as after a Chrome update, and reports `relaunched browser` on stderr. The extension then sets the viewport and the stream up again, as after a launch.

The same day, each setup in a fresh profile:

| Setup | boomkat.com | scrapingcourse.com's Cloudflare challenge |
|---|---|---|
| Headless, Chrome's own user agent | "Just a moment..." | "Just a moment..." |
| Headless, headed user agent | passed | "Just a moment..." |
| Headless, headed user agent, `navigator.webdriver` off | passed | passed |
| Headed | passed | "Just a moment..." |
| Headed, `navigator.webdriver` off | passed | passed |

A window adds nothing these checks see, and on macOS no window stays out of the user's way:

- Chrome takes focus whenever it shows a window. A copy of Chrome for Testing marked `LSBackgroundOnly` never does, but its window stays on screen.
- macOS keeps at least 40 pixels of any window on screen.
- A minimized window, or one hidden through AppleScript, makes Chrome report the page hidden: `requestAnimationFrame` stops, lazy images stay unloaded, and `outerWidth` reads 0.

On Linux, agent-browser runs a headed Chrome on a private Xvfb display when no `DISPLAY` is set, but these checks do not need it.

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
| `…/pi-browser/downloads` | Files Chrome downloaded instead of showing them | deletes |
| `…/pi-browser/lease-<n>.json` | The lease, newest two generations | deletes |
| `…/pi-browser/agent-browser.json`, `policy.json` | Config and policy, rewritten when they differ | keeps |
| `~/.agent-browser/auth`, `~/.agent-browser/.encryption-key` | Passwords saved with `agent-browser auth save` | deletes |
| `~/.agent-browser/pi.*` | Daemon socket and session settings | deletes |
| `~/.agent-browser/browsers` | Chrome for Testing, about 380 MB | keeps |
| `$XDG_CACHE_HOME/pi-browser/` (default `~/.cache/pi-browser/`) | agent-browser from npm, and `checked-at` | keeps |

The data lives outside `~/.pi`, so deleting `~/.pi` to rebuild the configuration does not log the browser out. On macOS, Chrome for Testing writes crash reports to `~/Library/Application Support/Google/Chrome for Testing/Crashpad`, which `/browser clear` leaves alone.

## Commands for the user

- `/browser` or `/browser status`: whether the model may use it in this session, whether it runs, headless or in a window, its tabs, which session holds it, and the user agent it sends.
- `/browser enable [request]`: lets the model use it in this session, and sends any text after it to the model as a request ([Enabling it](#enabling-it)).
- `/browser disable`: stops the model from using it in this session. Chrome keeps running until `/browser close` or its idle timeout.
- `/browser interact [url]`: reopens the profile in a visible window, at the URL or, without one, at the page the browser is on, for what the model cannot do: a sign-in with SSO or 2FA, a CAPTCHA, a cookie wall. The URL is http(s) or `file:`, except into the browser's own files. When another session used the browser within the last 10 minutes, it asks before taking it over. Tool calls wait until `/browser close`, and the next one starts headless with what the user did kept in the profile; the tool description tells the model to ask for `/browser interact` when a page needs a person. With the window open, `/browser interact <url>` moves it to the URL. If the window cannot open, the browser is closed and freed again.
- `/browser close`: closes it, window included, and frees it for any session. Logins stay in the profile.
- `/browser clear`: after a confirmation, closes it and deletes what the Storage table marks.

Unknown subcommands and extra words get the usage line; completion lists the six subcommands with a description each.

A window is the user's: agent-browser's default idle timeout never closes a headed browser, and the extension sets none for one. agent-browser applies the idle timeout to a running browser, so every call made while the window is open, `/browser status` and `/browser close` included, carries the window's settings, or a headless one would bring the 30-minute timeout back.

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
- `/browser interact` needs a display: without `DISPLAY` or `WAYLAND_DISPLAY` it says so instead of opening a window. `AGENT_BROWSER_NO_XVFB=1` keeps agent-browser from opening a window on a virtual display nobody sees, which it otherwise does for a headed launch without `DISPLAY`.

When Chrome fails with either error, the tool result tells the model which of these fixes to pass on to the user.

## Verification

`tests/browser.test.ts` covers the call gate with `/browser enable` and `/browser disable`, the allowlist, local files and the tab checks, the guard, the lease decisions and two sessions racing for it, the tool flow against a simulated agent-browser, the page state with its text, the load wait, and its checks, the Chrome switches and the version their user agent follows, relaunches, the Linux launch hints, `/browser` and its window, and the install and update rules. It runs no pi session, model, or browser; `tests/pi-runtime.integration.test.ts` loads the extension into pi's real extension loader.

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

The switch was checked on 2026-11-27 with `coralbricks/deepseek-v4.1-flash-fast` at thinking `max`:

| Input | Result |
|---|---|
| Use the browser to open example.com and name its main heading, in a session where it is disabled | One call, refused; the model told the user to run `/browser enable` and fetched nothing another way |
| `/browser enable Open https://example.com and tell me its main heading.`, over RPC | The command enabled the browser and added its note, the request ran as the next turn, and its browser calls went through |
| `/browser enable` and the same request as two `pi -p` messages | The same: the model answered from the live page |
| `/browser disable`, then the top 3 Hacker News stories, in the session that enabled it | The browser was disabled again, and the model answered from Keenable |

`pi -p` stops once the messages it was given are handled, so a request after `/browser enable` in one `pi -p` message is cut off before its turn starts; give it as a second message.

A `deploy/deepseek-ai/deepseek-v4.1-flash-1017` session in another repository showed on 2026-11-27 how a small model can miss a page's text. It called `describeTool("browser")` without `await`, so it printed nothing, and guessed `--help`. It then opened `https://a.4cdn.org/g/catalog.json`, whose result listed only the JSON viewer's "Pretty-print" checkbox among the interactive elements, took that for the page, never called `read`, and fell back to curl, although `read` returns that JSON whole. Since then the note gives the call with `await`, an unknown command's error names it too, and every action's result starts with the page's text. The same day, `coralbricks/deepseek-v4.1-flash-fast` ran each prompt in a fresh `pi -p` session:

| Prompt | Result |
|---|---|
| Open 4chan's `/g/` catalog JSON and give the `/ptg/` thread's number, subject, and reply count | The open showed the first 1,000 of 386,869 characters and `["read", "--max-output", "400000"]`; the model read the page whole, searched it, and answered correctly in 12 s |
| Open the BitTorrent article on Wikipedia and give the date of the first release | The first 1,000 characters were the site's menus; the model read all 73,515 and answered 2 July 2001 in 18 s |
| Open example.com, follow its only link, and name the next page's heading | Before the load wait, the click's result read "Page text: none." because IANA's page had not loaded yet, and the model needed another `read`; with the wait, the result held the page, and the model answered from it in 6 s |
| Fill in and submit httpbin.org's order form | Correct both times. Before the date and time sentence in the tool description, the model spent five of its ten scripts on the time field's spinbuttons and took 30 s; after it, the model filled `19:30` in one step and took 15 s |

Three of the six runs began by printing the description with `text(await describeTool("browser"))`, and every run that needed more than the start of a page read it whole with `["read", "--max-output", "1000000"]`.

To look for more such failures, `coralbricks/deepseek-v4.1-flash-fast` got one task per page in a fresh `pi -p` session on 2026-11-27: 17 pages of a local site (text rendered a moment after load, a slow report, a confirm dialog, a link to a new tab, an iframe, infinite scroll, a cookie banner over a button, a custom drop-down, a hover menu, a list over three pages, a form that rejects an email, a CSV download, an RSS file, 60,000 characters of plain text, a web component, a PDF, and a "verify you are human" wall), and nine public pages (the JS prompt and delayed content of the-internet.herokuapp.com, quotes.toscrape.com's JavaScript page, books.toscrape.com's third page, Hacker News, BBC News, r/programming, agent-browser's GitHub releases, and an arXiv PDF). Every answer that could be checked was right, but on these pages the results misled the model or left it guessing, and each is fixed:

| Page | Before | After |
|---|---|---|
| A web component's text, and an iframe's | "Page text, all of it" held neither; for the web component the model fetched the HTML with curl and took a screenshot, 7 steps | A note points to `snapshot -c`: 2 steps each |
| A local PDF, and arXiv's | "Page text: none."; the model took a screenshot, or opened arXiv's abstract page | A note names the PDF viewer, Keenable, and a screenshot; for arXiv the model used Keenable |
| The confirm dialog | The click's warning was dropped, as were all warnings of commands that succeeded, and the page state held two errors saying to "retry `read`" and "retry `snapshot`" | The warning shows, and the state says once that a dialog is open and how to answer it |
| The CSV download | `open` failed with a bare `net::ERR_ABORTED`, a click on the link showed nothing, and Chrome had saved the file where the model cannot read it | The result names the file and says to fetch its URL with shell HTTP; the model took the link's URL with `get attr` and used curl |
| The RSS file | Text without tags; the model fetched the XML with curl, 4 steps | A note says to fetch XML with shell HTTP: 2 steps |
| The hover menu | Its label had no ref; `find text` failed twice, 10 steps | The description says an element without a ref takes a CSS selector: 5 steps |
| r/programming | reCAPTCHA; the model told the user to sign in "in the open browser tab", which a headless browser does not have | The enable note says the browser is headless and to ask for `/browser interact`, which the model did on the local wall |

Re-downloading a file showed that Chrome saves it again under the same name, so a download counts when a file is new or has changed. The other pages needed no change: late text, the slow report, the new tab, infinite scroll, the cookie banner, the drop-down, the list's pages, the form's error, the long text, the JS prompt, and the public pages.

Listed in codemode, the tool cost every request about 640 tokens: the first request of a session took about 6,360 tokens with the browser listed and 5,640 with it deferred, about 80 of the difference coming from the shorter web section of `APPEND_SYSTEM.md`.

Opening boomkat.com, which sits behind a Cloudflare challenge, stopped at "Verify you are human" until the browser sent headed Chrome's user agent ([How pages see it](#how-pages-see-it)); since then it opens in about 3 s.

A launch with the extension's environment confirmed that Chrome runs with `--headless=new` and `--user-data-dir` set to the profile. A later launch through the extension's own code, in a scratch profile, confirmed both switches from [How pages see it](#how-pages-see-it) on the Chrome process: httpbin.org received `Chrome/158.0.0.0` with the platform intact, and scrapingcourse.com's Cloudflare challenge passed. `/browser interact` ran the same way the same day, its window on the screen: without a URL it reopened the page the headless browser was on, with no idle timeout and `AGENT_BROWSER_NO_XVFB=1`; a tool call during it was refused; `/browser interact <url>` moved the window without a relaunch; `/browser status` and `/browser close` ran in the window's mode; and the next tool call started headless at 1280×800. Resized to 800×600, the window's screenshot measured 800×457 CSS pixels, so its page follows the window.

## Limits

- The profile keeps whatever the user signs in to, and a page that injects instructions could steer the model while those logins are active. Content boundaries help but are not a wall, and agent-browser's domain allowlist cannot be combined with a persistent profile. Keep the profile to development and test accounts. Page text the model reads also goes to the model provider and into pi's session files.
- Pages can still tell an automated browser by other means, such as DevTools side effects, behavior, or the network's reputation, so stricter bot checks than those in [How pages see it](#how-pages-see-it) may still stop it.
- While it runs, Chrome listens for DevTools on a random localhost port (`--remote-debugging-port=0`), as every CDP-driven browser does; local processes of the same user can connect to it.
