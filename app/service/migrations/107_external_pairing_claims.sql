-- Up Migration
-- External Agents, the wiring pass (docs/design/2026-12-08-external-agents-wiring.md §1 "Test turn", §2 "Pairing", task P1): what a
-- pairing code is bound to and what its claim said, and the test turn's authority. Read and written only by
-- src/agents/external/pairing.ts.
--
-- `external_pairings` (103) gains:
--  - `session_id`: the signed-in session that asked for the code (§4.1 "bound to their session"). Only that session sees the claim and
--    confirms it; a session that ends takes its codes with it. Null only on a row made before this migration (no route made one).
--  - `claimed_os`, `claimed_products`: what the connector said with its claim, beside 103's `claimed_key` and `claimed_machine` — all four
--    set together, once: the first claim is final.
--  - `agent_id`: the external Agent a code pairs again (重新连接); null for a new connection.
--  - `connection_id`: the connection the owner's 确认 made (in the confirming statement itself).
--  - `voided_at`: a code made void — a second claim, or a confirm with a check that is not the claim's (wiring §2). A void code is never
--    claimed, confirmed nor answered again but as `void`.
-- `external_run_asks.kind` gains `owner_test`: the test turn (§2.3 "the test turn at connect"), its owner's act. It answers the
-- connection, not a message (as a greeting covers 0): its one row is at seq 0, and only on a run of the Agent's own conversation, in the
-- owner's lane, called by the owner, serving no errand (`external_run_asks_test_evidence`).
--
-- Depends on 003 (`session`), 100 (`external_run_asks`) and 103 (`external_pairings`, `external_connections`). Nothing else changes.
alter table external_pairings
  add column session_id text references "session" (id) on delete cascade,
  add column claimed_os text,
  add column claimed_products text[],
  add column agent_id uuid references principals (id) on delete cascade,
  add column connection_id uuid references external_connections (id) on delete set null,
  add column voided_at timestamptz;
-- A code claimed before this Up (only after a Down of 107, which keeps 103's `claimed_key` and drops `claimed_os` and
-- `claimed_products`) cannot be made whole: it is retired before the check below, as any code is at its 10 minutes (review #30).
-- Nothing else goes — the connection a confirmed code made, and the Agents on it, stay.
delete from external_pairings where claimed_key is not null;
alter table external_pairings
  add constraint external_pairings_claimed_os check (claimed_os in ('windows', 'macos', 'linux')),
  -- The claim is one: key, machine, system and products together (103's own check ties the key, machine and time).
  add constraint external_pairings_claim_whole check ((claimed_key is null) = (claimed_os is null) and (claimed_key is null) = (claimed_products is null)),
  -- A connection only by a confirm; a confirmed code is never void.
  add constraint external_pairings_connection_confirmed check (connection_id is null or confirmed_at is not null),
  add constraint external_pairings_void_unconfirmed check (voided_at is null or confirmed_at is null);
create index external_pairings_session on external_pairings (session_id);

alter table external_run_asks drop constraint external_run_asks_kind_check;
alter table external_run_asks add constraint external_run_asks_kind_check
  check (kind in ('owner_message', 'owner_errand', 'owner_release', 'owner_retry', 'owner_schedule', 'owner_interjection', 'owner_test', 'key', 'hosted'));
alter table external_run_asks drop constraint external_run_asks_seq_check;
alter table external_run_asks add constraint external_run_asks_seq_check check (seq > 0 or (seq = 0 and kind = 'owner_test'));

-- The test turn's row: at seq 0, on a run of the Agent's own conversation, in the owner's lane, called by the owner (100's guard has
-- already checked it is signed by the Agent's owner and is the run's conversation, caller and lane), serving no errand.
create function external_run_asks_test_evidence() returns trigger language plpgsql as $$
begin
  if new.kind = 'owner_test' and not (
       new.seq = 0 and new.lane = 'own' and new.caller_id = new.authorised_by and new.errand_id is null
       and exists (select 1 from agent_runs r join agent_conversations ac on ac.agent_id = r.agent_id and ac.conversation_id = r.conversation_id
                    where r.id = new.run_id)) then
    raise exception 'external_run_asks: a test turn''s row outside the Agent''s own conversation, or not its owner''s' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger external_run_asks_test_evidence before insert on external_run_asks
  for each row execute function external_run_asks_test_evidence();

-- Down Migration
-- (Every pairing code's session, claimed system and products, the Agent it paired again, the connection its confirm made, and whether it
-- was made void are lost: an open code can then be confirmed from any session of its owner. The test turns' rows stay — the checks are put
-- back `not valid`, so they are not proved against them — and the code before 107 reads such a row as an owner's act it does not know.
-- A code claimed by then keeps its key and machine only: the next Up retires it.)
drop trigger external_run_asks_test_evidence on external_run_asks;
drop function external_run_asks_test_evidence();
alter table external_run_asks drop constraint external_run_asks_seq_check;
alter table external_run_asks add constraint external_run_asks_seq_check check (seq > 0) not valid;
alter table external_run_asks drop constraint external_run_asks_kind_check;
alter table external_run_asks add constraint external_run_asks_kind_check
  check (kind in ('owner_message', 'owner_errand', 'owner_release', 'owner_retry', 'owner_schedule', 'owner_interjection', 'key', 'hosted')) not valid;
drop index external_pairings_session;
alter table external_pairings
  drop constraint external_pairings_void_unconfirmed,
  drop constraint external_pairings_connection_confirmed,
  drop constraint external_pairings_claim_whole,
  drop constraint external_pairings_claimed_os;
alter table external_pairings
  drop column voided_at,
  drop column connection_id,
  drop column agent_id,
  drop column claimed_products,
  drop column claimed_os,
  drop column session_id;
