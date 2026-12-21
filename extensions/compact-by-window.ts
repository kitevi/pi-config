/**
 * Compact by window
 *
 * Sets when pi compacts from the size of the context window, for any model. pi compacts once a fixed 16,384
 * tokens are left, between two steps of a running task as well as after it. This adds a lower limit that counts
 * once a task is finished, so pi seldom has to compact halfway through one, and it scales pi's fixed numbers
 * down for small windows, where they leave no room to work.
 *
 * pi has settings for one number and for named models, but none by window. So this changes what pi's exported
 * `SettingsManager` answers each compaction check; pi still decides, compacts, and reports it.
 * See docs/compact-by-window.md.
 */
import { type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";

type CompactionSettings = ReturnType<SettingsManager["getCompactionSettings"]>;

/** After a finished task, pi compacts a context over this share of the window, and over the cap in any window. */
const FINISHED_SHARE = 0.7;
const FINISHED_CAP = 200_000;
/** The most of the window to leave free for an answer, and the most to keep of recent messages as they were. */
const SMALL_WINDOW_SHARE = 0.15;

export function settingsForWindow(settings: CompactionSettings, window: number, finished: boolean): CompactionSettings {
	const share = Math.floor(window * SMALL_WINDOW_SHARE);
	const reserve = Math.min(settings.reserveTokens, share);
	const finishedReserve = window - Math.floor(Math.min(window * FINISHED_SHARE, FINISHED_CAP));
	return {
		...settings,
		reserveTokens: finished ? Math.max(reserve, finishedReserve) : reserve,
		keepRecentTokens: Math.min(settings.keepRecentTokens, share),
	};
}

export default function (pi: ExtensionAPI): void {
	let finished = false;
	let restore = (): void => {};

	pi.on("session_start", () => {
		const original = SettingsManager.prototype.getCompactionSettings;
		SettingsManager.prototype.getCompactionSettings = function (model) {
			const settings = original.call(this, model);
			// pi passes the whole model, although the signature names only its provider and id.
			const window = (model as { contextWindow?: number } | undefined)?.contextWindow;
			return window ? settingsForWindow(settings, window, finished) : settings;
		};
		restore = () => {
			SettingsManager.prototype.getCompactionSettings = original;
		};
	});

	// pi shuts a session down before it starts the next one or reloads extensions.
	pi.on("session_shutdown", () => restore());

	pi.on("agent_start", () => {
		finished = false;
	});

	// pi checks the context right after this event, and once more before the next task's first request.
	pi.on("agent_end", (event) => {
		const last = event.messages.findLast((message) => message.role === "assistant");
		finished = last?.stopReason === "stop";
	});
}
