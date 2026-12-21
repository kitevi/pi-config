import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	type FauxProviderHandle,
	type FauxResponseStep,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, it } from "vitest";
import compactByWindow, { settingsForWindow } from "../extensions/compact-by-window.ts";

type Task = (...responses: FauxResponseStep[]) => Promise<string[]>;

const PI_DEFAULTS = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };

void describe("compact-by-window limits", () => {
	void it.each([
		// window, compacts during a task at, after a finished one at, keeps of the recent messages
		[32_768, 27_853, 22_937, 4_915],
		[65_536, 55_706, 45_875, 9_830],
		[131_072, 114_688, 91_750, 19_660],
		[232_000, 215_616, 162_400, 20_000],
		[262_144, 245_760, 183_500, 20_000],
		[524_288, 507_904, 200_000, 20_000],
		[1_048_576, 1_032_192, 200_000, 20_000],
	])("a %i-token window", (window, during, after, keep) => {
		const running = settingsForWindow(PI_DEFAULTS, window, false);
		const finished = settingsForWindow(PI_DEFAULTS, window, true);
		assert.equal(window - running.reserveTokens, during);
		assert.equal(window - finished.reserveTokens, after);
		assert.deepEqual([running.keepRecentTokens, finished.keepRecentTokens], [keep, keep]);
	});

	void it("keeps a configured limit that compacts earlier, and compaction that is off", () => {
		const settings = { enabled: false, reserveTokens: 900_000, keepRecentTokens: 1_000 };
		assert.deepEqual(settingsForWindow(settings, 1_048_576, true), {
			enabled: false,
			reserveTokens: 848_576,
			keepRecentTokens: 1_000,
		});
		assert.equal(settingsForWindow({ ...settings, reserveTokens: 2_000 }, 32_768, false).reserveTokens, 2_000);
	});
});

void describe("compact-by-window in a pi session", () => {
	let dir = "";
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "compact-by-window-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	/**
	 * Runs tasks in a session on the 100k window, whose limits are 85k during a task and 70k after it. Each task
	 * returns the steps pi took, when the task ended, and when pi compacted.
	 */
	async function withSession(use: (session: AgentSession, task: Task, faux: FauxProviderHandle) => Promise<void>) {
		const faux = fauxProvider({
			models: [
				{ id: "100k", contextWindow: 100_000 },
				{ id: "200k", contextWindow: 200_000 },
			],
		});
		const log: string[] = [];
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			extensionFactories: [
				(pi) => pi.registerProvider(faux.provider),
				compactByWindow,
				(pi) => {
					pi.registerTool({
						name: "fill",
						label: "Fill",
						description: "Returns a text of the given size",
						parameters: Type.Object({ tokens: Type.Number() }),
						execute: async (_id, { tokens }) => ({
							content: [{ type: "text", text: "x".repeat(tokens * 4) }],
							details: undefined,
						}),
					});
					pi.on("turn_start", () => void log.push("step"));
					pi.on("agent_end", () => void log.push("end"));
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
						log.push("compact");
						return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } };
					});
				},
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			model: faux.getModel(),
			settingsManager,
			resourceLoader,
			sessionManager: SessionManager.inMemory(dir),
			tools: ["fill"],
		});
		await session.bindExtensions({});
		try {
			await use(
				session,
				async (...responses) => {
					log.length = 0;
					faux.setResponses(responses);
					await session.prompt("go");
					return [...log];
				},
				faux,
			);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	}

	const fill = (tokens: number) => fauxAssistantMessage(fauxToolCall("fill", { tokens }), { stopReason: "toolUse" });
	const done = fauxAssistantMessage("done");

	void it("compacts once the task is finished, not while it runs", () =>
		withSession(async (_session, task) => {
			assert.deepEqual(await task(fill(20_000), done), ["step", "step", "end"]);
			assert.deepEqual(await task(fill(55_000), fill(1_000), done), ["step", "step", "step", "end", "compact"]);
		}));

	void it("still compacts during a task that fills the window", () =>
		withSession(async (_session, task) => {
			assert.deepEqual(await task(fill(90_000), done), ["step", "compact", "step", "end"]);
		}));

	void it("does not take a failed task for a finished one", () =>
		withSession(async (_session, task) => {
			const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture failure" });
			assert.deepEqual(await task(fill(75_000), failed), ["step", "step", "end"]);
		}));

	void it("compacts for a smaller window before the next task", () =>
		withSession(async (session, task, faux) => {
			await session.setModel(faux.getModel("200k")!);
			assert.deepEqual(await task(fill(75_000), done), ["step", "step", "end"]);
			await session.setModel(faux.getModel("100k")!);
			assert.deepEqual(await task(done), ["compact", "step", "end"]);
		}));

	void it("gives pi its own method back when the session shuts down", async () => {
		const original = SettingsManager.prototype.getCompactionSettings;
		await withSession(async () => assert.notEqual(SettingsManager.prototype.getCompactionSettings, original));
		assert.equal(SettingsManager.prototype.getCompactionSettings, original);
	});
});
