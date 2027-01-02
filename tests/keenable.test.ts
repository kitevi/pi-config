import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import keenable from "../extensions/keenable.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const KEYLESS: McpServerConfig = {
	description: "Search the live web and fetch webpage content with Keenable.",
	url: "https://api.keenable.ai/mcp",
	exposure: "hidden",
	toolExposure: { search_web_pages: "codemode", fetch_page_content: "codemode" },
};

function load(key: string | undefined) {
	vi.stubEnv("KEENABLE_API_KEY", key);
	const registrations: Array<[string, McpServerConfig]> = [];
	const pi = {
		registerMcpServer: (name: string, config: McpServerConfig) => void registrations.push([name, config]),
	};
	keenable(pi as never);
	return registrations;
}

void describe("keenable", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	void it("sends the key as X-API-Key through a reference to KEENABLE_API_KEY that pi resolves", () => {
		expect(load("keen_test")).toEqual([
			["keenable", { ...KEYLESS, headers: { "X-API-Key": "${KEENABLE_API_KEY}" } }],
		]);
	});

	void it("leaves the header out without a key, so Keenable answers on its public tier", () => {
		expect(load(undefined)).toEqual([["keenable", KEYLESS]]);
		expect(load("")).toEqual([["keenable", KEYLESS]]);
	});

	void it("keeps mcp.json free of a keenable server, which would take precedence over the registered one", async () => {
		const config = JSON.parse(await readFile(join(repoRoot, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
		expect(config.mcpServers["keenable"]).toBeUndefined();
	});
});
