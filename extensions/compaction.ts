/**
 * Compaction
 *
 * Pi's compaction with three additions.
 *
 * 1. The summary is written by the model that `~/.pi/agent/compaction.json`
 *    names (`provider` and `model`), not by the model running the session.
 *    The extension hands pi's preparation to pi's own `compact()`, so pi still
 *    picks the cut point (`compaction.keepRecentTokens` in settings.json),
 *    writes the structured summary, updates the previous one, summarizes a
 *    split turn and lists the files touched. When the file is unusable, the
 *    model is unknown, or the request fails, the session model writes the
 *    summary through the same steps, with a notice in the chat. Pi's own
 *    summarizer takes over when the file is absent, and as the last resort
 *    when the session model fails too, so a summary model that is down, or a
 *    fault in these steps, does not stop a compaction.
 * 2. Compaction starts when the agent settles with SETTLE_COMPACT_TOKENS or
 *    more in context, so it lands between tasks instead of in the middle of
 *    one. A run that was aborted or ended in a provider error, and a run with
 *    queued messages behind it, is left alone. Pi's own threshold
 *    (`contextWindow - reserveTokens`) still fires mid-run as the safety net
 *    when a single task outgrows the remaining headroom.
 * 3. Every checkpoint also carries a bounded source anchor rebuilt from the
 *    raw user messages, and the `session_recall` tool searches the raw branch
 *    for exact details that a summary dropped, leaving its own calls and
 *    results out of the search. The anchor is not part of the previous summary
 *    the model updates, so repeated compactions do not rewrite it.
 *
 * Every compaction reaches the summary hook, whether it comes from `/compact`,
 * the settle rule above, pi's threshold, or overflow recovery.
 *
 * The notice of a fallback is an entry in the chat, as skill-guide's guide is,
 * not a `notify` line: pi redraws the chat from the session's entries when a
 * compaction finishes, which wipes a line `notify` printed while it ran. Custom
 * entries do not participate in LLM context, so the model never sees the notice,
 * and it stays in scrollback and in resumed sessions. Its text is stored in the
 * entry because the reason cannot be worked out again later. Only the TUI draws
 * entries, so other modes get a `notify` instead.
 *
 * Sources behind the anchor and recall design:
 *
 * - Pi's compaction and codemode: node_modules/@earendil-works/pi-coding-agent/docs/{compaction,codemode}.md,
 *   dist/core/compaction/*, dist/core/nested-tool-calls.*
 * - pi-longhaul, https://github.com/lobo235/pi-longhaul: bounded world state and
 *   evidence-checked diffs; rejected because it does not observe codemode's nestedCalls.
 * - pi-vcc, https://github.com/buihongduc132/pi-vcc: deterministic capped sections
 *   and raw-history recall.
 * - vcc-hybrid, https://github.com/choam2426/vcc-hybrid: bounded evidence index and recall.
 * - transparent-compact-pi, https://github.com/felixwoolford/transparent-compact-pi:
 *   verbatim mechanical compaction for lightweight models.
 * - Pydantic AI harness, https://github.com/pydantic/pydantic-ai-harness: anchored
 *   previous-summary updates instead of summaries of summaries.
 * - arXiv:2610.31778, https://arxiv.org/abs/2610.31778: compaction can silently drop
 *   task constraints, and no tested method clearly beats self-summarization.
 * - arXiv:2611.39334, https://arxiv.org/abs/2611.39334: recover lost details from a
 *   searchable record instead of relying on a long context.
 * - arXiv:2610.20116, https://arxiv.org/abs/2610.20116: transparent verbatim
 *   compaction improves fact and commitment retention for lightweight models.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	FileOperations,
	SessionBeforeCompactEvent,
	SessionEntry,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { compact, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

export const SETTLE_COMPACT_TOKENS = 100_000;

/** Hard bounds, in characters, on what this extension writes into a checkpoint and returns from recall. */
export const SUMMARY_MAX_CHARS = 24_000;
export const ANCHOR_MAX_CHARS = 12_000;
export const ANCHOR_ORIGINAL_MAX_CHARS = 6_000;
export const ANCHOR_MESSAGE_MAX_CHARS = 2_000;
export const RECALL_MAX_CHARS = 8_000;
const FILE_LIST_MAX_PATHS = 200;
const FILE_LIST_MAX_CHARS = 4_000;
const RECALL_SEARCH_RESULTS = 8;
const RECALL_SNIPPET_CHARS = 240;
const RECALL_QUERY_CONTEXT_CHARS = 200;

/** The tool this extension registers, and the name under which the session records calls to it. */
const RECALL_TOOL = "session_recall";

const ANCHOR_OPEN = "<pi-compaction-anchor>";
const ANCHOR_CLOSE = "</pi-compaction-anchor>";
const SUMMARY_TRUNCATED = "\n\n[... middle of the summary was omitted; use session_recall to recover exact details ...]\n\n";

/** A failed summary request is retried twice before pi's own summarizer takes over. */
const SUMMARY_RETRY = { enabled: true, maxRetries: 2, baseDelayMs: 2_000 };

export interface SummaryModel {
	provider: string;
	model: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isName = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Reads `compaction.json`: `undefined` when it does not exist, an error naming the file when it is unusable. */
export async function readSummaryModel(path: string): Promise<SummaryModel | undefined> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(path, "utf-8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`${path}: ${messageOf(error)}`);
	}
	const { provider, model } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
	if (!isName(provider) || !isName(model)) throw new Error(`${path} must hold a "provider" and a "model" string`);
	return { provider: provider.trim(), model: model.trim() };
}

const listed = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

type MessageEntry = Extract<SessionEntry, { type: "message" }>;
type ContextEdit = Extract<SessionEntry, { type: "context_edit" }>;
type MessageRecord = {
	role?: unknown;
	content?: unknown;
	toolName?: unknown;
	toolCallId?: unknown;
	nestedCalls?: unknown;
};

/** The original task or a user message that compaction folded away. */
type Excerpt = { id: string; text: string };
type IndexedEntry = { id: string; role: string; text: string; lower: string };
interface RecallParams {
	query?: string;
	entryId?: string;
	offset?: number;
}

const ANCHOR_INTRO =
	"These are source excerpts from the user, not a rewritten summary. Later user messages override earlier ones. " +
	"Use them to check the summary; do not restart completed work. If messages were omitted, an old rule may have been changed: search before relying on it.";
const ANCHOR_RECALL =
	"For an exact path, command, error, value, or earlier decision not shown here, call session_recall with query or entryId before saying it is unavailable.";

function contentBlocks(content: unknown): Record<string, unknown>[] {
	if (!Array.isArray(content)) return [];
	return content.filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null);
}

/** Text blocks only; images and thinking carry no searchable text. */
function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of contentBlocks(content)) {
		if (block["type"] === "text" && typeof block["text"] === "string") parts.push(block["text"]);
	}
	return parts.join("\n");
}

function latestContextEdits(entries: readonly SessionEntry[]): Map<string, ContextEdit> {
	const edits = new Map<string, ContextEdit>();
	for (const entry of entries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	return edits;
}

/** The message an entry contributes after append-only context edits. */
function effectiveMessage(entry: MessageEntry, edits: ReadonlyMap<string, ContextEdit>): MessageRecord | undefined {
	const edit = edits.get(entry.id);
	if (edit?.replacement === null) return undefined;
	const message = entry.message as unknown as MessageRecord;
	return edit ? { ...message, content: edit.replacement.content } : message;
}

/** Pi expands `/skill:name args` into this block, followed by the arguments the user typed. */
const SKILL_BLOCK = /^<skill\b[^>]*>\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;
const REMINDER = /^<system-reminder>[\s\S]*<\/system-reminder>$/;

/** The part of a user message that the user wrote. */
function typedText(content: unknown): string {
	const text = textOfContent(content).trim();
	if (REMINDER.test(text)) return "";
	const skill = SKILL_BLOCK.exec(text);
	return skill ? (skill[1] ?? "").trim() : text;
}

function shortJson(value: unknown, maxChars = 1_000): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		text = String(value);
	}
	return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function nestedCallsOf(message: MessageRecord): Record<string, unknown>[] {
	const nested = message.nestedCalls;
	if (typeof nested !== "object" || nested === null) return [];
	const calls = (nested as { calls?: unknown }).calls;
	return Array.isArray(calls)
		? calls.filter((call): call is Record<string, unknown> => typeof call === "object" && call !== null)
		: [];
}

/**
 * Text a raw message contributes to the recall index, including tool-call
 * metadata, except for the tool calls `skipCall` names and the nested calls
 * that went to `session_recall`.
 */
function messageSearchText(message: MessageRecord, skipCall: (call: Record<string, unknown>) => boolean): string {
	const parts: string[] = [];
	const text = textOfContent(message.content);
	if (text) parts.push(text);

	if (message.role === "assistant") {
		for (const block of contentBlocks(message.content)) {
			if (block["type"] !== "toolCall" || skipCall(block)) continue;
			const name = typeof block["name"] === "string" ? block["name"] : "tool";
			parts.push(`Tool call: ${name}(${shortJson(block["arguments"])})`);
		}
	} else if (message.role === "toolResult") {
		if (typeof message.toolName === "string") parts.push(`Tool: ${message.toolName}`);
		for (const call of nestedCallsOf(message)) {
			if (call["name"] === RECALL_TOOL) continue;
			const name = typeof call["name"] === "string" ? call["name"] : "tool";
			const args =
				call["arguments"] === undefined
					? `<arguments omitted${typeof call["argumentsBytes"] === "number" ? `, ${call["argumentsBytes"]} bytes` : ""}>`
					: shortJson(call["arguments"]);
			const status = typeof call["status"] === "string" ? call["status"] : "unknown";
			const error = typeof call["error"] === "string" && call["error"] ? ` error=${call["error"]}` : "";
			parts.push(`Nested tool call: ${name}(${args}) status=${status}${error}`);
		}
	}
	return parts.join("\n");
}

/**
 * Keeps the start and end of `text`, cutting at line breaks where it can, with
 * `marker` in the middle. The result is at most `maxChars` long; `marker` must be
 * shorter than that.
 */
export function capMiddle(text: string, maxChars: number, marker: string): string {
	if (text.length <= maxChars) return text;
	const budget = maxChars - marker.length;
	const headBudget = Math.ceil(budget / 2);
	const tailBudget = Math.floor(budget / 2);
	let head = text.slice(0, headBudget);
	const headBreak = head.lastIndexOf("\n");
	if (headBreak >= Math.floor(headBudget / 2)) head = head.slice(0, headBreak + 1);
	let tail = text.slice(text.length - tailBudget);
	const tailBreak = tail.indexOf("\n");
	if (tailBreak >= 0 && tailBreak <= Math.floor(tailBudget / 2)) tail = tail.slice(tailBreak + 1);
	return head + marker + tail;
}

const quote = (text: string): string =>
	text
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");

/**
 * The first user message on the branch wherever the cut falls, then the user
 * messages before the cut, oldest first. A repeated message such as "continue"
 * keeps only its newest entry.
 */
function userExcerpts(branchEntries: readonly SessionEntry[], firstKeptEntryId: string): Excerpt[] {
	const edits = latestContextEdits(branchEntries);
	const cut = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
	const foldedEnd = cut >= 0 ? cut : branchEntries.length;
	let original: Excerpt | undefined;
	const later = new Map<string, Excerpt>();

	for (let position = 0; position < branchEntries.length; position++) {
		const entry = branchEntries[position];
		if (entry?.type !== "message") continue;
		const message = effectiveMessage(entry, edits);
		if (message?.role !== "user") continue;
		const text = typedText(message.content);
		if (!text) continue;
		if (!original) {
			original = { id: entry.id, text };
		} else if (position < foldedEnd && text !== original.text) {
			later.delete(text);
			later.set(text, { id: entry.id, text });
		}
	}
	return original ? [original, ...later.values()] : [];
}

function renderExcerpt({ id, text }: Excerpt, tag: "original-task" | "user-message"): string {
	const maxChars = tag === "original-task" ? ANCHOR_ORIGINAL_MAX_CHARS : ANCHOR_MESSAGE_MAX_CHARS;
	const capped = capMiddle(text, maxChars, `\n\n[... middle omitted; fetch entry ${id} with session_recall ...]\n\n`);
	return `<${tag} entry="${id}">\n${quote(capped)}\n</${tag}>`;
}

function renderAnchor(blocks: readonly string[], omitted: number): string {
	const omission =
		omitted > 0
			? [`<omitted count="${omitted}">Older user messages were omitted to keep this anchor bounded. Use session_recall to search them.</omitted>`]
			: [];
	return [ANCHOR_OPEN, ANCHOR_INTRO, ...blocks, ...omission, `<recall>${ANCHOR_RECALL}</recall>`, ANCHOR_CLOSE].join("\n");
}

/**
 * A source-backed anchor: the original task plus the user messages that
 * compaction folded away. It is rebuilt from raw entries every time, never
 * copied from the previous summary. Over budget, it keeps the original task and
 * the newest messages that fit.
 */
export function buildAnchor(branchEntries: readonly SessionEntry[], firstKeptEntryId: string): string {
	const [original, ...later] = userExcerpts(branchEntries, firstKeptEntryId);
	const head = original ? [renderExcerpt(original, "original-task")] : [];
	const blocks = later.map((excerpt) => renderExcerpt(excerpt, "user-message"));

	const everything = renderAnchor([...head, ...blocks], 0);
	if (everything.length <= ANCHOR_MAX_CHARS) return everything;

	// Room is what the original task and the omitted line leave; each block also costs its line break.
	let room = ANCHOR_MAX_CHARS - renderAnchor(head, blocks.length).length;
	const kept: string[] = [];
	for (const block of blocks.toReversed()) {
		if (block.length + 1 > room) continue;
		kept.push(block);
		room -= block.length + 1;
	}
	return renderAnchor([...head, ...kept.toReversed()], blocks.length - kept.length);
}

/**
 * Removes every anchor from a summary, wherever it sits. A marker counts only
 * as a whole line: the anchor quotes user text line by line, so a message that
 * mentions a marker can neither end the anchor early nor hide it.
 */
export function stripAnchor(summary: string): string {
	let result = summary;
	for (;;) {
		const lines = result.split("\n");
		const open = lines.lastIndexOf(ANCHOR_OPEN);
		const close = open < 0 ? -1 : lines.indexOf(ANCHOR_CLOSE, open);
		if (close < 0) return result;
		const before = lines.slice(0, open).join("\n").replace(/\n+$/, "");
		const after = lines.slice(close + 1).join("\n").replace(/^\n+/, "");
		result = before + (before && after ? "\n\n" : "") + after;
	}
}

/** Pi's file-list suffix, which `compact()` appends to every summary. */
function formatFileOperations(readFiles: readonly string[], modifiedFiles: readonly string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

function detailsOf(value: unknown): { readFiles: string[]; modifiedFiles: string[] } {
	const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	return { readFiles: listed(record["readFiles"]), modifiedFiles: listed(record["modifiedFiles"]) };
}

/**
 * Split pi's generated file suffix from the model's prose. If pi's format
 * changes, the whole summary stays in the body and no duplicate block is
 * appended.
 */
function splitFileSuffix(summary: string, details: unknown): { body: string; recognized: boolean } {
	const { readFiles, modifiedFiles } = detailsOf(details);
	const suffix = formatFileOperations(readFiles, modifiedFiles);
	if (suffix && summary.endsWith(suffix)) return { body: summary.slice(0, -suffix.length), recognized: true };
	return { body: summary, recognized: !/<(?:read|modified)-files>/.test(summary) };
}

function capPaths(paths: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	let chars = 0;
	for (const path of paths) {
		if (seen.has(path)) continue;
		if (result.length >= FILE_LIST_MAX_PATHS) break;
		const added = path.length + (result.length > 0 ? 1 : 0);
		if (chars + added > FILE_LIST_MAX_CHARS) continue;
		seen.add(path);
		result.push(path);
		chars += added;
	}
	return result;
}

/**
 * Pi sorts the lists it stores alphabetically, so a cut would keep the first
 * paths alphabetically. Putting this compaction's own paths first keeps them.
 * As in pi's own lists, a file modified in any compaction is listed as modified
 * only, also when the cap cut it from that list.
 */
function capCompactionDetails(
	details: unknown,
	current: FileOperations,
): { readFiles: string[]; modifiedFiles: string[] } {
	const carried = detailsOf(details);
	const modified = [...current.written, ...current.edited, ...carried.modifiedFiles];
	const modifiedSet = new Set(modified);
	return {
		readFiles: capPaths([...current.read, ...carried.readFiles].filter((path) => !modifiedSet.has(path))),
		modifiedFiles: capPaths(modified),
	};
}

/**
 * A result whose every call went to `session_recall`: a direct call, or a
 * codemode script that made no other call.
 */
function isRecallResult(message: MessageRecord): boolean {
	if (message.toolName === RECALL_TOOL) return true;
	const record = message.nestedCalls;
	// An incomplete record dropped calls or arguments, so it cannot show that every call was a recall.
	if (typeof record !== "object" || record === null || (record as { complete?: unknown }).complete !== true) return false;
	const calls = nestedCallsOf(message);
	return calls.length > 0 && calls.every((call) => call["name"] === RECALL_TOOL);
}

/**
 * Which tool calls have a result on the branch, and which of those went only to
 * `session_recall`. Read from the raw entries: a context edit that replaces a
 * result does not leave its call unanswered.
 */
function callLedger(branchEntries: readonly SessionEntry[]): { answered: Set<string>; recalls: Set<string> } {
	const answered = new Set<string>();
	const recalls = new Set<string>();
	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const message = entry.message as unknown as MessageRecord;
		if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
		answered.add(message.toolCallId);
		if (isRecallResult(message)) recalls.add(message.toolCallId);
	}
	return { answered, recalls };
}

/**
 * The raw messages a search covers. Recall's own traffic is not among them: the
 * call that carries the query always matches it, and every result repeats
 * snippets of the real entries, so a few searches for the same words would fill
 * the eight slots with earlier searches. Left out are the `session_recall`
 * calls and their results, and any call still waiting for its result, which is
 * the call being served.
 */
function indexedEntries(branchEntries: readonly SessionEntry[]): IndexedEntry[] {
	const edits = latestContextEdits(branchEntries);
	const { answered, recalls } = callLedger(branchEntries);
	const leftOut = (call: Record<string, unknown>): boolean => {
		const id = call["id"];
		return call["name"] === RECALL_TOOL || (typeof id === "string" && (recalls.has(id) || !answered.has(id)));
	};
	const entries: IndexedEntry[] = [];
	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const message = effectiveMessage(entry, edits);
		if (!message || (message.role === "toolResult" && isRecallResult(message))) continue;
		const text = messageSearchText(message, leftOut);
		if (!text) continue;
		entries.push({ id: entry.id, role: typeof message.role === "string" ? message.role : "unknown", text, lower: text.toLowerCase() });
	}
	return entries;
}

const queryTerms = (query: string): string[] => [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

/** What a match on each word says: the fewer entries contain a word, the more. */
function termWeights(entries: readonly IndexedEntry[], terms: readonly string[]): Map<string, number> {
	return new Map(
		terms.map((term): [string, number] => {
			const containing = entries.filter((entry) => entry.lower.includes(term)).length;
			return [term, containing === 0 ? 0 : Math.log(1 + entries.length / containing)];
		}),
	);
}

/** Position of the rarest of `terms` in `lower`, or -1 when none occurs. */
function rarestTermAt(lower: string, terms: readonly string[], weights: ReadonlyMap<string, number>): number {
	let at = -1;
	let rarest = -1;
	for (const term of terms) {
		const index = lower.indexOf(term);
		const weight = weights.get(term) ?? 0;
		if (index >= 0 && weight > rarest) {
			at = index;
			rarest = weight;
		}
	}
	return at;
}

function snippetAround(text: string, at: number): string {
	const start = Math.max(0, at - 100);
	const end = Math.min(text.length, start + RECALL_SNIPPET_CHARS);
	const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
	return `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`;
}

/**
 * Entries rank by the words they contain, a rare word counting for more than a
 * common one, so a bulky tool result full of everyday words cannot outrank the
 * entry that holds the distinctive one. Each snippet centres on the rarest word.
 */
function searchSession(entries: readonly IndexedEntry[], query: string): string {
	const terms = queryTerms(query);
	const weights = termWeights(entries, terms);
	const weightOf = (term: string): number => weights.get(term) ?? 0;
	const phrase = query.toLowerCase();
	const phraseBonus = terms.reduce((sum, term) => sum + weightOf(term), 0);
	const matches = entries
		.toReversed() // newest first, so equal scores keep the newest
		.map((entry) => {
			let score = terms.reduce((sum, term) => sum + (entry.lower.includes(term) ? weightOf(term) : 0), 0);
			if (terms.length > 1 && entry.lower.includes(phrase)) score += phraseBonus;
			return { entry, score };
		})
		.filter((match) => match.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, RECALL_SEARCH_RESULTS);

	if (matches.length === 0) return "No matches; try fewer or different words.";
	const lines = [`Found ${matches.length} matching ${matches.length === 1 ? "entry" : "entries"}:`];
	for (const { entry, score } of matches) {
		const snippet = snippetAround(entry.text, rarestTermAt(entry.lower, terms, weights));
		lines.push(`\n[entry ${entry.id}, ${entry.role}, score ${score.toFixed(1)}]\n${snippet}`);
	}
	return lines.join("\n");
}

function recallEntry(entry: IndexedEntry, query: string, offset: number, weights: ReadonlyMap<string, number>): string {
	const text = entry.text;
	let start = Math.min(Math.floor(offset), text.length);
	if (query) {
		let at = entry.lower.indexOf(query.toLowerCase());
		if (at < 0) at = rarestTermAt(entry.lower, queryTerms(query), weights);
		if (at < 0) return `No match for "${query}" in entry ${entry.id}.`;
		start = Math.max(0, at - RECALL_QUERY_CONTEXT_CHARS);
	}

	const render = (end: number): string => {
		const header = `[entry ${entry.id}, ${entry.role}, chars ${start}-${end} of ${text.length}]\n`;
		const footer =
			end < text.length
				? `\n[more: call session_recall with entryId="${entry.id}", offset=${end}]`
				: "";
		return header + text.slice(start, end) + footer;
	};

	let end = Math.min(text.length, start + RECALL_MAX_CHARS);
	let result = render(end);
	if (result.length > RECALL_MAX_CHARS) {
		end = Math.max(start, end - (result.length - RECALL_MAX_CHARS));
		result = render(end);
	}
	return result;
}

/**
 * Search the raw session, including entries compaction has folded out of the
 * model's context. Read-only: the session remains the source of truth.
 */
export function recallSession(branchEntries: readonly SessionEntry[], params: RecallParams): string {
	const query = params.query?.trim() ?? "";
	const entryId = params.entryId?.trim() ?? "";
	if (!query && !entryId) throw new Error("session_recall needs a query or an entryId");
	if (params.offset !== undefined && (!Number.isFinite(params.offset) || params.offset < 0)) {
		throw new Error("session_recall offset must be a non-negative number");
	}

	const entries = indexedEntries(branchEntries);
	if (!entryId) return searchSession(entries, query);
	const entry = entries.find((candidate) => candidate.id === entryId);
	if (!entry) throw new Error(`session_recall: no message entry "${entryId}"`);
	return recallEntry(entry, query, query ? 0 : (params.offset ?? 0), termWeights(entries, queryTerms(query)));
}

/**
 * Pi carries the read and modified file lists across its own compactions only.
 * A summary an extension supplies is stored without that link, so the previous
 * lists are merged into this compaction's here.
 */
function withEarlierFiles({ preparation, branchEntries }: SessionBeforeCompactEvent): SessionBeforeCompactEvent["preparation"] {
	const earlier = branchEntries.findLast((entry) => entry.type === "compaction")?.details as
		| { readFiles?: unknown; modifiedFiles?: unknown }
		| undefined;
	const { read, written, edited } = preparation.fileOps;
	return {
		...preparation,
		fileOps: {
			read: new Set(capPaths([...read, ...listed(earlier?.readFiles)])),
			written: new Set(capPaths([...written])),
			edited: new Set(capPaths([...edited, ...listed(earlier?.modifiedFiles)])),
		},
	};
}

/**
 * A model that answers with no text would hand pi an empty summary to save in
 * place of the history. Reporting that as a failed request sends the
 * compaction down the same fallback as any other failure.
 */
function requireText(stream: AssistantMessageEventStream): AssistantMessageEventStream {
	return Object.create(stream, {
		result: {
			value: async () => {
				const message = await stream.result();
				if (message.stopReason !== "stop" || message.content.some((block) => block.type === "text" && block.text.trim())) {
					return message;
				}
				return { ...message, stopReason: "error" as const, errorMessage: "the model returned no summary" };
			},
		},
	});
}

/** Whether the newest assistant response on the branch is a provider error. */
function lastResponseFailed(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "message" && entry.message.role === "assistant") return entry.message.stopReason === "error";
	}
	return false;
}

const FALLBACK_ENTRY = "compaction-fallback";
const FALLBACK_TITLE = "Compaction fell back to the session model";

// Layout, in terminal columns, as in skill-guide.
const MARGIN = 1; // each side, like pi's own status lines
const REASON_INDENT = 2; // under the title

type NoticeTheme = Pick<Theme, "bold" | "fg">;

/** What the entry stores: the reason is known only when the entry is appended. */
interface Fallback {
	reason: string;
}

/**
 * The notice's lines for a terminal `width` columns wide, margin included: the
 * title, then why. Every line is wrapped to the width, because pi stops when a
 * line is wider than the terminal.
 */
function renderFallbackLines(reason: string, theme: NoticeTheme, width: number): string[] {
	const margin = Math.min(MARGIN, Math.max(0, Math.floor((width - 1) / 2)));
	const inner = Math.max(1, width - margin * 2);
	const lines: string[] = [];
	const add = (text: string, indent = 0): void => {
		const step = Math.max(0, Math.min(indent, inner - 1));
		for (const line of wrapTextWithAnsi(text, inner - step)) lines.push(" ".repeat(margin + step) + line);
	};
	add(theme.bold(theme.fg("warning", FALLBACK_TITLE)));
	add(theme.fg("muted", reason), REASON_INDENT);
	return lines;
}

function fallbackComponent(reason: string, theme: NoticeTheme): Component {
	return {
		render: (width: number) => renderFallbackLines(reason, theme, width),
		invalidate(): void {},
	};
}

/**
 * Tells the user why the session model, not the summary model, writes this
 * compaction's summary: a chat entry in the TUI, a warning in any other mode
 * that has a UI.
 */
function reportFallback(pi: ExtensionAPI, ctx: ExtensionContext, reason: string): void {
	const text = reason.replace(/\s+/g, " ").trim();
	if (ctx.mode === "tui") pi.appendEntry<Fallback>(FALLBACK_ENTRY, { reason: text });
	else ctx.ui.notify(`${text}; compacting with the session model.`, "warning");
}

/** The model `compaction.json` names, or why it cannot write the summary. `undefined`: there is no compaction.json. */
type Configured = { model: Model<any>; name: string } | { reason: string };

async function configuredModel(ctx: ExtensionContext, path: string): Promise<Configured | undefined> {
	let configured: SummaryModel | undefined;
	try {
		configured = await readSummaryModel(path);
	} catch (error) {
		return { reason: messageOf(error) };
	}
	if (!configured) return undefined;
	const name = `${configured.provider}/${configured.model}`;
	const model = ctx.modelRegistry.find(configured.provider, configured.model);
	return model ? { model, name } : { reason: `compaction.json names ${name}, which pi does not know` };
}

const sameModel = (a: Model<any>, b: Model<any>): boolean => a.provider === b.provider && a.id === b.id;

/**
 * A checkpoint the way this extension writes one: pi's summary by `model`, the
 * earlier file lists merged in, everything capped, and a fresh source anchor
 * appended. Throws when the request fails or the compaction was aborted.
 */
async function checkpoint(event: SessionBeforeCompactEvent, ctx: ExtensionContext, model: Model<any>): Promise<CompactionResult> {
	// Pi updates the previous summary, so the model must not see (and rewrite) its anchor.
	const { previousSummary, ...rest } = withEarlierFiles(event);
	const previous = stripAnchor(previousSummary ?? "");
	const preparation = previous ? { ...rest, previousSummary: previous } : rest;

	// No key or headers: the registry authenticates the request itself, as it does for a prompt.
	const result = await compact(
		preparation,
		model,
		undefined,
		undefined,
		event.customInstructions,
		event.signal,
		undefined,
		(requested, context, options) => requireText(ctx.modelRegistry.streamSimple(requested, context, options)),
		undefined,
		SUMMARY_RETRY,
	);
	event.signal.throwIfAborted();

	const split = splitFileSuffix(result.summary, result.details);
	const details = capCompactionDetails(result.details, event.preparation.fileOps);
	const fileSuffix = split.recognized ? formatFileOperations(details.readFiles, details.modifiedFiles) : "";
	const body = capMiddle(split.body, SUMMARY_MAX_CHARS - fileSuffix.length, SUMMARY_TRUNCATED);
	const anchor = buildAnchor(event.branchEntries, event.preparation.firstKeptEntryId);
	return { ...result, summary: `${body}${fileSuffix}\n\n${anchor}`, details };
}

export default function compaction(
	pi: ExtensionAPI,
	configPath: () => string = () => join(getAgentDir(), "compaction.json"),
): void {
	pi.registerEntryRenderer<Fallback>(FALLBACK_ENTRY, (entry, _options, theme) => {
		const reason = entry.data?.reason;
		return typeof reason === "string" && reason.trim() !== "" ? fallbackComponent(reason, theme) : undefined;
	});

	pi.registerTool({
		name: RECALL_TOOL,
		label: "Session recall",
		description:
			"Search this session's raw history, including messages folded by compaction, or fetch a bounded excerpt by entry ID. " +
			"Only tool-call metadata and visible output are available for nested codemode calls; successful nested output may not have been persisted.",
		promptSnippet: "Recover exact details from raw session history, including compacted messages",
		promptGuidelines: [
			"After compaction, use session_recall for an exact path, command, error, value, or earlier decision that is missing from the checkpoint. Do not claim it is unavailable without searching.",
		],
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Words to find in raw session messages" })),
			entryId: Type.Optional(Type.String({ description: "Entry ID from a checkpoint or search result" })),
			offset: Type.Optional(Type.Number({ minimum: 0, description: "Character offset when reading a long entry; default 0" })),
		}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const text = recallSession(ctx.sessionManager.getBranch(), params);
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const configured = await configuredModel(ctx, configPath());
		// Without compaction.json pi's own summarizer compacts, as in stock pi.
		if (!configured) return undefined;

		let reason: string;
		if ("reason" in configured) {
			reason = configured.reason;
		} else {
			try {
				return { compaction: await checkpoint(event, ctx, configured.model) };
			} catch (error) {
				if (event.signal.aborted) return { cancel: true };
				reason = `Summary by ${configured.name} failed (${messageOf(error)})`;
			}
		}

		// The session model writes the checkpoint instead, through the same steps, so that a fallback keeps
		// the anchor and the caps. It is not asked again when it is the model that just failed. If it fails
		// too, pi's own summarizer makes the last attempt: nothing in these steps can stop a compaction.
		const session = ctx.model;
		let compaction: CompactionResult | undefined;
		if (session && !("model" in configured && sameModel(session, configured.model))) {
			try {
				compaction = await checkpoint(event, ctx, session);
			} catch (error) {
				if (event.signal.aborted) return { cancel: true };
				reason += `; the session model failed too (${messageOf(error)})`;
			}
		}
		// The notice comes last, so a cancelled compaction leaves none behind.
		if (event.signal.aborted) return { cancel: true };
		reportFallback(pi, ctx, reason);
		return compaction ? { compaction } : undefined;
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || ctx.hasPendingMessages() || lastResponseFailed(ctx)) return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null || tokens < SETTLE_COMPACT_TOKENS) return;

		ctx.ui.notify(`Context at ${Math.round(tokens / 1000)}K tokens; compacting while idle.`, "info");
		ctx.compact();
	});
}
