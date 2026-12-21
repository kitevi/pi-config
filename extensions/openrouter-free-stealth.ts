/**
 * Narrows the built-in `openrouter` provider to free and stealth models. Spec: docs/openrouter-free-stealth.md.
 *
 * Re-registering `openrouter` with a model list replaces its models of every type (chat, image, and classifier), while
 * authentication, streaming, and pi's own catalog refresh stay the built-in provider's. A model is offered when
 * `isFreeOrStealthModelId` accepts its id: OpenRouter's `:free` variants, its `openrouter/free` router, and stealth
 * models under `stealth/`. Change that function to adjust the list.
 *
 * Free and stealth models come and go between pi releases, so every model refresh filters the OpenRouter catalog pi
 * saved last instead of the built-in one. pi saves it on each network refresh: the built-in catalog with pi.dev's newer
 * one, which follows OpenRouter's model list, narrowed to the models the key may use. The extension sends no requests.
 */
import type { AnyModel } from "@earendil-works/pi-ai";
import { getAllBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "openrouter";

/** Models to offer: OpenRouter's free variants and free router, and stealth models. */
export function isFreeOrStealthModelId(id: string): boolean {
	return id.endsWith(":free") || id === "openrouter/free" || id.startsWith("stealth/");
}

export default function openrouterFreeStealth(pi: ExtensionAPI): void {
	const builtin = freeAndStealthModels(getAllBuiltinModels(PROVIDER_ID));
	pi.registerProvider(PROVIDER_ID, {
		models: builtin,
		async refreshModels({ stored }) {
			const saved = stored?.models.filter((model) => model.provider === PROVIDER_ID) ?? [];
			// Like pi's own OpenRouter catalog, fall back to the built-in models while nothing is saved.
			return saved.length > 0 ? freeAndStealthModels(saved) : builtin;
		},
	});
}

/**
 * The free and stealth models of a catalog, as registration definitions. A definition without its own `baseUrl` takes
 * the provider's, so a `models.json` endpoint override for `openrouter` still applies to it.
 */
export function freeAndStealthModels(catalog: readonly AnyModel[]): ProviderModelConfig[] {
	return catalog
		.filter((model) => isFreeOrStealthModelId(model.id))
		.map(({ provider: _provider, baseUrl: _baseUrl, headers: _headers, ...definition }) => definition as ProviderModelConfig);
}
