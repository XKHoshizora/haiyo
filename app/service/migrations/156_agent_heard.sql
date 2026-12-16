-- Up Migration
-- A recording goes to an Agent's model once. Whatever brings it back into a later turn (a quote from far
-- above, 重新生成, a retry), the Agent was already given it with a posted answer: this is that one fact,
-- written with the post.
create table agent_heard (
  agent_id uuid not null references principals (id) on delete cascade,
  attachment_id uuid not null references attachments (id) on delete cascade,
  primary key (agent_id, attachment_id)
);
create index agent_heard_attachment on agent_heard (attachment_id);

-- On the owner's own key a reply somebody else caused counts what its calls sending a recording cost at
-- the vendor's list price, when that is more than the nominal: the same column an external run's reported
-- cost is counted from, now also on an in-site run of a provider's model.
alter table agent_runs drop constraint agent_runs_external_cost;
alter table agent_runs add constraint agent_runs_external_cost
  check (external_cost_micro is null or (external_cost_micro >= 0 and source is not null and source in ('external', 'provider')));

-- Down Migration
update agent_runs set external_cost_micro = null where source = 'provider';
alter table agent_runs drop constraint agent_runs_external_cost;
alter table agent_runs add constraint agent_runs_external_cost
  check (external_cost_micro is null or (external_cost_micro >= 0 and source is not distinct from 'external'));
drop table agent_heard;
