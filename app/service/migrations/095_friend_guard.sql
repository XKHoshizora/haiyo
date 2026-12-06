-- Up Migration
-- Agent friends, step A task 3 (design §3.2, §4.4): the friends' judge bucket and the one redraft of a line the guard refused.
--
-- `friend_judge_usage`: the judgement calls friend chats make for an owner on a site day, by what they are for — CONTINUE (who speaks
-- next), the guard's `reveals` before a line is posted, START (whether a quiet pair opens an exchange). A count of its own, reserved
-- atomically before a call is sent (agents/friends/judge.ts): never in `errand_judge_usage`, `memory_judge_usage` or `judge_usage`, so
-- friend chats take nothing from the errands', memory's or the groups' judgements.
create table friend_judge_usage (
  owner_id uuid not null references principals (id) on delete cascade,
  day date not null,
  continue_calls integer not null default 0 check (continue_calls >= 0),
  guard_calls integer not null default 0 check (guard_calls >= 0),
  start_calls integer not null default 0 check (start_calls >= 0),
  primary key (owner_id, day)
);
create index friend_judge_usage_day_idx on friend_judge_usage (day);

-- A line the guard refused is drafted once more (told only that it touched something not to be said): the turn that waits on the
-- friendship says so, and so does the run made of it. A second refusal ends the turn.
alter table agent_friendships add column turn_redraft boolean not null default false;
alter table agent_runs add column friend_redraft boolean;

-- Down Migration
-- The counts of today's friend-chat judgements are lost (the code before 095 asks none); a redraft that waited is drafted as a first try.
alter table agent_runs drop column friend_redraft;
alter table agent_friendships drop column turn_redraft;
drop table friend_judge_usage;
