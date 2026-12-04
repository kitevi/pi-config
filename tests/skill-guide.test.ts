import { visibleWidth } from "@earendil-works/pi-tui";
import { assert } from "vitest";
import { describe, it } from "vitest";
import {
	collectSkillGuideEntries,
	loadSkillGuideConfig,
	parseSkillGuideConfig,
	registerSkillGuide,
	renderSkillGuideLines,
	shortenSkillSummary,
	type SkillGuideConfig,
} from "../extensions/skill-guide.ts";

const plainTheme = {
	bold: (text: string) => text,
	fg: (_color: string, text: string) => text,
};

// Wraps every styled span in escape codes, so a width check that counted them would fail.
const ansiTheme = {
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	fg: (_color: string, text: string) => `\x1b[38;5;75m${text}\x1b[39m`,
};

const config: SkillGuideConfig = {
	title: "Skill index",
	showOnStartup: true,
	maxSummaryLength: 30,
	hiddenSkills: [],
	pinnedSkills: ["demo-exec"],
	summaryOverrides: {
		"code-review": "Review a diff vs its spec.",
	},
};

const commands = [
	{
		name: "skill:improve-codebase-architecture",
		description: "Scan a codebase for deepening opportunities, then grill through one.",
		source: "skill",
		sourceInfo: {},
	},
	{
		name: "other-command",
		description: "Not a skill",
		source: "extension",
		sourceInfo: {},
	},
	{
		name: "skill:code-review",
		description: "A deliberately long upstream description that should be overridden.",
		source: "skill",
		sourceInfo: {},
	},
] as never[];

const lateSkill = {
	name: "skill:late-skill",
	description: "A skill that arrives after startup.",
	source: "skill",
	sourceInfo: {},
} as never;

interface HarnessState {
	appended: string[];
	// Set to mimic a reload or session replacement, which invalidates the extension's pi.
	stale: boolean;
	notifications: string[];
	widgets: number;
	messages: number;
	registered: string[];
	renderers: Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>;
	command: ((args: string, ctx: never) => Promise<void>) | undefined;
	handlers: Map<string, Array<(event: never, ctx: never) => unknown>>;
}

function harness(
	skillCommands: unknown[] = commands,
	mode = "tui",
	loadConfig: () => SkillGuideConfig = () => config,
): { state: HarnessState; ctx: never; emit: (event: string, payload: unknown) => Promise<void> } {
	const state: HarnessState = {
		appended: [],
		stale: false,
		notifications: [],
		widgets: 0,
		messages: 0,
		registered: [],
		renderers: new Map(),
		command: undefined,
		handlers: new Map(),
	};

	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) {
			state.handlers.set(event, [...(state.handlers.get(event) ?? []), handler]);
			return () => {};
		},
		registerCommand(name: string, definition: { handler: (args: string, ctx: never) => Promise<void> }) {
			state.registered.push(name);
			state.command = definition.handler;
		},
		registerEntryRenderer(customType: string, renderer: (entry: unknown, options: unknown, theme: unknown) => unknown) {
			state.renderers.set(customType, renderer);
		},
		appendEntry(customType: string) {
			state.appended.push(customType);
		},
		sendMessage() {
			state.messages += 1;
		},
		getCommands: () => {
			if (state.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			return skillCommands;
		},
	};

	const ctx = {
		mode,
		hasUI: true,
		ui: {
			notify(message: string) {
				state.notifications.push(message);
			},
			setWidget() {
				state.widgets += 1;
			},
		},
	} as never;

	registerSkillGuide(pi as never, loadConfig);

	const emit = async (event: string, payload: unknown): Promise<void> => {
		for (const handler of state.handlers.get(event) ?? []) {
			await handler(payload as never, ctx);
		}
	};

	return { state, ctx, emit };
}

const guideComponent = (state: HarnessState): { render: (width: number) => readonly string[] } => {
	const renderer = state.renderers.get("guide");
	assert.ok(renderer, "expected a guide entry renderer");
	return renderer({ customType: "guide" }, {}, plainTheme) as { render: (width: number) => readonly string[] };
};


void describe("skill guide config", () => {
	void it("applies defaults and accepts summary overrides", () => {
		const parsed = parseSkillGuideConfig({
			summaryOverrides: { "code-review": "Review a diff." },
		});

		assert.strictEqual(parsed.title, "Skills · when to use each");
		assert.strictEqual(parsed.showOnStartup, true);
		assert.strictEqual(parsed.maxSummaryLength, 30);
		assert.strictEqual(parsed.summaryOverrides["code-review"], "Review a diff.");
		assert.deepStrictEqual(parsed.hiddenSkills, []);
		assert.deepStrictEqual(parsed.pinnedSkills, []);
	});

	void it("keeps every configured summary a short when clause", () => {
		const configured = loadSkillGuideConfig();

		assert.strictEqual(configured.maxSummaryLength, 30);
		assert.deepStrictEqual(configured.hiddenSkills, ["fabric-*"]);
		assert.deepStrictEqual(configured.pinnedSkills, ["fabric-exec"]);
		for (const [skill, summary] of Object.entries(configured.summaryOverrides)) {
			assert.ok(summary.length <= 30, `${skill} summary is ${summary.length} characters`);
			assert.notMatch(summary, /[.!?]$/, `${skill} summary should complete "use it when", not end a sentence`);
		}
	});

	void it("rejects malformed display settings", () => {
		assert.throws(() => parseSkillGuideConfig({ maxSummaryLength: 12 }), /at least 24/);
		assert.throws(() => parseSkillGuideConfig({ summaryOverrides: [] }), /must be an object/);
		assert.throws(() => parseSkillGuideConfig({ hiddenSkills: "demo-*" }), /hiddenSkills/);
		assert.throws(() => parseSkillGuideConfig({ hiddenSkills: [""] }), /hiddenSkills/);
		assert.throws(() => parseSkillGuideConfig({ pinnedSkills: ["", "x"] }), /pinnedSkills/);
	});
});

void describe("skill guide entries", () => {
	void it.each([
		{ skill: "planning", summary: "a feature needs a plan first" },
		{ skill: "show-me", summary: "a picture would help" },
		{ skill: "tdd", summary: "a bug needs a test first" },
	])("shows $skill with the default guide summary", ({ skill, summary }) => {
		const entries = collectSkillGuideEntries(
			[
				{
					name: `skill:${skill}`,
					description: "Upstream skill description.",
					source: "skill",
					sourceInfo: {},
				},
			] as never[],
			loadSkillGuideConfig(),
		);

		assert.deepStrictEqual(entries, [
			{
				command: `/skill:${skill}`,
				skill,
				summary,
			},
		]);
	});

	void it("includes every skill command, sorts it, and uses configured overrides", () => {
		const entries = collectSkillGuideEntries(commands, config);

		assert.deepStrictEqual(
			entries.map((entry) => entry.command),
			["/skill:code-review", "/skill:improve-codebase-architecture"],
		);
		assert.strictEqual(entries[0]?.summary, "Review a diff vs its spec.");
		assert.strictEqual(entries[1]?.summary, "Scan a codebase for…");
	});

	void it("hides glob-matched skills but keeps pinned demo-exec", () => {
		const demoCommands = [
			{ name: "skill:demo-exec", description: "Run a script.", source: "skill", sourceInfo: {} },
			{ name: "skill:demo-guide", description: "Choose a workflow.", source: "skill", sourceInfo: {} },
			{ name: "skill:demo-swarm", description: "Coordinate actors.", source: "skill", sourceInfo: {} },
			{ name: "skill:code-review", description: "Review a diff.", source: "skill", sourceInfo: {} },
		] as never[];
		const hidden = { ...config, hiddenSkills: ["demo-*"] };

		assert.deepStrictEqual(
			collectSkillGuideEntries(demoCommands, hidden).map((entry) => entry.command),
			["/skill:code-review", "/skill:demo-exec"],
		);
	});

	void it("lists fabric-exec but none of pi-fabric's other skills", () => {
		const fabricCommands = [
				{ name: "skill:fabric-exec", description: "Run a program.", source: "skill", sourceInfo: {} },
				{ name: "skill:fabric-swarm", description: "Coordinate actors.", source: "skill", sourceInfo: {} },
				{ name: "skill:code-review", description: "Review a diff.", source: "skill", sourceInfo: {} },
			] as never[];
		const configured = loadSkillGuideConfig();

		assert.deepStrictEqual(
			collectSkillGuideEntries(fabricCommands, configured).map((entry) => entry.command),
			["/skill:code-review", "/skill:fabric-exec"],
		);
	});

	void it("lets an empty pin list hide demo-exec too", () => {
		const demoCommands = [
			{ name: "skill:demo-exec", description: "Run a script.", source: "skill", sourceInfo: {} },
		] as never[];
		const hidden = { ...config, hiddenSkills: ["demo-*"], pinnedSkills: [] };

		assert.deepStrictEqual(
			collectSkillGuideEntries(demoCommands, hidden).map((entry) => entry.command),
			[],
		);
	});

	void it("shortens long descriptions without cutting the final word in half", () => {
		const summary = shortenSkillSummary(
			"This description is intentionally much longer than the configured summary budget and keeps going.",
			48,
		);

		assert.ok(summary.endsWith("…"));
		assert.ok(summary.length <= 48);
		assert.notMatch(summary, /configur…$/);
	});
});

void describe("skill guide text", () => {
	const entries = collectSkillGuideEntries(commands, config);
	const rows = (lines: string[]): string[] => lines.filter((line) => line.startsWith("   ") && !line.startsWith("     "));

	void it("puts each skill on one row, names in a column and when text beside them, when the terminal fits", () => {
		const lines = renderSkillGuideLines(entries, config, plainTheme, 100);

		assert.strictEqual(lines[0], " Skill index");
		assert.deepStrictEqual(rows(lines), [
			`   code-review${" ".repeat(20)}Review a diff vs its spec.`,
			"   improve-codebase-architecture  Scan a codebase for…",
		]);
		const summaryColumns = entries.map((entry) => lines.find((line) => line.includes(entry.summary))?.indexOf(entry.summary));
		assert.strictEqual(new Set(summaryColumns).size, 1, "expected the when text to line up");
		assert.deepStrictEqual(lines.slice(-2), ["", " /skill:<name> runs one · /guide shows this again"]);
	});

	void it("stacks each when text under its name when the columns do not fit", () => {
		const lines = renderSkillGuideLines(entries, config, plainTheme, 40);
		const nameLine = lines.indexOf("   code-review");

		assert.ok(nameLine > 0, "expected the name alone on its line");
		assert.strictEqual(lines[nameLine + 1], "     Review a diff vs its spec.");
		assert.deepStrictEqual(lines.slice(-2), [" /skill:<name> runs one", " /guide shows this again"]);
	});

	void it("never renders a line wider than the terminal", () => {
		const many = collectSkillGuideEntries(
			[
				...commands,
				{
					name: "skill:a-skill-name-longer-than-a-small-terminal",
					description: "Supercalifragilisticexpialidocious words do not fit either.",
					source: "skill",
					sourceInfo: {},
				},
			] as never[],
			config,
		);

		for (let width = 1; width <= 120; width++) {
			for (const line of renderSkillGuideLines(many, config, ansiTheme, width)) {
				assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
			}
		}
	});

	void it("says so when no skill is loaded", () => {
		const lines = renderSkillGuideLines([], config, plainTheme, 100);

		assert.deepStrictEqual(lines, [
			" Skill index",
			"   no skills loaded",
			"",
			" /skill:<name> runs one · /guide shows this again",
		]);
	});
});

void describe("skill guide extension", () => {
	void it("inserts one chat entry at startup and never touches the widget layer", async () => {
		const { state, ctx, emit } = harness();

		await emit("session_start", { reason: "startup" });

		assert.deepStrictEqual(state.appended, ["guide"]);
		assert.deepStrictEqual(state.registered, ["guide"]);
		assert.strictEqual(state.widgets, 0);
		assert.strictEqual(state.messages, 0);
		assert.deepStrictEqual(state.notifications, []);

		// A prompt leaves the entry in the transcript: no hide handler is registered.
		await emit("input", { source: "interactive", text: "hello" });
		assert.deepStrictEqual(state.appended, ["guide"]);
		assert.strictEqual(state.handlers.has("input"), false);
		assert.deepStrictEqual(state.notifications, []);

		await state.command?.("", ctx);
		assert.deepStrictEqual(state.appended, ["guide", "guide"]);
	});

	void it("only inserts on startup, never on resume, fork, new, or reload", async () => {
		const { state, emit } = harness();

		for (const reason of ["resume", "fork", "new", "reload"]) {
			await emit("session_start", { reason });
		}

		assert.deepStrictEqual(state.appended, []);
	});

	void it("inserts nothing when showOnStartup is off but still answers /guide", async () => {
		const { state, ctx, emit } = harness(commands, "tui", () => ({ ...config, showOnStartup: false }));

		await emit("session_start", { reason: "startup" });
		assert.deepStrictEqual(state.appended, []);

		await state.command?.("", ctx);
		assert.deepStrictEqual(state.appended, ["guide"]);
	});

	void it("inserts nothing outside the TUI", async () => {
		const { state, emit } = harness(commands, "print");

		await emit("session_start", { reason: "startup" });

		assert.deepStrictEqual(state.appended, []);
	});

	void it("renders skills that load after startup without another command", async () => {
		const skillCommands = [...commands];
		const { state, emit } = harness(skillCommands);

		await emit("session_start", { reason: "startup" });
		const component = guideComponent(state);

		const hasLateSkill = (): boolean => component.render(100).some((line) => line.startsWith("   late-skill "));
		assert.strictEqual(hasLateSkill(), false);

		skillCommands.push(lateSkill);
		assert.strictEqual(hasLateSkill(), true);
	});

	void it("keeps drawing the last list after a replacement invalidates pi", async () => {
		const { state, emit } = harness();

		await emit("session_start", { reason: "startup" });
		const component = guideComponent(state);
		assert.ok(component.render(100).some((line) => line.includes("code-review ")));

		// pi keeps drawing entries built before the swap, whose pi now throws on every call.
		state.stale = true;

		const lines = component.render(100);
		assert.ok(lines.some((line) => line.includes("code-review ")));
	});

	void it("reports a malformed config instead of inserting an entry", async () => {
		const { state, emit } = harness(commands, "tui", () => {
			throw new Error("maxSummaryLength must be an integer of at least 24");
		});

		await emit("session_start", { reason: "startup" });

		assert.deepStrictEqual(state.appended, []);
		assert.match(state.notifications[0] ?? "", /config error: maxSummaryLength/);
	});
});
