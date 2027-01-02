# pi-config

My personal pi agent config repo.
It keeps extensions/skills plus repo-managed pi config files (settings, keybindings, etc.) in version control and bootstraps them into `~/.pi/agent`.

## Prerequisites

- **Node.js** ≥ 22.19.0 (`node --version`), pi's own floor — via Homebrew, [mise](https://mise.jdx.dev/), or [fnm](https://github.com/Schniz/fnm#installation).
- **pi** — `npm install -g @earendil-works/pi-coding-agent`, then check `pi --version`.

## Setup
From this repo root:
```bash
npm install
npm run setup
```

`npm install` provides the dependencies used by the extensions and their tests. The reconciliation script itself still uses only Node.js built-ins.
## Footer veil

`extensions/footer-veil.ts` starts each session with the footer's model name and extension statuses hidden; `Ctrl+P` shows or hides them. Reloads and new, resumed, and forked sessions hide them again.

## Skill index

`extensions/skill-guide.ts` inserts when to use each loaded skill into the chat when pi starts and again on `/guide`. The index is TUI-only and never reaches the model. Configure it in `DEFAULT_SKILL_GUIDE_CONFIG` at the top of the file, then `/reload`.

## Codemode

`settings.json` sets `codemode.mode` to `only`, so the model reaches every tool, MCP server included, through codemode scripts. `mcp.json` exposes only the tools scripts call. Pi cuts a return over 40,000 characters in the middle and saves the full text to a temp file, which it names after the end. Models skipped that note, so `extensions/codemode-output-hint.ts` also names the file in the gap, with a hint to get the rest in one call; the "Codemode output" section of `APPEND_SYSTEM.md` tells the model the same.

The [`pi-codemode-guard`](https://github.com/tychenjiajun/pi-codemode-guard) package repairs common script mistakes before pi runs them: a missing `await`, TypeScript, a code fence around the script, or a line break inside a quoted string. DeepSeek V4.1 Flash rarely makes them; it is there for other models. It does not repair `${...}` in a backtick string, which the "Codemode scripts" section of `APPEND_SYSTEM.md` covers. The package registers pi's own codemode tool, so `settings.json` turns the built-in copy off (`-builtin:codemode`); otherwise pi warns at every start. Known bug ([reported](https://github.com/tychenjiajun/pi-codemode-guard/issues/1)): it also adds `await` to calls that a script collects in an array for a later `Promise.allSettled`, so one failing call ends that script.

`extensions/codemode-render.ts` changes how collapsed codemode rows look, never what the model sees. A script that opens with the `// @options:` and `// @goal:` lines `APPEND_SYSTEM.md` asks for shows only those lines; nested calls show their main argument, such as `✓ read src/a.ts · offset=1 · limit=80`, instead of argument JSON; and a failed script's `Script error:` leads the output preview. Pi's own codemode renderer still draws the row, so timers, costs, and the `Ctrl+O` expanded view stay pi's. Collapsed rows no longer highlight the whole script, so they cost less to draw than pi's built-in rows.

`extensions/codemode-goal.ts` adds one reminder to the session after a turn that sent a script without its `// @goal:` line, once per session branch. A model copies its own earlier scripts, so one that leaves the line out of its first script tends to leave it out for the whole session; in the measurements, every script after the reminder had the line. The spec and the measurements are in [`docs/codemode-goal.md`](docs/codemode-goal.md).

## Thinking level

`settings.json` sets `defaultThinkingLevel` to `max`, which pi lowers to the highest level the model supports. `--thinking` overrides it, and a resumed session keeps the level it was left at. In interactive sessions, `pi-model-sort` restores the level last used on each model, so a level you lower with `Shift+Tab` stays lowered for that model until you raise it again.

## Git editor

`settings.json` sets `shellCommandPrefix`, which pi runs before every `bash` call and `!` command. It exports `GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, and `GIT_MERGE_AUTOEDIT=no`, so git never opens an editor that would hang the call, even when a script runs git.

## Retry

`settings.json` sets `retry.enabled` to `false`, so Pi's built-in retry stays out of the way and [`@zeroclover/pi-retry`](https://github.com/ZeroClover/pi-extensions) is the only retrier. Pi's retry runs first and resets its budget before every pi-retry continuation, so leaving both on lets one failing request spend up to 44 attempts. pi-retry reads its own configuration from `pi-retry.json` in the agent directory, which this repository does not manage.

## Fireworks Nexus

DeepSeek V4.1 Flash 1214 Flex (`accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex`) is reached through pi's built-in `fireworks` provider, which reads `FIREWORKS_API_KEY` from the environment. No `models.json` entry is needed because pi's built-in catalog already carries the model's 1M context, 384K output, vision input, thinking levels, and Flex pricing — see [`docs/fireworks.md`](docs/fireworks.md). `extensions/fireworks-allowlist.ts` narrows the built-in `fireworks` provider to that model plus Kimi K3.2 Flash Flex while its cached input is free (through January 31, 2027), so no other Fireworks model is offered.

## Compaction

Compaction is handled by [`@foliox/transparent-compact-pi`](https://github.com/felixwoolford/transparent-compact-pi), a package extension listed in `settings.json`. It handles `/compact` and automatic compaction without a setting or a model call: user messages and the model's replies stay as they were written, each tool call shrinks to one line, and thinking and most tool output are left out. Very long messages are cut, and the oldest parts are trimmed once the summary passes a size limit that depends on the context window. It replaced pi-vcc because it kept far more of a long session at the same cost ([measurements](docs/compact-by-window.md#why-transparent-compact)). Pi keeps the most recent `compaction.keepRecentTokens` (20,000, in `settings.json`) as they were.

When the model needs something that was left out, it asks `context_lookup`, where a subagent on the current model searches the session file, so a lookup does cost a model call. `/compact-settings` saves global changes to `~/.pi/agent/settings.json`, which `npm run setup` replaces; put a setting that should last under `transparentCompact` in this repo's `settings.json`.

`extensions/compact-by-window.ts` sets when automatic compaction runs from the size of the model's context window, so no model needs a setting of its own. Once a task is finished, pi compacts a context over 70% of the window, and over 200,000 tokens in any window. While a task runs, pi waits until the window is nearly full. Small windows also get a smaller reserve and tail, because pi's fixed numbers leave a 32k local model no room to work. The limits by window size and the measurements are in [`docs/compact-by-window.md`](docs/compact-by-window.md).

## Meter

`extensions/meter.ts` appends one line to every tool result the model sees, such as `[pi meter: context 48.2K of 1M (5%) · session cost $0.41 · this run 14 turns, 6m12s]`. It reports numbers without instructions, like the status footer of Freehand (arXiv 2612.02442). The line is fixed when the result is recorded, so it never invalidates the prompt cache. Add `provider/id` to `METER_DISABLED_MODELS` at the top of the file to turn it off for a model, then `/reload`.

## Code search

`extensions/code-search.ts` adds the `code_search` tool, a ranked search through [probe](https://github.com/probelabs/probe) that needs no index. It downloads its binary on first use, keeps it current with a daily check, and never writes into a repository. Routing is in the "Code search" section of `APPEND_SYSTEM.md`; the spec is [`docs/code-search.md`](docs/code-search.md).

## Browser

pi's browser is headless Chromium, driven by [Playwright](https://playwright.dev) scripts the model writes and run by Microsoft's [Playwright MCP](https://github.com/microsoft/playwright-mcp). This repo only configures it: `settings.json` lists the package, `mcp.json` starts it as the server `browser`, and `playwright-mcp.json` holds its settings. The page stays open between scripts, still signed in, and closes after ten idle minutes and with pi, even when pi is killed. `pi update --all` or `pi update --extensions` updates it like any other package. When the matching Chromium is missing, as at the first browser call, the model downloads it (131 MB), and the old one is deleted. Esc does not stop a script that has started; `/mcp reconnect browser` does. The web section of `APPEND_SYSTEM.md` says when to use it instead of Keenable or Context7. The spec, with the settings, the limits, and the tests that led to this setup, is [`docs/browser.md`](docs/browser.md).

## Startup API key notice

`extensions/api-keys.ts` checks five variables at startup — `FIREWORKS_API_KEY`, `CORALBRICKS_API_KEY`, `ROUTERPLUS_API_KEY`, `DEPLOY_API_KEY`, and `KEENABLE_API_KEY` — and, if any is missing, adds one short note to the chat naming them and prompting you to export them and restart pi (with a note that `KEENABLE_API_KEY` is optional). It runs only on initial TUI startup (`reason === "startup"`), never on new, resumed, forked, or reloaded sessions or in print, JSON, or RPC modes, and appends nothing when all five are set. The list is fixed by design: `opendesign` is left out, and `opencode-free` needs no key. Like `/guide`, it is a custom entry, so the model never sees it, and stored notes stay accurate in past sessions when resumed.

## Keenable

`extensions/keenable.ts` registers [Keenable](https://keenable.ai)'s MCP server as `keenable`, so codemode scripts call `tools.mcp__keenable__search_web_pages` and `tools.mcp__keenable__fetch_page_content`. With `KEENABLE_API_KEY` set, it sends the key; without it, Keenable's free public tier answers, rate-limited per IP address with an hourly cap. A missing `KEENABLE_API_KEY` is mentioned only by the [Startup API key notice](#startup-api-key-notice) at startup, never after a rate-limited call. An extension registers it because pi fails an `mcp.json` server whose header names an unset variable. The spec is [`docs/keenable.md`](docs/keenable.md).

## OpenCode Free

`extensions/opencode-free.ts` registers a separate `opencode-free` provider for OpenCode Zen's zero-cost models. It impersonates the OpenCode CLI's free-tier request shape (Bun's TLS cipher list, the `<env>` block, OpenCode's official `read` tool, and CLI identity headers) and authenticates with `Bearer public`, so it needs no OpenCode key and leaves `opencode-go` and `OPENCODE_API_KEY` alone. The models come from pi-ai's built-in OpenCode catalog. The spec is [`docs/opencode-free.md`](docs/opencode-free.md).

## OpenRouter stealth

`extensions/openrouter-stealth.ts` narrows pi's built-in `openrouter` provider to OpenRouter's stealth models (`stealth/*`), so `/model`, `--list-models`, and `--model` offer nothing else from OpenRouter, and nothing at all while no stealth model is live. Free models are left out, the `openrouter/free` router included, because many answer `429` and OpenRouter publishes no signal that tells which. The list follows the OpenRouter catalog that pi refreshes and saves itself (pi.dev's newest, narrowed to the models the key may use), so stealth models appear and disappear without a pi release; the extension sends no requests and holds no model list. Authentication stays the built-in provider's, such as `OPENROUTER_API_KEY`. The spec is [`docs/openrouter-stealth.md`](docs/openrouter-stealth.md).

## HBM companion

In Java projects that map Hibernate entities with `.hbm.xml` files, the entity class shows none of its table mapping, relationships, fetching, cascades, filters, or ordering. After a turn whose `read`, `grep`, or `bash` call named such an entity's file under `src/main/java`, `extensions/hbm-companion.ts` adds one message to the session naming its companion mapping under `src/main/resources`, found in the class's package directory or the nearest parent package. It names each mapping once per session branch. The spec and the measurements behind it are in [`docs/hbm-companion.md`](docs/hbm-companion.md).








## What `npm run setup` does

`npm run setup` runs `bootstrap.mjs`, which:

1. **Clears** each repo-managed path under `~/.pi/agent/` (skills, keybindings.json) before re-creating it — stale symlinks and files are cleaned out first.

2. **Symlinks** directories and files into `~/.pi/agent`:
   - `skills/`
   - `keybindings.json`

3. **Installs** the repository-owned `APPEND_SYSTEM.md` as `~/.pi/agent/APPEND_SYSTEM.md`.

4. **Symlinks** the repo's extension files into `~/.pi/agent/extensions/`, and removes any symlink there whose name no longer matches a file in `extensions/`, wherever it points. Regular files this repo does not declare — such as the model-order state `pi-model-sort` writes — are left in place.

5. **Installs** JSON config files (full replacement, written atomically). If a source file is later removed from the repo, re-running setup copies the target to `<target>.bak` and then removes it:
   - `settings.json` → `~/.pi/agent/settings.json`
   - `mcp.json` → `~/.pi/agent/mcp.json`
   - `models.json` → `~/.pi/agent/models.json`
   - `playwright-mcp.json` → `~/.pi/agent/playwright-mcp.json`

Paths this repository does not declare are never touched. Leftovers from removed packages, renamed configuration, or earlier bootstrap versions otherwise stay on disk after setup; `/update-config` removes [what this repo dropped](#re-run--update). Or delete `~/.pi`, rerun setup, and reload Pi for a large configuration change (`AGENTS.md` rule 4).

## Repo layout

- `bootstrap.mjs` — the reconciler
- `AGENTS.md` — agent-facing rules for this repository, loaded automatically by pi sessions started in it
- `APPEND_SYSTEM.md` — repository-owned system prompt overlay, copied into `~/.pi/agent/` by reconciliation
- `extensions/` — local pi extensions, symlinked into `~/.pi/agent/extensions/` one file each:
  - `skill-guide.ts` — `/guide`, the chat index of when to use each skill (config in `DEFAULT_SKILL_GUIDE_CONFIG`)
  - `footer-veil.ts` — `Ctrl+P` veil for the footer's model name and extension statuses
  - `buku.ts` — loads `skills/buku` only when the `buku` command is on `PATH`; `-skills/buku` in `settings.json` keeps pi from loading it on its own
  - `codemode-output-hint.ts` — names the saved full text where pi cut a long codemode return ([Codemode](#codemode))
  - `codemode-render.ts` — collapsed codemode rows show the script's `// @options:` and `// @goal:` lines and short nested-call arguments ([Codemode](#codemode))
  - `codemode-goal.ts` — reminds the model once per session branch to open codemode scripts with `// @goal:` ([Codemode](#codemode))
  - `compact-by-window.ts` — sets pi's compaction limits from the context window size ([Compaction](#compaction))
  - `disable-opencode-zen.ts` — drops OpenCode Zen from the built-in `opencode` provider and allowlists `opencode-go` to `deepseek-v4.1-flash` plus models with `free` in the id, following the Go catalog pi saves
  - `opencode-free.ts` — registers a separate `opencode-free` provider for OpenCode Zen's zero-cost models, impersonating the OpenCode CLI's free-tier fingerprint with `Bearer public` ([OpenCode Free](#opencode-free))
  - `openrouter-stealth.ts` — narrows the built-in `openrouter` provider to stealth models, following the OpenRouter catalog pi saves ([OpenRouter stealth](#openrouter-stealth))
  - `fireworks-allowlist.ts` — narrows the built-in `fireworks` provider to `deepseek-v4p1-flash-1214-flex` and, through January 31, 2027, `kimi-k3p2-flash-flex`, following the Fireworks catalog pi saves
  - `code-search.ts` — the `code_search` tool via probe ([Code search](#code-search))
  - `api-keys.ts` — lists unset API keys at initial TUI startup ([Startup API key notice](#startup-api-key-notice))
  - `keenable.ts` — registers the `keenable` MCP server, with `KEENABLE_API_KEY` when it is set ([Keenable](#keenable))
  - `hbm-companion.ts` — names an entity's companion `.hbm.xml` after a turn that read its Java class ([HBM companion](#hbm-companion))
  - `update-config.ts` — `/update-config`, and the startup notice that this checkout is out of date ([Re-run / update](#re-run--update))
- `skills/` — pi skills loaded from this checkout
- `settings.json` — pi settings and the installed package list; also the repo's record of every setting
- `keybindings.json` — unbinds the built-in commands on `Ctrl+P` so `footer-veil` can own it
- `mcp.json` — MCP servers (see [Codemode](#codemode))
- `playwright-mcp.json` — settings of the `browser` server ([Browser](#browser))
- `models.json` — the custom providers: `opendesign` ([docs](docs/opendesign.md)), `deploy` ([docs](docs/deploy.md)), `coralbricks` ([docs](docs/coralbricks.md)), and `routerplus` ([docs](docs/routerplus.md))
- `docs/` — specs: the four provider runbooks above, [`opencode-free`](docs/opencode-free.md), [`openrouter-stealth`](docs/openrouter-stealth.md), [`code-search`](docs/code-search.md), [`browser`](docs/browser.md), [`keenable`](docs/keenable.md), [`hbm-companion`](docs/hbm-companion.md), [`codemode-goal`](docs/codemode-goal.md), [`compact-by-window`](docs/compact-by-window.md)
- `tests/` — Vitest suites for the extensions and reconciliation, run with `npm test`

The bootstrap script is plain Node.js; the pi extensions in `extensions/` are TypeScript.

## Re-run / update

Re-run `npm run setup` any time you change files in this repo or set up a new machine. Reconciliation is offline — no network access is required.

`bootstrap.mjs` resolves the repo from the script location, so it works even if you invoke it outside the repo root.

To get the latest commit from inside pi, run `/update-config` (`extensions/update-config.ts`). It waits for a running response to finish, fast-forwards the checkout to `origin/main`, reconciles, removes what this repo has dropped, and reloads pi. If local edits or commits are in the way, git refuses, your files stay as they are, and the chat shows git's reason. Run it in other open pi sessions too: with nothing left to pull, it still reconciles and reloads.

What it removes comes from comparing `~/.pi/agent/` with this repo: installed packages that `settings.json` does not list, including any you added with `pi install`; dead links into this checkout; and JSON files that git shows were once at the root of this repo. The chat lists the removals, and the model never sees that list. Everything else stays, such as logins and sessions.

Pi needs no restart afterwards, except to drop a tool that was removed from `defaultTools`, which its reload keeps active. Installed packages update separately, with `pi update --extensions`.

Nothing updates on its own, so you can test local changes undisturbed. When pi starts in the TUI, it asks `origin` for its latest commit, without fetching it, and warns in the chat if the checkout lacks it. The model never sees the warning, and no session stores it.

## Note

All JSON config files (`settings.json`, `mcp.json`, and `models.json`) are **fully replaced** on every `npm run setup`. Any local pi settings not tracked in this repo will be overwritten.

If a JSON source file is removed from the repo, re-running setup backs the target up to `<target>.bak` and deletes it. `*.bak` files are gitignored.