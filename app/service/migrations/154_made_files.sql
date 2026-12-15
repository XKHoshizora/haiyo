-- Up Migration
-- A file an Agent made from a structure (design 2026-12-16, docs/design/2026-12-16-office-files.md §1, §3): beside the file, the
-- checked structure it was built from (`made`: what `read_file` and a later reply show the model, so that a change is a change to the
-- structure, never to the bytes) and what the chat shows under its card (`preview`: the first rows, about 1 KB). Both live and die with
-- the attachment's own row, so nothing else needs to forget them. Two nullable columns, no rewrite; the code before 154 never reads them.
alter table attachments
  add column made jsonb,
  add column preview jsonb;

-- Down Migration
-- Every made file stays as it is, a download. A later reply reads it as any workbook people send, and its card shows no preview.
alter table attachments
  drop column preview,
  drop column made;
