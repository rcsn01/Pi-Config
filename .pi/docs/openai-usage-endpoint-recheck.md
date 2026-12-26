# OpenAI remaining-usage endpoint recheck

Last checked: 2026-12-26.

## Result

No supported endpoint to read remaining ChatGPT subscription usage was found in the current first-party Sign in with ChatGPT token-sharing documentation reviewed. This is an absence from the reviewed public contracts, not proof that no private endpoint exists.

The separately signed-in Codex CLI exposes an official quota RPC that can provide numbers without using Pi's token. `/usage codex setup` uses one isolated Codex login per Pi slot. The person signing in chooses the matching account and workspace; Pi cannot verify the match. `/usage` does not read the default Codex CLI account.

## First-party evidence

- [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) documents `GET https://api.openai.com/v1/models` and `POST https://api.openai.com/v1/responses` with an OAuth bearer token. It explicitly tells integrations not to point this plan-usage inference flow at ChatGPT `backend-api` endpoints. It provides no remaining-quota endpoint.
- The October recheck reviewed the [complete SIWC documentation export](https://developers.openai.com/siwc/llms-full.txt) and found no remaining-balance URL, quota-read scope, or quota-response schema. The December recheck found no such interface in the current inference, error recovery, UI, or [Codex app-server integration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) guides.
- OpenAI's [shared ChatGPT and Codex usage FAQ](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits) says Plus, Pro, and Business plans share an allowance starting in December and directs users to Settings → Usage for remaining allowance and reset times. It does not announce a quota API for third-party clients.
- [Token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference) documents the `https://api.openai.com/v1` audience and `chatgpt.tokens.use.direct` permission. Authentication metadata is opaque, not a source of account identity or remaining quota.
- [UI guidelines](https://developers.openai.com/siwc/ui-ux-guidelines) direct integrations to put a Manage usage link to ChatGPT settings near usage summaries and usage-limit errors. They do not specify a quota-read API.
- [Errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) documents HTTP 429 `subscription_sharing_usage_limit_exceeded`. It explicitly says not to infer that the whole plan is empty or infer a reset time, because an app-specific limit can apply.
- The [organization Usage API](https://platform.openai.com/docs/api-reference/usage) reports historical consumption and costs. This is not remaining ChatGPT subscription allowance. The researcher could not fully extract the endpoint/authentication sections, so this recheck does not establish a new authentication contract for those APIs.

## Repository comparison

- `.pi/extensions/provider-usage/src/index.ts` always lists the Pi slots. The slot client skips the legacy quota request for tokens without a legacy account claim. It can instead read each explicitly linked account using Codex CLI's [account/rateLimits/read](https://developers.openai.com/codex/app-server#6-rate-limits-chatgpt). OpenAI [documents `CODEX_HOME`-scoped file credentials](https://developers.openai.com/codex/auth#credential-storage); an empty isolated home did not inherit the signed-in default CLI account.
- `.pi/extensions/provider-usage/src/quota-client.ts` uses `GET https://chatgpt.com/backend-api/wham/usage` for legacy Codex credentials. The current SIWC docs do not newly authorize that endpoint for token-sharing credentials.
- Prior research lives in `.pi/docs/chatgpt-subscription-usage-research.md`. Its historical authenticated probes were not repeated here. Its broad claim that no endpoint exists anywhere should be read more narrowly: no supported endpoint was identified in reviewed documentation, and the specific legacy probes failed.

## Live checks, 2026-12-26

- Two minimal normal Pi inference requests authenticated by Pi's `/login openai` went to the documented OpenAI Responses endpoint. The first returned HTTP 200. Neither the inspected header names nor the stream event shapes exposed a quota percentage or reset time. The stream reported per-request tokens, and `response.metadata` held moderation metadata. The observed `x-codex-*` response headers were safety-buffering and turn-state headers, not quota windows.
- The installed Codex CLI 0.180.0, using its own ChatGPT sign-in, returned both a 300-minute and a 10,080-minute window through `account/rateLimits/read`. Both had usage percentages and reset timestamps. This check did not start a Codex turn. No credentials were read directly, and no raw responses or account identifiers were saved.
- These results establish what the tested account and route returned, not what every account or future server version will return. Organization API accounting and generic request/token rate-limit headers must not be labeled as ChatGPT plan remaining usage.
