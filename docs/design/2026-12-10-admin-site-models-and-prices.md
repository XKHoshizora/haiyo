# 站点模型 — the site's models and their prices, edited in the back office

Status: design only, for review (2026-12-10). Not built. Builds on `2026-12-07-admin-foundation.md` (the dispatcher, audit, its
"later: a `site_settings` table of declared, writable keys") and `2026-12-09-admin-external-services.md` (keys per use, live at once).
**Status, 2026-12-19:** built and shipped (see `app/service/migrations/155_site_connections.sql`).

**Revision 2026-12-18.** The owner removed the step-up proof because repeated prompts interrupted work and blocked testing.
Operators enter their password and authenticator code at sign-in. Commands use that session until it ends.
The owner still reviews the change, and the service checks the version shown on the page and records the operation.

## What there is today

- **`SITE_MODELS`**, one JSON deployment variable: per model `id`, `label`, `tier` (free | paid), `protocol`, `baseUrl`, `apiKeyEnv`,
  `model`, `inputMicroPerToken` / `outputMicroPerToken` (micro-points per token = points per million tokens), `maxOutputTokens`,
  `contextTokens`, `vision`, `pdf`, `reasoning`, `thinkingSwitch`, `tools`. Checked at start (`config.ts` ~1817-1874): https, no
  credentials, context above output, unique ids, `apiKeyEnv` not a service secret, its key slot fits; `LOOK.model` a vision model.
- **Other prices**, each its own variable: `FREE_DAILY_POINTS`, `IMAGES` (picture price, cost, `priceVersion`, daily fuse),
  `TOOLS.web` (price and cost per search, fuse), `TOOLS.maxPoints`, `MEMORY.freeDailyPoints`, `OTHERS.pointsPerDay`, `JUDGE.dailyLimit`.
- **Who reads the models.** Everything is loaded once into one shared `config`; most readers look at `config.siteModels` at each use:
  `resolveModel`, `GET /api/models` (the catalog people choose from), `assertModelChoice`, the run queue's free-tier list, memory's
  model choice, settlement. Derived once at start: the key slots of 外部服务 (`siteKeyUses`), the picture quotes and fuse
  (`picturesOf`), whether web search is built. Stored ids: `agents.site_model_id`, `accounts.memory_model`, `agent_runs.model`,
  `usage_records.model`, `image_generations.model`. An id that disappears: the run fails `model_gone`, the Agent shows unusable.
- **The money path.** Admission holds the input estimate plus the whole `maxOutputTokens` at the price of the run's start
  (`agent_runs.hold_micro`); settlement prices the tokens with the configuration *as it is then* (`settle.ts:141`) and charges at most
  what was held (`settle.ts:220`). `usage_records` keeps the total, not the unit price. Pictures and searches are priced when held and
  keep it (`image_generations.reserved_micro` + `price_version`; `agent_runs.web_charge_micro`).

## Revision 2 (2026-12-10, after the independent review) — the first slice is prices and shelf, not routes

Codex's review (`REWORK`, eight findings, each checked against the code and true) showed that the first draft let the page change
two different things at once: **what a model costs and whether it is offered** (the owner's everyday need) and **where a model's
calls go** (address, upstream name, key, protocol, limits — a wrong one sends a key to another vendor or silences every Agent). Five
of the eight findings exist only because of the second. So the second is taken out of this slice instead of being fenced in: a
model's route stays in the deployment's `SITE_MODELS`; the page changes four things about a model that is already there.

### The whole of it

```
 SITE_MODELS (deployment: the models and their routes)  +  overrides per model id (back office)  =  the list the site uses
                                                           label · 免费/付费 · the two prices · 上架/下架
```

1. **One row in `site_settings`** (`name = 'site_model_overrides'`, migration 124: `name` primary key, `value jsonb`, `updated_at`,
   `audit_id`): a map from model id to the fields changed for it. A model with no entry is exactly the deployment's. Restoring one
   model removes its entry and touches no other (review §6); a model added to the deployment later simply appears.
2. **下架 hides, it does not remove.** A model off the shelf is not offered when someone picks a model; Agents that already use it go
   on answering. Nothing can be stranded from the page, so there is no "last model" rule and no count to confirm (review §5).
3. **A reply keeps the price it started with.** The two unit prices are written on the run at admission (`agent_runs`, two columns,
   same migration) and settlement uses those, as pictures and searches already keep the price they were held at. A run admitted
   before the columns existed settles as today. A change in the back office therefore reaches only replies that start after it
   (review §2).
4. **Two commands**, the owner's, with the second factor again (they change what people pay): `siteModel.set {id, expected, fields}`
   and `siteModel.clear {id, expected}` (names in the form the proof endpoint accepts, review §1). `expected` is the entry as the
   form opened it; if it has changed since, the command answers "别人刚改过，请重新打开" and changes nothing. Writers take one lock
   on the setting's name — also when the row does not exist yet — and after commit the live list is rebuilt from what is committed,
   not from the command's own copy (review §7; the way 外部服务 already publishes).
5. **What is written down** (review §8): the audit row names the model by a short reference that fits the audit grammar (ids such
   as `vendor/model` do not); the receipt bound to it holds each changed field with its value before and after — prices included —
   for set and for clear.
6. **The page 站点模型**: one row per model — name, 免费/付费, price in and out per million tokens, 上架/下架, and where each value
   comes from (部署配置 / 后台改过 · 恢复). Editing shows old → new for each changed field **and what one ordinary reply would cost
   before and after** (the same example for every model: 2 000 tokens in, 500 out), with one line under a raised paid price: 余额不够
   的人会在回复后欠点数 — the truth of how paid replies settle (review §3). 恢复 is said as it is: from now on; what was already
   charged stays charged.
7. **`models:list`** (the operator's command line) reads the same effective list and says where each price comes from (review §10).

### Not in this slice

- **Adding a model, or changing a model's address, upstream name, key, protocol or limits.** That needs two things this slice does
   not: a call to the exact candidate model before it replaces a working route, and each key bound to the address it was approved
   for (review §4, §5, §9). Its own design when the owner wants to add models without a deployment.
- The other prices (pictures, web search, free daily points): same table, a later slice, as before.
- No price history table, scheduled changes, drafts or caps: one live list, the audit, 恢复.

### Tests

A price changed while a reply runs: that reply settles at its starting price, the next at the new one; a model off the shelf is not
in `GET /api/models` and its Agents still answer; restoring A leaves B's changes; two tabs — the second is told and changes nothing;
a first save with no row yet under two concurrent commands; an id with `/` is audited; the receipt carries before and after; another
role is refused; `models:list` shows the effective price and its source.

---

*(The first draft follows, kept for the record; where it differs from revision 2, revision 2 holds.)*

## The simplest thing that works (first slice: the site models only)

1. **One table**, the foundation's: `site_settings (name primary key, value jsonb, updated_at, audit_id)`, migration 124. Declared
   names only; the first is `site_models`, holding the list in `SITE_MODELS`' own shape. Same pattern as the keys: the table's value
   when there is one, else the variable — an empty table changes nothing.
2. **One check.** The start-up checks of `SITE_MODELS` become one function, used by `loadConfig` and by the commands alike; nothing
   new is checked. A stored list that fails it at start (a later code change) is not used: the variable's is, and one line says so.
3. **Live at the next call.** After commit the command replaces `config.siteModels` on the shared object (one replica, as
   `site_switches` and `site_secrets` already rely on) and has the key slots recomputed, so a model with a new key variable gets its
   row on 外部服务 at once. Building it means confirming every reader holds `config`, not a copy of the list taken at start.
4. **Three commands**, the owner's, `danger: money` (a fresh second factor: they change what people pay):
   - `site_model.save {model}` — adds a model or replaces the one with that `id`. The `id` is not editable (Agents and usage rows
     name it); the first save copies the variable's list in. Audit: the id, the two prices (`micro`), `maxOutputTokens`, `tier`.
   - `site_model.remove {id}` — audit: the id and how many Agents named it (they show unusable, as for a removed id today).
   - `site_models.reset {}` — back to the deployment variable's list, at once (the way out of a bad edit, like 清除).
   One model per command: one row locked and changed, so two tabs cannot overwrite each other's list.
5. **One page, 站点模型**: one row per model (name, 免费/付费, price per million tokens in and out, which key it uses — a link to its
   row on 外部服务), 编辑 / 添加 / 删除, and 恢复为部署配置. The edit dialog shows old → new for every changed number before the proof.

## What stays out, and why

- **Keys** stay on 外部服务: a model names its key's slot, never holds a key.
- **The other prices** (pictures, web search, free daily points, memory, others, judge limit): pictures and search derive their quote
  and fuse once at start, so making them live is more code; they change rarely. Same table, a later slice.
- **No** price history table, scheduled changes, draft/publish step, per-person prices or price caps: one live list, the audit row
  for who changed what and when, and reset for a mistake. Add one only when a real case asks for it.

## What could go wrong with money when a price changes mid-day

- **A reply in flight** was held at the old price and is settled at the new one, capped at the hold: a raise is forgiven up to the
  hold (the site absorbs it, bounded); a cut is charged at the lower price. Nobody pays more than was held. Said, not changed.
- **A typo** (×1000, or 0): the next replies are held at that price — people with small balances are refused, others pay it; a 0 makes
  the model free. The old → new preview and the proof are the guard; the audit row finds it; reset undoes it at once.
- **Reports**: `usage_records` has no unit price, so a day that spans a change cannot be re-priced from the rows; the audit rows give
  each change's time and new prices, which is enough to tell before from after.
- **Tier free ↔ paid** mid-day: runs keep the class recorded at admission; new runs use the new tier. The free daily points stay
  the same number of points, buying fewer or more tokens for the rest of the day.
- **A removed model** while runs are queued or running: they fail `model_gone` or settle as unpriced (0, `estimated`, logged), as
  today. The remove dialog says how many Agents use it.
