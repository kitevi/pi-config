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

/** A Go catalog entry with an endpoint of its own, since Go's endpoints differ by model. */
function goModel(id: string): AnyModel {
	return {
		type: "chat",
		id,
		name: id,
		api: "openai-completions",
		provider: "opencode-go",
		baseUrl: `https://go.invalid/${id}`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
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

	// Names no models: the built-in catalog changes with every pi release.
	void it("re-registers opencode-go with the built-in models it allows, as pi defines them", () => {
		const pi = createMockPi();
		plugin(pi as never);

		assert.deepEqual(pi.registrations[1]?.name, "opencode-go");
		const allowed = getAllBuiltinModels("opencode-go").filter((model) => isAllowedOpenCodeGoModel(model.id));
		assert.deepEqual(pi.registrations[1]?.config.models, allowed);
	});

	void it("allows deepseek-v4.1-flash and ids containing free", () => {
		for (const id of ["deepseek-v4.1-flash", "muse-ember-1.1-free"]) {
			assert.equal(isAllowedOpenCodeGoModel(id), true, id);
		}
		for (const id of ["deepseek-v4.1-flash-fast", "glm-5.3", "gemini-decision-1"]) {
			assert.equal(isAllowedOpenCodeGoModel(id), false, id);
		}
	});

	void describe("when pi has saved a Go catalog", () => {
		// A catalog pi.dev published after this pi release, with a free model the built-in one lacks.
		const joined = goModel("just-released-free");
		const catalog = [goModel("deepseek-v4.1-flash"), joined, goModel("glm-5.3")];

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
