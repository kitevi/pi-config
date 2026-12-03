/**
 * Meter
 *
 * Appends one line to every tool result the model sees, reporting where the
 * session stands: context use, session cost, and this run's turns and time.
 * It states numbers and never says what to do about them, following the
 * per-turn status footer of Freehand (arXiv 2612.02442).
 *
 * The line is written into the tool result when it is recorded, so it never
 * changes afterwards and the cached prompt prefix stays valid. Results of
 * calls a codemode script makes go to the script, not the model, so they get
 * no line. Pi loads this directory in name order, so codemode-output-cap.ts
 * caps a long codemode return before this file adds the line; the line never
 * ends up cut or in the cap's spill file. List `provider/id` in METER_DISABLED_MODELS to turn the meter off
 * for a model, then `/reload`.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const METER_DISABLED_MODELS: ReadonlySet<string> = new Set<string>([]);

export interface MeterReading {
	contextTokens: number | null;
	contextWindow: number | null;
	sessionCost: number;
	turns: number;
	elapsedMs: number;
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${trim(tokens / 1_000_000)}M`;
	if (tokens >= 1_000) return `${trim(tokens / 1_000)}K`;
	return String(Math.round(tokens));
}

function trim(value: number): string {
	return value.toFixed(1).replace(/\.0$/, "");
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(rest).padStart(2, "0")}s`;
	return `${rest}s`;
}

export function formatMeter(reading: MeterReading): string {
	const parts: string[] = [];
	if (reading.contextTokens != null && reading.contextWindow) {
		const percent = Math.round((reading.contextTokens / reading.contextWindow) * 100);
		parts.push(
			`context ${formatTokens(reading.contextTokens)} of ${formatTokens(reading.contextWindow)} (${percent}%)`,
		);
	}
	if (reading.sessionCost > 0) parts.push(`session cost $${reading.sessionCost.toFixed(2)}`);
	const turns = `${reading.turns} ${reading.turns === 1 ? "turn" : "turns"}`;
	parts.push(`this run ${turns}, ${formatDuration(reading.elapsedMs)}`);
	return `[pi meter: ${parts.join(" · ")}]`;
}

interface CostedMessage {
	role?: unknown;
	usage?: { cost?: { total?: unknown } };
}

/** Sums the recorded cost of every assistant response on the current branch. */
export function branchCost(entries: ReadonlyArray<{ type: string; message?: unknown }>): number {
	let total = 0;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message as CostedMessage | undefined;
		if (message?.role !== "assistant") continue;
		const cost = message.usage?.cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
	}
	return total;
}

function meterEnabled(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	return !model || !METER_DISABLED_MODELS.has(`${model.provider}/${model.id}`);
}

export default function meterExtension(pi: ExtensionAPI, now: () => number = Date.now): void {
	let runStartedAt = now();
	let turns = 0;

	pi.on("agent_start", async () => {
		runStartedAt = now();
		turns = 0;
	});

	pi.on("turn_start", async () => {
		turns++;
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.parentToolCallId !== undefined || !meterEnabled(ctx)) return undefined;
		const usage = ctx.getContextUsage();
		const line = formatMeter({
			contextTokens: usage?.tokens ?? null,
			contextWindow: usage?.contextWindow ?? null,
			sessionCost: branchCost(ctx.sessionManager.getBranch()),
			turns,
			elapsedMs: now() - runStartedAt,
		});
		return {
			content: [...event.content, { type: "text", text: line }],
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});
}
