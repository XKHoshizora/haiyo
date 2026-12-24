// What the two panels about a chat share: 会话资料 (a chat of two, DetailsPanel.jsx) and 群资料 (a group, GroupProfile.jsx). Each stands beside the chat
// where there is room, over it where there is not, and is a page of its own on a phone (ui/breakpoints.js).
import React, { useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { IconBtn, Switch } from "../ui/primitives.jsx";
import { X } from "../icons.js";

export function SidePanel({ title, children }) {
  const up = useUp();
  return (
    <section className="side" aria-label={title}>
      <header className="side-head">
        <h2>{title}</h2>
        <IconBtn label="关闭" onClick={up}><X size={18} /></IconBtn>
      </header>
      <div className="side-body">{children}</div>
    </section>
  );
}

/** A choice of my own about any kind of conversation (`save(id, on)`). A saved change comes back through the same private
 * refresh as one made on another device. Keep the old choice if the request did not reach the service. */
function ChoiceSwitch({ conv, label, checked, save }) {
  const { dispatch } = useStore();
  const [pending, setPending] = useState(false);
  const change = async (event) => {
    setPending(true);
    try {
      await save(conv.id, event.target.checked);
    } catch {
      dispatch({ type: "toast", text: `没能修改${label}，请重试。` });
    } finally {
      setPending(false);
    }
  };
  return <Switch label={label} checked={Boolean(checked)} disabled={pending} onChange={change} />;
}

export function ChatChoices({ conv }) {
  const { actions } = useStore();
  return (
    <div className="side-choices">
      <ChoiceSwitch key={`mute:${conv.id}`} conv={conv} label="消息免打扰" checked={conv.muted} save={actions.setMute} />
      <ChoiceSwitch key={`pin:${conv.id}`} conv={conv} label="置顶聊天" checked={conv.pinned} save={actions.setPin} />
    </div>
  );
}
