import { strict as assert } from "node:assert";
import { type AnyModel, InMemoryCredentialStore, InMemoryModelsStore, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { getAllBuiltinModels, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, it, vi } from "vitest";
import plugin, { isAllowedFireworksModel } from "../extensions/fireworks-allowlist.ts";

const FLEX = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex";
const KIMI_FLEX = "accounts/fireworks/routers/kimi-k3p2-flash-flex";
const KIMI_EXPIRY = Date.UTC(2027, 1, 1);
const DURING_FREE_WINDOW = Date.UTC(2027, 0, 15);

function createMockPi() {
	const registrations: Array<{ name: string; config: ProviderConfig }> = [];
	return {
		registrations,
		registerProvider: (name: string, config: ProviderConfig) => {
			registrations.push({ name, config });
		},
	};
}

function fireworksModel(id: string): AnyModel {
	return {
		type: "chat",
		id,
		name: id,
		api: "anthropic-messages",
		provider: "fireworks",
		baseUrl: "https://api.fireworks.ai/inference",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

void describe("fireworks-allowlist", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	void it("re-registers fireworks with only the allowlisted built-in model", () => {
		vi.useFakeTimers();
		vi.setSystemTime(DURING_FREE_WINDOW);
		const pi = createMockPi();
		plugin(pi as never);

		assert.equal(pi.registrations.length, 1);
		assert.equal(pi.registrations[0]?.name, "fireworks");
		const allowed = getAllBuiltinModels("fireworks").filter((model) => isAllowedFireworksModel(model.id, DURING_FREE_WINDOW));
		assert.deepEqual(pi.registrations[0]?.config.models, allowed);
		assert.deepEqual(allowed.map((model) => model.id), [FLEX]);
	});

	void it("allows the pinned flex router and Kimi K3.2 Flash Flex only until February 1 UTC", () => {
		assert.equal(isAllowedFireworksModel(FLEX, DURING_FREE_WINDOW), true);
		assert.equal(isAllowedFireworksModel(KIMI_FLEX, DURING_FREE_WINDOW), true);
		assert.equal(isAllowedFireworksModel(KIMI_FLEX, KIMI_EXPIRY - 1), true);
		assert.equal(isAllowedFireworksModel(KIMI_FLEX, KIMI_EXPIRY), false);
		assert.equal(isAllowedFireworksModel(KIMI_FLEX, KIMI_EXPIRY + 1), false);
		assert.equal(isAllowedFireworksModel(FLEX, KIMI_EXPIRY + 1), true);
		for (const id of [
			"accounts/fireworks/models/deepseek-v4p1-flash-1214",
			"accounts/fireworks/routers/deepseek-v4p1-flash-1214-spot",
			"accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
			"accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex",
			"accounts/fireworks/routers/deepseek-flash-latest",
			"accounts/fireworks/models/kimi-k3p2-flash",
			"accounts/fireworks/routers/kimi-k3p2-flash-spot",
			"accounts/fireworks/models/qwen4-max",
		]) {
			assert.equal(isAllowedFireworksModel(id, DURING_FREE_WINDOW), false, id);
		}
	});

	void describe("when pi has saved a fireworks catalog", () => {
		const catalog = [fireworksModel(FLEX), fireworksModel(KIMI_FLEX), fireworksModel("accounts/fireworks/models/qwen4-max")];

		void it("filters it while it is newer than the built-in catalog, and the built-in one otherwise", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(DURING_FREE_WINDOW);
			const pi = createMockPi();
			plugin(pi as never);
			const config = pi.registrations[0]?.config;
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

			assert.deepEqual(await refresh({ models: catalog, lastModified: generatedAt + 1 }), [FLEX, KIMI_FLEX]);
			assert.deepEqual(await refresh({ models: catalog, lastModified: generatedAt }), builtin);
			assert.deepEqual(await refresh({ models: [], lastModified: 0 }), builtin);
			assert.deepEqual(await refresh(), builtin);
		});

		void it("drops Kimi from the saved catalog once its free cached input ends", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(KIMI_EXPIRY);
			const pi = createMockPi();
			plugin(pi as never);
			const config = pi.registrations[0]?.config;
			const generatedAt = getBuiltinModelDataGeneratedAt();
			assert.ok(generatedAt);
			const models = await config?.refreshModels?.({
				stored: { models: catalog, lastModified: generatedAt + 1 },
				allowNetwork: false,
				signal: new AbortController().signal,
				publish: async () => true,
			});
			assert.deepEqual(models?.map((model) => model.id), [FLEX]);
		});

		void it("offers the allowlisted models after pi's own refresh", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(DURING_FREE_WINDOW);
			const requests: string[] = [];
			vi.stubGlobal("fetch", async (input: string | URL | Request) => {
				requests.push(new URL(input instanceof Request ? input.url : input).pathname);
				return Response.json(catalog, { headers: { "last-modified": new Date().toUTCString() } });
			});
			const credentials = new InMemoryCredentialStore();
			await credentials.modify("fireworks", async () => ({ type: "api_key", key: "test" }));
			const runtime = await ModelRuntime.create({
				credentials,
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				refreshOnCreate: false,
			});
			plugin(runtime as never);

			const providers = ["fireworks"];
			assert.deepEqual([...(await runtime.refresh({ allowNetwork: true, providers })).errors], []);
			// The refresh that saves a catalog filters the one saved before it; the next refresh offers the new one.
			await runtime.refresh({ allowNetwork: false, providers });
			assert.deepEqual(runtime.getAllModels("fireworks").map((model) => model.id), [FLEX, KIMI_FLEX]);
			assert.deepEqual(requests, ["/api/models/providers/fireworks"]);
		});
	});
});
