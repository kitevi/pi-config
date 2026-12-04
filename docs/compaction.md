# Compaction (`extensions/compaction.ts`)

Pi compacts by replacing old history with a summary and keeping the most recent
messages as they were. `extensions/compaction.ts` changes three things: which
model writes the summary, what source-backed state survives every rewrite, and
when compaction starts. The cut point, the summary format, split turns, the
update of the previous summary and the file lists all stay pi's own.

Checked on 2026-12-04 against pi 1.8.0, driving pi over RPC in an isolated
`--agent-dir` against a local OpenAI-compatible stub with separate credentials
for the session model and the summary model, with the summary model up, down,
and down together with the session model. The notice under "When the summary
fails" was checked the same way with the extension mode forced to `tui`, so its
entry path ran in a real pi runtime, and its drawing was checked by rendering
the stored entry through pi's own entry component and theme. Recall ran twice in
one session to check that its own calls and results stay out of its searches.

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
is enough after an edit. Delete the file and pi's own summarizer writes the
summaries with the session model, as in stock pi: those checkpoints carry no
anchor and no hard caps.

Pick a model whose context window holds the history being summarized (at most
about 80K tokens at the defaults, less once pi truncates tool results) and that
follows a template reliably. The summary request carries no thinking level, so
a model that reasons only when asked does not, and the session's level, which
`extensions/max-reasoning.ts` raises to the maximum, is not passed on. The same
holds when the session model writes the summary after a fallback.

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
  `details` into the preparation. As in pi's own lists, a file modified in any
  compaction is listed as modified only, also when it has only been read since
  and when the list's cap cut it.

## The source anchor and recall

A small summary model cannot be trusted to carry every constraint through
repeated rewrites of its own summary. Each compaction therefore stores a
checkpoint of two parts:

1. Pi's model-written summary, for the goal, progress and next action.
2. A source anchor, rebuilt from the raw session at every compaction: the
   original task and the user messages that were folded away, verbatim, oldest
   first, each with its entry ID, under a note that later messages override
   earlier ones. When they do not all fit, the anchor keeps the original task
   and the newest messages, says how many it left out, and points to recall.

Only what the user typed counts. Injected reminders are left out, and a
`/skill:` command contributes its arguments, not the skill text pi expands it
into.

The summary model never sees the anchor. The extension strips the old one from
the previous summary before pi updates it and appends a fresh one afterwards,
so anchors do not accumulate and the model cannot rewrite them. User text sits
in a blockquote and a marker counts only as a whole line, so a message that
mentions the anchor's tags cannot split or hide it.

`session_recall` is the escape hatch for exact details. It reads the raw branch
at call time, folded entries included, so there is no index or state to keep.
It can:

- search user and assistant text, tool calls and their arguments, tool
  results, and codemode's nested-call metadata, returning at most eight
  snippets with entry IDs. Entries rank by the query words they contain, a word
  that few entries contain counting for more, and each snippet centres on the
  rarest word, so everyday words in a query do not bury the distinctive one;
- fetch one entry by ID, one bounded excerpt at a time, with the exact offset
  of the next page, or starting at the match when given a query;
- apply append-only context edits, so replaced or removed text is not
  resurrected;
- leave its own calls and results out of the search, and the call being served,
  which has no result yet. The model's own query would otherwise be the top hit
  of every search, and each result repeats snippets of the real entries, so a
  few searches for the same words would fill the eight slots with earlier
  searches. A call counts as a search when it goes to `session_recall` directly
  or is a codemode script whose complete record of nested calls holds only calls
  to it. A script that merely mentions the tool, or made other calls too, stays
  searchable.

The tool is registered normally, so codemode-only mode reaches it as
`tools.session_recall({ query })` or `tools.session_recall({ entryId })`. Pi does
not persist the output of a nested call that succeeded, so of a codemode run
only the script, its visible output and the nested calls' names and arguments
can be recovered.

| Part | Bound | Constant |
|---|---|---|
| Model-written summary, with its file lists | 24,000 characters | `SUMMARY_MAX_CHARS` |
| Source anchor | 12,000 characters | `ANCHOR_MAX_CHARS` |
| The original task in the anchor | 6,000 characters | `ANCHOR_ORIGINAL_MAX_CHARS` |
| Each later user message in the anchor | 2,000 characters | `ANCHOR_MESSAGE_MAX_CHARS` |
| Each file list | 200 paths and 4,000 characters | |
| Recall search | 8 entries, 240-character snippets | |
| Recall fetch | 8,000 characters per call | `RECALL_MAX_CHARS` |

A checkpoint written by this extension is at most 36,002 characters (summary,
two line breaks, anchor) plus the 20K-token recent tail, so a runaway summary
cannot make the next compaction larger than the one before it. The bounds are
constants in `extensions/compaction.ts`, not configuration.

`tests/compaction.test.ts` runs 25 compactions with a deliberately lossy stub
summary model, once written by the configured model and once by the session model
after a fallback. At compactions 1, 10, 20 and 25 the original task, a later
withdrawal, a changed value and the exact error, command and path are still
reachable, and the checkpoint is within its bounds. That shows the anchor and
recall work, not that a given model follows them; check that against the live
summary model.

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

The session model writes the checkpoint instead, through the same steps as the
configured model: the anchor, the caps and the file lists all apply. The chat
says why once. A failure is any of these:

| Cause | The notice says |
|---|---|
| `compaction.json` is malformed or does not hold two strings | `<path>: <parse error>` or `<path> must hold a "provider" and a "model" string` |
| the model is not one pi knows | `compaction.json names <provider>/<model>, which pi does not know` |
| the request fails (unauthenticated, rate limited, too long, offline), after the retries | `Summary by <provider>/<model> failed (<reason>)` |
| the reply is cut off at the output limit, or has no text | the same, with pi's reason |

If the session model fails too, the notice adds `; the session model failed too
(<reason>)` and pi's own summarizer makes the last attempt, so a fault in these
steps cannot stop a compaction. Pi's summarizer also takes over when pi has no
session model, and straight away when `compaction.json` names the session model,
which is not asked a second time. If that last attempt fails, it is an ordinary
compaction error that pi reports itself.

A missing `compaction.json` is not a failure: pi's own summarizer compacts, as in
stock pi. An aborted compaction (Escape) is cancelled, not retried, and says
nothing.

| Who writes the checkpoint | Anchor and caps |
|---|---|
| the configured model | yes |
| the session model, after a failure above | yes |
| pi's own summarizer: no `compaction.json`, or the session model failed too | no, for that compaction |

### The notice

In the TUI the notice is a chat entry in the style of skill-guide's guide: a
title and the reason under it, wrapped to the terminal's width.

```
 Compaction fell back to the session model
   Summary by coralbricks/deepseek-v4.1-flash-fast failed (Summarization failed: 503 ...)
```

It is a custom session entry, `compaction-fallback`, whose data is `{ reason }`.
The `session_before_compact` handler appends it once the fallback attempt is
over, so a compaction that was aborted meanwhile leaves none. That has three
consequences:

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
for that case beyond the notice, which stays above pi's error.

A checkpoint that pi's own summarizer writes, because the session model failed
too or there is no `compaction.json`, gets no fresh anchor and no hard caps for
that one compaction, and the previous anchor reaches the model as part of the
previous summary. The next compaction by this extension rebuilds the anchor from
the raw session and strips any anchor that is still intact.

## Why not a subagent

The in-process call is the one a subagent would make, minus a second runtime to
start, authenticate and keep in step for a single request, and it returns the
usage that pi records on the compaction entry and adds to the session totals.
`pi-compaction-model` makes the same single call. `pi-agentic-compaction` lets
the summarizer inspect the transcript with shell tools; its README lists the
price: it may miss details a full pass catches, and it needs several model
steps.
