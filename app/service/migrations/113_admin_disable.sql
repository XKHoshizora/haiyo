-- Up Migration
-- The back office, its migration N+2 (docs/design/2026-12-07-admin-foundation.md §4.1; §3 "What 停用账号 stops", §2i, §3 C, §2h):
-- disabling a person, the incident switches, the erasure list, the operator's end of an errand and the spend view's index.
-- It runs inside the deploy's one transaction (migrate.ts): nothing here needs to be outside one.

-- 1. A person an operator disabled (停用账号; `person.disable`): null for everyone else. Only a person's row carries it — an Agent has its
--    own operator switch (`agents.disabled_at`, 075), and restoring a person never lifts that one.
alter table principals
  add column disabled_at timestamptz,
  add constraint principals_disabled_human check (disabled_at is null or kind = 'human');

-- 2. The incident kit (§2i): ONE row. `registration_paused` stops new accounts, `site_paid_paused` the start of new work on the site's keys,
--    `banner` a short notice (at most 280 characters: three lines at 360 px). Commands change it; the service loads it at start. A missing
--    row reads as everything off.
create table site_switches (
  id boolean primary key default true constraint site_switches_one_row check (id),
  registration_paused boolean not null default false,
  site_paid_paused boolean not null default false,
  banner text constraint site_switches_banner_check check (banner is null or char_length(banner) between 1 and 280),
  updated_at timestamptz not null default now()
);
insert into site_switches default values;

-- 3. The erasure list (§3 C, step 4): the ids of people erased, re-applied after any restore from a backup taken before. Ids only — no
--    foreign key: a row outlives the data it names, and a restored backup may bring that principal back.
create table erasures (
  principal_id uuid primary key,
  erased_at timestamptz not null default now()
);

-- 4. An errand an operator ended (a disable, later `errand.end`): end cause `operator`, `ended_by` null (it references a person, never an
--    operator; the operator is in the audit). The check is extended, not loosened: every value it held before it holds now.
alter table errands
  drop constraint errands_end_cause_check,
  add constraint errands_end_cause_check check (end_cause in ('asker_share', 'asker_turns', 'others_limit', 'paused', 'deleted', 'model', 'money', 'lost',
    'switch', 'judge', 'too_long', 'unreachable', 'declined', 'no_reply', 'operator'));

-- 5. The spend view reads usage by day (§2h).
create index usage_records_created_at on usage_records (created_at);

-- Down Migration
-- REFUSES, naming how many (never a row's contents) and changing nothing, while it would undo an operator's decision silently: a person
-- disabled (dropping the column would let them sign in and their Agents answer again), an errand ended by an operator (the check before 113
-- cannot hold it), a person on the erasure list (a restore could no longer be cleaned), or an incident switch that is on (registration or
-- the site's paid work would start again unannounced). Restore the people, clear the switches and keep the list elsewhere first.
do $$
declare
  bad bigint;
begin
  select count(*) into bad from principals where disabled_at is not null;
  if bad > 0 then
    raise exception '113 Down refused (1: a disabled person): % person(s); restore them first, then roll back', bad;
  end if;
  select count(*) into bad from errands where end_cause = 'operator';
  if bad > 0 then
    raise exception '113 Down refused (2: an errand an operator ended): % errand(s); the check before 113 cannot hold them', bad;
  end if;
  select count(*) into bad from erasures;
  if bad > 0 then
    raise exception '113 Down refused (3: the erasure list): % id(s); keep the list elsewhere first, then roll back', bad;
  end if;
  select count(*) into bad from site_switches where registration_paused or site_paid_paused or banner is not null;
  if bad > 0 then
    raise exception '113 Down refused (4: an incident switch is on): clear the pauses and the banner first, then roll back';
  end if;
end $$;

drop index usage_records_created_at;
alter table errands
  drop constraint errands_end_cause_check,
  add constraint errands_end_cause_check check (end_cause in ('asker_share', 'asker_turns', 'others_limit', 'paused', 'deleted', 'model', 'money', 'lost',
    'switch', 'judge', 'too_long', 'unreachable', 'declined', 'no_reply'));
drop table erasures;
drop table site_switches;
alter table principals drop constraint principals_disabled_human, drop column disabled_at;
