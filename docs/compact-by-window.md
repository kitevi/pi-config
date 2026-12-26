# Compact by window (`extensions/compact-by-window.ts`)

pi compacts automatically once a fixed 16,384 tokens of the context window are left, between two steps of a running task as well as after it. `extensions/compact-by-window.ts` sets the limits from the size of the window instead, for every model: a lower one once a task is finished, so pi seldom compacts halfway through one, and smaller numbers on small windows, where pi's fixed ones leave no room to work. It decides when pi compacts and how much recent history pi keeps, not how the summary is written. This page is the spec and the record of the measurements behind it.

Facts about pi below were checked against pi 1.10.0 on Linux on 2026-12-21.

## Files

| Path | Role |
|---|---|
| `extensions/compact-by-window.ts` | The limits, and the events that tell a finished task from a running one |
| `tests/compact-by-window.test.ts` | The limits for common windows, and when a real pi session compacts |

## Limits

| Context window | Compacts after a finished task above | Compacts during a task above | Recent messages kept |
|---|---|---|---|
| 32k | 23k | 28k | 5k |
| 64k | 46k | 56k | 10k |
| 128k | 92k | 115k | 20k |
| 232k | 162k | 216k | 20k |
| 256k | 184k | 246k | 20k |
| 512k | 200k | 508k | 20k |
| 1M | 200k | 1,032k | 20k |

- After a finished task: 70% of the window, and never more than 200,000 tokens.
- During a task: pi's own limit, the window minus `compaction.reserveTokens`, with the reserve capped at 15% of the window. It stays as the safety net for a task that fills the window by itself.
- Recent messages kept as they were: `compaction.keepRecentTokens`, capped at 15% of the window.
- The shares apply to the actual window, so a size between two rows needs no entry.
- A setting that compacts earlier or keeps less still wins, and `compaction.enabled: false` still turns automatic compaction off.
- pi takes a model in `models.json` without a `contextWindow` for a 128,000-token one, so a local model needs its real window there.
- 32k is the floor. This configuration's prompt and tools take about 6,700 tokens before any work, and in a simulated 16k window requests stopped fitting.

## Finished task

- A task is finished when the last response of the run stopped normally (`agent_end`). After an abort the user is about to redirect the task, and after an error pi-retry continues it, so both keep the limit of a running task.
- pi checks the context right after `agent_end` and before `agent_settled`. The compaction therefore ends before pi reports that it is idle: pi-nudge notifies after it, and pi queues a prompt typed meanwhile.
- The lower limit also holds for pi's check before the next task's first request. That check only finds something new after a switch to a model with a smaller window, and then pi compacts before that model is sent the whole context.

## Why it wraps `SettingsManager`

- pi has one number for every model and `compaction.modelOverrides` by exact `provider/modelId`, nothing by window. `pi.getSettings()` returns a copy, so an extension cannot change them there.
- Every compaction check reads `SettingsManager.getCompactionSettings(model)`, and pi exports the class. The extension wraps that method from `session_start` to `session_shutdown`, as `extensions/footer-veil.ts` does with `FooterComponent`.
- Calling `ctx.compact()` on `agent_settled` was tried first. It shows an error when there is nothing to compact, it runs while pi already counts as idle, and it cannot fix the limits of small windows.
- The tests run the extension in a real pi session, so a pi release that changes the order of these steps fails `npm test`.

## Measurements

Simulated sessions on 2026-12-21: pi 1.10.0 in a sandbox without network, a scripted model, `@foliox/transparent-compact-pi` 0.16.0, this repository's `APPEND_SYSTEM.md`, and tasks of 1 to 40 codemode calls that return 1,700 to 28,000 characters each. The 32k and 64k rows ran 20 tasks with up to 7,000 tokens of thinking per response, the others 40 tasks without thinking. Costs use the `deploy` prices. The runs show when pi compacts and what that costs, not how well a model works afterwards.

| Window | pi's limits: compactions (during a task) | Cost | With the extension: compactions (during a task) | Cost |
|---|---|---|---|---|
| 32k | 5 of 191 calls done, then every answer was cut off | – | 95 (84), all calls done, 8 answers cut off | $0.33 |
| 64k | 52 (48) | $0.36 | 27 (23) | $0.29 |
| 128k | 12 (11) | $0.22 | 13 (6) | $0.21 |
| 232k | 5 (5) | $0.26 | 6 (1) | $0.25 |
| 1M | 0, up to 1.02M tokens of context | $0.75 | 4 (0) | $0.30 |

- What a 1M window saves depends on the price of cached tokens: the same run costs $13.44 against $4.44 at the `coralbricks` abliterated prices, and $0.112 against $0.119 on Flash Fast, where cached tokens are free.
- 200,000 tokens: replaying ten long local sessions at the `deploy` prices cost $0.86 with a limit of 100k, $0.78 with 200k, $0.81 with 300k, and $0.84 without compaction.
- 70%: in 142 follow-up tasks of local sessions, the median task added 3,600 tokens of context, and 89% added at most 20,000. On a 128k window, 23,000 tokens lie between the two limits.
- 15%: on 32k and 64k windows, 20% compacted more often, and 12.5% compacted about as often but leaves less room for the answer.

## Why transparent-compact

With the extension on, the same runs compared `@foliox/transparent-compact-pi` 0.16.0 with `@sting8k/pi-vcc` 0.13.1, which this repository used before. Neither calls a model to compact. The table counts what the last request of the session still contained:

| Window | Package | User's rules | Decisions | Findings | Script goals | Files written | Cost |
|---|---|---|---|---|---|---|---|
| 232k | transparent-compact | 49 of 49 | 39 of 39 | 24 of 24 | 382 of 382 | 2 of 36 | $0.25 |
| 232k | pi-vcc | 16 of 49 | 10 of 39 | 5 of 24 | 66 of 382 | 10 of 36 | $0.25 |
| 1M | transparent-compact | 49 of 49 | 39 of 39 | 24 of 24 | 382 of 382 | 8 of 36 | $0.30 |
| 1M | pi-vcc | 24 of 49 | 20 of 39 | 9 of 24 | 124 of 382 | 18 of 36 | $0.30 |

- transparent-compact keeps no list of the files a session wrote. The note it adds after a compaction tells the model to run `git status` instead.
- It capped its summary at 25% of the window. On 32k that held all 29 of the user's rules, but only 1 of 19 decisions and 35 of 191 script goals. 0.16.3 lowered the cap to 20% for windows up to 128k, so less fits there now.
