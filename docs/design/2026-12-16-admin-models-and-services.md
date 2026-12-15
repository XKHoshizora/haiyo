# Models, services and prices in the back office · 2026-12-16

Design only, nothing built. The screens, clickable, with a counter of taps: [2026-12-16-admin-models-and-services.html](2026-12-16-admin-models-and-services.html). Line numbers are those of commit `39279829`. The free daily amount is **not** decided here: the owner decides it alone once these pages exist.

## 1. Three pages

| Page | Answers | Replaces |
|---|---|---|
| **模型与功能** (landing) | Who uses what: models people may choose; what each of Haiyo's own jobs uses; what is broken now | 站点模型, and the "what for" half of 外部服务 |
| **供应商** | From whom we buy: address, key, terms, the models offered | the keys of 外部服务 |
| **额度与价格** | Numbers: free points a day, others' part, memory, search, picture, the price rule, "mail me at $n a day" | 每日额度 (lane c-quota), kept as built and renamed |

Models and jobs share a page because both answer "what is used", choose from the same list and fail together. Keys are apart because one key serves many uses: 外部服务 shows one relay key as three rows to be filled three times. A thing is entered once; other pages only show it.

**Jobs**, as the code really has them: default for a new Agent (new; today the form starts empty) · memory and tidying a long chat (**one** job: both go through `memory/call.ts` `memoryCall`) · describing a look · small judgements · drawing · drawing from pictures · search · mail · push. *Drafting a persona is not a job*: it uses the model in the Agent's form and its owner pays (`agents/persona.ts:476-490`); making it ours would change who pays.

**A trap this must close first.** Memory and looks take *the cheapest free site model* unless a variable names one (`memory/call.ts:31-49`, `agents/look-writer.ts:43-53`). So the day the operator offers a free GLM for chat, everybody's notes would silently go there. The first publication therefore writes down what both use now, and jobs never move by themselves again.

## 2. The five walks (phone: one more tap for 菜单)

| | Today: typed / taps | Design: typed / taps |
|---|---|---|
| First set-up: 2 chat models, judgements, drawing, search, mail | 44 values in 5 differently shaped variables, 1 deployment | **5** (4 keys, 1 sender address) / 15 |
| Add a vendor, offer one model | 15 (14 JSON fields + key), 9 looked up by hand; 1 deployment; untried | **1** / 5 |
| A key expired (3 uses) | a complaint tells; 9 (key, password, code × 3) / 13 | a mail tells; **1** / 2 |
| A better model replaces the old one everywhere | 11–13, 1 deployment, untried | **0** / 4 |
| Something fails now | read the logs, test row by row | **0** / 2, from the card on top |

Plus password and code **once per 15 minutes** for these three pages, not at every save (GitHub's [sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode) does this for two hours). Points and people's accounts keep a proof per action. Why this may be relaxed: no page returns a key, nothing untried can be saved, everything can be taken back, and a new recipient of people's words is mailed to the owner.

## 3. Mistakes, and what makes each impossible

| Mistake | Means |
|---|---|
| Any untried change | Saving takes only the number of a **trial**: the service made a real call (one sentence, one tool call, one picture if it claims sight), keeps address + key + model in memory for 10 minutes and stores exactly those |
| Wrong address | Vendors come with their official address. Only 其他地址 is typed; a failed trial has nothing to save |
| Another vendor's key | Known prefixes (`sk-ant-`, `sk-or-`, `AIza`…) are refused in the browser, unsent, with "connect that vendor instead"; any other is refused by the vendor |
| Key to the wrong host | The key is bound to the origins it was entered for, checked on the final URL of each request (`keyMaySend`); a changed address needs the key again |
| Price ten times too low | No price is typed. Points = vendor's price × the relay's discount × one rule; an exception is chosen as a share (half, +20 %, none), so units cannot be confused |
| Free but expensive | 免费 means "from the daily points": one person's cost a day is bounded by those points, whatever the model. Only 不花点数 on a vendor that charges is unbounded; it is never preset and shows the loss a day and one tireless person's maximum |
| A job without a model; a used model vanishing | A choice can be replaced, not emptied (drawing and search have 关闭). Removal *is* replacement and names the Agents on it |
| A model without tools in chat, without sight for looks | Not in the list of that job; also judged by the trial, not only by the catalogue |
| Two changes at once | One lock; each change carries the entries as the page saw them (as `siteModel.set`) |
| A typo in a limit | Limits are not on the pages, except the numbers of c-quota: range, confirmation over 3×, from the next day |
| A vendor drops a model | The list is read daily; a missing or refused model hands over to its stand-in, a mail says so, the card offers the replacement |

Replacing keeps the site model's **id** (Agents store it) and changes the route under it, so nobody's Agent is edited. People then pay the lower of the old and the new price; the site pays any difference, shown before saving; "add it beside the old one" is the preset button when the new one costs more.

## 4. Free models, decided by the operator alone

**Price of zero.** Admission, holds and the queue assume a price above zero. One function `costsNothing(price)` changes: `metering/admit.ts:200` (return class `free` or `memory` with hold 0, before the checks of `:204` and `:212`; the constraint of migrations 012/065 stays true) · the queue, or it waits behind a marked reply: `agents/port-impl.ts:1868` (leave these ids out) · three predictions of admission: `agents/proactive/candidates.ts:167`, `errands/engine.ts:1392`, `errands/limits.ts:331` · `memory/call.ts:118` · `accounts/routes.ts:147` `canStartFreeReply` · others' use counts such a reply as 0, so strangers could use an Agent without end: count the own-key nominal, `metering/others.ts:47-50`. Unchanged because they already work with 0: `pool.ts` `extendRound`, `settle.ts`, `tools/web/hold.ts:209` (a search still needs points; chat goes on without it). What people read: `web/src/pages/Usage.jsx:173` and `:213` ("不花点数 · 12 次回复"), `Messages.jsx:389`, `ModelPicker.jsx:143-149`, `AgentForm.jsx:189-193`, and the used-up sentence `data/errorTexts.js:361-363`, which gets the button 换成不花点数的模型.

**What it may cost, before saving.** Vendor price × the last 7 days' real tokens per reply × the replies that would move; no use yet: "per 100 people with 30 replies each". Always marked 估算. Needs the site's own cost, which is recorded nowhere today: `usage_records.site_cost_micro_usd`, from the route that really answered.

**A zero in the catalogue is not an offer.** models.dev says 0 for GLM-4.7-Flash, and also for Gemma on Google's unpaid tier. 0 is accepted only where our terms file says the offer is usable; else "price not known", and the operator chooses.

**Terms and the notice.** `vendor-terms.json` beside the official addresses: may it serve others, does it train on content, where, limits if published, source, date; for the 14 known vendors, checked by us. Read today for [Z.ai](https://docs.z.ai/legal-agreement/terms-of-use) (2026-12-05): API use for end users allowed, no training on API content; limits only inside the account. *Trains, or forbids others → cannot be given to people* (chats hold other people's words). *Not known → "only me"* until the operator confirms, with a link; stored with name and date. The people's side reads the same published configuration: each model in the picker says who processes it and who stands in; the privacy page's placeholder 「站点模型的服务商名称」 becomes a live list with "since" dates (`GET /api/site/recipients`). A route cannot go live without its notice: they are one row. (One change of the policy's wording, once, by the owner.)

**Busy.** No limit is typed. On 429 the route rests as long as the vendor's `Retry-After` says (else 60 s); after two 5xx or time-outs, 60 s doubling to 10 min; a refused key or model, until changed, tried every 10 min. Meanwhile the **stand-in** answers. It is read where a model is resolved (`models/resolve.ts` `resolveForRun`), so chat, memory and looks all have it; the first failed reply uses today's automatic retry without its wait (a refused key becomes retryable when there is a stand-in, `agents/runs.ts:83`), and no reply changes model halfway. The stand-in must do all the first can, is proposed from another vendor, and is a named recipient from the day it is set. **Who pays:** a run keeps the price it was admitted at (migration 124), so the person pays the chosen model's price, 0 included; the site pays the rest and the card says how much.

## 5. Data

- **153** `site_connections`: vendor, name, address and interfaces (as `providers` + `provider_endpoints`), `key_origins`, sealed key and last 4, the previous key for 24 hours, price factor, listing, learned facts, terms, `audit_id`. Sealed with `sealSiteKey`, bound to `connection:<id>`.
- **153** `site_versions`: append-only; each row is the whole of what the back office says, `{models: {id: entry}, jobs: {job: [first, stand-in]}}`; the last is live. An entry says whom it is for: everybody, only me, no new people, or only a job. 撤回 writes the one before as a new row. Today's `site_model_overrides` is copied in as version 1; its entries are already valid ones.
- **154** site cost on `usage_records`, the vendor's unit price and the answering route on `agent_runs`. **155** `site_traffic` (day, route, job: calls, failures, stood in, tokens, cost, last success, last failure), summed in memory and written every 30 s: health and "today" for services that write no usage row.

**Reading.** `publishSiteModels` grows into `publishSite`: the deployment's list, then entries by id, then new models, producing the same `SiteModel` objects, so `resolveModel` and settlement do not change (stand-ins and the price of zero, §4, are the two exceptions). It builds everything, then assigns in one step. Three things built once at start become live, the way keys already are (`liveDep`, `app.ts:417`): the key slots (`site-keys.ts:223`), the judge (`app.ts:681`), the search and picture engines (`:753-765`). Vendor price, window and abilities are **copied at saving**: a change in the hourly catalogue never changes a price by itself, it shows "厂商改价了，跟着改？". New models use the output limit of people's own ones and at most 200 000 tokens of window (longer contexts cost more per token at some vendors).

**First start after 153.** Both tables are empty but for the copied overrides; the pages show the deployment's routes as they are. 搬进后台 copies a route and its key without typing. A golden test: the same environment with empty tables, and again after moving in, gives a deep-equal `config` and the same request bytes for every job.

**Who.** The owner role; `site.secrets`, `site.models`, `site.numbers` stay the three permissions. **Audit:** commands `site.publish`, `site.undo`, `connection.save / key / retire`; the row has ids and counts, the receipt before → after; keys are in no log, receipt, error, browser storage or fingerprint (the rules of 外部服务). A trial is no command: it runs outside the dispatcher's transaction, which a key test holds for up to 20 s today.

## 6. What is reused

As it is: `providers/guard.ts` (https, public addresses only), `base-url.ts`, `interfaces.ts`, `probe.ts` (`listEntries`, `detect`), `listing-reads.ts`, `hints.ts` and the catalogue, `crypto.ts` (site part), `site_effort_refusals`. **To split out first:** from `store.ts`, the pure half (`parseModels`, `applyListing`, `unlistedOf`, `toolsOf`, `providerInterfaces`) from the SQL that names an owner; from `routes.ts`, detection and listing as functions; `official-endpoints.json` and the address functions of `Providers.jsx` to `app/shared`. `catalog-reduction.ts` starts keeping `cost` (there for 9 726 of 10 166 entries today). The people's page itself (1 966 lines, its own kit) is not reused.

Others, read today: [New API](https://docs.newapi.ai/en/docs/guide/feature-guide/admin/channel) fetches a vendor's models, shows removed ones, disables a failing channel, but leaves priority and weight to the operator; [LiteLLM](https://docs.litellm.ai/docs/routing) rests a failing route and [adds models without a restart](https://docs.litellm.ai/docs/proxy/model_management); [Dify](https://docs.dify.ai/en/use-dify/workspace/model-providers) has a default model per job, and an empty one stops the feature; [Open WebUI](https://docs.openwebui.com/reference/env-configuration/) has one "task model"; [OpenRouter](https://openrouter.ai/docs/guides/privacy/provider-logging) shows each provider's training and retention policy. None joins price, terms and the notice to people.

## 7. What could take the site down

| Danger | Why it cannot |
|---|---|
| A bad row at start | Each entry is checked alone; a bad one gives way to the deployment's, an unreadable whole to all of the deployment's; one log line and a red card. The content of these tables is never a reason not to start |
| A wrong publication while running | Checked whole before commit; if building fails, the list in memory stays. 撤回 is one tap |
| Nothing else helps | `SITE_CONFIG=deployment`: no table of the back office is read, keys included |
| The operator locked out | Login needs none of this; recovery mail falls back to the deployment's key, as now |
| One relay carries everything | The stand-in is proposed from another vendor; one at the same vendor says 同一家：那家坏了会一起停 |
| Own machine on a private address | Refused, as for people: give it a public https address |

**Running cost:** a trial costs under a cent; one small write every 30 s; no new vendor. **The riskiest point:** a trial proves that a model answers, not that it is *good*, and replacing reaches every Agent at once. Hence 先只给我自己试 (offered only to the operator's linked account) beside 给大家用, 撤回, and one switch at a time.

## 8. Slices

| | What ships | Migr. | Lines: code + tests |
|---|---|---|---|
| 1 | 供应商 and the models half of 模型与功能: connect, try, offer, change a key, 撤回, "only me"; memory and look pinned; the split of §6, catalogue prices | 153 | 2 600 + 2 000 |
| 2 | Free by the operator alone: price of zero, estimate and site cost, terms, the live notice | 154 | 1 200 + 1 100 |
| 3 | Jobs, stand-ins, replacing everywhere, health and spend from real traffic | 155 | 1 900 + 1 600 |
| 4 | Search, both picture engines, judgements, mail and push as connections, switched live; 外部服务 goes | – | 1 400 + 1 300 |
| 5 | Mails ("failing since", "over", "a day cost $n"), dropped models, changed vendor prices, the price rule | – | 600 + 500 |

Slice 1 alone ends the JSON, and already names the vendor in the people's model picker; the 15-minute proof and the mail about a new recipient come with it. A model at price zero can be offered from slice 2 on. c-quota merges first (it touches admission and the same admin files).

## 9. Dropped

Priorities, weights, several keys per vendor, more than one stand-in (one is enough to keep talking) · a cap for the whole site (it would stop people who still have points; a mail instead) · typed rate limits, timeouts, temperatures, output limits · following the catalogue's prices automatically · a draft-and-publish step (the trial and 撤回 do its work) · price history (the versions have it) · a page per service · drafting a persona as a job · editing people's own choice of model.

**Three decisions the owner should know:** (1) a vendor that trains on chats or forbids serving others cannot be given to people; (2) replacing a model moves every Agent on it and never raises what its owner pays; (3) password and code once per 15 minutes on these pages.
