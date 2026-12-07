-- Up Migration
-- A person card has one life (docs/design/2026-12-08-person-card-one-life.md, revision 2, §8): `drafting → holding → open → ended`, never
-- `done` again — a card is open from its post to its one real close, and its deadline is 72 hours (`ERRANDS.lifetimeHours`) from its LAST
-- update, not from its opening. Errands to a PERSON only (`target_id = target_owner_id`, store.ts `personSql`); no Agent errand's row is
-- read or changed. Deploy it with the instance AND its workers stopped (README, Deployment): the old code would count, settle and reopen
-- the rows this rewrites. It runs inside the deploy's one transaction (migrate.ts).
--  1. `errands.person_last_at`: when the card's thread last moved (written by person-thread.ts `tagMessage` alone from now on), backfilled
--     with the latest `created_at` of the card's tagged messages.
--  2. Reopened legacy cards (`open` with a frozen endpoint `end_seq`: a card settled and answered again by the old code) are legacy-closed:
--     every obligation with no fixed endpoint deleted (a fixed final or late stays: it ends only by its report or a told refusal); their
--     queued step, extension and interim runs cancelled (`errand_ended`); `done`, nobody's turn; where a tagged message of the person's
--     lies beyond the greatest endpoint of the initiator's reports, no undischarged `late` stands and no `late` at all (a refused one
--     included) is fixed at S's last seq already, one `late` fixed at S's last seq (a fixed late is admitted on a `done` card with no
--     listening window).
--  3. Every unposted supplement (`staged`, `passed`, held or not) of a `done` card (the reopened ones included) is removed as extension.ts
--     `removeSupplement` removes one — its row at R + 1, its owed `extension`, its instruction unrevisioned, its notes, its retry mark,
--     `notes_revision` back to R — and A is told once (a `supplement_unsent` line).
--  4. The live counters of the ordinary open cards rebased to the new counting, so that none closes at once: n = X's tagged messages in S
--     after the opening, p = 1 when X's step is owed, queued or running (else 0) → `initiator_turns = initiator_fuse = n`, `target_turns =
--     target_fuse = n + p`, a queued step run's `errand_turn = n + 1`; `consulting` null, `unsure_run` and both `*_consults` 0,
--     `provisional` false.
--  5. The card version raised on every row touched.

create temporary table one_life_touched (id uuid primary key) on commit drop;

-- 1.
alter table errands add column person_last_at timestamptz;
with lasts as (
  update errands e set person_last_at = m.at
    from (select errand_reply_of as id, max(created_at) as at from messages where errand_reply_of is not null group by errand_reply_of) m
   where m.id = e.id and e.target_id = e.target_owner_id
  returning e.id)
insert into one_life_touched (id) select id from lasts on conflict do nothing;

-- 2.
create temporary table one_life_reopened on commit drop as
  select e.id from errands e where e.target_id = e.target_owner_id and e.state = 'open' and e.end_seq is not null;
insert into one_life_touched (id) select id from one_life_reopened on conflict do nothing;
delete from errand_owed o using one_life_reopened r where o.errand_id = r.id and o.upto_seq is null;
update agent_runs x set status = 'cancelled', error = 'errand_ended', finished_at = now()
  from one_life_reopened r
 where x.errand_id = r.id and x.status = 'queued'
   and (x.errand_step in ('step', 'extension') or (x.errand_step = 'report' and x.errand_report = 'interim'));
update errands e set state = 'done', next_side = null, idle_since = null from one_life_reopened r where e.id = r.id;
-- (The guard reads the TABLE, discharged rows too: a late at S's last seq that was refused and told — its refusal wrote no report, so
-- P's words still lie past the reports — already holds that delivery key (`errand_owed_delivery_key`), and is not owed again.)
insert into errand_obligations (errand_id, side, kind, revision, upto_seq)
select e.id, 'initiator', 'late', e.revision, l.upto
  from errands e join one_life_reopened r on r.id = e.id
 cross join lateral (select coalesce(max(m.seq), 0) as upto from messages m where m.conversation_id = e.conversation_id) l
 where exists (select 1 from messages m where m.conversation_id = e.conversation_id and m.errand_reply_of = e.id and m.sender_id = e.target_id
                 and m.seq > coalesce((select max(coalesce(p.upto_seq, 0)) from errand_reports p where p.errand_id = e.id and p.side = 'initiator'), -1))
   and not exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'late')
   and not exists (select 1 from errand_obligations o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'late' and o.upto_seq = l.upto);

-- 3.
create temporary table one_life_unsent on commit drop as
  select e.id, e.revision + 1 as revision, e.revision as base, e.owner_id, e.initiator_id
    from errands e join errand_extensions x on x.errand_id = e.id and x.revision = e.revision + 1 and x.state <> 'posted'
   where e.target_id = e.target_owner_id and e.state = 'done';
insert into one_life_touched (id) select id from one_life_unsent on conflict do nothing;
delete from errand_extensions x using one_life_unsent u where x.errand_id = u.id and x.revision = u.revision;
delete from errand_owed o using one_life_unsent u where o.errand_id = u.id and o.side = 'initiator' and o.kind = 'extension' and o.upto_seq is null;
update errand_instructions i set revision = null from one_life_unsent u where i.errand_id = u.id and i.revision = u.revision;
delete from errand_notes n using one_life_unsent u where n.errand_id = u.id and n.revision = u.revision;
delete from errand_marks k using one_life_unsent u where k.key = 'errand-extension-retry:' || u.id::text || ':' || u.revision::text;
update errands e set notes_revision = least(e.notes_revision, u.base) from one_life_unsent u where e.id = u.id;
insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
select u.id, u.owner_id, u.initiator_id, 'line', 'supplement_unsent', 0 from one_life_unsent u
on conflict (errand_id, owner_id, kind, code, n) do nothing;

-- 4.
create temporary table one_life_live on commit drop as
  select e.id,
         (select count(*)::int from messages m
           where m.conversation_id = e.conversation_id and m.errand_reply_of = e.id and m.sender_id = e.initiator_id
             and m.seq > coalesce((select o.seq from messages o where o.conversation_id = e.conversation_id and o.sender_id = e.initiator_id
                                     and o.client_txn = 'errand:' || e.id::text || ':opening'), (select min(f.seq) from messages f
                                     where f.conversation_id = e.conversation_id and f.errand_reply_of = e.id and f.sender_id = e.initiator_id))) as n,
         case when exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'step')
                or exists (select 1 from agent_runs r where r.errand_id = e.id and r.errand_step = 'step' and r.status in ('queued', 'running'))
              then 1 else 0 end as p
    from errands e
   where e.target_id = e.target_owner_id and e.state = 'open' and e.end_seq is null;
insert into one_life_touched (id) select id from one_life_live on conflict do nothing;
update errands e set initiator_turns = l.n, initiator_fuse = l.n, target_turns = l.n + l.p, target_fuse = l.n + l.p,
       consulting = null, unsure_run = 0, initiator_consults = 0, target_consults = 0, provisional = false
  from one_life_live l where e.id = l.id;
update agent_runs r set errand_turn = l.n + 1
  from one_life_live l where r.errand_id = l.id and r.errand_step = 'step' and r.status = 'queued';

-- 5.
update errands e set version = greatest((extract(epoch from clock_timestamp()) * 1000000)::bigint, e.version + 1)
  from one_life_touched t where e.id = t.id;

-- Down Migration
-- REFUSES, naming how many (never a text), while the code before 097 would miscount or reopen a card: any person errand `open` (counted by
-- this code's rules, which that code reads otherwise), or `done` with its last update inside 720 hours (`ERRANDS.lifetimeHours`' own
-- maximum: that code reopens a settled card the person answers inside its lifetime). Otherwise it drops `errands.person_last_at`. What Up
-- rewrote (the rebased counters, the legacy-closed cards, the removed supplements and their lines) is not put back.
do $$
declare
  live bigint;
  recent bigint;
begin
  select count(*) into live from errands where target_id = target_owner_id and state = 'open';
  if live > 0 then
    raise exception '097 Down refused (1: an open errand to a person): % errand(s) — end them first, then roll back', live;
  end if;
  select count(*) into recent from errands
   where target_id = target_owner_id and state = 'done' and coalesce(person_last_at, opened_at) + interval '720 hours' > now();
  if recent > 0 then
    raise exception '097 Down refused (2: a done errand to a person inside 720 hours): % errand(s) — wait until they are older, then roll back', recent;
  end if;
end $$;

alter table errands drop column person_last_at;
