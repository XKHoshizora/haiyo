-- Up Migration
-- A persona proposal (user test of 2026-12-04, the "it asks you" set-up) may also name how the Agent calls its owner (`appellation`, the
-- field the form's 怎么称呼你 writes) and what the conversation learned about the owner (`about`, a JSON array of 0–5 plain texts, the card's
-- 关于你): on 确认 each item goes to the owner's notes through the ordinary memory write. Null: the proposal names none.
alter table persona_proposals add column appellation text;
alter table persona_proposals add column about jsonb;
-- What 确认 made of it (fix round): the 称呼 its owner had set in the profile since the card was made, kept in place of the card's untouched
-- suggestion (`kept_appellation`; null: none kept), and the 关于你 items that were not written (`not_kept`, a JSON array of {text, why}:
-- `rule`, what the memory writer refuses, or `full`, no room left; null: none). A confirmed row's persona, intro, field, 称呼 and 关于你 are
-- what its owner confirmed.
alter table persona_proposals add column kept_appellation text;
alter table persona_proposals add column not_kept jsonb;
-- The reply queued when its owner confirms a proposal (`confirms`): its run is told to say, in its own words, that the settings are in
-- effect — quiet as a greeting is (no failure shown, it gives way to its owner's next message).
alter table agent_runs add column confirms boolean not null default false;

-- Down Migration
alter table agent_runs drop column confirms;
alter table persona_proposals drop column if exists not_kept;
alter table persona_proposals drop column if exists kept_appellation;
alter table persona_proposals drop column about;
alter table persona_proposals drop column appellation;
