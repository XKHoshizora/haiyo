-- Up Migration
-- Pictures in chat (design 2026-12-07, docs/design/2026-12-07-image-generation-in-chat.md §5, §6, §12; README "Migration 093"): the
-- durable record of one picture, and the site's money fuse for pictures. It runs inside the deploy's one transaction (migrate.ts); it
-- changes no existing table, and the code before it never reads these.
--
-- `image_generations`: ONE row per picture an Agent may draw for one message its owner wrote — the key is the MESSAGE
-- (agent, conversation, `trigger_seq`: the newest owner-written call of the reply's assignment; `n` is 1 in version 1), not the run, so
-- a later call of the same reply, an automatic retry and the owner's 重试 all meet the same row and nothing is ever sent to the vendor
-- twice. `state`:
--   reserved    the quote fits the owner's pots: `reserved_micro` counts against them while the row is open;
--   dispatched  written just before the request to the vendor (the only one this row ever makes);
--   stored      the re-encoded picture is in the blob store and an unlinked `attachments` row (`attachment_id`) exists;
--   captured    the reply's post linked the attachment and charged `free_micro` + `balance_micro` (= `reserved_micro`), in one
--               transaction with the message;
--   refused (the vendor refused it: `refusal_class`), failed (the vendor answered with an error or with nothing usable), unknown (no
--   answer in time, an abort, a crash after the request left), discarded (stored, but its reply could not be posted), void (reserved,
--   never sent) — final; the reservation is released and nothing is charged.
-- `subject`: the first 30 characters of the owner's message, what a later reply's context labels the picture with (never the prompt:
-- no prompt is stored). `requester_id`: the human who asked (the owner, in version 1). `run_id`: the reply run that reserved it.
create table image_generations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  conversation_id uuid not null references conversations (id) on delete cascade,
  trigger_seq bigint not null check (trigger_seq > 0),
  n integer not null default 1 check (n = 1),
  requester_id uuid not null references principals (id) on delete cascade,
  run_id uuid references agent_runs (id) on delete set null,
  state text not null check (state in ('reserved', 'dispatched', 'stored', 'captured', 'refused', 'failed', 'unknown', 'discarded', 'void')),
  model text not null,
  price_version text not null,
  reserved_micro bigint not null check (reserved_micro >= 0),
  free_micro bigint not null default 0 check (free_micro >= 0),
  balance_micro bigint not null default 0 check (balance_micro >= 0),
  subject text not null default '' check (char_length(subject) <= 30),
  refusal_class text check (refusal_class is null or char_length(refusal_class) <= 60),
  attachment_id uuid references attachments (id) on delete set null,
  -- The vendor's own output-token count for the picture, when it reported one (what the price a picture is measured from).
  output_tokens integer check (output_tokens is null or output_tokens >= 0),
  created_at timestamptz not null default now(),
  dispatched_at timestamptz,
  stored_at timestamptz,
  closed_at timestamptz,
  constraint image_generations_key unique (agent_id, conversation_id, trigger_seq, n),
  -- Charged exactly when captured, and then exactly what was reserved: never a free picture, never a second charge.
  constraint image_generations_charge check (
    (state = 'captured' and free_micro + balance_micro = reserved_micro) or (state <> 'captured' and free_micro = 0 and balance_micro = 0)
  ),
  constraint image_generations_refusal check (refusal_class is null or state = 'refused'),
  constraint image_generations_closed check ((closed_at is null) = (state in ('reserved', 'dispatched', 'stored')))
);
-- The open records of an owner: what the pool adds to the owner's promises (metering/wallet.ts `readParts`).
create index image_generations_open_idx on image_generations (owner_id) where state in ('reserved', 'dispatched', 'stored');
-- A run's own record: its post, its end and its recovery look it up by the run.
create index image_generations_run_idx on image_generations (run_id) where run_id is not null;
-- The picture of a message: what a reader's `via` and a later reply's label read by the attachment.
create index image_generations_attachment_idx on image_generations (attachment_id) where attachment_id is not null;
-- The usage page's recent pictures.
create index image_generations_recent_idx on image_generations (owner_id, closed_at) where state = 'captured';

-- The site's money fuse for pictures (the operator's cost insurance): per site day, how many requests left for the vendor and their
-- estimated cost in micro-USD (one of unknown outcome included); `warned_80`: the day's 80 % line was said.
create table image_days (
  day date primary key,
  dispatched integer not null default 0 check (dispatched >= 0),
  spent_micro_usd bigint not null default 0 check (spent_micro_usd >= 0),
  warned_80 boolean not null default false
);

-- Down Migration
-- REFUSES, changing nothing, while any record is open (`reserved`, `dispatched`, `stored`): an open record is a reservation on its
-- owner's points, and a stored one a picture not yet posted or discarded — start the service once with this code first (its start-up
-- reconciliation closes every open record), then undo. Otherwise it drops both tables: every record is lost (what each picture cost,
-- the usage page's recent pictures, a reply's 画图 line, the label a later reply reads); the pictures themselves stay, as attachments
-- of their messages, and the charges stay in `free_usage` and `balance_ledger`. The code before 093 shows such a reply's words only.

do $$
declare
  open_count bigint;
begin
  select count(*) into open_count from image_generations where state in ('reserved', 'dispatched', 'stored');
  if open_count > 0 then
    raise exception '093 down refused: % picture record(s) are open (reserved, dispatched or stored); start the service with this code once so its reconciliation closes them, then undo', open_count;
  end if;
end $$;

drop table image_days;
drop table image_generations;
