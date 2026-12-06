-- Up Migration
-- The Agent's look (design 2026-12-07, docs/design/2026-12-07-agent-look.md §6; README "Migration 089"): one picture and one current
-- description per Agent. It runs inside the deploy's one transaction (migrate.ts); the code before it never reads these tables.
--
-- `agent_looks`: one optional row per Agent. `revision` counts every upload, removal and takedown and is never reused (a removal keeps
-- the row, in state `none`, so the next upload goes on from it). `state`: `none` (no picture), `private` (its owner alone sees it: a
-- held Agent's upload) or `shown`; the two files (`full`, long side ≤ 1536, and `card`, ≤ 768: the server's re-encode) are there
-- exactly when the state is not `none`. `description` is what the Agent says it looks like: its owner's text or the writer's draft
-- (`description_source`, null exactly when there is no text), at most the persona's far limit (agents/persona.ts PERSONA_MAX, 20 000
-- characters: the owner's ruling of 2026-12-07, no fixed short cap and nothing cut). `job` and `job_lease_until`: the description
-- writer's work on the current revision. `held`: an operator's takedown holds later uploads `private` until released.
create table agent_looks (
  agent_id uuid primary key references principals (id) on delete cascade,
  revision integer not null check (revision > 0),
  state text not null check (state in ('none', 'private', 'shown')),
  full_key text,
  card_key text,
  description text not null default '' check (char_length(description) <= 20000),
  description_source text check (description_source in ('owner', 'writer')),
  job text not null default 'idle' check (job in ('idle', 'queued', 'running', 'failed', 'no_model', 'no_budget')),
  job_lease_until timestamptz,
  held boolean not null default false,
  updated_at timestamptz not null default now(),
  constraint agent_looks_files check ((state = 'none') = (full_key is null) and (state = 'none') = (card_key is null)),
  constraint agent_looks_source check ((description = '') = (description_source is null))
);
-- The blob sweep (attachments/pending.ts) asks whether a held key is still referenced, by either key.
create index agent_looks_full_key_idx on agent_looks (full_key) where full_key is not null;
create index agent_looks_card_key_idx on agent_looks (card_key) where card_key is not null;
-- The writer's queue.
create index agent_looks_job_idx on agent_looks (agent_id) where job in ('queued', 'running');

-- Reports of a look, each bound to the revision shown (one open report per reporter, Agent and revision).
create table look_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references principals (id) on delete cascade,
  agent_id uuid not null references principals (id) on delete cascade,
  revision integer not null check (revision > 0),
  note text not null default '' check (char_length(note) <= 500),
  created_at timestamptz not null default now(),
  handled_at timestamptz,
  outcome text check (outcome in ('hidden', 'dismissed', 'superseded')),
  constraint look_reports_handled check ((handled_at is null) = (outcome is null))
);
create unique index look_reports_one_open_idx on look_reports (reporter_id, agent_id, revision) where handled_at is null;
create index look_reports_open_idx on look_reports (created_at) where handled_at is null;

-- The description writer's budget: calls per day, for the site (`site`) and per owner (the owner's id).
create table look_days (
  scope text not null,
  day date not null,
  calls integer not null default 0 check (calls >= 0),
  primary key (scope, day)
);

-- Down Migration
-- Every look file is held in pending_blobs first (the sweep deletes it once nothing references it: nothing will), then the open look
-- reports become reports of the Agent (`agent_reports`, reason `other`, the note kept): one per reporter and Agent, the newest, and an
-- open report the reporter already has on that Agent wins. Every look, description, handled report and budget count is lost.

insert into pending_blobs (key)
  select full_key from agent_looks where full_key is not null
  union select card_key from agent_looks where card_key is not null
  on conflict (key) do nothing;

insert into agent_reports (reporter_id, target_kind, agent_id, reason, note, created_at)
  select distinct on (lr.reporter_id, lr.agent_id) lr.reporter_id, 'agent', lr.agent_id, 'other', nullif(lr.note, ''), lr.created_at
    from look_reports lr
   where lr.handled_at is null
   order by lr.reporter_id, lr.agent_id, lr.created_at desc, lr.revision desc
  on conflict (reporter_id, agent_id) where handled_at is null do nothing;

drop table look_days;
drop table look_reports;
drop table agent_looks;
