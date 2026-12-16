-- Up Migration
-- 供应商 and 模型与功能 in the back office (docs/design/2026-12-16-admin-models-and-services.md, slice 1, with "After review"):
--  - `site_connections`: one row per vendor the site buys models from, connected on the 供应商 page (or a deployment route moved in):
--    its vendor (an id of app/shared/official-endpoints.json — a moved-in route's by its host —, or `other` for 其他地址), its name, the
--    ONE interface it is called through
--    (`protocol`, `base_url`) and the origins its key may go to (`key_origins`), the SLOT its key is kept under in `site_secrets`
--    (always its own, `connection:<id>`: a moved-in route's key is copied there, so two routes of the deployment that read one variable
--    become two connections with a key each — changing one never changes the other), the deployment variable a moved-in route read
--    (`variable`, null for a vendor connected on 供应商: which route it was, never where its key is),
--    the models its vendor listed when it was connected (`listing`: names only), its `revision` (raised by each key change: what a
--    page that saw it sends back, so a second change made meanwhile is refused), and the audit row that wrote it. The key
--    itself is never here: one table holds every key (`site_secrets`), one lookup reads it (src/site-keys.ts). No previous key is kept
--    and there is no price factor (After review, 2). `retired_at`: taken back, nothing of the site calls it.
--  - `site_versions`: append-only; each row is the whole of what the back office says of the site's models and jobs, as JSON
--    `{models: [{id, …entry}], jobs: {memory?, look?}}` (src/site-config.ts); the last row (the highest id) is live, and
--    恢复到这一版 writes an earlier one again as a new row. `audit_id` names the audit row of the command that wrote it (no foreign key: the row is written before its
--    audit row, in the same transaction — as `site_settings` and `site_secrets`).
-- The back office's earlier changes to the deployment's models (`site_settings` `site_model_overrides`, migration 124) are copied in as
-- version 1 — 下架 becomes "no new people" (`audience: no_new`) — and left where they are; nothing reads them from now on. An entry left
-- with nothing to say (only 上架) is not copied. No other row changes.
create table site_connections (
  id uuid primary key,
  vendor text not null check (vendor ~ '^[a-z][a-z0-9_]{0,39}$'),
  name text not null check (length(name) between 1 and 100),
  protocol text not null check (protocol in ('openai_chat', 'openai_responses', 'anthropic', 'gemini')),
  base_url text not null check (length(base_url) between 8 and 1000),
  key_origins text[] not null check (cardinality(key_origins) between 1 and 8),
  slot text not null,
  variable text check (variable is null or variable ~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$'),
  listing jsonb not null default '[]'::jsonb check (jsonb_typeof(listing) = 'array'),
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  retired_at timestamptz,
  audit_id bigint not null,
  check (slot = 'connection:' || id::text)
);

create table site_versions (
  id bigserial primary key,
  body jsonb not null check (jsonb_typeof(body) = 'object'),
  created_at timestamptz not null default now(),
  audit_id bigint not null
);

insert into site_versions (body, audit_id)
select jsonb_build_object(
         'models',
         coalesce(
           (select jsonb_agg(jsonb_build_object('id', e.key) || (e.value - 'shelf') || case when e.value ->> 'shelf' = 'off' then '{"audience":"no_new"}'::jsonb else '{}'::jsonb end order by e.key)
              from jsonb_each(s.value) e
             where jsonb_typeof(e.value) = 'object' and ((e.value - 'shelf') <> '{}'::jsonb or e.value ->> 'shelf' = 'off')),
           '[]'::jsonb),
         'jobs', '{}'::jsonb),
       s.audit_id
  from site_settings s
 where s.name = 'site_model_overrides' and jsonb_typeof(s.value) = 'object';

-- Down Migration
-- Drops both tables: every vendor connected on 供应商 and every change made on 模型与功能 since 153 is lost, and the keys the
-- connections kept under their own slots (`connection:<id>`) are deleted — nothing would read them. A moved-in route's deployment model
-- reads its own slot (`chat_models:<variable>`: the table's row, else the variable) as before; a key typed for it after it was moved in
-- is lost with its connection. The site goes back to the deployment's SITE_MODELS
-- with the 站点模型 changes migration 124 kept (`site_model_overrides`, untouched since 153). No other row changes.
delete from site_secrets where name like 'connection:%';
drop table site_versions;
drop table site_connections;
