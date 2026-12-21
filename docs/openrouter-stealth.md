# OpenRouter stealth (`extensions/openrouter-stealth.ts`)

`extensions/openrouter-stealth.ts` narrows pi's built-in `openrouter` provider to OpenRouter's stealth models, so the model selector, `--list-models`, `--model`, and model cycling offer nothing else from OpenRouter. OpenRouter has no account or key setting that does this: a guardrail allowlist takes exact model slugs, and stealth models come and go.

The extension only hides models. Which stealth models exist, and their limits and compatibility settings, come from pi's catalog; authentication, requests, and the catalog refresh stay the built-in provider's. The extension holds no model list and sends no requests.

Facts below were checked on 2026-12-21 against pi 1.10.0, OpenRouter's model lists (`/api/v1/models`, and `/api/v1/models/user` for a key) and endpoint lists (`/api/v1/models/<id>/endpoints`), pi.dev's OpenRouter catalog, earlier pi-ai releases, the Internet Archive's copies of OpenRouter's model list, and live requests to OpenRouter's free models.

## Files

| Path | Role |
|---|---|
| `extensions/openrouter-stealth.ts` | Re-registers `openrouter` with the stealth models of the OpenRouter catalog pi saved last, or of pi's built-in catalog while none is saved |
| `tests/openrouter-stealth.test.ts` | The id rule, an empty list, a `models.json` endpoint override, restoring from a saved catalog, and pi's own OpenRouter refresh against stubbed responses |

## Models

`isStealthModelId` accepts ids starting with `stealth/`, such as `stealth/space-bunny-alpha`, and drops everything else: paid models, free models (ids ending in `:free`), and OpenRouter's routers, `openrouter/free` included. The rule covers every model type pi keeps for OpenRouter: chat, image, and classifier.

While no stealth model is live, as on 2026-12-21, the list is empty and pi shows no OpenRouter models. pi still refreshes the catalog of a provider without models, so the next stealth model appears without an edit here.

## Why free models are left out

They come and go, and nothing OpenRouter publishes tells which are worth offering. Between 20:39 and 20:55 UTC on 2026-12-21, each of the 12 distinct `:free` chat models got six small tool-calling requests, and the four that had answered `429` to all six got eleven more on pi-retry's schedule (a first try and ten retries over six minutes):

| `:free` model | Answered | OpenRouter's `uptime_last_30m` |
|---|---|---|
| `prime-intellect/intellect-4`, `z-ai/glm-5.3` | 0 of 17 each, all `429` | 100% |
| `google/gemma-4-26b-a4b-it`, `google/gemma-4-31b-it` | 0 of 17 each, all `429` | none |
| `nvidia/nemotron-3-ultra-550b-a55b` | 0 of 6, all `404` | 0% |
| `liquid/lfm-3-1.7b` | 4 of 6, otherwise `429` | 100% |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 6 of 6 | 13% |
| `nvidia/nemotron-3.5-super-vl`, `nvidia/nemotron-3.5-lightning`, `recursive/flint-v1.1`, `scaledown/toolcall`, `scaledown/toolcall-fast` | 6 of 6 each | 100% |

- **Rate limits.** Every `429` had `limit_source: upstream_provider_shared_pool`: the provider's free capacity, which all OpenRouter users share, was used up. The endpoint list doesn't show it, as the uptime column shows.
- **Quality.** `/api/v1/models` carries Artificial Analysis scores for 2 of the 12.
- **The free router.** `openrouter/free` answered 44 of 44 requests at a slower pace but 49 of 80 at about 18 a minute; the other 31 were `429`s and `404`s from the models above, and pi-retry doesn't retry a `404`. It changes model between requests of one session, and pi caps its output at 4,096 tokens, because OpenRouter publishes no limit for it.

## How the list stays current

pi refreshes its OpenRouter catalog itself: in the background when an interactive session starts, when the model selector opens, and on `pi update --models`. A refresh fetches pi.dev's OpenRouter catalog (`https://pi.dev/api/models/providers/openrouter`), generated from OpenRouter's model list, merges it with the catalog built into pi, keeps the chat models the key may use (`/api/v1/models/user`), and saves the result to `models-store.json` in pi's agent directory.

At every model refresh, the extension filters the OpenRouter catalog saved there, or the built-in one while nothing is saved. A stealth model therefore shows up once OpenRouter lists it and pi saves a catalog with it, without a pi release or an edit here, and leaves the same way.

- **One refresh behind.** pi hands each refresh the catalog saved before it started, so the refresh that saves a newer catalog still shows the older one. In an interactive session, the catalog saved at startup shows the next time the model selector opens. Until then, a model that has just left stays listed, and OpenRouter answers requests for it with a 404.
- **Print, JSON, and RPC modes** don't refresh from the network; they use the catalog saved last. `pi update --models` refreshes it without starting a session.
- **Endpoint.** The definitions carry no `baseUrl`, so pi gives them the provider's, and a `models.json` entry for `openrouter` that sets `baseUrl` still applies. Models that `models.json` adds under `openrouter` are dropped, since the extension's list replaces the provider's models.

## Stealth models

OpenRouter lists a stealth model under `stealth/<name>` while its test runs, priced at zero, and drops it from the list when the test ends; pi's catalogs follow. The Internet Archive's copies of `/api/v1/models` list `stealth/ox-alpha` from 2026-08-21 to 08-25, `stealth/space-bunny-alpha` from 09-26 to 10-04, `stealth/crouton-alpha` from 11-03 to 11-07, and `stealth/tinsel-alpha` on 12-05. pi-ai 0.84.3's built-in OpenRouter catalog has `stealth/ox-alpha`, and 1.0.0's has `stealth/space-bunny-alpha`, each with `compat.supportsDeveloperRole: false`; the extension keeps settings like that because it filters pi's definitions instead of writing its own.

On 2026-12-21, https://openrouter.ai/stealth listed five stealth models (ox, space-bunny, crouton, tinsel, union), and all five answered 404: their tests had ended.

By those dates a stealth model was live on about 20 of the 123 days since 2026-08-21.

## Usage and data policy

- The extension changes what pi offers, not what the key may call: another client with the key can still use paid models. A credit limit on the key or an OpenRouter guardrail bounds that, though a guardrail allowlist names exact slugs and cannot follow stealth models as they come and go.
- Stealth model providers log prompts and completions.

## Verification

- `tests/openrouter-stealth.test.ts` runs the extension against pi's real `ModelRuntime`. Deliberately widening the id rule, dropping the provider filter, ignoring the saved catalog, or keeping each model's own endpoint made it fail.
- After `npm run setup`, `pi --list-models openrouter` listed no model. With a stealth model added to a copy of the saved catalog, it listed that model alone, with the limits the catalog gave it.
- Cost, measured while the rule also kept free models: startup took a median 269–273 ms with the extension, 259 ms with an empty extension, and 247 ms with none (15 interleaved runs of `pi --list-models`); about 6 ms of it is pi composing any re-registered provider, as for `disable-opencode-zen.ts`. Importing `@earendil-works/pi-ai/providers/all` costs nothing, because pi's extension loader maps it to the module pi already loaded. In process, a model lookup takes about 0.1 ms instead of 0.01 ms, a few times per prompt.

## Maintenance

- Change `isStealthModelId` to change which models pi offers; the tests list ids it must accept and reject.
- The list follows pi's own OpenRouter catalog refresh. If pi stops saving that catalog, the extension falls back to the built-in catalog, which changes only with pi releases.
