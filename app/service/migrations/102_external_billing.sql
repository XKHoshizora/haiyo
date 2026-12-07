-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.1, §2.7 ruling F; task S6): what an external Agent's run is ADMITTED as. An external
-- Agent's reply is produced by its owner's own product, never by a site model: admission (src/agents/external/admit.ts `admitExternal`)
-- marks the run `source = 'external'`, no model, nothing held or charged, and persists the run's BILLING — what pays the product for it:
-- `subscription` (the owner's subscription), `key` (the owner's own API key) or `vendor` (a hosted assistant's vendor). The one counting
-- rule (src/metering/others.ts `countsNominalSql`) reads it: a chain of others' calls counts the nominal 6 points when its source is
-- `provider`, or `external` with its billing `key` or `vendor`; a subscription's never.
--
-- `agent_runs` gains the column `billing` (set exactly on an external run), and the two checks that knew only `site` and `provider`
-- (`agent_runs_source_check`, `agent_runs_model_with_source`) admit `external` with no model. `usage_records` likewise (§2.1): an external
-- run is settled at its end like any other (§7 "settle with no usage": src/metering/settle.ts), and its row — cost 0, nothing charged —
-- carries `source = 'external'` and no model. Every row that exists today stays valid as it is. Written so that S1's migration of the
-- external Agents (081 on its branch) may add the same column before it, each check dropped by name before it is made. The column is
-- 102's only when 102 adds it, and that fact is recorded on it (its comment `102_external_billing`): the Down drops it only then (S1, K5).
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'agent_runs'::regclass and attname = 'billing' and not attisdropped) then
    alter table agent_runs add column billing text;
    comment on column agent_runs.billing is '102_external_billing';
  end if;
end $$;
alter table agent_runs
  drop constraint if exists agent_runs_billing_check,
  drop constraint if exists agent_runs_billing_external,
  drop constraint if exists agent_runs_source_check,
  drop constraint if exists agent_runs_model_with_source;
alter table agent_runs
  add constraint agent_runs_billing_check check (billing in ('subscription', 'key', 'vendor')),
  -- Persisted at admission, on an external run only, and on every one of them.
  add constraint agent_runs_billing_external check ((billing is not null) = (source is not distinct from 'external')),
  add constraint agent_runs_source_check check (source in ('site', 'provider', 'external')),
  -- A model on a site or provider run, as before; none on an external one (the site cannot see the product's model).
  add constraint agent_runs_model_with_source check (case when source = 'external' then model is null else (source is null) = (model is null) end);
alter table usage_records
  drop constraint if exists usage_records_source_check,
  drop constraint if exists usage_records_model_with_source;
alter table usage_records
  add constraint usage_records_source_check check (source in ('site', 'provider', 'external')),
  add constraint usage_records_model_with_source check (case when source = 'external' then model is null else (source is null) = (model is null) end);

-- Down Migration
-- (Which external runs were admitted, and on what billing, is lost: those runs are left as never admitted — `source`, `billing` and
-- `admitted_at` cleared — so they count toward nothing any more: neither the nominal of their owner's number for others' use today nor an
-- asker's admitted answers. Their usage rows, which charged nothing, are left as runs settled without reaching a model: `source` null.)
update agent_runs set source = null, billing = null, admitted_at = null where source = 'external';
update usage_records set source = null where source = 'external';
alter table usage_records
  drop constraint usage_records_model_with_source,
  drop constraint usage_records_source_check;
alter table usage_records
  add constraint usage_records_source_check check (source in ('site', 'provider')),
  add constraint usage_records_model_with_source check ((source is null) = (model is null));
alter table agent_runs
  drop constraint agent_runs_model_with_source,
  drop constraint agent_runs_source_check,
  drop constraint agent_runs_billing_external,
  drop constraint agent_runs_billing_check;
alter table agent_runs
  add constraint agent_runs_source_check check (source in ('site', 'provider')),
  add constraint agent_runs_model_with_source check ((source is null) = (model is null));
-- Only what 102 created: the column when its Up added it (its comment says so), never one an earlier migration made.
do $$
begin
  if (select col_description(attrelid, attnum) from pg_attribute where attrelid = 'agent_runs'::regclass and attname = 'billing' and not attisdropped)
     is not distinct from '102_external_billing' then
    alter table agent_runs drop column billing;
  end if;
end $$;
