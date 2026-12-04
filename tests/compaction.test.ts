import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "vitest";
import plugin, { readSummaryModel, SETTLE_COMPACT_TOKENS } from "../extensions/compaction.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Notice = { message: string; level: string };
type Component = { render: (width: number) => readonly string[] };
type Renderer = (entry: unknown, options: unknown, theme: unknown) => Component | undefined;
type Appended = { customType: string; data?: unknown };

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

interface Request {
	model: unknown;
	context: { messages: Array<{ role: string; content: string | Array<{ text: string }> }> };
	options: Record<string, unknown>;
}

/** The prompt pi sends: the user message that wraps the serialized conversation. */
function prompt(request: Request | undefined): string {
	const content = request?.context.messages.find((message) => message.role === "user")?.content ?? "";
	return typeof content === "string" ? content : content.map((block) => block.text).join("");
}

/** The reason a fallback entry stores. */
function reasonOf(entry: Appended | undefined): string {
	return String((entry?.data as { reason?: unknown } | undefined)?.reason);
}

/** Loads the extension into a stand-in for pi that records what it registers and appends. */
function loadPlugin(configPath: () => string) {
	const handlers = new Map<string, Handler>();
	const renderers = new Map<string, Renderer>();
	const entries: Appended[] = [];
	let sent = 0;
	plugin(
		{
			on: (event: string, handler: Handler) => handlers.set(event, handler),
			registerEntryRenderer: (customType: string, renderer: Renderer) => renderers.set(customType, renderer),
			appendEntry: (customType: string, data?: unknown) => entries.push({ customType, data }),
			// A message would reach the model; the notice must not be one.
			sendMessage: () => sent++,
			sendUserMessage: () => sent++,
		} as never,
		configPath,
	);
	return { handlers, renderers, entries, sent: () => sent };
}

async function setupSummary(
	options: { config?: string; known?: boolean; reply?: () => unknown; branchEntries?: unknown[]; mode?: string } = {},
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
		ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
		modelRegistry: {
			find: (provider: string, id: string) => {
				lookups.push(`${provider}/${id}`);
				return options.known === false ? undefined : summarizer;
			},
			streamSimple: (model: unknown, context: Request["context"], requestOptions: Request["options"]) => {
				requests.push({ model, context, options: requestOptions });
				return { result: async () => (options.reply ?? (() => response("## Goal\nStricter parser")))() };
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
		const harness = await setupSummary({ config: goodConfig, reply: () => replies.shift() });
		try {
			const result = await harness.run({
				preparation: preparation({
					isSplitTurn: true,
					turnPrefixMessages: [{ role: "user", content: "A turn that outgrew the budget", timestamp: 3 }],
				}),
			});
			assert.isUndefined(result);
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

	void describe("falls back to pi's summarizer and says why", () => {
		const cases: Array<[string, Parameters<typeof setupSummary>[0], RegExp]> = [
			["malformed JSON", { config: "{ not json" }, /compaction\.json: /],
			["a missing model", { config: JSON.stringify({ provider: "stub" }) }, /must hold a "provider" and a "model" string/],
			["blank names", { config: JSON.stringify({ provider: " ", model: "" }) }, /must hold a "provider" and a "model" string/],
			["a config that is not an object", { config: "[]" }, /must hold a "provider" and a "model" string/],
			["a model pi does not know", { config: goodConfig, known: false }, /names stub\/summarizer, which pi does not know/],
			[
				"a failed request",
				{ config: goodConfig, reply: () => response("", "error", "invalid request") },
				/Summary by stub\/summarizer failed \(Summarization failed: invalid request\)/,
			],
			[
				"a reply cut off at the token cap",
				{ config: goodConfig, reply: () => response("## Goal\nhalf", "length") },
				/Summary by stub\/summarizer failed \(.*token cap/,
			],
			[
				"a reply with no text",
				{ config: goodConfig, reply: () => response("") },
				/Summary by stub\/summarizer failed \(Summarization failed: the model returned no summary\)/,
			],
			[
				"a request that throws",
				{
					config: goodConfig,
					reply: () => {
						throw new Error("socket closed");
					},
				},
				/Summary by stub\/summarizer failed \(socket closed\)/,
			],
		];

		for (const [label, options, expected] of cases) {
			void it(label, async () => {
				const harness = await setupSummary(options);
				try {
					assert.isUndefined(await harness.run());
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
	const failing = { config: goodConfig, reply: () => response("", "error", "invalid request") };

	void it("is a chat entry that never reaches the model", async () => {
		const harness = await setupSummary(failing);
		try {
			assert.isUndefined(await harness.run());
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
			assert.isUndefined(await harness.run());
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
			reply: () => {
				throw new Error("502 Bad Gateway\n\n<html>\n\tnginx</html>");
			},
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
