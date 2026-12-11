-- Up Migration
-- One conversation: the owner and the Agent at the desk and on Haiyo (docs/design/2026-12-12-dsh-native-session.md, third review ruling 1):
-- `external_desk_turns`, THE RECEIPTS of the desk turns a plugin recorded (`POST /api/connector/chat/turn`, agents/external/chat.ts). A
-- finished turn of a native DeepSeek Harness session is stored in the Agent's own conversation as the owner's message and the Agent's,
-- marked `desk` — once: one row per binding (the connection it was made under), Agent, turn (`<session id>/<turn id>`) and continuation
-- (`more`, 0 first: a turn larger than one request goes on in further ones, each whole), holding a hash of both texts (sha-256, hex) and
-- the seqs it was stored as. The same content again is answered with those seqs and stores nothing; other content under the same identity
-- is refused. `session` (the turn's part before its first `/`, checked) is what tells a desk session the site has not seen, whose first
-- turn starts a new topic (ruling 5) — looked up per Agent, whatever the connection. `ended_at`: when the turn ended at the desk, as the
-- plugin said. Nothing else reads it; no text is kept here.
-- Depends on 103 (`external_connections`). Nothing else changes.
create table external_desk_turns (
  connection_id uuid not null references external_connections (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  turn text not null check (char_length(turn) between 3 and 257),
  more integer not null check (more >= 0),
  session text not null check (char_length(session) between 1 and 128 and starts_with(turn, session || '/')),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  seqs bigint[] not null,
  ended_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (connection_id, agent_id, turn, more)
);
create index external_desk_turns_session on external_desk_turns (agent_id, session);

-- Down Migration
-- REFUSES, naming how many (never a row's contents) and changing nothing, while it would leave what it cannot take back (code review
-- 2026-12-12, finding 1): (1) a receipt — a site with 127 applied again would take those turns again from a plugin that sends them once
-- more; (2) a message said at the desk (`body.desk`) — the code before 127 does not know the mark and would hand such a message, which can
-- hold a quote or a file of the owner's computer, to an errand's opening and to `search_own_words`. Delete the desk messages and the
-- receipts first. The table's lock is taken BEFORE the check: a turn being recorded reads the receipts first, so none commits between the
-- check and the drop. Otherwise it drops the receipts; no other row changes.
lock table external_desk_turns in access exclusive mode;
do $$
declare
  kept bigint;
begin
  select count(*) into kept from external_desk_turns;
  if kept > 0 then
    raise exception '127 Down refused (1: receipts): % receipt(s) of desk turns; delete the desk messages and the receipts first', kept;
  end if;
  select count(*) into kept from messages where (body -> 'desk') = 'true'::jsonb;
  if kept > 0 then
    raise exception '127 Down refused (2: desk messages): % message(s) said at the desk; the code before 127 would hand them to errands — delete them first', kept;
  end if;
end $$;
drop table external_desk_turns;
