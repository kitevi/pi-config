/**
 * Compaction
 *
 * Pi's compaction with two changes.
 *
 * 1. The summary is written by the model that `~/.pi/agent/compaction.json`
 *    names (`provider` and `model`), not by the model running the session.
 *    The extension hands pi's preparation to pi's own `compact()`, so pi still
 *    picks the cut point (`compaction.keepRecentTokens` in settings.json),
 *    writes the structured summary, updates the previous one, summarizes a
 *    split turn and lists the files touched. Pi's summarizer takes over when
 *    the file is absent, and takes over with a notice in the chat when it is
 *    unusable, the model is unknown, or the request fails, so a summary model
 *    that is down does not stop a compaction.
 * 2. Compaction starts when the agent settles with SETTLE_COMPACT_TOKENS or
 *    more in context, so it lands between tasks instead of in the middle of
 *    one. A run that was aborted or ended in a provider error, and a run with
 *    queued messages behind it, is left alone. Pi's own threshold
 *    (`contextWindow - reserveTokens`) still fires mid-run as the safety net
 *    when a single task outgrows the remaining headroom.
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
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, Theme } from "@earendil-works/pi-coding-agent";
import { compact, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const SETTLE_COMPACT_TOKENS = 100_000;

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
			read: new Set([...read, ...listed(earlier?.readFiles)]),
			written: new Set(written),
			edited: new Set([...edited, ...listed(earlier?.modifiedFiles)]),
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
 * Tells the user why pi's summarizer wrote this compaction's summary: a chat
 * entry in the TUI, a warning in any other mode that has a UI.
 */
function reportFallback(pi: ExtensionAPI, ctx: ExtensionContext, reason: string): void {
	const text = reason.replace(/\s+/g, " ").trim();
	if (ctx.mode === "tui") pi.appendEntry<Fallback>(FALLBACK_ENTRY, { reason: text });
	else ctx.ui.notify(`${text}; compacting with the session model.`, "warning");
}

export default function compaction(
	pi: ExtensionAPI,
	configPath: () => string = () => join(getAgentDir(), "compaction.json"),
): void {
	pi.registerEntryRenderer<Fallback>(FALLBACK_ENTRY, (entry, _options, theme) => {
		const reason = entry.data?.reason;
		return typeof reason === "string" && reason.trim() !== "" ? fallbackComponent(reason, theme) : undefined;
	});

	pi.on("session_before_compact", async (event, ctx) => {
		// Returning nothing hands the compaction to pi's own summarizer.
		const fallback = (reason: string): undefined => {
			reportFallback(pi, ctx, reason);
			return undefined;
		};

		let configured: SummaryModel | undefined;
		try {
			configured = await readSummaryModel(configPath());
		} catch (error) {
			return fallback(messageOf(error));
		}
		if (!configured) return undefined;

		const name = `${configured.provider}/${configured.model}`;
		const model = ctx.modelRegistry.find(configured.provider, configured.model);
		if (!model) return fallback(`compaction.json names ${name}, which pi does not know`);

		try {
			// No key or headers: the registry authenticates the request itself, as it does for a prompt.
			const result = await compact(
				withEarlierFiles(event),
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
			return event.signal.aborted ? { cancel: true } : { compaction: result };
		} catch (error) {
			if (event.signal.aborted) return { cancel: true };
			return fallback(`Summary by ${name} failed (${messageOf(error)})`);
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || ctx.hasPendingMessages() || lastResponseFailed(ctx)) return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null || tokens < SETTLE_COMPACT_TOKENS) return;

		ctx.ui.notify(`Context at ${Math.round(tokens / 1000)}K tokens; compacting while idle.`, "info");
		ctx.compact();
	});
}
