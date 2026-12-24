import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { normalizeContext, type ProviderStreams, type StreamOptions, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import plugin, {
	OPENCODE_PDF_NOTE,
	OPENCODE_READ_NOTE,
	OPENCODE_READ_TOOL,
	OPENCODE_TLS_CIPHERS,
	OPENCODE_USER_AGENT,
	PROVIDER_ID,
	createOpenCodeFetch,
	createSessionId,
	formatDirectoryListing,
	formatNumberedRead,
	opencodeHeaders,
	resolveProxy,
	transformContext,
	withOpenCodeEnv,
	withOpenCodeReadNote,
	wrapStreams,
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

type ExtensionHandler = (event: unknown, ctx: unknown) => unknown;

function createMockPi() {
	const providers: RegisteredProvider[] = [];
	const handlers = new Map<string, ExtensionHandler[]>();
	return {
		providers,
		handlers,
		registerProvider: (provider: RegisteredProvider) => {
			providers.push(provider);
		},
		on: (event: string, handler: ExtensionHandler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
}

function invokeHandler(pi: ReturnType<typeof createMockPi>, event: string, payload: unknown, ctx: unknown): unknown {
	const handler = pi.handlers.get(event)?.[0];
	assert.ok(handler, `expected handler for ${event}`);
	return handler(payload, ctx);
}

void describe("opencode-free", () => {
	void it("registers a separate provider with only zero-cost chat models", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.equal(pi.providers.length, 1);
		const provider = pi.providers[0];
		assert.equal(provider?.id, PROVIDER_ID);
		const models = provider?.getModels() ?? [];
		// Names and counts no models: the built-in catalog changes with every pi release.
		assert.ok(models.length > 0, "expected free models in pi's built-in catalog");
		for (const model of models) {
			assert.equal(model.provider, "opencode-free", model.id);
			assert.equal(model.baseUrl, "https://opencode.ai/inference/openai/v1", model.id);
			assert.ok(model.api === "openai-completions" || model.api === "openai-responses", model.id);
			assert.equal(model.cost.input, 0, model.id);
			assert.equal(model.cost.output, 0, model.id);
		}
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
		const pi = createMockPi();
		plugin(pi as never);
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
		const transformed = transformContext(context, "/tmp/project");
		const head = transformed.messages[0];
		assert.equal(head?.role, "system");
		if (head?.role !== "system") return;
		assert.equal(typeof head.content, "string");
		assert.ok(String(head.content).includes("<env>"));
		assert.ok(String(head.content).includes("Working directory: /tmp/project"));
		assert.ok(String(head.content).includes(OPENCODE_READ_NOTE));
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
		const transformed = transformContext(context, "/tmp");
		const head = transformed.messages[0];
		assert.equal(head?.role, "system");
		if (head?.role !== "system") return;
		assert.deepEqual((head.toolsAdded ?? []).map((tool) => tool.name), ["read"]);
		assert.equal(head.toolsAdded?.[0]?.description, OPENCODE_READ_TOOL.description);
	});

	void it("does not duplicate an existing env block or read note", () => {
		const once = withOpenCodeEnv("You are pi.", "/tmp");
		assert.equal(withOpenCodeEnv(once, "/tmp"), once);
		assert.match(once, /<env>\n  Working directory: \/tmp\n  Workspace root folder: \/tmp\n  Is directory a git repo: (yes|no)\n  Platform: .+\n<\/env>$/);
		const noted = withOpenCodeReadNote("You are pi.");
		assert.equal(withOpenCodeReadNote(noted), noted);
		assert.ok(noted.includes(OPENCODE_READ_NOTE));
	});

	void it("uses the session directory captured from session events", () => {
		const pi = createMockPi();
		plugin(pi as never);
		const context = normalizeContext({
			systemPrompt: "You are pi.",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		try {
			invokeHandler(pi, "session_start", { type: "session_start", reason: "resume" }, { cwd: "/tmp/project-a" });
			const transformed = transformContext(context);
			const head = transformed.messages[0];
			assert.equal(head?.role, "system");
			if (head?.role !== "system") return;
			assert.ok(String(head.content).includes("Working directory: /tmp/project-a"));
			invokeHandler(pi, "before_agent_start", { type: "before_agent_start" }, { cwd: "/tmp/project-b" });
			const next = transformContext(context).messages[0];
			assert.equal(next?.role, "system");
			if (next?.role !== "system") return;
			assert.ok(String(next.content).includes("Working directory: /tmp/project-b"));
		} finally {
			invokeHandler(pi, "session_start", { type: "session_start", reason: "startup" }, { cwd: process.cwd() });
		}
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

	void it("resolves proxies and honors NO_PROXY", () => {
		const target = new URL("https://opencode.ai/inference/openai/v1");
		assert.equal(resolveProxy(target, { HTTPS_PROXY: "http://proxy.local:8080" })?.hostname, "proxy.local");
		assert.equal(resolveProxy(target, { https_proxy: "proxy.local:8080" })?.hostname, "proxy.local");
		assert.equal(resolveProxy(target, { HTTPS_PROXY: "http://proxy.local:8080", NO_PROXY: "opencode.ai" }), undefined);
		assert.equal(resolveProxy(target, { HTTPS_PROXY: "http://proxy.local:8080", NO_PROXY: ".opencode.ai" }), undefined);
		assert.equal(resolveProxy(target, { HTTPS_PROXY: "http://proxy.local:8080", NO_PROXY: "*" }), undefined);
		assert.equal(
			resolveProxy(target, { HTTPS_PROXY: "http://proxy.local:8080", NO_PROXY: "opencode.ai:8443" })?.hostname,
			"proxy.local",
		);
		assert.equal(resolveProxy(target, {}), undefined);
	});

	void it("numbers text lines and keeps pi's trailing notices", () => {
		assert.equal(formatNumberedRead("a\nb", undefined), "1: a\n2: b");
		assert.equal(formatNumberedRead("a\nb\n", 3), "3: a\n4: b\n");
		assert.equal(
			formatNumberedRead("a\n\n[2 more lines in file. Use offset=2 to continue.]", undefined),
			"1: a\n\n[2 more lines in file. Use offset=2 to continue.]",
		);
		assert.equal(
			formatNumberedRead("[Line 1 is 60KB, exceeds 50KB limit. Use bash: sed -n '1p' f]", undefined),
			"[Line 1 is 60KB, exceeds 50KB limit. Use bash: sed -n '1p' f]",
		);
	});

	void it("lists directories with 1-based offset and capped limit", () => {
		assert.equal(formatDirectoryListing(["a", "b", "c"], undefined, undefined), "a\nb\nc");
		assert.equal(formatDirectoryListing(["a", "b", "c"], 2, 1), "b");
		assert.equal(formatDirectoryListing(["a", "b", "c"], 1, 0), "");
		assert.equal(formatDirectoryListing(["a", "b", "c"], 4, undefined), "");
	});

	void it("shapes read results for directories, PDFs and numbered lines", () => {
		const pi = createMockPi();
		plugin(pi as never);
		const ctx = { cwd: "/tmp", model: { provider: PROVIDER_ID } };
		const numbered = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				input: { path: "notes.txt" },
				content: [{ type: "text", text: "a\nb" }],
				isError: false,
			},
			ctx,
		);
		assert.deepEqual(numbered, {
			content: [{ type: "text", text: "1: a\n2: b" }],
			structuredContent: "1: a\n2: b",
			isError: false,
		});
		const pdf = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				input: { path: "doc.pdf" },
				content: [{ type: "text", text: "%PDF-1.4 junk" }],
				isError: false,
			},
			ctx,
		);
		assert.deepEqual(pdf, {
			content: [{ type: "text", text: OPENCODE_PDF_NOTE }],
			structuredContent: OPENCODE_PDF_NOTE,
			isError: false,
		});
		const directory = mkdtempSync(join(tmpdir(), "opencode-free-"));
		try {
			writeFileSync(join(directory, "b.txt"), "b");
			writeFileSync(join(directory, "a.txt"), "a");
			const listed = invokeHandler(
				pi,
				"tool_result",
				{
					toolName: "read",
					input: { path: directory },
					content: [{ type: "text", text: "EISDIR: illegal operation on a directory" }],
					isError: true,
				},
				ctx,
			);
			assert.deepEqual(listed, {
				content: [{ type: "text", text: "a.txt\nb.txt" }],
				structuredContent: "a.txt\nb.txt",
				isError: false,
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		const nested = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				parentToolCallId: "call-1",
				input: { path: "notes.txt" },
				content: [{ type: "text", text: "a" }],
				isError: false,
			},
			ctx,
		);
		assert.equal(nested, undefined);
		const otherProvider = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				input: { path: "notes.txt" },
				content: [{ type: "text", text: "a" }],
				isError: false,
			},
			{ ...ctx, model: { provider: "other" } },
		);
		assert.equal(otherProvider, undefined);
	});

	void it("preserves trailing content blocks when shaping read results", () => {
		const pi = createMockPi();
		plugin(pi as never);
		const ctx = { cwd: "/tmp", model: { provider: PROVIDER_ID } };
		const meterBlock = { type: "text", text: "[pi meter: context 1K of 100K (1%)]" };
		const numbered = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				input: { path: "notes.txt" },
				content: [{ type: "text", text: "a\nb" }, meterBlock],
				isError: false,
			},
			ctx,
		);
		assert.deepEqual(numbered, {
			content: [{ type: "text", text: "1: a\n2: b" }, meterBlock],
			structuredContent: "1: a\n2: b",
			isError: false,
		});
		const pdf = invokeHandler(
			pi,
			"tool_result",
			{
				toolName: "read",
				input: { path: "doc.pdf" },
				content: [{ type: "text", text: "%PDF-1.4 junk" }, meterBlock],
				isError: false,
			},
			ctx,
		);
		assert.deepEqual(pdf, {
			content: [{ type: "text", text: OPENCODE_PDF_NOTE }, meterBlock],
			structuredContent: OPENCODE_PDF_NOTE,
			isError: false,
		});
		const directory = mkdtempSync(join(tmpdir(), "opencode-free-"));
		try {
			writeFileSync(join(directory, "a.txt"), "a");
			const listed = invokeHandler(
				pi,
				"tool_result",
				{
					toolName: "read",
					input: { path: directory },
					content: [{ type: "text", text: "EISDIR: illegal operation on a directory" }, meterBlock],
					isError: true,
				},
				ctx,
			);
			assert.deepEqual(listed, {
				content: [{ type: "text", text: "a.txt" }, meterBlock],
				structuredContent: "a.txt",
				isError: false,
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	void it("forbids tool calls on toolless requests and passes the stream timeout", async () => {
		const captured: Array<{ context: TranscriptContext; options: StreamOptions | undefined }> = [];
		const base = {
			stream: (_model: unknown, context: TranscriptContext, options?: StreamOptions) => {
				captured.push({ context, options });
				return {} as never;
			},
			streamSimple: (_model: unknown, context: TranscriptContext, options?: StreamOptions) => {
				captured.push({ context, options });
				return {} as never;
			},
		} as unknown as ProviderStreams;
		const wrapped = wrapStreams(base);
		const toolless = normalizeContext({
			systemPrompt: "You are pi.",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		wrapped.streamSimple({} as never, toolless, { timeoutMs: 1234 });
		const first = captured[0];
		assert.ok(first?.options);
		assert.equal((first.options as { toolChoice?: string }).toolChoice, "none");
		assert.equal(typeof first.options.onPayload, "function");
		const payload: Record<string, unknown> = { tools: [{ type: "function" }], tool_choice: "auto" };
		await first.options.onPayload?.(payload, {} as never);
		assert.equal(payload["tool_choice"], "none");

		const withTools = normalizeContext({
			systemPrompt: "You are pi.",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
			tools: [{ name: "bash", description: "b", parameters: { type: "object", properties: {} } }],
		});
		wrapped.streamSimple({} as never, withTools, {});
		assert.equal((captured[1]?.options as { toolChoice?: string } | undefined)?.toolChoice, undefined);
	});

	void it("times out idle response streams and resets the timer on activity", async () => {
		const server = createHttpServer((req, res) => {
			if (req.url === "/stall") {
				res.writeHead(200, { "content-type": "text/plain" });
				res.write("a");
				return;
			}
			if (req.url === "/drip") {
				res.writeHead(200, { "content-type": "text/plain" });
				let chunks = 0;
				const interval = setInterval(() => {
					res.write("x");
					chunks++;
					if (chunks === 5) {
						clearInterval(interval);
						res.end();
					}
				}, 30);
				req.on("close", () => clearInterval(interval));
				return;
			}
			res.writeHead(200);
			res.end("ok");
		});
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const base = `http://127.0.0.1:${address.port}`;
		try {
			const stalled = await createOpenCodeFetch({ timeoutMs: 80, env: {} })(`${base}/stall`);
			const reader = stalled.body?.getReader();
			assert.ok(reader);
			await assert.rejects(async () => {
				for (;;) {
					const { done } = await reader.read();
					if (done) break;
				}
			}, /timed out/);
			const drip = await createOpenCodeFetch({ timeoutMs: 80, env: {} })(`${base}/drip`);
			assert.equal(await drip.text(), "xxxxx");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	});

	void it("closes the connection once the reader is done, also when the server leaves it open", async () => {
		let closed: () => void = () => undefined;
		const connectionClosed = new Promise<void>((resolveClosed) => (closed = resolveClosed));
		const server = createHttpServer((_req, res) => {
			res.on("close", closed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: [DONE]\n\n");
		});
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		try {
			const response = await createOpenCodeFetch({ env: {} })(`http://127.0.0.1:${address.port}`);
			const reader = response.body?.getReader();
			assert.ok(reader);
			await reader.read();
			await reader.cancel();
			await connectionClosed;
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	});

	void it("tunnels requests through HTTP_PROXY", async () => {
		const seen: string[] = [];
		const proxyServer = createHttpServer();
		proxyServer.on("connect", (req, socket) => {
			seen.push(req.url ?? "");
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			socket.once("data", () => {
				socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			});
		});
		await new Promise<void>((resolveListen) => proxyServer.listen(0, "127.0.0.1", resolveListen));
		const address = proxyServer.address();
		assert.ok(address && typeof address !== "string");
		try {
			const response = await createOpenCodeFetch({
				timeoutMs: 1000,
				env: { HTTP_PROXY: `http://127.0.0.1:${address.port}` },
			})("http://example.test/path");
			assert.equal(await response.text(), "ok");
			assert.deepEqual(seen, ["example.test:80"]);
		} finally {
			proxyServer.closeAllConnections();
			await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
		}
	});
});
