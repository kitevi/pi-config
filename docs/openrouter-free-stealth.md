# OpenRouter free and stealth (`extensions/openrouter-free-stealth.ts`)

OpenRouter has no account or key setting that limits a key to its free and stealth models: a guardrail allowlist takes exact model slugs, and free and stealth models come and go. `extensions/openrouter-free-stealth.ts` narrows pi's built-in `openrouter` provider to them instead, so the model selector, `--list-models`, `--model`, and model cycling offer nothing else from OpenRouter. Authentication, requests, and pi's catalog refresh stay the built-in provider's; the extension holds no model list and sends no requests.

Facts below were checked on 2026-12-21 against pi 1.10.0, OpenRouter's model lists (`/api/v1/models`, and `/api/v1/models/user` for a key), pi.dev's OpenRouter catalog, earlier pi-ai releases, and the Internet Archive's copies of OpenRouter's model list.

## Files

| Path | Role |
|---|---|
| `extensions/openrouter-free-stealth.ts` | Re-registers `openrouter` with the free and stealth models of the OpenRouter catalog pi saved last, or of pi's built-in catalog while none is saved |
| `tests/openrouter-free-stealth.test.ts` | The id rule, the registration, a `models.json` endpoint override, restoring from a saved catalog, and pi's own OpenRouter refresh against stubbed responses |

## Models

`isFreeOrStealthModelId` decides by id alone. It accepts:

- ids ending in `:free`, OpenRouter's free variants, such as `z-ai/glm-5.3:free` and the alias `~z-ai/glm-latest:free`;
- `openrouter/free`, OpenRouter's router across its free models;
- ids starting with `stealth/`, OpenRouter's stealth models, such as `stealth/space-bunny-alpha`.

It drops everything else, including models priced at zero per token that bill per request (`google/lyria-*`) and the other routers, which bill the model they pick (`openrouter/auto` is priced `-1` in the model list). The rule covers every model type pi keeps for OpenRouter: chat, image, and classifier.

On 2026-12-21 that left 15 chat models (OpenRouter's 14 `:free` models and `openrouter/free`) and 8 free classifiers. No stealth model was live.

## How the list stays current

pi refreshes its OpenRouter catalog itself: in the background when an interactive session starts, when the model selector opens, and on `pi update --models`. A refresh fetches pi.dev's OpenRouter catalog (`https://pi.dev/api/models/providers/openrouter`), generated from OpenRouter's model list, merges it with the catalog built into pi, keeps the chat models the key may use (`/api/v1/models/user`), and saves the result to `models-store.json` in pi's agent directory.

At every model refresh, the extension filters the OpenRouter catalog saved there, or the built-in one while nothing is saved. A free or stealth model therefore shows up once OpenRouter lists it and pi saves a catalog with it, without a pi release or an edit here, and leaves the same way.

- **One refresh behind.** pi hands each refresh the catalog saved before it started, so the refresh that saves a newer catalog still shows the older one. In an interactive session, the catalog saved at startup shows the next time the model selector opens. Until then, a model that has just left stays listed, and OpenRouter answers requests for it with a 404.
- **Print, JSON, and RPC modes** don't refresh from the network; they use the catalog saved last. `pi update --models` refreshes it without starting a session.
- **Endpoint.** The definitions carry no `baseUrl`, so pi gives them the provider's, and a `models.json` entry for `openrouter` that sets `baseUrl` still applies. Models that `models.json` adds under `openrouter` are dropped, since the extension's list replaces the provider's models.

## Stealth models

OpenRouter lists a stealth model under `stealth/<name>` while its test runs, priced at zero, and drops it from the list when the test ends; pi's catalogs follow. The Internet Archive's copies of `/api/v1/models` list `stealth/ox-alpha` from 2026-08-21 to 08-25, `stealth/space-bunny-alpha` from 09-26 to 10-04, `stealth/crouton-alpha` from 11-03 to 11-07, and `stealth/tinsel-alpha` on 12-05. pi-ai 0.84.3's built-in OpenRouter catalog has `stealth/ox-alpha`, and 1.0.0's has `stealth/space-bunny-alpha`, each with `compat.supportsDeveloperRole: false`; the extension keeps settings like that because it filters pi's definitions instead of writing its own.

On 2026-12-21, https://openrouter.ai/stealth listed five stealth models (ox, space-bunny, crouton, tinsel, union), and all five answered 404: their tests had ended.

## Usage and data policy

- The extension changes what pi offers, not what the key may call: another client with the key can still use paid models. A credit limit on the key or an OpenRouter guardrail bounds that, though a guardrail allowlist names exact slugs and cannot follow stealth models as they come and go.
- Free models have OpenRouter's free-tier rate limits. A `429` whose `limit_source` is `upstream_provider_shared_pool` means the provider's shared free capacity is busy, not that the request was wrong; `openrouter/free` routes to a free model that has capacity.
- Many free endpoints may train on or publish prompts, and OpenRouter serves them only when the account's privacy settings (https://openrouter.ai/settings/privacy) allow that. Stealth model providers log prompts and completions.

## Verification

- `tests/openrouter-free-stealth.test.ts` runs the extension against pi's real `ModelRuntime`. Deliberately breaking the id rule, the saved-catalog filter, the built-in fallback, or the endpoint handling each made it fail.
- With pi 1.10.0 and an agent directory holding only this extension, with the key in `OPENROUTER_API_KEY`: `pi --list-models openrouter` before any refresh listed the built-in catalog's 12 free models, including `meta/muse-ember-1.1:free`, which OpenRouter no longer lists. After `pi update --models`, it listed exactly OpenRouter's 14 `:free` models and `openrouter/free`, while the saved catalog kept all 539 OpenRouter models. `pi -p` sent a request to `z-ai/glm-5.3:free`, which only pi.dev's catalog had, and OpenRouter answered `429` from the provider's shared free pool; `openrouter/openrouter/free` answered the same prompt.
- Cost: startup took a median 269–273 ms with the extension, 259 ms with an empty extension, and 247 ms with none (15 interleaved runs of `pi --list-models`); about 6 ms of it is pi composing any re-registered provider, as for `disable-opencode-zen.ts`. Importing `@earendil-works/pi-ai/providers/all` costs nothing, because pi's extension loader maps it to the module pi already loaded. In process, a model lookup takes about 0.1 ms instead of 0.01 ms, a few times per prompt.

## Maintenance

- Change `isFreeOrStealthModelId` to change which models pi offers; the tests list ids it must accept and reject.
- The list follows pi's own OpenRouter catalog refresh. If pi stops saving that catalog, the extension falls back to the built-in catalog, which changes only with pi releases.
