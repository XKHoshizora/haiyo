-- Up Migration
-- A person is told that somebody took them out of a group until they say so back (conversations/taken-out.ts): every sync asks for the
-- stays of theirs that ended past what they had read. The other index of a person's stays holds the current ones alone.
create index memberships_ended_unread on memberships (principal_id) where left_seq is not null and read_seq < left_seq;

-- Stays that ended before this are not news: nobody is told of a removal of months ago, let alone of all of them at once.
update memberships set read_seq = left_seq where left_seq is not null and read_seq < left_seq;

-- Down Migration
drop index memberships_ended_unread;