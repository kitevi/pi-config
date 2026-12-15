/**
 * Registers Keenable (https://keenable.ai), pi's web search and page reader, as the MCP server "keenable". Spec:
 * docs/keenable.md.
 *
 * Keenable answers calls without an API key on a public tier rate-limited per IP address, while pi fails an MCP server
 * whose header names an unset environment variable. The server therefore sends `X-API-Key` only when
 * `KEENABLE_API_KEY` is set, which an `mcp.json` entry cannot express.
 *
 * Without a key, the first Keenable call of a session that comes back rate-limited adds a notice to the chat saying a
 * key lifts the limit. Like the skill guide, the notice is a custom entry, which never reaches the model.
 */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const SERVER_NAME = "keenable";
const NOTICE_TYPE = "keenable-rate-limit";
/** How Keenable's MCP tool errors give the wait when a call is over a rate limit. */
const RETRY_AFTER = /Retry after:\s*(\d+)\s*s/i;
const NOTICE_BODY =
	"Keyless calls share a per-IP limit with an hourly cap. Start pi with KEENABLE_API_KEY set to get your own limit and no hourly cap: https://app.keenable.ai/console/api-keys";

/** What a notice entry stores: the wait Keenable gave, in seconds. */
interface RateLimitNotice {
	retryAfter: number;
}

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

	// Registered with a key too, so the notices of a keyless session still draw when it is resumed.
	pi.registerEntryRenderer(NOTICE_TYPE, (entry, _options, theme) => noticeComponent(entry.data, theme));
	if (!keyless) return;

	let noticed = false;
	pi.on("session_start", () => {
		noticed = false;
	});
	pi.on("tool_result", (event, ctx) => {
		if (noticed || ctx.mode !== "tui" || !event.isError || !event.toolName.startsWith(`mcp__${SERVER_NAME}__`)) return;
		const wait = RETRY_AFTER.exec(textOf(event.content))?.[1];
		if (wait === undefined) return;
		noticed = true;
		const notice: RateLimitNotice = { retryAfter: Number(wait) };
		pi.appendEntry(NOTICE_TYPE, notice);
	});
}

/**
 * The notice's lines for a terminal `width` columns wide. `data` is whatever the stored entry holds: pi draws entries
 * outside its extension error handling, where a throw exits pi, so any value draws.
 */
export function renderNoticeLines(data: unknown, theme: Pick<Theme, "fg">, width: number): string[] {
	const retryAfter = isRecord(data) ? data["retryAfter"] : undefined;
	const wait =
		typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
			? ` (retry after ${formatWait(retryAfter)})`
			: "";
	const margin = width > 2 ? 1 : 0;
	const inner = Math.max(1, width - margin * 2);
	return [
		...wrapTextWithAnsi(theme.fg("warning", `Keenable rate-limited a keyless call${wait}.`), inner),
		...wrapTextWithAnsi(theme.fg("muted", NOTICE_BODY), inner),
	].map((line) => " ".repeat(margin) + line);
}

function noticeComponent(data: unknown, theme: Theme): Component {
	return {
		render: (width) => renderNoticeLines(data, theme, width),
		invalidate: () => {},
	};
}

function formatWait(seconds: number): string {
	return seconds < 120 ? `${seconds}s` : `${Math.ceil(seconds / 60)} min`;
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
	return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
