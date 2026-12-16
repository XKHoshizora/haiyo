-- Up Migration
-- Of the judgements the site asked for on a site day (`calls`, everyone's), how many were a picture's questions (whether a reply invited
-- a portrait and its owner agreed, which picture was meant, whose words a description carries): held to their own twentieth of the day,
-- each taken before it is asked (src/judge/day.ts). Before this they were counted in the total alone and never refused, and so could take
-- the last of what the privacy guards and errands need. A day counted before this starts at 0.
alter table judge_usage add column picture_calls integer not null default 0 check (picture_calls >= 0);

-- Down Migration
alter table judge_usage drop column picture_calls;
