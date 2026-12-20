import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import plugin, { isAllowedOpenCodeGoModel } from "../extensions/disable-opencode-zen.ts";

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

	void it("re-registers opencode-go with only the allowlisted models", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.deepEqual(pi.registrations[1]?.name, "opencode-go");
		const ids = (pi.registrations[1]?.config.models ?? []).map((model) => model.id).sort();
		assert.deepEqual(ids, [
			"beam-contributor",
			"deepseek-v4.1-flash",
			"iceman-contributor-free",
			"muse-ember-1.1-free",
			"muse-spark-1.2-contributor",
			"muse-spark-1.3-contributor",
			"subq-savant-1.4-free",
		]);
	});

	void it("allows deepseek-v4.1-flash and ids containing contributor or free", () => {
		for (const id of [
			"deepseek-v4.1-flash",
			"beam-contributor",
			"iceman-contributor-free",
			"muse-ember-1.1-free",
			"muse-spark-1.2-contributor",
			"muse-spark-1.3-contributor",
			"subq-savant-1.4-free",
		]) {
			assert.equal(isAllowedOpenCodeGoModel(id), true, id);
		}
		for (const id of [
			"claude-haiku-5-5",
			"gemini-decision-1",
			"gpt-6-luna-decision",
			"jev-1.14",
			"kimi-k3",
			"minimax-m3.1-flash",
			"qwen3.8-flash",
			"glm-5.3-flash",
			"hy4-flash",
			"glm-5.3",
		]) {
			assert.equal(isAllowedOpenCodeGoModel(id), false, id);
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
