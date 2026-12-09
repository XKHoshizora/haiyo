-- Up Migration
-- The pictures a drawing was made from (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md, Storage): one row per
-- picture an Agent listed in `generate_image`'s `images`, in the order it listed them (`position`, from 1). What a redraw (重新生成)
-- sends again, and what the picture's card shows small. A picture that is deleted later leaves its row with no attachment
-- (`attachment_id` null): the redraw then knows one is gone. A new table: no existing row changes, and the code before it reads none
-- of it.

create table image_generation_inputs (
  generation_id uuid not null references image_generations (id) on delete cascade,
  position integer not null check (position >= 1),
  attachment_id uuid references attachments (id) on delete set null,
  primary key (generation_id, position)
);

-- (The attachment's own deletion finds its rows by this.)
create index image_generation_inputs_attachment on image_generation_inputs (attachment_id) where attachment_id is not null;

-- Down Migration
-- Drops the table: which pictures each drawing was made from is lost. No other row changes.

drop table image_generation_inputs;
