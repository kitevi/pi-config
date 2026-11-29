# pi-config

My personal pi agent config repo.
It keeps prompts/extensions/skills/reminders plus repo-managed pi config files (settings, keybindings, etc.) in version control and bootstraps them into `~/.pi/agent`.

## Prerequisites

- **Node.js** ≥ 22.19.0 — see [Installing Node.js](#installing-nodejs)
- **pi** — see [Installing pi](#installing-pi)


### Installing Node.js

**macOS** (Homebrew):
```bash
brew install node
```

Or install via [`mise`](https://mise.jdx.dev/) or [fnm](https://github.com/Schniz/fnm#installation) if you want a version manager for Node.

**Linux** — install via your package manager (`apt`, `dnf`, etc.), [`mise`](https://mise.jdx.dev/), or [fnm](https://github.com/Schniz/fnm#installation).

Verify:
```bash
node --version   # should be ≥ 22.19.0
```

### Installing pi

Install pi globally with npm:
```bash
npm install -g @earendil-works/pi-coding-agent
```

Verify:
```bash
pi --version
```

## Setup
From this repo root:
```bash
npm install
npm run setup
```

`npm install` provides the dependencies used by the extensions and their tests. The reconciliation script itself still uses only Node.js built-ins.

## Footer veil

`extensions/footer-veil.ts` starts each session with model information and provider usage
veiled. Press `Ctrl+P` to show or hide them; context statistics are never veiled. Provider usage covers both the
footer status slots and the below-editor widget lines. No per-provider
commands are used; the veil filters at render time, so provider updates stay
hidden until you reveal them with `Ctrl+P`. Reloads and new/resumed/forked sessions restore the
initially veiled state.

## Skill index

`extensions/skill-guide.ts` inserts when to use each loaded skill into the chat when pi starts: a TUI-only entry that never reaches the model, because pi keeps custom entries out of LLM context and this one stores no text, only renders it. Each row pairs a skill's name, the one pi's autocomplete matches after `/`, with a short clause that completes "use it when"; a dim footer names `/skill:<name>` and `/guide`. Where every row fits on one line, names and clauses form two columns; a narrower terminal gets each name on its own line with its clause indented below, and the layout follows terminal resizes. It stays in the transcript through prompts, scrollback, and resumed sessions, and `/guide` inserts it again. Skills that finish loading after startup appear without another command, because the entry renders from pi's live command list.

Configure it in `extensions/skill-guide.ts` (`DEFAULT_SKILL_GUIDE_CONFIG`, then `/reload`):

- `title` — heading text (`"Skills · when to use each"` by default).
- `showOnStartup` — whether the index is inserted when pi starts.
- `maxSummaryLength` — maximum summary length before shortening (30 characters by default).
- `summaryOverrides` — when to use each skill, keyed by skill name: a clause that completes "use it when", lowercase and with no final period. A skill without one shows the first sentence of its own description.
- `hiddenSkills` — skills hidden by exact name or `"prefix*"` glob (`[]` by default).
- `pinnedSkills` — skills always shown, even under a glob (`[]` by default).

## Desktop notifications

`git:github.com/kitevi/pi-nudge` sends a native desktop notification when Pi's terminal surface is unfocused at the final `agent_settled` lifecycle event (`Pi is waiting for you`). The waiting notification is debounced by 10s: if a new agent run starts within the window (auto-retry, compaction retry, queued follow-up), the settle was transient, so nothing is sent. Unknown focus is treated conservatively as focused, so unsupported or headless sessions stay silent.

Focus detection uses CSI mode 1004 reports where the terminal supports them, with X11's active window or the frontmost macOS application as best-effort fallbacks.


## Codemode

`settings.json` sets `codemode.mode` to `only` and enables `codemode`, `grep`, `find`, and `ls` beside the default `read`, `bash`, `edit`, and `write` tools. The model reaches those tools through one codemode script. Pi's `tool-search` extension stays disabled. In `mcp.json`, Context7 and Keenable expose only the tools scripts call, and `extensions/lightpanda.ts` registers `browser`, exposing Lightpanda's tools to scripts except four ([Browser](#browser)). `extensions/codemode-output-cap.ts` keeps the model-facing codemode return to 30,000 characters; a script whose `// @options:` line sets a larger `max_output_tokens` raises the cap to that budget, at Pi's 4 characters per token. A longer return is written once to a private temp file, or Pi's existing spill is reused, and the visible text keeps the start and the end with that path and the omitted `slice(start, end)` in the omission hole, inside the budget. The range is left out when image annotations between the texts would shift the file's offsets. `npm:@sting8k/pi-vcc` replaces Pi's summarizer with an algorithmic one (`pi-vcc-config.json`). `extensions/settle-compact.ts` compacts once the agent settles with context use at or above 90% of the model window, so compaction lands between tasks; Pi's own threshold (`contextWindow - compaction.reserveTokens`) stays as the mid-run safety net.


## Code search

`extensions/code-search.ts` adds the `code_search` tool, which codemode scripts call as `tools.code_search({ query, path?, maxTokens? })`. It runs [probe](https://github.com/probelabs/probe), which pairs ripgrep with tree-sitter: there is no index, and each answer quotes whole functions, classes, and blocks with line numbers, best match first. A query without spaces, such as an identifier, matches literally; several words match by word stem and rank by relevance. On first use the extension downloads probe's release for the platform (Linux, macOS, or Windows), verifies its SHA-256, and keeps it in `~/.cache/probe/bin`; it checks for a newer release at most once a day, so reconciliation stays offline. probe runs from the home directory, so a repository's `.probe/settings.json`, which could start language servers, never applies. `APPEND_SYSTEM.md` makes `code_search` the first tool call of every code search and leaves literal text such as comments and configuration values to grep; a code-search tool that the repository's instructions name replaces it for the whole session. The spec is [`docs/code-search.md`](docs/code-search.md).

`skills/codebase-search` answers the same questions from a code graph built by [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp): exact callers and callees, call paths, architecture, and change impact. It runs only when you start it with `/skill:codebase-search <question>`; the rest of the session then searches code through the graph. Its wrapper, `skills/codebase-search/scripts/cbm`, is POSIX sh: on first use it downloads the release for the platform (Linux, macOS, or Windows Git Bash), checks for a newer one at most once a day, verifies each download's SHA-256, and keeps binaries in `~/.cache/codebase-memory-mcp/bin`. Indexes stay in cbm's cache: nothing is written into the repository or the working directory, and the wrapper refuses index calls that would write there (`--persistence`, or a repository that already holds a `.codebase-memory/` artifact). The spec is [`docs/codebase-search.md`](docs/codebase-search.md).

## Browser

pi's browser is [Lightpanda](https://lightpanda.io), through Lightpanda's own MCP server, which `extensions/lightpanda.ts` registers as `browser`. Codemode scripts call its tools as `tools.mcp__browser__goto({ url })`, `tools.mcp__browser__markdown({})`, `tools.mcp__browser__click({ selector })`, and so on; Lightpanda writes their descriptions, and `describeNamespace("mcp__browser")` lists them. Lightpanda runs pages' JavaScript, so the model can open single-page apps, sign in, fill in forms, and follow links; its screenshots are wireframes, boxes and text where the layout puts them, without images, colors, or fonts. `extensions/lightpanda.ts` keeps it installed: when a session starts, it registers `browser` right away if the binary is already on disk, then checks GitHub at most once a day in the background, downloads a newer build for the platform (macOS or Linux, x64 or arm64, about 90 MB), verifies its SHA-256 digest, and renames it over `~/.cache/pi-lightpanda/lightpanda`; reconciliation stays offline. On a first install it registers `browser` as soon as the download lands, so the server connects in that session without an `ENOENT` startup failure; later updates take effect in the next session. Each session runs its own Lightpanda with telemetry off, using 20 MB idle and up to about 185 MB on heavy pages, and pi stops it with the session; nothing persists between sessions. The tools `search`, `classify`, `acceptCookies`, and `login` are hidden: the first runs Keenable's search with fewer options, and the others need a third-party model's API key. The web section of `APPEND_SYSTEM.md` keeps Keenable and Context7 for search, reading, and documentation, and uses the browser to act on pages and for pages Keenable could not read. Pages behind Cloudflare challenges or needing WebGL do not load, and `file:` URLs are refused. The spec is [`docs/browser.md`](docs/browser.md).

## What `npm run setup` does

`npm run setup` runs `bootstrap.mjs`, which:

1. **Clears** each repo-managed path under `~/.pi/agent/` (prompts, skills, reminders, keybindings.json) before re-creating it — stale symlinks and files are cleaned out first.

2. **Symlinks** directories and files into `~/.pi/agent`:
   - `prompts/`
   - `skills/`
   - `reminders/`
   - `keybindings.json`

3. **Installs** the repository-owned `APPEND_SYSTEM.md` as `~/.pi/agent/APPEND_SYSTEM.md`.

4. **Symlinks** the repo's extension files into `~/.pi/agent/extensions/`, and removes any symlink there whose name no longer matches a file in `extensions/`, wherever it points. Regular files this repo does not declare — such as the model-order state `pi-model-sort` writes — are left in place.

5. **Installs** JSON config files (full replacement, written atomically). If a source file is later removed from the repo, re-running setup copies the target to `<target>.bak` and then removes it:
   - `settings.json` → `~/.pi/agent/settings.json`
   - `coralbricks.json` → `~/.pi/agent/extensions/coralbricks.json`
   - `mcp.json` → `~/.pi/agent/mcp.json`
   - `models.json` → `~/.pi/agent/models.json`
   - `pi-vcc-config.json` → `~/.pi/agent/pi-vcc-config.json`

Paths this repository does not declare are never touched, except symlinks inside `~/.pi/agent/extensions/`: setup removes any whose name no longer matches a file in `extensions/`, wherever it points. Leftovers from removed packages, renamed configuration, or earlier bootstrap versions otherwise stay on disk after setup. Delete `~/.pi`, rerun setup, and reload Pi for a large configuration change (`AGENTS.md` rule 4).

## Repo layout

- `bootstrap.mjs` — setup/link script
- `AGENTS.md` — agent-facing rules for this repository, loaded automatically by pi sessions started in this repository
- `prompts/` — prompt files
- `extensions/` — pi extensions
  - `extensions/skill-guide.ts` — chat index of when to use each skill, inserted with `/guide` (settings live in `DEFAULT_SKILL_GUIDE_CONFIG` at the top of the file)
  - `extensions/footer-veil.ts` — `Ctrl+P` footer veil for model info and provider usage widgets
  - `extensions/git-editor-guard.ts` — stops git from spawning an interactive editor inside agent `bash` calls
  - `extensions/codemode-output-cap.ts` — caps the model-facing codemode return at 30,000 characters (a script's larger `max_output_tokens` raises it) and spills the complete return to one temp file, with the path and the omitted range in the omission hole
  - `extensions/disable-opencode-zen.ts` — replaces the built-in `opencode` provider's models with an empty list, so `/model` and `pi --list-models` drop OpenCode Zen while `opencode-go` keeps `OPENCODE_API_KEY`
  - `extensions/settle-compact.ts` — compacts once the agent settles with context use at or above 90% (`SETTLE_COMPACT_PERCENT`); skips aborted runs and runs with queued messages
  - `extensions/max-reasoning.ts` — raises the thinking level to any reasoning model’s highest supported level on model select/start (the runtime clamps “max” to the model’s top; `EXCLUDED_FAMILIES` opts models out)
  - `extensions/code-search.ts` — the `code_search` tool: ranked code search through probe, downloaded on first use (see [Code search](#code-search))
  - `extensions/lightpanda.ts` — keeps Lightpanda installed and current and registers it as the `browser` MCP server (see [Browser](#browser))
- `skills/` — pi skills
  - `skills/codebase-search/` — structural code search through codebase-memory-mcp, started with `/skill:codebase-search`; `scripts/cbm` installs, updates, and runs it
- `reminders/` — global reminder definitions for `pi-system-reminders`; `hbm-companion.ts` points to the companion `.hbm.xml` mapping when a Hibernate-mapped Java entity is read
- `APPEND_SYSTEM.md` — repository-owned system prompt overlay rules installed into `~/.pi/agent/` during reconciliation
- `settings.json` — repo-managed pi settings, including installed packages/extensions
- `keybindings.json` — repo-managed keybinding overrides; unbinds the built-in commands that use `Ctrl+P` so `footer-veil` can own `Ctrl+P`
- `mcp.json` — Pi MCP server configuration installed into `~/.pi/agent/mcp.json` (see [Codemode](#codemode))
- `coralbricks.json` — `pi-coralbricks-provider` settings installed into `~/.pi/agent/extensions/coralbricks.json`; turns cache-optimized pricing (`X-Coral-Pricing: cache-optimized`) on by default, so `ctrl+alt+c` toggles are reset by the next `npm run setup`
- `models.json` — `opendesign` provider (`amr-link`): Chat Completions against `https://amr-link.open-design.ai/v1`, keyed by `$OPENDESIGN_API_KEY`, exposing the DeepSeek V4.1 Flash 1017 checkpoint as `deepseek-v4.1-flash` (see [`docs/opendesign.md`](docs/opendesign.md)); and the `deploy` provider: Chat Completions against `https://api-cdn.deploy.com/api/v1`, keyed by `$DEPLOY_API_KEY`, exposing `deepseek-ai/deepseek-v4.1-flash-1017` (see [`docs/deploy.md`](docs/deploy.md)); and the `deeprelay` provider: Chat Completions against `https://api.deeprelay.ai/v1`, keyed by `$DEEPRELAY_API_KEY`, exposing `deeprelay/glm-5.4` (see [`docs/deeprelay.md`](docs/deeprelay.md))
- `pi-vcc-config.json` — pi-vcc compaction settings installed into `~/.pi/agent/pi-vcc-config.json`; pi-vcc writes every compaction summary
- `docs/` — provider runbooks and skill specs
  - `docs/opendesign.md` — how to add or change an `opendesign` model: field mapping, the `context_budget` trap, reasoning compat, and the missing-provider diagnosis
  - `docs/deploy.md` — how to add or change a `deploy` model: the measured context boundary, the silently ignored `developer` role, and unvalidated `reasoning_effort`
  - `docs/deeprelay.md` — how to add or change a `deeprelay` model: catalog field mapping, effort headers, and why `off` is hidden
  - `docs/code-search.md` — spec for the `code_search` tool: routing and its measurements, the probe call, install and update rules, platforms, and tests
  - `docs/codebase-search.md` — spec for the `codebase-search` skill: routing, the `cbm` wrapper's install and update rules, platforms, storage, and tests
  - `docs/browser.md` — spec for pi's browser: the registered `browser` server and its hidden tools, install and update rules, the process, limits, and live checks
- `tests/` — Vitest suites for extensions and reconciliation behavior, run with `npm test`

The bootstrap script is plain Node.js; the pi extensions in `extensions/` are TypeScript.
Reminder files tracked in `reminders/` become global reminders via `~/.pi/agent/reminders`; project-specific reminders for some other repo should still live in that repo's `.pi/reminders/` directory.

## Re-run / update

Re-run `npm run setup` any time you change files in this repo or set up a new machine. Reconciliation is offline — no network access is required.

`bootstrap.mjs` resolves the repo from the script location, so it works even if you invoke it outside the repo root.

## Note

All JSON config files (`settings.json`, `coralbricks.json`, `mcp.json`, `models.json`, and `pi-vcc-config.json`) are **fully replaced** on every `npm run setup`. Any local pi settings not tracked in this repo will be overwritten.

If a JSON source file is removed from the repo, re-running setup backs the target up to `<target>.bak` and deletes it. `*.bak` files are gitignored.