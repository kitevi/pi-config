/**
 * Narrows the built-in `fireworks` provider to DeepSeek V4.1 Flash 1214 Flex
 * plus Kimi K3.2 Flash Flex while its cached input is free.
 *
 * Re-registering `fireworks` with a filtered catalog replaces its model list
 * (definitions, auth, and streaming stay the built-in provider's): only
 * `accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex` and, through
 * 2027-01-31 UTC, `accounts/fireworks/routers/kimi-k3p2-flash-flex` are
 * offered, so `/model`, `pi --list-models`, and `--model` cannot pick another
 * Fireworks model or burn the account on a different price tier. Kimi's free
 * cached input ends on 2027-02-01, when its regular cached input price resumes.
 * Change `isAllowedFireworksModel` to adjust the allowlist.
 *
 * Fireworks models come and go between pi releases, so every model refresh
 * filters the `fireworks` catalog pi saved last from pi.dev. As in pi itself,
 * that catalog counts only while it is newer than the one built into pi.
 */
import type { AnyModel } from "@earendil-works/pi-ai";
import { getAllBuiltinModels, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const ALLOWLISTED_MODEL_IDS: ReadonlySet<string> = new Set([
	"accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex",
]);

/** Temporary allowlist entries and the instant (exclusive, UTC) each stops being offered. */
const TEMPORARY_MODEL_IDS: ReadonlyMap<string, number> = new Map([
	["accounts/fireworks/routers/kimi-k3p2-flash-flex", Date.UTC(2027, 1, 1)],
]);

/** Fireworks models to offer: the allowlisted ids, including temporary ones before they expire. */
export function isAllowedFireworksModel(id: string, now = Date.now()): boolean {
	if (ALLOWLISTED_MODEL_IDS.has(id)) return true;
	const expiresAt = TEMPORARY_MODEL_IDS.get(id);
	return expiresAt !== undefined && now < expiresAt;
}

/** The allowed models of a catalog, keeping each model's endpoint and metadata. */
function allowedModels(catalog: readonly AnyModel[], now = Date.now()): ProviderModelConfig[] {
	return catalog.filter((model) => isAllowedFireworksModel(model.id, now));
}

export default function (pi: ExtensionAPI) {
	const builtin = allowedModels(getAllBuiltinModels("fireworks"));
	pi.registerProvider("fireworks", {
		models: builtin,
		async refreshModels({ stored }) {
			const savedIsNewer = (stored?.lastModified ?? 0) > (getBuiltinModelDataGeneratedAt() ?? 0);
			return stored && savedIsNewer ? allowedModels(stored.models) : builtin;
		},
	});
}
