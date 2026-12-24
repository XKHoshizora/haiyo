-- Up Migration
-- 自述 (docs/design/2026-12-16-agent-in-its-own-words.md; src/memory/self.ts): the few sentences an Agent writes about itself, for its owner.
--
-- `message_ids` are the Agent's own lines a sentence rests on: an array, with no reference, because a line that is gone must take the
-- sentence with it and not merely leave the list (self.ts `HOLDS`).
create table agent_self_lines (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals(id) on delete cascade,
  text text not null constraint agent_self_lines_text_check check (text <> ''),
  -- Its place in the text too: the owner's own words take that of the sentence they stand for.
  written_at timestamptz not null default now(),
  -- The owner took it out or rewrote it: shown to nobody and used nowhere, and kept so that it is not written again.
  removed_at timestamptz,
  -- The persona it was last asked about beside (`agents.persona_version`).
  persona_version integer not null,
  -- None: its owner wrote it.
  message_ids bigint[] not null default '{}'
);
create index agent_self_lines_agent_idx on agent_self_lines (agent_id);
create index agent_self_lines_text_open_words on agent_self_lines ((0)) where public.words_open(text);

-- Two moments, because a try that failed waits a day and has read nothing: up to when what an Agent said was read for its text, and when
-- it may try next. Null is an Agent made from now on. One made before begins now: what was said while its memory was off is nowhere marked.
alter table agents add column self_read_at timestamptz default now(), add column self_next_at timestamptz;
alter table agents alter column self_read_at drop default;

-- Down Migration
alter table agents drop column self_next_at, drop column self_read_at;
drop table agent_self_lines;
