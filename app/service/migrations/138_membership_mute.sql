-- Up Migration
-- The choice belongs to one stay. Rejoining a group starts with sound, just as it starts with a new
-- read marker. No row of the conversation or of the other members changes when a person switches it.
alter table memberships add column muted boolean not null default false;

-- Down Migration
alter table memberships drop column muted;
