# Codemode goal (`extensions/codemode-goal.ts`)

`APPEND_SYSTEM.md` asks every codemode script to open with a `// @goal:` line. pi-vcc's compaction summary keeps that line as the reason the script ran, and `extensions/codemode-render.ts` shows it in place of the collapsed script. A model copies its own earlier scripts, so one that leaves the line out of its first script tends to leave it out for the rest of the session. `extensions/codemode-goal.ts` adds one reminder after a turn that sent a script without the line. This page is the spec and the record of the measurements behind it.

Facts about pi below were checked against pi 1.10.0 on Linux on 2026-12-17.

## Files

| Path | Role |
|---|---|
| `extensions/codemode-goal.ts` | Reads the turn's codemode scripts at `turn_end` and adds the reminder |
| `tests/codemode-goal.test.ts` | Extension tests: the goal-line reading, the message, and once-per-branch suppression |

## Trigger

- A completed turn whose assistant message holds a `codemode` call whose script does not open with a goal line. When a turn sends several scripts, one without the line is enough.
- The line is read the way pi-vcc reads it (`src/core/brief.ts`): blank lines are skipped, the `//` lines that open the script are read up to the first other line, and one of them must be `// @goal:` followed by text. A goal after the first line of code, an empty goal, or a goal in a `/* */` comment does not count.
- An aborted or failed turn ends the run, so it never adds the reminder; the next run's scripts decide.

## Message

The `turn_end` handler appends one `custom_message` entry with `customType` `codemode-goal`. The TUI shows it, and the model reads it in the next request:

```text
<system-reminder name="codemode-goal">
Your last codemode script did not open with a goal line. Open every script with `// @goal:` and the outcome you want, in one line under 120 characters, such as `// @goal: Count failing tests under src/`. After a `// @options:` line, it goes second. The user's chat shows the goal line in place of the script, and a compaction summary keeps it as the reason the script ran.
</system-reminder>
```

- pi sends a custom message to the model with the user role; the `system-reminder` tag marks it as coming from pi, not from the user.
- The entry follows the turn's tool results, which already cause the next request, so the handler never asks pi to continue.

## Once per session branch

- Before adding the reminder, the handler looks for an earlier `codemode-goal` entry on the current branch. `/resume` and `/fork` keep the reminder the history already has, `/tree` follows the selected branch, and `/new` starts over.
- Compaction leaves earlier entries on the branch, so a session reminded before a compaction is not reminded after it.
- One reminder was enough in every measured session: each script after it had the line.

## Why a reminder, not a block

A script without a goal line runs correctly, so a missing line is not a runtime invariant, and `AGENTS.md` keeps `tool_call` guards for those. Blocking the script would cost a model round trip and a rewritten script each time the line is missing; the reminder costs one message per session branch and never stops a script.

## Measurements

Pi sessions from 2026-12-15 to 2026-12-17, all on DeepSeek V4.1 Flash (the 1214 checkpoint on `opendesign` and `deeprelay`, Flash Fast on `coralbricks`), with the goal rule `APPEND_SYSTEM.md` had before the rewrite below: 3 of 17 sessions with codemode scripts had goal lines. Each session followed its first script: 9 of 9, 26 of 26, and 99 of 99 scripts had the line in those three, and none of 2 to 126 scripts in the others.

Isolated runs on 2026-12-17: `pi -p` with `coralbricks/deepseek-v4.1-flash-fast` at thinking `max` in a clone of this repo, each prompt variant installed as the clone's `.pi/APPEND_SYSTEM.md` and loaded with `--approve`, 4 runs of each of three requests: which extensions change what the model sees in tool results, what changed in `models.json` over the last week, and how many test cases each file in `tests/` defines.

| `APPEND_SYSTEM.md` | Reminder | First script had the line | Every later script had it | Scripts with the line | Reminders |
|---|---|---|---|---|---|
| Before the rewrite | no | 0/12 | 0/12 | 0/65 | – |
| Before the rewrite, without its "Code comments" section | no | 1/12 | 1/12 | 3/87 | – |
| Rewritten goal rule | no | 10/12 | 10/12 | 68/81 | – |
| Before the rewrite | yes | 1/12 | 12/12 | 47/58 | 11 |
| Rewritten goal rule | yes | 8/12 | 12/12 | 63/67 | 4 |
| Rewritten goal rule, installed | yes, as installed | 8/12 | 12/12 | 62/66 | 4 |

- The "Code comments" section was not the cause: removing it changed almost nothing.
- The rewritten rule comes first in the "Codemode scripts" section, shows a whole script that opens with the line, says the first script needs it too, and names what the user sees: the chat shows the line in place of the script.
- The first two rows with a reminder used a first version of the extension that noticed the script in `tool_result` rather than in the `turn_end` message, with the same trigger and message. The last row is this extension and the rewritten rule as `npm run setup` installs them, in a clone without `.pi/`.
