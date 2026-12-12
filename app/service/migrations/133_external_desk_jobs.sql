-- Up Migration
-- One switch per binding. A new pairing never inherits the previous computer's choice (pairing.ts detach). Each change from the
-- computer carries its own increasing counter: the greatest one received wins, so a delayed enable can never land after an off. A
-- detach starts the counter again for the next pairing. The epoch moves with every real change and fences each take, so an old
-- poll cannot hand out a line sent after an off and on. The permission is a fact last reported by DSH, never an admission rule.
alter table external_agents
  add column desk_enabled boolean not null default false,
  add column desk_epoch bigint not null default 0,
  add column desk_counter bigint not null default 0,
  add column desk_mode text check (desk_mode in ('ask','full'));

-- The row itself is the route decision. A fresh owner send stores its one message as usual and freezes the command here, under that
-- conversation lock. No reader of a message, run or envelope reconstructs it. The seq is FIFO even across equal timestamps. A login
-- id deliberately has no FK: removing the login must leave the owner a visible outcome and the computer a stop, never erase the fence.
create table external_desk_jobs (
  agent_id uuid not null references principals(id) on delete cascade,
  owner_id uuid not null references principals(id) on delete cascade,
  conversation_id uuid not null references conversations(id) on delete cascade,
  seq bigint not null,
  request_id text not null check (request_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  login text not null,
  connection_id uuid not null references external_connections(id) on delete cascade,
  generation bigint not null,
  epoch bigint not null,
  topic bigint not null,
  command text,
  state text not null default 'waiting' check (state in
    ('waiting','handed','claimed','stopping','withdrawn','topic','expired','off','signed_out','failed','stopped','uncertain','done')),
  created_at timestamptz not null default clock_timestamp(),
  handed_at timestamptz,
  lease_until timestamptz,
  turn text,
  primary key (agent_id, request_id),
  unique (conversation_id, seq),
  unique (connection_id, agent_id, turn),
  check ((state = 'waiting') = (command is not null))
);
create unique index external_desk_active on external_desk_jobs (agent_id) where state in ('handed','claimed','stopping');
create index external_desk_waiting on external_desk_jobs (agent_id, seq) where state = 'waiting';
create index external_desk_login on external_desk_jobs (login) where state in ('waiting','handed','claimed');
alter table external_desk_turns add column request_id text, add column last_part boolean;
create unique index external_desk_link on external_desk_turns (agent_id, request_id, more) where request_id is not null;

-- Down Migration
-- A handout cannot be recovered from 127's transcript. Do not lose outstanding work or make a receipt replayable by dropping its link.
lock table external_desk_jobs, external_desk_turns in access exclusive mode;
do $$
begin
  if exists (select 1 from external_desk_jobs) or exists (select 1 from external_desk_turns where request_id is not null) then
    raise exception '133 Down refused: desk jobs or linked receipts remain';
  end if;
end $$;
alter table external_desk_turns drop column request_id, drop column last_part;
drop table external_desk_jobs;
alter table external_agents drop column desk_enabled, drop column desk_epoch, drop column desk_counter, drop column desk_mode;
