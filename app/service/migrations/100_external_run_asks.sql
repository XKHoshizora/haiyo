-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.3, ruling C; task S3, fix rounds 2 and 3): WHO authorised an external Agent's run,
-- and WHAT it is asked to answer, kept as ONE row per sequence the run is asked — never as arrays or flags on the run, re-derived here
-- and there. Each row names exactly one authority: an owner's act (`owner_*`, `authorised_by` the owner of the run's Agent — the
-- principal's owner, never a column the caller's path filled in) or the standing it was written under (`key`: a key the self-check saw,
-- in the full form; `hosted`: a hosted assistant the vendor pays for). Whether a row may run NOW is decided in one place only
-- (src/agents/external/authority.ts `partition`); every path only creates, copies or moves rows.
--
-- Three tables, all INSERT-ONLY (never updated, never deleted but with what they belong to):
-- - `external_run_asks`: a run's rows.
-- - `external_run_asks_left`: a row that LEFT its run at an offer (it became a 留言): the run keeps it as history, and no path reads it
--   as asked any more (a re-offer, a 重试, an interjection's copy).
-- - `external_deferred_asks`: the row of a call that waits (`deferred_calls`), its kind fixed as the call was accepted — the call is
--   decided at its dequeue by that kind, never by one reconstructed then.
-- The triggers below are the checks no writer can bypass.
--
-- Depends on nothing but 078 (`deferred_calls`) and 079 (errand columns of `agent_runs`, `errands`). It creates nothing on any other
-- table: `agent_runs.offered_at` (read by the offer and the fold rule) is the external Agents' own migration's (S1's, 081 on its branch).
create table external_run_asks (
  run_id uuid not null references agent_runs (id) on delete cascade,
  conversation_id uuid not null,
  seq bigint not null check (seq > 0),
  -- The revision it was shown at (a 留言 item's, an errand's); null for a message.
  rev integer check (rev is null or rev >= 0),
  kind text not null check (kind in ('owner_message', 'owner_errand', 'owner_release', 'owner_retry', 'owner_schedule', 'owner_interjection', 'key', 'hosted')),
  -- The person whose act it is: for every owner's act the owner of the run's Agent (the trigger); none for a standing.
  authorised_by uuid,
  -- Whose call this sequence is (the run's identity: `agent_runs.caller_id`, `lane`), and whose message it is: a person's or an
  -- Agent's (a relay) — what the reduced forms read (only the owner's own words run there).
  caller_id uuid,
  lane text not null check (lane in ('own', 'others')),
  via text not null check (via in ('human', 'agent')),
  -- The errand turn it belongs to (the run's), or none.
  errand_id uuid,
  errand_step text check (errand_step in ('opening', 'extension', 'step', 'answer', 'report')),
  errand_report text check (errand_report in ('interim', 'final', 'late')),
  errand_turn smallint,
  errand_revision integer,
  created_at timestamptz not null default now(),
  primary key (run_id, seq),
  check ((kind in ('key', 'hosted')) = (authorised_by is null)),
  check ((errand_id is null) = (errand_step is null)),
  -- Null-safe: an interjection's row on an ordinary run (no errand step) is refused too.
  check (kind <> 'owner_interjection' or errand_step is not distinct from 'answer'),
  -- The owner's message is a person's message.
  check (kind <> 'owner_message' or via = 'human')
);
create index external_run_asks_conversation_idx on external_run_asks (conversation_id, seq);

create table external_run_asks_left (
  run_id uuid not null,
  seq bigint not null,
  left_at timestamptz not null default now(),
  primary key (run_id, seq),
  foreign key (run_id, seq) references external_run_asks (run_id, seq) on delete cascade
);

create table external_deferred_asks (
  agent_id uuid not null,
  conversation_id uuid not null,
  message_seq bigint not null,
  kind text not null check (kind in ('owner_message', 'key', 'hosted')),
  authorised_by uuid,
  primary key (agent_id, conversation_id, message_seq),
  foreign key (agent_id, conversation_id, message_seq) references deferred_calls (agent_id, conversation_id, message_seq) on delete cascade,
  check ((kind in ('key', 'hosted')) = (authorised_by is null))
);

create function external_run_asks_guard() returns trigger language plpgsql as $$
declare
  r record;
  owner uuid;
begin
  if tg_op = 'UPDATE' then
    raise exception 'external_run_asks: a row is never changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'DELETE' then
    -- Only with its run (the cascade runs after the run's row is gone).
    if exists (select 1 from agent_runs where id = old.run_id) then
      raise exception 'external_run_asks: a row goes only with its run' using errcode = 'check_violation';
    end if;
    return old;
  end if;
  select a.id, a.agent_id, a.status, a.error, a.owner_retry, a.created_at, a.conversation_id, a.caller_id, a.lane,
         a.errand_id, a.errand_step, a.errand_report, a.errand_turn, a.errand_revision
    into r from agent_runs a where a.id = new.run_id;
  if not found then
    raise exception 'external_run_asks: no such run' using errcode = 'foreign_key_violation';
  end if;
  if new.conversation_id <> r.conversation_id or new.caller_id is distinct from r.caller_id or new.lane is distinct from r.lane then
    raise exception 'external_run_asks: not the run''s conversation, caller or lane' using errcode = 'check_violation';
  end if;
  if (new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision)
     is distinct from (r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision) then
    raise exception 'external_run_asks: not the run''s errand turn' using errcode = 'check_violation';
  end if;
  if new.kind not like 'owner\_%' then
    return new;
  end if;
  -- An owner's act: signed by the owner of the run's Agent (the principal's), and bound to the act itself where the act is on record.
  select p.owner_id into owner from principals p where p.id = r.agent_id;
  if new.authorised_by is distinct from owner then
    raise exception 'external_run_asks: an owner''s act signed by someone else than the Agent''s owner' using errcode = 'check_violation';
  end if;
  if new.kind = 'owner_message'
     and not exists (select 1 from messages m where m.conversation_id = new.conversation_id and m.seq = new.seq and m.sender_id = owner) then
    raise exception 'external_run_asks: an owner''s message the owner did not send' using errcode = 'check_violation';
  end if;
  if new.kind = 'owner_errand'
     and not exists (select 1 from errands e where e.id = r.errand_id and e.owner_id = owner and r.agent_id in (e.initiator_id, e.target_id)) then
    raise exception 'external_run_asks: an owner''s errand the owner did not start' using errcode = 'check_violation';
  end if;
  if new.kind = 'owner_retry' and not r.owner_retry then
    raise exception 'external_run_asks: an owner''s 重试 on a run that is none' using errcode = 'check_violation';
  end if;
  if new.kind = 'owner_interjection' and not (
       -- The act itself, on the answer it cancelled: the owner's message.
       (r.status = 'cancelled' and r.error = 'owner_spoke'
        and exists (select 1 from messages m where m.conversation_id = new.conversation_id and m.seq = new.seq and m.sender_id = owner))
       -- Its replacement's copy: a cancelled predecessor of the same Agent and turn carries the act, AND was itself asked this very
       -- (seq, revision) pair (a row of it that did not leave it): the act authorises exactly what it replaces, pair by pair — never a
       -- message written in between.
       or exists (select 1 from agent_runs c join external_run_asks q on q.run_id = c.id and q.seq = new.seq and q.rev is not distinct from new.rev
                   where c.agent_id = r.agent_id and c.conversation_id = r.conversation_id and c.id <> r.id
                     and c.status = 'cancelled' and c.error = 'owner_spoke' and c.created_at <= r.created_at
                     and c.lane = r.lane and c.caller_id is not distinct from r.caller_id
                     and c.errand_id = r.errand_id and c.errand_step = r.errand_step and c.errand_report is not distinct from r.errand_report
                     and c.errand_turn is not distinct from r.errand_turn and c.errand_revision is not distinct from r.errand_revision
                     and exists (select 1 from external_run_asks k where k.run_id = c.id and k.kind = 'owner_interjection')
                     and not exists (select 1 from external_run_asks_left l where l.run_id = q.run_id and l.seq = q.seq))) then
    raise exception 'external_run_asks: an interjection''s row with no act it replaces' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger external_run_asks_guard before insert or update or delete on external_run_asks
  for each row execute function external_run_asks_guard();

-- The two companion tables: never changed; deleted only with what they belong to (their parent row is gone first in a cascade).
create function external_asks_insert_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    raise exception '%: a row is never changed', tg_table_name using errcode = 'check_violation';
  end if;
  if tg_table_name = 'external_run_asks_left' then
    if exists (select 1 from external_run_asks where run_id = old.run_id and seq = old.seq) then
      raise exception 'external_run_asks_left: a row goes only with its run' using errcode = 'check_violation';
    end if;
  elsif exists (select 1 from deferred_calls where agent_id = old.agent_id and conversation_id = old.conversation_id and message_seq = old.message_seq) then
    raise exception 'external_deferred_asks: a row goes only with its call' using errcode = 'check_violation';
  end if;
  return old;
end $$;

create trigger external_run_asks_left_guard before update or delete on external_run_asks_left
  for each row execute function external_asks_insert_only();
create trigger external_deferred_asks_guard before update or delete on external_deferred_asks
  for each row execute function external_asks_insert_only();

-- A waiting call's owner's message: signed by the Agent's owner, who sent it.
create function external_deferred_asks_check() returns trigger language plpgsql as $$
begin
  if new.kind = 'owner_message' and not exists (
       select 1 from principals p join messages m on m.conversation_id = new.conversation_id and m.seq = new.message_seq and m.sender_id = p.owner_id
        where p.id = new.agent_id and p.owner_id = new.authorised_by) then
    raise exception 'external_deferred_asks: an owner''s message the Agent''s owner did not send' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger external_deferred_asks_check before insert on external_deferred_asks
  for each row execute function external_deferred_asks_check();

-- Down Migration
-- (Who authorised each external run, what it was asked, what left it, and the kinds of the calls waiting are lost. Only 100's own
-- objects go: nothing of `agent_runs` or `deferred_calls` changes.)
drop table external_deferred_asks;
drop table external_run_asks_left;
drop table external_run_asks;
drop function external_deferred_asks_check();
drop function external_asks_insert_only();
drop function external_run_asks_guard();
