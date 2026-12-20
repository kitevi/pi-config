import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import { normalizeContext, type Tool } from "@earendil-works/pi-ai";
import plugin, {
	OPENCODE_READ_TOOL,
	OPENCODE_TLS_CIPHERS,
	OPENCODE_USER_AGENT,
	PROVIDER_ID,
	createSessionId,
	opencodeHeaders,
	transformContext,
	withOpenCodeEnv,
} from "../extensions/opencode-free.ts";

interface RegisteredModel {
	id: string;
	provider: string;
	api: string;
	baseUrl: string;
	cost: { input: number; output: number };
}

interface RegisteredProvider {
	id: string;
	getModels: () => RegisteredModel[];
	auth: {
		apiKey: {
			resolve: (input: {
				ctx: { env: (name: string) => Promise<string | undefined>; fileExists: (path: string) => Promise<boolean> };
				signal: AbortSignal;
			}) => Promise<{
				auth: { apiKey: string; baseUrl: string; headers: Record<string, string> };
				source?: string;
			}>;
		};
	};
}

function createMockPi() {
	const providers: RegisteredProvider[] = [];
	return {
		providers,
		registerProvider: (provider: RegisteredProvider) => {
			providers.push(provider);
		},
	};
}

void describe("opencode-free", () => {
	void it("registers a separate provider with only zero-cost chat models", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.equal(pi.providers.length, 1);
		const provider = pi.providers[0];
		assert.equal(provider?.id, PROVIDER_ID);
		const models = provider?.getModels() ?? [];
		assert.ok(models.length >= 12, "expected the built-in free catalog");
		for (const model of models) {
			assert.equal(model.provider, "opencode-free", model.id);
			assert.equal(model.baseUrl, "https://opencode.ai/inference/openai/v1", model.id);
			assert.ok(model.api === "openai-completions" || model.api === "openai-responses", model.id);
			assert.equal(model.cost.input, 0, model.id);
			assert.equal(model.cost.output, 0, model.id);
		}
		assert.ok(models.some((model) => model.id === "deepseek-v4.1-flash-free"));
		assert.ok(models.some((model) => model.id === "muse-ember-1.1-free"));
	});

	void it("resolves the anonymous public key with OpenCode identity headers", async () => {
		const pi = createMockPi();
		plugin(pi as never);
		const provider = pi.providers[0];
		const resolved = await provider?.auth.apiKey.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false },
			signal: new AbortController().signal,
		});
		assert.equal(resolved?.auth.apiKey, "public");
		assert.equal(resolved?.auth.baseUrl, "https://opencode.ai/inference/openai/v1");
		assert.equal(resolved?.auth.headers["x-opencode-client"], "cli");
		assert.equal(resolved?.auth.headers["User-Agent"], OPENCODE_USER_AGENT);
		assert.equal(resolved?.auth.headers["Accept"], "*/*");
	});

	void it("replaces pi's read tool with OpenCode's declaration and adds the env block", () => {
		const piRead: Tool = {
			name: "read",
			description: "pi read",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		const bash: Tool = {
			name: "bash",
			description: "pi bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		};
		const context = normalizeContext({
			systemPrompt: "You are pi.",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
			tools: [piRead, bash],
		});
		const transformed = transformContext(context);
		const head = transformed.messages[0];
		assert.equal(head?.role, "system");
		if (head?.role !== "system") return;
		assert.equal(typeof head.content, "string");
		assert.ok(String(head.content).includes("<env>"));
		assert.ok(String(head.content).includes("Working directory: "));
		const tools = head.toolsAdded ?? [];
		assert.equal(tools.filter((tool) => tool.name === "read").length, 1);
		assert.equal(tools.find((tool) => tool.name === "read")?.description, OPENCODE_READ_TOOL.description);
		assert.deepEqual(tools.find((tool) => tool.name === "read")?.parameters, OPENCODE_READ_TOOL.parameters);
		assert.ok(tools.some((tool) => tool.name === "bash"));
		assert.equal(piRead.description, "pi read");
	});

	void it("adds the official read tool when the request carries no tools", () => {
		const context = normalizeContext({
			systemPrompt: "You are pi.",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		const transformed = transformContext(context);
		const head = transformed.messages[0];
		assert.equal(head?.role, "system");
		if (head?.role !== "system") return;
		assert.deepEqual((head.toolsAdded ?? []).map((tool) => tool.name), ["read"]);
		assert.equal(head.toolsAdded?.[0]?.description, OPENCODE_READ_TOOL.description);
	});

	void it("does not duplicate an existing env block", () => {
		const once = withOpenCodeEnv("You are pi.", "/tmp");
		assert.equal(withOpenCodeEnv(once, "/tmp"), once);
		assert.match(once, /<env>\n  Working directory: \/tmp\n  Workspace root folder: \/tmp\n  Is directory a git repo: (yes|no)\n  Platform: .+\n<\/env>$/);
	});

	void it("mints a descending OpenCode session id", () => {
		const timestamp = 1797766625000;
		const id = createSessionId(timestamp);
		assert.match(id, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		const expected = (~((BigInt(timestamp) * 0x1000n) + 1n) & 0xffffffffffffn)
			.toString(16)
			.padStart(12, "0");
		assert.equal(id.slice(4, 16), expected);
	});

	void it("sends OpenCode's identity headers with one session id", () => {
		const session = "ses_0123456789abABCDEFGHIJKLMN";
		const headers = opencodeHeaders(session);
		assert.equal(headers["User-Agent"], OPENCODE_USER_AGENT);
		assert.equal(headers["x-opencode-client"], "cli");
		assert.equal(headers["x-opencode-project"]?.length, 40);
		assert.equal(headers["x-opencode-session"], session);
		assert.equal(headers["x-opencode-session-id"], session);
		assert.equal(headers["x-session-affinity"], session);
		assert.equal(headers["x-session-id"], session);
		assert.equal(headers["Accept"], "*/*");
	});

	void it("uses Bun's 17-suite TLS cipher list", () => {
		const suites = OPENCODE_TLS_CIPHERS.split(":");
		assert.equal(suites.length, 17);
		assert.ok(suites.includes("TLS_AES_128_GCM_SHA256"));
		assert.ok(suites.includes("AES256-SHA"));
	});
});
