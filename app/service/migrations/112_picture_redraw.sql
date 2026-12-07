-- Up Migration
-- Pictures in chat, the owner's 重新生成 on a failed picture card (docs/design/2026-12-08-picture-retry.md): a picture that did not
-- come may be asked for again, as a NEW attempt for the same owner message.
--  - `image_generations.n`: the attempt (the key already is `(agent_id, conversation_id, trigger_seq, n)`); 093 held it at 1, now any
--    attempt from 1 up. Each attempt is its own record, with its own reservation and its own capture; an earlier one is never changed.
--  - `agent_runs.redraw_seq`: the owner message a reply run draws for again (the owner pressed 重新生成): such a run may reserve the next
--    attempt when the latest ended without a picture that may be tried again. Null for every other run.
-- Nothing else changes; no row is written.
alter table image_generations drop constraint image_generations_n_check;
alter table image_generations add constraint image_generations_n_check check (n >= 1);
alter table agent_runs add column redraw_seq bigint check (redraw_seq is null or redraw_seq > 0);

-- Down Migration
-- (Refused while any picture record is a later attempt: each holds what was reserved and charged for it, which the code before 112 cannot
-- read. Otherwise the runs forget which were redraws — a redraw still queued or running answers its owner's message as an ordinary reply,
-- from the message's record — and the attempt is held at 1 again.)
do $$
declare
  later integer;
begin
  select count(*) into later from image_generations where n > 1;
  if later > 0 then
    raise exception '112 down refused: % picture record(s) are later attempts (n > 1); they hold what was reserved and charged for each', later;
  end if;
end
$$;
alter table agent_runs drop column redraw_seq;
alter table image_generations drop constraint image_generations_n_check;
alter table image_generations add constraint image_generations_n_check check (n = 1);
