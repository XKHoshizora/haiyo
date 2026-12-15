-- Up Migration
-- A reply that posted successfully may give its Agent one more turn. A retry still means a
-- failed call, and has its own clock, attempts and rules for folding later messages. Keep this
-- link separate so that a different worker can take the turn without asking the question again.
alter table agent_runs add column follow_up_of uuid references agent_runs (id) on delete restrict;
create unique index agent_runs_one_follow_up on agent_runs (follow_up_of) where follow_up_of is not null;

-- Down Migration
alter table agent_runs drop column follow_up_of;
