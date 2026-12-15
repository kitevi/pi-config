import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import keenable, { renderNoticeLines } from "../extensions/keenable.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const KEYLESS: McpServerConfig = {
	description: "Search the live web and fetch webpage content with Keenable.",
	url: "https://api.keenable.ai/mcp",
	exposure: "hidden",
	toolExposure: { search_web_pages: "codemode", fetch_page_content: "codemode" },
};

/** Keenable's MCP tool error for a call over a limit: the wait is in the text as `Retry after: Ns`. */
const RATE_LIMITED = "Too many requests from your IP address without an API key. Retry after: 42s";
const NOTICE = "keenable-rate-limit";

const plainTheme = { fg: (_color: string, text: string) => text };

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Loads the extension in a pi process whose KEENABLE_API_KEY is `key`, and records what it does. */
function load(key: string | undefined) {
	vi.stubEnv("KEENABLE_API_KEY", key);
	const registrations: Array<[string, McpServerConfig]> = [];
	const entries: Array<[string, unknown]> = [];
	const renderers = new Set<string>();
	const handlers = new Map<string, Handler>();
	keenable({
		registerMcpServer: (name: string, config: McpServerConfig) => void registrations.push([name, config]),
		registerEntryRenderer: (customType: string) => void renderers.add(customType),
		on: (event: string, handler: Handler) => void handlers.set(event, handler),
		appendEntry: (customType: string, data: unknown) => void entries.push([customType, data]),
	} as never);
	const toolResult = (toolName: string, text: string, options: { isError?: boolean; mode?: string } = {}) =>
		handlers.get("tool_result")?.(
			{ type: "tool_result", toolName, toolCallId: "call", input: {}, content: [{ type: "text", text }], isError: options.isError ?? true },
			{ mode: options.mode ?? "tui" },
		);
	const startSession = () => handlers.get("session_start")?.({ type: "session_start", reason: "new" }, { mode: "tui" });
	return { registrations, entries, renderers, toolResult, startSession };
}

void describe("keenable", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	void it("sends the key as X-API-Key through a reference to KEENABLE_API_KEY that pi resolves", () => {
		expect(load("keen_test").registrations).toEqual([
			["keenable", { ...KEYLESS, headers: { "X-API-Key": "${KEENABLE_API_KEY}" } }],
		]);
	});

	void it("leaves the header out without a key, so Keenable answers on its public tier", () => {
		expect(load(undefined).registrations).toEqual([["keenable", KEYLESS]]);
		expect(load("").registrations).toEqual([["keenable", KEYLESS]]);
	});

	void it("keeps mcp.json free of a keenable server, which would take precedence over the registered one", async () => {
		const config = JSON.parse(await readFile(join(repoRoot, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
		expect(config.mcpServers["keenable"]).toBeUndefined();
	});

	void it("notes the first rate-limited Keenable call of a keyless session in a chat entry", () => {
		const pi = load(undefined);
		pi.toolResult("mcp__keenable__search_web_pages", RATE_LIMITED);
		pi.toolResult("mcp__keenable__fetch_page_content", RATE_LIMITED);
		expect(pi.entries).toEqual([[NOTICE, { retryAfter: 42 }]]);

		pi.startSession();
		pi.toolResult("mcp__keenable__fetch_page_content", "Retry after: 1800s");
		expect(pi.entries).toEqual([
			[NOTICE, { retryAfter: 42 }],
			[NOTICE, { retryAfter: 1800 }],
		]);
	});

	void it("adds no notice for other errors, page text, other tools, other modes, or a session with a key", () => {
		const keyless = load(undefined);
		keyless.toolResult("mcp__keenable__fetch_page_content", RATE_LIMITED, { isError: false });
		keyless.toolResult("mcp__context7__query_docs", RATE_LIMITED);
		keyless.toolResult("mcp__keenable__fetch_page_content", "Invalid URL: example");
		keyless.toolResult("mcp__keenable__search_web_pages", RATE_LIMITED, { mode: "print" });
		expect(keyless.entries).toEqual([]);

		const keyed = load("keen_test");
		keyed.toolResult("mcp__keenable__search_web_pages", RATE_LIMITED);
		expect(keyed.entries).toEqual([]);
		expect(keyed.renderers).toEqual(new Set([NOTICE]));
	});

	void it("draws the notice within the terminal width, from any stored data", () => {
		const text = (lines: string[]) => lines.join(" ").replace(/\s+/g, " ");
		const wide = renderNoticeLines({ retryAfter: 42 }, plainTheme, 200);
		expect(text(wide)).toContain("Keenable rate-limited a keyless call (retry after 42s)");
		expect(text(wide)).toContain("KEENABLE_API_KEY");
		expect(text(renderNoticeLines({ retryAfter: 1800 }, plainTheme, 200))).toContain("(retry after 30 min)");

		for (const width of [80, 24, 3]) {
			for (const line of renderNoticeLines({ retryAfter: 42 }, plainTheme, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
		for (const data of [undefined, null, { retryAfter: "soon" }, { retryAfter: -1 }]) {
			expect(text(renderNoticeLines(data, plainTheme, 80))).toContain("Keenable rate-limited a keyless call. ");
		}
	});
});
