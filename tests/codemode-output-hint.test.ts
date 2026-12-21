import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, it } from "vitest";
import outputHint from "../extensions/codemode-output-hint.ts";

const appendSystem = join(dirname(dirname(fileURLToPath(import.meta.url))), "APPEND_SYSTEM.md");
const numberedLines = (length: number) => Array.from({ length }, (_, i) => `line ${i}`).join("\n").slice(0, length);

void describe("codemode-output-hint with pi's own codemode", () => {
	let dir = "";
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "codemode-output-hint-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	/** What the model gets back for a script that returns `numberedLines(length)`. */
	async function codemodeReturn(length: number): Promise<string> {
		const code = `return Array.from({ length: ${length} }, (_, i) => "line " + i).join("\\n").slice(0, ${length});`;
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const settingsManager = SettingsManager.inMemory({ codemode: { mode: "only" } });
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			extensionFactories: [
				{ name: "codemode", factory: createCodemodeExtension(), builtin: true },
				(pi) => pi.registerProvider(faux.provider),
				outputHint,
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
			tools: ["codemode"],
		});
		try {
			await session.prompt("go");
			const result = session.messages.find((message) => message.role === "toolResult");
			assert.ok(result, "the script ran");
			return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		} finally {
			session.dispose();
		}
	}

	void it("names the full text at pi's cut, at the cap APPEND_SYSTEM.md states", async () => {
		const stated = /prints at most ([\d,]+) characters/.exec(await readFile(appendSystem, "utf8"))?.[1];
		assert.ok(stated, "APPEND_SYSTEM.md states the cap");
		const cap = Number(stated.replaceAll(",", ""));

		const whole = await codemodeReturn(cap);
		assert.ok(whole.endsWith(numberedLines(cap)), "a return at the cap arrives whole");
		assert.doesNotMatch(whole, /Full text:/);

		const full = numberedLines(cap + 5_000);
		const cut = await codemodeReturn(full.length);
		const gap = /\n\n…\d+ tokens truncated… Full text: (\S+)\nYou already have the text [^\n]*\n\n/.exec(cut);
		assert.ok(gap?.[1], "the gap names the full text and how to search it");
		try {
			assert.equal(await readFile(gap[1], "utf8"), full);
		} finally {
			await rm(gap[1], { force: true });
		}
		// APPEND_SYSTEM.md tells the model that each side of the gap holds half the cap.
		assert.ok(cut.slice(0, gap.index).endsWith(`\n\n${full.slice(0, cap / 2)}`));
		assert.ok(cut.slice(gap.index + gap[0].length).startsWith(`${full.slice(-cap / 2)}\n\n`));
	});
});
