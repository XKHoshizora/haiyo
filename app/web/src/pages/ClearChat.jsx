// 清空聊天记录, among what 会话资料 and 群资料 offer last (docs/design/2027-01-03-clear-chat-and-text-size.md): what was said until now goes from my
// own sight, on all my devices. It cannot be undone, so it asks once, and says who still has it.
import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { nameOf } from "../state/selectors.js";
import { isGroupConv, isObserved, isSocialConv, socialEnds } from "../state/social.js";
import { Btn, Modal } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/** Who still has what I clear: the other person, the group, the two I only watch, or the Agent, which remembers it. */
function whoKeepsIt(state, conv) {
  if (isGroupConv(conv)) return "群里其他人不受影响。";
  if (conv.type === "human") return `${nameOf(state, conv.peerId)}那边不受影响。`;
  if (isObserved(conv)) {
    const { agentId, otherId } = socialEnds(state, conv);
    return `${[agentId, otherId].filter(Boolean).map((id) => nameOf(state, id)).join("和")}那边不受影响。`;
  }
  return `${nameOf(state, isSocialConv(conv) ? socialEnds(state, conv).agentId : conv.agentId)}仍然记得你们聊过的内容。`;
}

function ClearChatModal({ conv, onClose }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const confirm = async () => {
    const res = await run("clear", () => actions.clearChat(conv.id), () => "没能清空，请重试。");
    if (!res.ok) return;
    dispatch({ type: "toast", text: "已清空聊天记录" });
    onClose();
  };
  return (
    <Modal
      title="清空聊天记录？"
      onClose={onClose}
      locked={busy !== null}
      footer={
        <>
          <Btn data-autofocus disabled={busy !== null} onClick={onClose}>取消</Btn>
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>{busy !== null ? "清空中…" : "清空"}</Btn>
        </>
      }
    >
      <p>{`清空后，你在所有设备上都看不到这个聊天里以前的消息，也找不回来。${whoKeepsIt(state, conv)}`}</p>
    </Modal>
  );
}

/** The button, with its question. */
export function ClearChat({ conv }) {
  const [asking, setAsking] = useState(false);
  // (A message not sent yet has no number: it stays, whatever is cleared. A private line can have come since.)
  const empty = !conv.hasOlder && conv.whispers.length === 0 && conv.messages.every((m) => m.seq === null);
  return (
    <>
      <Btn disabled={empty} reason="还没有聊天记录" onClick={() => setAsking(true)}>清空聊天记录</Btn>
      {asking && <ClearChatModal conv={conv} onClose={() => setAsking(false)} />}
    </>
  );
}
