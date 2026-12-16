-- Up Migration
-- The line under an Agent's reply names the thinking level its run was sent at (018). When the upstream refused that level
-- and the reply was made without it, the model thought as it does by default: this says so. A flag beside the level, so a
-- page that does not know it still shows the line and what the reply cost.
alter table agent_runs add column reasoning_left_out boolean not null default false;
-- Nothing is learned durably from an upstream's error any more: a refused level is left out for an hour in one process at
-- most (models/gateway.ts `Refusals`). The table 145 made for a site model's refusals goes with what wrote and read it.
drop table site_effort_refusals;

-- Down Migration
create table site_effort_refusals (
  route text not null,
  effort text not null check (effort in ('none', 'low', 'medium', 'high', 'xhigh', 'max')),
  primary key (route, effort)
);
alter table agent_runs drop column reasoning_left_out;
