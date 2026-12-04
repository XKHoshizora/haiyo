-- Up Migration
-- A persona proposal (user test of 2026-12-04, the "it asks you" set-up) may also name how the Agent calls its owner (`appellation`, the
-- field the form's 怎么称呼你 writes) and what the conversation learned about the owner (`about`, a JSON array of 0–5 plain texts, the card's
-- 关于你): on 确认 each item goes to the owner's notes through the ordinary memory write. Null: the proposal names none.
alter table persona_proposals add column appellation text;
alter table persona_proposals add column about jsonb;
-- The reply queued when its owner confirms a proposal (`confirms`): its run is told to say, in its own words, that the settings are in
-- effect — quiet as a greeting is (no failure shown, it gives way to its owner's next message).
alter table agent_runs add column confirms boolean not null default false;

-- Down Migration
alter table agent_runs drop column confirms;
alter table persona_proposals drop column about;
alter table persona_proposals drop column appellation;
