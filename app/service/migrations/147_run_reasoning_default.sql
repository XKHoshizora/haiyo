-- Up Migration
-- The line under an Agent's reply names the thinking level its run was sent at (018). When the upstream refused that level
-- and the reply was made without it, the model thought as it does by default: 'default' says so, instead of a level that
-- was never sent.
alter table agent_runs
  drop constraint agent_runs_reasoning_check,
  add constraint agent_runs_reasoning_check check (reasoning in ('none', 'low', 'medium', 'high', 'xhigh', 'max', 'default'));

-- Down Migration
-- Code from before 147 knows no 'default': those replies show no line under them.
update agent_runs set reasoning = null where reasoning = 'default';
alter table agent_runs
  drop constraint agent_runs_reasoning_check,
  add constraint agent_runs_reasoning_check check (reasoning in ('none', 'low', 'medium', 'high', 'xhigh', 'max'));
