-- Up Migration
-- 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2), on the back office's foundation
-- (docs/design/2026-12-07-admin-foundation.md: "later: a site_settings table of declared, writable keys"):
--  - `site_settings`: one row per setting the back office has changed, under its declared name (the code declares them; the first and
--    only one is `site_model_overrides`: a JSON object from a site model's id to the fields changed for it — label, tier, the two prices,
--    the shelf; src/site-models.ts). `audit_id` names the audit row of the command that wrote it (no foreign key, as `site_secrets` and
--    `balance_ledger` have none: the row is written before its audit row, in the same transaction). A name with no row is the
--    deployment's own value: an empty table changes nothing.
--  - `agent_runs.input_micro_per_token`, `output_micro_per_token`: the two unit prices (micro-points per token) a run on a site model was
--    admitted at, written with its hold; settlement prices its tokens with them, so a price changed while it runs reaches only the
--    replies that start after it. Both or neither; null for a provider's model and for every run admitted before this migration
--    (those settle as before, at the configuration's price at the time).
-- No existing row changes.
create table site_settings (
  name text primary key check (name ~ '^[a-z][a-z0-9_]{0,63}$'),
  value jsonb not null check (jsonb_typeof(value) = 'object'),
  updated_at timestamptz not null default now(),
  audit_id bigint not null
);

alter table agent_runs
  add column input_micro_per_token bigint check (input_micro_per_token is null or input_micro_per_token >= 0),
  add column output_micro_per_token bigint check (output_micro_per_token is null or output_micro_per_token >= 0),
  add constraint agent_runs_admitted_prices_check check ((input_micro_per_token is null) = (output_micro_per_token is null));

-- Down Migration
-- Drops the table: every change the back office made to the site's models (a name, 免费/付费, a price, 下架) is lost, and the site uses
-- the deployment's SITE_MODELS as they are again. The runs forget the prices they were admitted at: one still running settles at the
-- deployment's price when it ends. No other row changes.
alter table agent_runs drop constraint agent_runs_admitted_prices_check;
alter table agent_runs drop column output_micro_per_token, drop column input_micro_per_token;
drop table site_settings;
