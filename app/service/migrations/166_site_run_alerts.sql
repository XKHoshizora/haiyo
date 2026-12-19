-- Up Migration
-- The minute sweep reads recent site runs whether or not they have diagnostics.
create index agent_runs_site_finished_at on agent_runs (finished_at) where source = 'site' and model is not null;

-- Down Migration
drop index agent_runs_site_finished_at;
