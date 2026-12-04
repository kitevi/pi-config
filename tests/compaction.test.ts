import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "vitest";
import plugin, {
	ANCHOR_MAX_CHARS,
	ANCHOR_MESSAGE_MAX_CHARS,
	ANCHOR_ORIGINAL_MAX_CHARS,
	buildAnchor,
	capMiddle,
	readSummaryModel,
	RECALL_MAX_CHARS,
	recallSession,
	SETTLE_COMPACT_TOKENS,
	stripAnchor,
	SUMMARY_MAX_CHARS,
} from "../extensions/compaction.ts";
import {
	assistantCall,
	assistantText,
	compactionEntry,
	contextEdit,
	FACTS,
	messageEntry,
	sessionEntries,
	toolResult,
	user,
} from "./fixtures/session-entries.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Notice = { message: string; level: string };
type Component = { render: (width: number) => readonly string[] };
type Renderer = (entry: unknown, options: unknown, theme: unknown) => Component | undefined;
type Appended = { customType: string; data?: unknown };
type Tool = {
	name: string;
	description: string;
	parameters: unknown;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;
};

const usage = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function response(text: string, stopReason = "stop", errorMessage?: string) {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-completions",
		provider: "stub",
		model: "summarizer",
		usage,
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: 0,
	};
}

function preparation(overrides: Record<string, unknown> = {}) {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			{ role: "user", content: "Make the parser stricter", timestamp: 1 },
			{ ...response("Reading parser.ts"), model: "main" },
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 90_000,
		fileOps: { read: new Set(["src/parser.ts"]), written: new Set<string>(), edited: new Set(["src/new.ts"]) },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		...overrides,
	};
}

const summarizer = { provider: "stub", id: "summarizer" };
const goodConfig = JSON.stringify({ provider: "stub", model: "summarizer" });

/** The model running the session, which writes the checkpoint when the summarizer cannot. */
const session = { provider: "stub", id: "main" };
const sessionConfig = JSON.stringify({ provider: "stub", model: "main" });
const sessionSummary = "## Goal\nWritten by the session model";

interface Request {
	model: unknown;
	context: { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
	options: Record<string, unknown>;
}

/** A summarizer that answers with `failure`, while the session model writes a summary. */
const summarizerFails = (failure: () => unknown) => (request: Request) =>
	request.model === summarizer ? failure() : response(sessionSummary);

/** The models a harness was asked, in order. */
const asked = (harness: { requests: Request[] }): unknown[] => harness.requests.map((request) => request.model);

/** The prompt pi sends: the user message that wraps the serialized conversation. */
function prompt(request: Request | undefined): string {
	const content = request?.context.messages.find((message) => message.role === "user")?.content ?? "";
	return typeof content === "string" ? content : content.map((block) => block.text).join("");
}

/** The reason a fallback entry stores. */
function reasonOf(entry: Appended | undefined): string {
	return String((entry?.data as { reason?: unknown } | undefined)?.reason);
}

/** The entry IDs a search lists, in the order it ranks them. */
function entryIds(result: string): string[] {
	return [...result.matchAll(/^\[entry ([^,]+),/gm)].map((match) => match[1] ?? "");
}

/** The paths in a summary's two file sections. */
function fileLists(summary: string): { read: string[]; modified: string[] } {
	const read = /<read-files>\n([^]*?)\n<\/read-files>/.exec(summary)?.[1];
	const modified = /<modified-files>\n([^]*?)\n<\/modified-files>/.exec(summary)?.[1];
	return { read: read?.split("\n") ?? [], modified: modified?.split("\n") ?? [] };
}

/** Loads the extension into a stand-in for pi that records what it registers and appends. */
function loadPlugin(configPath: () => string) {
	const handlers = new Map<string, Handler>();
	const renderers = new Map<string, Renderer>();
	const tools = new Map<string, Tool>();
	const entries: Appended[] = [];
	let sent = 0;
	plugin(
		{
			on: (event: string, handler: Handler) => handlers.set(event, handler),
			registerEntryRenderer: (customType: string, renderer: Renderer) => renderers.set(customType, renderer),
			registerTool: (tool: Tool) => tools.set(tool.name, tool),
			appendEntry: (customType: string, data?: unknown) => entries.push({ customType, data }),
			// A message would reach the model; the notice must not be one.
			sendMessage: () => sent++,
			sendUserMessage: () => sent++,
		} as never,
		configPath,
	);
	return { handlers, renderers, tools, entries, sent: () => sent };
}

async function setupSummary(
	options: {
		config?: string;
		known?: boolean;
		reply?: (request: Request) => unknown;
		branchEntries?: unknown[];
		mode?: string;
		/** `null`: pi has no session model. */
		session?: null;
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-config-compaction-"));
	const configPath = join(dir, "compaction.json");
	if (options.config !== undefined) await writeFile(configPath, options.config);

	const { handlers, renderers, entries, sent } = loadPlugin(() => configPath);

	const notices: Notice[] = [];
	const requests: Request[] = [];
	const lookups: string[] = [];
	const ctx = {
		mode: options.mode ?? "tui",
		model: options.session === null ? undefined : session,
		ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
		modelRegistry: {
			find: (provider: string, id: string) => {
				lookups.push(`${provider}/${id}`);
				return options.known === false
					? undefined
					: [summarizer, session].find((model) => model.provider === provider && model.id === id);
			},
			streamSimple: (model: unknown, context: Request["context"], requestOptions: Request["options"]) => {
				const request = { model, context, options: requestOptions };
				requests.push(request);
				return { result: async () => (options.reply ?? (() => response("## Goal\nStricter parser")))(request) };
			},
		},
	};
	const run = (event: Record<string, unknown> = {}) =>
		handlers.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				preparation: preparation(),
				branchEntries: options.branchEntries ?? [],
				customInstructions: undefined,
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
				...event,
			},
			ctx,
		) as Promise<
			| { cancel?: boolean; compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number; usage: unknown; details: { readFiles: string[]; modifiedFiles: string[] } } }
			| undefined
		>;
	return { run, notices, entries, renderers, sent, requests, lookups, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

void describe("compaction summaries", () => {
	void it("summarizes with the configured model through pi's own compact()", async () => {
		const harness = await setupSummary({ config: goodConfig });
		try {
			const result = await harness.run();
			const compaction = result?.compaction;

			assert.deepEqual(harness.lookups, ["stub/summarizer"]);
			assert.equal(harness.requests.length, 1);
			assert.equal(harness.requests[0]?.model, summarizer);
			assert.isUndefined(harness.requests[0]?.options["apiKey"]);
			assert.equal(harness.requests[0]?.options["cacheRetention"], "none");
			assert.include(prompt(harness.requests[0]), "[User]: Make the parser stricter");

			assert.include(compaction?.summary, "## Goal\nStricter parser");
			assert.include(compaction?.summary, "<read-files>\nsrc/parser.ts\n</read-files>");
			assert.include(compaction?.summary, "<modified-files>\nsrc/new.ts\n</modified-files>");
			assert.equal(compaction?.firstKeptEntryId, "kept-1");
			assert.equal(compaction?.tokensBefore, 90_000);
			assert.deepEqual(compaction?.usage, usage);
			assert.deepEqual(harness.notices, []);
			assert.deepEqual(harness.entries, []);
		} finally {
			await harness.cleanup();
		}
	});

	void it("updates the previous summary instead of starting over", async () => {
		const harness = await setupSummary({ config: goodConfig });
		try {
			await harness.run({ preparation: preparation({ previousSummary: "## Goal\nEarlier goal" }) });
			assert.include(prompt(harness.requests[0]), "<previous-summary>\n## Goal\nEarlier goal\n</previous-summary>");
		} finally {
			await harness.cleanup();
		}
	});

	void it("sends both halves of a split turn to the configured model", async () => {
		const replies = [response("## Goal\nHistory"), response("## Original Request\nThe turn's start")];
		const harness = await setupSummary({ config: goodConfig, reply: () => replies.shift() });
		try {
			const result = await harness.run({
				preparation: preparation({
					isSplitTurn: true,
					turnPrefixMessages: [{ role: "user", content: "A turn that outgrew the budget", timestamp: 3 }],
				}),
			});
			assert.equal(harness.requests.length, 2);
			assert.include(prompt(harness.requests[1]), "[User]: A turn that outgrew the budget");
			assert.include(result?.compaction?.summary, "## Goal\nHistory\n\n---\n\n**Turn Context (split turn):**\n\n## Original Request");
		} finally {
			await harness.cleanup();
		}
	});

	void it("falls back when either half of a split turn comes back empty", async () => {
		const replies = [response("## Goal\nHistory"), response("")];
		const harness = await setupSummary({
			config: goodConfig,
			reply: (request) => (request.model === summarizer ? replies.shift() : response(sessionSummary)),
		});
		try {
			const result = await harness.run({
				preparation: preparation({
					isSplitTurn: true,
					turnPrefixMessages: [{ role: "user", content: "A turn that outgrew the budget", timestamp: 3 }],
				}),
			});
			// The half that did come back is dropped with the other: both halves come from one model.
			assert.deepEqual(asked(harness), [summarizer, summarizer, session, session]);
			assert.include(result?.compaction?.summary, sessionSummary);
			assert.notInclude(result?.compaction?.summary, "History");
			assert.match(reasonOf(harness.entries[0]), /the model returned no summary/);
		} finally {
			await harness.cleanup();
		}
	});

	void it("forwards the instructions typed after /compact", async () => {
		const harness = await setupSummary({ config: goodConfig });
		try {
			await harness.run({ customInstructions: "focus on the parser" });
			assert.include(prompt(harness.requests[0]), "Additional focus: focus on the parser");
		} finally {
			await harness.cleanup();
		}
	});

	void it("carries the file lists of the newest earlier compaction forward", async () => {
		const harness = await setupSummary({
			config: goodConfig,
			branchEntries: [
				{ type: "compaction", details: { readFiles: ["first.ts"], modifiedFiles: ["first-edit.ts"] } },
				{ type: "message" },
				{ type: "compaction", details: { readFiles: ["old/read.ts", 7], modifiedFiles: ["old/edit.ts"] } },
				{ type: "message" },
			],
		});
		try {
			const details = (await harness.run())?.compaction?.details;
			assert.sameMembers(details?.readFiles ?? [], ["old/read.ts", "src/parser.ts"]);
			assert.sameMembers(details?.modifiedFiles ?? [], ["old/edit.ts", "src/new.ts"]);
		} finally {
			await harness.cleanup();
		}
	});

	void it("copes with an earlier compaction that stored something else", async () => {
		for (const details of [undefined, null, "text", { compactor: "other" }]) {
			const harness = await setupSummary({ config: goodConfig, branchEntries: [{ type: "compaction", details }] });
			try {
				const result = await harness.run();
				assert.deepEqual(result?.compaction?.details, { readFiles: ["src/parser.ts"], modifiedFiles: ["src/new.ts"] });
			} finally {
				await harness.cleanup();
			}
		}
	});

	void it("leaves compaction to pi without a word when compaction.json does not exist", async () => {
		const harness = await setupSummary();
		try {
			assert.isUndefined(await harness.run());
			assert.deepEqual(harness.notices, []);
			assert.deepEqual(harness.entries, []);
			assert.equal(harness.requests.length, 0);
		} finally {
			await harness.cleanup();
		}
	});

	void describe("falls back to the session model and says why", () => {
		const cases: Array<[string, Parameters<typeof setupSummary>[0], RegExp, unknown[]]> = [
			["malformed JSON", { config: "{ not json" }, /compaction\.json: /, [session]],
			[
				"a missing model",
				{ config: JSON.stringify({ provider: "stub" }) },
				/must hold a "provider" and a "model" string/,
				[session],
			],
			[
				"blank names",
				{ config: JSON.stringify({ provider: " ", model: "" }) },
				/must hold a "provider" and a "model" string/,
				[session],
			],
			["a config that is not an object", { config: "[]" }, /must hold a "provider" and a "model" string/, [session]],
			["a model pi does not know", { config: goodConfig, known: false }, /names stub\/summarizer, which pi does not know/, [session]],
			[
				"a failed request",
				{ config: goodConfig, reply: summarizerFails(() => response("", "error", "invalid request")) },
				/Summary by stub\/summarizer failed \(Summarization failed: invalid request\)/,
				[summarizer, session],
			],
			[
				"a reply cut off at the token cap",
				{ config: goodConfig, reply: summarizerFails(() => response("## Goal\nhalf", "length")) },
				/Summary by stub\/summarizer failed \(.*token cap/,
				[summarizer, session],
			],
			[
				"a reply with no text",
				{ config: goodConfig, reply: summarizerFails(() => response("")) },
				/Summary by stub\/summarizer failed \(Summarization failed: the model returned no summary\)/,
				[summarizer, session],
			],
			[
				"a request that throws",
				{
					config: goodConfig,
					reply: summarizerFails(() => {
						throw new Error("socket closed");
					}),
				},
				/Summary by stub\/summarizer failed \(socket closed\)/,
				[summarizer, session],
			],
		];

		for (const [label, options, expected, models] of cases) {
			void it(label, async () => {
				const harness = await setupSummary({
					reply: () => response(sessionSummary),
					...options,
					branchEntries: [user("u1", "Never use eval"), user("keep", "kept")],
				});
				try {
					const result = await harness.run({ preparation: preparation({ firstKeptEntryId: "keep" }) });
					const summary = result?.compaction?.summary ?? "";

					// The session model wrote the checkpoint, through the same steps as any other.
					assert.deepEqual(asked(harness), models);
					assert.include(summary, sessionSummary);
					assert.include(summary, "<modified-files>\nsrc/new.ts\n</modified-files>");
					assert.include(summary, '<original-task entry="u1">\n> Never use eval');
					assert.equal(result?.compaction?.firstKeptEntryId, "keep");

					assert.equal(harness.entries.length, 1);
					assert.equal(harness.entries[0]?.customType, "compaction-fallback");
					assert.match(reasonOf(harness.entries[0]), expected);
					assert.deepEqual(harness.notices, []);
					assert.equal(harness.sent(), 0);
				} finally {
					await harness.cleanup();
				}
			});
		}
	});

	void describe("hands the compaction to pi's summarizer when the session model cannot write it", () => {
		const failure = () => response("", "error", "invalid request");

		void it("after the session model failed too, naming both failures", async () => {
			const harness = await setupSummary({ config: goodConfig, reply: failure });
			try {
				assert.isUndefined(await harness.run());
				assert.deepEqual(asked(harness), [summarizer, session]);
				assert.deepEqual(harness.entries, [
					{
						customType: "compaction-fallback",
						data: {
							reason:
								"Summary by stub/summarizer failed (Summarization failed: invalid request); " +
								"the session model failed too (Summarization failed: invalid request)",
						},
					},
				]);
			} finally {
				await harness.cleanup();
			}
		});

		void it("without asking the session model again when it was the summary model", async () => {
			const harness = await setupSummary({ config: sessionConfig, reply: failure });
			try {
				assert.isUndefined(await harness.run());
				assert.deepEqual(asked(harness), [session]);
				assert.equal(reasonOf(harness.entries[0]), "Summary by stub/main failed (Summarization failed: invalid request)");
			} finally {
				await harness.cleanup();
			}
		});

		void it("when pi has no session model", async () => {
			const harness = await setupSummary({ config: goodConfig, reply: failure, session: null });
			try {
				assert.isUndefined(await harness.run());
				assert.deepEqual(asked(harness), [summarizer]);
				assert.equal(reasonOf(harness.entries[0]), "Summary by stub/summarizer failed (Summarization failed: invalid request)");
			} finally {
				await harness.cleanup();
			}
		});

		void it("when pi has no session model and compaction.json is unusable", async () => {
			const harness = await setupSummary({ config: "{ not json", session: null });
			try {
				assert.isUndefined(await harness.run());
				assert.deepEqual(asked(harness), []);
				assert.match(reasonOf(harness.entries[0]), /compaction\.json: /);
			} finally {
				await harness.cleanup();
			}
		});
	});

	void it("writes with the session model, without a notice, when compaction.json names it", async () => {
		const harness = await setupSummary({ config: sessionConfig, reply: () => response(sessionSummary) });
		try {
			const result = await harness.run();
			assert.deepEqual(asked(harness), [session]);
			assert.include(result?.compaction?.summary, sessionSummary);
			assert.deepEqual(harness.entries, []);
		} finally {
			await harness.cleanup();
		}
	});

	void it("cancels without a warning when the compaction was aborted", async () => {
		const harness = await setupSummary({
			config: goodConfig,
			reply: () => response("", "aborted"),
		});
		try {
			const controller = new AbortController();
			controller.abort();
			assert.deepEqual(await harness.run({ signal: controller.signal }), { cancel: true });
			assert.deepEqual(harness.notices, []);
			assert.deepEqual(harness.entries, []);
		} finally {
			await harness.cleanup();
		}
	});

	void it("cancels without a warning when the session model's turn was aborted", async () => {
		const controller = new AbortController();
		const harness = await setupSummary({
			config: goodConfig,
			reply: (request) => {
				if (request.model === summarizer) return response("", "error", "invalid request");
				controller.abort();
				return response("", "aborted");
			},
		});
		try {
			assert.deepEqual(await harness.run({ signal: controller.signal }), { cancel: true });
			assert.deepEqual(asked(harness), [summarizer, session]);
			assert.deepEqual(harness.notices, []);
			assert.deepEqual(harness.entries, []);
		} finally {
			await harness.cleanup();
		}
	});

	void it("cancels without a warning when it was aborted and no model could be asked", async () => {
		const controller = new AbortController();
		controller.abort();
		const harness = await setupSummary({ config: "{ not json", session: null });
		try {
			assert.deepEqual(await harness.run({ signal: controller.signal }), { cancel: true });
			assert.deepEqual(harness.notices, []);
			assert.deepEqual(harness.entries, []);
		} finally {
			await harness.cleanup();
		}
	});
});

const plainTheme = {
	bold: (text: string) => text,
	fg: (_color: string, text: string) => text,
};

// Wraps every styled span in escape codes, so a width check that counted them would fail.
const ansiTheme = {
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	fg: (_color: string, text: string) => `\x1b[38;5;215m${text}\x1b[39m`,
};

/** What pi draws for a stored entry: the extension's renderer, given the entry as pi reads it back. */
function draw(renderers: Map<string, Renderer>, data: unknown, theme: unknown = plainTheme): Component | undefined {
	const renderer = renderers.get("compaction-fallback");
	assert.ok(renderer, "expected an entry renderer for compaction-fallback");
	return renderer({ type: "custom", customType: "compaction-fallback", data }, {}, theme);
}

void describe("the fallback notice", () => {
	const failing = { config: goodConfig, reply: summarizerFails(() => response("", "error", "invalid request")) };

	void it("is a chat entry that never reaches the model", async () => {
		const harness = await setupSummary(failing);
		try {
			assert.ok((await harness.run())?.compaction);
			assert.deepEqual(harness.entries, [
				{
					customType: "compaction-fallback",
					data: { reason: "Summary by stub/summarizer failed (Summarization failed: invalid request)" },
				},
			]);
			assert.deepEqual(harness.notices, []);
			assert.equal(harness.sent(), 0);
		} finally {
			await harness.cleanup();
		}
	});

	void it.each(["rpc", "json", "print"])("is a warning notification in %s mode, where nothing draws entries", async (mode) => {
		const harness = await setupSummary({ ...failing, mode });
		try {
			assert.ok((await harness.run())?.compaction);
			assert.deepEqual(harness.entries, []);
			assert.deepEqual(harness.notices, [
				{
					message: "Summary by stub/summarizer failed (Summarization failed: invalid request); compacting with the session model.",
					level: "warning",
				},
			]);
		} finally {
			await harness.cleanup();
		}
	});

	void it("keeps a multi-line provider error on one line", async () => {
		const harness = await setupSummary({
			config: goodConfig,
			reply: summarizerFails(() => {
				throw new Error("502 Bad Gateway\n\n<html>\n\tnginx</html>");
			}),
		});
		try {
			await harness.run();
			assert.equal(reasonOf(harness.entries[0]), "Summary by stub/summarizer failed (502 Bad Gateway <html> nginx</html>)");
		} finally {
			await harness.cleanup();
		}
	});

	void it("draws the title with the reason indented under it", () => {
		const { renderers } = loadPlugin(() => "unused");
		const lines = draw(renderers, { reason: "Summary by stub/summarizer failed (socket closed)" })?.render(100);
		assert.deepEqual(lines, [
			" Compaction fell back to the session model",
			"   Summary by stub/summarizer failed (socket closed)",
		]);
	});

	void it("wraps a long reason inside its indent", () => {
		const { renderers } = loadPlugin(() => "unused");
		const lines = draw(renderers, { reason: "Summary by stub/summarizer failed (socket closed)" })?.render(45);
		assert.deepEqual(lines, [
			" Compaction fell back to the session model",
			"   Summary by stub/summarizer failed (socket",
			"   closed)",
		]);
	});

	void it("never draws a line wider than the terminal", () => {
		const { renderers } = loadPlugin(() => "unused");
		const reason = `${"/home/someone/.pi/agent/compaction.json".repeat(2)}: ${"Supercalifragilisticexpialidocious ".repeat(5)}`;
		for (let width = 1; width <= 120; width++) {
			for (const line of draw(renderers, { reason }, ansiTheme)?.render(width) ?? []) {
				assert.isAtMost(visibleWidth(line), width, `width ${width}: ${JSON.stringify(line)}`);
			}
		}
	});

	void it("draws nothing for a stored entry that holds no reason", () => {
		const { renderers } = loadPlugin(() => "unused");
		for (const data of [undefined, null, "text", [], {}, { reason: "" }, { reason: "  " }, { reason: 7 }]) {
			assert.isUndefined(draw(renderers, data), JSON.stringify(data));
		}
	});
});

void describe("compaction.json", () => {
	async function read(content?: string) {
		const dir = await mkdtemp(join(tmpdir(), "pi-config-compaction-config-"));
		try {
			const path = join(dir, "compaction.json");
			if (content !== undefined) await writeFile(path, content);
			return await readSummaryModel(path);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	void it("names the provider and the model", async () => {
		assert.deepEqual(await read('{"provider":" coralbricks ","model":"deepseek-v4.1-flash-fast","note":1}'), {
			provider: "coralbricks",
			model: "deepseek-v4.1-flash-fast",
		});
	});

	void it("is optional", async () => {
		assert.isUndefined(await read());
	});

	void it("rejects a file that does not name both", async () => {
		for (const content of ["", "3", "null", '{"model":"m"}', '{"provider":"p","model":4}']) {
			let message = "";
			try {
				await read(content);
			} catch (error) {
				message = (error as Error).message;
			}
			assert.match(message, /compaction\.json/, content);
		}
	});

	void it("ships a provider and a model", async () => {
		const shipped = await readSummaryModel(join(import.meta.dirname, "..", "compaction.json"));
		assert.match(shipped?.provider ?? "", /\S/);
		assert.match(shipped?.model ?? "", /\S/);
	});
});

function setupSettle(
	options: { tokens?: number | null; unknownUsage?: boolean; pending?: boolean; branch?: unknown[] } = {},
) {
	const { handlers } = loadPlugin(() => "unused");

	const notices: Notice[] = [];
	let compactions = 0;
	const ctx = {
		hasPendingMessages: () => options.pending ?? false,
		getContextUsage: () =>
			options.unknownUsage
				? undefined
				: { tokens: "tokens" in options ? options.tokens : SETTLE_COMPACT_TOKENS, contextWindow: 1_000_000, percent: 10 },
		sessionManager: { getBranch: () => options.branch ?? [] },
		ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
		compact: (...args: unknown[]) => {
			assert.deepEqual(args, []);
			compactions++;
		},
	};
	const settle = (aborted = false) => handlers.get("agent_settled")?.({ type: "agent_settled", aborted }, ctx);
	return { settle, notices, compactions: () => compactions };
}

const assistant = (stopReason: string) => ({ type: "message", message: { role: "assistant", stopReason } });
const other = (role: string) => ({ type: "message", message: { role } });

void describe("settle compaction", () => {
	void it("compacts once the agent settles at the token threshold", () => {
		const guard = setupSettle({ tokens: SETTLE_COMPACT_TOKENS });
		guard.settle();
		assert.equal(guard.compactions(), 1);
		assert.deepEqual(guard.notices, [{ message: "Context at 100K tokens; compacting while idle.", level: "info" }]);
	});

	void it("leaves context below the threshold alone", () => {
		const guard = setupSettle({ tokens: SETTLE_COMPACT_TOKENS - 1 });
		guard.settle();
		assert.equal(guard.compactions(), 0);
		assert.deepEqual(guard.notices, []);
	});

	void it("skips an aborted run", () => {
		const guard = setupSettle({ tokens: 500_000 });
		guard.settle(true);
		assert.equal(guard.compactions(), 0);
	});

	void it("skips when a queued message will start the next run", () => {
		const guard = setupSettle({ tokens: 500_000, pending: true });
		guard.settle();
		assert.equal(guard.compactions(), 0);
	});

	void it("skips when usage is unknown", () => {
		for (const options of [{ tokens: null }, { unknownUsage: true }]) {
			const guard = setupSettle(options);
			guard.settle();
			assert.equal(guard.compactions(), 0);
		}
	});

	void it("skips a run whose last response was a provider error", () => {
		const guard = setupSettle({
			tokens: 500_000,
			branch: [assistant("stop"), other("user"), assistant("error"), other("toolResult")],
		});
		guard.settle();
		assert.equal(guard.compactions(), 0);
		assert.deepEqual(guard.notices, []);
	});

	void it("compacts when only an earlier response failed", () => {
		const guard = setupSettle({
			tokens: 500_000,
			branch: [assistant("error"), other("user"), assistant("toolUse"), other("toolResult"), assistant("stop")],
		});
		guard.settle();
		assert.equal(guard.compactions(), 1);
	});
});

void describe("source anchor", () => {
	void it("keeps the original and folded user messages with their entry IDs", () => {
		const entries = [
			user("u1", "Build the parser\nNever use eval"),
			messageEntry("u-wrapper", { role: "user", content: "<system-reminder>\ninternal\n</system-reminder>", timestamp: 1 }),
			user("u2", "Use port 43117"),
			user("keep", "This stays in the recent tail"),
		];
		const anchor = buildAnchor(entries, "keep");
		assert.include(anchor, '<original-task entry="u1">');
		assert.include(anchor, "> Build the parser\n> Never use eval");
		assert.include(anchor, '<user-message entry="u2">');
		assert.include(anchor, "> Use port 43117");
		assert.notInclude(anchor, "system-reminder");
		assert.notInclude(anchor, 'entry="keep"');
	});

	void it("keeps later corrections after earlier instructions and collapses repeated later text", () => {
		const anchor = buildAnchor(sessionEntries(), "kept");
		assert.isBelow(anchor.indexOf(FACTS.portBefore), anchor.indexOf(FACTS.withdrawal));
		assert.isBelow(anchor.indexOf(FACTS.withdrawal), anchor.indexOf(FACTS.portAfter));
		assert.include(anchor, 'entry="u-continue-2"');
		assert.notInclude(anchor, 'entry="u-continue-1"');
	});

	void it("keeps only what the user typed after a skill invocation", () => {
		const skill =
			'<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nSkill instructions the user did not write\n</skill>';
		const anchor = buildAnchor(
			[user("u1", "Original task"), user("u2", skill + "\n\nreview the parser"), user("u3", skill), user("keep", "kept")],
			"keep",
		);
		assert.include(anchor, 'entry="u2"');
		assert.include(anchor, "> review the parser");
		assert.notInclude(anchor, "Skill instructions");
		assert.notInclude(anchor, 'entry="u3"');
	});

	void it("keeps a long original task whole up to its own, larger cap", () => {
		const whole = buildAnchor([user("u1", "START" + "Q".repeat(5_000) + "END"), user("keep", "kept")], "keep");
		assert.equal(whole.split("Q").length - 1, 5_000);

		const capped = buildAnchor([user("u1", "START" + "Q".repeat(20_000) + "END"), user("keep", "kept")], "keep");
		assert.isAbove(capped.split("Q").length - 1, ANCHOR_MESSAGE_MAX_CHARS);
		assert.isBelow(capped.split("Q").length - 1, ANCHOR_ORIGINAL_MAX_CHARS);
		assert.include(capped, "START");
		assert.include(capped, "END");
		assert.include(capped, "fetch entry u1 with session_recall");
	});

	void it("caps one long message without losing its entry ID or its ends", () => {
		const long = "START" + "Q".repeat(10_000) + "END";
		const anchor = buildAnchor([user("u1", "Original"), user("long", long), user("keep", "kept")], "keep");
		assert.include(anchor, 'entry="long"');
		assert.include(anchor, "START");
		assert.include(anchor, "END");
		assert.include(anchor, "fetch entry long with session_recall");
		assert.isBelow(anchor.split("Q").length - 1, ANCHOR_MESSAGE_MAX_CHARS);
		assert.match(anchor, /<\/pi-compaction-anchor>$/);
	});

	void it("keeps the original and the newest messages when the anchor is over budget", () => {
		const entries = [user("u-original", "Original task\n" + "background ".repeat(1_000))];
		for (let i = 0; i < 40; i++) entries.push(user("u-" + i, i + ": " + "detail ".repeat(120)));
		entries.push(user("kept", "recent"));
		const anchor = buildAnchor(entries, "kept");
		assert.isAtMost(anchor.length, ANCHOR_MAX_CHARS);
		assert.include(anchor, '<original-task entry="u-original">');
		assert.include(anchor, '<user-message entry="u-39">');
		assert.include(anchor, "<recall>");
		assert.match(anchor, /<\/pi-compaction-anchor>$/);

		const kept = anchor.split("<user-message ").length - 1;
		const omitted = Number(anchor.match(/<omitted count="(\d+)"/)?.[1]);
		assert.isAbove(omitted, 0);
		assert.equal(kept + omitted, 40);
	});

	void it("removes an old anchor before pi updates the summary", () => {
		const summary = "## Goal\nKeep the parser strict\n\n<read-files>\nsrc/parser.ts\n</read-files>";
		const anchor = buildAnchor([user("u1", "Never use eval")], "missing");
		assert.equal(stripAnchor(summary + "\n\n" + anchor), summary);
		assert.equal(stripAnchor(summary), summary);
	});

	void it("removes an anchor that sits before pi's file lists", () => {
		const anchor = buildAnchor([user("u1", "Never use eval")], "missing");
		const files = "<read-files>\nsrc/parser.ts\n</read-files>";
		assert.equal(stripAnchor("## Goal\nKeep going\n\n" + anchor + "\n\n" + files), "## Goal\nKeep going\n\n" + files);
	});

	void it("removes an anchor whose user text mentions the anchor tags", () => {
		const summary = "## Goal\nKeep going";
		for (const text of [
			"Document <pi-compaction-anchor> in the README",
			"End the block with </pi-compaction-anchor>",
			"<pi-compaction-anchor>\n</pi-compaction-anchor>",
		]) {
			const anchor = buildAnchor([user("u1", text), user("keep", "kept")], "keep");
			assert.equal(stripAnchor(summary + "\n\n" + anchor), summary, text);
		}
	});

	void it("caps the middle of a long summary", () => {
		const text = "start\n" + "x".repeat(1_000) + "\nend";
		const capped = capMiddle(text, 100, "\n[... omitted ...]\n");
		assert.isAtMost(capped.length, 100);
		assert.match(capped, /^start\n/);
		assert.match(capped, /\nend$/);
		assert.include(capped, "[... omitted ...]");
	});
});

/** Who writes the checkpoint: the configured model, or the session model after a fallback. */
const writers: Array<[string, string]> = [
	["the configured model", goodConfig],
	["the session model after a fallback", "{ not json"],
];

void describe.each(writers)("checkpoint bounds, written by %s", (_writer, config) => {
	void it("caps a runaway summary while preserving its tail, file lists, and anchor", async () => {
		const huge = "## Goal\n" + "x".repeat(100_000) + "\n## Next Steps\nKeep the parser strict";
		const harness = await setupSummary({
			config,
			reply: () => response(huge),
			branchEntries: [user("u1", "Never use eval"), user("keep", "kept")],
		});
		try {
			const result = await harness.run();
			const summary = result?.compaction?.summary ?? "";
			assert.isAtMost(summary.length, SUMMARY_MAX_CHARS + ANCHOR_MAX_CHARS + 2);
			assert.include(summary, "## Goal");
			assert.include(summary, "## Next Steps\nKeep the parser strict");
			assert.include(summary, "middle of the summary was omitted");
			assert.include(summary, "<read-files>\nsrc/parser.ts\n</read-files>");
			assert.include(summary, "<modified-files>\nsrc/new.ts\n</modified-files>");
			assert.equal(summary.split("<read-files>").length - 1, 1);
			assert.include(summary, "<pi-compaction-anchor>");
		} finally {
			await harness.cleanup();
		}
	});

	void it("strips the previous anchor from the update request", async () => {
		const oldAnchor = buildAnchor([user("u1", "Never use eval")], "missing");
		const harness = await setupSummary({ config: goodConfig });
		try {
			await harness.run({ preparation: preparation({ previousSummary: "## Goal\nOld goal\n\n" + oldAnchor }) });
			const request = prompt(harness.requests[0]);
			assert.include(request, "<previous-summary>\n## Goal\nOld goal\n</previous-summary>");
			assert.notInclude(request, "<pi-compaction-anchor>");
		} finally {
			await harness.cleanup();
		}
	});

	void it("caps carried file lists and keeps current paths", async () => {
		const oldPaths = Array.from({ length: 1_000 }, (_, i) => "old/read-" + i + ".ts");
		const harness = await setupSummary({
			config,
			branchEntries: [compactionEntry("c1", { readFiles: oldPaths, modifiedFiles: ["old/edit.ts"] })],
		});
		try {
			const result = await harness.run({
				preparation: preparation({
					fileOps: {
						read: new Set(["current/read.ts"]),
						written: new Set<string>(),
						edited: new Set(["current/edit.ts"]),
					},
				}),
			});
			const details = result?.compaction?.details;
			assert.isAtMost(details?.readFiles.length ?? 0, 200);
			assert.isAtMost(details?.modifiedFiles.length ?? 0, 200);
			assert.include(details?.readFiles ?? [], "current/read.ts");
			assert.include(details?.modifiedFiles ?? [], "current/edit.ts");
			assert.include(result?.compaction?.summary ?? "", "current/read.ts");
		} finally {
			await harness.cleanup();
		}
	});

	void it("lists a file modified in an earlier compaction as modified only", async () => {
		const harness = await setupSummary({
			config,
			branchEntries: [compactionEntry("c1", { readFiles: ["old/read.ts"], modifiedFiles: ["src/shared.ts"] })],
		});
		try {
			const result = await harness.run({
				preparation: preparation({
					fileOps: {
						read: new Set(["src/shared.ts", "src/parser.ts"]),
						written: new Set<string>(),
						edited: new Set<string>(),
					},
				}),
			});
			const compaction = result?.compaction;
			assert.sameMembers(compaction?.details.readFiles ?? [], ["src/parser.ts", "old/read.ts"]);
			assert.deepEqual(compaction?.details.modifiedFiles, ["src/shared.ts"]);
			const lists = fileLists(compaction?.summary ?? "");
			assert.sameMembers(lists.read, ["src/parser.ts", "old/read.ts"]);
			assert.deepEqual(lists.modified, ["src/shared.ts"]);
		} finally {
			await harness.cleanup();
		}
	});

	void it("keeps such a file out of the read list when the cap cut it from the modified list", async () => {
		const written = Array.from({ length: 200 }, (_, i) => "gen/file-" + String(i).padStart(3, "0") + ".ts");
		const harness = await setupSummary({
			config,
			branchEntries: [compactionEntry("c1", { readFiles: [], modifiedFiles: ["zz/shared.ts"] })],
		});
		try {
			const result = await harness.run({
				preparation: preparation({
					fileOps: { read: new Set(["zz/shared.ts"]), written: new Set(written), edited: new Set<string>() },
				}),
			});
			const details = result?.compaction?.details;
			assert.deepEqual(details?.modifiedFiles, written);
			assert.deepEqual(details?.readFiles, []);
			const lists = fileLists(result?.compaction?.summary ?? "");
			assert.notInclude(lists.modified, "zz/shared.ts");
			assert.notInclude(lists.read, "zz/shared.ts");
		} finally {
			await harness.cleanup();
		}
	});
});

void describe("session_recall", () => {
	void it("finds exact details in folded tool results", () => {
		const result = recallSession(sessionEntries(), { query: "EADDRINUSE" });
		assert.include(result, "entry r-error");
		assert.include(result, FACTS.error);
	});

	void it("indexes codemode nested calls without claiming their output", () => {
		const result = recallSession(sessionEntries(), { query: "runInBand" });
		assert.include(result, "entry r-codemode");
		assert.include(result, "Nested tool call: bash");
		assert.include(result, FACTS.command);
		assert.include(result, "status=error");
	});

	void it("fetches a bounded entry by ID and paginates with an exact offset", () => {
		const entries = [toolResult("long", "x".repeat(20_000))];
		const first = recallSession(entries, { entryId: "long" });
		assert.isAtMost(first.length, RECALL_MAX_CHARS);
		const match = first.match(/offset=(\d+)\]/);
		assert.ok(match, "expected a next offset");
		const offset = Number(match[1]);
		assert.isAbove(offset, 0);
		const second = recallSession(entries, { entryId: "long", offset });
		assert.isAtMost(second.length, RECALL_MAX_CHARS);
		assert.include(second, "chars " + offset + "-");
	});

	void it("searches within one entry around the first match", () => {
		const text = "before ".repeat(200) + "needle" + " after".repeat(200);
		const result = recallSession([toolResult("long", text)], { entryId: "long", query: "needle" });
		assert.isAtMost(result.length, RECALL_MAX_CHARS);
		assert.include(result, "needle");
		assert.include(result, "entry long");
	});

	void it("ranks the entry holding the distinctive word above bulky entries of everyday words", () => {
		const everyday = "what was the output of the file ".repeat(200);
		const entries = [toolResult("target", "EADDRINUSE on port 43117")];
		for (let i = 0; i < 59; i++) entries.push(toolResult("bulk-" + i, everyday));
		const result = recallSession(entries, { query: "what was the EADDRINUSE" });
		assert.equal(result.match(/\[entry ([^,]+),/)?.[1], "target");
	});

	void it("centres each snippet on the rarest word of the query", () => {
		const text = "the start of a long output. " + "filler words here. ".repeat(300) + "found NEEDLE-123 deep inside.";
		const entries = [toolResult("long", text), toolResult("other", "the other output"), toolResult("third", "another the output")];
		assert.include(recallSession(entries, { query: "the needle-123" }), "NEEDLE-123");
	});

	void it("jumps to the rarest word when a fetch carries a query of ordinary words", () => {
		const text = "the start. ".repeat(2_000) + "found NEEDLE-123 here. " + "the end. ".repeat(2_000);
		const entries = [toolResult("long", text), toolResult("other", "the other output")];
		const result = recallSession(entries, { entryId: "long", query: "what was the needle-123" });
		assert.isAtMost(result.length, RECALL_MAX_CHARS);
		assert.include(result, "NEEDLE-123");
	});

	void it("applies context-edit replacements and tombstones", () => {
		const entries = [
			user("u1", "old secret value"),
			user("u2", "remove me"),
			contextEdit("e1", "u1", { content: "new value" }),
			contextEdit("e2", "u2", null),
		];
		assert.include(recallSession(entries, { query: "new value" }), "entry u1");
		assert.equal(recallSession(entries, { query: "old secret" }), "No matches; try fewer or different words.");
		assert.equal(recallSession(entries, { query: "remove me" }), "No matches; try fewer or different words.");
	});

	void describe("leaves its own calls and results out of the search", () => {
		const query = "staging port";
		const script = "return await tools.session_recall({ query: " + JSON.stringify(query) + " });";
		const history = () => [
			user("u-original", "Original task: port the parser. The staging port is 43117."),
			assistantText("a-start", "Working on it."),
			user("u-change", "Change of plan: the staging port is now 43118."),
			assistantText("a-config", "Updated the staging port in config."),
		];
		const real = ["u-original", "u-change", "a-config"];
		const searched = (callId: string) => ({
			complete: true,
			calls: [{ id: callId + "/1", name: "session_recall", arguments: { query }, status: "ok" }],
		});

		void it("skips a direct call and its result", () => {
			const entries = [
				...history(),
				assistantCall("call-1", "c1", "session_recall", { query }),
				toolResult("res-1", "[entry u-original, user, score 3.1]\nThe staging port is 43117.", {
					toolCallId: "c1",
					toolName: "session_recall",
				}),
			];
			assert.sameMembers(entryIds(recallSession(entries, { query })), real);
			assert.throws(() => recallSession(entries, { entryId: "res-1" }), /no message entry/);
		});

		void it("skips a codemode script that only searched, and its result", () => {
			const entries = [
				...history(),
				assistantCall("call-1", "c1", "codemode", { code: script }),
				toolResult("res-1", "The staging port is 43117.", {
					toolCallId: "c1",
					toolName: "codemode",
					nestedCalls: searched("c1"),
				}),
			];
			assert.sameMembers(entryIds(recallSession(entries, { query })), real);
		});

		void it("skips the call being served, which has no result yet", () => {
			const entries = [...history(), assistantCall("call-1", "c1", "codemode", { code: script })];
			assert.sameMembers(entryIds(recallSession(entries, { query })), real);
		});

		void it("is not crowded out by its own earlier searches", () => {
			let branch = history();
			for (let round = 1; round <= 6; round++) {
				const callId = "c" + round;
				branch = [...branch, assistantCall("call-" + round, callId, "codemode", { code: script })];
				const result = recallSession(branch, { query });
				assert.sameMembers(entryIds(result), real, "search " + round);
				branch = [
					...branch,
					toolResult("res-" + round, result, { toolCallId: callId, toolName: "codemode", nestedCalls: searched(callId) }),
					assistantText("said-" + round, "Thinking it over."),
				];
			}
		});

		void it("keeps a script that merely mentions session_recall", () => {
			const command = "rg session_recall extensions";
			const entries = [
				user("u-ask", "Why does session_recall return stale results?"),
				assistantCall("call-1", "c1", "codemode", { code: "return await tools.bash({ command: " + JSON.stringify(command) + " });" }),
				toolResult("res-1", "extensions/compaction.ts: registerTool", {
					toolCallId: "c1",
					toolName: "codemode",
					nestedCalls: { complete: true, calls: [{ id: "c1/1", name: "bash", arguments: { command }, status: "ok" }] },
				}),
			];
			assert.sameMembers(entryIds(recallSession(entries, { query: "session_recall" })), ["u-ask", "call-1", "res-1"]);
		});

		void it("keeps the other calls of a script that also searched", () => {
			const entries = [
				...history(),
				assistantCall("call-1", "c1", "codemode", { code: "search, then run the tests" }),
				toolResult("res-1", "done", {
					toolCallId: "c1",
					toolName: "codemode",
					nestedCalls: {
						complete: true,
						calls: [
							{ id: "c1/1", name: "session_recall", arguments: { query }, status: "ok" },
							{ id: "c1/2", name: "bash", arguments: { command: "npm test -- --runInBand" }, status: "error", error: "EADDRINUSE" },
						],
					},
				}),
			];
			assert.deepEqual(entryIds(recallSession(entries, { query: "runInBand" })), ["res-1"]);
			const text = recallSession(entries, { entryId: "res-1" });
			assert.include(text, "Nested tool call: bash");
			assert.notInclude(text, "session_recall");
		});

		void it("does not take an incomplete record of nested calls for a search", () => {
			const entries = [
				...history(),
				assistantCall("call-1", "c1", "codemode", { code: "search, and maybe more" }),
				toolResult("res-1", "The staging port is 43117.", {
					toolCallId: "c1",
					toolName: "codemode",
					nestedCalls: { ...searched("c1"), complete: false },
				}),
			];
			assert.include(entryIds(recallSession(entries, { query })), "res-1");
		});

		void it("does not take a call for unanswered when a context edit removed its result", () => {
			const entries = [
				user("u-ask", "Run the suite"),
				assistantCall("call-1", "c1", "codemode", { code: "return await tools.bash({ command: \"npm test -- --runInBand\" });" }),
				toolResult("res-1", "ok", { toolCallId: "c1", toolName: "codemode" }),
				contextEdit("e1", "res-1", null),
			];
			assert.deepEqual(entryIds(recallSession(entries, { query: "runInBand" })), ["call-1"]);
		});
	});

	void it("rejects missing arguments and unknown entry IDs", () => {
		assert.throws(() => recallSession([], {}), /needs a query or an entryId/);
		assert.throws(() => recallSession([], { entryId: "missing" }), /no message entry/);
		assert.throws(() => recallSession([], { query: "x", offset: -1 }), /non-negative/);
	});

	void it("is registered as a tool that codemode can call", async () => {
		const { tools } = loadPlugin(() => "unused");
		const tool = tools.get("session_recall");
		assert.ok(tool, "expected session_recall to be registered");
		assert.match(tool.description, /raw history/);
		const result = await tool.execute("call-1", { query: "EADDRINUSE" }, undefined, undefined, {
			sessionManager: { getBranch: () => sessionEntries() },
		});
		assert.isUndefined(result.isError);
		assert.include(result.content[0]?.text ?? "", FACTS.error);
	});
});

void describe.each(writers)("repeated compaction, written by %s", (_writer, config) => {
	void it("keeps source-backed constraints and recall through 25 compactions", async () => {
		let compactions = 0;
		// Deliberately lossy: only the anchor can carry the details forward.
		const harness = await setupSummary({
			config,
			reply: () => response("## Goal\nLossy summary " + compactions + "\n## Progress\nStill working"),
		});
		try {
			let branch = sessionEntries();
			let previousSummary: string | undefined;
			for (compactions = 1; compactions <= 25; compactions++) {
				const kept = "kept-" + compactions;
				branch = [
					...branch,
					user("u-progress-" + compactions, "Progress update " + compactions),
					assistantText("a-progress-" + compactions, "Working on step " + compactions),
					user(kept, "Recent tail " + compactions),
				];
				const result = await harness.run({
					branchEntries: branch,
					preparation: preparation({
						firstKeptEntryId: kept,
						previousSummary,
						fileOps: {
							read: new Set(["src/read-" + compactions + ".ts"]),
							written: new Set<string>(),
							edited: new Set(["src/edit-" + compactions + ".ts"]),
						},
					}),
				});
				const compaction = result?.compaction;
				assert.ok(compaction, "compaction " + compactions);
				previousSummary = compaction.summary;
				branch = [...branch, compactionEntry("c-" + compactions, compaction.details)];
				assert.notInclude(prompt(harness.requests.at(-1)), "<pi-compaction-anchor>", "request " + compactions);

				if (![1, 10, 20, 25].includes(compactions)) continue;
				const label = "compaction " + compactions;
				const summary = compaction.summary;
				assert.isAtMost(summary.length, SUMMARY_MAX_CHARS + ANCHOR_MAX_CHARS + 2, label);
				assert.equal(summary.split("<pi-compaction-anchor>").length - 1, 1, label);
				assert.notInclude(stripAnchor(summary), "<pi-compaction-anchor>", label);
				assert.include(summary, "Later user messages override earlier ones", label);
				for (const fact of [FACTS.original, FACTS.withdrawal, FACTS.portAfter]) assert.include(summary, fact, label);
				assert.include(recallSession(branch, { query: "EADDRINUSE" }), "entry r-error", label);
				assert.include(recallSession(branch, { query: "runInBand" }), "entry r-codemode", label);
				assert.include(recallSession(branch, { entryId: "r-codemode" }), FACTS.path, label);
			}
			assert.lengthOf(harness.requests, 25);
		} finally {
			await harness.cleanup();
		}
	});
});
