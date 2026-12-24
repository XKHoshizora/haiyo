-- Up Migration
-- Each sync replays the files lately taken out of messages in the reader's conversations (sync/read.ts), read from the reports they were
-- taken out on: one closed by a removal whose message is still there. No table or column is new.
create index agent_reports_hidden_at on agent_reports (conversation_id, handled_at) where outcome = 'hidden';

-- Down Migration
drop index agent_reports_hidden_at;
