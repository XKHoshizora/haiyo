-- Up Migration
-- Two more choices of one person about one chat of theirs, beside the mute (138) and the pin (183); as those, they belong to one stay, and no row
-- of the conversation or of the other members changes. `marked_unread`: 标为未读, until the chat is opened. `hidden_seq`: 不显示该聊天, the seq the
-- chat had come to when it was taken off the list; it is off while nothing was said after that, so nobody has to clear it. Null: on the list.
alter table memberships add column marked_unread boolean not null default false, add column hidden_seq bigint;

-- Down Migration
alter table memberships drop column marked_unread, drop column hidden_seq;
