-- Up Migration
-- A person's time zone (task TZ; the owner's decision of 2026-12-07: the system keeps time in UTC, every person sees and hears THEIR
-- local time). The IANA name their client said last (`X-Time-Zone` on GET /api/me and GET /api/sync, src/accounts/zone.ts); null —
-- every account that exists when this runs, and one whose client never said one — reads UTC. Never a setting the person touches. What it
-- decides: what an Agent is told "now" is when it answers this person, the dates its tools give them, a reset time written for them. Not
-- the accounting day (SITE_TIMEZONE). It runs inside the deploy's one transaction (migrate.ts).

alter table accounts
  add column time_zone text
  check (time_zone is null or length(time_zone) between 1 and 64);

-- Down Migration
-- Drops the column: every person's zone is lost; the code before 093 tells every Agent the site's day and time (SITE_TIMEZONE), and this
-- code on that schema reads UTC for everybody until it is applied again (and each client says its zone again at its next start).

alter table accounts drop column time_zone;
