import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { isAgent, nameOf } from "../state/selectors.js";
import { directConvWith, iBlocked, relationOf } from "../state/social.js";
import { BLOCK_MEANS, agentBlockMeans } from "../data/blockCopy.js";
import { friendErrorText } from "../data/errorTexts.js";
import { Modal, Btn } from "../ui/primitives.jsx";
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

/** 解除拉黑 beside the line saying that my block shuts a chat (ChatView.jsx). */
export function LiftBlock({ id }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Btn small variant="primary" onClick={() => setAsking(true)}>解除拉黑</Btn>
      {asking && <BlockModal target={id} onClose={() => setAsking(false)} />}
    </>
  );
}

/**
 * Confirm blocking `target` (a person), or lifting my block when I have one. `name`: what they are called when the page does not hold them (a
 * search's result). What a block means is said in one sentence, the same on every page (data/blockCopy.js), and under it only what is true of
 * the two: a chat, a friendship, a request that waits.
 */
export function BlockModal({ target, name: given = null, onClose }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  const blocked = iBlocked(state, target);
  const name = given ?? nameOf(state, target);
  const agent = isAgent(state, target);
  const relation = relationOf(state, target);
  const between = [
    relation === "friend" ? "聊天记录和好友关系都还在。" : directConvWith(state, target) ? "聊天记录还在。" : "",
    relation === "incoming" || relation === "outgoing" ? "待处理的好友申请会取消。" : "",
    "你们各自的 Agent 也不会再回应对方。",
  ].join("");
  const confirm = async () => {
    const action = blocked ? "unblock" : "block";
    const res = await run(action, () => (blocked ? actions.unblockPrincipal(target) : actions.blockPrincipal(target)), (e) => friendErrorText(action, e));
    if (res.ok) onClose();
  };
  return (
    <Modal
      title={blocked ? `解除拉黑${name}` : `拉黑${name}`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant={blocked ? "primary" : "danger"} disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : blocked ? "解除拉黑" : "确认拉黑"}
          </Btn>
        </>
      }
    >
      {blocked ? (
        // (Only what my own block did: theirs may stand as well, which I am not told, and then lifting mine brings nothing back.)
        <p>{agent ? `解除后，你这边不再挡着${name}。` : `解除后，你不再拒收${name}的消息和好友申请。`}</p>
      ) : agent ? (
        <p>{agentBlockMeans(name)}</p>
      ) : (
        <>
          <p>{BLOCK_MEANS}</p>
          <p className="muted">{between}</p>
        </>
      )}
    </Modal>
  );
}
