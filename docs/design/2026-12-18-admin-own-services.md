# Haiyo's own services in the back office (slice 4) · 2026-12-18

Continues [2026-12-16-admin-models-and-services.md](2026-12-16-admin-models-and-services.md) §8 slice 4. A proposal was drafted from the code (GPT-6.3 Astra, read only) and then cut against the principles: what follows is the cut version, and "Dropped" says what went and why.

## What the operator gets

Under 模型与功能 → **Haiyo 自己要用的**, three more rows, each with 换, changed without a restart:

| Row | 换 offers | Stored |
|---|---|---|
| 联网搜索 | the engines the code has (Exa, DeepSeek), or 关闭 | `{engine}` |
| 画图 | a connection of 供应商 that speaks the OpenAI pictures interface, and a model name | `{connection, model}` or 关闭 |
| 照着图片画 | the same, or Google's own interface with its key | `{engine, connection?, model}` or 关闭 |

Saving first makes ONE cheap call with the choice (the test `secret.test` makes today) and refuses when the vendor refuses or cannot be reached: a choice that does not work is never saved. An engine with no cheap call (Exa) is saved with 「没法先试，保存后看下面的状态」.

Three things are **not** choices and stay one key each: 小判断 (the model is calibrated: another model is another product), 发邮件, 手机推送. Their rows, and the keys of the search engines, move to the bottom of 供应商 as **其他密钥**, exactly as 外部服务 shows them today (更换 / 清除 / 测试). 外部服务 then has nothing left and goes; its address redirects to 供应商.

## Data

`site_versions` body gains an optional top-level `services: {web?, image?, imageEdit?}`. Absent, or a use absent: the deployment's configuration, as today. No migration. `site_secrets` rows keep their slots.

An older process ignores `services` when it reads. An older process that WRITES a version would drop it, so part 1 ships readers and writers that carry it with nothing able to set it; the command that sets it ships in part 2, when no older process is left.

## Live

`publishSite` (startup, after a commit, on a page read) already swaps models; it also rebuilds the search engine and the two picture clients from `services` over the deployment's configuration. A call in flight keeps what it started with. A `services` entry that cannot be built (its connection was removed) is ignored for that use, the deployment's is used, and the row says so.

## What cannot go wrong

- **Lockout.** Mail and push are untouched: a cleared key falls back to the deployment's, as today. Nothing here can stop a setup link.
- **A key shown.** No new place holds a key: pictures use a connection's key, search and the rest use `site_secrets` as today.
- **People's words to somebody new.** A search engine or picture vendor that was not a recipient before is one now: the existing new-recipient mail and the list of `/api/site/recipients` cover it (the list gains the search and picture vendors if it lacks them). Exa is already in use; a vendor that trains is allowed and marked (owner, 2026-12-17).

## Dropped

Judge channels as an order to choose · generated vendor rows for search and judge endpoints (they are not model connections; bending them into one is the patch) · a mail to every owner when search changes (the recipients list is the notice) · prioritised setup mail and a second mail route (nothing here touches mail) · a new price for pictures (the number in 每日额度 stays) · a third build part.

## Build

1. **Service** (~600 lines + tests): `services` read, carried by every writer, built live; health of the three rows from what is recorded. Nothing sets it yet. Tests: site-config, site-config-golden, admin-site (a version written by restore and by every command keeps `services`), live swap of search and both picture clients, a broken entry falls back.
2. **Commands and pages** (~700 lines + tests): `service.set {use, choice, expected}` with its trial; the three rows and their 换; 其他密钥 on 供应商; 外部服务 removed and redirected; recipients list. Tests: admin-site, site-pages, services → vendors, site-recipients.
