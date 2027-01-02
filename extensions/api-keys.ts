/**
 * Reminds at pi startup about unset API keys for the providers this config supports and for Keenable, in a
 * TUI-only chat entry. Like `/guide`, a custom entry never reaches the model.
 *
 * The list is fixed rather than read from `models.json`: providers about to be removed (such as `opendesign`)
 * must not trigger prompts, and `opencode-free` needs no key. It shows only when initial startup begins in a
 * TUI and clears none of its own history: stored entries draw what was missing then, after keys are added too.
 */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "api-keys-notice";
const KEENABLE_KEY = "KEENABLE_API_KEY";

export const TRACKED_API_KEYS: readonly string[] = [
	"FIREWORKS_API_KEY",
	"CORALBRICKS_API_KEY",
	"ROUTERPLUS_API_KEY",
	"DEPLOY_API_KEY",
	KEENABLE_KEY,
];

export default function apiKeys(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => noticeComponent(entry.data, theme));
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "startup" || ctx.mode !== "tui") return;
		const missing = TRACKED_API_KEYS.filter((name) => !process.env[name]);
		if (missing.length > 0) pi.appendEntry(ENTRY_TYPE, { missing });
	});
}

/**
 * The entry's lines for a terminal `width` columns wide, margin included. `data` is whatever the stored
 * entry holds: pi draws entries outside its extension error handling, where a throw exits pi, so any
 * value draws, and only strings from `missing` are shown.
 */
export function renderApiKeysNoticeLines(
	data: unknown,
	theme: Pick<Theme, "fg">,
	width: number,
): string[] {
	const raw = isRecord(data) ? data["missing"] : undefined;
	const missing = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
	const margin = width > 2 ? 1 : 0;
	const inner = Math.max(1, width - margin * 2);
	const body = missing.includes(KEENABLE_KEY)
		? "Export any you want and restart pi to enable them. KEENABLE_API_KEY is optional: Keenable still works keyless with per-IP rate limits."
		: "Export any you want and restart pi to enable those providers.";
	const title = missing.length > 0 ? `API keys not set: ${missing.join(", ")}` : "API keys not set";
	return [
		...wrapTextWithAnsi(theme.fg("warning", title), inner),
		...wrapTextWithAnsi(theme.fg("muted", body), inner),
	].map((line) => " ".repeat(margin) + line);
}

function noticeComponent(data: unknown, theme: Theme): Component {
	return {
		render: (width: number) => renderApiKeysNoticeLines(data, theme, width),
		invalidate: () => {},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
