import { assert, describe, it } from "vitest";
import plugin, { branchCost, formatDuration, formatMeter, formatTokens } from "../extensions/meter.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function setup(options: { model?: { provider: string; id: string }; tokens?: number | null } = {}) {
	const handlers = new Map<string, Handler>();
	let clock = 1_000_000;
	plugin({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as never, () => clock);
	const ctx = {
		model: options.model ?? { provider: "deepseek", id: "flash" },
		getContextUsage: () =>
			options.tokens === undefined
				? { tokens: 48_200, contextWindow: 1_048_576, percent: 4.6 }
				: { tokens: options.tokens, contextWindow: 1_048_576, percent: null },
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "user" } },
				{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.25 } } } },
				{ type: "compaction" },
				{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.16 } } } },
			],
		},
	};
	const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
	return { emit, advance: (ms: number) => (clock += ms) };
}

void describe("meter formatting", () => {
	void it("formats token counts", () => {
		assert.equal(formatTokens(512), "512");
		assert.equal(formatTokens(48_200), "48.2K");
		assert.equal(formatTokens(100_000), "100K");
		assert.equal(formatTokens(1_048_576), "1M");
	});

	void it("formats durations", () => {
		assert.equal(formatDuration(9_400), "9s");
		assert.equal(formatDuration(372_000), "6m12s");
		assert.equal(formatDuration(3_900_000), "1h05m");
	});

	void it("leaves out unknown context and zero cost", () => {
		const line = formatMeter({ contextTokens: null, contextWindow: 1000, sessionCost: 0, turns: 1, elapsedMs: 3000 });
		assert.equal(line, "[pi meter: this run 1 turn, 3s]");
	});

	void it("sums assistant cost on the branch only", () => {
		assert.closeTo(
			branchCost([
				{ type: "message", message: { role: "assistant", usage: { cost: { total: 1 } } } },
				{ type: "message", message: { role: "toolResult", usage: { cost: { total: 5 } } } },
				{ type: "message", message: { role: "assistant" } },
				{ type: "custom" },
			]),
			1,
			1e-9,
		);
	});
});

void describe("meter extension", () => {
	const result = { type: "tool_result", toolName: "fabric_exec", content: [{ type: "text", text: "done" }] };

	void it("appends a reading to model-facing tool results", async () => {
		const meter = setup();
		await meter.emit("agent_start");
		await meter.emit("turn_start");
		await meter.emit("turn_start");
		meter.advance(372_000);
		const patch = (await meter.emit("tool_result", { ...result, structuredContent: { ok: true } })) as {
			content: Array<{ text: string }>;
			structuredContent?: unknown;
		};
		assert.equal(patch.content[0]?.text, "done");
		assert.equal(
			patch.content[1]?.text,
			"[pi meter: context 48.2K of 1M (5%) · session cost $0.41 · this run 2 turns, 6m12s]",
		);
		assert.deepEqual(patch.structuredContent, { ok: true });
	});

	void it("restarts turns and time with each run", async () => {
		const meter = setup({ tokens: null });
		await meter.emit("agent_start");
		await meter.emit("turn_start");
		meter.advance(60_000);
		await meter.emit("agent_start");
		await meter.emit("turn_start");
		meter.advance(5_000);
		const patch = (await meter.emit("tool_result", result)) as { content: Array<{ text: string }> };
		assert.equal(patch.content[1]?.text, "[pi meter: session cost $0.41 · this run 1 turn, 5s]");
		assert.notProperty(patch, "structuredContent");
	});

	void it("skips results of calls a fabric_exec program made", async () => {
		const meter = setup();
		assert.isUndefined(await meter.emit("tool_result", { ...result, parentToolCallId: "call_1" }));
	});
});
