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
 * `deepseek-v4.1-flash` and models whose id contains `contributor` or `free`
 * are offered. Everything else is hidden, including the other paid tiers and
 * the non-chat classifiers. Change `isAllowedOpenCodeGoModel` to adjust the
 * allowlist.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAllBuiltinModels } from "@earendil-works/pi-ai/providers/all";

const ALLOWLISTED_MODEL_IDS: ReadonlySet<string> = new Set(["deepseek-v4.1-flash"]);
const ALLOWLISTED_MODEL_NAME_PARTS = ["contributor", "free"] as const;

/** Go models to offer: the allowlisted ids plus contributor/free models. */
export function isAllowedOpenCodeGoModel(id: string): boolean {
	return (
		ALLOWLISTED_MODEL_IDS.has(id) ||
		ALLOWLISTED_MODEL_NAME_PARTS.some((part) => id.includes(part))
	);
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("opencode", { models: [] });

	const models = getAllBuiltinModels("opencode-go").filter((model) => isAllowedOpenCodeGoModel(model.id));

	pi.registerProvider("opencode-go", { models });
}
