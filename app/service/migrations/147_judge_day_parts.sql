-- Up Migration
-- Of the judgements the site asked for on a site day (`calls`, everyone's), how many two kinds of call took that no table of their own
-- counts: what is said in groups that nobody asked an Agent about — whether one volunteers a reply, what listening Agents hear —
-- (`unasked_calls`, held to PROACTIVE.judgeShare), and the question asked after a reply that called no tool (`optional_calls`, held to
-- its own twentieth of the day). Before this the second was counted as friend chats', and the first as memory's.
alter table judge_usage
  add column unasked_calls integer not null default 0 check (unasked_calls >= 0),
  add column optional_calls integer not null default 0 check (optional_calls >= 0);
-- Memory's part is read as the sum of its own rows of the day.
create index memory_judge_usage_day_idx on memory_judge_usage (day);

-- Down Migration
drop index memory_judge_usage_day_idx;
alter table judge_usage drop column optional_calls, drop column unasked_calls;
