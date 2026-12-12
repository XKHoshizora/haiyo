-- Up Migration
-- A person's stay can outlast a change of seat. Keep the point from which messages ask for attention
-- separate from both the history they may see and what they actually read. Null means from joining,
-- including every stay already here. Nothing about who is in the conversation changes.
alter table memberships
  add column seat_version integer not null default 1,
  add column attention_after_seq bigint;

-- Down Migration
alter table memberships drop column attention_after_seq, drop column seat_version;
