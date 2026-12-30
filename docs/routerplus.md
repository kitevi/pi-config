# RouterPlus models (`routerplus`)

Pi reaches RouterPlus through its OpenAI-compatible Chat Completions API at
`https://api.routerplus.com/v1`. `models.json` declares it as provider
`routerplus`, authenticated by `$ROUTERPLUS_API_KEY` (`tm_vk_…`), and
`bootstrap.mjs` installs that file wholesale into `~/.pi/agent/models.json`.
RouterPlus's own docs call the variable `TM_API_KEY`.

The entry is written for a [RouterPlus Pass](https://app.routerplus.com/docs/pricing),
a monthly allowance for DeepSeek V4.1 Flash 1214. Every fact below was checked
on a Pass against the live endpoint on 2026-12-27, unless it is marked as coming
from RouterPlus's docs. Re-check before trusting a number.

## A Pass request does not run on the catalog's providers

The catalog lists the model with four marketplace providers. A request that a
Pass pays for runs on none of them: the response says `x-tm-provider:
routerplus`, a deployment of RouterPlus's own that the catalog does not list. So
the catalog's limits and prices do not describe it, and the numbers in
`models.json` were measured instead, except `maxTokens`, which is a chosen cap
(see [Limits](#limits)).

The Pass covers only this model, which is why it is the only one declared: any
other bills prepaid credit. So does a key that has a routing policy or is set to
**Use credit only** (RouterPlus's docs).

To see what served a request and what it took from the allowance, pass the
`x-request-id` response header to:

```sh
curl -s "https://api.routerplus.com/v1/generation?id=$REQUEST_ID" \
  -H "Authorization: Bearer $ROUTERPLUS_API_KEY" \
| jq '.attempts[] | {deployment, tokens, inference_cost_usd, cost_usd, dropped_params}'
```

`inference_cost_usd` is the amount taken from the allowance; `cost_usd` is the
amount billed, 0 on a Pass.

## Limits

| source | context | output |
|---|---|---|
| catalog, `https://app.routerplus.com/api/models.json` | 1,040,000 | 943,718 |
| `/v1/limits?model=deepseek/deepseek-v4.1-flash-1214` | not reported | 943,718 maximum, 163,840 by default (`default_max_output_tokens`) |
| measured on a Pass | 1,048,576 | 943,718 |

- `contextWindow` is `1048576`. A 1,048,575-token prompt with one output token
  returned 200, and a 1,048,577-token prompt returned `400
  context_length_exceeded`. The gateway bounds the prompt alone: 108,025 prompt
  tokens with `max_completion_tokens: 943718` returned 200.
- `maxTokens` is `262144` (256K). It is not a measured limit: the model card
  recommends at least 256K output, and RouterPlus's chat-completions docs advise
  setting an explicit limit for longer answers because the gateway default is
  163,840. The largest of 3,200 finished responses in local sessions, from all
  providers, had 23,543 output tokens, so 256K leaves over 11x that headroom.
- `maxTokens` also bounds runaway reasoning loops, but less tightly than the
  `65536` cap used from 2026-12-27 to 2026-12-30. That cap replaced 393,216 after
  a repo audit at thinking level `max` repeated 2,200 tokens of reasoning 169
  times and stopped only at `maxTokens` after 22 minutes. At 65,536 such a loop
  ended in under 4 minutes; at 262,144 it would take roughly 15 minutes.
- Any `maxTokens` cap still cuts off a response that reaches it, because
  reasoning counts as output: the response ends with `finish_reason: "length"`
  and pi shows "Response was truncated before completion." If 256K truncates
  real work, raise it (up to 943,718).
- The gateway reserves the whole output limit at the Pass's rate while a request
  runs: about $0.31 at 262,144, $0.47 at 393,216, and $1.13 at 943,718, the most
  it accepts.

An uncached prompt of 1.04M tokens took 17 s to answer, close to the 20 s that
RouterPlus's docs give a provider to start.

## Reasoning

The model reasons by default. Reasoning arrives as `reasoning_content` on the
message and on stream deltas, with `completion_tokens_details.reasoning_tokens`
in usage. Effort is top-level `reasoning_effort`, pi's auto-detected `openai`
format, so the entry sets no `thinkingFormat`.

The deployment accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and
`max`, and refuses any other value with a 400, but only four of them differ:

| sent | same as |
|---|---|
| `none` | no reasoning |
| `minimal`, `low` | `low` |
| `medium`, `high`, `xhigh`, or no effort | `high` |
| `max` | `max` |

The prompt cache shows this. Each level puts its own instruction at the start of
the prompt, so a prompt repeated at another level is read from the cache only
when both levels use the same instruction. To re-check two levels, send one
prompt of a few thousand tokens at the first level, then at the second, and read
`usage.prompt_tokens_details.cached_tokens`.

`thinkingLevelMap` therefore forwards `none`, `low`, `high` and `max`, and sets
`minimal`, `medium` and `xhigh` to `null`, so pi does not offer levels that
change nothing. Two things follow for a session:

- Changing the thinking level halfway makes the next request read the whole
  context uncached.
- A lower level may save little. On two test prompts, the number of reasoning
  tokens overlapped from `low` to `max`; only `off` clearly lowers it.

## Compat: none needed

Each of these worked, and `x-tm-dropped-params` never named a dropped field:

- a `developer` message, followed like `system` with reasoning on and off (3 of
  3 runs each);
- `max_completion_tokens`, `store: false`, and `stream_options.include_usage`
  (usage on a last chunk with empty `choices`);
- two streamed `tool_calls` in one turn;
- a tool turn replayed without `reasoning_content`, and an assistant turn
  replayed with it;
- a `data:image/png;base64` `image_url`: a red and a blue square were each named
  correctly.

RouterPlus can pass a session id on to a provider to keep its cache warm, but
this deployment does not need one. In four parallel conversations with
`x-session-id` and four without, every follow-up turn read the whole previous
turn from the cache. So the entry leaves `sendSessionAffinityHeaders` unset.

## Cost

`cost` holds the rates at which the Pass meters requests, in USD per million
tokens: input $0.30, cached input $0.006, output $1.20 (DeepSeek's peak list
price, at every hour). An uncached prompt of 1,039,139 tokens with 2 output
tokens took $0.311744, which matches.

So the session cost pi shows is what the session took from the monthly
allowance, not money billed. The gateway reports `usage.cost: 0` for these
requests, and pi does not read that field.

## Rate limits and errors

The $5 Pass allows 60 requests and 6M tokens a minute; `x-tm-remaining-rpm` and
`x-tm-remaining-tpm` on each response show what is left. `/v1/limits` reports the
organization's general limits instead. They can be lower, and they do not apply
to Pass requests: 32 requests in 28 seconds succeeded while it reported 20 a
minute.

The rest is from RouterPlus's docs. All of these are a `429`:

- more than 5 requests at once, after a wait of up to 5 seconds;
- the shared Pass deployment is full; `Retry-After` says when to try again;
- the allowance is used up and pay as you go is off, until the Pass renews;
- more than 20% of the allowance used in the first 24 hours after buying or
  upgrading a Pass.

## Verify

```sh
pi --list-models routerplus
pi --provider routerplus --model deepseek/deepseek-v4.1-flash-1214 "Reply with exactly: OK"
```

If the provider is missing from `/model`, `$ROUTERPLUS_API_KEY` was not set in
the environment pi started from — see the same section in `docs/opendesign.md`.

## Adding or changing a model

1. Check in RouterPlus's pricing docs that the Pass covers the model. If not, it
   bills prepaid credit, at the prices of whichever catalog provider serves it.
2. Take the `id` from the catalog, and measure the limits on the deployment that
   `x-tm-provider` names.
3. Compare the reasoning levels through the prompt cache, as above.
4. Add the entry to `models.json`, keeping `apiKey: "${ROUTERPLUS_API_KEY}"`.
5. Extend `tests/bootstrap.test.ts`.
6. `npm run setup && npm test`.
