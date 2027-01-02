/**
 * Registers Keenable (https://keenable.ai), pi's web search and page reader, as the MCP server "keenable". Spec:
 * docs/keenable.md.
 *
 * Keenable answers calls without an API key on a public tier rate-limited per IP address, while pi fails an MCP server
 * whose header names an unset environment variable. The server therefore sends `X-API-Key` only when
 * `KEENABLE_API_KEY` is set, which an `mcp.json` entry cannot express. Missing-key reminders live in `api-keys.ts`,
 * which shows them once at startup rather than after a rate-limited call.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SERVER_NAME = "keenable";

export default function keenable(pi: ExtensionAPI): void {
	const keyless = !process.env["KEENABLE_API_KEY"];
	pi.registerMcpServer(SERVER_NAME, {
		description: "Search the live web and fetch webpage content with Keenable.",
		url: "https://api.keenable.ai/mcp",
		// The header names the variable, as `mcp.json` would, so pi resolves the key and it never enters the config.
		...(keyless ? {} : { headers: { "X-API-Key": "${KEENABLE_API_KEY}" } }),
		exposure: "hidden",
		toolExposure: {
			search_web_pages: "codemode",
			fetch_page_content: "codemode",
		},
	});
}
