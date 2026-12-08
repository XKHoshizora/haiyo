-- Up Migration
-- 越用越懂你, slice 0 (docs/design/2026-12-08-knows-you-better.md): what an owner is shown of their Agent learning. Three new tables and
-- one column; no existing row changes, and the code before this migration reads none of them. Everything here is about the owner's OWN
-- conversation with the Agent and is read for that conversation alone; nothing in it outlives what it is about: every reference
-- cascades, so a row goes with its note, its message, its Agent or its owner.
--
-- `note_uses` — 用上了: the first reply of an Agent that used a newly learned note (memory/used.ts: a review said so, and the program
-- proved the reply's run carried this note at this version). ONE row a note (the first time only), pointing at the note (one of the two
-- rooms), the reply and the Agent. No text.
create table note_uses (
  owner_note_id uuid references owner_notes (id) on delete cascade,
  agent_note_id uuid references agent_notes (id) on delete cascade,
  message_id bigint not null references messages (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint note_uses_one_note check ((owner_note_id is null) <> (agent_note_id is null))
);
create unique index note_uses_owner_note_idx on note_uses (owner_note_id) where owner_note_id is not null;
create unique index note_uses_agent_note_idx on note_uses (agent_note_id) where agent_note_id is not null;
create index note_uses_message_idx on note_uses (message_id);
create index note_uses_agent_idx on note_uses (agent_id);

-- `lesson_digests` — the week's note of what an Agent learned (memory/digest.ts): one a week an Agent at most (`week`: the site day
-- it was written on), in the Agent's own words (`text`; null once any note it listed is gone: the words are cleared, the rows of the
-- notes still there stay), how many notes it listed (`items_total`: vault notes are counted, never listed to the model), and when it
-- was mentioned to the owner (`delivered_at`: null until the Agent's next reply to them). A note's length bounds the text (3000, as a note).
create table lesson_digests (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals (id) on delete cascade,
  owner_id uuid not null references principals (id) on delete cascade,
  week date not null,
  text text check (text is null or char_length(text) between 1 and 3000),
  items_total integer not null check (items_total >= 0),
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (agent_id, week)
);
create index lesson_digests_owner_idx on lesson_digests (owner_id);

-- The notes a digest listed: pointers only. A note that goes takes its row with it; the digest then no longer shows its words.
create table lesson_digest_items (
  digest_id uuid not null references lesson_digests (id) on delete cascade,
  owner_note_id uuid references owner_notes (id) on delete cascade,
  agent_note_id uuid references agent_notes (id) on delete cascade,
  constraint lesson_digest_items_one_note check ((owner_note_id is null) <> (agent_note_id is null))
);
create unique index lesson_digest_items_owner_note_idx on lesson_digest_items (digest_id, owner_note_id) where owner_note_id is not null;
create unique index lesson_digest_items_agent_note_idx on lesson_digest_items (digest_id, agent_note_id) where agent_note_id is not null;
create index lesson_digest_items_owner_fk_idx on lesson_digest_items (owner_note_id) where owner_note_id is not null;
create index lesson_digest_items_agent_fk_idx on lesson_digest_items (agent_note_id) where agent_note_id is not null;

-- Whether this Agent mentions the week's note at all: the card's 以后不用说 sets it false (and its 撤销 true again).
alter table agents add column learned_digest boolean not null default true;

-- Down Migration
-- Drops the three tables and the column: every 用上了 mark, every week's note and which Agents were told 以后不用说 are lost. No note,
-- message or change is touched.
alter table agents drop column learned_digest;
drop table lesson_digest_items;
drop table lesson_digests;
drop table note_uses;
