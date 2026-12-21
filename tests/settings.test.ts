import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	type CreateAgentSessionOptions,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

type SessionModel = NonNullable<CreateAgentSessionOptions["model"]>;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const REASONING_MODEL: SessionModel = {
	id: "fixture",
	name: "Fixture",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://fixture.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

void describe("settings.json in a pi session", () => {
	let dir = "";
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pi-config-session-"));
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	});

	async function startSession(model: SessionModel) {
		const settings = JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8"));
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			model,
			settingsManager: SettingsManager.inMemory({ ...settings, packages: [] }),
			sessionManager: SessionManager.inMemory(dir),
		});
		return session;
	}

	void it("keeps git from opening an editor in the model's bash calls and the user's ! commands", async () => {
		for (const name of ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_MERGE_AUTOEDIT"]) vi.stubEnv(name, "from-environment");
		const command = "git var GIT_EDITOR; git var GIT_SEQUENCE_EDITOR; echo $GIT_MERGE_AUTOEDIT";
		const session = await startSession(REASONING_MODEL);
		try {
			const bash = session.agent.state.tools.find((tool) => tool.name === "bash");
			assert.ok(bash);
			const { content } = await bash.execute("call", { command });
			assert.deepEqual(content, [{ type: "text", text: "true\ntrue\nno\n" }]);
			assert.equal((await session.executeBash(command)).output, "true\ntrue\nno\n");
		} finally {
			session.dispose();
		}
	});

	void it("starts reasoning models at the highest thinking level they support", async () => {
		for (const [model, expected] of [
			[{ ...REASONING_MODEL, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }, "max"],
			[REASONING_MODEL, "high"],
		] as const) {
			const session = await startSession(model);
			assert.equal(session.thinkingLevel, expected);
			session.dispose();
		}
	});
});
