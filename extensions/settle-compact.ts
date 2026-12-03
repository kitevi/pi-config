/**
 * Settle Compact
 *
 * Compacts once the agent has settled with context use at or above 90% of the
 * window or SETTLE_COMPACT_TOKENS tokens, whichever comes first, so compaction
 * lands between tasks instead of in the middle of one. The token cap keeps
 * large-window models from re-sending most of a million tokens on every turn:
 * cached reads still cost money, so per-turn context size drives session cost. Pi's own
 * threshold (`contextWindow - compaction.reserveTokens`) still fires mid-run
 * as the safety net when a single task outgrows the remaining headroom.
 *
 * Pi treats the compaction as a manual `/compact`, which pi-vcc handles.
 * Aborted runs and runs with queued messages are skipped: the user is about
 * to steer, and the next run would start right behind the compaction.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SETTLE_COMPACT_PERCENT = 90;
export const SETTLE_COMPACT_TOKENS = 100_000;

export default function (pi: ExtensionAPI) {
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || ctx.hasPendingMessages()) return;
		const usage = ctx.getContextUsage();
		const percent = usage?.percent;
		const tokens = usage?.tokens;
		if (percent == null || tokens == null) return;
		if (percent < SETTLE_COMPACT_PERCENT && tokens < SETTLE_COMPACT_TOKENS) return;

		const size = `${Math.round(tokens / 1000)}K tokens, ${Math.round(percent)}%`;
		ctx.ui.notify(`Context at ${size}; compacting while idle.`, "info");
		ctx.compact({
			onError: (error) => ctx.ui.notify(`Settle compaction failed: ${error.message}`, "warning"),
		});
	});
}
