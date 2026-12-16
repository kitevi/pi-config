# DeepRelay models (`deeprelay`)

Pi reaches DeepRelay through its OpenAI-compatible Chat Completions API at
`https://api.deeprelay.ai/v1`. `models.json` declares it as provider
`deeprelay`, authenticated by `$DEEPRELAY_API_KEY` (`deeprelay_live_…`), and
`bootstrap.mjs` installs that file wholesale into `~/.pi/agent/models.json`.

Every fact below was checked against the live endpoint with pi 1.7.0 on
2026-11-29 (GLM 5.4); the DeepSeek V4.1 Flash 1214 entry below was re-checked
against the live catalog on 2026-12-16. Re-check before trusting a number: the
catalog refreshes hourly and models can disappear (`model_not_found`).

## Discover before you write

`/models` answers without a key:

```sh
curl -s 'https://api.deeprelay.ai/v1/models?modality=chat' \
| jq -r '.data[] | [.id, .context_length, .max_completion_tokens,
         (.reasoning_efforts // [] | join(",")),
         (.supported_parameters | index("vision") != null), .status] | @tsv'
```

| catalog field | use |
|---|---|
| `id` | the `id` in `models.json`, including the `deeprelay/` prefix |
| `context_length` | `contextWindow` |
| `max_completion_tokens` | `maxTokens` |
| `reasoning_efforts` | the levels `thinkingLevelMap` forwards |
| `"vision"` in `supported_parameters` | add `image` to `input` |
| `status` | only `active` models |

The catalog lists both `deeprelay/deepseek-v4.1-flash-1214` and the bare
`deeprelay/deepseek-v4.1-flash`. Declare the `-1214` id: it names the current
checkpoint, and both entries report the same `context_length` and
`max_completion_tokens`.

The gateway does not enforce either limit on the request: `max_tokens` and
`max_completion_tokens` up to `1048576` on a 17-token prompt return 200, so
there is no boundary to binary-search the way `docs/deploy.md` does. A
1.1M-token prompt ended in `504 upstream_timeout` rather than a length error.
The catalog is the only source, so record it.

## Reasoning

DeepSeek V4.1 Flash reasons by default. Reasoning arrives as `reasoning_content` on the
message and on stream deltas, with `completion_tokens_details.reasoning_tokens`
in usage, which pi reads whatever `thinkingFormat` is set. Effort is top-level
`reasoning_effort`, the auto-detected `openai` format, so the entry sets no
`thinkingFormat`.

The gateway reports what it did with the effort in response headers:
`x-deeprelay-reasoning-effort` echoes the forwarded value, or `model-default`
when none reached the model, and `x-deeprelay-ignored-params` names a dropped
parameter. Use those headers, not the status: an unlisted value still returns
200.

Every catalog effort - `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` -
is forwarded (probed 2026-12-10 and re-probed for 1214 on 2026-12-16: each value
echoed in `x-deeprelay-reasoning-effort` with no dropped parameter, and `none`
produced no reasoning tokens). So `thinkingLevelMap` maps each level to itself,
`off` included. This differs from GLM 5.4, the previous entry here, whose
`none` the gateway dropped.
## Compat: none needed

Each of these was probed on this gateway (2026-11-29, against the previous GLM 5.4
entry, whose shape this entry keeps) and returned 200 with the expected behavior;
the DeepSeek entry sets no `compat` either:

- a `developer` message is honored as `system` with reasoning on (a "reply in
  French" instruction was followed in 2 of 2 runs), so unlike `deploy` no
  `supportsDeveloperRole: false`;
- streaming with `stream_options.include_usage`, `store: false`, and tools with
  `tool_choice: "auto"` (streamed `tool_calls`, usage on the final chunk);
- an assistant turn replayed without `reasoning_content`;
- an `image_url` data-URL part (`vision` is in `supported_parameters`).

Pi's `zai` catalog entry for `glm-5.4` uses `thinkingFormat: "zai"` and
`maxTokensField: "max_tokens"`; neither applies here. DeepRelay accepts
`max_completion_tokens` and forwards it as `max_tokens`.

## Cost

Left out. The model is `plan_covered` and plan-covered calls report `cost: 0`
(`x-deeprelay-cost: 0` on every probe), so a recorded rate would be wrong
either way.

The plan draws are why this is the only model declared here. The DeepRelay flat
plan ($0.99/month, 500M input + 50M output tokens) weights each covered model
by a published `usage_factor_milli` on `/models` (missing = the default 1.0x):

- `deepseek-v4.1-flash-1214` x1 - the omitted-field default
- `glm-5.3-flash` x1.75, `glm-5.3` x12, `glm-5.4` x12, `kimi-k3.1-pro` x30

Pay-as-you-go list rates are separate from the plan draw: DeepSeek bills double
at peak (Mon-Fri 01:00-04:00 and 06:00-10:00 UTC; $0.06/$0.24 per 1M in/out
off-peak, $0.12/$0.48 at peak), but plan-covered calls draw the same x1 at any
hour.
## Verify

```sh
pi --list-models deeprelay
pi --provider deeprelay --model deeprelay/deepseek-v4.1-flash-1214 "Reply with exactly: OK"
```

If the provider is missing from `/model`, `$DEEPRELAY_API_KEY` was not set in
the environment pi started from — see the same section in `docs/opendesign.md`.

## Adding or changing a model

1. Run the discovery command; take `id`, `context_length`,
   `max_completion_tokens`, `reasoning_efforts`, and vision.
2. Probe each effort and check `x-deeprelay-reasoning-effort`; map only the
   forwarded ones.
3. Add the entry to `models.json`, keeping `apiKey: "${DEEPRELAY_API_KEY}"`.
4. Extend `tests/bootstrap.test.ts`.
5. `npm run setup && npm test`.
