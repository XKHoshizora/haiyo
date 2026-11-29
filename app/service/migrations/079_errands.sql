-- Up Migration
-- Errands (托办), ring 1 (docs/design/2026-11-28-errands-v2-design.md, docs/design/2026-11-28-errands-plan.md, Step 0): an owner A asks
-- their Agent X to talk something over with another Agent Y (owner B, or A again). One row of `errands` per thread; nothing reads these
-- tables until the errands lanes land, and with `ERRANDS.enabled` false nothing ever writes them.
create table errands (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals(id),         -- A, the asking owner
  initiator_id uuid not null references principals(id),     -- X, A's Agent
  target_id uuid not null references principals(id),        -- Y (principals, not agents: room for a person, ring 3)
  target_owner_id uuid not null references principals(id),  -- B (= A for the same owner)
  own_conversation_id uuid not null references conversations(id),   -- A's own conversation with X
  conversation_id uuid references conversations(id),        -- S; null until the opening's post
  strong boolean not null,                                  -- how the recipient was resolved
  state text not null check (state in ('drafting', 'holding', 'open', 'done', 'ended')),
  end_reason text check (end_reason in ('cancelled', 'withdrawn', 'private', 'expired', 'declined', 'unavailable', 'needs_approval')),
  end_cause text check (end_cause in ('asker_share', 'asker_turns', 'others_limit', 'paused', 'deleted', 'model', 'money', 'lost', 'switch', 'judge', 'too_long')),
  end_side text check (end_side in ('initiator', 'target')),         -- whose turn could not be made (of unavailable)
  ended_by uuid references principals(id),
  check ((state = 'ended') = (end_reason is not null)),
  check (state in ('drafting', 'holding', 'ended') or conversation_id is not null),
  opening_text text,
  opening_attempt smallint not null default 1 check (opening_attempt in (1, 2)),
  hold_until timestamptz,
  revision integer not null default 0,
  notes_revision integer not null default -1,               -- the revision whose notes pass has finished
  notes_started_at timestamptz,                             -- a pass's lease
  thread_seq bigint not null default 0,
  next_side text check (next_side in ('initiator', 'target')),
  initiator_turns smallint not null default 0, target_turns smallint not null default 0,
  initiator_searches smallint not null default 0, target_searches smallint not null default 0,
  initiator_reports smallint not null default 0, target_reports smallint not null default 0,   -- interim reports
  initiator_late smallint not null default 0, target_late smallint not null default 0,         -- late reports
  extensions smallint not null default 0,
  waits smallint not null default 0,
  initiator_owed text check (initiator_owed in ('opening', 'rewrite', 'extension', 'step', 'interim', 'final', 'late')),
  target_owed text check (target_owed in ('answer', 'final', 'late')),
  requeued boolean not null default false,
  idle_since timestamptz,
  created_at timestamptz not null default now(),
  opened_at timestamptz, ended_at timestamptz, listening_until timestamptz
);
create unique index errands_one_open_per_pair on errands (least(initiator_id, target_id), greatest(initiator_id, target_id)) where state in ('drafting', 'holding', 'open');
create index errands_live on errands (state) where state in ('drafting', 'holding', 'open') or listening_until is not null;
create index errands_own on errands (own_conversation_id) where initiator_owed is not null;

create table errand_instructions (
  id uuid primary key default gen_random_uuid(),
  own_conversation_id uuid not null references conversations(id),
  max_seq bigint not null,
  call_seqs bigint[] not null,
  ask_run_id uuid not null references agent_runs(id),
  outcome text not null check (outcome in ('started', 'extended', 'not_named', 'ambiguous', 'whose', 'not_asked', 'in_thread', 'needs_approval', 'declined', 'limit')),
  errand_id uuid references errands(id),
  revision integer,
  matched_id uuid references principals(id),
  created_at timestamptz not null default now(),
  unique (own_conversation_id, max_seq)
);

create table errand_notes (
  errand_id uuid not null references errands(id),
  revision integer not null,
  note_kind text not null check (note_kind in ('owner', 'self')),
  note_id uuid not null,
  note_version text not null,
  vault boolean not null,
  how text not null check (how in ('use', 'typed', 'named', 'related', 'said', 'unsaid')),
  primary key (errand_id, note_kind, note_id)
);

create table errand_reports (
  id uuid primary key default gen_random_uuid(),
  errand_id uuid not null references errands(id),
  side text not null check (side in ('initiator', 'target')),
  n smallint not null,
  kind text not null check (kind in ('interim', 'final', 'late')),
  text text not null,
  created_at timestamptz not null default now(),
  unique (errand_id, side, n)
);

create table errand_deliveries (
  id uuid primary key default gen_random_uuid(),
  errand_id uuid not null references errands(id),
  owner_id uuid not null references principals(id),         -- whose own conversation it goes to
  agent_id uuid not null references principals(id),         -- that owner's Agent: the conversation, and the sender or actor
  kind text not null check (kind in ('card', 'received', 'vault', 'line', 'report')),
  code text not null default '',
  n smallint not null default 0,
  report_id uuid references errand_reports(id),
  message_id bigint,                                        -- messages.id (bigserial), once delivered
  created_at timestamptz not null default now(),
  unique (errand_id, owner_id, kind, code, n)
);
create index errand_deliveries_pending on errand_deliveries (created_at) where message_id is null;

create table errand_judge_usage (
  owner_id uuid not null references principals(id),
  day date not null,
  calls integer not null default 0,
  primary key (owner_id, day)
);

create table errand_marks (key text primary key, at timestamptz not null default now());

alter table agent_runs
  add column errand_id uuid references errands(id),
  add column errand_step text check (errand_step in ('opening', 'extension', 'step', 'answer', 'report')),
  add column errand_report text check (errand_report in ('interim', 'final', 'late')),
  add column errand_turn smallint,
  add column errand_revision integer,
  add column errand_thread_seq bigint,
  add constraint agent_runs_errand_step check ((errand_id is null) = (errand_step is null)),
  add constraint agent_runs_errand_report check ((errand_step = 'report') = (errand_report is not null));
create index agent_runs_errand on agent_runs (errand_id) where errand_id is not null;

-- Down Migration
-- (Every errand, the notes it listed, its reports and what was still to be delivered are deleted for good; runs keep no trace of which
-- errand they served.)
alter table agent_runs
  drop constraint agent_runs_errand_report, drop constraint agent_runs_errand_step,
  drop column errand_thread_seq, drop column errand_revision, drop column errand_turn,
  drop column errand_report, drop column errand_step, drop column errand_id;
drop table errand_marks;
drop table errand_judge_usage;
drop table errand_deliveries;
drop table errand_reports;
drop table errand_notes;
drop table errand_instructions;
drop table errands;
