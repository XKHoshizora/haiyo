-- Up Migration
-- A group is its conversation. There is deliberately no pair here: an errand and a friendship between two of the members can come
-- and go without ever opening or closing the group. Memberships give both the Agent and its owner the ordinary visibility boundary.
create table agent_groups (
  conversation_id uuid primary key references conversations (id),
  revision integer not null default 1,
  waiting uuid[] not null default '{}' check (cardinality(waiting) <= 500),
  judged_seq bigint not null default 0,
  turn_at timestamptz,
  redraft boolean not null default false,
  fused boolean not null default false
);
create index agent_groups_due_idx on agent_groups (turn_at) where turn_at is not null;
-- A stop belongs to this stay, not to the Agent's profile or to any of its friendships.
alter table memberships add column group_stopped boolean not null default false;
alter table agent_runs add column agent_group_revision integer;
create unique index agent_runs_one_group_turn on agent_runs (conversation_id)
  where agent_group_revision is not null and status in ('queued', 'running');
create index agent_runs_group_owner on agent_runs (owner_id) where agent_group_revision is not null;

-- Down Migration
-- A server before 128 cannot supervise these conversations or include their charges in the share. Never silently orphan them.
do $$
begin
  if exists (select 1 from agent_groups) then
    raise exception '128 cannot be undone while Agent groups are kept';
  end if;
end $$;
alter table agent_runs drop column agent_group_revision;
alter table memberships drop column group_stopped;
drop table agent_groups;
