import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AnyModel,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type ModelsStoreEntry,
} from "@earendil-works/pi-ai";
import { getAllBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, type ProviderConfig, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, it, vi } from "vitest";
import plugin, { isStealthModelId } from "../extensions/openrouter-stealth.ts";

const OPENROUTER = "https://openrouter.ai/api/v1";
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** `stealth/space-bunny-alpha` as pi-ai 1.0.0 (2026-10-01) listed it, during the week OpenRouter offered it. */
const SPACE_BUNNY = {
	type: "chat",
	id: "stealth/space-bunny-alpha",
	name: "Space Bunny Alpha",
	api: "openai-completions",
	baseUrl: OPENROUTER,
	provider: "openrouter",
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	input: ["text", "image"],
	cost: ZERO,
	contextWindow: 1000000,
	maxTokens: 524288,
	compat: {
		supportsDeveloperRole: false,
		thinkingFormat: "openrouter",
		supportsStrictMode: true,
		sendSessionAffinityHeaders: true,
	},
} as AnyModel;

/** `z-ai/glm-5.3:free` as pi.dev's OpenRouter catalog listed it on 2026-12-21; pi-ai 1.10.0's built-in catalog lacks it. */
const GLM_FREE = {
	type: "chat",
	id: "z-ai/glm-5.3:free",
	name: "Z.ai: GLM 5.3 (free)",
	api: "openai-completions",
	baseUrl: OPENROUTER,
	provider: "openrouter",
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
	input: ["text"],
	cost: ZERO,
	contextWindow: 1048576,
	maxTokens: 943718,
	compat: { thinkingFormat: "openrouter", supportsStrictMode: true, sendSessionAffinityHeaders: true },
} as AnyModel;

/** Loads the extension and returns what it registered for `openrouter`. */
function register(): ProviderConfig {
	const registrations: Array<[string, ProviderConfig]> = [];
	plugin({ registerProvider: (name: string, config: ProviderConfig) => void registrations.push([name, config]) } as never);
	assert.equal(registrations.length, 1);
	const [name, config] = registrations[0] ?? [];
	assert.equal(name, "openrouter");
	assert.ok(config);
	return config;
}

/** The registration's model refresh, without network access, over `stored`. */
function refresh(config: ProviderConfig, stored: ModelsStoreEntry | undefined): Promise<ProviderModelConfig[]> {
	assert.ok(config.refreshModels);
	return config.refreshModels({
		...(stored ? { stored } : {}),
		allowNetwork: false,
		signal: new AbortController().signal,
		publish: async () => true,
	});
}

const keys = (models: ReadonlyArray<{ id: string; type?: string }>) => models.map((model) => `${model.type ?? "chat"}:${model.id}`);
const builtinStealth = () => getAllBuiltinModels("openrouter").filter((model) => isStealthModelId(model.id));

function createRuntime(options: { modelsPath?: string; key?: string; store?: InMemoryModelsStore } = {}) {
	const credentials = new InMemoryCredentialStore();
	const key = options.key;
	return (async () => {
		if (key) await credentials.modify("openrouter", async () => ({ type: "api_key", key }));
		return ModelRuntime.create({
			credentials,
			modelsPath: options.modelsPath ?? null,
			modelsStore: options.store ?? new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
	})();
}

void describe("openrouter-stealth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	void it("offers stealth models only, not free ones or OpenRouter's free router", () => {
		assert.equal(isStealthModelId("stealth/space-bunny-alpha"), true);
		for (const id of [
			"openrouter/free",
			"z-ai/glm-5.3:free",
			"~z-ai/glm-latest:free",
			"perplexity/pplx-decider-v1.3:free",
			"z-ai/glm-5.3",
			"~deepseek/deepseek-flash-latest",
			"openrouter/auto",
			"openrouter/fusion",
			"google/lyria-4",
			"acme/free-model",
			"acme/model:free-trial",
			"stealthy/model",
		]) {
			assert.equal(isStealthModelId(id), false, id);
		}
	});

	void it("leaves pi's OpenRouter provider empty while no stealth model is live", async () => {
		const store = new InMemoryModelsStore();
		const catalog = getAllBuiltinModels("openrouter").filter((model) => !isStealthModelId(model.id));
		await store.write("openrouter", { models: [...catalog, GLM_FREE] });
		const runtime = await createRuntime({ store });
		runtime.registerProvider("openrouter", register());
		await runtime.refresh({ allowNetwork: false });
		assert.equal(runtime.getError(), undefined);
		assert.deepEqual(keys(runtime.getAllModels("openrouter")), []);
	});

	void it("leaves pi's OpenRouter provider only stealth models, at the endpoint models.json sets", async () => {
		const store = new InMemoryModelsStore();
		await store.write("openrouter", { models: [...getAllBuiltinModels("openrouter"), GLM_FREE, SPACE_BUNNY] });
		const runtime = await createRuntime({ store });
		assert.ok(runtime.getModels("openrouter").some((model) => !isStealthModelId(model.id)));
		runtime.registerProvider("openrouter", register());
		await runtime.refresh({ allowNetwork: false });
		assert.equal(runtime.getError(), undefined);
		assert.deepEqual(keys(runtime.getAllModels("openrouter")), [...keys(builtinStealth()), "chat:stealth/space-bunny-alpha"]);
		assert.equal(runtime.getModel("openrouter", SPACE_BUNNY.id)?.baseUrl, OPENROUTER);

		const dir = await mkdtemp(join(tmpdir(), "openrouter-stealth-"));
		try {
			const modelsPath = join(dir, "models.json");
			await writeFile(modelsPath, JSON.stringify({ providers: { openrouter: { baseUrl: "https://us.openrouter.ai/api/v1" } } }));
			const regional = await createRuntime({ modelsPath, store });
			regional.registerProvider("openrouter", register());
			await regional.refresh({ allowNetwork: false });
			assert.equal(regional.getError(), undefined);
			assert.equal(regional.getModel("openrouter", SPACE_BUNNY.id)?.baseUrl, "https://us.openrouter.ai/api/v1");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	void it("filters the OpenRouter catalog pi saved, falling back to the built-in one while none is saved", async () => {
		const config = register();
		const otherProvider = { ...SPACE_BUNNY, provider: "vercel-ai-gateway" } as AnyModel;
		const saved = { models: [...getAllBuiltinModels("openrouter"), GLM_FREE, SPACE_BUNNY, otherProvider] };
		assert.deepEqual(keys(await refresh(config, saved)), [...keys(builtinStealth()), "chat:stealth/space-bunny-alpha"]);
		assert.deepEqual(keys(await refresh(config, undefined)), keys(builtinStealth()));
		assert.deepEqual(keys(await refresh(config, { models: [otherProvider] })), keys(builtinStealth()));
	});

	void it("offers the stealth models of pi's own OpenRouter refresh, as pi defines them", async () => {
		const paid = getAllBuiltinModels("openrouter").find((model) => model.type === "chat" && !isStealthModelId(model.id));
		const router = getAllBuiltinModels("openrouter").find((model) => model.id === "openrouter/free");
		assert.ok(paid && router);
		// pi.dev lists the two models pi's built-in catalog lacks; the key may use them, the free router, and one paid model.
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push(url);
			if (url.startsWith("https://pi.dev/api/models/providers/openrouter")) {
				return Response.json([GLM_FREE, SPACE_BUNNY], { headers: { "last-modified": new Date().toUTCString() } });
			}
			if (url === `${OPENROUTER}/models/user`) {
				return Response.json({ data: [GLM_FREE, SPACE_BUNNY, router, paid].map(({ id }) => ({ id })) });
			}
			return new Response("Not Found", { status: 404 });
		});
		const store = new InMemoryModelsStore();
		const runtime = await createRuntime({ key: "sk-or-test", store });
		runtime.registerProvider("openrouter", register());

		const providers = ["openrouter"];
		assert.deepEqual([...(await runtime.refresh({ allowNetwork: true, providers })).errors], []);
		// The refresh that saves a catalog filters the one saved before it; the next refresh offers the new one.
		await runtime.refresh({ allowNetwork: false, providers });
		const chat = runtime.getModels("openrouter");
		assert.deepEqual(keys(chat).sort(), keys([SPACE_BUNNY]).sort());
		assert.deepEqual(runtime.getModel("openrouter", SPACE_BUNNY.id), { ...SPACE_BUNNY, headers: undefined });
		// The extension sends no requests of its own, and pi's saved catalog keeps the paid models it found.
		assert.deepEqual(new Set(requests.map((url) => url.split("?")[0])), new Set([
			"https://pi.dev/api/models/providers/openrouter",
			`${OPENROUTER}/models/user`,
		]));
		assert.equal(requests.filter((url) => url === `${OPENROUTER}/models/user`).length, 1);
		assert.ok((await store.read("openrouter"))?.models.some((model) => model.id === paid.id));
	});
});
