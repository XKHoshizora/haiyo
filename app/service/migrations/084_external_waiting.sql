-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.6, §2.3 "仅主人 binds every release", §8.3, §8.4; tasks S4 and S4R): the 留言. A
-- call to an external Agent that no act lets run (src/agents/external/authority.ts `partition`) is KEPT here — never refused for it,
-- never lost: its owner is told at once by the site (a stored notice and a content-free push), its sender reads one neutral receipt,
-- and the owner releases it (让它处理, 全部让它处理, a schedule tick) — exactly the calls the owner was shown, named by id — or it
-- expires seven days after it arrived (or when its errand stops listening), its sender told so.
--
-- THE UNIT IS THE CALL (S4R, the root redesign): one row per waiting call, its identity and its expiry fixed at insertion, its state
-- moving forward only. There is no container: what the owner sees as a group (a sender in a place) is computed when the list is read.
-- - `external_waiting`: the calls. waiting → released (a press or a tick named it) | dismissed (忽略) | expired (7 days, or its errand
--   ended); released → converted (its run did not post: a SUCCESSOR row, `retry_of` it, waits in its place under a new id — a press
--   that named the old id finds it spent) | answered (its run posted: the reply message is the evidence) | expired (released but its run
--   not yet made, and its errand ended meanwhile). A call and its successors are one LINEAGE (`root_call_id`): at most one live row.
-- - `external_waiting_notices`: the owner's notices, stored in the send's transaction (its text in the exact copy) — of the Agent's
--   inbox, never of a group (one per sender and Agent per 10 minutes; past six pushed an hour, the fold line).
-- - `external_releases`: each owner's act that released calls (让它处理 or a schedule tick): who, which Agent, which act.
-- - the trigger `external_run_asks_release_evidence` on 083's `external_run_asks`: an `owner_release` / `owner_schedule` row is accepted
--   only for ONE released call of ITS run (the call's own conversation, caller, lane and errand tuple), released by that owner's act.
--
-- Depends on 079 (`errands`) and 083 (`external_run_asks`); nothing of 081 or 082. It changes no other table.
create table external_releases (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  -- `retry`: the owner's 重试 of a run that did not post (runs.ts `retryRun`, S3) took the successors of its calls into the 重试's run
  -- (R2: one path — the successor — for a call offered again).
  act text not null check (act in ('release', 'schedule', 'retry')),
  created_at timestamptz not null default clock_timestamp()
);

create table external_waiting (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals (id) on delete cascade,
  -- The Agent's owner (the principal's) as the call was kept: whose list it is in.
  owner_id uuid not null references principals (id) on delete cascade,
  conversation_id uuid not null references conversations (id) on delete cascade,
  seq bigint not null check (seq > 0),
  -- The call's caller (runs.ts `Caller`): the person behind a relay; null for nobody. With `lane`, the identity its run will have.
  caller_id uuid,
  lane text not null check (lane in ('own', 'others')),
  -- Whose message the call is: a person's, or an Agent's (a relay) — the run's row keeps it (`external_run_asks.via`).
  via text not null check (via in ('human', 'agent')),
  askers uuid[],
  -- Who reads the receipt: the caller, or — when the caller is the Agent's owner (an errand's late report, the owner's own Agent's
  -- relay) or nobody — the person who wrote the message (an Agent's message: its owner).
  receipt_to uuid,
  -- Counted in its caller's minute already when it was made (a run's rows at its offer, calls that waited): counted nothing here.
  converted boolean not null,
  -- The errand turn THIS call is (§2.3 Identity kept: a late report owed to an external Agent), or none — its own, never another's.
  errand_id uuid references errands (id) on delete cascade,
  errand_step text check (errand_step in ('opening', 'extension', 'step', 'answer', 'report')),
  errand_report text check (errand_report in ('interim', 'final', 'late')),
  errand_turn smallint,
  errand_revision integer,
  arrived_at timestamptz not null default clock_timestamp(),
  -- Seven days after it arrived (§2.4's table: the sender's line says "7 天"), DERIVED by the insert trigger from `arrived_at`. Neither
  -- ever changes (R8): nothing renews, shortens or backdates a call.
  expires_at timestamptz not null,
  -- The released call whose run did not post, this row waits in place of: the same call (identity, arrival, expiry) under a new id.
  retry_of uuid unique references external_waiting (id) on delete cascade,
  -- The call's LINEAGE (S4R fix round 1, R1): the first row of the call (its own id), carried by every successor (set by the insert
  -- trigger, never written by anyone). At most one row of a lineage is live — waiting, or released and not settled — whatever message
  -- it refers to: another call of the same message is another lineage and never suppresses a successor.
  root_call_id uuid not null,
  -- `answered` (R2): its run POSTED — read from the run's reply message (durable evidence), whatever status the run's end recorded.
  state text not null default 'waiting' check (state in ('waiting', 'released', 'dismissed', 'expired', 'converted', 'answered')),
  expired_why text check (expired_why in ('days', 'errand')),
  -- The owner's act that released it, and the run it was made part of (none yet: pending, the Agent's run there still active).
  release_id uuid references external_releases (id) on delete cascade,
  run_id uuid references agent_runs (id) on delete set null,
  check ((errand_id is null) = (errand_step is null)),
  check ((state = 'expired') = (expired_why is not null)),
  check (state not in ('released', 'converted', 'answered') or release_id is not null),
  check (state <> 'answered' or run_id is not null),
  check (run_id is null or release_id is not null)
);
-- ONE LINEAGE, ONE LIVE ROW (R1): uniqueness is on the call's lineage, never on the message.
create unique index external_waiting_one_live on external_waiting (root_call_id) where state in ('waiting', 'released');
-- A run's released call at a seq is ONE row: what 084's evidence trigger binds a release's row to.
create unique index external_waiting_run_seq on external_waiting (run_id, seq) where run_id is not null;
create index external_waiting_agent_idx on external_waiting (agent_id, state, arrived_at desc);
create index external_waiting_expiry_idx on external_waiting (expires_at) where state = 'waiting';
create index external_waiting_errand_idx on external_waiting (errand_id) where errand_id is not null;
create index external_waiting_minute_idx on external_waiting (caller_id, arrived_at) where not converted and retry_of is null;
create index external_waiting_receipt_idx on external_waiting (receipt_to, conversation_id);
create index external_waiting_pending_idx on external_waiting (agent_id, conversation_id) where state = 'released' and run_id is null;

-- A row is born waiting, of nobody's release; a successor (`retry_of`) only of a released call RETIRED in the same statement (its state
-- `converted` — the one statement that retires a predecessor inserts its successor: R1), and the same call: every identity column, its
-- arrival and its expiry equal to its predecessor's. Its lineage is its predecessor's; a first row's lineage is its own id.
create function external_waiting_born() returns trigger language plpgsql as $$
begin
  if new.state <> 'waiting' or new.release_id is not null or new.run_id is not null or new.expired_why is not null then
    raise exception 'external_waiting: a call is born waiting' using errcode = 'check_violation';
  end if;
  new.root_call_id := case when new.retry_of is null then new.id else (select p.root_call_id from external_waiting p where p.id = new.retry_of) end;
  -- R8: the expiry is DERIVED from the arrival (whatever the insert gave): seven days after it.
  new.expires_at := new.arrived_at + interval '7 days';
  if new.retry_of is not null and not exists (
       select 1 from external_waiting p
        where p.id = new.retry_of and p.state = 'converted'
          and (p.agent_id, p.owner_id, p.conversation_id, p.seq, p.caller_id, p.lane, p.via, p.askers, p.receipt_to, p.converted,
               p.errand_id, p.errand_step, p.errand_report, p.errand_turn, p.errand_revision, p.arrived_at, p.expires_at)
              is not distinct from
              (new.agent_id, new.owner_id, new.conversation_id, new.seq, new.caller_id, new.lane, new.via, new.askers, new.receipt_to, new.converted,
               new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision, new.arrived_at, new.expires_at)) then
    raise exception 'external_waiting: a successor is the same call as a released one' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger external_waiting_born before insert on external_waiting for each row execute function external_waiting_born();

-- R1: a predecessor is retired (`converted`) only by the statement that inserts its successor — checked at the end of that statement:
-- a call converted with no successor would be a call lost.
create function external_waiting_retired() returns trigger language plpgsql as $$
begin
  if new.state = 'converted' and old.state <> 'converted' and not exists (select 1 from external_waiting s where s.retry_of = new.id) then
    raise exception 'external_waiting: a call is retired only with its successor' using errcode = 'check_violation';
  end if;
  return null;
end $$;
create constraint trigger external_waiting_retired after update on external_waiting deferrable initially immediate
  for each row execute function external_waiting_retired();

-- A call never changes what it is: its identity and lineage are fixed; its arrival and expiry never change at all (R8: nothing renews,
-- shortens or backdates it); its state moves forward only (waiting → released | dismissed | expired; released → converted | answered,
-- or → expired while its run is not made); its release
-- and its run are set once (the run may only be cleared by the run's deletion).
create function external_waiting_forward_only() returns trigger language plpgsql as $$
begin
  if (new.id, new.agent_id, new.owner_id, new.conversation_id, new.seq, new.caller_id, new.lane, new.via, new.askers, new.receipt_to, new.converted,
      new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision, new.retry_of, new.root_call_id)
     is distinct from
     (old.id, old.agent_id, old.owner_id, old.conversation_id, old.seq, old.caller_id, old.lane, old.via, old.askers, old.receipt_to, old.converted,
      old.errand_id, old.errand_step, old.errand_report, old.errand_turn, old.errand_revision, old.retry_of, old.root_call_id) then
    raise exception 'external_waiting: a call''s identity never changes' using errcode = 'check_violation';
  end if;
  if new.arrived_at is distinct from old.arrived_at or new.expires_at is distinct from old.expires_at then
    raise exception 'external_waiting: a call''s arrival and expiry never change' using errcode = 'check_violation';
  end if;
  if new.state <> old.state and not (
       (old.state = 'waiting' and new.state in ('released', 'dismissed', 'expired'))
       or (old.state = 'released' and new.state = 'converted')
       or (old.state = 'released' and new.state = 'answered' and old.run_id is not null)
       or (old.state = 'released' and new.state = 'expired' and old.run_id is null)) then
    raise exception 'external_waiting: a call''s state moves forward only' using errcode = 'check_violation';
  end if;
  if old.release_id is not null and new.release_id is distinct from old.release_id
     or old.release_id is null and new.release_id is not null and not (old.state = 'waiting' and new.state = 'released') then
    raise exception 'external_waiting: a call is released once' using errcode = 'check_violation';
  end if;
  if old.run_id is not null and new.run_id is not null and new.run_id <> old.run_id
     or old.run_id is null and new.run_id is not null and new.state <> 'released' then
    raise exception 'external_waiting: a released call is made part of one run' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger external_waiting_forward_only before update on external_waiting for each row execute function external_waiting_forward_only();

create table external_waiting_notices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  -- The inbox it is of: the Agent's (never a group, which has no identity). A notice can never lose its target.
  agent_id uuid not null references principals (id) on delete cascade,
  -- The person the notice names (the call's `receipt_to`), and where the call was.
  sender_id uuid,
  conversation_id uuid references conversations (id) on delete cascade,
  text text not null,
  pushed boolean not null,
  created_at timestamptz not null default clock_timestamp()
);
create index external_waiting_notices_agent_idx on external_waiting_notices (agent_id, created_at);

-- An owner's release or schedule row on a run: only for ONE released call of THAT run at that seq (`external_waiting_run_seq`) — of the
-- run's Agent, in the row's conversation, of the row's caller and lane, of the call's OWN errand tuple — released by an act of the row's
-- kind signed by the row's signer (S3 left this binding to S4). A 留言 has no revision: S4 writes none (`rev` is not what binds the row).
create function external_run_asks_release_evidence() returns trigger language plpgsql as $$
begin
  if new.kind in ('owner_release', 'owner_schedule') and not (exists (
       select 1 from external_waiting c
         join external_releases rl on rl.id = c.release_id
         join agent_runs r on r.id = new.run_id
        where c.run_id = new.run_id and c.seq = new.seq and c.state = 'released'
          and c.agent_id = r.agent_id and rl.agent_id = r.agent_id and c.conversation_id = new.conversation_id
          and c.caller_id is not distinct from new.caller_id and c.lane = new.lane
          and (c.errand_id, c.errand_step, c.errand_report, c.errand_turn, c.errand_revision)
              is not distinct from (new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision)
          and rl.owner_id = new.authorised_by
          and rl.act = case new.kind when 'owner_release' then 'release' else 'schedule' end)) then
    raise exception 'external_run_asks: a release''s row no release of its run authorised' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger external_run_asks_release_evidence before insert on external_run_asks
  for each row execute function external_run_asks_release_evidence();

-- Down Migration
-- (Every 留言 — the calls, the owner's notices — and the record of each release are lost. Only 084's own objects go: the trigger it put
-- on 083's external_run_asks, and nothing of any other table.)
drop trigger external_run_asks_release_evidence on external_run_asks;
drop function external_run_asks_release_evidence();
drop table external_waiting_notices;
drop table external_waiting;
drop function external_waiting_retired();
drop function external_waiting_forward_only();
drop function external_waiting_born();
drop table external_releases;
