-- Up Migration
-- A retry gets its own run and the summary job has its own lease. Neither survives as evidence on the
-- next attempt that this reply has spent its one chance. Keep that fact with the original assignment.
alter table agent_runs add column gist_attempted boolean not null default false;

-- Down Migration
alter table agent_runs drop column gist_attempted;
