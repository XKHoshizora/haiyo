-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.3, ruling C; task S3, fix round 2): WHO authorised an external Agent's run, and
-- WHAT it is asked to answer, kept as ONE row per sequence the run is asked — never as arrays or flags on the run, re-derived here and
-- there. Each row names exactly one authority: an owner's act (`owner_*`, `authorised_by` the run's Agent's owner) or the standing it was
-- written under (`key`: a key the self-check saw, in the full form; `hosted`: a hosted assistant the vendor pays for). Whether a row may
-- run NOW is decided in one place only (src/agents/external/authority.ts `partition`); every path only creates, copies or moves rows.
--
-- Rows are INSERT-ONLY: never updated, never deleted but with their run (`on delete cascade`). The trigger below is the check no writer
-- can bypass: the row belongs to its run's conversation, caller, lane and errand turn; an owner's act is the run's owner's; an
-- interjection attaches only to an errand ANSWER.
--
-- Depends on nothing but 079 (errand columns of `agent_runs`). `offered_at` is the column of the same name in the external Agents'
-- own migration (S1's, numbered 081 on its branch): added here only if absent, so either order of the two holds.
create table external_run_asks (
  run_id uuid not null references agent_runs (id) on delete cascade,
  conversation_id uuid not null,
  seq bigint not null check (seq > 0),
  -- The revision it was shown at (a 留言 item's, an errand's); null for a message.
  rev integer check (rev is null or rev >= 0),
  kind text not null check (kind in ('owner_message', 'owner_errand', 'owner_release', 'owner_retry', 'owner_schedule', 'owner_interjection', 'key', 'hosted')),
  -- The person whose act it is: for every owner's act the run's Agent's owner (the trigger); none for a standing.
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
  check (kind <> 'owner_interjection' or errand_step = 'answer')
);
create index external_run_asks_conversation_idx on external_run_asks (conversation_id, seq);

create function external_run_asks_guard() returns trigger language plpgsql as $$
declare
  r record;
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
  select a.owner_id, a.conversation_id, a.caller_id, a.lane, a.errand_id, a.errand_step, a.errand_report, a.errand_turn, a.errand_revision
    into r from agent_runs a where a.id = new.run_id;
  if not found then
    raise exception 'external_run_asks: no such run' using errcode = 'foreign_key_violation';
  end if;
  if new.conversation_id <> r.conversation_id or new.caller_id is distinct from r.caller_id or new.lane is distinct from r.lane then
    raise exception 'external_run_asks: not the run''s conversation, caller or lane' using errcode = 'check_violation';
  end if;
  if new.kind like 'owner\_%' and new.authorised_by is distinct from r.owner_id then
    raise exception 'external_run_asks: an owner''s act signed by someone else than the run''s owner' using errcode = 'check_violation';
  end if;
  if (new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision)
     is distinct from (r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision) then
    raise exception 'external_run_asks: not the run''s errand turn' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger external_run_asks_guard before insert or update or delete on external_run_asks
  for each row execute function external_run_asks_guard();

-- An external run once offered to its producer takes no more calls (§2.4; the fold rule).
alter table agent_runs add column if not exists offered_at timestamptz;

-- Down Migration
-- (Who authorised each external run, and what it was asked, is lost. At integration with 081 — which owns `offered_at` — the last
-- line goes.)
drop table external_run_asks;
drop function external_run_asks_guard();
alter table agent_runs drop column if exists offered_at;
