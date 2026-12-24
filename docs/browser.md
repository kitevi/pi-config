# Browser (`extensions/browser.ts`)

pi's browser is headless Chromium, driven by [Playwright](https://playwright.dev) scripts that the model writes. `extensions/browser.ts` registers the tool `browser`: each call runs one script in a process and a browser of its own, returns what the script prints, and leaves nothing running. This page is the spec and the record of the test behind it; the web section of `APPEND_SYSTEM.md` tells the model when to use the browser.

Facts below were checked on 2026-12-24 with pi 1.11.0, Playwright 1.66.1, and its Chromium 161.0.8219.4 (build 1260) on Arch Linux x64. Playwright also supports macOS and Windows, but this extension was not tested there.

## Files

| Path | Role |
|---|---|
| `extensions/browser.ts` | Registers `browser` and starts one runner per call |
| `lib/browser-runner.cjs` | The process behind a call: waits for its turn, starts Chromium, runs the script, and says what it printed or why it failed |
| `tests/browser.test.ts` | Tests with a stand-in for Playwright, and cleanup tests with real Chromium, which are skipped where no browser call has downloaded it yet |

## What the model gets

- `tools.browser({ script, timeout })` in codemode scripts. `script` is the body of an async function in which `page`, `context`, `browser`, `devices`, and `require` are ready, so the model writes plain Playwright code. The answer is what the script prints and what it returns.
- `timeout` is in seconds, 60 by default and 600 at most. The time starts when Chromium is open, so neither a download nor the wait for a free browser counts. A single action, such as a click, may take 10 seconds, and loading a page 30.
- When a script fails, the answer has what it printed so far, the error, the line of the script, the page's URL, and the first 4,000 characters of the page's accessibility tree. The model can then correct the script without looking at the page again.
- Every call starts with an empty browser, without cookies or sign-ins. A script can save a sign-in with `context.storageState({ path })`, and a later one opens it with `browser.newContext({ storageState: path })`.
- `require` loads Node's modules and the packages of the project pi runs in. `playwright` and `@playwright/test` give pi's own Playwright, without the test runner.

## Install and updates

- pi installs `playwright-core` like every package in `settings.json`. Only the user updates it, with `pi update --all` or `pi update --extensions`; pi's notice at start names the packages that have a newer version. The extension never looks for updates.
- Every Playwright release belongs to one Chromium build. `playwright-core` knows which, but does not contain it. When a browser call finds that build missing, the runner has Playwright's installer download it (138 MB) and delete the old one. That happens at the first call, and at the first call after an update that brings a new build.
- When Esc or a killed pi ends such a call, the download goes on, and the next call uses it. When the terminal closes, the download stops, and the next call starts it again.
- Chromium has a folder of its own because Playwright's installer deletes the builds it takes for unused. In `~/.cache/ms-playwright`, those could belong to the user's own projects.
- `npm run setup` downloads nothing.

## On disk

| Path | What | How long |
|---|---|---|
| `~/.pi/agent/npm/node_modules/playwright-core` | Playwright, 14 MB | Until it leaves `settings.json` and `/update-config` uninstalls it |
| `~/.cache/pi-playwright` | Chromium, and the FFmpeg it records videos with, 297 MB | Until a new build replaces it. It can be deleted at any time; the next browser call downloads it again |
| `playwright_chromiumdev_profile-*` and `playwright-artifacts-*` in the temp folder | Chromium's profile and downloads | Until the script ends. A script that had to be killed leaves about 150 KB, and a call that had to download Chromium leaves four empty folders |
| `playwright-download-*` in the temp folder | The download of Chromium | Until it is unpacked. One that stopped because the terminal closed stays |
| Wherever a script saves something, such as `/tmp/shot.png` | Screenshots, PDFs, downloaded files | Until somebody deletes it |

With an empty home folder, browser calls wrote nothing else into it.

## Nothing outlives a script

There is no daemon, no lock file, and no list of open browsers. Every link in this table is one that the operating system cuts when a process dies:

| What ends | What follows |
|---|---|
| The script, with or without an error | The runner exits and takes Chromium with it |
| The script's time | The runner says so and exits. A script stuck in an endless loop is killed five seconds later |
| The user presses Esc | pi stops the runner, by force after two seconds if the script is stuck in an endless loop |
| pi quits, crashes, or is killed, or its terminal closes | The runner sees its stdin end and exits. A second thread checks every second that pi is there, for a script stuck in an endless loop |
| The runner crashes or is killed | Chromium sees its debugging pipe close and quits |

- After each of these, Chromium was gone within 60 ms. Only a script stuck in an endless loop takes longer, as the table says: after Esc, it was 2.1 seconds.
- At most two browsers are open at once, across all pi sessions. A runner holds port 27311 or 27312 on 127.0.0.1 while it lives, and the port is free again however the runner ends. A third runner waits for up to a minute and then goes ahead, because one browser too many is better than none.
- A script takes about 280 MB of memory while it runs, 110 MB of it for the runner. Nothing runs between scripts. Opening and closing Chromium takes 0.3 seconds, and 0.45 seconds of CPU time.
- Chromium runs in its own sandbox. Where the system does not allow that, it runs without, which is Playwright's default.

## Why Playwright scripts

Until 2026-12-24, pi's browser was [Lightpanda](https://lightpanda.io), through its MCP server. This test compared it with five ways to drive Chromium. DeepSeek Flash V4.1, at thinking `max`, worked on 14 tasks on local test pages: finding data, filling in forms, uploading a file, using a data grid, a calendar, and a text editor, and correcting pages by their look. Each setup had 60 runs, spread evenly over `opencode-go`, `opendesign`, `deeprelay`, and `deploy`:

| Setup | Passed | Median turns | Input tokens | Total time | When pi is killed |
|---|---|---|---|---|---|
| Lightpanda | 58 | 14 | 27.1M | 138 min | Nothing is left |
| Playwright MCP | 60 | 10 | 9.1M | 61 min | Nothing is left |
| Chrome DevTools MCP | 59 | 12 | 11.6M | 62 min | Nothing is left |
| `playwright-cli` | 59 | 10 | 11.6M | 66 min | Chromium stays open |
| Playwright scripts the model runs with `bash` | 57 | 7 | 6.8M | 57 min | They run on for more than a minute |
| This tool | 60 | 7 | 7.1M | 57 min | Nothing is left |

- Five more tasks needed two signed-in users, a failing API, a PDF, a download, and a visitor's language and place. Lightpanda, Playwright MCP, and this tool passed all 20 runs each, in a median of 12, 8, and 4 turns.
- Lightpanda draws no images, colors, or fonts. In all 20 of its runs that depended on a page's look, DeepSeek searched for Chrome or built a workaround. In 6 runs it installed Playwright and Chromium itself.
- With six pi sessions at once, memory peaked at 46 MB for Lightpanda, 438 MB for this tool with two browsers, and 1,561 MB for Playwright MCP with six.
- `agent-browser` 0.45.1 was only tried without a model. Its daemon and Chrome stay open for an hour by default, and none of its commands closes a Chrome whose daemon was killed.
- The tasks were written for this test and most ran once per provider, so one or two failed runs more or less mean little. The tool in the test was an earlier, longer version, which also showed the page when a script printed nothing.

## Limits

- There is no window, so the user cannot take over a page that needs a person, such as a sign-in with 2FA or a CAPTCHA. The model is told to say so.
- Some sites refuse headless Chromium: Brave Search, X profiles, npm, and Reddit did. Of 38 public pages, Keenable alone read 30, and 34 with Chromium for the ones it could not read. With Lightpanda it was also 34.
- A bare Linux server may lack libraries that Chromium needs. On Debian and Ubuntu, `npx playwright-core install-deps chromium` installs them. Not tested.
- In a container without an init process, ended Chromium processes may stay in the process list; `docker run --init` adds one. Not tested.

## Verification

`npm test` covers the download of a missing Chromium, the time limit, the answers, and the limit of two browsers. With real Chromium, it covers the cleanup after a script, after Esc, and after the runner or pi is killed, for Esc and pi also with an endless loop. Checked by hand on 2026-12-24:

- In interactive pi with DeepSeek Flash V4.1, a browser call read a local page. Esc closed Chromium within 56 ms, and pi stayed open. Closing the terminal during a script closed Chromium within 55 ms and ended pi within 156 ms.
- With `pi -p`, DeepSeek placed an order in a local shop, and found, corrected, and checked a bug on a local page.
- After `pi update npm:playwright-core` from 1.65.2 to 1.66.1, build 1260 replaced build 1255.
- Chromium came from a local server at 12 MB/s: a script with a limit of 3 seconds got its answer after 14. After Esc and after `kill -9` of pi, the download finished and the next call used it. After the terminal closed, the next call downloaded it again.
