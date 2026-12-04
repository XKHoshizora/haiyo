# One provider, several interface addresses — design (2026-12-04)

Status: design only, for review before any code. Cut from `c8e2270f`.

## 0. The problem, as measured (2026-12-04)

A tester added an aggregator with interface type Anthropic Messages, address `https://<host>/v1`, and picked a GPT model
from the list the page showed (that list came from sibling discovery, `listing-siblings.json` `generic: /v1/models`). Every
call failed: the provider answered 400 `model_not_supported: channel does not support native Anthropic Messages API for model
<gpt>`. The gateway turned that into `provider_unavailable` + status 400 (`gateway.ts` `toModelError`), so the page said
「暂时连不上供应商，或它没有给出可用的回答，请稍后再试。（供应商返回的状态码：400）」 and the chat said
「暂时连不上模型服务，这次没有回复。可以重试。」. Both are wrong: nothing was "temporarily" down.

On that host, with the same key: GPT models work on OpenAI Chat and OpenAI Responses and are refused on Anthropic Messages.
Claude models work on Anthropic Messages and OpenAI Chat and are refused on Responses. Today a provider has ONE `protocol`
(「创建后不可修改」), ONE `base_url` and one key. Using both families means two providers and typing the key twice.

## 1. Data

**New table, migration `082_provider_endpoints.sql`.**

```sql
-- Up Migration
create table provider_endpoints (
  provider_id uuid not null references providers (id) on delete cascade,
  protocol text not null check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini')),
  base_url text not null,
  primary key (provider_id, protocol)
);
insert into provider_endpoints (provider_id, protocol, base_url) select id, protocol, base_url from providers;
alter table providers drop column protocol, drop column base_url;

-- Down Migration
alter table providers add column protocol text, add column base_url text;
update providers p set protocol = e.protocol, base_url = e.base_url
  from (select distinct on (provider_id) provider_id, protocol, base_url from provider_endpoints
        order by provider_id, array_position(array['openai_chat','openai_responses','anthropic','gemini'], protocol)) e
 where e.provider_id = p.id;
alter table providers alter column protocol set not null, alter column base_url set not null,
  add constraint providers_protocol_check check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini'));
drop table provider_endpoints;
```

- Each existing provider gets exactly one address: its old protocol and base URL. Nothing else changes. Its key, models,
  Agents, token ratios (`provider:<id>:<model>`) and gateway upstream ids (`provider:<id>@<baseUrl>`) stay byte-for-byte the
  same, so behaviour is unchanged.
- The Down keeps only the first address in the fixed order and drops the others. Declare this in `migrate.ts`
  `DOWN_REMOVES["082_provider_endpoints"]`.
- A provider has 1–4 addresses, at most one per protocol (the primary key). "At least one" is enforced in `store.ts`, inside
  the same transaction as the edit. No trigger.
- **Fixed order**, used everywhere a list of addresses is shown or walked: `ENDPOINT_ORDER = ["openai_chat",
  "openai_responses", "anthropic", "gemini"]`.
- **One key per provider.** It is still sealed once and bound to `{ownerId, providerId}` (`crypto.ts`, unchanged). Each
  address receives it in its own protocol's header form (`probe.ts` `keyHeaders`; the SDK provider in the gateway). Several
  keys per provider are **out of scope**.
- **Avatar: out of scope.** The page shows the first character of the name in a circle, drawn with CSS only. Nothing is
  stored. An uploaded avatar needs storage and an upload route and gets its own design.
- **「创建后不可修改」 goes away.** On edit, every address can be added, changed or cleared. Clearing the last one is refused.
  The provider's id never changes, so Agents keep pointing at it.

**Per-model learned record.** Each entry of `providers.models` (jsonb) gains one optional field:
`refusedOn?: Protocol[]`. These are the interfaces on which this provider refused this model as "not on this interface"
(§2). The field is distinct, in `ENDPOINT_ORDER`, has at most 4 entries, and is absent when empty. It is learned only, like
`tools`:
- No request body accepts it. `modelInput` stays strict.
- An edit that sends a model's entry keeps the stored `refusedOn` for that name, the same way `tools` is kept today
  (`updateProvider`).

## 2. Which interface a model is called through

**Decision: (b) automatic. No per-model switch.** The order comes from the model's family. A provider's refusal moves the
call once to the next configured address, and that refusal is remembered.

- **(a) Owner picks per model.** Rejected. It adds a switch for a fact the provider itself states at the first call.
- **(c) Automatic plus an override under 高级.** Rejected for now. With (b), every case the override would fix is either
  repaired automatically (a refusal) or fixed by clearing an address. Add (c) only if a measured case shows a model that
  works on two interfaces and badly on the one (b) picks.

**`nativeInterface(name)`**, a pure name rule. Take the name lower-cased, keep only its last `/` part, then:

| name starts with | native interface |
|---|---|
| `claude` | `anthropic` |
| `gpt-` (but not `gpt-oss`), `chatgpt`, `o1`, `o3`, `o4`, `codex` | `openai_responses` |
| `gemini` | `gemini` |
| anything else | `openai_chat` |

The rule uses names, not the catalogue's `lab`. A lab says who trained the model, not which wire the provider serves it on.
Every other open-weight family that relays serve is already in the "anything else" row. `gpt-oss` is open-weight and mostly
served on Chat.

**`routeOrder(name, configured, refusedOn)`**:
1. Start from `[native, ...ENDPOINT_ORDER]`, de-duplicated, and keep only the configured protocols.
2. Remove the protocols in `refusedOn`.
3. If that leaves nothing (every configured interface is remembered as refused), use the list from step 1 as it is. The
   memory is ignored for that call, so a provider that adds support later is found again, at the cost of a few fast 4xx.

The first entry is the model's **`via`**. `via` is used for:
- the first call;
- its reasoning levels (`sendableLevels(via, …)` in `resolve.ts`, `agents/store.ts` `assertModelChoice`, and the web
  picker);
- the label shown beside the model on the provider page.

**What counts as a refusal: new code `model_refused`.** In `gateway.ts` `toModelError`, checked after 401/403
(→ `provider_rejected`, unchanged): an `APICallError` with status 400, 404 or 422 whose body (first `REFUSAL_CHARS`) matches
`NOT_ON_INTERFACE` and does not match `TOO_LONG` or `MEDIA_WORDS`:

```ts
const NOT_ON_INTERFACE = /model_not_supported|model_not_found|unsupported_model|无可用渠道|(?:model|模型).{0,120}?(?:not supported|does not support|unsupported|not available|not found|does not exist|only supported|不支持|不存在|不可用)|(?:not supported|does not support|unsupported|not_found_error|不支持).{0,120}?(?:model|模型)/i;
const MEDIA_WORDS = /image|vision|pdf|audio|video|file|attachment|图片|文件/i; // "this model does not support image input" is not an interface refusal
```

- `model_refused` joins `ProviderCallCode` in `probe.ts`, so it is also in `ModelErrorCode` and `RunErrorCode`
  (`runtime/port.ts`).
- It is not passing: `passingFailure` is unchanged, so it gets no automatic retry. A manual retry is still offered: the owner
  may add an address and press 重试.
- `errands/engine.ts` classes it with `model_gone` as `"model"`.
- Site models can get it too. The web shows them `SITE_MODEL_FAILED`.

**Fallback.** This is a decorator in a new module, `models/routing.ts`:
`routed(gateway: ModelGateway, memory: RouteMemory, log): ModelGateway`. `app.ts` wraps it around
`overrides.models ?? createModelGateway(…)`, so a scripted test gateway goes through it too.

- `ModelCall` gains:
  - `route?: { ownerId: string; providerId: string; model: string; refusedOn: Protocol[]; alternates: Array<{ protocol: Protocol; baseUrl: string; upstreamId: string }> }`
  - `resolveModel` fills `route` for provider models: the call carries `routeOrder[0]` and `alternates` holds the rest, each
    with its own `upstreamId` `provider:<id>@<baseUrl>`.
- Without `route`, or on a call with `steps`, the decorator passes the call through unchanged. A later round's opaque
  `assistant` turn belongs to one protocol, so an answer never changes interface midway.
- Otherwise it tries the call. If the call throws `ModelError` `model_refused` before any `text`, `reasoning`, `tool_call` or
  `finish` event (`replay_lowered` does not count) and the signal is not aborted, the decorator:
  1. calls `memory.refused(route, protocol)` if `protocol` is not already in `route.refusedOn`. This is best effort: a
     failure is logged and never fails the call;
  2. logs `{metric: "interface_refused", protocol}`;
  3. retries with the next alternate.

  When no alternate is left, it throws the last `model_refused`.
- Each alternate is tried at most once per call. The most a call can cost is 4 requests, and all of them except the last are
  fast 4xx answers.
- `finish` gains `via?: Protocol`: the interface that answered.
  - `worker.ts` pins the rest of the answer to it. After the first round's finish, `prepared.call = pinned(prepared.call,
    via)`. `pinned` is exported from `routing.ts`: it sets protocol, baseUrl and upstreamId to that alternate and drops
    `route`.
  - `owner-call.ts` makes one round and needs nothing.
- `RouteMemory.refused` is implemented in `app.ts` as `db.tx((t) => markRefusedOn(t, ownerId, providerId, model, protocol))`.
- **What is remembered:** only refusals, per (provider, model, interface), in `refusedOn`. A success is never written: once
  refusals are skipped, the order itself finds the working interface, and no call writes anything unless it was refused.
- **When it is forgotten.** All of these happen in the same statement as the change, in `store.ts`:
  - when the address of protocol P is changed to another stored URL or cleared, P is removed from every model's `refusedOn`;
  - when the key changes, every `refusedOn` is removed;
  - when a 测试 of that model on P succeeds, P is removed from that model's `refusedOn` (`forgetRefusedOn`);
  - when the model is removed from the list, its entry, and so its record, is gone.

  It is not forgotten by time: the "all refused → ignore memory" rule already gives a way back.
- **Cost if the default is wrong** (a model that works on its native interface badly but without refusing, for example a
  relay's Responses that streams 5xx): such failures are `provider_unavailable` and are not refusals, so there is no fallback.
  The owner fixes it by clearing that address. The error text for those failures is unchanged.

The worked case from §0: Anthropic only + GPT → 1 refusal → `model_refused` with no alternate → the sentence in §4. The owner
adds the OpenAI Chat address. The next call routes `openai_chat` first, because `anthropic` is in `refusedOn`. Not one call is
refused again.

## 3. Listing models with several addresses

`POST /api/providers/:id/models/list`:
- Each configured address is asked in parallel. Each uses today's per-address logic: own `/models`, then siblings, then
  `catalogueModels(baseUrl)`, each within its own `PROBE_DEADLINE_MS`.
- Two addresses with the same `baseUrl` and the same header form (`openai_chat` and `openai_responses`) are asked once.
- The answers are merged as a union, de-duplicated by name, in first-seen order, walking addresses in `ENDPOINT_ORDER`. The
  result is capped at `MAX_LISTED_MODELS`.
- Each listed row gains `via: Protocol`, which is `routeOrder(name, configured, [])[0]`: the address it will be tried on
  first.
- `source` is `"upstream"` if any address listed upstream, else `"sibling"` if any listed by sibling, else `"catalogue"`.
- New optional `unlisted: Protocol[]`: addresses that gave no list. The dialog shows one muted line for them.
- The call fails only when every address failed. It then answers the failure of the first failed address in `ENDPOINT_ORDER`,
  with its `detail`.

`POST …/models/refresh` uses the same union, without discovery (as today), and merges the names.

## 4. What the owner reads

The web is Chinese only today. There is no other language to add.

| where | code / key | sentence |
|---|---|---|
| chat, reply failed (`RUN_FAILED.model_refused`) | `model_refused` | 供应商说，这个模型不能通过已填写的接口地址调用，这次没有回复。请到“模型供应商”里为它补上另一种接口地址，或给 Agent 换一个模型。 |
| provider page, 测试 on one address (`PROVIDER_CHAT.model_refused`, `{接口}` = `protocolLabel(protocol)` of the answer) | `model_refused` | 供应商不支持通过 {接口} 接口调用 {模型}。如果供应商还提供别的接口，把那个地址填上，系统会自动改用它；否则请换一个模型。 + today's （供应商返回的状态码：N） |
| persona draft / memory calls (`AGENT.draft.model_refused`) | `model_refused` | 供应商说，所选模型不能通过已填写的接口地址调用。请在“模型供应商”里补上另一种接口地址，或换一个模型。 |
| site model | `model_refused` added to `SITE_MODEL_CODES` | (unchanged) 站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。 |
| provider page, model row (info, from `refusedOn`/`via`) | — | {被拒接口} 不支持这个模型，已改用 {via 接口}。 / 已填写的接口都不支持这个模型。 |
| 同步模型 dialog, `unlisted` | — | {接口} 地址没有给出模型列表。 |

None of these says 稍后再试. `provider_unavailable` keeps its current sentences, and a 400 that does not match `NOT_ON_INTERFACE`
still reads as today.

## 5. Wire shapes

- **View** (`providerView`): `{ id, name, keyLast4, endpoints: Array<{ protocol, baseUrl }> /* ENDPOINT_ORDER, 1–4 */, models: Array<modelView & { via: Protocol; refusedOn?: Protocol[] }> }`.
  `protocol` and `baseUrl` leave the view. `via` and `refusedOn` are read-only.
- **`POST /api/providers`** takes exactly one of two strict shapes:
  - `{ name, apiKey, models?, endpoints: Array<{ protocol, baseUrl: string }> }`, with 1–4 distinct protocols;
  - the shorthand `{ name, apiKey, models?, protocol, baseUrl }`, meaning one address. Kept so every existing test and script
    still describes a one-address provider.

  Each `baseUrl` goes through `providerBaseUrl(protocol, typed)`.
- **`PATCH /api/providers/:id`**: `{ name?, apiKey?, models?, endpoints?: Array<{ protocol, baseUrl: string | null }>, baseUrl? }`.
  - `endpoints` names only the addresses that change: a string sets the address, `null` clears it.
  - `baseUrl` is the shorthand for a provider with exactly one address. It is 400 `invalid_request` otherwise, and together
    with `endpoints`.
  - Clearing the last address is 400 `invalid_request`.
- **`POST /api/providers/:id/test`**: body `{ model?, protocol? }`.
  - `protocol` must be configured (else 400 `invalid_request`). When absent it is the model's `via`, or without a model the
    first configured address.
  - The test never falls back.
  - Both answers gain `protocol`. `callFailure.error` gains `model_refused`.
  - A chat test that succeeds forgets `refusedOn[protocol]` for that model. One that is refused records it.

## 6. The page (create and edit)

```
← 返回                     模型供应商 / 添加供应商 · 编辑 <名称>
(名)  名称 [我的中转站           ]
      密钥 [••••••••••          ]  编辑时：留空则保持 …abcd
接口地址 — 填上供应商提供的接口，至少一个。同一个地址可以填在多种接口上。
  OpenAI Chat Completions  [https://host/v1        ] [测试] ✓ 320 毫秒
                           实际请求地址：https://host/v1/chat/completions
  OpenAI Responses         未设置  [填写]
  Anthropic Messages       [https://host/v1        ] [测试] ✗ 供应商不支持通过 …
  Gemini API               未设置  [填写]
  地址末尾加 # 表示原样使用，不自动补全版本号。
模型
  gpt-6-sol           接口：OpenAI Chat        ▸
  claude-sonnet-5-5   接口：Anthropic Messages ▸
     Anthropic Messages 不支持这个模型，已改用 OpenAI Chat。   (only when refusedOn)
  [模型名称      ] [添加模型] [同步模型]
ⓘ 隐私说明（不变）
[取消] [保存 / 保存并选择模型]
```

- [填写] opens an input in place. A filled address has a small 清除 button, disabled on the last one.
- 测试 works on the saved address and key, and is disabled while unsaved (today's rule, per row). It says hi to the first
  saved model whose `via` is this protocol. If no saved model has that `via`, it fetches the model list.
- On create the 测试 buttons appear after 保存并选择模型, as today.
- The key line 「接口地址换了域名，需要重新填写密钥。」 shows when an edited address's origin is not among the saved
  addresses' origins.
- The model picker is unchanged except that levels use `m.via` instead of `p.protocol`.
- The provider list row shows the names of its filled interfaces instead of one protocol and address.

## 7. Security: the same rules for every address

| rule | enforced in |
|---|---|
| https, no credentials, plain host, sane port, version appended | `providers/base-url.ts` `providerBaseUrl`, run on every `endpoints[].baseUrl` and the shorthand in `routes.ts` (create and edit); the web preview `Providers.jsx` `storedBaseUrl` per row (shared case table) |
| connect-time address checks (private ranges, DNS rebinding, redirects, size, timeouts) | `providers/guard.ts` `guardedFetch`. Every probe, sibling and gateway request still goes through it. An address is only a `baseUrl` handed down, so nothing new reaches the network another way |
| siblings stay on the address's own origin | `listing-siblings.ts` `siblingListingUrls`, per address |
| the key is never sent to an origin its owner did not save it with | `store.ts` `updateProvider`: an address set by an edit whose origin is not among the origins of the addresses stored **before** the edit needs `apiKey` in the same edit (400 `invalid_request`). Clearing needs nothing. On create, all addresses come with the key |
| fallback only to addresses the owner filled | `routing.ts`: `alternates` come only from `provider_endpoints` rows |
| key sealed, bound to owner and provider, read only by `loadProviderForCall` | `crypto.ts`, `store.ts`, unchanged (one key, not per address) |
| upstream words shown to the owner only, never a key piece, never logged | `upstream-detail.ts`, `ProviderCallError` private `detail`, unchanged. `model_refused` keeps no body text |
| the refusal memory is the owner's own row | `markRefusedOn` / `forgetRefusedOn` under `where id = $1 and owner_id = $2 … for no key update`, as `markTools` |

## 8. Tasks

The order is T1–T3 in parallel → T4, T5 in parallel → T7. T6 can start as soon as this document is accepted, against the wire
in §5 with a mocked API, and lands after T5. "Mid" means bounded enough for a mid-tier worker.

| # | owns (files) | does | tests it must add (file › case) | after | mid |
|---|---|---|---|---|---|
| T1 | `migrations/082_provider_endpoints.sql`, `src/migrate.ts` (`DOWN_REMOVES`), `src/providers/store.ts`, `tests/migration-081.test.ts` (drop its "is the last migration" assertion) | the table; `ProviderRow.endpoints`; create and edit of endpoints, ≥1 rule, key-origin rule across addresses; `refusedOn` in `storedModel` and kept on edit; `markRefusedOn`, `forgetRefusedOn`; the forget rules; `loadProviderForCall` / `lockProviderModels` return `endpoints` | `migration-082.test.ts` › copies each provider's protocol and address as its one endpoint; Down keeps the first in ENDPOINT_ORDER; is declared in DOWN_REMOVES. `provider-endpoints-store.test.ts` › at most one address per protocol; clearing the last is refused; a new origin needs the key, a cleared one does not; changing P's address forgets P in every refusedOn; a new key forgets all; markRefusedOn writes once under two concurrent callers; an edit keeps stored refusedOn | — | no |
| T2 | `src/models/routing.ts` (pure part: `ENDPOINT_ORDER`, `nativeInterface`, `routeOrder`, `pinned`) | §2 rules | `provider-route-order.test.ts` › the name table (claude, gpt-, gpt-oss, chatgpt, o3, codex, gemini, `openai/gpt-6`, unknown); configured filter; refused skipped; all refused → memory ignored; single address | — | yes |
| T3 | `src/models/gateway.ts` (`NOT_ON_INTERFACE`, `MEDIA_WORDS`, `toModelError`, `MESSAGES`), `src/providers/probe.ts` (`ProviderCallCode`) | the `model_refused` code | `gateway-interface-refusal.test.ts` › the measured body verbatim → model_refused; OpenAI "only supported in v1/responses" 404 → model_refused; 无可用渠道 → model_refused; 401/403 stay provider_rejected; context too long, "does not support image input", a plain 404 HTML page, a 500 → not model_refused; passingFailure(model_refused) is false | — | yes |
| T4 | `src/models/routing.ts` (`routed`, `RouteMemory`), `src/models/resolve.ts`, `src/app.ts` (wrap), `src/agents/store.ts` (`assertModelChoice` via), `src/agents/runtime/worker.ts` (pin), `src/agents/runtime/port.ts` (`RunErrorCode`), `src/errands/engine.ts` | the fallback and memory | `models-routed.test.ts` › refused before any event → next alternate, one memory write; refused after text → thrown, no fallback; steps present → no fallback; aborted → no fallback; all refused → last model_refused; finish carries via. `models-resolve.test.ts` › via and levels follow refusedOn. `agents-interface-fallback.test.ts` (stub provider) › Anthropic address refuses a GPT model with the measured body, the Chat address answers: the reply is posted, refusedOn = [anthropic], the next reply makes one request; only Anthropic configured → run failed `model_refused`, not retried automatically; a tool round stays on the interface that answered | T1–T3 | no |
| T5 | `src/providers/routes.ts` | §5 wire, §3 union, the test per address | `provider-endpoints-routes.test.ts` › create with endpoints and with the shorthand; PATCH set/clear/shorthand rules; view has endpoints, via, refusedOn and no protocol/baseUrl; test(protocol) hits only that address; a refused chat test answers model_refused + protocol and records it; a passed one forgets it; models/list unions two addresses, de-duplicates, marks via, reports unlisted, asks a shared OpenAI-form address once. Existing `providers.test.ts`, `provider-ux.test.ts`, `provider-secrets.test.ts`, `provider-siblings.test.ts` pass, with only the view's `protocol`/`baseUrl` reads moved to `endpoints[0]` | T1, T2, T3 | no |
| T6 | `app/web/src/pages/Providers.jsx`, `pages/ModelPicker.jsx`, `data/errorTexts.js`, `data/actions.js`, `api/routes.js`, `data/model.js` (where it reads `protocol`), `app/web/e2e/providers.spec.mjs` | §6 page, §4 sentences | `providers.test.jsx` › four rows, unset ones show 未设置; clear disabled on the last; key line on a new origin; per-row 测试 sends protocol and picks a model by via; model row shows 接口 and the refused line. `errortexts.test.js` › each §4 sentence, none contains 稍后. `model-picker.test.jsx` › levels from via. e2e `providers.spec.mjs` › add a provider with two addresses, edit to clear one | §5 frozen; lands after T5 | yes |
| T7 | `app/service/README.md` ("Model providers", "Calling a model") | the rules of §1–§3, §7 | — | T4, T5 | yes |

## 9. Not verified without the network

- **How the other client chooses** when two filled interfaces could both serve a model is **not known**. Nothing here copies
  it. The rule in §2 is our own decision.
- The aggregator's exact refusal wording beyond the one measured body. Not checked: other relays (new-api forks, one-api,
  OpenRouter-likes), 503 "no channel" answers (left out of `model_refused` on purpose), and 403 "this key may not use this
  model" answers (stay `provider_rejected`). The `NOT_ON_INTERFACE` table is meant to grow from logged `interface_refused`
  metrics and owner reports, one fixture per case.
- Whether that host's Anthropic-form and Gemini-form model listings exist and agree with its OpenAI-form one. §3 does not
  depend on it.
- Whether GPT models behave as well on that host's Responses as on its Chat. If they don't, the cost is the one described in
  §2, and the owner fixes it by clearing the Responses address.
- Whether the same `https://<host>/v1` address serves every interface on hosts other than the measured one.
