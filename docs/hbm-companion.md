# HBM companion (`extensions/hbm-companion.ts`)

Projects that map Hibernate entities with `.hbm.xml` files keep table and column names, relationships, fetching, cascades, filters, and ordering out of the entity class. A model that reads only the class answers from what the class seems to say, such as a plain setter or leftover JPA annotations. `extensions/hbm-companion.ts` names the companion mapping right after the model looks at the class. This page is the spec and the record of the measurements behind it.

Facts about pi below were checked against pi 1.10.0 on Linux on 2026-12-15.

## Files

| Path | Role |
|---|---|
| `extensions/hbm-companion.ts` | Finds the mapping for each Java file a `read`, `grep`, or `bash` call names, and adds the message at `turn_end` |
| `tests/hbm-companion.test.ts` | Extension tests: triggers, mapping lookup, message text, and once-per-branch suppression |

## Trigger

- A `read` call that succeeded, on a path ending in `.java`.
- A `grep` call whose `path` ends in `.java`: a search inside one class, like `bash grep … Foo.java`. It counts when it finds no match, which pi reports as a result, not an error.
- A `bash` call whose command contains a word ending in `.java`. Words split at whitespace, quotes, backticks, and any of `;|&<>()=:,`, so `cat "Foo.java"`, `--file=Foo.java`, and `HEAD:src/main/java/Foo.java` all yield the path. Globs, braces, and variables are not expanded, so `cat src/main/java/app/*.java` names no file. A failed command counts too, since a pipeline can print the file and still exit non-zero.
- Calls a codemode script makes count like direct calls: pi emits `tool_result` for them as well. With `codemode.mode` set to `only`, nearly every read comes from a script.
- Relative paths resolve against the session's working directory.
- Search results never trigger it: `grep` across directories and `code_search` show lines from many classes, as the replay under Measurements shows. Other tools never trigger it either.

The `bash` trigger only reads the command text to add a hint. It never blocks or rewrites a command, so it stays within the tooling design in `AGENTS.md`.

## Mapping lookup

- The Java file must be under `src/main/java/`; when a path has several, the last one counts. Files under `src/test/java/`, `target/`, or anywhere else are ignored.
- The mapping is `<ClassName>.hbm.xml` in the class's package directory under the same module's `src/main/resources/`, or else in the nearest parent package directory, up to `src/main/resources/` itself. Nested entity packages often keep their mappings in a parent package's directory.
- The file name must match exactly, even on a case-insensitive filesystem, and it must be a regular file. Copies outside `src/main/resources/`, such as under `target/classes/`, never count.
- A class with no mapping adds nothing, so an unrelated class that shares an entity's name does not use up the entity's reminder.

## Message

After a turn whose calls showed at least one mapping not yet named on the session branch, the `turn_end` handler appends one `custom_message` entry with `customType` `hbm-companion`. The TUI shows it, and the model reads it in the next request:

```text
<system-reminder name="hbm-companion">
Read the companion Hibernate mapping `src/main/resources/app/entities/Order.hbm.xml` before reasoning about this entity's persistence behavior; it defines table/column mappings, relationships, fetching, cascades, filters, and ordering.
</system-reminder>
```

- When a turn showed several entities, one message names every mapping, in the plural: "Read the companion Hibernate mappings `…`, `…` before reasoning about these entities' persistence behavior; they define …".
- Paths are relative to the working directory, or absolute when the mapping is outside it.
- pi sends a custom message to the model with the user role; the `system-reminder` tag marks it as coming from pi, not from the user.
- The entry follows the turn's tool results. Those results already cause the next request, so the handler never asks pi to continue.
- When a turn ends aborted or with an error, the run stops, and the handler drops that turn's mappings without naming them; the next turn that shows the entity names them.

## Once per session branch

- The entry keeps the absolute mapping paths in `details`. Before adding a message, the handler collects the mappings that earlier `hbm-companion` entries on the current branch named, and names only new ones.
- Since this state lives on the branch, `/resume` and `/fork` keep the reminders the history already has, `/tree` follows the selected branch, and `/new` starts over.
- Compaction leaves earlier entries on the branch, so a mapping named before a compaction is not named again after it.

## Why a `turn_end` entry

- A `turn_end` handler can append entries after the turn's tool results, so one message covers every entity the turn showed.
- The system prompt stays as pi builds it. The `pi-system-reminders` package, which delivered this reminder until 2026-12-15, sent each reminder as a steering message and appended a note about reminders to the system prompt by returning a whole replacement prompt from `before_agent_start`. The validation below shows the model follows the message without that note.

## Measurements

All sessions ran `pi -p` with `coralbricks/deepseek-v4.1-flash-fast` at thinking `max`, in two Maven repositories that map plain entity classes with `.hbm.xml` files. For every prompt, the right answer depends on something only the `.hbm.xml` says.

### Is the reminder needed? (2026-12-15)

74 sessions, about $0.95. The reminder then came from `pi-system-reminders` and watched only `read`. The comparison arm used a copy of the agent directory that left out only the reminder. 12 prompts ran 3 times per arm: 8 persistence questions, 4 of which name the entity's `.java` file, and 4 tasks asking for code.

| Test | With reminder | Without |
|---|---|---|
| 8 persistence questions, 24 sessions per arm | 24/24 correct | 22/24 correct |
| Fetch mode of an entity whose JPA annotations imply EAGER while its `.hbm.xml`, which wins, declares `lazy="proxy"` | 3/3 | 1/3; two answered "eager" from the annotations |
| Code to correct a description on an entity mapped `mutable="false"` | 2/3 | 0/3; all used a setter and a save, which Hibernate ignores for an immutable entity |
| Prompts naming the entity file: median turns and time, total cost of 12 sessions | 4.5 turns, 9 s, $0.027 | 11 turns, 46 s, $0.103 |

- The other three coding tasks came out the same either way. On direct questions about saving, deleting, or loading, the model usually found the mapping on its own, because `code_search` and `grep` return `.hbm.xml` files; it missed when the Java looked complete.
- When the reminder fired, the answer was right in 20 of 20 sessions, and in 19 the model read the mapping in its next step. It fired in only 20 of 36 sessions: in the other 16 the model read the entity with `bash` inside a codemode script (`sed -n '1,200p' …`, `cat …`), and the one wrong immutable-entity answer with the reminder installed came from such a session. That gap is why `bash` triggers it now.
- 3 runs per prompt and one model; the difference rests mostly on 12 sessions across two prompts.

### This extension (2026-12-15)

12 sessions, about $0.24, with the reconciled agent directory after `pi list` no longer showed `pi-system-reminders`, and with `edit` and `write` excluded. Four prompts ran 3 times each:

| Prompt | Correct | Reminder fired | Next call read the mapping |
|---|---|---|---|
| Fetch mode, `lazy="proxy"` against JPA annotations | 3/3 | 3/3 | 3/3 |
| Collection `where` filter and `all-delete-orphan` cascade | 3/3 | 3/3 | 3/3 |
| Immutable-entity code task, repository A | 2/3 | 2/3 | 2/2 |
| Immutable-entity code task, repository B | 3/3 | 3/3 | 1/3; the other two had opened the mapping before the class |

- The reminder fired in 11 of 12 sessions. In one, a `bash` command alone triggered it (`grep … Foo.java; cat …/Foo.java`), the case the `read`-only trigger missed; the model read the mapping next and answered correctly. In another, `read` and `bash` calls in the same turn both named the class.
- The wrong answer came from the one session that never opened the entity class: it worked from `code_search` and `grep` hits, so nothing fired, and it wrote the setter and save that Hibernate ignores.
- The model followed the message without the system-prompt note, and no final answer mentioned the reminder.

### Search results as triggers (2026-12-15)

A replay of all 86 sessions above asked what triggers on search results would add, without running new sessions. Only 2 sessions never opened the entity or its mapping, so `read` and `bash` never fired; one of them answered correctly anyway.

| Trigger added to `read` and `bash` | Of those 2, catches | Mappings per message, 90th percentile / max |
|---|---|---|
| Any `grep` hit in an entity file | The correct one | 6 / 34 |
| `grep` results that touch 1 or 2 entities | The correct one | 2 / 2, and unrelated mappings in 21 sessions |
| `code_search`, top 2 files of each result | Both | 1 / 2, and unrelated mappings in 9 sessions |

- In the wrong session, the class never appeared in a `grep` result, only in `code_search` results. One `grep` for method signatures touched 45 mapped classes.
- A `grep` whose `path` was the entity's file happened once. It is the model looking inside the class, so it triggers since this replay; the 12 sessions above ran before that.
- `code_search` is not a trigger: the case for it rests on one session, and the replay cannot show how the extra messages would change what the model does next.
