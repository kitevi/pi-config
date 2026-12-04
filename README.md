# pi-config

My personal pi agent config repo.
It keeps prompts/extensions/skills/reminders plus repo-managed pi config files (settings, keybindings, etc.) in version control and bootstraps them into `~/.pi/agent`.

## Prerequisites

- **Node.js** ≥ 24 (`node --version`), the floor of [`pi-fabric`](https://github.com/fabric-runtime/pi-fabric); pi's own is 22.19.0 — via Homebrew, [mise](https://mise.jdx.dev/), or [fnm](https://github.com/Schniz/fnm#installation).
- **pi** — `npm install -g @earendil-works/pi-coding-agent`, then check `pi --version`.

## Setup
From this repo root:
```bash
npm install
npm run setup
```

`npm install` provides the dependencies used by the extensions and their tests. The reconciliation script itself still uses only Node.js built-ins.
## Footer veil

`extensions/footer-veil.ts` starts each session with model information and provider usage veiled; `Ctrl+P` shows or hides them. Reloads and new, resumed, and forked sessions restore the veiled state.

## Skill index

`extensions/skill-guide.ts` inserts when to use each loaded skill into the chat when pi starts and again on `/guide`. The index is TUI-only and never reaches the model. Configure it in `DEFAULT_SKILL_GUIDE_CONFIG` at the top of the file, then `/reload`.

## Desktop notifications

`git:github.com/kitevi/pi-nudge` sends a native desktop notification when pi settles while its terminal is unfocused. Transient settles are debounced by 10 s, and unknown focus is treated as focused, so headless sessions stay silent.

## Pi Fabric

`settings.json` declares `npm:pi-fabric` and disables pi's built-in MCP, codemode, and tool-search extensions, so the model reaches every tool through one tool, `fabric_exec`: pi's core tools as `pi.*` and MCP servers as `mcp.<server>.<tool>`. `fabric.json` is Pi Fabric's configuration: subagents, the mesh, prewalk, Jev, and the UI are off, and a program's return is capped at 30,000 characters, with the full text saved to a temp file that the truncation notice names. `mcporter.json` declares the MCP servers that Fabric reaches through [mcporter](https://github.com/openclaw/mcporter) (`keenable`, `context7`, and the `browser`) and installs to `~/.mcporter/mcporter.json`. In each project it runs in, Fabric writes `.pi/fabric/`, which holds an MCP catalog cache.

## Compaction

Pi Fabric's deterministic engine does the compaction: it writes the summary without a model call, quotes the user's earlier messages verbatim, and ends it with a pointer to `memory.recall` and `memory.expand`, which `fabric_exec` programs call to search the raw history for details the summary dropped. `fabric.json` sets no compaction threshold, so every model compacts at pi's own threshold, `contextWindow - reserveTokens` (16,384 by default, set through `compaction.reserveTokens` or `compaction.modelOverrides` in pi's settings). Pi keeps the most recent `compaction.keepRecentTokens` (20,000, in `settings.json`) as they were.

## Meter

`extensions/meter.ts` appends one line to every tool result the model sees, such as `[pi meter: context 48.2K of 1M (5%) · session cost $0.41 · this run 14 turns, 6m12s]`. It reports numbers without instructions, like the status footer of Freehand (arXiv 2612.02442). The line is fixed when the result is recorded, so it never invalidates the prompt cache. Add `provider/id` to `METER_DISABLED_MODELS` at the top of the file to turn it off for a model, then `/reload`.

## Code search

`skills/codebase-search` answers questions about a repository's code from a code graph built by [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp), once the user starts it with `/skill:codebase-search <question>`. It downloads its binary on first use, keeps it current with a daily check, and never writes into a repository; the spec is [`docs/codebase-search.md`](docs/codebase-search.md). Every other search of code uses grep, find, and read.

## Browser

pi's browser is [Lightpanda](https://lightpanda.io), through Lightpanda's own MCP server, which `mcporter.json` declares as `browser` and `extensions/lightpanda.ts` keeps installed and current. `fabric_exec` programs call its tools as `mcp.browser.goto({ url })`, `mcp.browser.markdown({})`, and so on; `tools.list({ provider: "mcp", namespace: "browser" })` lists them. The web section of `APPEND_SYSTEM.md` says when to use it instead of Keenable or Context7. The spec is [`docs/browser.md`](docs/browser.md).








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
   - `fabric.json` → `~/.pi/agent/fabric.json`
   - `models.json` → `~/.pi/agent/models.json`
   - `mcporter.json` → `~/.mcporter/mcporter.json`

Paths this repository does not declare are never touched. Leftovers from removed packages, renamed configuration, or earlier bootstrap versions otherwise stay on disk after setup; delete `~/.pi`, rerun setup, and reload Pi for a large configuration change (`AGENTS.md` rule 4).

## Repo layout

- `bootstrap.mjs` — the reconciler
- `AGENTS.md` — agent-facing rules for this repository, loaded automatically by pi sessions started in it
- `APPEND_SYSTEM.md` — repository-owned system prompt overlay, copied into `~/.pi/agent/` by reconciliation
- `prompts/` — prompt templates that become `/` commands, such as `/context-revalidation`
- `extensions/` — local pi extensions, symlinked into `~/.pi/agent/extensions/` one file each:
  - `skill-guide.ts` — `/guide`, the chat index of when to use each skill (config in `DEFAULT_SKILL_GUIDE_CONFIG`)
  - `footer-veil.ts` — `Ctrl+P` veil for model info and provider usage
  - `git-editor-guard.ts` — stops git from spawning an interactive editor inside agent `bash` calls
  - `disable-opencode-zen.ts` — drops OpenCode Zen from the built-in `opencode` provider
  - `max-reasoning.ts` — raises thinking to the model's highest level on select/start (`EXCLUDED_FAMILIES` opts out)
  - `lightpanda.ts` — keeps Lightpanda installed and current ([Browser](#browser))
- `skills/` — pi skills; `codebase-search/` holds the graph-search skill and its `scripts/cbm` wrapper
- `reminders/` — global reminders for `pi-system-reminders`; `hbm-companion.ts` points to the companion `.hbm.xml` when a Hibernate-mapped Java entity is read
- `settings.json` — pi settings and the installed package list; also the repo's record of every setting
- `keybindings.json` — unbinds the built-in commands on `Ctrl+P` so `footer-veil` can own it
- `fabric.json` — Pi Fabric's configuration (see [Pi Fabric](#pi-fabric) and [Compaction](#compaction))
- `mcporter.json` — the MCP servers, installed to `~/.mcporter/mcporter.json` (see [Pi Fabric](#pi-fabric))
- `models.json` — the custom providers: `opendesign` ([docs](docs/opendesign.md)), `deploy` ([docs](docs/deploy.md)), `deeprelay` ([docs](docs/deeprelay.md)), and `coralbricks` ([docs](docs/coralbricks.md))
- `docs/` — specs: the four provider runbooks above, [`codebase-search`](docs/codebase-search.md), and [`browser`](docs/browser.md)
- `tests/` — Vitest suites for the extensions and reconciliation, run with `npm test`

The bootstrap script is plain Node.js; the pi extensions in `extensions/` are TypeScript.

## Re-run / update

Re-run `npm run setup` any time you change files in this repo or set up a new machine. Reconciliation is offline — no network access is required.

`bootstrap.mjs` resolves the repo from the script location, so it works even if you invoke it outside the repo root.

## Note

All JSON config files (`settings.json`, `fabric.json`, `models.json`, and `mcporter.json`) are **fully replaced** on every `npm run setup`. Any local pi settings not tracked in this repo will be overwritten.

If a JSON source file is removed from the repo, re-running setup backs the target up to `<target>.bak` and deletes it. `*.bak` files are gitignored.