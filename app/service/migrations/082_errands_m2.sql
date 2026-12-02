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
-- whose run could not be admitted (D12).
create table errand_owed (
  errand_id uuid not null references errands(id),
  side text not null check (side in ('initiator', 'target')),
  kind text not null check (kind in ('opening', 'rewrite', 'extension', 'step', 'answer', 'interim', 'final', 'late')),
  revision integer not null,
  upto_seq bigint,
  tries smallint not null default 0,
  refused_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (errand_id, side, kind),
  -- The target's side owes an answer or a report, never anything else; the initiator's never an answer (store.ts `owe`).
  constraint errand_owed_side_kind check (case when side = 'target' then kind in ('answer', 'final', 'late') else kind <> 'answer' end)
);
insert into errand_owed (errand_id, side, kind, revision)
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

-- 6. R1S (D12, "a report obligation is discharged only by its report or a recorded refusal that tells its owner"), made by the table: a
-- REPORT OBLIGATION BY D12 — a `final` or a `late` row with a fixed endpoint (`upto_seq` not null; milestone 1 never fixes one, so none of
-- its rows is one and none of its statements reaches this trigger's body) — leaves the owed state only by a statement that NAMES its
-- discharge, checked as it is named:
--   * its report: `report_id` set to a report row of its errand, side and kind whose endpoint (`upto_seq`) reaches the obligation's, with
--     a `report` delivery of it to that side's owner. NAMING IT IS NOT THE DISCHARGE (R2 fix round 2, F1): the report reaches its owner
--     through the outbox, and a pending outbox row is no evidence that anyone was told. The row stays owed (no run takes it: store.ts
--     `takeOwed`) until the transaction that STORES that delivery's message in the owner's own conversation with the side's Agent deletes
--     it (deliver.ts `storeDelivery`) — and the delete is accepted only on that stored message: the report's delivery, to that side's
--     owner, by that side's Agent, its `message_id` a message of that Agent's in that owner's own conversation with it. A worker that dies
--     between the outbox row and its message leaves the obligation owed; the sweep delivers the same outbox row (`deliverPending`), once;
--   * a told refusal: `refused_at` set together with `line_id`, naming the `line` delivery to that side's owner that was written FOR THIS
--     OBLIGATION (the line records the obligation's own `id`, `errand_deliveries.owed_id`) — never another line of the same errand and owner.
--     A refused final stays, refused, for its owner's press.
-- Only a row so discharged may then be deleted. Anything else — a delete of an undischarged row, a change of its id, errand, side, kind,
-- revision or fixed endpoint, a report or line taken back or swapped, a refusal naming no line or another obligation's — is refused ("a
-- report obligation ends only by its report or a told refusal"). A row that BECOMES one (its endpoint fixed, or its kind changed, in an
-- update) is checked the same way in that update: binding and refusing a row in one statement names its line like any other refusal.
-- No delete cascades to this table (its foreign keys are NO ACTION and nothing deletes an errand): there is no row exception. TRUNCATE of
-- this table is refused outright, by a statement trigger, whatever names it — `truncate errand_owed`, or a cascade from `errands`,
-- `errand_deliveries` or `errand_reports` (R2 fix round 2, F1: a trigger cannot tell a test harness's clean-up from any other statement,
-- so there is no exception; the harness clears this table by DELETE, tests/helpers/harness.ts).
alter table errand_owed
  add column id uuid not null default gen_random_uuid() unique,
  add column line_id uuid references errand_deliveries(id),
  add column report_id uuid references errand_reports(id);
-- The obligation a refusal line was written for (`errand_owed.id`; no key: the obligation goes, the line stays as what A was told).
alter table errand_deliveries add column owed_id uuid;
create function errand_owed_discharge() returns trigger language plpgsql as $$
declare
  guarded boolean := false;
begin
  if tg_op <> 'INSERT' then guarded := old.kind in ('final', 'late') and old.upto_seq is not null; end if;
  if tg_op = 'DELETE' then
    if old.refused_at is not null and old.line_id is not null then return old; end if;
    -- (F1: its report's message STORED in that side's owner's own conversation with that side's Agent — never a pending outbox row.)
    if old.report_id is not null and exists (
         select 1 from errand_deliveries d join errands e on e.id = d.errand_id
           join messages m on m.id = d.message_id
           join agent_conversations ac on ac.conversation_id = m.conversation_id and ac.agent_id = d.agent_id
           join principals ag on ag.id = d.agent_id
          where d.report_id = old.report_id and d.kind = 'report' and d.errand_id = old.errand_id and d.owed_id = old.id
            and d.owner_id = case when old.side = 'initiator' then e.owner_id else e.target_owner_id end
            and d.agent_id = case when old.side = 'initiator' then e.initiator_id else e.target_id end
            and ag.owner_id = d.owner_id and m.sender_id = d.agent_id) then
      return old;
    end if;
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  if guarded and (
       (new.id, new.errand_id, new.side, new.kind, new.upto_seq, new.revision) is distinct from (old.id, old.errand_id, old.side, old.kind, old.upto_seq, old.revision)
       or (old.refused_at is not null and (new.refused_at is null or new.line_id is distinct from old.line_id))
       or (old.report_id is not null and new.report_id is distinct from old.report_id)) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- (R2 fix round 1, finding 2: a refusal and its line are named together, in the same statement — never a line set ahead of its refusal.)
  if (new.line_id is null) <> (new.refused_at is null) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- A refusal named now (newly, or on a row that becomes an obligation here): its line, written for this obligation, to that side's owner.
  if new.refused_at is not null and (not guarded or old.refused_at is null) and not exists (
       select 1 from errand_deliveries d join errands e on e.id = d.errand_id
        where d.id = new.line_id and d.errand_id = new.errand_id and d.kind = 'line' and d.owed_id = new.id
          and d.owner_id = case when new.side = 'initiator' then e.owner_id else e.target_owner_id end) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  -- A report named now: of its errand, side and kind, reaching its endpoint, with its delivery to that side's owner (pending or stored:
  -- the name binds the obligation to that outbox row; only the stored message lets it go, above).
  if new.report_id is not null and (not guarded or old.report_id is null) and not exists (
       select 1 from errand_reports p join errands e on e.id = p.errand_id
         join errand_deliveries d on d.report_id = p.id and d.kind = 'report' and d.errand_id = p.errand_id
        where p.id = new.report_id and p.errand_id = new.errand_id and p.side = new.side and p.kind = new.kind
          and p.upto_seq >= new.upto_seq
          and d.owner_id = case when new.side = 'initiator' then e.owner_id else e.target_owner_id end) then
    raise exception 'a report obligation ends only by its report or a told refusal';
  end if;
  return new;
end $$;
create trigger errand_owed_discharge before delete on errand_owed
  for each row when (old.kind in ('final', 'late') and old.upto_seq is not null) execute function errand_owed_discharge();
create trigger errand_owed_change before update on errand_owed
  for each row when ((old.kind in ('final', 'late') and old.upto_seq is not null) or (new.kind in ('final', 'late') and new.upto_seq is not null))
  execute function errand_owed_discharge();
create trigger errand_owed_told before insert on errand_owed
  for each row when (new.kind in ('final', 'late') and new.upto_seq is not null and (new.refused_at is not null or new.line_id is not null or new.report_id is not null))
  execute function errand_owed_discharge();
create function errand_owed_truncate() returns trigger language plpgsql as $$
begin
  raise exception 'a report obligation ends only by its report or a told refusal';
end $$;
create trigger errand_owed_truncate before truncate on errand_owed for each statement execute function errand_owed_truncate();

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
drop table errand_owed;
drop function if exists errand_owed_discharge();
drop function if exists errand_owed_truncate();
alter table errand_deliveries drop column owed_id;
alter table errands
  drop constraint errands_names_all_or_none,
  drop column end_seq, drop column provisional, drop column fuse, drop column consulting,
  drop column target_fuse, drop column initiator_fuse, drop column target_consults, drop column initiator_consults, drop column unsure_run,
  drop column target_name, drop column initiator_name, drop column target_owner_name, drop column owner_name,
  drop column version;
