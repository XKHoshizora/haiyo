# One provider, several interfaces — design (2026-12-04, revision 3)

Status: design only. No code is written from it until review passes. Cut from `c8e2270f`.
**Status, 2026-12-19:** built and shipped (see `app/service/migrations/085_provider_endpoints.sql`).

Binding inputs:
- `.superpowers/sdd/2026-11-22-polish/provproto-research-cherry.md`
- `.superpowers/sdd/2026-11-22-polish/provproto-attack-codex.md`, answered point by point in §16
- the controller's rulings on revision 2

## 0. Problem (measured 2026-12-04)

An aggregator was added as Anthropic Messages at `https://<host>/v1`. The tester picked a GPT model from a sibling-discovered
list. Every call failed with 400 `model_not_supported: channel does not support native Anthropic Messages API for model
<gpt>`, and the owner was told 「暂时连不上…请稍后再试」.

On that host:
- GPT models work on Chat and Responses, and are refused on Anthropic.
- Claude models work on Anthropic and Chat, and are refused on Responses.
- Its `/v1/models` has `owned_by` and no `supported_endpoint_types`.

Today a provider has one protocol (「创建后不可修改」), one address and one key.

## 1. Deploy rule and migration

**Deploy rule.** The single instance and its workers are stopped before the migration runs, and started on the new code
after it. This is the rule migration 082 on the other branch set. No old binary ever reads the new schema, so the migration
keeps no compatibility shapes.

**`0NN_provider_endpoints.sql`.** The number is assigned at merge.

Up:
- `create table provider_endpoints (provider_id uuid not null references providers (id) on delete cascade, protocol text not null check (protocol in ('openai_chat','openai_responses','anthropic','gemini')), base_url text /* null: derived from the main address */, primary key (provider_id, protocol))`.
- `providers` gains:
  - `base_as_typed boolean not null default false`;
  - `key_origins text[] not null default '{}'`;
  - `listing jsonb` (§5);
  - `listing_rev integer not null default 0`.
- **Each old row keeps exactly its interface and URL, without a stored override.** One `provider_endpoints` row
  `(id, protocol, null)` per provider, and the main address is chosen so that `derivedBaseUrl` (§2) reproduces the old URL
  byte for byte:
  - old URL ends in its protocol's default version (`/v1`; `/v1beta` for Gemini) **and the URL without it names no
    version** → main address = the URL without it (exactly those characters taken off: `…/team//v1` → `…/team/`),
    `base_as_typed = false`;
  - else, some path segment names a version (`/api/paas/v4`) → main address = the URL, `base_as_typed = false`. This
    includes an old URL that ends in its version and names one before it (`…/v1/openai/v1`): stripped, it would derive
    `…/v1/openai`, not its old URL;
  - else (it was typed with `#`) → main address = the URL, `base_as_typed = true`.

  The rule that wins: every existing provider's effective request URL is reproduced byte for byte. A final statement
  checks that every row reproduces its old URL, and raises otherwise. `interfaces.ts` `legacyMainAddress` is this rule;
  the SQL mirrors it.
- `key_origins = array[<origin of the old URL>]`.
- Every model entry gets `interface: <old protocol>` and `interfaceBy: "migration"`. A legacy `tools` value moves to
  `learned.<old protocol>.tools`; it was observed or set on that interface only.
- Token ratios are rewritten from `provider:<id>:<model>` to `provider:<id>:<old protocol>:<model>` (§8).
- Then `alter table providers drop column protocol`.

Down (exact):
1. It **refuses** with `raise exception` unless the session has `app.provider_endpoints_force = 'on'` (set it with
   `PGOPTIONS='-c app.provider_endpoints_force=on'`) when any of these exist:
   - a provider with more than one interface;
   - a stored override that differs from what would be derived;
   - a model with `interfaceBy: "owner"`, `sources` or `learned` on any interface but the provider's first.
2. It re-adds `protocol`, the first interface in `ENDPOINT_ORDER`, and sets `base_url` to that interface's **effective URL
   as it is at Down time**:
   - its override, else the main address when `base_as_typed`;
   - else the main address if a path segment names a version;
   - else the main address + `/v1` (`/v1beta` for Gemini).

   This is the same function as §2, written in SQL. `#` is reproduced, because the old schema stored an as-typed URL
   without its `#`.
3. It moves `learned.<first>.tools` back to `tools`, strips `interface`, `interfaceBy`, `sources` and `learned` from every
   model entry (the old strict parser would drop entries carrying them), rewrites ratio keys back, and drops the new columns
   and table.

**What Down cannot restore:**
- the other interfaces;
- per-model choices made after the migration;
- declarations;
- what was learned on other interfaces.

Declared in `migrate.ts` `DOWN_REMOVES`.

## 2. Addresses and the key

- **Main address.** It is typed once and goes through `normaliseBaseUrl`.
  - Typed with a trailing `#`: stored without the `#`, with `base_as_typed = true`.
  - Otherwise: one trailing `/v1` or `/v1beta` is removed.
- **Derived address**, `derivedBaseUrl(main, asTyped, protocol)`:
  - with `asTyped`: the main address as it is;
  - otherwise: the main address if any path segment names a version, else main + `/v1` (Gemini `/v1beta`).
- **Override:** optional, per interface. It is stored through today's `providerBaseUrl(protocol, typed)`. Effective address
  = override ?? derived.
- **Interfaces a provider has:** the rows in `provider_endpoints`, 1–4. They are ticked by the owner, and filling an override
  ticks its row.
- **Key origins.** `key_origins` is the set of origins the saved key was entered for.
  - An edit **with** `apiKey` sets `key_origins` to the main address's origin plus every effective origin after the edit.
  - An edit **without** `apiKey`, after which the main origin or any effective origin is not in `key_origins`, is 400
    `key_required`.
  - Every request that carries the saved key (reply, test, listing, siblings, detection) first passes
    `keyMaySend(url, key_origins)` on its final URL. A refusal is `address_not_allowed` and nothing is sent. Then it goes
    through the existing DNS-pinned, redirect-refusing `guardedFetch`.

## 3. Which interface a model is called through

`modelRoute(model, provider)` is a pure function in `providers/interfaces.ts`. It returns
`{ via, basis: "owner" | "declared" | "family" | "default" }` or `{ unavailable: "interface_off" | "address_changed", declared: Protocol[] }`.
The first rule that applies wins:

1. **Owner's choice:** `interface` with `interfaceBy: "owner"`, when the provider has it. A migration pin
   (`interfaceBy: "migration"`) counts only while it is the provider's only interface. Once another is enabled, the model
   is 自动, which repairs the measured GPT-on-Anthropic case as soon as Chat is enabled.
2. **Declared.** The usable declarations are the union of `source.declared` over the model's `sources` (§5), keeping a
   protocol P only when P's effective address is the address that listed the model:
   - `kind: "list"`: the same address;
   - `kind: "sibling"`: the same origin.

   Catalogue sources declare nothing.
   - If the model has **any** declaration and some declared P is enabled on a matching address, `via` = the first such P in
     its family preference:

     | family | preference |
     |---|---|
     | anthropic | `anthropic`, `openai_chat`, `openai_responses`, `gemini` (native: thinking signatures across tool rounds, PDFs) |
     | google | `gemini`, `openai_chat`, `openai_responses`, `anthropic` (native thinking levels and files) |
     | openai and others | `openai_chat`, `openai_responses`, `anthropic`, `gemini` (what relays implement most completely, and what the measured host serves GPT on; Responses-only models declare only it and get it) |

   - If the model has declarations but none is enabled → **unavailable** `interface_off`.
   - If none is on an address that listed it (the address changed since the sync) → **unavailable** `address_changed`.
3. **Family**, only for a model that declares nothing: anthropic → `anthropic`, google → `gemini`, other → `openai_chat`,
   when the provider has it.
4. **Default:** `openai_chat` if the provider has it, else the first interface in `ENDPOINT_ORDER`.

**Unavailable is unavailable everywhere:**
- `modelsUsable` is false, so the Agent shows 模型不可用 and a reply fails `model_gone` with no call;
- `resolveModel` returns null;
- the picker shows the model disabled with its reason (§9).

**Mapping `supported_endpoint_types`:** `openai` → `openai_chat`, `openai-response` → `openai_responses`, `anthropic` →
`anthropic`, `gemini` → `gemini`. Other values are ignored, and an empty result counts as no declaration.

**`familyOf(ownedBy, name)`:**
1. `owned_by` `anthropic` / `claude` → anthropic; `google` / `gemini` / `vertex` / `vertex-ai` → google; any other non-empty
   value → other. `custom`, `system`, `organization-owner`, `user` and `""` count as absent.
2. Else the catalogue (`modelHints(name).family`, from the entry's `lab`, using the same lookup modelHints already uses).
3. Else unknown, which means rule 4.

**`via` is used for:**
- the call's protocol and effective address, with upstream id `provider:<id>:<via>@<address>`;
- the levels (`sendableLevels(via, …)` in `resolve.ts`, `assertModelChoice`, the web picker);
- everything learned (§8).

## 4. Detection

There are two routes:
- `POST /api/providers/detect` `{ baseUrl, apiKey, overrides? }` runs before saving, with the typed key, to the typed
  origins only;
- `POST /api/providers/:id/detect` runs on edit, with the saved key, under `keyMaySend`.

Both charge `callLimit` before any request, run under one `AbortSignal.timeout(20_000)` that is passed into listing and
sibling discovery, and store nothing.

1. **List** at the derived `openai_chat` address, with discovery (§5's reader).
2. **Pick a probe model per interface P** from that list: a model declaring P, else one whose family's native interface is P
   (Chat and Responses: an openai or other family), preferring one whose hints say it does not reason.
   - If there is no candidate, P gets no request and is shown `not_detected`.
   - The Gemini model id is URL-encoded as one path segment.
3. **One non-streaming request per P** to its effective address:

   | P | request | the only answer that counts as **present** |
   |---|---|---|
   | `openai_chat` | `POST /chat/completions` `{"model":M,"messages":[{"role":"user","content":"hi"}],"max_tokens":1}` | 200, JSON with a `choices` array |
   | `openai_responses` | `POST /responses` `{"model":M,"input":"hi","max_output_tokens":16,"store":false}` | 200, JSON `object: "response"` |
   | `anthropic` | `POST /messages` `{"model":M,"max_tokens":1,"messages":[{"role":"user","content":"hi"}]}` | 200, JSON `type: "message"` |
   | `gemini` | `POST /models/{M}:generateContent` `{"contents":[{"parts":[{"text":"hi"}]}],"generationConfig":{"maxOutputTokens":1}}` | 200, JSON with a `candidates` array |

   Every other answer is one of:
   - `key_refused` (401, 403);
   - `blocked` (guard or `keyMaySend` refusal);
   - `not_detected` (anything else, the measured 400 included).

   Only `present` ticks automatically. The others are shown so the owner can tick by hand.

**Cost:** at most 4 requests, about 10 input tokens each, and at most 1 + 16 + 1 + 1 output tokens, on the owner's key and
billed by their provider. Our points are not charged. It runs once when the create form saves, and again only on 重新检测.

## 5. Listing, sync and declarations

- **Reading lists:** each distinct effective address among the provider's interfaces, in its own form. Chat and Responses on
  one address are read once. Discovery (siblings, then the catalogue) applies to the OpenAI-form listing only.
- **Entries:** `{ name, sources: Array<{ address, kind: "list" | "sibling" | "catalogue", declared?: Protocol[], ownedBy?: string }> }`.
  The raw `id`, `owned_by` and each `supported_endpoint_types` value pass `holdsKeyPiece` **before** they are normalised. A
  value that fails is dropped (for `id`, the entry).
- **`POST /models/list`:**
  - answers the union, by name, in `ENDPOINT_ORDER` walk order, each row with `via` or `unavailable`;
  - answers `unlisted: Protocol[]` (addresses that gave no list) and `listingRev`;
  - **stores** that snapshot in `providers.listing` and increments `listing_rev`.
- **Applying a sync (the dialog's 完成):** `PATCH { models, listingRev }`.
  - The client sends only names and owner fields. `sources` are never accepted from a client.
  - The server sets `sources` from the stored snapshot on **every** model whose name is in it, saved or new. Sources from an
    address that gave no list this time are **kept**.
  - Only the rows the owner selected are added.
  - A `listingRev` that is not the stored one is 409 `listing_stale` and nothing is written.
- **`/models/refresh`** (API only; the web does not use it) does list and apply in one transaction under the row lock. It adds
  every chat name, as documented today.

## 6. Destination changes are shown before they happen

An Agent stores a provider id and a model name. Any save that would change where a live Agent's next turn is sent — its
`via`, its effective origin, or a change between usable and unavailable — is first answered 409 `route_change` with
`{ changes: Array<{ model, agents: Array<{ id, name }>, from: { protocol, origin } | null, to: { protocol, origin } | null }> }`.
Nothing is written.

The web asks the one plain question in §9 and resends with `confirm: true`. This applies to PATCH (addresses, ticks, sync,
高级) and to `/models/refresh`.

## 7. Errors: classification and no retry of a permanent refusal

**`interfaceRefusal(err, model)`** in `gateway.ts`:
1. **Structured first**, on any 4xx except 401, 403, 408 and 429:
   - `error.code` or `code` in `model_not_supported`, `model_not_found`, `unsupported_model`, `model_not_available` → yes;
   - Anthropic `error.type: "not_found_error"` with a message starting `model:` → yes;
   - any other structured code → no.
2. **Text only when the body has no code:** status 400, 404 or 422, and the message with the requested model id removed:
   - matches `NOT_ON_INTERFACE`
     `/model_not_supported|model_not_found|unsupported_model|无可用渠道|(?:model|模型).{0,120}?(?:not supported|does not support|unsupported|not available|not found|does not exist|only supported|不支持|不存在|不可用)|(?:not supported|does not support|unsupported|不支持).{0,120}?(?:model|模型)/i`;
   - and matches neither `TOO_LONG` nor `MEDIA_WORDS` `/image|vision|pdf|audio|video|file|attachment|图片|文件/i`.
3. Yes → `ModelError("model_refused", status)`. The code is added to `ModelErrorCode` (`gateway.ts`) and `RunErrorCode`
   (`runtime/port.ts`), not to `ProviderCallCode`.

A permanent refusal is never retried and never says 稍后. What retries today and what changes:

| place | today | change |
|---|---|---|
| `gateway.ts` `streamCall`: replay lowering (`rejected`) and the field drop (`refuses`) on 400/422 | retried before classification | `interfaceRefusal` is checked first in that `catch`, and a refusal is thrown at once |
| `runtime/worker.ts` later round 400/422 → plain retry (`round.status === 400 \|\| 422`) | by status alone | also requires `round.failure === "provider_unavailable"` |
| `runs.ts` `transientFailure` → `scheduleAutoRetry` | by `passingFailure` | unchanged (`model_refused` is not passing), with a test |
| `agents/summary/job.ts` `outcomeOf` | 404/405 → `no_model` | `model_refused` → `no_model` |
| `errands/engine.ts` | `model_gone`, `context_too_small` → `"model"` | `model_refused` too |
| `metering/owner-call.ts` (drafts, memory) | no retry | unchanged |

The site path is covered by the same functions. Its sentence is in §9.

## 8. What is learned or cached is per interface

| state | key today | key now |
|---|---|---|
| tools learned (`markToolsOff` / `markToolsOn`, `store.ts`) | provider + model (`tools`) | `learned[<via>].tools`. The owner's own `tools` (set in the form) stays a per-model setting and wins. Effective: owner's `tools`, else `learned[via].tools`, else offered |
| token ratios (`metering/tokens.ts` `ratioKey`) | `provider:<id>:<model>` | `provider:<id>:<via>:<model>` (`forgetProviderRatios`'s prefix is unchanged) |
| gateway's in-process refusals (`Refusals`, by `upstreamId`) | `provider:<id>@<address>` | `provider:<id>:<via>@<address>` |
| vision, PDF, thinking levels, context | the owner's per-model settings, prefilled from the catalogue; not learned, so not keyed | unchanged. The levels offered are already limited by interface (`sendableLevels(via)`) |
| prices | provider models have none, and a listing's `pricing` is ignored | unchanged; never stored or shown |

## 9. What the owner reads (Chinese only; the web has no other language)

| where | sentence |
|---|---|
| chat, `model_refused`, provider model | 供应商说这个模型不能通过现在的接口使用，这次没有回复。请到“模型供应商”里这个模型的“高级”中换一个接口，或给 Agent 换一个模型。 |
| chat, `model_refused`, site model (`SITE_MODEL_REFUSED`; `SITE_MODEL_FAILED` keeps the passing codes) | 站点的这个模型现在不能使用，这次没有回复。请换一个模型；如果一直这样，请联系站点管理员。 |
| provider page, 测试 refused (`{接口}` = the answer's `protocol`; `{其他}` = the provider's other interfaces) | 供应商不支持通过 {接口} 调用这个模型。可以在这个模型的“高级”里改用 {其他}。 / with no other: 供应商不支持通过 {接口} 调用这个模型。如果供应商还提供别的接口，在“各接口地址”里勾选它。 Then （供应商返回的状态码：N）. |
| draft, memory | 供应商说所选模型不能通过现在的接口使用。请到“模型供应商”里这个模型的“高级”中换一个接口，或换一个模型。 |
| unavailable `interface_off` (picker, page, the Agent's 模型 row) | 供应商说明这个模型要通过 {声明的接口} 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。 |
| unavailable `address_changed` | 接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。 |
| `route_change` confirmation | 保存后，下面的 Agent 之后的对话会发到新的接口或地址：{Agent}（{模型}）：{旧接口 · 旧域名} → {新接口 · 新域名}。确定保存吗？ [保存] [取消] |
| `key_required` | 接口地址换了域名，需要重新填写密钥。 |
| detection words | 已检测到 · 未检测到 · 密钥被拒绝 · 地址被阻止 |
| `unlisted` | {接口} 没有给出模型列表。 |

## 10. Wire

- **View:** `{ id, name, keyLast4, baseUrl /* main as shownMainAddress shows it: trailing "#" when as typed, and only then; a main address rootUrl would change (ending in "/", "/v1" or "/v1beta") gets "/v1" after it, so an unchanged save stores it again exactly */, endpoints: Array<{ protocol, baseUrl /* effective */, override: boolean }>, models: Array<modelView & { interface?: Protocol, interfaceBy?: "owner" | "migration", declared?: Protocol[] /* usable declarations */, via?: Protocol, basis?, unavailable?: "interface_off" | "address_changed" }> }`.
  - `protocol` goes from the view.
  - `sources` and `learned` are not shown.
  - The view's `tools` is the owner's setting only. `learnedTools` is a read-only mark for `via`, beside `reportedTools`.
- **`POST /api/providers`:** `{ name, apiKey, baseUrl, interfaces: Protocol[] /* 1–4 */, overrides?: Array<{ protocol, baseUrl }>, models? }`.
  The shorthand `{ name, apiKey, protocol, baseUrl, models? }` means `interfaces: [protocol]`, with the main address chosen as
  in the migration.
- **`PATCH /api/providers/:id`:** `{ name?, apiKey?, baseUrl?, interfaces?, overrides?: Array<{ protocol, baseUrl: string | null }>, models?, listingRev?, confirm? }`.
  - `models[]` accepts today's fields plus `interface: Protocol | null` (`null` = 自动; a set value is stored with
    `interfaceBy: "owner"`).
  - Errors: 400 `invalid_request` for an empty set or an override outside the set; 400 `key_required`; 409 `listing_stale`;
    409 `route_change`.
- **`POST …/test`:** `{ model?, protocol? }`. Both answers carry `protocol`. `callFailure.error` gains `model_refused`.
- **Detection:** both routes answer
  `{ detected: Array<{ protocol, result: "present" | "not_detected" | "key_refused" | "blocked", upstreamStatus?: string }> }`.

## 11. Page

```
← 返回                           模型供应商 / 添加供应商 · 编辑 <名称>
(名) 名称 [我的中转站                    ]
     地址 [https://host/v1              ]   https:// 开头；末尾加 # 表示原样使用
     密钥 [••••••••••                   ]   编辑时：留空保持 …abcd
     [检测接口]  OpenAI Chat 已检测到 · Responses 已检测到 · Anthropic 已检测到 · Gemini 未检测到
▸ 各接口地址  OpenAI Chat、OpenAI Responses、Anthropic Messages   (collapsed summary)
   [✓] OpenAI Chat Completions  跟随主地址  …/v1/chat/completions   [填写] [测试]
   [✓] OpenAI Responses         跟随主地址                         [填写] [测试]
   [✓] Anthropic Messages       [https://other/v1          ] [清除] [测试]
   [ ] Gemini API               跟随主地址   未检测到，可手动勾选    [填写]
模型
   gpt-6-sol           OpenAI Chat（供应商声明）            ▸
   claude-sonnet-5-5   Anthropic Messages（模型家族）       ▸
      ▾ 高级 … 接口 [自动 ▾ | OpenAI Chat | OpenAI Responses | Anthropic Messages]
   o9-pro   不可用：供应商说明它要通过 OpenAI Responses 使用…（unavailable, with its sentence）
   [模型名称      ] [添加模型] [同步模型]
ⓘ 隐私说明（不变）
[取消] [保存 / 保存并选择模型]
```

- **Create:** typing the address and key and pressing 检测接口 (or saving without having pressed it) runs the pre-save
  detection. Its `present` results pre-tick the rows. Save sends the ticks.
- **Ticks:** the last tick is disabled.
- **测试** is per row, on saved values, and says hi to the first saved model whose `via` is that row. If there is none, it
  fetches the model list.
- **Model picker:** unchanged except levels by `via`, and unavailable models shown disabled with their sentence.

## 12. Security

| rule | where |
|---|---|
| https, no credentials, plain host, sane port; version rule; `#` | `base-url.ts` (`providerBaseUrl`, new `rootUrl`); `interfaces.ts` `derivedBaseUrl`; on every typed address in `routes.ts`. The web preview mirrors them over a shared case table |
| the saved key goes only to origins it was entered for, checked on the final URL of every request | `interfaces.ts` `keyMaySend`, called in `resolve.ts` (replies), `routes.ts` (test, list, detect) and `probe.ts` (each sibling URL). `store.ts` keeps `key_origins` and answers `key_required` |
| DNS-pinned, private-range-refusing, redirect-refusing, bounded fetch | `guard.ts` `guardedFetch`, unchanged; every request still goes through it |
| siblings stay on their listing's origin | `listing-siblings.ts`, unchanged |
| key sealed, bound to owner and provider, opened only by `loadProviderForCall` | `crypto.ts`, `store.ts`, unchanged |
| no key piece in anything stored or shown from a listing | `holdsKeyPiece` on raw `id`, `owned_by` and endpoint types (`probe.ts`) |
| upstream words to the owner only | `upstream-detail.ts`, unchanged. `model_refused` keeps no body |

## 13. What a gateway operator can do

List each model's interfaces in `GET /v1/models`, as New API / One API do. For example: `{"id":"claude-sonnet-5-5","owned_by":"anthropic","supported_endpoint_types":["anthropic","openai"]}`.
Every client that honours the field, ours included, then calls each model on an interface it is really served on. `owned_by`
naming the maker, not `custom`, is the next best thing.

## 14. Tasks

**Order:** T0 → T1, T2, T3 in parallel → T4 (after T1 and T2) and T5 (after T1 and T3) in parallel → T7. T6a can start after
T0. T6b starts after T6a and lands after T5.

Every file has exactly one owner.

| # | owns | does | tests (file › cases) | model |
|---|---|---|---|---|
| T0 | `src/providers/interfaces.ts` (new: `Protocol` set types, `ENDPOINT_ORDER`, `ModelSource`, `ListedEntry`, `ModelRoute`, `rootUrl`, `derivedBaseUrl`, `effectiveBaseUrl`, `mapEndpointTypes`, `familyOf`, `modelRoute`, `keyMaySend`), `src/providers/hints.ts` (`family`) | the shared types and pure rules of §2 and §3 | `provider-interfaces.test.ts` › main and derived address cases, including `/api/paas/v4` and `#`; the migration's reproduction rule on a table of old URLs; mapping; `familyOf`; every `modelRoute` rule, including a migration pin that is ignored once a second interface exists, `interface_off`, `address_changed`, sibling vs list source matching, and catalogue sources declaring nothing; `keyMaySend`. `provider-hints.test.ts` › family | mid-tier ok |
| T1 | `migrations/0NN_provider_endpoints.sql`, `src/migrate.ts`, `src/providers/store.ts`, `src/metering/tokens.ts`, `tests/migration-081.test.ts` (its "last migration" line) | §1, §2 storage, `key_required`, the listing snapshot and rev, applying `sources`, `learned` and `markTools*(…, protocol)`, `ratioKey(…, via)`, the `route_change` computation (`destinationChanges`) | `migration-0NN-provider-endpoints.test.ts` › every old URL reproduced with no override (a `/v1`, a `/v1beta`, a `/api/paas/v4` and an as-typed row); pins marked migration; tools moved to learned; ratios rekeyed; Down exact including `#`; Down refuses an owner pin or a second interface unless forced. `provider-endpoints-store.test.ts` › `key_required` for a new main origin even when every interface is overridden; a stale `listingRev` is refused; sources kept for unlisted addresses; `destinationChanges` | needs the strong model |
| T2 | `src/models/gateway.ts` | §7 classification and ordering in `streamCall` | `gateway-interface-refusal.test.ts` › structured codes, including Anthropic `not_found_error`; the measured body; a model named `*-vision-*` refused → `model_refused`; "does not support image input", too long, an HTML 404, a 500 → not; with a replay in history and with tools sent, a refusal makes exactly one request | mid-tier ok |
| T3 | `src/providers/probe.ts` | `listEntries` (optional on `ProviderProbe`; the routes fall back to `listModels` names, so existing stubs keep working), `detect`, `holdsKeyPiece` on raw fields, one signal through siblings, the encoded Gemini id. `listModels` and `ModelGateway.listModels` keep `string[]` | `provider-detect.test.ts` (stub) › paths, headers and bodies; each success shape ticks; the measured 400 is `not_detected`; 401/403 `key_refused`; a blocked address; no candidate means no request; the deadline spans discovery. `provider-siblings.test.ts` › sources and kinds; a key piece in `owned_by` is dropped | mid-tier ok |
| T4 | `src/models/resolve.ts`, `src/agents/store.ts`, `src/agents/port-impl.ts` (`markTools*` with `via`), `src/agents/runtime/port.ts`, `src/agents/runtime/worker.ts`, `src/agents/summary/job.ts`, `src/errands/engine.ts` | `via` and unavailability in resolution and `modelsUsable`; `keyMaySend`; the §7 table | `models-resolve.test.ts` › via, basis, upstream id with protocol, levels by via, unavailable → null and unusable. `agents-interface.test.ts` (stub with the measured bodies) › an owner pin to Anthropic for GPT fails `model_refused` after one request, not auto-retried, also with tool history; a later round refused is not replayed plain; a site model refused → no retry. `summary.test.ts` › `model_refused` → `no_model` | needs the strong model |
| T5 | `src/providers/routes.ts` | §10, the two detect routes, `route_change`, sync apply | `provider-endpoints-routes.test.ts` › create with `interfaces`, and with the shorthand; pre-save detection uses the typed key and only the typed origins; edit detection refuses a non-key origin; PATCH rules and errors; `route_change` lists Agents and is written only with `confirm`; list → apply updates saved models' sources and adds only the selected; test per protocol. Existing provider tests pass, with view `protocol` reads moved to `endpoints[0]` | needs the strong model |
| T6a | `app/web/src/data/errorTexts.js`, `src/pages/ModelPicker.jsx`, `src/data/model.js` | §9 sentences, levels and unavailability in the picker | `errortexts.test.js` › every §9 sentence, none with 稍后 on a refusal. `model-picker.test.jsx` › levels by via; unavailable disabled with its sentence | mid-tier ok |
| T6b | `app/web/src/pages/Providers.jsx`, `src/data/actions.js`, `src/api/routes.js`, `app/web/e2e/providers.spec.mjs` | §11 page, the confirmation, sync with `listingRev` | `providers.test.jsx` › one address; detection words and pre-ticks; collapsed overrides; last tick disabled; `key_required` line; 高级 select; the `route_change` confirmation resends with `confirm`; `listing_stale` re-lists. e2e › create from one address with the stub serving two interfaces; enabling Chat repairs a migrated GPT model after confirmation | needs the strong model |
| T7 | `app/service/README.md` | §1 deploy rule, §2–§8, §12, §13 | — | mid-tier ok |

## 15. Not verified without the network

- **How the other client picks the primary** of several declared interfaces. The family preferences in §3 are ours.
- **Other values of `supported_endpoint_types`.** The measured host sends none.
- **Other relays' `owned_by` habits.**
- **Detection on other relays:** whether one answers a working route with a shape other than the four in §4 (it would stay
  `not_detected` and need a manual tick), and whether one bills the probe.
- **Refusal codes and wording beyond the measured body**, including 503 "no channel" (left as passing) and 403 "key may not
  use this model" (left as `provider_rejected`).
- **Whether that host serves Gemini at `/v1beta`.**

## 16. Attack 1 — what changed

1. **Responses-only model falls through to Chat (BLOCK §3).** Changed: declared-but-not-enabled is unavailable everywhere;
   family and default apply only to models that declare nothing (§3).
2. **Host A's declaration selects host B (BLOCK §4).** Changed: per-source declarations with address and kind; a declaration
   selects P only on the address (list) or origin (sibling) that listed it; catalogue declares nothing (§3, §5).
3. **Old binaries during rollout (BLOCK §1).** Changed: the deploy rule stops the instance and workers before migrating (§1).
4. **Backfilled overrides pin the old host (BLOCK §§1–2).** Changed: old rows inherit the main address with no override,
   checked byte-exact; migration pins are marked and yield to 自动 once a second interface exists (§1, §3).
5. **Down loses `/api/v4`, `#` and Agents' interfaces (BLOCK §1).** Changed: Down writes the exact effective URL including
   `#`, refuses lossy states unless forced, and lists what it cannot restore. A snapshot is not added: the forced refusal is
   the controller's ruling.
6. **Main origin changes with every interface overridden (BLOCK §§2, 8).** Changed: `key_origins` includes the main origin,
   and every request checks its final URL with `keyMaySend` before `guardedFetch` (§2).
7. **Identical 400s give four ticks (BLOCK §2).** Changed: ticks only on a protocol-specific 200 shape; ambiguity is
   `not_detected`; refused keys and blocked addresses are shown; nothing is saved as Chat by default (§4).
8. **Probe budget, 16 tokens, deadline (HARDEN §2).** Changed: `callLimit` before probing, one 20 s signal through
   discovery, the billing exposure stated (§4).
9. **Agents silently moved to another host (BLOCK §§3–4, 7).** Changed: declarations from unlisted addresses are kept; stale
   listings are refused (`listing_stale`); destination changes need confirmation (`route_change`, §5, §6).
10. **The sync dialog vs `/models/refresh` (BLOCK §§4, 7).** Changed: server-stored listing snapshot, applied to saved models
    on 完成, only selected rows added, no client-sent metadata (§5).
11. **Shared tool refusals and ratios across interfaces (BLOCK §§1, 3).** Changed for learned tools, ratios and the gateway's
    refusal cache (keyed by interface; the address is already in the upstream id). Kept for vision, PDF, levels and context:
    they are the owner's settings, not learned (levels are already limited by `via`). Prices are never stored or shown.
    Ratios are not keyed by address: an address change never reset them, and that is out of scope.
12. **Site copy says 稍后; `MEDIA_WORDS` hides `*-vision` (BLOCK §§3, 5).** Changed: structured codes first, the model id is
    removed before the media test, and a site sentence that says to switch model or contact the operator (§7, §9).
13. **Replay and later-round retries before classification (BLOCK §3).** Changed: classified first in `streamCall`; the
    worker's plain retry requires `provider_unavailable`; tested with tool history (§7).
14. **Key fragment in `owned_by`; Gemini id in the path (HARDEN §§2, 4, 8).** Changed: `holdsKeyPiece` on raw metadata
    before normalising; the Gemini id is encoded as a path segment (§4, §5).
15. **Task overlaps and the `string[]` contract (BLOCK §10).** Changed: T0 first with the shared types; `probe.ts` has one
    owner (T3); `listEntries` is optional, so `listModels` and the gateway contract and stubs keep `string[]`; T6b after T6a
    (§14).
