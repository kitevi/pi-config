import { strict as assert } from "node:assert";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { keyHint, keyText, type ToolRendererResolver, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { describe, it } from "vitest";
import codemodeRender, { errorFirst, scriptHead, summarizeArgs, wrapCodemodeRenderers } from "../extensions/codemode-render.ts";

type Renderers = Required<Pick<ToolRenderers, "renderCall" | "renderResult">>;
type RenderTheme = Parameters<Renderers["renderCall"]>[1];
type RenderContext = Parameters<Renderers["renderResult"]>[3];
type Result = Parameters<Renderers["renderResult"]>[0];

// The wrapper is checked against pi's own codemode renderer from the installed package.
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const piDist = await realpath(join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist"));

async function piModule<T>(path: string): Promise<T> {
	return (await import(pathToFileURL(join(piDist, path)).href)) as T;
}

const { codemodeRenderers: piRenderers } = await piModule<{ codemodeRenderers: Renderers }>(
	"extensions/codemode/renderer.js",
);
const { initTheme, theme } = await piModule<{
	initTheme: (name: string, watch: boolean) => void;
	theme: RenderTheme;
}>("modes/interactive/theme/theme.js");
initTheme("dark", false);
const ours = wrapCodemodeRenderers(piRenderers);

const ANSI = /\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g;

function lines(component: Component, width = 100): string[] {
	return component.render(width).map((line) => line.replace(ANSI, "").trimEnd());
}

function context(overrides: Partial<RenderContext> = {}): RenderContext {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate: () => undefined,
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: 1200,
		outputPad: 1,
		keyHint,
		keyText,
		...overrides,
	};
}

/** Pi's nested-call argument preview: JSON cut at 200 characters with "...". */
function previewArgs(args: object): string {
	const json = JSON.stringify(args);
	return json.length > 200 ? `${json.slice(0, 197)}...` : json;
}

const GOAL_LINES = ['// @options: {"max_output_tokens": 8000}', "// @goal: Count failing tests under src/"];
const SCRIPT = [
	...GOAL_LINES,
	'const files = await tools.find({ pattern: "**/*.test.ts", path: "src" });',
	...Array.from({ length: 21 }, (_, n) => `text("line ${n}");`),
].join("\n");

const calls = [
	...Array.from({ length: 10 }, (_, n) => ({
		id: `call-1/${n}`,
		name: "read",
		args: previewArgs({ path: `src/file${n}.ts` }),
		status: "ok" as const,
		durationMs: 4,
	})),
	{ id: "call-1/10", name: "grep", args: previewArgs({ pattern: "TODO", path: "src", glob: "*.ts" }), status: "ok" as const, durationMs: 4 },
	{
		id: "call-1/11",
		name: "edit",
		args: previewArgs({ path: "extensions/meter.ts", edits: [{ oldText: "a".repeat(300), newText: "b" }] }),
		status: "ok" as const,
		durationMs: 4,
	},
];

const header = (status: "completed" | "failed") => ({
	type: "text" as const,
	text: `Script ${status}\nWall time 1.2 seconds\nOutput:\n`,
});
const output = { type: "text" as const, text: Array.from({ length: 6 }, (_, n) => `out ${n}`).join("\n") };
const meter = { type: "text" as const, text: "\n[pi meter: context 41.8K of 1M (4%)]" };
const completed: Result = { content: [header("completed"), output, meter], details: { calls } };
const failed: Result = {
	content: [header("failed"), { type: "text", text: `${output.text}\nScript error:\nTypeError: boom` }, meter],
	details: { calls },
};

void describe("codemode-render helpers", () => {
	void it("keeps the leading @options and @goal lines and counts the rest", () => {
		assert.deepEqual(scriptHead(SCRIPT), { head: GOAL_LINES.join("\n"), hidden: 22 });
		assert.deepEqual(scriptHead("// @goal: Read the config\nx();\n\n\n"), { head: "// @goal: Read the config", hidden: 1 });
	});

	void it("leaves scripts that do not open with a directive to pi", () => {
		assert.equal(scriptHead("const a = 1;\n// @goal: late"), undefined);
		assert.equal(scriptHead("// a plain comment\nx();"), undefined);
	});

	void it("names a nested call by its main argument", () => {
		assert.equal(summarizeArgs(previewArgs({ path: "src/a.ts", offset: 1, limit: 80 })), "src/a.ts · offset=1 · limit=80");
		assert.equal(summarizeArgs(previewArgs({ pattern: "TODO", path: "src", glob: "*.ts" })), "TODO · path=src · glob=*.ts");
		assert.equal(summarizeArgs(previewArgs({ command: "git status\n  --short", timeout: 60 })), "git status --short · timeout=60");
		assert.equal(summarizeArgs(previewArgs({ path: "notes.md", content: "x".repeat(100) })), "notes.md");
		assert.equal(summarizeArgs(previewArgs({ script: 'await page.goto("x");\nreturn 1;', timeout: 5 })), 'await page.goto("x"); return 1; · timeout=5');
	});

	void it("keeps the main argument when pi cut the arguments", () => {
		const edit = previewArgs({ path: "extensions/meter.ts", edits: [{ oldText: "a".repeat(300) }] });
		assert.equal(summarizeArgs(edit), "extensions/meter.ts …");
		assert.equal(summarizeArgs(previewArgs({ command: "x".repeat(300) })), `${"x".repeat(185)} …`);
	});

	void it("leaves arguments it does not recognize as they were", () => {
		for (const raw of ["anthropic/claude-haiku-5-5", "{}", '["a"]', "null"]) assert.equal(summarizeArgs(raw), raw);
	});

	void it("moves a script error to the top of the output", () => {
		const texts = errorFirst(failed.content).map((item) => (item.type === "text" ? item.text : item.type));
		assert.deepEqual(texts, [header("failed").text, "Script error:\nTypeError: boom", output.text, meter.text]);
	});

	void it("leaves output without a trailing script error as it was", () => {
		assert.equal(errorFirst(completed.content), completed.content);
		const leading = [header("failed"), { type: "text" as const, text: "Script error:\nboom" }];
		assert.equal(errorFirst(leading), leading);
	});
});

void describe("codemode-render through pi's renderer", () => {
	void it("shows only the directive lines of a collapsed script", () => {
		const rows = lines(ours.renderCall({ code: SCRIPT }, theme, context({ args: { code: SCRIPT } })));
		assert.deepEqual(rows.slice(0, 3), ["codemode", ...GOAL_LINES]);
		assert.match(rows[3] ?? "", /^\.\.\. \(22 more lines, .*to expand\)$/);
		assert.equal(rows.length, 4, rows.join("\n"));
	});

	void it("draws a script without directives exactly like pi", () => {
		const code = "const a = 1;\ntext(a);";
		const draw = (renderers: Renderers) => lines(renderers.renderCall({ code }, theme, context({ args: { code } })));
		assert.deepEqual(draw(ours), draw(piRenderers));
	});

	void it("leaves the expanded view to pi", () => {
		const call = (renderers: Renderers) =>
			lines(renderers.renderCall({ code: SCRIPT }, theme, context({ args: { code: SCRIPT }, expanded: true })));
		assert.deepEqual(call(ours), call(piRenderers));
		for (const [result, isError] of [
			[completed, false],
			[failed, true],
		] as const) {
			const draw = (renderers: Renderers) =>
				lines(renderers.renderResult(result, { expanded: true, isPartial: false }, theme, context({ isError })));
			assert.deepEqual(draw(ours), draw(piRenderers));
		}
	});

	void it("names the nested calls pi lists", () => {
		const rows = lines(ours.renderResult(completed, { expanded: false, isPartial: false }, theme, context()));
		const shown = rows.join("\n");
		assert.ok(rows.some((row) => /^\.\.\. \(4 earlier calls,/.test(row)), shown);
		assert.ok(rows.some((row) => row.startsWith("✓ read src/file9.ts 4ms")), shown);
		assert.ok(rows.some((row) => row.startsWith("✓ grep TODO · path=src · glob=*.ts")), shown);
		assert.ok(rows.some((row) => row.startsWith("✓ edit extensions/meter.ts …")), shown);
		assert.ok(!shown.includes('{"'), shown);
	});

	void it("starts a failed script's output with its error", () => {
		const rows = lines(ours.renderResult(failed, { expanded: false, isPartial: false }, theme, context({ isError: true })));
		const at = rows.indexOf("Script error:");
		assert.ok(at >= 0, rows.join("\n"));
		assert.equal(rows[at + 1], "TypeError: boom");
		assert.ok(rows.indexOf("out 0") > at, rows.join("\n"));
	});

	void it("keeps pi's row timer", () => {
		const row = context({ args: { code: SCRIPT }, isPartial: true, durationMs: undefined });
		ours.renderCall({ code: SCRIPT }, theme, row);
		const empty: Result = { content: [], details: { calls: [] } };
		const running = lines(ours.renderResult(empty, { expanded: false, isPartial: true }, theme, row));
		assert.ok(running.some((line) => line.startsWith("Elapsed ")), running.join("\n"));
		const final = { ...row, isPartial: false, durationMs: 1200 };
		const done = lines(ours.renderResult(completed, { expanded: false, isPartial: false }, theme, final));
		assert.ok(done.includes("Took 1.2s"), done.join("\n"));
	});

	void it("wraps the codemode renderers and nothing else", () => {
		const registered: ToolRendererResolver[] = [];
		codemodeRender({ registerToolRenderer: (resolver: ToolRendererResolver) => registered.push(resolver) } as never);
		const resolver = registered[0];
		assert.ok(resolver);
		assert.equal(resolver("bash", () => piRenderers), piRenderers);
		assert.equal(resolver("codemode", () => undefined), undefined);
		const wrapped = resolver("codemode", () => piRenderers);
		assert.notEqual(wrapped, piRenderers);
		assert.equal(typeof wrapped?.renderCall, "function");
	});
});
