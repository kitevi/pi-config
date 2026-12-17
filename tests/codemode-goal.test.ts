import { assert, describe, it } from "vitest";
import plugin from "../extensions/codemode-goal.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Draft {
	type: string;
	customType?: string;
	content?: unknown;
	display?: boolean;
}
interface Call {
	name: string;
	arguments: Record<string, unknown>;
}

const REMINDER =
	'<system-reminder name="codemode-goal">\nYour last codemode script did not open with a goal line. Open every script with `// @goal:` and the outcome you want, in one line under 120 characters, such as `// @goal: Count failing tests under src/`. After a `// @options:` line, it goes second. The user\'s chat shows the goal line in place of the script, and a compaction summary keeps it as the reason the script ran.\n</system-reminder>';

const script = (code: string): Call => ({ name: "codemode", arguments: { code } });

/** One extension runtime over a session branch that keeps whatever `turn_end` commits. */
function session(branch: Draft[] = []) {
	const handlers = new Map<string, Handler>();
	plugin({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as never);
	const ctx = { sessionManager: { getBranch: () => branch } };
	const turn = (calls: Call[], outcome = "completed", entries: Draft[] = []): Draft[] => {
		const content = [
			{ type: "text", text: "Checking." },
			...calls.map((call, index) => ({ type: "toolCall", id: `call-${index}`, ...call })),
		];
		const event = { type: "turn_end", outcome, entries, message: { role: "assistant", content }, toolResults: [] };
		const result = handlers.get("turn_end")?.(event, ctx) as { entries?: Draft[] } | undefined;
		const drafts = result?.entries ?? entries;
		branch.push(...drafts);
		return drafts;
	};
	const reminders = (drafts: Draft[]) => drafts.filter((draft) => draft.customType === "codemode-goal");
	return { branch, turn, reminders };
}

/** Whether a fresh session reminds after one turn that sent this script. */
function reminds(code: string): boolean {
	const s = session();
	return s.reminders(s.turn([script(code)])).length > 0;
}

void describe("codemode-goal", () => {
	void it("reminds once after a turn whose script has no goal line", () => {
		const s = session();
		const drafts = s.reminders(s.turn([script("const r = await tools.bash({ command: `ls` });\ntext(r.output);")]));
		assert.lengthOf(drafts, 1);
		assert.include(drafts[0], { type: "custom_message", customType: "codemode-goal", content: REMINDER, display: true });
		assert.isEmpty(s.reminders(s.turn([script("text(1);")])));
	});

	void it("reads the goal line from the comment lines that open the script", () => {
		for (const code of [
			"// @goal: Count failing tests under src/\nconst a = 1;",
			'// @options: {"max_output_tokens": 8000}\n// @goal: Read the config\nx();',
			"\n\n// Read the config first.\n//@goal: Find the config\nx();",
		]) {
			assert.isFalse(reminds(code), code);
		}
	});

	void it("does not count a late, empty, or block-comment goal", () => {
		for (const code of [
			"const a = 1;\n// @goal: Count failing tests",
			"// @goal:\nx();",
			"// @goal:   \nx();",
			"/* @goal: Count failing tests */\nx();",
			"// goal: Count failing tests\nx();",
			"",
		]) {
			assert.isTrue(reminds(code), JSON.stringify(code));
		}
	});

	void it("reminds when any script of the turn lacks the line", () => {
		const s = session();
		assert.lengthOf(s.reminders(s.turn([script("// @goal: Read the config\nx();"), script("y();")])), 1);
	});

	void it("ignores turns without codemode scripts", () => {
		const s = session();
		assert.isEmpty(s.reminders(s.turn([])));
		assert.isEmpty(s.reminders(s.turn([{ name: "bash", arguments: { command: "ls" } }])));
		assert.isEmpty(s.reminders(s.turn([{ name: "codemode", arguments: {} }])));
	});

	void it("adds a displayed custom message after the drafts other extensions proposed", () => {
		const s = session();
		const other: Draft = { type: "custom", customType: "other" };
		const drafts = s.turn([script("x();")], "completed", [other]);
		assert.lengthOf(drafts, 2);
		assert.strictEqual(drafts[0], other);
		assert.include(drafts[1], { type: "custom_message", customType: "codemode-goal", display: true });
	});

	void it("skips aborted and failed turns", () => {
		for (const outcome of ["aborted", "error"]) {
			const s = session();
			assert.isEmpty(s.turn([script("x();")], outcome), outcome);
			assert.lengthOf(s.reminders(s.turn([script("x();")])), 1, outcome);
		}
	});

	void it("follows the reminder on the session branch, not the extension runtime", () => {
		const first = session();
		assert.lengthOf(first.reminders(first.turn([script("x();")])), 1);
		const resumed = session(first.branch);
		assert.isEmpty(resumed.reminders(resumed.turn([script("x();")])));
		const fresh = session();
		assert.lengthOf(fresh.reminders(fresh.turn([script("x();")])), 1);
	});
});
