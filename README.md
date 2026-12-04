# pi-config

My personal pi agent config repo.
It keeps prompts/extensions/skills/reminders plus repo-managed pi config files (settings, keybindings, etc.) in version control and bootstraps them into `~/.pi/agent`.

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

`extensions/footer-veil.ts` starts each session with model information and provider usage veiled; `Ctrl+P` shows or hides them. Reloads and new, resumed, and forked sessions restore the veiled state.

## Skill index

`extensions/skill-guide.ts` inserts when to use each loaded skill into the chat when pi starts and again on `/guide`. The index is TUI-only and never reaches the model. Configure it in `DEFAULT_SKILL_GUIDE_CONFIG` at the top of the file, then `/reload`.

## Desktop notifications

`git:github.com/kitevi/pi-nudge` sends a native desktop notification when pi settles while its terminal is unfocused. Transient settles are debounced by 10 s, and unknown focus is treated as focused, so headless sessions stay silent.

## Codemode

`settings.json` sets `codemode.mode` to `only`, so the model reaches every tool, MCP server included, through codemode scripts. `mcp.json` exposes only the tools scripts call, and `extensions/codemode-output-cap.ts` caps the return at 30,000 characters; the "Codemode output" section of `APPEND_SYSTEM.md` describes what the model sees when a return is longer.

## Compaction

`extensions/compaction.ts` has the model that `compaction.json` names (`provider` and `model`) write the compaction summary, through pi's own summarizer, and falls back to the session model when that model is unknown, unauthenticated or fails, saying why in a chat entry that is TUI-only and never reaches the model. Every summary it writes also carries a source anchor, the user's own messages quoted verbatim, and the `session_recall` tool (callable through codemode) searches the raw history for details the summary dropped. It also compacts once the agent settles with 100K tokens in context, unless the run was aborted or ended in a provider error. Pi keeps the most recent `compaction.keepRecentTokens` (20,000, in `settings.json`) as they were. The spec is [`docs/compaction.md`](docs/compaction.md).

## Meter

`extensions/meter.ts` appends one line to every tool result the model sees, such as `[pi meter: context 48.2K of 1M (5%) · session cost $0.41 · this run 14 turns, 6m12s]`. It reports numbers without instructions, like the status footer of Freehand (arXiv 2612.02442). The line is fixed when the result is recorded, so it never invalidates the prompt cache. Add `provider/id` to `METER_DISABLED_MODELS` at the top of the file to turn it off for a model, then `/reload`.

## Code search

`extensions/code-search.ts` adds the `code_search` tool, a ranked search through [probe](https://github.com/probelabs/probe) that needs no index. `skills/codebase-search` answers the same questions from a code graph built by [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp), once the user starts it with `/skill:codebase-search <question>`. Both download their binary on first use, keep it current with a daily check, and never write into a repository. The web of routing between them is in the "Code search" section of `APPEND_SYSTEM.md`; the specs are [`docs/code-search.md`](docs/code-search.md) and [`docs/codebase-search.md`](docs/codebase-search.md).

## Browser

pi's browser is [Lightpanda](https://lightpanda.io), through Lightpanda's own MCP server, which `extensions/lightpanda.ts` registers as `browser` and keeps installed and current. Codemode scripts call its tools as `tools.mcp__browser__goto({ url })`, `tools.mcp__browser__markdown({})`, and so on; `describeNamespace("mcp__browser")` lists them. The web section of `APPEND_SYSTEM.md` says when to use it instead of Keenable or Context7. The spec is [`docs/browser.md`](docs/browser.md).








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
   - `mcp.json` → `~/.pi/agent/mcp.json`
   - `models.json` → `~/.pi/agent/models.json`
   - `compaction.json` → `~/.pi/agent/compaction.json`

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
  - `codemode-output-cap.ts` — caps the codemode return at 30,000 characters and spills the rest to a temp file
  - `disable-opencode-zen.ts` — drops OpenCode Zen from the built-in `opencode` provider
  - `compaction.ts` — writes compaction summaries with the model in `compaction.json`, adds a bounded source anchor plus the `session_recall` tool, and compacts once the agent settles at ≥ 100K tokens (`SETTLE_COMPACT_TOKENS`) ([Compaction](#compaction))
  - `max-reasoning.ts` — raises thinking to the model's highest level on select/start (`EXCLUDED_FAMILIES` opts out)
  - `code-search.ts` — the `code_search` tool via probe ([Code search](#code-search))
  - `lightpanda.ts` — keeps Lightpanda current and registers the `browser` MCP server ([Browser](#browser))
- `skills/` — pi skills; `codebase-search/` holds the graph-search skill and its `scripts/cbm` wrapper
- `reminders/` — global reminders for `pi-system-reminders`; `hbm-companion.ts` points to the companion `.hbm.xml` when a Hibernate-mapped Java entity is read
- `settings.json` — pi settings and the installed package list; also the repo's record of every setting
- `keybindings.json` — unbinds the built-in commands on `Ctrl+P` so `footer-veil` can own it
- `mcp.json` — MCP servers (see [Codemode](#codemode))
- `models.json` — the custom providers: `opendesign` ([docs](docs/opendesign.md)), `deploy` ([docs](docs/deploy.md)), `deeprelay` ([docs](docs/deeprelay.md)), and `coralbricks` ([docs](docs/coralbricks.md))
- `compaction.json` — the summary model for `compaction.ts`: `provider` and `model`
- `docs/` — specs: the four provider runbooks above, [`code-search`](docs/code-search.md), [`codebase-search`](docs/codebase-search.md), [`browser`](docs/browser.md), and [`compaction`](docs/compaction.md)
- `tests/` — Vitest suites for the extensions and reconciliation, run with `npm test`

The bootstrap script is plain Node.js; the pi extensions in `extensions/` are TypeScript.

## Re-run / update

Re-run `npm run setup` any time you change files in this repo or set up a new machine. Reconciliation is offline — no network access is required.

`bootstrap.mjs` resolves the repo from the script location, so it works even if you invoke it outside the repo root.

## Note

All JSON config files (`settings.json`, `mcp.json`, `models.json`, and `compaction.json`) are **fully replaced** on every `npm run setup`. Any local pi settings not tracked in this repo will be overwritten.

If a JSON source file is removed from the repo, re-running setup backs the target up to `<target>.bak` and deletes it. `*.bak` files are gitignored.