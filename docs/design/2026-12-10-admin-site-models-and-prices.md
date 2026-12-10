# 站点模型 — the site's models and their prices, edited in the back office

Status: design only, for review (2026-12-10). Not built. Builds on `2026-12-07-admin-foundation.md` (the dispatcher, audit, its
"later: a `site_settings` table of declared, writable keys") and `2026-12-09-admin-external-services.md` (keys per use, live at once).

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
