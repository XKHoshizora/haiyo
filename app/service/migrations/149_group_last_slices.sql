-- Up Migration
-- A creator can take a person out of a group and leave that person's Agents in it. The owner then watches, as
-- after leaving alone, but did not choose it: being seated again takes somebody's invitation, not their own tap.
-- The seat itself cannot say which of the two happened.
alter table memberships add column removed boolean not null default false;
-- The same four facts START keeps for a friendship (113): since when the group has been quiet (its last text, or the
-- last look at it), how often a look has since found nothing to say, and one worker's lease. Null is not due at all:
-- somebody asked for quiet, and only a person writing again ends that. Every group already here is quiet from now.
alter table agent_groups
  add column start_due_at timestamptz default now(),
  add column start_backoff integer not null default 0 check (start_backoff >= 0),
  add column start_lease_until timestamptz,
  add column start_lease_token uuid;
create index agent_groups_start_idx on agent_groups (start_due_at) where start_due_at is not null;

-- Down Migration
-- An opener still waiting for its turn goes, with what made it: the code before this has no such turn.
update agent_groups g
   set waiting = array(select w from unnest(g.waiting) with ordinality u (w, i) where g.causes -> w::text ->> 'why' is distinct from 'start' order by i),
       causes = (select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from jsonb_each(g.causes) e (k, v) where v ->> 'why' is distinct from 'start')
 where exists (select 1 from jsonb_each(g.causes) e (k, v) where v ->> 'why' = 'start');
alter table agent_groups drop column start_lease_token, drop column start_lease_until, drop column start_backoff, drop column start_due_at;
alter table memberships drop column removed;
