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

1. Never edit anything under `~/.pi/` or `~/.mcporter/mcporter.json` to change configuration; edit the repo-owned source file that controls it — a missing pi setting goes into this repo's `settings.json`, a Pi Fabric setting into `fabric.json`, an MCP server into `mcporter.json`, never into the installed copies. Reconciliation rewrites the copied files (`APPEND_SYSTEM.md` and the JSON overlays), so direct edits to them are silently lost. The symlinked paths point into this repo, so an edit through them changes the repo's own file, and reconciliation deletes anything put in place of a link.
2. Never treat `~/.pi/agent/npm/`, or the `.pi/fabric/` directory Pi Fabric writes into a project (its MCP catalog cache), as configuration. Packages are declared in `settings.json` (`npm:` package ids); keep sources unpinned — no npm versions, git tags, or commits.
3. `deviceId` (installation identity) and the changelog markers `lastChangelogVersion` and `extensionChangelogVersions` are runtime state, not configuration. Reconciliation preserves them; never commit them.
4. `bootstrap.mjs` reconciles only declared paths, so leftovers from removed packages, renamed config, or older bootstrap versions survive setup by design; never add deletion logic for undeclared paths. The one existing exception is `~/.pi/agent/extensions/`: setup removes any symlink there whose name no longer matches a file in `extensions/`. For a large change, delete `~/.pi`, rerun setup, and reload Pi.
5. The model-facing code-search guidance in `skills/codebase-search/SKILL.md` is tuned and validated empirically: Opus 5.5 tested it in isolated pi runs with DeepSeek Flash V4.1 across several repositories. Treat it as frozen. Do not reword, restructure, trim, or extend it while making an unrelated change; change it only when the user explicitly asks, and make that the change's whole scope.

## Tooling design

Guide and mold model behavior instead of blocking and fighting model RL and post-training:

- Do not build `tool_call` guards, shell parsers, path blocklists, or strict subcommand allowlists to force the model onto a tool. A coding agent has full shell access, so command filters are never a security boundary; they only create false blocks on normal project work and dead-ends that fight the model's post-trained instincts.
- Make the intended tool the path of least resistance through prompt routing (`APPEND_SYSTEM.md`), tool descriptions, and self-sufficient tool outputs (such as returning the page text preview, fresh element refs, saved file paths, and recovery hints directly in the result).
- Reserve mechanical checks for true runtime invariants — such as stopping git from hanging on an interactive terminal editor (`extensions/git-editor-guard.ts`).

## Sources and runtime targets

| Repo path | Installed as |
|-----------|--------------|
| `settings.json` | overlay at `~/.pi/agent/settings.json` |
| `APPEND_SYSTEM.md` | managed copy at `~/.pi/agent/APPEND_SYSTEM.md` |
| `fabric.json`, `models.json` | overlay at `~/.pi/agent/` |
| `mcporter.json` | overlay at `~/.mcporter/mcporter.json` |
| `extensions/*.ts`, `prompts/`, `skills/`, `reminders/`, `keybindings.json` | symlinked into `~/.pi/agent/` |
| `bootstrap.mjs` | the reconciler that performs setup |

## Behavior that affects how you work

- `settings.json` declares `npm:pi-fabric` and disables Pi's built-in `mcp`, `codemode`, and `tool-search` extensions, so the model's only tool is `fabric_exec` (Pi Fabric's full-code mode; it needs Node ≥ 24): Pi's core tools are `pi.*` inside it and MCP servers `mcp.<server>.<tool>`.
- `fabric.json` is Pi Fabric's configuration. It turns subagents, the mesh, prewalk, Jev, and the UI off, blocks MCP servers registered at runtime, and caps a program's return at `executor.maxOutputChars` (30,000; the truncation notice names the temp file that holds the full text).
- `mcporter.json` declares the MCP servers that Fabric reaches through mcporter (`keenable`, `context7`, and the `browser` Lightpanda runs as); its empty `imports` keeps mcporter from importing the servers of Claude Code, Cursor, and other tools.
- `coralbricks` models (`models.json`) send `X-Coral-Pricing: cache-optimized` as a provider header and record that plan's prices, with a cache-write rate equal to input plus write because the gateway reports every uncached prompt token as `cache_write_tokens` — see `docs/coralbricks.md`.
- `opendesign` models (`models.json`) record the gateway's `context_budget` and `output_budget`, never a catalog's `context_limit` — see `docs/opendesign.md`.
- `deploy` models (`models.json`) need `compat.supportsDeveloperRole: false` because the gateway silently ignores `developer` messages while reasoning, and they record the measured `prompt + completion` limit as `contextWindow` — see `docs/deploy.md`.
- `deeprelay` models (`models.json`) record the catalog's `context_length` and `max_completion_tokens`, and map `thinkingLevelMap.off` to `null` because the gateway drops `reasoning_effort: "none"` — see `docs/deeprelay.md`.
- Compaction is Pi Fabric's deterministic engine: it writes the summary without a model call, quotes the user's earlier messages verbatim, and points at `memory.recall` and `memory.expand` for the raw history; pi keeps the last `compaction.keepRecentTokens` (`settings.json`) as they were. `fabric.json` starts it at 100K tokens through `compaction.tokenThresholds`, keyed `provider/id` for each `models.json` model, so a new model there needs an entry (`tests/bootstrap.test.ts` checks it); a model without one compacts at pi's own threshold.
- `extensions/meter.ts` appends a `[pi meter: …]` line (context use, session cost, this run's turns and time) to every tool result the model sees; `METER_DISABLED_MODELS` turns it off per model.
- `skills/codebase-search` is hidden from the model (`disable-model-invocation: true`): it runs codebase-memory-mcp through its POSIX sh wrapper `scripts/cbm` only after the user types `/skill:codebase-search`; every other search of code uses grep, find, and read — see `docs/codebase-search.md`.
- `extensions/lightpanda.ts` keeps `~/.cache/pi-lightpanda/lightpanda` installed and current by checking for a newer release at most once a day when a session starts, never during reconciliation; `mcporter.json` runs it as the `browser` MCP server, so `fabric_exec` programs call its tools as `mcp.browser.*` with Lightpanda's own descriptions. A session that starts before the first download has finished gets `Unknown Fabric action: mcp.browser.goto` until it does. The web section of `APPEND_SYSTEM.md` tells the model when to use it instead of Keenable — see `docs/browser.md`.

## External references

| Need | File |
|------|------|
| Prerequisites, setup details, extension behavior | `README.md` |
| Domain terminology | `CONTEXT.md` |

## Making a change

1. Edit the repo-owned source file for the change.
2. Run `npm run setup` to reconcile `~/.pi/agent/`.
3. Run `npm test` and report the result. Stop with changes uncommitted unless the user explicitly authorizes a commit for those changes.
