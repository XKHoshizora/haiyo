# When a site model fails, and when a better one comes · 2026-12-18

Slice 3 of [2026-12-16-admin-models-and-services.md](2026-12-16-admin-models-and-services.md), made simpler. It replaces that page's "Busy" and "Replacing keeps the site model's id" wherever they differ. Second version, after an independent attack (ten findings, nine taken).

## One idea

A site model may have another site model answer in its place:

- `instead` — always (换成另一个模型), by the operator's choice;
- `standIn` — only while the model itself does not answer (备用).

Both are kept **beside** the entries of a version, not inside them: the body gets one more key, `takeovers: {"<id>": {instead?, standIn?}}`. A process from before this change ignores an unknown key of the body, so an overlap during a deploy or a rollback answers with the models as they were and loses nothing. (An old process that *writes* a version drops the key: nobody publishes during a deploy.)

Nobody's Agent, memory choice or job is edited. Taking it back is removing the one declaration.

## Three things kept apart

1. **The choice**: the id an Agent, a memory choice or a job names. `config.siteModels` stays the list of the models *as they are*, each with the two declarations that passed (`instead`, `standIn`: ids). The back office, trials, moving in, audiences and labels of past replies read this list and need no change.
2. **The model called**: `answering(config, id)` — the one function that says it: `instead` when set; else `standIn` while the model rests and the stand-in does not and has its key; else itself. One hop, never two: a takeover points at a model that is itself not replaced, and a model others point at can be replaced, in which case the pointing one is followed to the same end *if the end passes the rule for it*, else it answers for itself. Declarations are never rewritten, so undoing one undoes exactly that one.
3. **The price charged**: `termsOf(choice, called)`.

`models/resolve.ts` is where the three meet: called model's address, key, interface, window, upstream identity and name; the choice's price and pot. Everything learned is keyed by the called model's own id, as today.

## Who may answer for whom: `mayTakeOver(a, b)`

`b` is another model offered to everybody or 不给新的人选; it sees pictures, reads PDFs, hears recordings and uses tools wherever `a` does; no company behind `b` may train on what it is sent, or forbids serving others, unless that already holds for `a`; and **both are 不花点数 or neither is** — for a stand-in and for a replacement. So no Agent that cost nothing ever starts to cost, and no paid model is answered for nothing. When a 不花点数 model has to go, it is given to no new people and its owners choose.

The builder checks the pair again at every build and drops one that no longer passes, with a log line: changing a model from 不花点数 to 付费 therefore ends what points at it instead of charging anybody.

While `b` answers, the person gets what `a` can do, not more: vision, PDFs, recordings and tools are `a`'s (the page has told them what their Agent can see); `b`'s window and output limit.

## What people pay

`b`'s unit prices when **each** of them (input, output, cached input) is no higher than `a`'s; otherwise `a`'s. The pot stays `a`'s. So no unit price rises for anybody; the site pays what is left. A run keeps the price it was admitted at.

The site's own spending (今天花了, and the warning mail) must count the called model's price, not the charged one: `usage_records` already names the model that answered, and `site-spend.ts` reads the charged cost. A migration adds `usage_records.site_cost_micro_usd`, written only where the two differ; the sum reads `coalesce` of it.

## Resting

In memory, by the called model's id, in one small class fed by the gateway at the end of each call to a site model (before `finish` is handed on):

- 429: the vendor's `Retry-After`, between 10 s and 10 minutes; without it 60 s.
- a refused key, or a model the vendor does not serve: 10 minutes.
- two other failures in a row (5xx, no connection, time-out): 2 minutes.
- an answer clears it. A call we stopped, a too long input, a refused field or recording say nothing.

No doubling, no probing. Cleared only when that model's route or key really changed, never by opening a page. Resting only picks the stand-in: a model without one is called as always. Both resting: the model itself is called.

**The reply that meets the failure** is tried again by today's automatic retry. Two changes: when the same choice now resolves to another called model, the retry starts at once instead of after 20 s; and then a refused key or refused model counts as passing, provided the reply had not yet used a tool or posted a word. The attempt is counted as today, so nothing can loop. The errands' own one-time requeue follows the same rule.

Between planning and admission a reply compares the called model and its terms again (the existing stale-plan check), so a takeover withdrawn meanwhile is not used.

## The page (模型与功能)

- A model's drawer: 备用模型 (a list, 不设) and 换成另一个模型. Only models that pass are listed, each with its company and points a reply. No model passing: 「没有能接替它的模型」 and why in half a sentence.
- Replacing says before saving: 「用着 A 的 12 个 Agent 会改由 B 回答，单价不会比现在高，差价由站点付。随时能换回来。」 After it the row of A reads 「已由 B 代替」 with 换回来, and is offered to no new people.
- A stand-in from the same connection: 「同一家：那家坏了会一起停」.
- On top, only while something rests: 「A 现在连不上（14:02 起），正由 B 回答」, or 「…没有备用，大家可能收不到回复」; a refused key says so with 去供应商.

People: the picker says 由 X 处理，出故障时由 Y 处理 (and the training mark if it applies); the companies' notice lists the stand-in with its purposes from the day it is set, jobs included; the mail about a new recipient goes out as for an offer. The editor of an Agent on a replaced model shows 「原来的 A 已换成 B」 whenever it is open. The line under a reply names the model that answered it.

## Not built

Priorities, several stand-ins, load sharing, a health history, probing calls, moving Agents' rows, rewriting declarations, mails about failures (slice 5), a price of zero turning into one that costs.
