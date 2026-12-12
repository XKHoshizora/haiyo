-- Up Migration
-- A reply's own estimates and counts. Null throughout the run, also when the worker went away after settlement, and
-- again after thirty days. There is no work to resume and nothing to backfill.
alter table agent_runs add column diagnostics jsonb;
create index agent_runs_diagnostics_expiry on agent_runs (finished_at) where diagnostics is not null;

-- Down Migration
alter table agent_runs drop column diagnostics;
