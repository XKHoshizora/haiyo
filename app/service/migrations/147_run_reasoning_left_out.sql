-- Up Migration
-- The line under an Agent's reply names the thinking level its run was sent at (018). When the upstream refused that level
-- and the reply was made without it, the model thought as it does by default: this says so. A flag beside the level, so a
-- page that does not know it still shows the line and what the reply cost.
alter table agent_runs add column reasoning_left_out boolean not null default false;

-- Down Migration
alter table agent_runs drop column reasoning_left_out;
