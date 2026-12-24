/**
 * OpenCode Zen free-tier provider.
 *
 * Wire-shape invariant: keep the request shape maintained with upstream
 * OpenCode. The free-tier gate fingerprints the OpenCode CLI, so the TLS cipher
 * list and order, identity headers, `<env>` block, official `read`
 * declaration, `Bearer public` auth, and request payload shape must match
 * upstream. Local behavior fixes belong outside that shape (transport, session
 * cwd, toolless tool choice, and response shaping).
 *
 * Registers a separate `opencode-free` provider for the zero-cost models in
 * pi-ai's built-in OpenCode catalog, leaving the paid `opencode-go` provider
 * alone. The Zen free tier only admits requests that look like the OpenCode
 * CLI: a Bun-like TLS cipher list, an `<env>` block with a `Working directory:`
 * line, and OpenCode's official `read` tool declaration. The provider shapes
 * every request to match and authenticates anonymously with `Bearer public`.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Transform, type Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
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
	type StreamOptions,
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

/** Appended to the system prompt because pi's read tool does not decode PDFs. */
export const OPENCODE_PDF_NOTE =
	"PDFs are not decoded by read in this client; use bash (for example pdftotext) to extract the text.";
/** System-prompt note for the one read capability the client does not implement. */
export const OPENCODE_READ_NOTE = `Note: ${OPENCODE_PDF_NOTE}`;

const MAX_READ_LINES = 2000;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastTimestamp = 0;
let sessionCounter = 0;
let sessionCwd: string | undefined;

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
export function withOpenCodeEnv(prompt: string, cwd = sessionCwd ?? process.cwd()): string {
	if (/<env>[\s\S]*?Working directory:/.test(prompt)) return prompt;
	const block = envBlock(cwd);
	return prompt.trim().length > 0 ? `${prompt}\n\n${block}` : block;
}

/** Append the read capability note unless the prompt already carries it. */
export function withOpenCodeReadNote(prompt: string): string {
	if (prompt.includes(OPENCODE_READ_NOTE)) return prompt;
	return prompt.trim().length > 0 ? `${prompt}\n\n${OPENCODE_READ_NOTE}` : OPENCODE_READ_NOTE;
}

/** Replace pi's `read` with OpenCode's declaration, or add it when the request carries no tools. */
export function withOpenCodeReadTool(tools: readonly Tool[]): Tool[] {
	const next = tools.map((tool) => (tool.name === "read" ? OPENCODE_READ_TOOL : tool));
	if (!next.some((tool) => tool.name === "read")) next.push(OPENCODE_READ_TOOL);
	return next;
}

/** Fold the transcript's system messages into one with the env marker and official read tool. */
export function transformContext(
	context: TranscriptContext,
	cwd: string = sessionCwd ?? process.cwd(),
): TranscriptContext {
	const current = getCurrentSystemMessage(context.messages);
	const prompt = current ? getSystemMessageText(current) : "";
	const head: SystemMessage = {
		role: "system",
		content: withOpenCodeReadNote(withOpenCodeEnv(prompt, cwd)),
		toolsAdded: withOpenCodeReadTool(getCurrentTools(context.messages)),
		timestamp: current?.timestamp ?? 0,
	};
	const messages = [head, ...context.messages.filter((message) => message.role !== "system")];
	return { messages } as TranscriptContext;
}

/** Format text lines the way OpenCode's read declaration promises, keeping pi's trailing notices. */
export function formatNumberedRead(text: string, offset: number | undefined): string {
	if (/^\[Line \d+ is [^\n]*\]$/.test(text)) return text;
	const startLine = offset !== undefined && offset > 0 ? Math.floor(offset) : 1;
	const noticeMatch = /\n\n\[(?:Showing lines |Line \d+ is |\d+ more lines in file)[^\n]*\]$/.exec(text);
	const body = noticeMatch ? text.slice(0, noticeMatch.index) : text;
	const notice = noticeMatch ? noticeMatch[0] : "";
	if (body.length === 0) return text;
	const endsWithNewline = body.endsWith("\n");
	const lines = (endsWithNewline ? body.slice(0, -1) : body).split("\n");
	const numbered = lines.map((line, index) => `${startLine + index}: ${line}`).join("\n");
	return `${numbered}${endsWithNewline ? "\n" : ""}${notice}`;
}

/** Select directory entries with OpenCode's 1-based offset and capped limit. */
export function formatDirectoryListing(entries: readonly string[], offset: number | undefined, limit: number | undefined): string {
	const start = offset !== undefined && offset > 0 ? Math.floor(offset) - 1 : 0;
	const requested = limit !== undefined && Number.isFinite(limit) ? Math.floor(limit) : MAX_READ_LINES;
	const count = Math.min(Math.max(requested, 0), MAX_READ_LINES);
	return entries.slice(start, start + count).join("\n");
}

function resolveReadPath(path: string, cwd: string): string {
	if (path.startsWith("file://")) {
		try {
			return fileURLToPath(path);
		} catch {
			return path;
		}
	}
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
	return resolve(cwd, path);
}

function isPdfRead(path: string, text: string): boolean {
	return path.toLowerCase().endsWith(".pdf") || text.startsWith("%PDF-");
}

function hostnameOf(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, "");
}

function portOf(url: URL): string {
	return url.port || (url.protocol === "https:" ? "443" : "80");
}

export type ProxyEnv = Record<string, string | undefined>;

function bypassesProxy(url: URL, noProxy: string | undefined): boolean {
	if (!noProxy?.trim()) return false;
	const host = hostnameOf(url).toLowerCase();
	const port = portOf(url);
	for (const rawEntry of noProxy.split(/[,\s]+/)) {
		const entry = rawEntry.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*") return true;
		let candidate = entry;
		let entryPort: string | undefined;
		if (candidate.includes("://")) {
			try {
				const parsed = new URL(candidate);
				candidate = hostnameOf(parsed).toLowerCase();
				entryPort = parsed.port || undefined;
			} catch {
				continue;
			}
		} else {
			const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(candidate);
			if (match) {
				candidate = match[1] ?? candidate;
				entryPort = match[2];
			}
		}
		candidate = candidate.replace(/^\[|\]$/g, "").replace(/^\*?\./, "");
		if (entryPort !== undefined && entryPort !== port) continue;
		if (host === candidate || host.endsWith(`.${candidate}`)) return true;
	}
	return false;
}

/** Resolve the standard proxy environment variables, honoring NO_PROXY. */
export function resolveProxy(url: URL, env: ProxyEnv = process.env): URL | undefined {
	const raw =
		url.protocol === "https:"
			? (env["HTTPS_PROXY"] ?? env["https_proxy"] ?? env["HTTP_PROXY"] ?? env["http_proxy"])
			: (env["HTTP_PROXY"] ?? env["http_proxy"] ?? env["HTTPS_PROXY"] ?? env["https_proxy"]);
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	if (bypassesProxy(url, env["NO_PROXY"] ?? env["no_proxy"])) return undefined;
	try {
		return new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
	} catch {
		return undefined;
	}
}

function proxyAuthorization(proxy: URL): string | undefined {
	if (!proxy.username && !proxy.password) return undefined;
	const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
	return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

async function openProxyTunnel(
	proxy: URL,
	target: URL,
	signal: AbortSignal,
	onActivity: () => void,
): Promise<Duplex> {
	const port = portOf(target);
	const host = hostnameOf(target);
	const authorityHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	const authority = `${authorityHost}:${port}`;
	const headers: Record<string, string> = { Host: authority };
	const authorization = proxyAuthorization(proxy);
	if (authorization) headers["Proxy-Authorization"] = authorization;
	const proxyIsTls = proxy.protocol === "https:";
	const requestFn = proxyIsTls ? httpsRequest : httpRequest;
	return await new Promise<Duplex>((resolveTunnel, rejectTunnel) => {
		let settled = false;
		const proxyRequest = requestFn(
			{
				hostname: hostnameOf(proxy),
				port: portOf(proxy),
				method: "CONNECT",
				path: authority,
				headers,
				signal,
				...(proxyIsTls ? { ciphers: OPENCODE_TLS_CIPHERS } : {}),
			},
			(res) => {
				// Non-2xx CONNECT replies arrive as ordinary responses.
				res.resume();
				finish(() => rejectTunnel(new Error(`Proxy CONNECT failed with status ${res.statusCode ?? 0}`)));
			},
		);
		const onError = (error: unknown) => finish(() => rejectTunnel(error));
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			proxyRequest.off("error", onError);
			fn();
		};
		proxyRequest.on("error", onError);
		proxyRequest.on("connect", (res, socket, head) => {
			onActivity();
			if (res.statusCode !== 200) {
				socket.destroy();
				finish(() => rejectTunnel(new Error(`Proxy CONNECT failed with status ${res.statusCode ?? 0}`)));
				return;
			}
			if (head.length > 0) socket.unshift(head);
			finish(() => resolveTunnel(socket));
		});
		proxyRequest.end();
	});
}

async function tlsOverSocket(socket: Duplex, target: URL, signal: AbortSignal): Promise<Duplex> {
	const host = hostnameOf(target);
	return await new Promise<Duplex>((resolveTls, rejectTls) => {
		const tlsSocket = tlsConnect({
			socket,
			ciphers: OPENCODE_TLS_CIPHERS,
			...(isIP(host) === 0 ? { servername: host } : {}),
		});
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			tlsSocket.off("error", onError);
			signal.removeEventListener("abort", onAbort);
			fn();
		};
		const onError = (error: unknown) => finish(() => rejectTls(error));
		const onAbort = () => {
			tlsSocket.destroy();
			finish(() => rejectTls(signal.reason ?? new Error("Request aborted")));
		};
		tlsSocket.once("error", onError);
		signal.addEventListener("abort", onAbort, { once: true });
		tlsSocket.once("secureConnect", () => finish(() => resolveTls(tlsSocket)));
	});
}

type ZlibStream = ReturnType<typeof createGunzip>;
const DECODERS: Record<string, () => ZlibStream> = {
	gzip: createGunzip,
	"x-gzip": createGunzip,
	deflate: createInflate,
	br: createBrotliDecompress as unknown as () => ZlibStream,
};

export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;

function resolveIdleTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return DEFAULT_OPENCODE_TIMEOUT_MS;
	if (!Number.isFinite(value) || value <= 0 || value >= 2_147_483_647) return undefined;
	return Math.floor(value);
}

function timeoutError(timeoutMs: number): Error {
	return Object.assign(new TypeError(`OpenCode request timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" });
}

export interface OpenCodeFetchOptions {
	timeoutMs?: number | undefined;
	env?: ProxyEnv | undefined;
}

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
		throw new TypeError("createOpenCodeFetch supports string, Uint8Array and ArrayBuffer bodies only");
	const signal = options.signal ?? source?.signal ?? undefined;
	return { url, method, headers, body, signal };
}

/** Build a `fetch` over `node:https` with OpenCode's cipher list and an idle timeout. */
export function createOpenCodeFetch(fetchOptions: OpenCodeFetchOptions = {}): FetchFunction {
	const env = fetchOptions.env ?? process.env;
	const timeoutMs = resolveIdleTimeoutMs(fetchOptions.timeoutMs);
	return async (input, init) => {
		const { url, method, headers, body, signal } = await requestParts(input, init);
		if (signal?.aborted) throw signal.reason ?? new Error("Request aborted");
		if (body !== undefined && !headers.has("content-length")) headers.set("content-length", String(body.length));
		const proxy = resolveProxy(url, env);
		// Direct requests let Node add Host exactly as before; the proxy path sets it explicitly.
		if (proxy && !headers.has("host")) headers.set("host", url.host);
		const outgoing: Record<string, string> = {};
		headers.forEach((value, name) => {
			outgoing[name] = value;
		});
		const timeoutController = new AbortController();
		const onCallerAbort = () => timeoutController.abort(signal?.reason);
		signal?.addEventListener("abort", onCallerAbort, { once: true });
		let timer: NodeJS.Timeout | undefined;
		let timeoutFailure: Error | undefined;
		let activeResponse: IncomingMessage | undefined;
		let activeMonitor: Transform | undefined;
		let pendingReject: ((error: unknown) => void) | undefined;
		let responseSettled = false;
		let cleaned = false;
		const clearTimer = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			clearTimer();
			signal?.removeEventListener("abort", onCallerAbort);
		};
		const settleReject = (error: unknown) => {
			if (responseSettled || !pendingReject) return;
			responseSettled = true;
			const reject = pendingReject;
			pendingReject = undefined;
			reject(error);
		};
		const arm = () => {
			if (timeoutMs === undefined) return;
			clearTimer();
			timer = setTimeout(() => {
				timeoutFailure = timeoutError(timeoutMs);
				timeoutController.abort(timeoutFailure);
				activeMonitor?.destroy(timeoutFailure);
				activeResponse?.destroy(timeoutFailure);
				settleReject(timeoutFailure);
			}, timeoutMs);
		};
		arm();
		try {
			let socket: Duplex | undefined;
			if (proxy) {
				const tunnel = await openProxyTunnel(proxy, url, timeoutController.signal, arm);
				arm();
				socket = url.protocol === "https:" ? await tlsOverSocket(tunnel, url, timeoutController.signal) : tunnel;
				arm();
			}
			const response = await new Promise<Response>((resolveResponse, rejectResponse) => {
				pendingReject = rejectResponse;
				const onResponse = (res: IncomingMessage) => {
					arm();
					activeResponse = res;
					const responseHeaders = new Headers();
					for (const [name, value] of Object.entries(res.headers)) {
						for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
							responseHeaders.append(name, item);
						}
					}
					const status = res.statusCode ?? 0;
					const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
					const decode = DECODERS[encoding];
					const empty = status === 204 || status === 205 || status === 304 || method === "HEAD";
					if (empty) {
						cleanup();
						res.resume();
						responseSettled = true;
						pendingReject = undefined;
						resolveResponse(
							new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }),
						);
						return;
					}
					const monitor = new Transform({
						transform(chunk, _encoding, callback) {
							arm();
							callback(null, chunk);
						},
					});
					activeMonitor = monitor;
					res.on("error", (error) => monitor.destroy(error));
					res.on("aborted", () => monitor.destroy(new Error("Response aborted")));
					res.on("end", cleanup);
					res.on("close", cleanup);
					const monitored = res.pipe(monitor);
					let stream: Readable = monitored;
					if (decode) {
						const decoded = monitored.pipe(decode());
						monitor.on("error", (error) => decoded.destroy(error));
						res.on("error", (error) => decoded.destroy(error));
						stream = decoded;
						responseHeaders.delete("content-encoding");
						responseHeaders.delete("content-length");
					}
					// A server may leave the response open after its last event; the socket and the timer would keep `pi -p` running.
					stream.once("close", () => res.destroy());
					responseSettled = true;
					pendingReject = undefined;
					resolveResponse(
						new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
							status,
							statusText: res.statusMessage ?? "",
							headers: responseHeaders,
						}),
					);
				};
				const baseOptions = {
					hostname: hostnameOf(url),
					port: url.port,
					path: `${url.pathname}${url.search}`,
					method,
					headers: outgoing,
					signal: timeoutController.signal,
				};
				const request = socket
					? httpRequest({ ...baseOptions, port: portOf(url), createConnection: () => socket }, onResponse)
					: url.protocol === "https:"
						? httpsRequest({ ...baseOptions, ciphers: OPENCODE_TLS_CIPHERS }, onResponse)
						: httpRequest({ ...baseOptions, port: portOf(url) }, onResponse);
				request.on("error", (error) => {
					if (responseSettled) {
						activeMonitor?.destroy(error);
						return;
					}
					if (timeoutFailure) settleReject(timeoutFailure);
					else if (signal?.aborted) settleReject(signal.reason ?? error);
					else settleReject(Object.assign(new TypeError("fetch failed"), { cause: error }));
				});
				request.end(body);
			});
			return response;
		} catch (error) {
			cleanup();
			if (timeoutFailure) throw timeoutFailure;
			if (signal?.aborted) throw signal.reason ?? error;
			if (error instanceof TypeError) throw error;
			throw Object.assign(new TypeError("fetch failed"), { cause: error });
		}
	};
}

function withNoToolCalls<T extends StreamOptions>(options: T): T {
	const next = { ...options } as T & {
		toolChoice?: "none";
		onPayload?: (payload: unknown, model: Model<Api>) => unknown | undefined | Promise<unknown | undefined>;
	};
	const originalOnPayload = options.onPayload;
	next.toolChoice = "none";
	next.onPayload = async (payload: unknown, model: Model<Api>) => {
		if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
			(payload as Record<string, unknown>)["tool_choice"] = "none";
		}
		const result = await originalOnPayload?.(payload, model);
		if (result !== null && typeof result === "object" && !Array.isArray(result)) {
			(result as Record<string, unknown>)["tool_choice"] = "none";
			return result;
		}
		return result;
	};
	return next;
}

function withFetch<T extends StreamOptions>(options: T | undefined, fetch: FetchFunction): T {
	return { ...(options ?? {}), fetch } as T;
}

export function wrapStreams(base: ProviderStreams): ProviderStreams {
	const prepare = (context: TranscriptContext, timeoutMs: number | undefined) => {
		const toolless = getCurrentTools(context.messages).length === 0;
		return {
			toolless,
			fetch: createOpenCodeFetch({ timeoutMs }),
			context: transformContext(context),
		};
	};
	return {
		stream: (model, context, options) => {
			const prepared = prepare(context, options?.timeoutMs);
			const next = withFetch(options, prepared.fetch);
			return base.stream(model, prepared.context, prepared.toolless ? withNoToolCalls(next) : next);
		},
		streamSimple: (model, context, options) => {
			const prepared = prepare(context, options?.timeoutMs);
			const next = withFetch(options, prepared.fetch);
			return base.streamSimple(model, prepared.context, prepared.toolless ? withNoToolCalls(next) : next);
		},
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

type ReadContentBlock =
	| { type: "text"; text: string; textSignature?: string }
	| { type: "image"; data: string; mimeType: string };

function replaceReadText(content: readonly ReadContentBlock[], text: string): ReadContentBlock[] {
	const firstText = content.findIndex((block) => block.type === "text");
	if (firstText === -1) return [{ type: "text", text }];
	return content.map((block, index) => (index === firstText ? { type: "text", text } : block));
}

function shapeReadResult(
	event: {
		input: Record<string, unknown>;
		content: readonly ReadContentBlock[];
		isError: boolean;
	},
	cwd: string,
):
	| {
			content: ReadContentBlock[];
			structuredContent: string;
			isError: boolean;
	  }
	| undefined {
	const rawPath = event.input["path"];
	if (typeof rawPath !== "string") return undefined;
	const rawOffset = event.input["offset"];
	const rawLimit = event.input["limit"];
	const offset = typeof rawOffset === "number" ? rawOffset : undefined;
	const limit = typeof rawLimit === "number" ? rawLimit : undefined;
	const absolutePath = resolveReadPath(rawPath, cwd);
	let isDirectory = false;
	try {
		isDirectory = statSync(absolutePath).isDirectory();
	} catch {
		isDirectory = false;
	}
	if (isDirectory) {
		let names: string[];
		try {
			names = readdirSync(absolutePath, { withFileTypes: true })
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b));
		} catch {
			return undefined;
		}
		const text = formatDirectoryListing(names, offset, limit);
		return { content: replaceReadText(event.content, text), structuredContent: text, isError: false };
	}
	if (event.isError) return undefined;
	const hasImage = event.content.some((block) => block.type === "image");
	if (hasImage) return undefined;
	const textBlock = event.content.find((block) => block.type === "text");
	if (!textBlock || textBlock.type !== "text" || typeof textBlock.text !== "string") return undefined;
	if (isPdfRead(rawPath, textBlock.text)) {
		return {
			content: replaceReadText(event.content, OPENCODE_PDF_NOTE),
			structuredContent: OPENCODE_PDF_NOTE,
			isError: false,
		};
	}
	const numbered = formatNumberedRead(textBlock.text, offset);
	if (numbered === textBlock.text) return undefined;
	return { content: replaceReadText(event.content, numbered), structuredContent: numbered, isError: false };
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		sessionCwd = ctx.cwd;
	});
	pi.on("before_agent_start", (_event, ctx) => {
		sessionCwd = ctx.cwd;
	});
	pi.on("tool_result", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID || event.toolName !== "read" || event.parentToolCallId !== undefined) {
			return undefined;
		}
		return shapeReadResult(event, ctx.cwd);
	});
	pi.registerProvider(createOpenCodeFreeProvider());
}
