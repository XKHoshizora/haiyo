-- Up Migration
-- Waiting is ordered by the keeper, but a departure may remove any one member. Key the reason by Agent, never
-- by position. An older waiting place (or run) has no reliable origin: leave it unknown rather than authorise tools.
alter table agent_groups add column causes jsonb not null default '{}'::jsonb;
alter table agent_runs add column group_cause jsonb;
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (
  triggered_by in ('human', 'agent') or (triggered_by = 'notice' and agent_group_revision is not null)
);

-- Down Migration
update agent_runs set triggered_by = 'agent' where triggered_by = 'notice';
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (triggered_by in ('human', 'agent'));
alter table agent_runs drop column group_cause;
alter table agent_groups drop column causes;
