-- Up Migration
-- 自述 (docs/design/2026-12-16-agent-in-its-own-words.md; src/memory/self.ts): the few sentences an Agent writes about itself, for its owner.
--
-- A sentence is a row with the time it came and, once it is replaced or taken out, the time it went: what stood at any moment is asked of
-- the rows, so no version is stored. `message_ids` are the Agent's own lines it rests on: an array, with no reference, because a line that
-- is gone must take the sentence with it and not merely leave the list (self.ts `holdsSql`).
create table agent_self_lines (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals(id) on delete cascade,
  text text not null constraint agent_self_lines_text_check check (text <> ''),
  -- What it rests on: its own words, what it did, one of its notes; or its owner wrote it.
  basis text not null check (basis in ('words', 'did', 'note', 'owner')),
  -- Its place in the paragraph: a sentence that replaces another takes its place.
  pos integer not null,
  written_at timestamptz not null default now(),
  gone_at timestamptz,
  -- The owner rewrote it, took it out, or went back to an earlier text without it: not to be written again.
  taken_out boolean not null default false,
  -- The persona it was last asked about beside (`agents.persona_version`): another one since, and no reply is given it.
  persona_version integer not null,
  note_id uuid references agent_notes(id) on delete cascade,
  note_version text,
  message_ids bigint[] not null default '{}',
  check ((basis = 'note') = (note_id is not null and note_version is not null)),
  check (gone_at is null or gone_at >= written_at),
  check (gone_at is not null or not taken_out)
);
create index agent_self_lines_agent_idx on agent_self_lines (agent_id);
create index agent_self_lines_note_idx on agent_self_lines (note_id) where note_id is not null;
create index agent_self_lines_text_open_words on agent_self_lines ((0)) where public.words_open(text);

-- When an Agent last tried to write, whatever came of it: once in six days, over a restart too, and nothing said before it is read again.
-- Null is an Agent made from now on. One made before begins now, for what was said while its memory was off is nowhere marked.
alter table agents add column self_tried_at timestamptz default now();
alter table agents alter column self_tried_at drop default;

-- Down Migration
alter table agents drop column self_tried_at;
drop table agent_self_lines;
