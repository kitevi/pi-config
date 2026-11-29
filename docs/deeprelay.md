# DeepRelay models (`deeprelay`)

Pi reaches DeepRelay through its OpenAI-compatible Chat Completions API at
`https://api.deeprelay.ai/v1`. `models.json` declares it as provider
`deeprelay`, authenticated by `$DEEPRELAY_API_KEY` (`deeprelay_live_…`), and
`bootstrap.mjs` installs that file wholesale into `~/.pi/agent/models.json`.

Every fact below was checked against the live endpoint with pi 1.7.0 on
2026-11-29. Re-check before trusting a number: the catalog refreshes hourly and
models can disappear (`model_not_found`).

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

The gateway does not enforce either limit on the request: `max_tokens` and
`max_completion_tokens` up to `1048576` on a 17-token prompt return 200, so
there is no boundary to binary-search the way `docs/deploy.md` does. A
1.1M-token prompt ended in `504 upstream_timeout` rather than a length error.
The catalog is the only source, so record it.

## Reasoning

GLM 5.4 reasons by default. Reasoning arrives as `reasoning_content` on the
message and on stream deltas, with `completion_tokens_details.reasoning_tokens`
in usage, which pi reads whatever `thinkingFormat` is set. Effort is top-level
`reasoning_effort`, pi's auto-detected `openai` format, so the entry sets no
`thinkingFormat`.

The gateway reports what it did with the effort in response headers:
`x-deeprelay-reasoning-effort` echoes the forwarded value, or `model-default`
when none reached the model, and `x-deeprelay-ignored-params` names a dropped
parameter. Use those headers, not the status: an unlisted value still returns
200.

- `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (the catalog's
  `reasoning_efforts`) are all forwarded, so `thinkingLevelMap` maps each to
  itself.
- `none` is **dropped** (`x-deeprelay-ignored-params: reasoning_effort`) and the
  model reasons at its default, about 90 to 230 reasoning tokens for a
  one-word reply. GLM's own `thinking: {type: "disabled"}` is ignored the same
  way. Reasoning cannot be turned off, so `off` is `null`, which hides it;
  pick `minimal` (one reasoning token on a trivial prompt) as the nearest thing.

## Compat: none needed

Each of these was probed and returned 200 with the expected behavior:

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

Left out. The catalog lists 1 cent per million tokens for input, output and
cached input, against 90 and 283 cents for GLM 5.3, which looks like a
placeholder. The model is also `plan_covered` (`usage_factor_milli: 12000`,
so it draws 12× against the plan quota), and plan-covered calls report
`cost: 0`. A recorded rate would be wrong either way.

## Verify

```sh
pi --list-models deeprelay
pi --provider deeprelay --model deeprelay/glm-5.4 "Reply with exactly: OK"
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
