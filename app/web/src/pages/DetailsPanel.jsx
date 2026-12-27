import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { agentDeleted, convTitle, isAgent, isMyAgent, lookRevisionFor, TYPE_LABEL, nameOf, otherMember } from "../state/selectors.js";
import { iBlocked, isObserved, isSocialConv, pictureConv, socialEnds, socialOn } from "../state/social.js";
import { Avatar, ConvAvatar, IdentityLine, Btn, Tag, KV } from "../ui/primitives.jsx";
import { externalOf } from "../data/viewmodel.js";
import { BlockModal } from "./BlockModal.jsx";
import { LeaveAgentModal } from "./LeaveAgentModal.jsx";
import { ReportModal } from "./ReportModal.jsx";
import { NewTopicModal } from "./AgentChatBits.jsx";
import { AgentModelSwitch } from "./ModelPicker.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { AgentLook, lookAgentOf } from "./LookPicture.jsx";
import { RealNameLine, RemarkRow } from "./RemarkRow.jsx";
import { ChatChoices, SidePanel } from "./SidePanel.jsx";

/**
 * What my Agent does not get from its conversation with me, in words for someone who never read the design (the owner's ruling,
 * 2026-12-16; it read 「不随关系获得 · 对方的其他会话」): the Agent sees the conversations it is in, no others.
 */
const agentNotGranted = (name) => [`${name}看不到`, `${name}不在的会话`];

/** 会话资料: about a chat of two (a friend's, an Agent's). A group has a page of its own, 群资料 (GroupProfile.jsx). */
export function DetailsPanel({ conv }) {
  const { state, dispatch } = useStore();
  const other = otherMember(conv);
  const agentChat = conv.type === "agent";
  const [blockOpen, setBlockOpen] = useState(false);
  const [topicOpen, setTopicOpen] = useState(false);
  // A social conversation I speak in (the Agent's card): 举报, 拉黑, 移除; its owner (who only watches) gets none of them. Only while the switch is on.
  const [socialDialog, setSocialDialog] = useState(null);
  const visitorOf = isSocialConv(conv) && !isObserved(conv) && socialOn(state) ? socialEnds(state, conv).agentId : null;
  const watchedAgent = isObserved(conv) && socialOn(state) ? socialEnds(state, conv).agentId : null;
  const blocked = conv.type === "human" && iBlocked(state, other);
  const deleted = agentChat && agentDeleted(state, conv);
  // My Agent's own conversation: its model, switched right here (as in the header), once its record is loaded.
  const myAgent = agentChat ? state.agents[conv.agentId] : null;
  // (My external Agent has no model here: its row says who replies — my own product, §3.5.)
  const modelRow = myAgent?.external
    ? [["回复", `你自己的 ${myAgent.external.productLabel}`]]
    : myAgent?.mine && myAgent.loaded
      ? [["模型", <AgentModelSwitch key="model" agentId={conv.agentId} />]]
      : [];
  /** An external Agent's mark (§3.5: everywhere it appears), or null. */
  const markOf = (id) => externalOf(state, id)?.mark ?? null;
  const go = (patch) => dispatch({ type: "nav", patch: { pane: "main", ...patch } });
  // The Agent this conversation's picture is of, and its look (形象, design 2026-12-07 §3): it takes the 64px avatar's place.
  const lookAgent = lookAgentOf(state, conv);
  const look = lookAgent ? lookRevisionFor(state, lookAgent) : 0;
  const pictured = pictureConv(state, conv);
  // Whom this conversation's title names, when it is someone I may give a 备注名 (a direct chat's other person; the Agent I talk to in a
  // social conversation): their 备注名 row under the title, and their own name under it while the title is mine for them.
  const named = conv.type === "human" ? other : visitorOf;

  return (
    <SidePanel title="会话资料">
      <div className="side-hero">
        {look > 0 ? (
          <AgentLook agentId={lookAgent} name={nameOf(state, lookAgent)} revision={look} mine={isMyAgent(state, lookAgent)} />
        ) : (
          <FaceButton id={otherMember(pictured)} name={nameOf(state, otherMember(pictured))}>
            <ConvAvatar conv={pictured} size={64} />
          </FaceButton>
        )}
        <strong>{convTitle(state, conv)}</strong>
        {named && <RealNameLine id={named} />}
        <Tag tone="solid">{TYPE_LABEL[conv.type]}</Tag>
      </div>
      {named && <RemarkRow id={named} />}
      <ChatChoices conv={conv} />

      <h3>成员</h3>
      <ul className="side-list">
        {conv.members.map((id) => (
          <li key={id}>
            <Avatar id={id} size={36} />
            {/* (My own Agent's conversation: no 主人：你 — true of all of it, as in its messages.) */}
            <IdentityLine id={id} showOwner={!agentChat} />
          </li>
        ))}
      </ul>
      <KV
        rows={[
          [
            "谁能看到这里的消息",
            conv.memberRoles.map(({ id }) => (isAgent(state, id) ? `${nameOf(state, id)}（Agent${markOf(id) ? ` · ${markOf(id)}` : ""}）` : nameOf(state, id))).join("、"),
          ],
          ...(agentChat ? [agentNotGranted(nameOf(state, conv.agentId))] : []),
          ...modelRow,
        ]}
      />

      <h3>操作</h3>
      <div className="stack-actions">
        {conv.type === "human" && <Btn onClick={() => go({ section: "contacts", contactId: other })}>查看联系人卡片</Btn>}
        {conv.type === "human" && (
          <Btn variant={blocked ? "ghost" : "danger"} onClick={() => setBlockOpen(true)}>{blocked ? "解除拉黑" : "拉黑"}</Btn>
        )}
        {/* 举报 (migration 150): the person of this direct chat — the store's report dialog (ReportModal.jsx). */}
        {conv.type === "human" && <Btn onClick={() => dispatch({ type: "report/open", target: { kind: "person", personId: other } })}>举报</Btn>}
        {agentChat && <Btn onClick={() => go({ section: "agents", agentId: other, agentView: "detail", agentTab: "profile" })}>管理这个 Agent</Btn>}
        {agentChat && !deleted && <Btn onClick={() => setTopicOpen(true)}>开始新话题</Btn>}
        {visitorOf && <Btn onClick={() => setSocialDialog("report")}>举报</Btn>}
        {visitorOf && <Btn variant={iBlocked(state, visitorOf) ? "ghost" : "danger"} onClick={() => setSocialDialog("block")}>{iBlocked(state, visitorOf) ? "解除拉黑" : "拉黑"}</Btn>}
        {visitorOf && <Btn onClick={() => setSocialDialog("leave")}>移除</Btn>}
        {watchedAgent && <Btn onClick={() => go({ section: "agents", agentId: watchedAgent, agentView: "detail", agentTab: "others" })}>管理这个 Agent</Btn>}
      </div>
      {blockOpen && <BlockModal target={other} onClose={() => setBlockOpen(false)} />}
      {topicOpen && <NewTopicModal conv={conv} onClose={() => setTopicOpen(false)} />}
      {socialDialog === "report" && visitorOf && <ReportModal agentId={visitorOf} onClose={() => setSocialDialog(null)} />}
      {socialDialog === "block" && visitorOf && <BlockModal target={visitorOf} onClose={() => setSocialDialog(null)} />}
      {socialDialog === "leave" && visitorOf && <LeaveAgentModal agentId={visitorOf} onClose={() => setSocialDialog(null)} />}
    </SidePanel>
  );
}
