import React from "react";
import { useStore } from "../data/store.jsx";
import { isAgent, nameOf } from "../state/selectors.js";
import { directConvWith, iBlocked } from "../state/social.js";
import { friendErrorText } from "../data/errorTexts.js";
import { Modal, Btn, Notice } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/**
 * The two quiet lines that keep a person off, at the foot of their card (Contacts.jsx) and of their profile (PersonProfile.jsx): 拉黑 — once I
 * have, 解除拉黑, under `blockedNote`, unless the page offers that itself (`lift` false) —, whose dialog the page holds (`onBlock`), and 举报
 * (`report`): the store's report dialog (ReportModal.jsx), which offers blocking right after.
 */
export function BlockAndReport({ id, name, onBlock, report = true, lift = true, blockedNote = null }) {
  const { state, dispatch } = useStore();
  const blocked = iBlocked(state, id);
  return (
    <>
      {blocked && lift && (
        <>
          {blockedNote}
          <button type="button" className="quiet-action" aria-label={`解除拉黑${name}`} onClick={onBlock}>
            解除拉黑
          </button>
        </>
      )}
      {!blocked && (
        <button type="button" className="quiet-action quiet-danger" aria-label={`拉黑${name}`} onClick={onBlock}>
          拉黑
        </button>
      )}
      {report && (
        <button type="button" className="quiet-action" aria-label={`举报${name}`} onClick={() => dispatch({ type: "report/open", target: { kind: "person", personId: id } })}>
          举报
        </button>
      )}
    </>
  );
}

/**
 * Confirm blocking `target` (a person), or lifting my block when I have one. `name`: what they are called when the page does not hold them (a
 * search's result). What it says of the private chat is said only to two who have one.
 */
export function BlockModal({ target, name: given = null, onClose }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  const blocked = iBlocked(state, target);
  const name = given ?? nameOf(state, target);
  const agent = isAgent(state, target);
  const chat = Boolean(directConvWith(state, target));
  const confirm = async () => {
    const action = blocked ? "unblock" : "block";
    const res = await run(action, () => (blocked ? actions.unblockPrincipal(target) : actions.blockPrincipal(target)), (e) => friendErrorText(action, e));
    if (res.ok) onClose();
  };
  return (
    <Modal
      title={blocked ? `解除对${name}的拉黑` : `拉黑${name}`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant={blocked ? "primary" : "danger"} disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : blocked ? "解除我的拉黑" : "确认拉黑"}
          </Btn>
        </>
      }
    >
      {blocked ? (
        <>
          <p>只解除你自己的拉黑。</p>
          <Notice tone="info">如果你们仍是好友，并且对方没有拉黑你，私聊就可以继续发送；否则需要重新成为好友，或等对方解除拉黑。</Notice>
        </>
      ) : agent ? (
        <>
          <p>
            你要拉黑 <strong>{name}</strong>：
          </p>
          <ul className="plain-list">
            <li>{`你和${name}的对话会结束，${name}不再回你的话。聊天记录还在。`}</li>
            <li>{`拉黑期间，你找不到${name}，也不能添加。`}</li>
            <li>你可以随时解除自己的拉黑。</li>
          </ul>
        </>
      ) : (
        <>
          <p>
            你要拉黑 <strong>{name}</strong>：
          </p>
          <ul className="plain-list">
            {chat && <li>你们之间的私聊不能再发送新消息，已有历史不受影响。</li>}
            <li>你们之间待处理的好友申请会被取消，也不能再互相申请。</li>
            {chat && <li>好友关系不会自动解除。</li>}
            <li>你们各自的 Agent 也不会再回应对方：在群里 @ 不到，也不会主动接对方的话。</li>
            <li>{chat ? "你们的私聊里会留下一条拉黑的提示；你可以随时解除自己的拉黑。" : "你可以随时解除自己的拉黑。"}</li>
          </ul>
        </>
      )}
    </Modal>
  );
}
