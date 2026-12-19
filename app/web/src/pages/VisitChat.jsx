import React, { useEffect } from "react";
import { useStore } from "../data/store.jsx";
import { serverNow } from "../api/serverClock.js";
import { isPast } from "../data/deadline.js";
import { socialErrorText } from "../data/errorTexts.js";
import { ChevronLeft } from "../icons.js";
import { useUp } from "../state/appHistory.js";
import { nameOf } from "../state/selectors.js";
import { useVisitRequest } from "./useVisitRequest.js";
import { disclosureText } from "../state/social.js";
import { Avatar, Btn, IconBtn, Notice, Tag } from "../ui/primitives.jsx";
import { openAgentChat } from "./AgentForm.jsx";
import { useAction } from "./useAction.js";
import { useExpiryTick } from "./ErrandQuestion.jsx";

/** Only the visitor's own row can lead to readable history, even after permission to send has ended. */
export function VisitApproval({ id, name, inChat = false }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const visit = state.nav.visit?.id === id ? state.nav.visit : null;
  const { row, pending, acknowledge } = useVisitRequest(state, id, visit?.requested);
  const waiting = pending || row?.state === "requested";
  const retryAt = row?.ended === "declined" ? row.until : null;
  useExpiryTick(retryAt);
  const chat = !inChat && row?.conversationId;
  useEffect(() => {
    if (chat) dispatch({ type: "nav", patch: { opening: { convId: chat, replace: true } } });
  }, [chat, dispatch]);

  const ask = async () => {
    const result = await run("ask", () => actions.addAgentContact(id), socialErrorText);
    if (!result.ok) return;
    if (result.value.state === "requested") acknowledge();
    else openAgentChat(state, dispatch, actions, result.value.conversationId, { replace: true });
  };
  if (!state.social?.groups || !name) return <Notice>请返回列表，重新选择 Agent。</Notice>;
  if (waiting || chat) return <Notice>{chat ? "正在打开对话…" : "已申请，等待主人同意。"}</Notice>;
  if (retryAt && !isPast(retryAt, serverNow())) return <Notice>{socialErrorText({ code: "cooldown", availableAt: retryAt })}</Notice>;
  return (
    <Notice action={<Btn variant="primary" disabled={busy !== null} onClick={ask}>申请对话</Btn>}>
      和{name}聊天需要主人同意。
    </Notice>
  );
}

/** Before the first approval there is no pair yet. Opening this address alone never asks the owner. */
export function VisitChat({ id }) {
  const { state } = useStore();
  const up = useUp();
  const visit = state.nav.visit?.id === id ? state.nav.visit : null;
  const agent = state.agents[id];
  const name = agent?.name ?? visit?.name;
  const owner = agent?.ownerId ? nameOf(state, agent.ownerId) : visit?.ownerName;
  return (
    <section className="chat" aria-label={name}>
      <header className="chat-head">
        <IconBtn label="返回列表" className="only-mobile" onClick={up}><ChevronLeft size={22} /></IconBtn>
        <Avatar id={id} name={name} size={56} />
        <div className="chat-title"><h2>{name} <Tag>Agent</Tag></h2></div>
      </header>
      <div className="messages">{owner && <p className="muted">{disclosureText([owner])}</p>}</div>
      <VisitApproval id={id} name={name} />
    </section>
  );
}
