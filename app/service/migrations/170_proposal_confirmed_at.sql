-- Up Migration
-- A card can be confirmed long after it was posted. Earlier confirmations have no reliable time.
alter table persona_proposals add column confirmed_at timestamptz;

-- Down Migration
alter table persona_proposals drop column confirmed_at;
