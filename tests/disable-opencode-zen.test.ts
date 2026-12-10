import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import plugin, { OPENCODE_GO_MODEL_BLACKLIST } from "../extensions/disable-opencode-zen.ts";

interface ModelEntry {
	id: string;
	api?: string;
	contextWindow?: number;
	cost?: { input: number };
}

interface Registration {
	name: string;
	config: { models?: ModelEntry[] };
}

function createMockPi() {
	const registrations: Registration[] = [];

	return {
		registrations,
		registerProvider: (name: string, config: { models?: ModelEntry[] }) => {
			registrations.push({ name, config });
		},
	};
}

void describe("disable-opencode-zen", () => {
	void it("replaces the built-in opencode provider's models with an empty list", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.deepEqual(pi.registrations[0]?.name, "opencode");
		assert.deepEqual(pi.registrations[0]?.config, { models: [] });
	});

	void it("re-registers opencode-go without the blacklisted models", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.deepEqual(pi.registrations[1]?.name, "opencode-go");
		const ids = (pi.registrations[1]?.config.models ?? []).map((model) => model.id).sort();
		assert.deepEqual(ids, [
			"beam-contributor",
			"deepseek-v4.1-flash",
			"gemini-decision-1",
			"gpt-6-luna-decision",
			"iceman-contributor-free",
			"jev-1.14",
			"muse-ember-1.1-free",
			"subq-savant-1.4-free",
		]);
	});

	void it("blacklists every under-$100 Go tier plus hy4-flash and glm-5.3", () => {
		for (const id of [
			"claude-haiku-5-5",
			"gpt-6-luna",
			"kimi-k3",
			"minimax-m3.1-flash",
			"qwen3.8-flash",
			"glm-5.3-flash",
			"mimo-v2.6-flash",
			"muse-spark-1.3-contributor",
			"hy4-flash",
			"glm-5.3",
		]) {
			assert.equal(OPENCODE_GO_MODEL_BLACKLIST.has(id), true, id);
		}
		// Temporary/free models and the surviving paid model stay offered.
		for (const id of [
			"deepseek-v4.1-flash",
			"beam-contributor",
			"iceman-contributor-free",
			"muse-ember-1.1-free",
			"subq-savant-1.4-free",
		]) {
			assert.equal(OPENCODE_GO_MODEL_BLACKLIST.has(id), false, id);
		}
	});

	void it("keeps the built-in DeepSeek V4.1 Flash definition intact", () => {
		const pi = createMockPi();
		plugin(pi as never);

		const deepseek = (pi.registrations[1]?.config.models ?? []).find(
			(model) => model.id === "deepseek-v4.1-flash",
		);
		assert.deepEqual(
			{ api: deepseek?.api, contextWindow: deepseek?.contextWindow, inputCost: deepseek?.cost?.input },
			{ api: "openai-completions", contextWindow: 1000000, inputCost: 0.15 },
		);
	});
});
