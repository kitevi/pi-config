# Pi Config

A personal dotfiles-and-reconciliation system for the pi coding agent. It declares
the desired state of `~/.pi/agent/` and reconciles it idempotently via `bootstrap.mjs`.

## Language

**Reconciliation**:
The act of making `~/.pi/agent/` match the declarative state described by this repo.
_Avoid_: Sync, setup, install.

**Extension**:
Runtime code that hooks into pi's lifecycle (tools, commands, tool_call interception,
prompt injection). Lives in `extensions/`.
_Avoid_: Plugin, addon.

**Skill**:
Declarative markdown guidance for the LLM, loaded by pi's skill system. Defines
behavioral patterns for specific tasks.
_Avoid_: Prompt template (not the same thing—skills are behavioral guidance, not raw prompts).

**Overlay**:
A repository-owned JSON config file that reconciliation installs over its target
under `~/.pi/agent/` (e.g. `settings.json`). The repository file replaces local
preferences. The only retained runtime fields are Pi's installation `deviceId`
and its changelog markers (`lastChangelogVersion`, `extensionChangelogVersions`)
in `settings.json`; they are not committed.
_Avoid_: Patch, diff.

**Symlink**:
A full directory or file replacement strategy, where the repo owns the entire
asset and any local changes are discarded on reconciliation. Used for static assets
that pi only reads, never writes.
_Avoid_: Link (ambiguous).

**Local Extension**:
A custom extension written and maintained in this repo's `extensions/` directory.
_Avoid_: Custom extension, homegrown extension.

**Package Extension**:
A third-party extension installed via npm package or GitHub URL and managed by
pi's internal package system.
_Avoid_: External extension, remote extension.

**Reminder**:
A message injected into the LLM context by `pi-system-reminders`,
defined in `reminders/`.
_Avoid_: System reminder, nudge.

**Compaction**:
Replacing older session history with a summary while pi keeps the most recent
messages as they were. `extensions/compaction.ts` has the model named in
`compaction.json` write the summary and starts it when the agent settles with
100K tokens in context. Each summary also carries a source anchor, the user's
own messages quoted verbatim and rebuilt from the raw session every time, and
`session_recall` searches the raw history for exact details the summary dropped.
_Avoid_: Summarization (that is the summary request inside a compaction), truncation.

**Source of Truth**:
This repo. The desired state is declared here; `~/.pi/agent/` is the reconciled
copy.
_Avoid_: Master copy, canonical copy.

## Relationships

- An **Extension** can be either a **Local Extension** (in `extensions/`) or a
**Package Extension** (installed via npm/GitHub and tracked in `settings.json`).
- A **Package** can bring any combination of **Extensions** and **Skills**.
This repo selectively loads only the pieces it wants through `settings.json`.
- **Overlay** install is used for JSON config files, including ones pi mutates
at runtime (`settings.json`). Reconciliation replaces preferences with the
repository file, so local preference changes do not survive; declare them in
the repo instead. Pi's
runtime-generated installation `deviceId` and changelog markers are preserved,
not configured here.
Overlays are written atomically, and a target whose source left the repository is
copied to `<target>.bak` before removal.
- **Symlink** is used for static assets that pi only reads: `prompts/` and
`skills/` as whole directories, and each file in `extensions/` individually.
Pi writes runtime state into `extensions/`, so those files stay put.
- **Managed copy** is used for `APPEND_SYSTEM.md`: reconciliation copies the
repository-owned file as-is (no network fetch). Its web and documentation provider order applies to every model.
- **Reconciliation** is idempotent — re-running it is safe and intended to be
done after any change to this repo or on a fresh machine.
- **Reminders** are static assets managed via symlink, but their *semantics*
are behavioral (they inject messages into the LLM context).
- **MCP servers** are declared in `mcp.json`, installed into
`~/.pi/agent/mcp.json`, and connected by Pi's built-in MCP. Codemode is the
model-facing tool (`codemode.mode` is `only` in `settings.json`). Pi's
tool-search extension stays disabled. `extensions/codemode-output-cap.ts`
caps that codemode return at 30,000 characters, or at a script's larger `max_output_tokens`, with the full-text path and the omitted range in the omission hole. The `coralbricks` provider in
`models.json` sends `X-Coral-Pricing: cache-optimized` on every CoralBricks request.
- **API keys** for custom providers live outside this repo (Bitwarden). This repo
manages *configuration*, not *credentials*.

## Flagged ambiguities

- "Prompt" was historically used for both **Skill** definitions and the
  `prompts/` directory. Resolved: **Skills** are behavioral task guidance
  (markdown instructions), while `prompts/` holds prompt templates — Markdown
  files that become `/` commands, such as `/context-revalidation`. The installed `~/.pi/agent/APPEND_SYSTEM.md` is a copy of the repository-owned file and serves as the de facto system prompt overlay.
- "Bootstrap" is sometimes used casually for "first-time setup." Resolved:
  **Reconciliation** is the correct term — the script is idempotent and meant to
  be run repeatedly, not just once.
