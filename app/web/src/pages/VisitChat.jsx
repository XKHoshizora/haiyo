import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { ChevronLeft } from "../icons.js";
import { useUp } from "../state/appHistory.js";
import { nameOf } from "../state/selectors.js";
import { disclosureText, myOwnAgentRows } from "../state/social.js";
import { Avatar, Btn, IconBtn, Notice, Tag } from "../ui/primitives.jsx";
import { openAgentChat } from "./AgentForm.jsx";
import { useAction } from "./useAction.js";

/**
 * Before the owner agrees there is no visitor pair to subscribe to. Draw the conversation at the Agent's address
 * until the real id arrives. Never borrow the friendship's history or manufacture a membership for the composer.
 * Back, Forward and a reload only read. Even a link to this address cannot ask the owner on the visitor's behalf.
 */
export function VisitChat({ id }) {
  const { state, dispatch, actions } = useStore();
  const up = useUp();
  const { busy, run } = useAction();
  const visit = state.nav.visit?.id === id ? state.nav.visit : null;
  const agent = state.agents[id];
  const name = agent?.name ?? visit?.name;
  const owner = agent?.ownerId ? nameOf(state, agent.ownerId) : visit?.ownerName;
  const row = myOwnAgentRows(state).find((r) => r.agentId === id);
  const [asked, setAsked] = useState(visit?.requested ?? false);
  const waiting = asked || row?.state === "requested";
  const chat = row?.state === "live" && row.conversationId;
  useEffect(() => {
    if (chat) dispatch({ type: "nav", patch: { opening: { convId: chat, replace: true } } });
  }, [chat, dispatch]);

  const ask = async () => {
    const result = await run("ask", () => actions.addAgentContact(id), socialErrorText);
    if (!result.ok) return;
    if (result.value.state === "requested") setAsked(true);
    else openAgentChat(state, dispatch, actions, result.value.conversationId, { replace: true });
  };
  return (
    <section className="chat" aria-label={name}>
      <header className="chat-head">
        <IconBtn label="返回列表" className="only-mobile" onClick={up}><ChevronLeft size={22} /></IconBtn>
        <Avatar id={id} name={name} size={56} />
        <div className="chat-title"><h2>{name} <Tag>Agent</Tag></h2></div>
      </header>
      <div className="messages">{owner && <p className="muted">{disclosureText([owner])}</p>}</div>
      {!state.social?.groups || !name ? <Notice>请返回列表，重新选择 Agent。</Notice> :
        waiting || chat ? <Notice>{chat ? "正在打开对话…" : "已申请，等待主人同意。"}</Notice> :
          <Notice action={<Btn variant="primary" disabled={busy !== null} onClick={ask}>申请对话</Btn>}>
            和{name}聊天需要主人同意。
          </Notice>}
    </section>
  );
}
