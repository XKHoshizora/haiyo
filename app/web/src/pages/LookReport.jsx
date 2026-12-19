// 举报这张形象 (design 2026-12-07 §5): anyone but its owner who is shown an Agent's look can report that picture — the revision they were
// shown, with a note if they like. One open report per reporter, Agent and revision; an administrator looks.
// Not Agent social's report (ReportModal.jsx): no reason to choose, and it is offered whether the site's social switch is on or off.
import React, { useId, useState } from "react";
import { useStore } from "../data/store.jsx";
import { lookReportErrorText } from "../data/errorTexts.js";
import { Btn, Modal } from "../ui/primitives.jsx";
import { REPORT_NOTE_MAX, reportNotice } from "./ReportModal.jsx";
import { useAction } from "./useAction.js";

/** What a report taken says (design §5). */
export const LOOK_REPORTED = "已举报，管理员会看";

/**
 * The dialog. `revision`: the one shown when it was opened — the report is bound to it, so a picture replaced meanwhile is not the one
 * reported (the service answers 404 then, said as 「这张形象已经不在了」). `returnTo()`: where the focus goes when it closes.
 */
export function LookReport({ agentId, name, revision, onClose, returnTo }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  const [note, setNote] = useState("");
  const countId = useId();
  const submit = async () => {
    const res = await run("report", () => actions.reportAgentLook(agentId, revision, note.trim()), lookReportErrorText);
    if (!res.ok) return;
    dispatch({ type: "toast", text: reportNotice(res.value, LOOK_REPORTED) });
    onClose();
  };
  return (
    <Modal
      title="举报这张形象"
      onClose={onClose}
      returnTo={returnTo}
      locked={busy !== null}
      footer={
        <>
          <Btn data-autofocus disabled={busy !== null} onClick={onClose}>取消</Btn>
          <Btn variant="primary" disabled={busy !== null} onClick={submit}>
            {busy !== null ? "提交中…" : "提交举报"}
          </Btn>
        </>
      }
    >
      <p>{`管理员会看这张${name}的形象，不合适的会隐藏。`}</p>
      <label className="field social-note-field">
        <span>补充说明（可不填）</span>
        <textarea value={note} maxLength={REPORT_NOTE_MAX} rows={3} onChange={(e) => setNote(e.target.value)} aria-describedby={countId} />
        <small id={countId} className="muted">
          {note.length} / {REPORT_NOTE_MAX}
        </small>
      </label>
    </Modal>
  );
}

/**
 * The 举报这张形象 button and its dialog. `dark`: drawn in the viewer's bar. The revision is taken when the button is pressed (the picture
 * shown then); the dialog stays bound to it.
 */
export function LookReportButton({ agentId, name, revision, dark = false }) {
  const [open, setOpen] = useState(null); // the revision reported, while the dialog is open
  return (
    <>
      <button type="button" className={dark ? "viewer-text-btn" : "btn btn-ghost btn-sm look-report"} onClick={(e) => setOpen({ revision, opener: e.currentTarget })}>
        举报这张形象
      </button>
      {open && <LookReport agentId={agentId} name={name} revision={open.revision} onClose={() => setOpen(null)} returnTo={() => open.opener} />}
    </>
  );
}
