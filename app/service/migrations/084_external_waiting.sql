-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.6, §2.3 "仅主人 binds every release", §8.3, §8.4; task S4): the 留言. A call to an
-- external Agent that no act lets run (src/agents/external/authority.ts `partition`) is KEPT here — never refused for it, never lost:
-- its owner is told at once by the site (a stored notice and a content-free push), its sender reads one neutral receipt, and the owner
-- releases it (让它处理, 全部让它处理, a schedule tick) — exactly the items shown at the revisions shown — or it expires after seven
-- days (or when its errand stops listening), its sender told so.
--
-- Five tables and one trigger:
-- - `external_waiting`: an item — one OPEN item per (Agent, conversation, sender, lane, errand); a call for an open item is APPENDED to
--   it (revision + 1). `seqs` the newest 20 calls (older ones stay in the history the Agent is shown).
-- - `external_waiting_calls`: every call an item ever took, with the revision it came at: what a release at revision r authorises is
--   the item's calls of revision ≤ r (newest 20); `converted` a call counted in its caller's minute already when it was made.
-- - `external_waiting_notices`: the owner's notice of each new item, stored in the send's transaction (its text in the exact copy), and
--   whether it is pushed (one push per sender and Agent per 10 minutes, six per Agent per hour; past six, the fold line).
-- - `external_releases`, `external_release_items`: each release (the owner's act: 让它处理 or a schedule tick) and exactly what it
--   authorised per item (revision, seqs) and the run it made — the evidence an `owner_release` / `owner_schedule` row is bound to.
-- - the trigger `external_run_asks_release_evidence` on 083's `external_run_asks`: such a row is accepted only for a (seq, revision) a
--   release item of ITS run authorised, signed by that release's owner, of the matching act.
--
-- Depends on 079 (`errands`) and 083 (`external_run_asks`); nothing of 081 or 082. It changes no other table.
create table external_waiting (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals (id) on delete cascade,
  -- The Agent's owner (the principal's) as the item was made: whose list it is in.
  owner_id uuid not null references principals (id) on delete cascade,
  conversation_id uuid not null references conversations (id) on delete cascade,
  -- The calls' caller (runs.ts `Caller`): the person behind a relay; null for nobody. With `lane`, the identity its run will have.
  sender_id uuid references principals (id) on delete cascade,
  lane text not null check (lane in ('own', 'others')),
  -- The errand turn it keeps (§2.3 Identity kept: a late report owed to an external Agent), or none.
  errand_id uuid references errands (id) on delete cascade,
  errand_step text check (errand_step in ('opening', 'extension', 'step', 'answer', 'report')),
  errand_report text check (errand_report in ('interim', 'final', 'late')),
  errand_turn smallint,
  errand_revision integer,
  -- The newest 20 calls, ascending (§2.6 Overflow).
  seqs bigint[] not null check (cardinality(seqs) between 1 and 20),
  revision integer not null default 1 check (revision >= 1),
  -- open → claimed (released: its run made, or pending while another run of the Agent there is active) → handled (its run posted);
  -- claimed → open again when its run failed (or merged into a newer open item of the same key); open → dismissed (忽略) or expired.
  state text not null default 'open' check (state in ('open', 'claimed', 'handled', 'dismissed', 'expired', 'merged')),
  expired_why text check (expired_why in ('days', 'errand')),
  run_id uuid references agent_runs (id) on delete set null,
  -- The run of its last release that failed: the owner's list shows 重试 on it.
  failed_run_id uuid references agent_runs (id) on delete set null,
  merged_into uuid references external_waiting (id) on delete cascade,
  -- The item its later calls left when it was taken at an older revision (a split): an owner's alert that named that item, not yet sent,
  -- goes to the part still waiting (push/notify.ts follows this line), and the notices those calls caused moved with them.
  split_from uuid references external_waiting (id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  -- Seven days after its newest call: the sender's expiry line is true of every call it holds.
  expires_at timestamptz not null,
  check ((errand_id is null) = (errand_step is null)),
  check ((state = 'expired') = (expired_why is not null)),
  check ((state = 'merged') = (merged_into is not null))
);
-- REVISIONS NEVER GO BACK: for one item, a revision number names ONE content for ever — `revision` is the highest ever issued (an append,
-- a split, a reopening after a failed run each issue a new, higher one), so a delayed press of an old number can never meet a content
-- the owner was not shown. The table refuses any update that lowers it.
create function external_waiting_revision_never_back() returns trigger language plpgsql as $$
begin
  if new.revision < old.revision then
    raise exception 'external_waiting: a revision never goes back' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger external_waiting_revision_never_back before update of revision on external_waiting
  for each row execute function external_waiting_revision_never_back();
create unique index external_waiting_one_open on external_waiting
  (agent_id, conversation_id, coalesce(sender_id, '00000000-0000-0000-0000-000000000000'::uuid), lane,
   coalesce(errand_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where state = 'open';
create index external_waiting_agent_idx on external_waiting (agent_id, state, created_at desc);
create index external_waiting_run_idx on external_waiting (run_id) where run_id is not null;
create index external_waiting_expiry_idx on external_waiting (expires_at) where state = 'open';
create index external_waiting_errand_idx on external_waiting (errand_id) where errand_id is not null;
create index external_waiting_split_idx on external_waiting (split_from) where split_from is not null;

create table external_waiting_calls (
  item_id uuid not null references external_waiting (id) on delete cascade,
  seq bigint not null check (seq > 0),
  -- The item's revision this call came at (a call merged in from a failed item: the revision of the merge).
  revision integer not null check (revision >= 1),
  -- Whose message the call is: a person's, or an Agent's (a relay) — the run's row keeps it (`external_run_asks.via`).
  via text not null check (via in ('human', 'agent')),
  askers uuid[],
  caller_id uuid,
  lane text not null check (lane in ('own', 'others')),
  -- Who reads the receipt: the caller, or — when the caller is the Agent's owner (an errand's late report, the owner's own Agent's
  -- relay) — the person who wrote the message (an Agent's message: its owner).
  receipt_to uuid,
  -- Counted in its caller's minute already when it was made (a run's rows at its offer, calls that waited): counted nothing here.
  converted boolean not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (item_id, seq)
);
create index external_waiting_calls_minute_idx on external_waiting_calls (caller_id, created_at) where not converted;
create index external_waiting_calls_receipt_idx on external_waiting_calls (receipt_to);

create table external_waiting_notices (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references external_waiting (id) on delete cascade,
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  -- The person the notice names (the first call's `receipt_to`).
  sender_id uuid,
  text text not null,
  pushed boolean not null,
  created_at timestamptz not null default clock_timestamp()
);
create index external_waiting_notices_agent_idx on external_waiting_notices (agent_id, created_at);

create table external_releases (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  act text not null check (act in ('release', 'schedule')),
  created_at timestamptz not null default clock_timestamp()
);

create table external_release_items (
  release_id uuid not null references external_releases (id) on delete cascade,
  item_id uuid not null references external_waiting (id) on delete cascade,
  -- The revision the owner was shown, and exactly the calls of it the act authorises (≤ that revision, newest 20).
  revision integer not null check (revision >= 1),
  seqs bigint[] not null check (cardinality(seqs) between 1 and 20),
  -- What its run is SHOWN (`agent_runs.covers_seq`), apart from what it is asked: through the item's newest call at the press, so a call
  -- that came after the revision shown — still waiting, not asked — stays in the history the Agent reads (§2.3: the ask is narrowed,
  -- never the context).
  covers_seq bigint not null,
  run_id uuid references agent_runs (id) on delete set null,
  check (covers_seq >= all (seqs)),
  primary key (release_id, item_id)
);
create unique index external_release_items_run_idx on external_release_items (run_id) where run_id is not null;

-- An owner's release or schedule row on a run: only for what a release of that run authorised (S3 left this binding to S4) — and only
-- where that release's item IS: the run's Agent (the release's too), the row's conversation, caller, lane and errand TURN (errand, step,
-- report, turn, revision) the item's, the seq one of the item's own calls that it held at the revision released (the call came at that
-- revision or before). A release item linked to a run elsewhere — or of another turn of the same errand — authorises nothing there.
create function external_run_asks_release_evidence() returns trigger language plpgsql as $$
begin
  if new.kind in ('owner_release', 'owner_schedule') and not exists (
       select 1 from external_release_items ri
         join external_releases rl on rl.id = ri.release_id
         join external_waiting w on w.id = ri.item_id
         join agent_runs r on r.id = new.run_id
        where ri.run_id = new.run_id and ri.revision is not distinct from new.rev and new.seq = any(ri.seqs)
          and rl.owner_id = new.authorised_by
          and rl.act = case new.kind when 'owner_release' then 'release' else 'schedule' end
          and rl.agent_id = r.agent_id and w.agent_id = r.agent_id and w.conversation_id = new.conversation_id
          and w.sender_id is not distinct from new.caller_id and w.lane = new.lane
          and (w.errand_id, w.errand_step, w.errand_report, w.errand_turn, w.errand_revision)
              is not distinct from (new.errand_id, new.errand_step, new.errand_report, new.errand_turn, new.errand_revision)
          and exists (select 1 from external_waiting_calls c where c.item_id = w.id and c.seq = new.seq and c.revision <= ri.revision)) then
    raise exception 'external_run_asks: a release''s row no release of its run authorised' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger external_run_asks_release_evidence before insert on external_run_asks
  for each row execute function external_run_asks_release_evidence();

-- Down Migration
-- (Every 留言 — the items, their calls, the owner's notices — and the record of each release are lost. Only 084's own objects go: the
-- trigger it put on 083's external_run_asks, and nothing of any other table.)
drop trigger external_run_asks_release_evidence on external_run_asks;
drop function external_run_asks_release_evidence();
drop table external_release_items;
drop table external_releases;
drop table external_waiting_notices;
drop table external_waiting_calls;
drop table external_waiting;
drop function external_waiting_revision_never_back();
