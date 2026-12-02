-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.1, §2.7 ruling F; task S6): what an external Agent's run is ADMITTED as. An external
-- Agent's reply is produced by its owner's own product, never by a site model: admission (src/agents/external/admit.ts `admitExternal`)
-- marks the run `source = 'external'`, no model, nothing held or charged, and persists the run's BILLING — what pays the product for it:
-- `subscription` (the owner's subscription), `key` (the owner's own API key) or `vendor` (a hosted assistant's vendor). The one counting
-- rule (src/metering/others.ts `countsNominalSql`) reads it: a chain of others' calls counts the nominal 6 points when its source is
-- `provider`, or `external` with its billing `key` or `vendor`; a subscription's never.
--
-- Only `agent_runs` changes, and only so that such a row can exist: the column `billing` (set exactly on an external run), and the two
-- checks that knew only `site` and `provider` (`agent_runs_source_check`, `agent_runs_model_with_source`). Every row that exists today
-- stays valid as it is. Written so that S1's migration of the external Agents (081 on its branch) may add the same column before it:
-- `add column if not exists`, each check dropped by name before it is made.
alter table agent_runs add column if not exists billing text;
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

-- Down Migration
-- (Which external runs were admitted, and on what billing, is lost: those runs are left as never admitted — `source`, `billing` cleared —
-- so the nominal they counted toward their owner's number for others' use today is no longer counted. Nothing else changes.)
update agent_runs set source = null, billing = null where source = 'external';
alter table agent_runs
  drop constraint agent_runs_model_with_source,
  drop constraint agent_runs_source_check,
  drop constraint agent_runs_billing_external,
  drop constraint agent_runs_billing_check;
alter table agent_runs
  add constraint agent_runs_source_check check (source in ('site', 'provider')),
  add constraint agent_runs_model_with_source check ((source is null) = (model is null));
alter table agent_runs drop column billing;
