# One provider, several interfaces — design (2026-12-04, revision 2)

Status: design only, for review before any code. Cut from `c8e2270f`.

Binding input: `.superpowers/sdd/2026-11-22-polish/provproto-research-cherry.md`, the research into how another client does
this, as ruled on by the owner.

Revision 2 replaces revision 1's "a refusal moves the call to the next address and is remembered". Owner's ruling:
「并不是必须只能记住走某一条 API」.

## 0. The problem, as measured (2026-12-04)

A tester added an aggregator with interface type Anthropic Messages and address `https://<host>/v1`, then picked a GPT model
from the list the page showed (found by sibling discovery). Every call failed with 400 `model_not_supported: channel does
not support native Anthropic Messages API for model <gpt>`.

The gateway turned that into `provider_unavailable` (`gateway.ts` `toModelError`), so the owner read
「暂时连不上供应商…请稍后再试。（供应商返回的状态码：400）」 on the page and 「暂时连不上模型服务…可以重试。」 in the chat.

What the host does with the same key:
- GPT models: OpenAI Chat 200, OpenAI Responses 200, Anthropic Messages 400.
- Claude models: Anthropic Messages 200, OpenAI Chat 200, OpenAI Responses 400.

Its `/v1/models` returns `id, object, created, owned_by, display_name, …`. It has **no** `supported_endpoint_types` field,
and `owned_by` is `openai` or `anthropic`.

Today a provider has ONE `protocol` (「创建后不可修改」), ONE `base_url` and one key.

## 1. Data

A provider has:
- a name;
- one key, sealed as today (`crypto.ts`, bound to `{ownerId, providerId}`, unchanged);
- **one main address**;
- **the set of interfaces it has**: 1–4 of `openai_chat | openai_responses | anthropic | gemini`;
- for each interface, an **optional address override**.

Several keys and an uploaded avatar are out of scope. The page draws the first character of the name in a circle, CSS only.

**Migration `0NN_provider_endpoints.sql`.** The number is assigned at merge (082 is taken on another branch).

```sql
-- Up Migration
create table provider_endpoints (
  provider_id uuid not null references providers (id) on delete cascade,
  protocol text not null check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini')),
  base_url text,                       -- null: follows the main address (derived, §2)
  primary key (provider_id, protocol)
);
alter table providers add column base_as_typed boolean not null default false;
-- Every existing provider: exactly its one interface, its exact stored address as that interface's override.
insert into provider_endpoints (provider_id, protocol, base_url) select id, protocol, base_url from providers;
-- Every existing model gets that interface explicitly (its owner's choice from now on).
update providers p set models = coalesce((
    select jsonb_agg(case when jsonb_typeof(m) = 'object' then m || jsonb_build_object('interface', p.protocol) else m end order by ord)
      from jsonb_array_elements(p.models) with ordinality as e(m, ord)), '[]'::jsonb)
 where jsonb_typeof(p.models) = 'array';
-- The main address: the stored one without its trailing default version, so another interface added later derives its own.
update providers set base_url = regexp_replace(base_url, '/(v1|v1beta)$', '');
alter table providers drop column protocol;

-- Down Migration
alter table providers add column protocol text;
update providers p set protocol = e.protocol,
       base_url = coalesce(e.base_url, p.base_url || '/' || case e.protocol when 'gemini' then 'v1beta' else 'v1' end)
  from (select distinct on (provider_id) provider_id, protocol, base_url from provider_endpoints
        order by provider_id, array_position(array['openai_chat','openai_responses','anthropic','gemini'], protocol)) e
 where e.provider_id = p.id;
-- The old strict model schema drops an entry with an unknown key: take the new keys off.
update providers p set models = coalesce((
    select jsonb_agg(case when jsonb_typeof(m) = 'object' then m - 'interface' - 'declared' - 'ownedBy' else m end order by ord)
      from jsonb_array_elements(p.models) with ordinality as e(m, ord)), '[]'::jsonb)
 where jsonb_typeof(p.models) = 'array';
alter table providers alter column protocol set not null, drop column base_as_typed,
  add constraint providers_protocol_check check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini'));
drop table provider_endpoints;
```

What the migration preserves for existing rows:
- Each existing row ends up with exactly its old interface. That interface's address is the old stored URL, kept as an
  override, so the effective address is byte-for-byte the same.
- Its upstream id `provider:<id>@<baseUrl>`, its key, its Agents and its token ratios are unchanged.
- Every one of its models is pinned to that interface.

So nothing behaves differently. The Down keeps only the first interface in `ENDPOINT_ORDER` and loses the others; declare
this in `migrate.ts` `DOWN_REMOVES`.

**`ENDPOINT_ORDER = ["openai_chat", "openai_responses", "anthropic", "gemini"]`** is the order every list of interfaces is
shown and walked in.

**Model entry** (`providers.models` jsonb, `storedModel` in `store.ts`). Three new optional fields:
- `declared?: Protocol[]`: what the provider's model list declared, mapped (§3). Distinct, in `ENDPOINT_ORDER`, 1–4.
- `ownedBy?: string`: the list's `owned_by`, 1–64 characters, single line, lower-cased.
- `interface?: Protocol`: the owner's choice under 高级. Absent means 自动.

`declared` and `ownedBy` are written by 同步模型 (`/models/refresh`) and by adding a row from the listing. The PATCH body
accepts them, because the web sends back what the listing gave. A PATCH entry that omits one of them keeps the stored value
for that name, as `tools` is kept today. `interface` in a PATCH works like this:
- `null` means 自动;
- omitted means keep the stored value;
- a protocol the provider does not have after the edit is 400 `invalid_request`.

When an interface is removed from the provider, every model whose `interface` was that one goes back to 自动, in the same
statement.

「创建后不可修改」 goes away. The main address, the set of interfaces and every override can be edited.

## 2. Addresses: one main address, derived per interface

- **Storing the main address:** the owner types one address. `rootUrl(typed)` stores it through the existing checks
  (`guard.ts` `normaliseBaseUrl`, called by `base-url.ts`), then:
  - typed with a trailing `#`: stored as typed (without the `#`), with `base_as_typed = true`;
  - otherwise: one trailing `/v1` or `/v1beta` segment is taken off, so `https://host/v1` is stored as `https://host`.
- **Deriving an interface's address**, `derivedBaseUrl(root, asTyped, protocol)`:
  - with `asTyped`: the root as it is;
  - otherwise: today's `providerBaseUrl` rule on the root. If some path segment already names a version (`/api/paas/v4`), it
    is kept; else the protocol's version is appended (`/v1`; `/v1beta` for Gemini).
- **Effective address** of an interface: its override (stored through `providerBaseUrl(protocol, typed)`, the existing rule
  including `#`), else the derived one.
- **Which interfaces a provider has:** the ones the owner ticked, plus any whose override they filled (filling one ticks it).
  When creating, the default ticks come from **interface detection**.

**Interface detection.** It runs on create when the body names no `interfaces`, and on `POST /api/providers/:id/interfaces/detect`.
All requests go through `guardedFetch`, in parallel, within one 20 s deadline, with the key in each protocol's own header form.

1. **List.** `GET {derived openai_chat address}/models`, with today's sibling discovery (`probe.ts` `listModels`). This gives
   the probe model: for each interface P, the first listed model whose `declared` includes P, else whose family (§3) maps to P,
   else the first listed model, else the literal `probe-model`.
2. **One minimal, non-streaming request per interface** to its effective address:

| interface | request |
|---|---|
| `openai_chat` | `POST {a}/chat/completions` `{"model":M,"messages":[{"role":"user","content":"hi"}],"max_tokens":1}` |
| `openai_responses` | `POST {a}/responses` `{"model":M,"input":"hi","max_output_tokens":16,"store":false}` |
| `anthropic` | `POST {a}/messages` `{"model":M,"max_tokens":1,"messages":[{"role":"user","content":"hi"}]}` |
| `gemini` | `POST {a}/models/{M}:generateContent` `{"contents":[{"parts":[{"text":"hi"}]}],"generationConfig":{"maxOutputTokens":1}}` |

How each answer is read:

| answer | result |
|---|---|
| 2xx, 400, 422 or 429 | **present**: the route exists and read the request. The measured 400 `model_not_supported` counts here, since it proves the interface is there |
| 401 or 403 | `key_refused` (not ticked) |
| 404, 405 or 501, a network failure, a guard refusal or a timeout | **absent** |
| any other status | `unknown` (not ticked) |

A 404 never counts as present, even with a JSON body: a framework's "no such route" also answers JSON.

- When nothing is present, the provider is created with `["openai_chat"]` (the common fallback) and the page says so.
- Detection costs at most 4 one-token answers on the owner's own key, and is never metered.
- The result is answered as `detected: Array<{ protocol, result: "present" | "absent" | "key_refused" | "unknown", upstreamStatus?: string }>`.

## 3. Which interface a model is called through

It is a property of the **model on that provider**. The inputs (`declared`, `ownedBy`) are captured when models are synced or
added. The choice itself is the pure function `modelInterface(model, has)` in `providers/interfaces.ts`, evaluated whenever it
is needed: on a call, in a view, and in the level check. Adding or removing an interface therefore takes effect without a
re-sync.

There is **no** fallback at call time, nothing is learned from refusals, and no route is remembered.

`has` is the provider's set of interfaces. `modelInterface` returns the first rule that applies:

0. **The owner's `interface`**, when it is in `has`.
1. **What the list declares.** Take `declared ∩ has`. If it is not empty, the primary is the first of it in the model's family
   preference:

   | family | preference | why |
   |---|---|---|
   | anthropic | `anthropic`, `openai_chat`, `openai_responses`, `gemini` | native: thinking with signatures across tool rounds, PDFs, the same shape as the vendor's |
   | google | `gemini`, `openai_chat`, `openai_responses`, `anthropic` | native: thinking levels, files |
   | openai and every other family | `openai_chat`, `openai_responses`, `anthropic`, `gemini` | Chat is what every relay implements most completely, and the measured gateway serves GPT on it. Our Chat path already carries reasoning (`reasoning_content`, the thinking switch). A model that declares only `openai-response` (Responses-only models) still gets Responses. The owner can pick Responses under 高级 |
2. **No declaration: the family.**
   - anthropic family → `anthropic`, google family → `gemini`, any other → `openai_chat`.
   - This applies only when that interface is in `has`. Otherwise go on to rule 3.
3. **Nothing known:** `openai_chat` if it is in `has`, else the first of `has` in `ENDPOINT_ORDER` (for a one-interface
   provider, its only one).

**Mapping `supported_endpoint_types`** (New API / One API convention; the field is read from each `data[]` entry of an
OpenAI-form list):

| value | protocol |
|---|---|
| `openai` | `openai_chat` |
| `openai-response` | `openai_responses` |
| `anthropic` | `anthropic` |
| `gemini` | `gemini` |

Every other value (rerank, image generation, embeddings…) is ignored. A list that maps to nothing counts as no declaration.

**Family**, `familyOf(ownedBy, name)`:
1. The list's `owned_by`, when present and informative:
   - `anthropic` or `claude` → anthropic;
   - `google`, `gemini`, `vertex-ai` or `vertex` → google;
   - any other value → other;
   - the uninformative values `custom`, `system`, `organization-owner`, `user`, `""` count as absent.
2. Else the catalogue's family: `modelHints` gains `family: "anthropic" | "google" | "other" | null`. It is the matched
   catalogue entry's `lab` (`anthropic`; `google` → google; any other lab → other), found by the same lookup `modelHints`
   already uses (exact, undated, longest prefix). It is `null` when the catalogue does not know the name.
3. Else unknown, which is rule 3 above.

**`via`** (the result) is used by:
- the call (`resolve.ts`: the protocol, the effective address, upstream id `provider:<id>@<that address>`);
- the reasoning levels (`sendableLevels(via, …)` in `resolve.ts`, `agents/store.ts` `assertModelChoice`, and the web
  picker);
- the label beside each model on the page.

**Cost if a default is wrong.** Typical case: a relay that declares nothing, sets `owned_by: openai` on Claude models, and
has only Anthropic and Chat. Rule 2 gives Chat, which on the measured gateway works. Where it does not, the call fails
`model_refused` and the sentence in §5 tells the owner to change the interface under 高级. That is one switch, on one model.

**`model_refused`** is the code for an answer that says the model is not served on this interface.
- It is classified in `gateway.ts` `toModelError`, after 401/403 (→ `provider_rejected`, unchanged): status 400, 404 or 422,
  a body (first `REFUSAL_CHARS`) that matches `NOT_ON_INTERFACE`, and a body that matches neither `TOO_LONG` nor
  `MEDIA_WORDS`:

  ```ts
  const NOT_ON_INTERFACE = /model_not_supported|model_not_found|unsupported_model|无可用渠道|(?:model|模型).{0,120}?(?:not supported|does not support|unsupported|not available|not found|does not exist|only supported|不支持|不存在|不可用)|(?:not supported|does not support|unsupported|not_found_error|不支持).{0,120}?(?:model|模型)/i;
  const MEDIA_WORDS = /image|vision|pdf|audio|video|file|attachment|图片|文件/i;
  ```

- It is added to `ProviderCallCode` (`probe.ts`), so it is also in `ModelErrorCode` and `RunErrorCode` (`runtime/port.ts`).
- It is not passing (`passingFailure` unchanged), so there is no automatic retry. A manual 重试 stays.
- `errands/engine.ts` classes it as `"model"`, with `model_gone`.
- It is **told, never re-routed**.

## 4. Listing models (同步模型)

`/models/list` and `/models/refresh` read each distinct listing among the provider's interfaces:
- the effective address, in that protocol's own form (Anthropic `data[].id`, Gemini `models[].name`, OpenAI `data[].id`);
- discovery (siblings, then the catalogue) for the OpenAI-form one only, as today;
- interfaces with the same effective address and the same header form (Chat and Responses) are asked once;
- all in parallel.

From each OpenAI-form entry, `supported_endpoint_types` (mapped) and `owned_by` are read besides `id`.

The answers are merged as a union by name, in first-seen order, walking interfaces in `ENDPOINT_ORDER`. For a name seen
twice, the declared sets are joined and the first `owned_by` is kept. The result is capped at `MAX_LISTED_MODELS`.

Each listed row gains:
- `declared?`;
- `ownedBy?`;
- `via`: `modelInterface` over the provider's `has`, the interface it will be called through.

The answer gains `unlisted?: Protocol[]`. `source` is `upstream`, else `sibling`, else `catalogue`. The call fails only when
every interface failed; it then answers the first failure in `ENDPOINT_ORDER`, with its `detail`.

`/models/refresh` (`mergeListedModels`) adds new names with `declared` and `ownedBy`. It also **updates** those two fields on
names already saved: a re-sync is how a provider's new declaration arrives. It never touches `interface`.

## 5. What the owner reads

The web is Chinese only. There is no other language to add.

| where | key | sentence |
|---|---|---|
| chat, reply failed | `RUN_FAILED.model_refused` | 供应商说，这个模型不能通过现在的接口调用，这次没有回复。可以到“模型供应商”里这个模型的“高级”中换一个接口，或给 Agent 换一个模型。 |
| provider page, 测试 (`{接口}` = `protocolLabel` of the answer's `protocol`; `{其他}` = the provider's other interfaces, joined with 、) | `PROVIDER_CHAT.model_refused` | 供应商不支持通过 {接口} 调用这个模型。可以在这个模型的“高级”里改用 {其他}。 — and when the provider has no other interface: 供应商不支持通过 {接口} 调用这个模型。如果供应商还提供别的接口，在“各接口地址”里勾选它，再到这个模型的“高级”里选择。 Then, as today, （供应商返回的状态码：N）. |
| persona draft, memory calls | `AGENT.draft.model_refused` | 供应商说，所选模型不能通过现在的接口调用。可以到“模型供应商”里这个模型的“高级”中换一个接口，或换一个模型。 |
| site model | `model_refused` added to `SITE_MODEL_CODES` | (unchanged) 站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。 |
| detection, nothing present | — | 没能确认这个地址提供哪些接口，先按 OpenAI Chat 保存。可以在“各接口地址”里勾选。 |
| detection row | — | 有 · 没有 · 密钥被拒绝 · 未能确认 |
| 同步模型 dialog, `unlisted` | — | {接口} 没有给出模型列表。 |

None of these says 稍后再试. A 400 that does not match `NOT_ON_INTERFACE` still reads as today.

## 6. Wire shapes

- **View** (`providerView`):
  `{ id, name, keyLast4, baseUrl /* the main address; a trailing "#" when base_as_typed */, endpoints: Array<{ protocol, baseUrl /* effective */, override: boolean }> /* ENDPOINT_ORDER, 1–4 */, models: Array<modelView & { declared?, ownedBy?, interface?, via }> }`.
  The top-level `protocol` goes. `via` is read-only.
- **`POST /api/providers`** takes exactly one of two strict shapes:
  - `{ name, apiKey, baseUrl, interfaces?: Protocol[] /* 1–4 distinct */, overrides?: Array<{ protocol, baseUrl: string }>, models? }`.
    Without `interfaces`, detection runs and the 201 carries `detected`. Every override's protocol must be in the final set,
    else 400 `invalid_request`.
  - The shorthand `{ name, apiKey, protocol, baseUrl, models? }`: interfaces `[protocol]`, that address stored as its
    override exactly as today, the main address `rootUrl(baseUrl)`, no detection. Existing tests and scripts keep
    describing a one-interface provider.
- **`PATCH /api/providers/:id`**: `{ name?, apiKey?, baseUrl?, interfaces?: Protocol[], overrides?: Array<{ protocol, baseUrl: string | null }>, models? }`.
  - `interfaces` is the whole new set.
  - An override set to `null` follows the main address again.
  - A filled override outside the set is 400.
  - An empty set is 400.
- **`POST /api/providers/:id/interfaces/detect`**: no body. Answers `{ detected }`. Nothing is stored; the page pre-ticks and
  the owner saves. It shares `callLimit`.
- **`POST /api/providers/:id/test`**: body `{ model?, protocol? }`.
  - `protocol` must be one the provider has (else 400). When absent it is the model's `via`, or without a model the first in
    `ENDPOINT_ORDER`.
  - Both answers gain `protocol`. `callFailure.error` gains `model_refused`.

## 7. The page (create and edit)

```
← 返回                          模型供应商 / 添加供应商 · 编辑 <名称>
(名) 名称   [我的中转站                     ]
     地址   [https://host/v1               ]   需要以 https:// 开头；末尾加 # 表示原样使用
     密钥   [••••••••••                    ]   编辑时：留空则保持 …abcd
▸ 各接口地址  OpenAI Chat、Anthropic Messages              (collapsed; one line saying which it has)
   ▾ (open)
   [✓] OpenAI Chat Completions  跟随主地址  https://host/v1/chat/completions   [填写] [测试] ✓ 320 毫秒
   [ ] OpenAI Responses         跟随主地址                                    [填写]
   [✓] Anthropic Messages       [https://other/anthropic/v1   ] [清除] [测试]
   [ ] Gemini API               跟随主地址                                    [填写]
   [重新检测]   有 · 没有 · 密钥被拒绝 · 未能确认   (after a detection, one word per row)
模型
   gpt-6-sol           接口：OpenAI Chat（自动）         ▸
   claude-sonnet-5-5   接口：Anthropic Messages（自动）  ▸
      ▾ 高级 … 接口 [自动 ▾ | OpenAI Chat | Anthropic Messages]   (only the provider's interfaces)
   [模型名称       ] [添加模型] [同步模型]
ⓘ 隐私说明（不变）
[取消] [保存 / 保存并选择模型]
```

- **Create:** the owner fills name, address and key, then presses 保存并选择模型. The service detects the interfaces
  (检测接口中…), saves the provider with what was found, opens 同步模型, and shows the detection words.
  - When the owner opened 各接口地址 and touched a tick or override before saving, the body carries `interfaces` and no
    detection runs.
- **Ticks and overrides:** at least one tick must stay; the last one is disabled. Filling an override ticks its row. Unticking
  a row clears its override on save.
- **测试:** works on the saved address and key, and is disabled while unsaved, per row (today's rule). It says hi to the
  first saved model whose `via` is this interface; if there is none, it fetches the model list.
- **Key line:** 「接口地址换了域名，需要重新填写密钥。」 shows when any effective address's origin is not among the saved
  effective origins.
- **高级 › 接口** sits in the model's existing 高级 section: one select, default 自动, listing only the interfaces the
  provider has. Next to it, a muted line: 自动：{via}，{依据}. `{依据}` is one of: 供应商声明 · 模型家族 · 默认.
- **The model picker** is unchanged, except that levels use `m.via`.

## 8. Security: the same rules for every address

| rule | enforced in |
|---|---|
| https, no credentials, plain host, sane port; version rule; `#` | `base-url.ts` (`providerBaseUrl` for overrides; new `rootUrl`, `derivedBaseUrl`) on every typed address in `routes.ts` create and edit; the web preview in `Providers.jsx` uses the same rules over a shared case table |
| connect-time checks (private ranges, DNS rebinding, redirects, size, timeouts) | `guard.ts` `guardedFetch`. Detection, listing, siblings, test and the gateway all go through it. An address is only a `baseUrl` handed down |
| siblings stay on their address's origin | `listing-siblings.ts`, per listing |
| the key is never sent to an origin its owner did not save it with | `store.ts` `updateProvider`: when any effective address after the edit has an origin that is not among the effective origins before it, `apiKey` must be in the same edit (400 `invalid_request`). This covers a main-address change that moves derived addresses. Removing needs nothing. On create, everything comes with the key |
| detection's requests | `probe.ts` `detectInterfaces`, through `guardedFetch` with `PROBE_GUARD`. Its answers are read as a status, plus the first `DETAIL_BODY_BYTES` for nothing but the result; no body is kept or logged |
| the key sealed and bound, read only by `loadProviderForCall` | `crypto.ts`, `store.ts`, unchanged |
| upstream words to the owner only, never a key piece | `upstream-detail.ts`, the private `detail`, unchanged. `model_refused` keeps no body text |

## 9. What the provider can do on its side (for gateway operators)

Declare, for each model in `GET /v1/models`, the interfaces it is served on, as the New API / One API convention does:

```json
{ "id": "claude-sonnet-5-5", "owned_by": "anthropic", "supported_endpoint_types": ["anthropic", "openai"] }
{ "id": "gpt-6-sol",         "owned_by": "openai",    "supported_endpoint_types": ["openai", "openai-response"] }
```

Our service and every client that honours the field then call each model through an interface it is really served on, with
no guessing and no failed first call. `owned_by` set to the model's maker (not `custom` or `system`) is the next best thing.

## 10. Tasks

Order: T1, T2, T3 and T4 in parallel → T5 and T6 → T8. T7a and T7b can start once this document is accepted, against §6 with
a mocked API, and land after T6. "Mid" marks a task bounded enough for a mid-tier worker.

| # | owns | does | tests (file › cases) | after | mid |
|---|---|---|---|---|---|
| T1 | `migrations/0NN_provider_endpoints.sql`, `src/migrate.ts` (`DOWN_REMOVES`), `src/providers/store.ts`, `tests/migration-081.test.ts` (drop its "is the last migration" assertion) | §1: table, `base_as_typed`; endpoints in `ProviderRow`, `loadProviderForCall`, `lockProviderModels`; create and edit of the main address, set and overrides; ≥1; the key-origin rule; `declared`, `ownedBy`, `interface` in `storedModel`, kept on edit; reset to 自动 when an interface is removed; `mergeListedModels` updates `declared`/`ownedBy` | `migration-0NN-provider-endpoints.test.ts` › one endpoint per old row with its exact address as override; models get `interface`; main address loses `/v1`; Down restores protocol and strips the new keys; declared in DOWN_REMOVES. `provider-endpoints-store.test.ts` › empty set refused; override outside set refused; new origin (override or main address) needs the key, removal does not; removing an interface resets its models to 自动; edit keeps `declared`/`ownedBy`/`interface` when omitted; `interface: null` is 自动; refresh updates declared, never `interface` | — | no |
| T2 | `src/providers/interfaces.ts` (new: `ENDPOINT_ORDER`, `rootUrl`, `derivedBaseUrl`, `effectiveBaseUrl`, `mapEndpointTypes`, `familyOf`, `modelInterface`), `src/providers/hints.ts` (`family`), `src/providers/base-url.ts` | §2 address rules, §3 choice | `provider-interfaces.test.ts` › rootUrl strips one `/v1`/`/v1beta`, keeps `/v4`, keeps `#`; derived per protocol; the mapping table, unknown values ignored; familyOf: owned_by values, uninformative ones fall to the catalogue, unknown → null; modelInterface rules 0–3, each family's preference, owner choice outside `has` ignored, a one-interface provider always its interface. `provider-hints.test.ts` › family for claude, gemini, gpt, unknown | — | yes |
| T3 | `src/models/gateway.ts` (`NOT_ON_INTERFACE`, `MEDIA_WORDS`, `toModelError`, `MESSAGES`), `src/providers/probe.ts` (`ProviderCallCode`) | `model_refused` | `gateway-interface-refusal.test.ts` › the measured body verbatim; OpenAI "only supported in v1/responses" 404; 无可用渠道 → model_refused; 401/403 stay provider_rejected; context too long, "does not support image input", an HTML 404, a 500 → not; `passingFailure` false | — | yes |
| T4 | `src/providers/probe.ts` (`listModels` returns `{ name, declared?, ownedBy? }[]`; new `detectInterfaces`) | §2 detection, §4 entry fields | `provider-detect.test.ts` (stub) › the four requests' paths, headers and bodies; 200/400/422/429 present, the measured 400 present; 401/403 key_refused; 404/405/501/network absent; 500 unknown; one deadline; probe model by declared then family. `provider-siblings.test.ts` › entries carry declared/ownedBy | — | yes |
| T5 | `src/models/resolve.ts`, `src/agents/store.ts` (`assertModelChoice`), `src/agents/runtime/port.ts` (`RunErrorCode`), `src/errands/engine.ts` | call through `via` and its effective address; levels by `via`; the code | `models-resolve.test.ts` › via per rule, upstream id per effective address, levels follow via. `agents-interface.test.ts` (stub provider, measured bodies) › a GPT model on a Chat+Anthropic provider calls Chat; one pinned to Anthropic by 高级 fails `model_refused`, not retried automatically, with exactly one request | T1, T2, T3 | yes |
| T6 | `src/providers/routes.ts` | §6 wire, §4 union, detect route, test per interface | `provider-endpoints-routes.test.ts` › create with detection (stub answers per path) stores the present set and answers `detected`; nothing present → openai_chat; create with explicit interfaces makes no detection request; shorthand create as today; PATCH set, override, null and `interface` rules; view shape; `test(protocol)` hits only that address and a refused one answers `model_refused` + protocol; `models/list` unions, de-duplicates, joins declared, marks via, reports unlisted. Existing `providers.test.ts`, `provider-ux.test.ts`, `provider-secrets.test.ts` pass, with reads of the view's `protocol` moved to `endpoints[0]` | T1, T2, T4 | no |
| T7a | `app/web/src/data/errorTexts.js`, `pages/ModelPicker.jsx`, `data/model.js` (its `protocol` reads) | §5 sentences, levels by via | `errortexts.test.js` › every §5 sentence, both test variants, none contains 稍后. `model-picker.test.jsx` › levels from via | §6 frozen | yes |
| T7b | `app/web/src/pages/Providers.jsx`, `data/actions.js`, `api/routes.js`, `app/web/e2e/providers.spec.mjs` | §7 page | `providers.test.jsx` › one address field on create; 各接口地址 collapsed with its one-line summary; rows 跟随主地址 until filled; filling ticks; last tick disabled; detection words; key line on a new origin; per-row 测试 sends protocol; 高级 select lists only the provider's interfaces and defaults to 自动 with its 依据 line. e2e › create from one address with the stub serving two interfaces, both ticked; pin one model under 高级 | T7a; lands after T6 | no |
| T8 | `app/service/README.md` ("Model providers", "Calling a model") | §1–§4, §8, §9 | — | T5, T6 | yes |

## 11. Not verified without the network

- **How the other client chooses the primary** when a model declares several types. The research found only that one of
  them is the model's current type. The family preferences in §3 are our own decision.
- **The exact values of `supported_endpoint_types`** beyond the four mapped. The measured gateway does not send the field at
  all.
- **Which `owned_by` values other relays use**, and whether some set `openai` on every model. The uninformative list in §3 is
  a first guess, meant to grow.
- **Detection against other relays:**
  - whether some answer 404 (not 400) for "model not on this interface", which detection would read as absent;
  - whether some bill a one-token answer;
  - whether a Responses route rejects `max_output_tokens: 16` with something other than 400.
- **Refusal wording beyond the one measured body:** other relays, 503 "no channel" (left out of `model_refused`), and 403
  "key may not use this model" (stays `provider_rejected`).
- **Whether that host serves Gemini at `/v1beta`**, and its Anthropic and Gemini listings.
