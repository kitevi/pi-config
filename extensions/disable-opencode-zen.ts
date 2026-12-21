/**
 * Disable OpenCode Zen and allowlist OpenCode Go models
 *
 * `OPENCODE_API_KEY` authenticates both the built-in `opencode` (OpenCode Zen)
 * and `opencode-go` providers, and pi has no setting that disables a provider.
 * Re-registering `opencode` with an empty model list replaces its built-in
 * models, so `/model` and `pi --list-models` stop offering it while
 * `opencode-go` keeps the key.
 *
 * Go draws every paid model from one shared allowance, so a low-allowance
 * model picked by accident can burn the whole subscription. Re-registering
 * `opencode-go` with a filtered catalog replaces its model list (definitions,
 * auth, and streaming stay the built-in provider's): only
 * `deepseek-v4.1-flash` and models whose id contains `free` are offered.
 * Everything else is hidden, including the other paid tiers and the non-chat
 * classifiers. Change `isAllowedOpenCodeGoModel` to adjust the allowlist.
 *
 * Go's free models come and go between pi releases, so every model refresh
 * filters the `opencode-go` catalog pi saved last from pi.dev. As in pi itself,
 * that catalog counts only while it is newer than the one built into pi.
 */
import type { AnyModel } from "@earendil-works/pi-ai";
import { getAllBuiltinModels, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const ALLOWLISTED_MODEL_IDS: ReadonlySet<string> = new Set(["deepseek-v4.1-flash"]);
const ALLOWLISTED_MODEL_NAME_PARTS = ["free"] as const;

/** Go models to offer: the allowlisted ids plus free models. */
export function isAllowedOpenCodeGoModel(id: string): boolean {
	return (
		ALLOWLISTED_MODEL_IDS.has(id) ||
		ALLOWLISTED_MODEL_NAME_PARTS.some((part) => id.includes(part))
	);
}

/** The allowed models of a catalog. They keep their `baseUrl`: Go's endpoints differ by API, with no provider default. */
function allowedModels(catalog: readonly AnyModel[]): ProviderModelConfig[] {
	return catalog.filter((model) => isAllowedOpenCodeGoModel(model.id));
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("opencode", { models: [] });

	const builtin = allowedModels(getAllBuiltinModels("opencode-go"));
	pi.registerProvider("opencode-go", {
		models: builtin,
		async refreshModels({ stored }) {
			const savedIsNewer = (stored?.lastModified ?? 0) > (getBuiltinModelDataGeneratedAt() ?? 0);
			return stored && savedIsNewer ? allowedModels(stored.models) : builtin;
		},
	});
}
