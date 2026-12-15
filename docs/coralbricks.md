# CoralBricks models (`coralbricks`)

Pi reaches CoralBricks through its OpenAI-compatible Chat Completions API at
`https://inference.coralbricks.ai/v1`. `models.json` declares it as provider
`coralbricks`, authenticated by `$CORALBRICKS_API_KEY` (`cb_…`), with two
models: `deepseek-v4.1-flash-fast` and `amazon-ergo-1.0-value`. It replaces the
`pi-coralbricks-provider` package, so there is no live model sync,
`/coralbricks-settings` or `ctrl+alt+c` toggle: `models.json` is the whole
configuration.

On 2026-12-15 CoralBricks' model page said it serves the December 14 release
(1214) under the same unversioned `deepseek-v4.1-flash*` ids, so
`deepseek-v4.1-flash-fast` already runs the 1214 checkpoint.

Every fact below was checked against the live endpoint on 2026-12-03, unless
noted. Re-check
before trusting a number: CoralBricks renames and retires models (the catalog's
`deprecatedSlugs`).

## Discover before you write

The authenticated catalog carries the key's prices, reasoning efforts and both
pricing plans:

```sh
curl -s https://inference.coralbricks.ai/v1/models \
  -H "Authorization: Bearer $CORALBRICKS_API_KEY" \
| jq '.data[] | {id, context_length, supports_image_input,
                reasoning: .reasoning.supported_efforts, pricing, pricing_plans}'
```

| catalog field | use |
|---|---|
| `id` | the `id` in `models.json` |
| `context_length` | `contextWindow` |
| `supports_image_input` | add `image` to `input` |
| `reasoning.supported_efforts` | the levels `thinkingLevelMap` forwards; `reasoning.disable` gives `off` |
| `pricing_plans.cache_optimized` | `cost`, when the model lists it (see below) |

The catalog has no output limit. The gateway caps `max_tokens` at the context
length minus 128 (`deepseek-v4.1-flash-fast` rejects `1048576` and names
`1048448`), and accepts `200000` for Ergo. `maxTokens` therefore records each
model's published output limit: 384K for DeepSeek V4.1 Flash, 128K (`131072`)
for Ergo, from its [model page](https://www.coralbricks.ai/models/amazon-ergo-1.0).

## Pricing and cost

The provider sends `X-Coral-Pricing: cache-optimized` as a provider header. A
model with a `cache_optimized` plan is billed on it; one without (Ergo) is
billed Standard, and the header is ignored.

Every uncached prompt token comes back as
`usage.prompt_tokens_details.cache_write_tokens`, which pi bills at
`cost.cacheWrite` instead of `cost.input`. So `cacheWrite` is the full price
of an uncached token, matching the gateway's own `usage.cost_details`:

| model | plan | input | cacheWrite | cacheRead | output |
|---|---|---|---|---|---|
| `deepseek-v4.1-flash-fast` | cache-optimized | 0.01 | 0.09 (0.01 + 0.08) | 0 | 1.20 |
| `amazon-ergo-1.0-value` | standard | 0.60 | 0.60 | 0.018 | 1.80 |

## Reasoning

Both models take top-level `reasoning_effort`, pi's auto-detected `openai`
format, and accept `"none"` to turn reasoning off.

- DeepSeek V4.1 Flash Fast lists `low`, `high` and `max` and does not reason
  unless asked.
- Ergo lists only `high` and reasons by default. It accepts `low` and `max`
  without error but has no other depth, so `thinkingLevelMap` offers only
  `off` and `high`.

## Compat

As the retired package did for every CoralBricks model:
`supportsDeveloperRole: false` and `supportsStore: false` (open models on the
classic roles) and `maxTokensField: "max_tokens"`.
