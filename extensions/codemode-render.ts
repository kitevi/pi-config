/**
 * Codemode rows that lead with what a script is for. Collapsed, a script that opens with `// @options:` or
 * `// @goal:` shows only those lines, nested calls show their main argument instead of argument JSON, and a failed
 * script's error leads the output preview. Pi's own codemode renderer still draws every part of the row and the
 * whole expanded view, so highlighting, timers, costs and keybinding hints stay pi's. Display only: tool results
 * and model context never change.
 *
 * Pi highlights the whole script for its collapsed preview, again on every streamed chunk; highlighting only the
 * directive lines makes collapsed rows cheaper to draw than pi's own.
 */
import { type CodemodeToolDetails, type ExtensionAPI, highlightCode, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";

type Renderers = Required<Pick<ToolRenderers, "renderCall" | "renderResult">>;
type RenderCall = Renderers["renderCall"];
type RenderResult = Renderers["renderResult"];
type Theme = Parameters<RenderCall>[1];
type CallContext = Parameters<RenderCall>[2];
type Result = Parameters<RenderResult>[0];
type ResultContext = Parameters<RenderResult>[3];
type Content = Result["content"];

/** Pi accepts `// @options:` only as the first line, so the goal line follows it. */
const DIRECTIVE = /^\s*\/\/\s*@(?:options|goal)\b/;
/** At most this many leading directive lines are shown. */
const HEAD_LINES = 3;
/** Pi's collapsed result lists only the last 8 nested calls. */
const COLLAPSED_CALLS = 8;
/** The first of these that is a non-empty string names the call. */
const MAIN_ARGS = ["command", "pattern", "query", "url", "path", "file_path", "name", "script"];
/** Other string arguments show as `key=value` only when this short. */
const SHORT_STRING = 24;
/** Pi cuts nested-call arguments at 200 characters with "...", which leaves invalid JSON. */
const CUT_MAIN_ARG = /^\{"(?:command|pattern|query|url|path|file_path|name|script)":"((?:[^"\\]|\\.)*)/;
const SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const SCRIPT_ERROR = "Script error:\n";

/** The script's leading directive lines and how many lines they leave out, or undefined when it has none. */
export function scriptHead(code: string): { head: string; hidden: number } | undefined {
	const text = code.trimEnd();
	const lines: string[] = [];
	let start = 0;
	while (lines.length < HEAD_LINES) {
		const end = text.indexOf("\n", start);
		const line = text.slice(start, end === -1 ? text.length : end).replace(/\r$/, "");
		if (!DIRECTIVE.test(line)) break;
		lines.push(line);
		if (end === -1) break;
		start = end + 1;
	}
	if (lines.length === 0) return undefined;
	let total = 1;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) total++;
	return { head: lines.join("\n"), hidden: total - lines.length };
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function unescapeJson(text: string): string {
	try {
		return JSON.parse(`"${text}"`) as string;
	} catch {
		return text;
	}
}

/** `{"path":"a.md","offset":1}` becomes `a.md · offset=1`; anything unrecognized stays as it was. */
export function summarizeArgs(raw: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		const cut = CUT_MAIN_ARG.exec(raw.endsWith("...") ? raw.slice(0, -3) : raw)?.[1];
		return cut === undefined ? raw : `${oneLine(unescapeJson(cut))} …`;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
	const args = parsed as Record<string, unknown>;
	const main = MAIN_ARGS.find((key) => {
		const value = args[key];
		return typeof value === "string" && value.trim() !== "";
	});
	const parts = main === undefined ? [] : [oneLine(String(args[main]))];
	for (const [key, value] of Object.entries(args)) {
		if (parts.length >= 3) break;
		if (key === main) continue;
		if (typeof value === "number" || typeof value === "boolean") parts.push(`${key}=${value}`);
		else if (typeof value === "string" && value.length <= SHORT_STRING && !value.includes("\n")) parts.push(`${key}=${value}`);
		else if (Array.isArray(value)) parts.push(`${key}[${value.length}]`);
	}
	return parts.length > 0 ? parts.join(" · ") : raw;
}

/** Moves pi's trailing "Script error:" text right after the header, so the collapsed preview starts with it. */
export function errorFirst(content: Content): Content {
	const start = content[0]?.type === "text" && SCRIPT_HEADER.test(content[0].text) ? 1 : 0;
	for (let index = content.length - 1; index >= start; index--) {
		const item = content[index];
		if (item?.type !== "text") continue;
		const at = item.text.lastIndexOf(SCRIPT_ERROR);
		if (at === -1) continue;
		if (at === 0 && index === start) return content;
		const error = at === 0 ? item : { ...item, text: item.text.slice(at) };
		const before = at === 0 ? [] : [{ ...item, text: item.text.slice(0, at).replace(/\n+$/, "") }];
		return [...content.slice(0, start), error, ...content.slice(start, index), ...before, ...content.slice(index + 1)];
	}
	return content;
}

/** Pi's renderer returns a Container; anything else is wrapped so the extra line still shows. */
function withLine(component: Component, line: Component): Component {
	if (component instanceof Container) {
		component.addChild(line);
		return component;
	}
	const box = new Container();
	box.addChild(component);
	box.addChild(line);
	return box;
}

function moreLines(theme: Theme, context: CallContext, hidden: number): string {
	const lead = theme.fg("muted", `... (${hidden} more line${hidden === 1 ? "" : "s"},`);
	return `${lead} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

function summaryCache(context: ResultContext): Map<string, string> {
	const state = context.state as { codemodeArgSummaries?: Map<string, string> };
	state.codemodeArgSummaries ??= new Map();
	return state.codemodeArgSummaries;
}

function collapsed(result: Result, context: ResultContext): Result {
	const details = result.details as CodemodeToolDetails | undefined;
	const calls = details?.calls ?? [];
	const content = context.isError ? errorFirst(result.content) : result.content;
	if (calls.length === 0) return content === result.content ? result : { ...result, content };
	const cache = summaryCache(context);
	const from = Math.max(0, calls.length - COLLAPSED_CALLS);
	const shown = calls.slice(from).map((call) => {
		let args = cache.get(call.args);
		if (args === undefined) {
			args = summarizeArgs(call.args);
			cache.set(call.args, args);
		}
		return { ...call, args };
	});
	return { ...result, content, details: { ...details, calls: [...calls.slice(0, from), ...shown] } };
}

/** Pi's codemode renderers with the collapsed view changed; the expanded view is pi's own. */
export function wrapCodemodeRenderers(base: Renderers): Renderers {
	return {
		renderCall(args, theme, context) {
			const code: unknown = (args as { code?: unknown } | undefined)?.code;
			const head = context.expanded || typeof code !== "string" ? undefined : scriptHead(code);
			if (head === undefined) return base.renderCall(args, theme, context);
			// With an empty script, pi's renderer draws only the title and still starts the row's timer. The directive lines
			// are highlighted here, so pi's highlighter keeps caching the full script for the expanded view.
			const title = base.renderCall({ ...(args as Record<string, unknown>), code: "" }, theme, context);
			const lines = highlightCode(head.head.replace(/\t/g, "   "), "javascript").join("\n");
			const more = head.hidden > 0 ? `\n${moreLines(theme, context, head.hidden)}` : "";
			return withLine(title, new Text(lines + more, 0, 0));
		},
		renderResult(result, options, theme, context) {
			return base.renderResult(options.expanded ? result : collapsed(result, context), options, theme, context);
		},
	};
}

export default function codemodeRender(pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		const base = next();
		if (toolName !== "codemode" || !base?.renderCall || !base.renderResult) return base;
		return { ...base, ...wrapCodemodeRenderers({ renderCall: base.renderCall, renderResult: base.renderResult }) };
	});
}
