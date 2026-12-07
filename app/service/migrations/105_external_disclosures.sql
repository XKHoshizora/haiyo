-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §3.5 "once to each later joiner on first open"; task S8): records that a group
-- membership has received its one-time first-open processor disclosure for external Agents that were already members when it joined
-- (messages/read.ts `listMessages`). Keyed by `memberships.id`, so leaving and rejoining creates a fresh membership that receives the
-- disclosure once again; atomic via `insert … on conflict do nothing`.
create table external_member_disclosures (
  membership_id uuid primary key references memberships (id) on delete cascade,
  disclosed_at timestamptz not null default now()
);

-- Down Migration
-- (Every record of which later-joining group memberships already received their first-open external-Agent disclosure is dropped: the next
-- open of such a membership with S8 on would deliver it again.)
drop table external_member_disclosures;
