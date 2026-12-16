-- Up Migration
-- An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2). What is kept is the owner's own
-- sentence and a closed rule; at the hour the sentence is put to the Agent again in the same room, as an ordinary reply of the
-- owner's lane. `n` is how the Agent names one of its own to the model ("定时 3"): it never leaves that Agent. Its next moment is
-- counted from the rule, the owner's zone now, when it was set or last came (`from_at`) and the local date it last came (`last_on`);
-- `next_at` keeps that count for the zone it was made in (`zone`, as the owner's account held it), set exactly while the timer is on:
-- the worker reads those rows that are due, or whose owner's zone is no longer the one counted in. A timer is never deleted while its
-- Agent lives: the line under an answer that set it still says what became of it.
create table agent_timers (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals(id) on delete cascade,
  owner_id uuid not null references principals(id) on delete cascade,
  conversation_id uuid not null references conversations(id) on delete cascade,
  n integer not null check (n > 0),
  rule jsonb not null check (jsonb_typeof(rule) = 'object' and rule ->> 'repeat' in ('once', 'daily', 'weekly', 'monthly')),
  what text not null check (char_length(what) between 1 and 60),
  said text not null check (char_length(said) <= 2000),
  said_seq bigint,
  state text not null default 'on' check (state in ('on', 'paused', 'stopped', 'done')),
  -- Why it is not on: paused because its answers went unread; stopped by whom or what. Null while on, and once done.
  why text check (why in ('unread', 'owner', 'member', 'deleted', 'left', 'gone')),
  next_at timestamptz,
  zone text,
  from_at timestamptz not null default now(),
  last_on date,
  last_at timestamptz,
  -- Why the last moment that came did not run, or its reply did not come (the owner's list says it); null once one ran.
  missed text check (missed in ('paused', 'no_model', 'points', 'failed')),
  -- Its answers left unread are counted from here (its making, or the owner's 继续).
  unread_from timestamptz not null default now(),
  created_at timestamptz not null default now(),
  changed_at timestamptz not null default now(),
  unique (agent_id, n),
  check ((state = 'on') = (next_at is not null))
);
create index agent_timers_due on agent_timers (next_at) where state = 'on';
create index agent_timers_room on agent_timers (conversation_id, created_at);
-- One running timer per owner's message (a seq is its room's) and rule: a retry of the reply that set it is the same timer. One that
-- ended holds nothing: the same time may be set again.
create unique index agent_timers_one_per_ask on agent_timers (agent_id, conversation_id, said_seq, rule) where said_seq is not null and state in ('on', 'paused');

-- An Agent's stay in a room ends (removed, left with its owner): its timers there end at that moment, whatever path ended it.
create function stop_timers_of_stay() returns trigger language plpgsql as $$
begin
  update agent_timers set state = 'stopped', why = 'left', next_at = null, changed_at = now()
   where agent_id = new.principal_id and conversation_id = new.conversation_id and state in ('on', 'paused');
  return null;
end
$$;
create trigger timers_stay_ended after update of left_seq on memberships
  for each row when (old.left_seq is null and new.left_seq is not null) execute function stop_timers_of_stay();

-- The run a timer made carries the fact it was made from (the timer, the owner's sentence, when it was said and the moment that
-- came), so a later reply's history shows it as it was, whatever the timer became since. A new cause: the clock, never a message.
alter table agent_runs add column timed jsonb;
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (
  triggered_by in ('human', 'agent')
  or (triggered_by = 'notice' and agent_group_revision is not null)
  or (triggered_by = 'timed' and timed is not null)
);

-- Down Migration
update agent_runs set status = 'cancelled', finished_at = coalesce(finished_at, now()) where triggered_by = 'timed' and status in ('queued', 'running');
update agent_runs set triggered_by = 'human' where triggered_by = 'timed';
alter table agent_runs drop constraint agent_runs_triggered_by_check;
alter table agent_runs add constraint agent_runs_triggered_by_check check (
  triggered_by in ('human', 'agent') or (triggered_by = 'notice' and agent_group_revision is not null)
);
alter table agent_runs drop column timed;
drop trigger timers_stay_ended on memberships;
drop function stop_timers_of_stay();
drop table agent_timers;
