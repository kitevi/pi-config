# pi-config

Declares the desired state of `~/.pi/agent/` for the pi coding agent; `npm run setup` reconciles it idempotently. Pi loads this file for any session started in this repo.

## Commands

| Task | Command |
|------|---------|
| Install dependencies (first time) | `npm install` |
| Update dependencies to their latest releases (`npm install` keeps installed versions) | `npm update` |
| Reconcile `~/.pi/agent/` | `npm run setup` |
| All tests | `npm test` |
| One test file | `npx vitest run tests/<name>.test.ts` |

## Rules

1. Never edit anything under `~/.pi/` to change pi configuration; edit the repo-owned source file that controls it — a missing pi setting goes into this repo's `settings.json`, never into `~/.pi/agent/settings.json`. Reconciliation rewrites the copied files (`APPEND_SYSTEM.md` and the JSON overlays), so direct edits to them are silently lost. The symlinked paths point into this repo, so an edit through them changes the repo's own file, and reconciliation deletes anything put in place of a link.
2. Never treat `~/.pi/agent/npm/` as configuration. Packages are declared in `settings.json` (`npm:` package ids); keep sources unpinned — no npm versions, git tags, or commits.
3. `deviceId` (installation identity) and the changelog markers `lastChangelogVersion` and `extensionChangelogVersions` are runtime state, not configuration. Reconciliation preserves them; never commit them.
4. `bootstrap.mjs` reconciles only declared paths, so leftovers from removed packages, renamed config, or older bootstrap versions survive setup by design; never add deletion logic for undeclared paths. The one existing exception is `~/.pi/agent/extensions/`: setup removes any symlink there whose name no longer matches a file in `extensions/`. Other removal belongs to `/update-config` (`extensions/update-config.ts`), which compares what is installed with this repo; keep no record of what was installed. For a large change, delete `~/.pi`, rerun setup, and reload Pi.
5. The model-facing code-search guidance — the "Code search" section of `APPEND_SYSTEM.md`, and the `code_search` tool and parameter descriptions in `extensions/code-search.ts` — is tuned and validated empirically: Opus 5.5 tested it in isolated pi runs with DeepSeek Flash V4.1 across several repositories. Treat it as frozen. Do not reword, restructure, trim, or extend it while making an unrelated change; change it only when the user explicitly asks, and make that the change's whole scope.

## Tooling design

Guide and mold model behavior instead of blocking and fighting model RL and post-training:

- Do not build `tool_call` guards, shell parsers, path blocklists, or strict subcommand allowlists to force the model onto a tool. A coding agent has full shell access, so command filters are never a security boundary; they only create false blocks on normal project work and dead-ends that fight the model's post-trained instincts.
- Make the intended tool the path of least resistance through prompt routing (`APPEND_SYSTEM.md`), tool descriptions, and self-sufficient tool outputs (such as returning the page text preview, fresh element refs, saved file paths, and recovery hints directly in the result).
- Reserve mechanical checks for true runtime invariants — such as stopping git from hanging on an interactive terminal editor (`shellCommandPrefix` in `settings.json`).

## Sources and runtime targets

| Repo path | Installed as |
|-----------|--------------|
| `settings.json` | overlay at `~/.pi/agent/settings.json` |
| `APPEND_SYSTEM.md` | managed copy at `~/.pi/agent/APPEND_SYSTEM.md` |
| `mcp.json`, `models.json`, `playwright-mcp.json` | overlay at `~/.pi/agent/` |
| `extensions/*.ts`, `skills/`, `keybindings.json` | symlinked into `~/.pi/agent/` |
| `bootstrap.mjs` | the reconciler that performs setup |

## Behavior that affects how you work

- `settings.json` sets `codemode.mode` to `only`; MCP servers are reachable only from codemode scripts.
- The `pi-codemode-guard` package (`settings.json`) registers pi's codemode tool and repairs common script mistakes before a script runs. `-builtin:codemode` does not turn codemode off: it drops the built-in copy that the package replaces. Keep the two together, because with only `-builtin:codemode` pi ignores `codemode.mode` and declares every tool directly.
- `extensions/codemode-output-hint.ts` names the saved full text where pi cut a long codemode return. The "Codemode output" section of `APPEND_SYSTEM.md` states pi's default cap, and `tests/codemode-output-hint.test.ts` fails when pi's differs.
- `extensions/codemode-goal.ts` adds one reminder after a turn that sent a codemode script without its `// @goal:` line, once per session branch — see `docs/codemode-goal.md`.
- `coralbricks` models (`models.json`) send `X-Coral-Pricing: cache-optimized` as a provider header and record that plan's prices, with a cache-write rate equal to input plus write because the gateway reports every uncached prompt token as `cache_write_tokens` — see `docs/coralbricks.md`.
- `opendesign` (`models.json`) declares only `kimi-k3.2-flash` (not the `-eco` variant or the other gateway models) and records the gateway `context_budget`/`output_budget`, never a catalog `context_limit` - see `docs/opendesign.md`.
- `deploy` models (`models.json`) need `compat.supportsDeveloperRole: false` because the gateway silently ignores `developer` messages while reasoning, and they record the measured `prompt + completion` limit as `contextWindow` — see `docs/deploy.md`.
- `routerplus` (`models.json`) declares only `deepseek-v4.1-flash-1214`, the one model a RouterPlus Pass covers. Pass requests run on RouterPlus's own deployment, so the entry records the context window measured there, not the catalog's, which describes other providers. Its `maxTokens` is a cap chosen to cut off a reasoning loop, far below what the deployment accepts; its `cost` is the rate the Pass meters at, so pi's session cost is what a session takes from the monthly allowance, not money billed — see `docs/routerplus.md`.
- The `@foliox/transparent-compact-pi` package extension handles `/compact` and automatic compaction without a setting or a model call; pi keeps the last `compaction.keepRecentTokens` (`settings.json`) as they were. Its own settings go under `transparentCompact` in `settings.json`, because `/compact-settings` saves global ones to the installed copy, which reconciliation overwrites.
- `extensions/compact-by-window.ts` sets pi's compaction limits from the context window, never per model: pi compacts above 70% of the window or 200,000 tokens once a task is finished, and only near a full window while one runs; small windows get a smaller reserve and tail. pi has no such setting, so the extension wraps `SettingsManager.getCompactionSettings` for the session — see `docs/compact-by-window.md`.
- `settings.json` sets `retry.enabled` to `false` so the `@zeroclover/pi-retry` package extension retries alone: pi's built-in retry runs first and resets its budget before every pi-retry continuation, so leaving it on multiplies the attempts behind each continuation.
- `settings.json` starts sessions on DeepSeek V4.1 Flash 1214 Flex through pi's built-in `fireworks` provider, authenticated by `FIREWORKS_API_KEY`; pi's catalog already carries the model's limits, vision input, thinking levels, and free cached input, so `models.json` does not declare it — see `docs/fireworks.md`.
- `extensions/fireworks-allowlist.ts` narrows the built-in `fireworks` provider to `accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex` and, through 2027-01-31 UTC, `accounts/fireworks/routers/kimi-k3p2-flash-flex`, following the Fireworks catalog pi saves when it is newer than pi's built-in one.
- `extensions/meter.ts` appends a `[pi meter: …]` line (context use, session cost, this run's turns and time) to every tool result the model sees; `METER_DISABLED_MODELS` turns it off per model.
- `extensions/hbm-companion.ts` adds one message after a turn whose `read`, `grep`, or `bash` call named the file of a Java entity that has a companion `.hbm.xml` mapping, naming that mapping once per session branch — see `docs/hbm-companion.md`.
- `extensions/code-search.ts` adds the `code_search` tool; it runs probe without an index and downloads it on first use, never during reconciliation — see `docs/code-search.md`.
- `extensions/buku.ts` loads `skills/buku` only when the `buku` command is on `PATH`, checked at every session start and reload. `-skills/buku` in `settings.json` does not turn the skill off; it keeps pi from loading it on machines without Buku, so leave it in.
- The browser is Playwright MCP (`npm:@playwright/mcp` in `settings.json`), the server `browser` in `mcp.json` with its settings in `playwright-mcp.json`: headless Chromium that stays open between the scripts the model writes, one per pi session. This repo has no browser code, so keep it to settings; an extension that starts the server only on first use was tried and dropped. Only the user updates it, with `pi update`: do not add an update check. When the matching Chromium is missing, the model installs it with the command in `APPEND_SYSTEM.md`, never reconciliation. The web section of `APPEND_SYSTEM.md` tells the model when to use the browser instead of Keenable — see `docs/browser.md`.
- `extensions/keenable.ts` registers Keenable's MCP server as `keenable` and sends `X-API-Key` only when `KEENABLE_API_KEY` is set: pi fails an `mcp.json` server whose header names an unset variable, and Keenable answers keyless calls on a public tier rate-limited per IP address. `mcp.json` must not declare `keenable`, since a file entry takes precedence over the registration — see `docs/keenable.md`.
- `extensions/api-keys.ts` appends a TUI-only custom entry on initial TUI startup (`session_start` with `reason === "startup"` and `ctx.mode === "tui"`) listing any unset variables among `FIREWORKS_API_KEY`, `CORALBRICKS_API_KEY`, `ROUTERPLUS_API_KEY`, `DEPLOY_API_KEY`, and `KEENABLE_API_KEY`, with a reminder that `KEENABLE_API_KEY` is optional when it is missing, and appends nothing when all are set. The list is fixed rather than read from `models.json` (`opendesign` intentionally excluded; `opencode-free` needs no key), custom entries never reach the model, and the renderer is always registered so resumed sessions draw prior entries.
- `extensions/opencode-free.ts` registers a separate `opencode-free` provider for OpenCode Zen's zero-cost models with the OpenCode CLI fingerprint (Bun's TLS cipher list, `<env>` block, official `read` tool, identity headers) and `Bearer public`, leaving `opencode-go` for paid usage. Keep its wire shape in sync with upstream OpenCode (TLS cipher list/order, identity headers, `<env>`, official `read` declaration, auth, request payloads); local behavior fixes stay outside it — see `docs/opencode-free.md`.
- `extensions/openrouter-stealth.ts` re-registers the built-in `openrouter` provider with only stealth (`stealth/*`) models by filtering the OpenRouter catalog pi saves on each refresh, so it keeps no model list and sends no requests; pi shows no `openrouter` models while no stealth model is live. Free models stay out, `openrouter/free` included, because nothing OpenRouter publishes tells which are rate-limited — see `docs/openrouter-stealth.md`.
- `extensions/update-config.ts` adds `/update-config`, which fast-forwards this checkout to `origin/main`, reconciles, removes what this repo has dropped, and reloads pi. It uninstalls every package `settings.json` does not list, and deletes, at the top of `~/.pi/agent/`, dead links into this checkout and JSON files that git shows were once at the root of this repo; the user sees the list in the chat, the model never does. When pi starts in the TUI, it only asks `origin` for the latest commit and warns the user in the chat, never the model; keep that check read-only, so it cannot disturb a session that tests local changes.

## External references

| Need | File |
|------|------|
| Prerequisites, setup details, extension behavior | `README.md` |
| Domain terminology | `CONTEXT.md` |

## Making a change

1. Edit the repo-owned source file for the change.
2. Run `npm run setup` to reconcile `~/.pi/agent/`.
3. Run `npm test` and report the result. Stop with changes uncommitted unless the user explicitly authorizes a commit for those changes.
