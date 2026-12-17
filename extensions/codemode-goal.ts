/**
 * Codemode goal
 *
 * APPEND_SYSTEM.md asks every codemode script to open with a `// @goal:` line: pi-vcc's compaction summary keeps it
 * as the reason the script ran, and codemode-render.ts shows it in place of the collapsed script. A model copies its
 * own earlier scripts, so one that leaves the line out of its first script tends to leave it out for the rest of the
 * session. After a turn that sent a script without the line, this adds one reminder, once per session branch. It never
 * blocks or rewrites a script. See docs/codemode-goal.md.
 */
import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "codemode-goal";
const GOAL_LINE = /^\/\/\s*@goal:\s*\S/;
const REMINDER = [
	`<system-reminder name="${CUSTOM_TYPE}">`,
	"Your last codemode script did not open with a goal line. Open every script with `// @goal:` and the outcome you want, in one line under 120 characters, such as `// @goal: Count failing tests under src/`. After a `// @options:` line, it goes second. The user's chat shows the goal line in place of the script, and a compaction summary keeps it as the reason the script ran.",
	"</system-reminder>",
].join("\n");

export default function codemodeGoal(pi: ExtensionAPI): void {
	pi.on("turn_end", (event, ctx) => {
		// An aborted or failed turn ends the run, so the next run's scripts decide.
		if (event.outcome !== "completed" || scripts(event.message).every(hasGoalLine) || reminded(ctx)) return undefined;
		return { entries: [...event.entries, reminderEntry()] };
	});
}

function scripts(message: TurnEndEvent["message"]): string[] {
	if (message.role !== "assistant") return [];
	return message.content.flatMap((block) =>
		block.type === "toolCall" && block.name === "codemode" && typeof block.arguments["code"] === "string"
			? [block.arguments["code"]]
			: [],
	);
}

/** Whether the comment lines that open a script include a goal line, read the way pi-vcc reads it. */
function hasGoalLine(code: string): boolean {
	for (const raw of code.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (!line.startsWith("//")) return false;
		if (GOAL_LINE.test(line)) return true;
	}
	return false;
}

/** Whether the current branch has the reminder, so `/resume`, `/fork`, and `/tree` keep to that history. */
function reminded(ctx: ExtensionContext): boolean {
	return ctx.sessionManager
		.getBranch()
		.some((entry) => entry.type === "custom_message" && entry.customType === CUSTOM_TYPE);
}

function reminderEntry(): CustomMessageEntryDraft {
	return { type: "custom_message", customType: CUSTOM_TYPE, content: REMINDER, display: true };
}
