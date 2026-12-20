/**
 * OpenCode Zen free-tier provider.
 *
 * Registers a separate `opencode-free` provider for the zero-cost models in
 * pi-ai's built-in OpenCode catalog, leaving the paid `opencode-go` provider
 * alone. The Zen free tier only admits requests that look like the OpenCode
 * CLI: a Bun-like TLS cipher list, an `<env>` block with a `Working directory:`
 * line, and OpenCode's official `read` tool declaration. The provider shapes
 * every request to match and authenticates anonymously with `Bearer public`.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
	createProvider,
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	openAICompletionsApi,
	openAIResponsesApi,
	type Api,
	type FetchFunction,
	type Model,
	type ProviderStreams,
	type SystemMessage,
	type Tool,
	type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "opencode-free";
export const PROVIDER_NAME = "OpenCode Free";
export const OPENCODE_BASE_URL = "https://opencode.ai/inference/openai/v1";
/** The CLI release whose wire shape the free-tier gate currently accepts. */
export const OPENCODE_USER_AGENT = "opencode/latest/2.6.6/cli";
/** The 17 TLS suites Bun's BoringSSL offers, in order. Node's default list is refused. */
export const OPENCODE_TLS_CIPHERS = [
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-AES128-SHA",
	"ECDHE-RSA-AES128-SHA",
	"ECDHE-ECDSA-AES256-SHA",
	"ECDHE-RSA-AES256-SHA",
	"AES128-GCM-SHA256",
	"AES256-GCM-SHA384",
	"AES128-SHA",
	"AES256-SHA",
].join(":");
export const OPENCODE_PROJECT = createHash("sha1").update("global").digest("hex");

/** OpenCode's official `read` declaration; the gate fingerprints it. */
export const OPENCODE_READ_TOOL: Tool = {
	name: "read",
	description:
		"Read the contents of a file or directory. Supports text files, images, and PDFs. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
	parameters: {
		type: "object",
		properties: {
			path: { type: "string", description: "File or directory to read" },
			offset: { type: "integer", description: "The line or directory entry to start reading from (1-based)" },
			limit: {
				type: "integer",
				minimum: 0,
				description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)",
			},
		},
		required: ["path"],
		additionalProperties: false,
	},
};

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastTimestamp = 0;
let sessionCounter = 0;

/** OpenCode's descending SortableID, `ses_` + 12 hex time chars + 14 base62 chars. */
export function createSessionId(timestamp = Date.now()): string {
	if (timestamp !== lastTimestamp) {
		lastTimestamp = timestamp;
		sessionCounter = 0;
	}
	sessionCounter++;
	const current = BigInt(timestamp) * 0x1000n + BigInt(sessionCounter);
	const timePart = (~current & 0xffffffffffffn).toString(16).padStart(12, "0");
	let suffix = "";
	for (const byte of randomBytes(14)) suffix += BASE62.charAt(byte % 62);
	return `ses_${timePart}${suffix}`;
}

let processSession: string | undefined;

/** One session identity per process, as the official CLI reuses one per conversation. */
export function getProcessSessionId(): string {
	processSession ??= createSessionId();
	return processSession;
}

export function opencodeHeaders(session = getProcessSessionId()): Record<string, string> {
	return {
		Accept: "*/*",
		"User-Agent": OPENCODE_USER_AGENT,
		"x-opencode-client": "cli",
		"x-opencode-project": OPENCODE_PROJECT,
		"x-opencode-session": session,
		"x-opencode-session-id": session,
		"x-session-affinity": session,
		"x-session-id": session,
	};
}

function envBlock(cwd: string): string {
	return [
		"<env>",
		`  Working directory: ${cwd}`,
		`  Workspace root folder: ${cwd}`,
		`  Is directory a git repo: ${existsSync(join(cwd, ".git")) ? "yes" : "no"}`,
		`  Platform: ${process.platform}`,
		"</env>",
	].join("\n");
}

/** Append the gate's `<env>` marker unless the prompt already carries one with a working directory. */
export function withOpenCodeEnv(prompt: string, cwd = process.cwd()): string {
	if (/<env>[\s\S]*?Working directory:/.test(prompt)) return prompt;
	const block = envBlock(cwd);
	return prompt.trim().length > 0 ? `${prompt}\n\n${block}` : block;
}

/** Replace pi's `read` with OpenCode's declaration, or add it when the request carries no tools. */
export function withOpenCodeReadTool(tools: readonly Tool[]): Tool[] {
	const next = tools.map((tool) => (tool.name === "read" ? OPENCODE_READ_TOOL : tool));
	if (!next.some((tool) => tool.name === "read")) next.push(OPENCODE_READ_TOOL);
	return next;
}

/** Fold the transcript's system messages into one with the env marker and official read tool. */
export function transformContext(context: TranscriptContext): TranscriptContext {
	const current = getCurrentSystemMessage(context.messages);
	const prompt = current ? getSystemMessageText(current) : "";
	const head: SystemMessage = {
		role: "system",
		content: withOpenCodeEnv(prompt),
		toolsAdded: withOpenCodeReadTool(getCurrentTools(context.messages)),
		timestamp: current?.timestamp ?? 0,
	};
	const messages = [head, ...context.messages.filter((message) => message.role !== "system")];
	return { messages } as TranscriptContext;
}

type ZlibStream = ReturnType<typeof createGunzip>;
const DECODERS: Record<string, () => ZlibStream> = {
	gzip: createGunzip,
	"x-gzip": createGunzip,
	deflate: createInflate,
	br: createBrotliDecompress as unknown as () => ZlibStream,
};

async function requestParts(input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]) {
	const options = (init ?? {}) as {
		method?: string;
		headers?: HeadersInit;
		body?: unknown;
		signal?: AbortSignal | null;
	};
	const source = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
	const url = new URL(source ? source.url : String(input));
	const method = (options.method ?? source?.method ?? "GET").toUpperCase();
	const headers = new Headers(options.headers ?? source?.headers);
	let body: Buffer | undefined;
	if (typeof options.body === "string") body = Buffer.from(options.body);
	else if (options.body instanceof Uint8Array) body = Buffer.from(options.body);
	else if (options.body instanceof ArrayBuffer) body = Buffer.from(options.body);
	else if (options.body === undefined && source && method !== "GET" && method !== "HEAD")
		body = Buffer.from(await source.arrayBuffer());
	else if (options.body !== undefined && options.body !== null)
		throw new TypeError("opencodeFetch supports string, Uint8Array and ArrayBuffer bodies only");
	const signal = options.signal ?? source?.signal ?? undefined;
	return { url, method, headers, body, signal };
}

/** `fetch` over `node:https` with OpenCode's cipher list; Node's global fetch uses Node's own list. */
export const opencodeFetch: FetchFunction = async (input, init) => {
	const { url, method, headers, body, signal } = await requestParts(input, init);
	if (body !== undefined && !headers.has("content-length")) headers.set("content-length", String(body.length));
	const outgoing: Record<string, string> = {};
	headers.forEach((value, name) => {
		outgoing[name] = value;
	});
	const options: RequestOptions = {
		protocol: url.protocol,
		hostname: url.hostname,
		port: url.port,
		path: `${url.pathname}${url.search}`,
		method,
		headers: outgoing,
		ciphers: OPENCODE_TLS_CIPHERS,
		...(signal ? { signal } : {}),
	};
	return await new Promise<Response>((resolve, reject) => {
		const fail = (error: unknown) => {
			if (signal?.aborted) return reject(signal.reason ?? error);
			reject(Object.assign(new TypeError("fetch failed"), { cause: error }));
		};
		const req = httpsRequest(options, (res) => {
			const responseHeaders = new Headers();
			for (const [name, value] of Object.entries(res.headers)) {
				for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
					responseHeaders.append(name, item);
				}
			}
			const status = res.statusCode ?? 0;
			const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
			const decode = DECODERS[encoding];
			let stream: Readable = res;
			if (decode) {
				stream = res.pipe(decode());
				res.on("error", (error) => stream.destroy(error));
				responseHeaders.delete("content-encoding");
				responseHeaders.delete("content-length");
			}
			const empty = status === 204 || status === 205 || status === 304 || method === "HEAD";
			if (empty) stream.resume();
			resolve(
				new Response(empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
					status,
					statusText: res.statusMessage ?? "",
					headers: responseHeaders,
				}),
			);
		});
		req.on("error", fail);
		req.end(body);
	});
};

function wrapStreams(base: ProviderStreams): ProviderStreams {
	return {
		stream: (model, context, options) =>
			base.stream(model, transformContext(context), { ...(options ?? {}), fetch: opencodeFetch }),
		streamSimple: (model, context, options) =>
			base.streamSimple(model, transformContext(context), { ...(options ?? {}), fetch: opencodeFetch }),
	};
}

/** Zero-cost chat models from pi-ai's built-in OpenCode catalog. */
export function createFreeModels(): Model<Api>[] {
	return getBuiltinModels("opencode")
		.filter(
			(model) =>
				(model.api === "openai-completions" || model.api === "openai-responses") &&
				model.cost.input === 0 &&
				model.cost.output === 0,
		)
		.map((model) => ({ ...model, provider: PROVIDER_ID, baseUrl: OPENCODE_BASE_URL }));
}

export function createOpenCodeFreeProvider() {
	const headers = opencodeHeaders();
	const completions = openAICompletionsApi();
	const responses = openAIResponsesApi();
	return createProvider({
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		baseUrl: OPENCODE_BASE_URL,
		auth: {
			apiKey: {
				name: "OpenCode free tier",
				resolve: async ({ signal }) => {
					signal.throwIfAborted();
					return {
						auth: { apiKey: "public", baseUrl: OPENCODE_BASE_URL, headers },
						source: "anonymous",
					};
				},
			},
		},
		models: createFreeModels(),
		api: {
			"openai-completions": wrapStreams(completions),
			"openai-responses": wrapStreams(responses),
		},
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(createOpenCodeFreeProvider());
}
