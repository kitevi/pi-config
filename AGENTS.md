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

1. Never edit anything under `~/.pi/` to change pi configuration; edit the repo-owned source file that controls it. Reconciliation replaces, clears, or symlinks every managed path, so direct edits are silently lost.
2. Add a missing pi setting to `settings.json` in this repo, never to `~/.pi/agent/settings.json`.
3. Never treat `~/.pi/agent/npm/` as configuration. Packages are declared in `settings.json` (`npm:` package ids); keep sources unpinned — no npm versions, git tags, or commits.
4. `deviceId` (installation identity) and the changelog markers `lastChangelogVersion` and `extensionChangelogVersions` are runtime state, not configuration. Reconciliation preserves them; never commit them.
5. `bootstrap.mjs` reconciles only declared paths, so leftovers from removed packages, renamed config, or older bootstrap versions survive setup by design; never add deletion logic for undeclared paths. For a large change, delete `~/.pi`, rerun setup, and reload Pi.
6. The model-facing code-search guidance — the "Code search" section of `APPEND_SYSTEM.md`, the `code_search` tool and parameter descriptions in `extensions/code-search.ts`, and `skills/codebase-search/SKILL.md` — is tuned and validated empirically: Opus 5.5 tested it in isolated pi runs with DeepSeek Flash V4.1 across several repositories. Treat it as frozen. Do not reword, restructure, trim, or extend it while making an unrelated change; change it only when the user explicitly asks, and make that the change's whole scope.

## Tooling design

Guide and mold model behavior instead of blocking and fighting model RL and post-training:

- Do not build `tool_call` guards, shell parsers, path blocklists, or strict subcommand allowlists to force the model onto a tool. A coding agent has full shell access, so command filters are never a security boundary; they only create false blocks on normal project work and dead-ends that fight the model's post-trained instincts.
- Make the intended tool the path of least resistance through prompt routing (`APPEND_SYSTEM.md`), tool descriptions, and self-sufficient tool outputs (such as returning the page text preview, fresh element refs, saved file paths, and recovery hints directly in the result).
- Reserve mechanical checks for true runtime invariants — such as stopping git from hanging on an interactive terminal editor (`extensions/git-editor-guard.ts`) or refusing flags that would detach a managed daemon from its own session (`extensions/browser.ts`).

## Sources and runtime targets

| Repo path | Installed as |
|-----------|--------------|
| `settings.json` | overlay at `~/.pi/agent/settings.json`, keeps the local `deviceId` and changelog markers |
| `APPEND_SYSTEM.md`, `pi-vcc-config.json`, `mcp.json`, `models.json` | overlay at `~/.pi/agent/` |
| `coralbricks.json` | overlay at `~/.pi/agent/extensions/` |
| `extensions/*.ts`, `prompts/`, `skills/`, `reminders/`, `keybindings.json` | symlinked into `~/.pi/agent/` |
| `bootstrap.mjs` | the reconciler that performs setup |

## Behavior that affects how you work

- `settings.json` sets `codemode.mode` to `only`; MCP servers are reachable only from codemode scripts.
- `extensions/codemode-output-cap.ts` caps the codemode return at 30,000 characters, or at a larger `max_output_tokens` from the script's `// @options:` line, and leaves the full-text path and the omitted `slice(start, end)` in the omission hole.
- `coralbricks.json` sends `X-Coral-Pricing: cache-optimized` by default; the provider's runtime `ctrl+alt+c` toggle is overwritten on the next reconciliation.
- `opendesign` models (`models.json`) record the gateway's `context_budget` and `output_budget`, never a catalog's `context_limit` — see `docs/opendesign.md`.
- `deploy` models (`models.json`) need `compat.supportsDeveloperRole: false` because the gateway silently ignores `developer` messages while reasoning, and they record the measured `prompt + completion` limit as `contextWindow` — see `docs/deploy.md`.
- `extensions/settle-compact.ts` compacts once the agent settles at 90% or more of the model window; `npm:@sting8k/pi-vcc` writes the summary without an LLM call (`pi-vcc-config.json`).
- `APPEND_SYSTEM.md` makes the first tool call of every code search use a repository's own code-search tool, which then holds for the whole session, else `code_search` (`extensions/code-search.ts`), and leaves literal text to grep. `code_search` runs probe without an index and downloads it on first use, never during reconciliation — see `docs/code-search.md`.
- `skills/codebase-search` is hidden from the model (`disable-model-invocation: true`): it runs codebase-memory-mcp through its POSIX sh wrapper `scripts/cbm` only after the user types `/skill:codebase-search`, and its graph then replaces `code_search` for that session — see `docs/codebase-search.md`.
- `extensions/browser.ts` gives pi one headless Chrome through agent-browser, with a persistent profile in `~/.local/share/pi-browser/` and one pi session holding it at a time; `/browser clear` wipes its data. Every launch sends headed Chrome's user agent for the installed version and turns `navigator.webdriver` off. No tool list declares it, the first call installs and starts it, and the web section of `APPEND_SYSTEM.md` tells the model when to use it instead of Keenable, a routing tested with DeepSeek Flash V4.1 — see `docs/browser.md`.

## External references

| Need | File |
|------|------|
| Prerequisites, setup details, extension behavior | `README.md` |
| Domain terminology | `CONTEXT.md` |
| `opendesign` model runbook | `docs/opendesign.md` |
| `deploy` model runbook | `docs/deploy.md` |
| `code_search` tool spec | `docs/code-search.md` |
| `codebase-search` skill spec | `docs/codebase-search.md` |
| `browser` tool spec | `docs/browser.md` |

## Making a change

1. Edit the repo-owned source file for the change.
2. Run `npm run setup` to reconcile `~/.pi/agent/`.
3. Run `npm test` and report the result. Stop with changes uncommitted unless the user explicitly authorizes a commit for those changes.
