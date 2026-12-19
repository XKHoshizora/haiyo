-- Up Migration
-- Each sync replays the recent removals of the reader's conversations (sync/read.ts): few rows are ever removed.
create index messages_removed_at on messages (conversation_id, removed_at) where removed_at is not null;

-- Down Migration
drop index messages_removed_at;
