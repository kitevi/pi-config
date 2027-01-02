# Fireworks Nexus (`fireworks`)

Pi reaches Fireworks Nexus through its built-in `fireworks` provider, which reads
`FIREWORKS_API_KEY` from the environment. No `models.json` entry is needed:
pi's built-in catalog already declares **DeepSeek V4.1 Flash 1214 Flex** as
`accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex` with the live
endpoint's limits, pricing, vision input, and thinking levels.

Facts below were checked against the Fireworks docs and live endpoint on 2027-01-02.

## Endpoint and discovery

The Nexus OpenAI-compatible endpoint is
`https://api.fireworks.ai/inference/v1/chat/completions`; the Anthropic
endpoint is `https://api.fireworks.ai/inference/v1/messages`. Pi's built-in
catalog uses the Anthropic base URL `https://api.fireworks.ai/inference` for
this model, and the built-in provider authenticates with `FIREWORKS_API_KEY`.

```sh
curl -s https://api.fireworks.ai/inference/v1/models \
  -H "Authorization: Bearer $FIREWORKS_API_KEY" \
| jq '.data[] | select(.id | contains("deepseek-v4p1-flash-1214-flex"))'
```

The model is a router ID, not a base-model ID. The standard base model is
`accounts/fireworks/models/deepseek-v4p1-flash-1214`; Flex is
`accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex`. The live model
record reports `context_length: 1048576`, chat/tools support, and image input.

## Limits, price, and reasoning

- **Context / output:** `1048576` / `384000` tokens, matching the model page's
  1M context and the other DeepSeek V4.1 Flash providers.
- **Inputs:** text and images; output is text.
- **Flex price (USD per 1M tokens):** input `$0.075`, cached input `$0`, output
  `$0.60`. Cached input is free on DeepSeek V4.1 Flash 1214 Flex, so
  `cacheRead: 0` and `cacheWrite: 0`.
- **Reasoning:** on by default. Fireworks maps DeepSeek V4.1 efforts as
  `none` (disables thinking), `low` (low), `medium`/`high`/`xhigh` (all high),
  and `max` (max); `minimal` is outside the shared effort enum and is hidden in
  pi. The built-in `thinkingLevelMap` offers `off`, `low`, `high`, and `max` and
  hides the duplicate levels.
- **API shape:** `reasoning_content` arrives on messages and stream deltas;
  usage reports `completion_tokens_details.reasoning_tokens`. The model works
  through both the OpenAI-compatible and Anthropic-compatible endpoints.

## Allowlist

`extensions/fireworks-allowlist.ts` re-registers the built-in `fireworks`
provider with `accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex` plus
`accounts/fireworks/routers/kimi-k3p2-flash-flex` while its cached input is
free, so the model selector, `--list-models`, and `--model` offer no other
Fireworks model. Kimi's free cached input runs through 2027-01-31; from
2027-02-01 UTC its regular $0.003/1M cached input price resumes and the
extension drops it. Authentication, streaming, and the catalog refresh stay the
built-in provider's, and the extension sends no requests; like `opencode-go`,
each model refresh filters the Fireworks catalog pi saved last when it is newer
than the built-in one. Change `isAllowedFireworksModel` to adjust the
allowlist.

## Why settings.json, not models.json

`fireworks` is a built-in pi provider, not a custom provider. Declaring a
`fireworks` provider in `models.json` would override the built-in catalog
rather than add anything, and setting provider-level `baseUrl`/`api` there
would also affect the provider's other built-in models. The only repo-owned
state needed is the default model in `settings.json`; authentication stays in
`FIREWORKS_API_KEY`.

## Verify

```sh
pi --list-models fireworks | grep deepseek-v4p1-flash-1214-flex
pi --provider fireworks \
  --model accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex \
  --thinking off -- "Reply with exactly: OK"
```

A live direct request confirmed `200 OK` and `reasoning_tokens: 0` with
`reasoning_effort: "none"`, and `reasoning_content` plus reasoning tokens with
reasoning enabled. A pi one-shot through the built-in provider returned `OK`.
