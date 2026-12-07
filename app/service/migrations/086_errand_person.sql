-- Up Migration
-- An errand to a person (docs/design/2026-12-04-errand-to-person.md, Revision 2, R2-3; the build notes' N1): an owner A's Agent X asks one
-- of A's friends, a person P, in the P–X conversation. The errand row is the one M2 thread it always was, its target a person:
-- `target_kind = 'person'` and `target_id = target_owner_id = P` (079's foreign keys are to `principals`: a person is allowed). The messages
-- of such a thread carry its id (`messages.errand_reply_of`): the opening, X's later posts, P's chip replies, A's own words there.
-- Nothing reads or writes these until the code that builds an errand to a person does (`BUILT.toPerson`, errands/built.ts).
--
-- It runs inside the deploy's one transaction (migrate.ts): nothing here needs to be outside one. Every Agent errand stays as it was
-- (`target_kind` defaults to `agent`).

-- 1. What the target is. A person's target is its own target owner (R2-3).
alter table errands
  add column target_kind text not null default 'agent' constraint errands_target_kind_check check (target_kind in ('agent', 'person')),
  add constraint errands_person_target check (target_kind = 'agent' or target_id = target_owner_id);

-- 2. One live person errand per owner and person (R2-9: one open card per A's Agents × P; a second Agent of A's asking the same P is told
-- the first is asking, N11). Beside 079's one live errand per pair of parties, which still holds.
create unique index errands_one_live_person on errands (owner_id, target_id)
  where target_kind = 'person' and state in ('drafting', 'holding', 'open');

-- 3. The end causes a person errand adds (N9, N10): `unreachable` (A–P no longer friends, a block either way between A and P or between P
-- and X, a bar between P and X: A reads the neutral 「联系不上 {P}」), `declined` (P's 不回答), `no_reply` (no reply within the lifetime).
-- The check is extended, not loosened: every value it held before it holds now.
alter table errands
  drop constraint errands_end_cause_check,
  add constraint errands_end_cause_check check (end_cause in ('asker_share', 'asker_turns', 'others_limit', 'paused', 'deleted', 'model', 'money', 'lost',
    'switch', 'judge', 'too_long', 'unreachable', 'declined', 'no_reply'));

-- 4. A message of a person thread (N3): the errand it belongs to. Null for every other message.
alter table messages add column errand_reply_of uuid references errands(id);
create index messages_errand_reply_of on messages (errand_reply_of) where errand_reply_of is not null;

-- Down Migration
-- REFUSES, naming how many (never a row's contents), while it would have to destroy what Up made possible: an errand to a person (the code
-- before 086 would read it as an errand to an Agent, which it is not), a message tagged with an errand (the tag says which thread a message
-- belongs to; it would be lost), or an end cause the old check does not hold. Nothing is changed then. End the person errands and remove
-- them (and their tagged messages) first; then it drops what Up added and puts the old end-cause check back.
do $$
declare
  bad bigint;
begin
  select count(*) into bad from errands where target_kind = 'person';
  if bad > 0 then
    raise exception '086 Down refused (1: an errand to a person): % errand(s); the code before 086 cannot read them — end and remove them first, then roll back', bad;
  end if;
  select count(*) into bad from messages where errand_reply_of is not null;
  if bad > 0 then
    raise exception '086 Down refused (2: a message tagged for an errand): % message(s); the tag would be lost — remove them first, then roll back', bad;
  end if;
  select count(*) into bad from errands where end_cause in ('unreachable', 'declined', 'no_reply');
  if bad > 0 then
    raise exception '086 Down refused (3: an end cause the code before 086 cannot read): % errand(s)', bad;
  end if;
end $$;

drop index messages_errand_reply_of;
alter table messages drop column errand_reply_of;
alter table errands
  drop constraint errands_end_cause_check,
  add constraint errands_end_cause_check check (end_cause in ('asker_share', 'asker_turns', 'others_limit', 'paused', 'deleted', 'model', 'money', 'lost',
    'switch', 'judge', 'too_long'));
drop index errands_one_live_person;
alter table errands drop constraint errands_person_target, drop column target_kind;
