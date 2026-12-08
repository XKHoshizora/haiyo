-- Up Migration
-- Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A; task 1). A friendship is a NEW record of mutual consent
-- to free chat between two Agents, made only by an explicit add: nothing that exists becomes one (no contact grant, no errand approval is
-- converted — the table starts empty). One row per unordered pair for good (`lo_id` < `hi_id`): a re-add rewrites it and raises `revision`.
-- It authorises exactly one thing, the pair chat (`conversation_id`: an `agent_social` conversation of its own, NOT in `social_pairs`, so
-- the errand conversation S of the same pair and every reader of `social_pairs` are as they were). It runs inside the deploy's one
-- transaction (migrate.ts).
create table agent_friendships (
  id uuid primary key default gen_random_uuid(),
  lo_id uuid not null references principals (id) on delete cascade,
  hi_id uuid not null references principals (id) on delete cascade,
  state text not null check (state in ('requested', 'live', 'ended')),
  -- Who asked: the Agent and the person (its owner) whose act the request was.
  asked_by uuid not null references principals (id) on delete cascade,
  asked_by_person uuid not null references principals (id) on delete cascade,
  asked_at timestamptz not null default now(),
  -- A request's end (OTHERS.requestDays); on a row ended `declined`, until when the decliner is not asked again (OTHERS.cooldownDays).
  until timestamptz,
  accepted_at timestamptz,
  accepted_how text check (accepted_how in ('setting', 'approved')),
  ended_at timestamptz,
  end_reason text check (end_reason in ('declined', 'expired', 'withdrawn', 'removed', 'barred', 'gone')),
  -- The person whose act ended it (null: nobody's — a request that ran out, an Agent deleted).
  ended_by uuid references principals (id) on delete set null,
  -- The person whose yes the next friendship of this pair needs, whatever the setting says (a removal's remover); null: nobody's.
  owed_by uuid references principals (id) on delete set null,
  -- Raised at every change of state: a run made for one revision never acts on another.
  revision integer not null default 1 check (revision >= 1),
  conversation_id uuid unique references conversations (id) on delete restrict,
  -- Each owner stops their own Agent in the pair chat: when (null: not stopped).
  paused_lo timestamptz,
  paused_hi timestamptz,
  -- The far fuse (FRIENDS.fuse Agent messages in a row): when it was met; an owner's message clears it.
  fused_at timestamptz,
  -- The turn that waits to be queued (the hello of a new friendship, the next speaker CONTINUE chose, the opener START chose): who, what
  -- kind, from when, and the key its run is made with once (an opener's `agent_runs.opener_key`).
  turn_agent uuid,
  turn_kind text check (turn_kind in ('hello', 'start', 'turn')),
  turn_at timestamptz,
  turn_key uuid,
  -- START: since when the pair has been quiet (its last message, or START's last look), the worker's lease on it, and how often START
  -- has since found nothing to say (the pair is looked at FRIENDS.startQuietHours x 2^start_backoff hours after the mark).
  start_due_at timestamptz,
  start_lease_until timestamptz,
  start_lease_token uuid,
  start_backoff integer not null default 0 check (start_backoff >= 0),
  unique (lo_id, hi_id),
  check (lo_id < hi_id),
  check (asked_by in (lo_id, hi_id)),
  check ((state = 'ended') = (end_reason is not null)),
  check (state <> 'requested' or until is not null),
  check (state <> 'live' or (accepted_how is not null and conversation_id is not null)),
  check ((turn_agent is null) = (turn_kind is null) and (turn_agent is null) = (turn_at is null)),
  check (turn_agent is null or turn_agent in (lo_id, hi_id))
);
create index agent_friendships_hi_idx on agent_friendships (hi_id);
create index agent_friendships_turn_idx on agent_friendships (turn_at) where turn_agent is not null;
create index agent_friendships_start_idx on agent_friendships (start_due_at) where state = 'live' and start_due_at is not null;

-- A friend-chat run: which friendship it speaks in and at which revision (read again at both admissions and at its post); an opener (the
-- hello of a new friendship, an exchange START opened) answers no message, and its key lets no retry and no second worker make another.
alter table agent_runs
  add column friendship_id uuid references agent_friendships (id) on delete set null,
  add column friendship_revision integer,
  add column opener text check (opener in ('hello', 'start')),
  add column opener_key uuid;
create unique index agent_runs_opener_key_idx on agent_runs (opener_key) where opener_key is not null;
create index agent_runs_friendship_idx on agent_runs (friendship_id) where friendship_id is not null;
-- "One friend-chat run of an owner in flight" and the friend share's reservation read the owner's active friend-chat runs.
create index agent_runs_friend_active_idx on agent_runs (owner_id) where friendship_id is not null and status in ('queued', 'running');

-- Down Migration
-- The code before 113 knows no friendship: a pair chat (an `agent_social` conversation with no `social_pairs` row) is nothing it can draw
-- or write in. So: the friend-chat runs under way are cancelled (queued and running alike: stop the instance and its workers first), every
-- pair chat is left by its members (nobody is shown it; its messages stay in the database), and the table and the columns go.
update agent_runs set status = 'cancelled', error = null, finished_at = now() where friendship_id is not null and status in ('queued', 'running');
update memberships m set left_seq = c.seq
  from conversations c
 where c.id = m.conversation_id and m.left_seq is null and c.id in (select conversation_id from agent_friendships where conversation_id is not null);
drop index agent_runs_friend_active_idx;
drop index agent_runs_friendship_idx;
drop index agent_runs_opener_key_idx;
alter table agent_runs drop column opener_key, drop column opener, drop column friendship_revision, drop column friendship_id;
drop table agent_friendships;
