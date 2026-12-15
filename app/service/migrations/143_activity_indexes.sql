-- Up Migration
-- The live-pair and current-member indexes deliberately forget an ended visit or stay. History needs both,
-- including for an Agent with no recent activity. Only index the identities already on the facts; no copy of
-- any doing, name or note is kept. Messages already have (sender_id, created_at) and (conversation_id, seq).
create index errands_activity_in on errands (target_id, opened_at) where opened_at is not null;
create index errands_activity_out on errands (initiator_id, opened_at) where opened_at is not null;
create index memberships_activity on memberships (principal_id, conversation_id) where role = 'speaker';

-- Down Migration
drop index memberships_activity;
drop index errands_activity_out;
drop index errands_activity_in;
