import { strict as assert } from "node:assert";
import { type AnyModel, InMemoryCredentialStore, InMemoryModelsStore, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { getAllBuiltinModels, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, it, vi } from "vitest";
import plugin, { isAllowedOpenCodeGoModel } from "../extensions/disable-opencode-zen.ts";

interface Registration {
	name: string;
	config: ProviderConfig;
}

function createMockPi() {
	const registrations: Registration[] = [];

	return {
		registrations,
		registerProvider: (name: string, config: ProviderConfig) => {
			registrations.push({ name, config });
		},
	};
}

function builtinGoModel(id: string): AnyModel {
	const model = getAllBuiltinModels("opencode-go").find((entry) => entry.id === id);
	assert.ok(model, id);
	return model;
}

void describe("disable-opencode-zen", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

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
			"deepseek-v4.1-flash",
			"iceman-contributor-free",
			"muse-ember-1.1-free",
			"subq-savant-1.4-free",
		]);
	});

	void it("allows deepseek-v4.1-flash and ids containing free", () => {
		for (const id of [
			"deepseek-v4.1-flash",
			"iceman-contributor-free",
			"muse-ember-1.1-free",
			"subq-savant-1.4-free",
		]) {
			assert.equal(isAllowedOpenCodeGoModel(id), true, id);
		}
		for (const id of [
			"beam-contributor",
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
			"muse-spark-1.2-contributor",
			"muse-spark-1.3-contributor",
		]) {
			assert.equal(isAllowedOpenCodeGoModel(id), false, id);
		}
	});

	void it("keeps the built-in DeepSeek V4.1 Flash definition intact", () => {
		const pi = createMockPi();
		plugin(pi as never);

		const deepseek = pi.registrations[1]?.config.models?.find((model) => model.id === "deepseek-v4.1-flash");
		assert.deepEqual(deepseek, builtinGoModel("deepseek-v4.1-flash"));
	});

	void describe("when pi has saved a Go catalog", () => {
		// A catalog pi.dev published after this pi release: one free model joined, the other free ones left.
		const joined = { ...builtinGoModel("iceman-contributor-free"), id: "just-released-free" };
		const catalog = [builtinGoModel("deepseek-v4.1-flash"), joined, builtinGoModel("glm-5.3")];

		void it("filters it while it is newer than the built-in catalog, and the built-in one otherwise", async () => {
			const pi = createMockPi();
			plugin(pi as never);
			const config = pi.registrations[1]?.config;
			const refresh = async (stored?: ModelsStoreEntry) => {
				const models = await config?.refreshModels?.({
					...(stored ? { stored } : {}),
					allowNetwork: false,
					signal: new AbortController().signal,
					publish: async () => true,
				});
				return models?.map((model) => model.id);
			};
			const generatedAt = getBuiltinModelDataGeneratedAt();
			assert.ok(generatedAt);
			const builtin = config?.models?.map((model) => model.id);

			assert.deepEqual(await refresh({ models: catalog, lastModified: generatedAt + 1 }), [
				"deepseek-v4.1-flash",
				"just-released-free",
			]);
			assert.deepEqual(await refresh({ models: catalog, lastModified: generatedAt }), builtin);
			assert.deepEqual(await refresh({ models: [], lastModified: 0 }), builtin);
			assert.deepEqual(await refresh(), builtin);
		});

		void it("offers a free model from pi's own refresh, at the endpoint pi gives it", async () => {
			const requests: string[] = [];
			vi.stubGlobal("fetch", async (input: string | URL | Request) => {
				requests.push(new URL(input instanceof Request ? input.url : input).pathname);
				return Response.json(catalog, { headers: { "last-modified": new Date().toUTCString() } });
			});
			const credentials = new InMemoryCredentialStore();
			await credentials.modify("opencode-go", async () => ({ type: "api_key", key: "test" }));
			const runtime = await ModelRuntime.create({
				credentials,
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				refreshOnCreate: false,
			});
			plugin(runtime as never);

			const providers = ["opencode-go"];
			assert.deepEqual([...(await runtime.refresh({ allowNetwork: true, providers })).errors], []);
			// The refresh that saves a catalog filters the one saved before it; the next refresh offers the new one.
			await runtime.refresh({ allowNetwork: false, providers });
			assert.deepEqual(runtime.getAllModels("opencode-go").map((model) => model.id), [
				"deepseek-v4.1-flash",
				"just-released-free",
			]);
			assert.equal(runtime.getModel("opencode-go", "just-released-free")?.baseUrl, joined.baseUrl);
			assert.deepEqual(requests, ["/api/models/providers/opencode-go"]);
		});
	});
});
