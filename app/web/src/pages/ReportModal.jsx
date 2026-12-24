// Report someone: an Agent (plan A12b; design §1.3), a person, a group or one message (migration 150; the owner's rulings of 2026-12-16).
// One of four reasons and an optional note of at most 500 characters; a message may be attached, so the operator can read it. Whoever is
// reported is told nothing, and never who reported. After a person or a message is reported, blocking that person is offered at once.
import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { BLOCK_MEANS } from "../data/blockCopy.js";
import { friendErrorText, socialErrorText } from "../data/errorTexts.js";
import { iBlocked } from "../state/social.js";
import { isMyAgent, nameOf, ownerOf } from "../state/selectors.js";
import { ME } from "../data/identities.js";
import { Btn, Modal } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/** The four reasons of `POST /api/reports` and `POST /api/reports/content`, with their words. */
export const REPORT_REASONS = [
  ["spam", "垃圾信息或广告"],
  ["harassment", "骚扰"],
  ["privacy", "泄露隐私"],
  ["other", "其他"],
];
export const REPORT_NOTE_MAX = 500;
/** A repeat belongs to the same pending report, even if the person added no note. */
export const reportNotice = (result, submitted = "已提交举报") => result?.fresh === false ? "已合并到之前的举报" : submitted;
/** Beside a message's report: whether the operator may read the message itself. */
export const ATTACH_LINE = "附上这条消息（管理员会看到这条消息的内容）";

/** The dialog's title for each kind of target. */
const titleOf = (target, name) =>
  target.kind === "message" ? "举报这条消息" : target.kind === "group" ? `举报群“${name}”` : `举报${name}`;

/** What there is no longer to report, in a sentence, or "": a group I am not in, a message taken back or removed or out of my sight (the
 * service takes a report of neither: social/content-reports.ts). A person can be reported after we parted. */
function goneText(state, target) {
  if (target.kind !== "group" && target.kind !== "message") return "";
  const conv = state.convs[target.conversationId];
  if (target.kind === "group") return conv ? "" : "你已不在这个群里，不能再举报。";
  const held = conv && [...conv.messages, ...(conv.window?.messages ?? [])].find((m) => m.seq === target.seq);
  return !conv || held?.removed ? "这条消息已经看不到了，不能再举报。" : "";
}

/**
 * `target`: `{kind: "agent", agentId}` | `{kind: "person", personId}` | `{kind: "group", conversationId, title}` |
 * `{kind: "message", conversationId, seq, senderId}`; `agentId` alone is the Agent kind (the social chat's own entry, DetailsPanel.jsx).
 * @param {{target?: object, agentId?: string, onClose: () => void, returnTo?: () => (HTMLElement | null)}} props
 */
export function ReportModal({ target: given, agentId, onClose, returnTo }) {
  const { state, actions, dispatch } = useStore();
  const { busy, run } = useAction();
  const target = given ?? { kind: "agent", agentId };
  // What my own Agent said (a bad answer): none of the first three reasons is likely, nobody is there to be told, and it is my own chat.
  const ownAgent = target.kind === "message" && isMyAgent(state, target.senderId);
  const [reason, setReason] = useState(ownAgent ? "other" : "spam");
  const [note, setNote] = useState("");
  const [attach, setAttach] = useState(true);
  const [offer, setOffer] = useState(null);
  const name =
    target.kind === "agent" ? nameOf(state, target.agentId) : target.kind === "person" ? nameOf(state, target.personId) : target.kind === "group" ? target.title ?? "" : "";
  // Whom blocking is offered for once it is reported: the person reported, or the person behind the message (an Agent's: its owner).
  const writer = target.kind === "person" ? target.personId : target.kind === "message" ? ownerOf(state, target.senderId) : null;
  const blockable = writer && writer !== ME && !iBlocked(state, writer) ? writer : null;

  // What is reported went while this was open: nothing is left to fill in, and 提交举报 could only fail. (Not while my report is on its way,
  // whose answer says how that went, nor once it is made: blocking is still offered.)
  const gone = busy === null && !offer ? goneText(state, target) : "";
  useEffect(() => {
    if (!gone) return;
    dispatch({ type: "toast", text: gone });
    onClose();
  }, [gone]);

  const send = () => {
    const extra = note.trim() ? { note: note.trim() } : {};
    if (target.kind === "agent") return actions.reportAgent({ agentId: target.agentId, reason, ...extra });
    const body =
      target.kind === "person"
        ? { kind: "person", personId: target.personId }
        : target.kind === "group"
          ? { kind: "group", conversationId: target.conversationId }
          : { kind: "message", conversationId: target.conversationId, seq: target.seq, attach };
    return actions.reportContent({ ...body, reason, ...extra });
  };
  const refused = (e) =>
    e?.code !== "not_found" ? socialErrorText(e) : target.kind === "agent" ? "举报没有提交成功，这个 Agent 可能已被删除。" : "举报没有提交成功，可能已经看不到了。";
  // (The dialog closes, or goes on to its offer, before the action is over: `gone` finds nothing in between.)
  const submit = () => run("report", async () => {
    const notice = reportNotice(await send());
    dispatch({ type: "toast", text: notice });
    if (blockable) setOffer({ id: blockable, notice });
    else onClose();
  }, refused);

  const block = async () => {
    const res = await run("block", () => actions.blockPrincipal(offer.id), (e) => friendErrorText("block", e));
    if (res.ok) {
      dispatch({ type: "toast", text: `已拉黑${nameOf(state, offer.id)}` });
      onClose();
    }
  };

  if (offer) {
    const who = nameOf(state, offer.id);
    return (
      <Modal
        title={`要拉黑${who}吗？`}
        onClose={onClose}
        returnTo={returnTo}
        locked={busy !== null}
        footer={
          <>
            <Btn data-autofocus disabled={busy !== null} onClick={onClose}>不用</Btn>
            <Btn variant="danger" disabled={busy !== null} onClick={block}>{busy !== null ? "处理中…" : "确认拉黑"}</Btn>
          </>
        }
      >
        <p>{offer.notice}。{BLOCK_MEANS}</p>
      </Modal>
    );
  }
  return (
    <Modal
      title={titleOf(target, name)}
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
      <fieldset className="social-policy social-ui">
        <legend>举报的原因</legend>
        {REPORT_REASONS.map(([value, label]) => (
          <label key={value} className="social-option">
            <input type="radio" name="report-reason" value={value} checked={reason === value} onChange={() => setReason(value)} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <label className="field social-note-field">
        <span>补充说明（可不填）</span>
        <textarea value={note} maxLength={REPORT_NOTE_MAX} rows={3} onChange={(e) => setNote(e.target.value)} aria-describedby="report-note-count" />
        <small id="report-note-count" className="muted">
          {note.length} / {REPORT_NOTE_MAX}
        </small>
      </label>
      {target.kind === "message" && (
        <label className="check">
          <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} />
          {ATTACH_LINE}
        </label>
      )}
      <p className="muted">{ownAgent ? "管理员看不到这个聊天里的其他内容。" : "被举报的人不会知道是谁举报的。"}</p>
    </Modal>
  );
}

/** The report dialog the store holds open (`report/open`): from a message's menu, a person's sheet or a group's page. */
export function ReportHost() {
  const { state, dispatch } = useStore();
  if (!state.reportTarget) return null;
  return <ReportModal target={state.reportTarget} onClose={() => dispatch({ type: "report/close" })} />;
}
