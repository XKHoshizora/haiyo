-- Up Migration
-- A group's membership can change while its answer is being written. The worker posting an external answer need
-- not be the one that prepared it. Keep only whether that prompt included the look, never a second copy of it.
-- An earlier run has no such record. The next preparation writes its own answer, including a change back to false.
alter table agent_runs add column group_look_shown boolean not null default false;

-- Down Migration
alter table agent_runs drop column group_look_shown;
