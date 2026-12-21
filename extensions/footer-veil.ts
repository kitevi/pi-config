/**
 * Hides the model name and the extension statuses in pi's footer until Ctrl+P shows them.
 *
 * pi has no setting for parts of its footer, and its documented `ctx.ui.setFooter` replaces all of
 * it, stats included. So this trims what pi's exported `FooterComponent` renders: the directory line,
 * the stats line with the model name right-aligned, then a line of extension statuses.
 */
import { type ExtensionAPI, FooterComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const TOGGLE_SHORTCUT = "ctrl+p";

export function stripModelInfoFromFooterLine(line: string): string {
	// Pi joins stats with single spaces, then pads the model with at least two.
	// Cut at that boundary, not at a model name that Pi may have truncated.
	const paddingStart = line.search(/ {2,}/);
	return paddingStart < 0 ? line : truncateToWidth(line, visibleWidth(line.slice(0, paddingStart)), "");
}

export default function footerVeilExtension(pi: ExtensionAPI): void {
	let shown = false;
	let restoreFooter = (): void => {};

	pi.registerShortcut(TOGGLE_SHORTCUT, {
		description: "Show or hide the model name and extension statuses in the footer",
		handler: async (ctx) => {
			shown = !shown;
			// The notice also repaints the footer.
			ctx.ui.notify(`Model info and usage ${shown ? "shown" : "hidden"}.`, "info");
		},
	});

	pi.on("session_start", () => {
		shown = false;
		const render = FooterComponent.prototype.render;
		FooterComponent.prototype.render = function (width) {
			const lines = render.call(this, width);
			const [directory, stats] = lines;
			if (shown || directory === undefined || stats === undefined) return lines;
			return [directory, stripModelInfoFromFooterLine(stats)];
		};
		restoreFooter = () => {
			FooterComponent.prototype.render = render;
		};
	});

	// Pi shuts a session down before it starts the next one or reloads extensions.
	pi.on("session_shutdown", () => restoreFooter());
}
