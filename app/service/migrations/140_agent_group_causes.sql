-- Up Migration
-- The old reservation was one call. Each measured state names one candidate, so a recovered decision
-- needs the number of calls already paid for, including a reservation made just before this upgrade.
alter table agent_groups alter column judge_reserved drop default;
alter table agent_groups alter column judge_reserved type integer using judge_reserved::integer;
alter table agent_groups alter column judge_reserved set default 0;
-- Waiting is ordered by the keeper, but a departure may remove any one member. Key the reason by Agent, never
-- by position. An older waiting place (or run) has no reliable origin: leave it unknown rather than authorise tools.
alter table agent_groups add column causes jsonb not null default '{}'::jsonb;
-- Only the head can be redrafting. The guard's category is all another worker needs. No draft or matching item is kept.
alter table agent_groups add column redraft_kind text check (redraft_kind in ('verbatim', 'reveals', 'changed'));
alter table agent_runs add column group_cause jsonb;
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (
  triggered_by in ('human', 'agent') or (triggered_by = 'notice' and agent_group_revision is not null)
);

-- Down Migration
alter table agent_groups alter column judge_reserved drop default;
alter table agent_groups alter column judge_reserved type boolean using (judge_reserved > 0);
alter table agent_groups alter column judge_reserved set default false;
update agent_runs set triggered_by = 'agent' where triggered_by = 'notice';
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (triggered_by in ('human', 'agent'));
alter table agent_runs drop column group_cause;
alter table agent_groups drop column redraft_kind, drop column causes;
