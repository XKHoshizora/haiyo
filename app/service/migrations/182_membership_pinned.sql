-- Up Migration
-- A chat kept at the top of its member's own list. As with the mute (138), the choice belongs to one stay, and no row of the conversation or of
-- the other members changes when a person switches it.
alter table memberships add column pinned boolean not null default false;

-- Down Migration
alter table memberships drop column pinned;
