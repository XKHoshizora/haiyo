-- Up Migration
-- 越用越懂你, slice 1 (docs/design/2026-12-08-knows-you-better.md, "Slice 1 as built"): how an owner likes one of their Agents to speak to
-- them, learned from their own complaints in their OWN conversation with it. A table of its own, and not a kind of note: every place that
-- reads notes (a group, a visitor, an errand, a friend, a picture) reads `owner_notes` and `agent_notes`, so none of them can be shown a
-- row of this one by forgetting a condition. memory/manners.ts is the only code that names these two tables.
--
-- `agent_manners` — one wish, in one short sentence the review wrote (`text`), of one of eight kinds (`direction`). `active_since` is its
-- whole state: null while it is only noticed (还在留意), else since when the Agent speaks so. `against_id`: the other one it is the
-- opposite of, as the review said. `form`: how sure the decision model was that the wish is only about wording — never missing: a wish
-- is written only once that was asked and passed, and it counts only while it still reaches the threshold of the day.
create table agent_manners (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references principals (id) on delete cascade,
  direction text not null check (direction in ('shorter', 'detailed', 'plainer', 'tone', 'format', 'order', 'address', 'language')),
  text text not null check (char_length(text) between 1 and 600),
  against_id uuid references agent_manners (id) on delete set null,
  active_since timestamptz,
  form real not null check (form between 0 and 1),
  created_at timestamptz not null default now()
);
create index agent_manners_agent_idx on agent_manners (agent_id);
create index agent_manners_against_idx on agent_manners (against_id) where against_id is not null;

-- What each one rests on: the owner's own messages, as pointers — no text, and no day either (a message has its time). `score` is how sure
-- the decision model was that the line is such a complaint. A line is written only when it reached the threshold of the day; its score is
-- kept so that a threshold raised later can tell what no longer reaches it.
create table agent_manner_lines (
  manner_id uuid not null references agent_manners (id) on delete cascade,
  message_id bigint not null references messages (id) on delete cascade,
  score real check (score between 0 and 1),
  primary key (manner_id, message_id)
);
create index agent_manner_lines_message_idx on agent_manner_lines (message_id);

-- Down Migration
-- Everything the Agents had picked up of how their owners like to be spoken to is lost. No note, message or Agent changes.
drop table agent_manner_lines;
drop table agent_manners;
