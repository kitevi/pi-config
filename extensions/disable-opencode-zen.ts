/**
 * Disable OpenCode Zen and filter OpenCode Go to high-allowance models
 *
 * `OPENCODE_API_KEY` authenticates both the built-in `opencode` (OpenCode Zen)
 * and `opencode-go` providers, and pi has no setting that disables a provider.
 * Re-registering `opencode` with an empty model list replaces its built-in
 * models, so `/model` and `pi --list-models` stop offering it while
 * `opencode-go` keeps the key.
 *
 * Go draws every paid model from one shared allowance, so a low-allowance
 * model picked by accident can burn the whole subscription. The blacklist
 * below is hardcoded by each model's monthly limit on Go
 * (https://opencode.ai/console/go), and re-registering `opencode-go` with
 * the filtered catalog replaces its model list (definitions, auth, and
 * streaming stay the built-in provider's):
 *
 * - under $100/month: the $15, $20, $30, and $60 tiers
 * - plus `hy4-flash` ($100) and `glm-5.3` ($200): DeepSeek V4.1 Flash
 *   beats both, so they stay off the list too
 *
 * Survivors are `deepseek-v4.1-flash` ($100) and the temporary/free
 * models (left alone on purpose: they do not draw on the Go allowance),
 * plus the non-chat classifier models, which `/model` never offers. Add a model's id here to blacklist it; remove it to bring
 * the model back.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAllBuiltinModels } from "@earendil-works/pi-ai/providers/all";

/** Go models to hide, by model id. See the header for the allowance tiers. */
export const OPENCODE_GO_MODEL_BLACKLIST: ReadonlySet<string> = new Set([
	// $15/month
	"claude-haiku-5-5",
	"deepseek-v4-pro",
	"gemini-4-argon",
	"glm-5.4",
	"gpt-5.6-luna",
	"gpt-6-luna",
	"grok-4.7",
	"kimi-k3",
	"minimax-m4",
	"mimo-v2.6-pro",
	"qwen3.8-max",
	"qwen4-max",
	// $20/month
	"minimax-m3.1-flash",
	// $30/month
	"qwen3.8-flash",
	// $60/month
	"glm-5.3-flash",
	"hy4",
	"kimi-k3.1-pro",
	"longcat-2.5",
	"mimo-v2.6-flash",
	"minimax-m3",
	"muse-spark-1.2-contributor",
	"muse-spark-1.3-contributor",
	"qwen3.7-plus",
	"step-5",
	// Added on top of the under-$100 rule: $100 and $200/month, but
	// DeepSeek V4.1 Flash beats both of them.
	"hy4-flash",
	"glm-5.3",
]);

export default function (pi: ExtensionAPI) {
	pi.registerProvider("opencode", { models: [] });

	const models = getAllBuiltinModels("opencode-go").filter((model) => !OPENCODE_GO_MODEL_BLACKLIST.has(model.id));

	pi.registerProvider("opencode-go", { models });
}
