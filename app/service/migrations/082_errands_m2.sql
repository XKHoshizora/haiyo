-- Up Migration
-- Errands (托办), milestone 2, step 0 (docs/design/2026-12-01-errands-m2-plan.md, §3 "Migration 082", D13): milestone 1's stopgaps
-- become columns and tables — the card version and the four names (until now `errand_marks` records), the one owed marker a side (now
-- `errand_owed`, one row per obligation), a report's endpoint (`errand_reports.upto_seq`, until now read from its run) — and the thread's
-- milestone-2 counters, the extension rows and the step's basis are added, unused until the lanes write them.
--
-- DEPLOY RULE: stop the single instance AND its workers before this migration (stop → migrate → start the new binary). No two binaries
-- ever run on one schema: the code before 082 reads and writes `errands.initiator_owed` / `target_owed`, which this drops. The same for
-- its Down. It lands only after 081. It runs inside the deploy's one transaction (migrate.ts): nothing here needs to be outside one.

-- 1. The errand's row: the card version (was the `errand-version:<id>` mark's moment, in microseconds), the four names it was asked with
-- (were the `errand-names:<id>:<base64>` mark; null all four = an errand written with none, whose notices read the names now, as before),
-- the routing counters (D2), the far fuse (D3), who is being consulted (D4), and S's endpoint frozen at an ending or settling (D12).
alter table errands
  add column version bigint not null default 0,
  add column owner_name text,
  add column target_owner_name text,
  add column initiator_name text,
  add column target_name text,
  add column unsure_run smallint not null default 0,
  add column initiator_consults smallint not null default 0,
  add column target_consults smallint not null default 0,
  add column initiator_fuse smallint not null default 0,
  add column target_fuse smallint not null default 0,
  add column consulting text check (consulting in ('initiator', 'target')),
  add column fuse text check (fuse in ('turns', 'hours')),
  add column provisional boolean not null default false,
  add column end_seq bigint,
  add constraint errands_names_all_or_none check (
    (owner_name is null) = (target_owner_name is null) and (owner_name is null) = (initiator_name is null)
    and (owner_name is null) = (target_name is null));

-- The version: the mark's moment in microseconds (deliver.ts read it so); 0 for an errand never changed (no mark).
update errands e set version = (extract(epoch from k.at) * 1000000)::bigint
  from errand_marks k
 where k.key = 'errand-version:' || e.id::text;

-- The names: from the errand's names mark (deliver.ts `askNamesOf`: the JSON array [A, B, X, Y], base64, after the key's last colon); a
-- mark that does not read as four strings is passed over, as `askNamesOf` passed it over.
do $$
declare
  r record;
  v json;
begin
  for r in select e.id, k.key from errands e join errand_marks k on starts_with(k.key, 'errand-names:' || e.id::text || ':') order by k.key loop
    begin
      v := convert_from(decode(substr(r.key, length('errand-names:' || r.id::text || ':') + 1), 'base64'), 'UTF8')::json;
      if json_typeof(v) = 'array' and json_array_length(v) = 4
         and (select bool_and(json_typeof(x) = 'string') from json_array_elements(v) x) then
        update errands set owner_name = v ->> 0, target_owner_name = v ->> 1, initiator_name = v ->> 2, target_name = v ->> 3
         where id = r.id and owner_name is null;
      end if;
    exception when others then
      null;
    end;
  end loop;
end $$;
-- Else none: an errand without a (readable) names mark keeps all four null, so that its notices go on reading the names as they are now,
-- as they did before 082 (deliver.ts `noticeWithAskNames` → null; system.ts renders with the names now) — never a snapshot taken here,
-- which a later rename would no longer follow. Down then writes a mark only where there are names: the absence comes back as it was.

-- The fuse counts every counted act of a side (D3); at milestone 1 that is its turns.
update errands set initiator_fuse = initiator_turns, target_fuse = target_turns;

-- 2. What each side owes, one row per obligation (was one ranked marker a side: store.ts `owe`). `revision`: the revision it is owed at
-- (an extension's, the errand's + 1); `upto_seq`: how far in S it is to cover, when that is fixed (D12); `tries`; `refused_at`: a final
-- whose run could not be admitted (D12). The rows live in `errand_obligations`; WHAT IS OWED is the view `errand_owed` over it (section
-- 6, R2S): every obligation not discharged. A report obligation that ends is not deleted but discharged in place, and leaves the view.
-- Once per errand, side and kind while owed (`errand_owed_open`, section 6; a final once for good).
create table errand_obligations (
  id uuid primary key default gen_random_uuid(),
  -- (Only the errand's own delete takes its obligations with it — R2S: nothing in the app deletes an errand; a test harness's clean-up does.)
  errand_id uuid not null references errands(id) on delete cascade,
  side text not null constraint errand_owed_side_check check (side in ('initiator', 'target')),
  kind text not null constraint errand_owed_kind_check check (kind in ('opening', 'rewrite', 'extension', 'step', 'answer', 'interim', 'final', 'late')),
  revision integer not null,
  upto_seq bigint,
  tries smallint not null default 0,
  refused_at timestamptz,
  created_at timestamptz not null default now(),
  -- The target's side owes an answer or a report, never anything else; the initiator's never an answer (store.ts `owe`).
  constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'final', 'late') else kind <> 'answer' end)
);
insert into errand_obligations (errand_id, side, kind, revision)
  select id, 'initiator', initiator_owed, revision + case when initiator_owed = 'extension' then 1 else 0 end from errands where initiator_owed is not null
  union all
  select id, 'target', target_owed, revision from errands where target_owed is not null;
drop index errands_own;
alter table errands drop column initiator_owed, drop column target_owed;

-- 3. An extension of an open thread (D9): revision R + 1, the instruction's seqs in A's own conversation, the delivered report it
-- answers, and how far it got.
create table errand_extensions (
  errand_id uuid not null references errands(id),
  revision integer not null,
  call_seqs bigint[] not null,
  report_id uuid references errand_reports(id),
  state text not null default 'staged' check (state in ('staged', 'passed', 'posted')),
  created_at timestamptz not null default now(),
  primary key (errand_id, revision)
);
create index errand_extensions_unposted on errand_extensions (created_at) where state <> 'posted';

-- 4. A report's endpoint, the seq of S it covered up to: by loaders.ts `reportEndSql`'s rule (the latest report run of its errand, kind
-- and side's Agent begun at or before the row, its `errand_thread_seq`; else the errand's opening message's seq − 1; else 0). Null on a
-- row written later without one: the rule is read then.
alter table errand_reports add column upto_seq bigint;
update errand_reports p set upto_seq = coalesce(
    (select r.errand_thread_seq from agent_runs r
      where r.errand_id = p.errand_id and r.errand_step = 'report' and r.errand_report = p.kind
        and r.agent_id = case when p.side = 'initiator' then e.initiator_id else e.target_id end
        and r.started_at <= p.created_at
      order by r.started_at desc, r.id desc limit 1),
    (select o.seq from messages o where o.conversation_id = e.conversation_id and o.sender_id = e.initiator_id
        and o.client_txn = 'errand:' || e.id::text || ':opening') - 1,
    0)
  from errands e
 where e.id = p.errand_id;

-- 5. The basis a step was generated from (D6), and a delivery's number wide enough for a message seq of S (D4: `asks_you` linked to the
-- S message it is about).
alter table agent_runs add column errand_basis text;
alter table errand_deliveries alter column n type bigint;

-- 6. R1S, R2S (D12, "a report obligation is discharged only by its report or a recorded refusal that tells its owner"), made by the
-- table. A REPORT OBLIGATION BY D12 is a `final` or a `late` row with a fixed endpoint (`upto_seq` not null; milestone 1 never fixes one, so
-- none of its rows is one and none of its statements reaches a trigger's body here).
--
-- THE KEY. Each report obligation has a DELIVERY KEY, `delivery_key`, fixed by its errand, side, kind and endpoint as it becomes one
-- (`errand_owed_key`, a generated column: it cannot be written, and the endpoint it is made of never moves): `errand:<errand>:report:
-- <side>-<kind>:<upto_seq>`. What tells its owner carries that key, by equality:
--   * its report's message: the report's outbox row is bound to the obligation (`errand_deliveries.owed_key` = the key, written by the
--     report's post) and the message the outbox stores for it has that key as its `client_txn` (deliver.ts `messageOf`);
--   * a refusal's line: the `line` outbox row written FOR it carries the key (`errand_deliveries.owed_key`; composite foreign keys below).
--
-- NO DELETE, A POINTER. A report obligation is never deleted when it ends: it is DISCHARGED in place, by an update that sets exactly one of
--   * `report_message_id` — the report's STORED message (messages.id): the report named before (`report_id`), its outbox row bound to this
--     key, delivered as that message, which has this key as its `client_txn`, by that side's Agent in that side's owner's own conversation
--     with it (deliver.ts `storeDelivery`, in the transaction that stores it); or
--   * `refusal_line_id` — the refusal's line once STORED: the line the refusal named (`line_id`, written for this key), its message stored,
--     its `client_txn` that line's own (`errand:<errand>:line:<code>:<n>`), by that side's Agent in its owner's own conversation with it
--     (deliver.ts `storeDelivery` again: a refusal tells its owner when its line is in the owner's chat, not when it is queued).
-- A pending outbox row is never evidence. Both pointers are foreign keys, at most one is set, each points at one obligation only (unique),
-- and once set neither the pointer nor what it was checked against (the refusal, the line, the report) ever changes. A discharged row
-- leaves the view `errand_owed` (what is owed): every reader of what is owed reads the view. A refused final, discharged by its told line,
-- stays a row of `errand_obligations` — its owner's press reads it there (store.ts `queueSummary`).
--
-- Before its discharge an obligation is NAMED by what will discharge it, each checked as it is named:
--   * its report: `report_id` set to a report row of its errand, side and kind whose endpoint (`upto_seq`) reaches the obligation's, with a
--     `report` delivery of it to that side's owner — no run takes it then (store.ts `takeOwed`);
--   * a refusal: `refused_at` set together with `line_id`, the `line` delivery to that side's owner written for this key.
-- A DELETE of a report obligation — undischarged or discharged — is refused outright, except the errand's own cascade (its errand gone: the
-- only delete of an errand is a test harness's clean-up, tests/helpers/harness.ts). Anything else — a change of its id, errand, side, kind,
-- revision or fixed endpoint, a report or line taken back or swapped, a refusal naming no line or another obligation's, a discharge without
-- its stored evidence or with another key — is refused ("a report obligation ends only by its report or a told refusal"). A row that
-- BECOMES one (its endpoint fixed, or its kind changed, in an update) is checked the same way in that update. TRUNCATE of the table is
-- refused by a statement trigger, whatever names it, while it holds any report obligation (a trigger cannot tell a harness's clean-up from
-- any other statement); empty of them, it loses nothing: a suite's reset deletes its errands first (their cascade), then truncates.
create function errand_owed_key(p_errand uuid, p_side text, p_kind text, p_upto bigint) returns text language sql immutable parallel safe as $$
  select case when p_kind in ('final', 'late') and p_upto is not null
              then 'errand:' || p_errand::text || ':report:' || p_side || '-' || p_kind || ':' || p_upto::text end
$$;
-- The key a `line` or `report` outbox row was written for (null: written for none).
alter table errand_deliveries
  add column owed_key text,
  add constraint errand_deliveries_owed unique (id, owed_key);
-- One line and one report at most for one obligation.
create unique index errand_deliveries_owed_kind on errand_deliveries (owed_key, kind) where owed_key is not null;
-- (The pointers' foreign keys are checked at commit: a test harness's clean-up empties the outbox, the reports and the messages before the
-- errands whose cascade takes the obligations, in one transaction.)
alter table errand_obligations
  add column line_id uuid,
  add column report_id uuid,
  add column report_message_id bigint,
  add column refusal_line_id uuid,
  add column delivery_key text generated always as (errand_owed_key(errand_id, side, kind, upto_seq)) stored,
  add constraint errand_owed_delivery_key unique (delivery_key),
  add constraint errand_owed_report_message_once unique (report_message_id),
  add constraint errand_owed_refusal_line_once unique (refusal_line_id),
  add constraint errand_owed_line foreign key (line_id) references errand_deliveries(id) deferrable initially deferred,
  add constraint errand_owed_line_key foreign key (line_id, delivery_key) references errand_deliveries(id, owed_key) deferrable initially deferred,
  add constraint errand_owed_report foreign key (report_id) references errand_reports(id) deferrable initially deferred,
  add constraint errand_owed_report_message foreign key (report_message_id) references messages(id) deferrable initially deferred,
  add constraint errand_owed_refusal_line foreign key (refusal_line_id) references errand_deliveries(id) deferrable initially deferred,
  add constraint errand_owed_refusal_line_key foreign key (refusal_line_id, delivery_key) references errand_deliveries(id, owed_key) deferrable initially deferred,
  -- Exactly one way out; only a report obligation has one; a refusal is discharged by the line it named, a report by the report it named.
  add constraint errand_owed_one_discharge check (report_message_id is null or refusal_line_id is null),
  add constraint errand_owed_discharge_guarded check ((report_message_id is null and refusal_line_id is null) or (kind in ('final', 'late') and upto_seq is not null)),
  add constraint errand_owed_refusal_named check (refusal_line_id is null or (refusal_line_id = line_id and refused_at is not null)),
  add constraint errand_owed_report_named check (report_message_id is null or report_id is not null);
-- Owed once per errand, side and kind; a final once for good (discharged too: its owner's press reads a refused one), a late once at a time.
create unique index errand_owed_open on errand_obligations (errand_id, side, kind) where kind <> 'late' or (report_message_id is null and refusal_line_id is null);
-- What is owed: every obligation not discharged.
create view errand_owed as
  select id, errand_id, side, kind, revision, upto_seq, tries, refused_at, created_at, line_id, report_id, report_message_id, refusal_line_id, delivery_key
    from errand_obligations
   where report_message_id is null and refusal_line_id is null;
create function errand_owed_discharge() returns trigger language plpgsql as $$
declare
  guarded boolean := false;
  k text;
  owner uuid;
  agent uuid;
begin
  if tg_op = 'DELETE' then
    -- Only the errand's own cascade: the errand is gone (deleted by the statement whose cascade this is).
    if not exists (select 1 from errands where id = old.errand_id) then return old; end if;
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  if tg_op = 'UPDATE' then guarded := old.kind in ('final', 'late') and old.upto_seq is not null; end if;
  k := errand_owed_key(new.errand_id, new.side, new.kind, new.upto_seq);
  select case when new.side = 'initiator' then e.owner_id else e.target_owner_id end, case when new.side = 'initiator' then e.initiator_id else e.target_id end
    into owner, agent from errands e where e.id = new.errand_id;
  -- Discharged only by an update, after it was named.
  if tg_op = 'INSERT' and (new.report_message_id is not null or new.refusal_line_id is not null) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  if guarded and (
       (new.id, new.errand_id, new.side, new.kind, new.upto_seq, new.revision) is distinct from (old.id, old.errand_id, old.side, old.kind, old.upto_seq, old.revision)
       or (old.refused_at is not null and (new.refused_at is null or new.line_id is distinct from old.line_id))
       or (old.report_id is not null and new.report_id is distinct from old.report_id)
       or (old.report_message_id is not null and new.report_message_id is distinct from old.report_message_id)
       or (old.refusal_line_id is not null and new.refusal_line_id is distinct from old.refusal_line_id)
       or ((old.report_message_id is not null or old.refusal_line_id is not null)
           and ((new.refused_at, new.line_id, new.report_id) is distinct from (old.refused_at, old.line_id, old.report_id)))) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- (R2 fix round 1, finding 2: a refusal and its line are named together, in the same statement — never a line set ahead of its refusal.)
  if (new.line_id is null) <> (new.refused_at is null) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- A refusal named now (newly, or on a row that becomes an obligation here): its line, written for THIS key, to that side's owner.
  if new.refused_at is not null and (not guarded or old.refused_at is null) and not exists (
       select 1 from errand_deliveries d
        where d.id = new.line_id and d.errand_id = new.errand_id and d.kind = 'line' and d.owed_key = k and d.owner_id = owner) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- A report named now: of its errand, side and kind, reaching its endpoint, with its delivery to that side's owner (pending or stored:
  -- the name binds the obligation; only the stored message discharges it, below).
  if new.report_id is not null and (not guarded or old.report_id is null) and not exists (
       select 1 from errand_reports p join errand_deliveries d on d.report_id = p.id and d.kind = 'report' and d.errand_id = p.errand_id
        where p.id = new.report_id and p.errand_id = new.errand_id and p.side = new.side and p.kind = new.kind
          and p.upto_seq >= new.upto_seq and d.owner_id = owner) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  if tg_op = 'UPDATE' then
    -- Discharged by its report now: the report named before, its outbox row bound to THIS key and STORED as a message whose `client_txn`
    -- is this key, by that side's Agent, in that side's owner's own conversation with it.
    if new.report_message_id is not null and old.report_message_id is null and (
         not guarded or old.report_id is null or not exists (
           select 1 from errand_deliveries d join messages m on m.id = d.message_id
             join agent_conversations ac on ac.conversation_id = m.conversation_id
            where d.report_id = old.report_id and d.kind = 'report' and d.errand_id = new.errand_id and d.owed_key = k
              and d.message_id = new.report_message_id and d.owner_id = owner and d.agent_id = agent
              and m.client_txn = k and m.sender_id = agent and ac.agent_id = agent and ac.owner_id = owner)) then
      raise exception 'a report obligation ends only by its report or a told refusal';
    end if;
    -- Discharged by its refusal now: refused before, by the line it named (written for THIS key), that line STORED as its own message
    -- (its `client_txn` the line's), by that side's Agent, in that side's owner's own conversation with it.
    if new.refusal_line_id is not null and old.refusal_line_id is null and (
         not guarded or old.refused_at is null or old.line_id is distinct from new.refusal_line_id or not exists (
           select 1 from errand_deliveries d join messages m on m.id = d.message_id
             join agent_conversations ac on ac.conversation_id = m.conversation_id
            where d.id = new.refusal_line_id and d.kind = 'line' and d.errand_id = new.errand_id and d.owed_key = k
              and d.owner_id = owner and d.agent_id = agent
              and m.client_txn = 'errand:' || d.errand_id::text || ':line:' || d.code || ':' || d.n::text
              and m.sender_id = agent and ac.agent_id = agent and ac.owner_id = owner)) then
      raise exception 'a report obligation ends only by its report or a told refusal';
    end if;
  end if;
  return new;
end $$;
create trigger errand_owed_discharge before delete on errand_obligations
  for each row when (old.kind in ('final', 'late') and old.upto_seq is not null) execute function errand_owed_discharge();
create trigger errand_owed_change before update on errand_obligations
  for each row when ((old.kind in ('final', 'late') and old.upto_seq is not null) or (new.kind in ('final', 'late') and new.upto_seq is not null))
  execute function errand_owed_discharge();
create trigger errand_owed_told before insert on errand_obligations
  for each row when (new.kind in ('final', 'late') and new.upto_seq is not null
                     and (new.refused_at is not null or new.line_id is not null or new.report_id is not null or new.report_message_id is not null or new.refusal_line_id is not null))
  execute function errand_owed_discharge();
create function errand_owed_truncate() returns trigger language plpgsql as $$
begin
  if exists (select 1 from errand_obligations where kind in ('final', 'late')) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  return null;
end $$;
create trigger errand_owed_truncate before truncate on errand_obligations for each statement execute function errand_owed_truncate();
-- R3, carried K2 (R2S review, D2): the evidence a discharge was checked against stays what it was. ONE STORED CHAT MESSAGE IS THE MESSAGE
-- OF ONE KEYED OUTBOX ROW (unique), so it can tell one obligation at most; and once a keyed row has discharged an obligation (the refusal's
-- line it names, or the report's row whose message it names) its message, number, code, key, kind, errand, owner, Agent and report never
-- change — so a discharging line can never free its message or its number (`errand:<errand>:line:<code>:<n>`, the message's `client_txn`)
-- for another keyed line. Milestone 1 writes no keyed row: its deliveries reach neither the index nor the trigger's body.
create unique index errand_deliveries_message_once on errand_deliveries (message_id) where owed_key is not null and message_id is not null;
create function errand_owed_evidence() returns trigger language plpgsql as $$
begin
  if exists (select 1 from errand_obligations o where o.refusal_line_id = old.id or o.report_message_id = old.message_id)
     and (new.id, new.errand_id, new.owner_id, new.agent_id, new.kind, new.code, new.n, new.message_id, new.owed_key, new.report_id)
         is distinct from (old.id, old.errand_id, old.owner_id, old.agent_id, old.kind, old.code, old.n, old.message_id, old.owed_key, old.report_id) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  return new;
end $$;
create trigger errand_owed_evidence before update on errand_deliveries
  for each row when (old.owed_key is not null and old.message_id is not null) execute function errand_owed_evidence();
-- (R3 fix round 1, finding 3: nor DELETED — alone, or put back in the same transaction under its id and key with another number or no
-- message, which the deferred foreign keys would let through. Checked at commit: a keyed, stored row that an obligation still names at
-- commit cannot have been deleted. A test harness's clean-up deletes the outbox before the errands, whose cascade takes their obligations in
-- the same transaction: at its commit nothing names the row any more.)
create function errand_owed_evidence_kept() returns trigger language plpgsql as $$
begin
  if exists (select 1 from errand_obligations o where o.refusal_line_id = old.id or o.report_message_id = old.message_id) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  return null;
end $$;
create constraint trigger errand_owed_evidence_kept after delete on errand_deliveries deferrable initially deferred
  for each row when (old.owed_key is not null and old.message_id is not null) execute function errand_owed_evidence_kept();

-- Down Migration
-- REFUSES, naming how many errands (never a row's contents), unless every errand is in a state milestone 1 could have produced AND no
-- errand work is in flight (nothing is changed then); otherwise it restores both markers from the owed rows, the version and the names
-- into their marks, and drops what Up added. Finish or end the in-flight errands, stop the instance and its workers, then roll back.
do $$
declare
  bad bigint;
begin
  -- 3. Fix round 2 (checked first): ANY errand run queued or under way (admitted or not, interrupted or not). A run carries what milestone 1 cannot read
  --    back from its own columns — a final frozen at the ending's endpoint whose obligation `takeOwed` already took (milestone 1 would
  --    requeue it through S's last seq), a final queued with the End in one transaction (its `created_at` = `ended_at`), a run the
  --    ending interrupted — and none of it is worth reasoning about one case at a time: the rule that is certainly safe is that nothing
  --    is in flight. Every errand run must have ended first.
  select count(distinct r.errand_id) into bad from agent_runs r
   where r.errand_id is not null and r.status in ('queued', 'running');
  if bad > 0 then
    raise exception '082 Down refused (3: an errand run queued or under way; finish or end the in-flight errands, stop the instance, then roll back): % errand(s)', bad;
  end if;
  -- 1. An obligation milestone 1 never runs: anything owed on an ended errand (store.ts admitted nothing there), or a report of the
  --    target's side (only the initiator reported).
  select count(distinct o.errand_id) into bad from errand_owed o join errands e on e.id = o.errand_id
   where e.state = 'ended' or (o.side = 'target' and o.kind in ('final', 'late'));
  if bad > 0 then
    raise exception '082 Down refused (1: owed work on an ended errand, or a report owed by the target''s side): % errand(s)', bad;
  end if;
  -- 2. More than one obligation on one side (milestone 1 holds one marker a side).
  select count(distinct errand_id) into bad from (select errand_id from errand_owed group by errand_id, side having count(*) > 1) x;
  if bad > 0 then
    raise exception '082 Down refused (2: two or more obligations on one side): % errand(s)', bad;
  end if;
  -- (3, the runs in flight, is checked first, above.)
  -- 4. An extension not posted yet.
  select count(distinct errand_id) into bad from errand_extensions where state <> 'posted';
  if bad > 0 then
    raise exception '082 Down refused (4: an extension not posted): % errand(s)', bad;
  end if;
  -- 5. An open thread milestone 1's one turn a side cannot continue: past turn 1 on a side, or routing counted.
  select count(*) into bad from errands
   where state = 'open' and (initiator_turns > 1 or target_turns > 1 or unsure_run <> 0 or initiator_consults <> 0 or target_consults <> 0);
  if bad > 0 then
    raise exception '082 Down refused (5: an open thread past one turn a side, or with routing counted): % errand(s)', bad;
  end if;
  -- 6. A report whose recorded endpoint is not the one milestone 1 reads from its run (loaders.ts `reportEndSql`).
  select count(distinct e.id) into bad from errand_reports p join errands e on e.id = p.errand_id
   where p.upto_seq is not null and p.upto_seq is distinct from coalesce(
       (select r.errand_thread_seq from agent_runs r
         where r.errand_id = p.errand_id and r.errand_step = 'report' and r.errand_report = p.kind
           and r.agent_id = case when p.side = 'initiator' then e.initiator_id else e.target_id end
           and r.started_at <= p.created_at
         order by r.started_at desc, r.id desc limit 1),
       (select o.seq from messages o where o.conversation_id = e.conversation_id and o.sender_id = e.initiator_id
           and o.client_txn = 'errand:' || e.id::text || ':opening') - 1,
       0);
  if bad > 0 then
    raise exception '082 Down refused (6: a report whose endpoint milestone 1 would read otherwise): % errand(s)', bad;
  end if;
  -- 7. A delivery number above smallint.
  select count(distinct errand_id) into bad from errand_deliveries where n > 32767;
  if bad > 0 then
    raise exception '082 Down refused (7: a delivery number above 32767): % errand(s)', bad;
  end if;
  -- 8. An obligation carrying what one marker cannot (fix round 1, finding 1): a fixed endpoint (`upto_seq`: milestone 1 would cover S to
  --    its last seq instead), a refusal or a try (`refused_at`, `tries`: milestone 1 would run a refused final by itself, and forget the
  --    tries), or a revision other than the one milestone 1 queues it at (the errand's, + 1 for an extension).
  select count(distinct o.errand_id) into bad from errand_owed o join errands e on e.id = o.errand_id
   where o.upto_seq is not null or o.refused_at is not null or o.line_id is not null or o.report_id is not null or o.tries <> 0
      or o.revision <> e.revision + case when o.kind = 'extension' then 1 else 0 end;
  if bad > 0 then
    raise exception '082 Down refused (8: an obligation with a fixed endpoint, a refusal or a try, or another revision): % errand(s)', bad;
  end if;
  -- 9. Fix round 2: milestone 2's own state on any errand, which milestone 1 never writes and cannot keep: an owner being consulted, a
  --    settling by a fuse or a provisional one, routing counted (on any state; 5 is an open thread's).
  select count(*) into bad from errands
   where consulting is not null or fuse is not null or provisional or unsure_run <> 0 or initiator_consults <> 0 or target_consults <> 0;
  if bad > 0 then
    raise exception '082 Down refused (9: an errand being consulted on, settled by a fuse or provisionally, or with routing counted): % errand(s)', bad;
  end if;
end $$;

-- The two markers, from the owed rows (one a side, by refusal 2; each exactly a marker, by refusal 8), with 079's checks and index.
alter table errands
  add column initiator_owed text check (initiator_owed in ('opening', 'rewrite', 'extension', 'step', 'interim', 'final', 'late')),
  add column target_owed text check (target_owed in ('answer', 'final', 'late'));
update errands e set initiator_owed = o.kind from errand_owed o where o.errand_id = e.id and o.side = 'initiator';
update errands e set target_owed = o.kind from errand_owed o where o.errand_id = e.id and o.side = 'target';
create index errands_own on errands (own_conversation_id) where initiator_owed is not null;

-- The version and the names, back into their marks (store.ts `versionKey`, deliver.ts `namesPrefix` / `storeAskNames`).
delete from errand_marks where starts_with(key, 'errand-version:');
insert into errand_marks (key, at)
  select 'errand-version:' || id::text, timestamptz 'epoch' + version * interval '1 microsecond' from errands where version > 0;
delete from errand_marks where starts_with(key, 'errand-names:');
insert into errand_marks (key)
  select 'errand-names:' || id::text || ':'
         || translate(encode(convert_to(json_build_array(owner_name, target_owner_name, initiator_name, target_name)::text, 'UTF8'), 'base64'), E'\n', '')
    from errands where owner_name is not null;

alter table errand_deliveries alter column n type smallint;
alter table agent_runs drop column errand_basis;
alter table errand_reports drop column upto_seq;
drop table errand_extensions;
-- (What is owed is the view; a DISCHARGED obligation — its report's message or its refusal's line stored in its owner's chat, R2S — is no
-- obligation any more, and milestone 1 has no place for one: it goes with the table. Everything still owed was checked above.)
drop view errand_owed;
drop trigger if exists errand_owed_evidence_kept on errand_deliveries;
drop function if exists errand_owed_evidence_kept();
drop trigger if exists errand_owed_evidence on errand_deliveries;
drop function if exists errand_owed_evidence();
drop index if exists errand_deliveries_message_once;
drop table errand_obligations;
drop function if exists errand_owed_discharge();
drop function if exists errand_owed_truncate();
drop function if exists errand_owed_key(uuid, text, text, bigint);
drop index if exists errand_deliveries_owed_kind;
alter table errand_deliveries drop constraint if exists errand_deliveries_owed, drop column owed_key;
alter table errands
  drop constraint errands_names_all_or_none,
  drop column end_seq, drop column provisional, drop column fuse, drop column consulting,
  drop column target_fuse, drop column initiator_fuse, drop column target_consults, drop column initiator_consults, drop column unsure_run,
  drop column target_name, drop column initiator_name, drop column target_owner_name, drop column owner_name,
  drop column version;
