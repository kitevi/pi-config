# Compaction (`extensions/compaction.ts`)

Pi compacts by replacing old history with a summary and keeping the most recent
messages as they were. `extensions/compaction.ts` changes two things: which
model writes the summary, and when compaction starts. The cut point, the
summary format, split turns, the update of the previous summary and the file
lists all stay pi's own.

Checked on 2026-12-04 against pi 1.8.0, driving pi over RPC in an isolated
`--agent-dir` against a local OpenAI-compatible stub with separate credentials
for the session model and the summary model. The notice under "When the summary
fails" was checked the same way with the extension mode forced to `tui`, so its
entry path ran in a real pi runtime, and its drawing was checked by rendering
the stored entry through pi's own entry component and theme.

## Configure

| What | Where | Default |
|---|---|---|
| Summary model | `compaction.json`, installed as `~/.pi/agent/compaction.json` | `provider` and `model` as `pi --list-models` prints them |
| Kept verbatim | `compaction.keepRecentTokens` in `settings.json` | 20,000 tokens |
| Start at | `SETTLE_COMPACT_TOKENS` in `extensions/compaction.ts` | 100,000 tokens |

```json
{ "provider": "coralbricks", "model": "deepseek-v4.1-flash-fast" }
```

The extension reads `compaction.json` at every compaction, so `npm run setup`
is enough after an edit. Delete the file and the session model writes the
summaries, as in stock pi.

Pick a model whose context window holds the history being summarized (at most
about 80K tokens at the defaults, less once pi truncates tool results) and that
follows a template reliably. The summary request carries no thinking level, so
a model that reasons only when asked does not, and the session's level, which
`extensions/max-reasoning.ts` raises to the maximum, is not passed on.

## The summary

Every compaction is prepared by pi and offered to `session_before_compact`
handlers: `/compact`, the settle rule below, pi's own threshold
(`contextWindow - reserveTokens`) and overflow recovery alike. The extension
hands that preparation to pi's exported `compact()` with the configured model
and returns its result. Pi's prompts, its split-turn handling (two requests,
both sent to the summary model), the `/compact <focus>` instructions and the
usage it records on the session entry all apply unchanged.

The request goes through `ctx.modelRegistry.streamSimple`, so the registry
resolves the key, headers, endpoint and OAuth login of the summary model's own
provider at request time, as it does for a prompt. The session model's
credentials are not involved, and neither provider has to be the other's.

Three things differ from pi's summarizer:

- A transient failure is retried twice (about 2 s, then 4 s) before it counts
  as a failure. Pi's retry settings do not reach an extension.
- A reply with no text counts as a failure. Pi would save an empty summary in
  place of the history.
- The file lists carry across compactions. Pi merges the earlier lists only
  into compactions it wrote itself; a summary from an extension is stored
  without that link, so the extension merges the newest earlier compaction's
  `details` into the preparation.

## What stays verbatim

Pi keeps a token budget, `compaction.keepRecentTokens`: it walks back from the
newest message until that many tokens have accumulated and cuts at a message
boundary, never between a tool call and its results. That is typically the last
few turns. A turn count would be unsteady here, because one agent turn is 2K
tokens or 200K of tool output. When a single turn is larger than the budget,
pi cuts inside it and summarizes its start (a split turn).

| Harness | Kept verbatim | Source |
|---|---|---|
| pi | `keepRecentTokens`, 20,000 | pi `docs/compaction.md` |
| Codex CLI | up to 20,000 tokens of user messages (`COMPACT_USER_MESSAGE_MAX_TOKENS`) | `codex-rs/core/src/compact.rs` |
| OpenCode | `compaction.keep.tokens`, 15,000 | opencode.ai/docs/compaction |
| Gemini CLI | the latest 30% of history (`COMPRESSION_PRESERVE_THRESHOLD`) | `packages/core/src/context/chatCompressionService.ts` |

20,000 is the middle of the field. A larger span keeps more detail but counts
toward the next 100K, so compaction comes sooner.

## When it starts

When the agent settles with `SETTLE_COMPACT_TOKENS` or more in context, so
compaction lands between tasks instead of in the middle of one. The cap
matters because the models in `models.json` have windows of 328K to 1M tokens:
each turn re-sends the whole context, and cached reads still cost money, so
context size drives session cost.

It does nothing when:

- the run was aborted;
- the newest assistant response is a provider error: the run did not finish,
  so the session is left as it is until the next prompt;
- messages are queued: the next run would start right behind the compaction;
- usage is unknown, as it is right after a compaction until the next response.

Pi's own threshold stays as the safety net for a single task that outgrows the
headroom between settles. The earlier "or 90% of the window" rule is gone: pi's
threshold sits below 90% of the window for every window up to about 164K
tokens, and above that 100K is lower still, so the percent rule could never
fire first.

## When the summary fails

Pi's summarizer compacts with the session model instead, and the chat says why
once. The compaction still completes unless that model fails too, which is an
ordinary compaction error that pi reports itself. A failure is any of these:

| Cause | The notice says |
|---|---|
| `compaction.json` is malformed or does not hold two strings | `<path>: <parse error>` or `<path> must hold a "provider" and a "model" string` |
| the model is not one pi knows | `compaction.json names <provider>/<model>, which pi does not know` |
| the request fails (unauthenticated, rate limited, too long, offline), after the retries | `Summary by <provider>/<model> failed (<reason>)` |
| the reply is cut off at the output limit, or has no text | the same, with pi's reason |

A missing `compaction.json` is not a failure. An aborted compaction (Escape)
is cancelled, not retried, and says nothing.

### The notice

In the TUI the notice is a chat entry in the style of skill-guide's guide: a
title and the reason under it, wrapped to the terminal's width.

```
 Compaction fell back to the session model
   Summary by coralbricks/deepseek-v4.1-flash-fast failed (Summarization failed: 503 ...)
```

It is a custom session entry, `compaction-fallback`, whose data is `{ reason }`.
The `session_before_compact` handler appends it at the moment the extension gives
up on its own summary. That has three consequences:

- The model never sees it. Pi builds the model's context from messages, and a
  custom entry contributes none. No request carried the notice: not the summary
  request to the session model, nor the prompt after the compaction.
- It survives the redraw. When a compaction finishes, pi clears the chat and
  draws it again from the session's entries, which wipes every line
  `ctx.ui.notify` printed while it ran, so a warning raised during a compaction
  was gone by the time the new summary appeared. The entry sits just before the
  compaction entry, inside the span pi keeps, so it is drawn with the kept
  messages, above the new summary.
- It stays in scrollback and in a resumed session, until a later compaction
  keeps only newer messages.

Outside the TUI nothing draws entries. RPC gets the same text as a `warning`
notification that ends "; compacting with the session model."; print and JSON
mode have no UI and say nothing.

Pi already reports a compaction that fails outright (a red `Error: Compaction
failed: ...` line that the redraw does not wipe), so the extension adds nothing
for that case.

## Why not a subagent

The in-process call is the one a subagent would make, minus a second runtime to
start, authenticate and keep in step for a single request, and it returns the
usage that pi records on the compaction entry and adds to the session totals.
`pi-compaction-model` makes the same single call. `pi-agentic-compaction` lets
the summarizer inspect the transcript with shell tools; its README lists the
price: it may miss details a full pass catches, and it needs several model
steps.
