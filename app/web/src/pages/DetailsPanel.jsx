import React, { useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { agentDeleted, convTitle, isAgent, isMyAgent, lookRevisionFor, TYPE_LABEL, nameOf, otherMember } from "../state/selectors.js";
import { iBlocked, isObserved, isSocialConv, pictureConv, socialEnds, socialOn } from "../state/social.js";
import { Avatar, ConvAvatar, IdentityLine, IconBtn, Btn, Tag, KV, Reason, Switch } from "../ui/primitives.jsx";
import { externalOf } from "../data/viewmodel.js";
import { BlockModal } from "./BlockModal.jsx";
import { LeaveAgentModal } from "./LeaveAgentModal.jsx";
import { ReportModal } from "./ReportModal.jsx";
import { NewTopicModal } from "./AgentChatBits.jsx";
import { AgentModelSwitch, everywhereNote } from "./ModelPicker.jsx";
import { MemberSheet, memberOpens } from "./PersonProfile.jsx";
import { AgentLook, LookAvatarButton, lookAgentOf } from "./LookPicture.jsx";
import { RealNameLine, RemarkRow } from "./RemarkRow.jsx";
import { ME } from "../data/identities.js";
import { groupMembers } from "../state/nameOrder.js";
import { X } from "../icons.js";

/**
 * What my Agent does not get from its conversation with me, in words for someone who never read the design (the owner's ruling,
 * 2026-12-16; it read 「不随关系获得 · 对方的其他会话」): the Agent sees the conversations it is in, no others.
 */
const agentNotGranted = (name) => [`${name}看不到`, `${name}不在的会话`];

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

export function DetailsPanel({ conv }) {
  const { state, dispatch, actions } = useStore();
  const up = useUp();
  const other = otherMember(conv);
  const group = conv.type === "group";
  const agentChat = conv.type === "agent";
  const [blockOpen, setBlockOpen] = useState(false);
  const [topicOpen, setTopicOpen] = useState(false);
  // A social conversation I speak in (the Agent's card): 举报, 拉黑, 移除; its owner (who only watches) gets none of them. Only while the switch is on.
  const [socialDialog, setSocialDialog] = useState(null);
  /** The group member whose profile or card is open. */
  const [memberOpen, setMemberOpen] = useState(null);
  // A group of Agents is a group: it has no "the Agent I talk to" and no "the Agent I watch" (those are the two ends of a
  // one-to-one social conversation), so none of that Agent's rows, look or actions belong on its panel.
  const agentGroup = conv.social?.kind === "group";
  const visitorOf = isSocialConv(conv) && !agentGroup && !isObserved(conv) && socialOn(state) ? socialEnds(state, conv).agentId : null;
  const watchedAgent = isObserved(conv) && !agentGroup && socialOn(state) ? socialEnds(state, conv).agentId : null;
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
  // Whom this conversation's title names, when it is someone I may give a 备注名 (a direct chat's other person; the Agent I talk to in a
  // social conversation): their 备注名 row under the title, and their own name under it while the title is mine for them.
  const named = conv.type === "human" ? other : visitorOf;

  return (
    <div className="side">
      <header className="side-head">
        <h2>会话资料</h2>
        <IconBtn label="关闭" onClick={up}><X size={18} /></IconBtn>
      </header>
      <div className="side-body">
        <div className="side-hero">
          {look > 0 ? (
            <AgentLook agentId={lookAgent} name={nameOf(state, lookAgent)} revision={look} mine={isMyAgent(state, lookAgent)} />
          ) : (
            <ConvAvatar conv={pictureConv(state, conv)} size={64} />
          )}
          <strong>{convTitle(state, conv)}</strong>
          {named && <RealNameLine id={named} />}
          <Tag tone="solid">{agentGroup ? TYPE_LABEL.group : TYPE_LABEL[conv.type]}</Tag>
        </div>
        {named && <RemarkRow id={named} />}
        <div className="side-choices">
          <ChoiceSwitch key={`mute:${conv.id}`} conv={conv} label="消息免打扰" checked={conv.muted} save={actions.setMute} />
          <ChoiceSwitch key={`pin:${conv.id}`} conv={conv} label="置顶聊天" checked={conv.pinned} save={actions.setPin} />
        </div>

        {/* (A group's members, or the two of a conversation: 「发言成员」 named the design's speakers, a word nobody else uses.) */}
        <h3>{group || conv.social?.kind === "group" ? "群成员" : "成员"}</h3>
        <ul className="side-list">
          {/* (A group's members, an Agent group's too, in 群资料's order: `groupMembers`; the two of a conversation as they were.) */}
          {(group || agentGroup ? groupMembers(state, conv) : conv.members).map((id) => {
            const mark = markOf(id);
            const face = (
              <>
                <Avatar id={id} size={36} />
                {/* (My own Agent's conversation: no 主人：你 — true of all of it, as in its messages.) */}
                <IdentityLine id={id} showOwner={!agentChat} />
              </>
            );
            return (
              <li key={id}>
                {/* In a group a member that opens (a profile, an Agent's card) is a button of its own, apart from the model switch. An Agent
                    whose card the site's switch keeps shut: with a look I may see, the button that opens it (with 举报这张形象: review finding 5). */}
                {group && memberOpens(state, id) ? (
                  <button type="button" className="member-open" onClick={() => setMemberOpen(id)}>
                    {face}
                  </button>
                ) : group && isAgent(state, id) ? (
                  <LookAvatarButton agentId={id} className="member-open">
                    {face}
                  </LookAvatarButton>
                ) : (
                  face
                )}
                {/* In a group, an Agent of mine: its model, switched right here (for every conversation it is in). */}
                {group && isMyAgent(state, id) && state.agents[id].loaded && !mark && (
                  <span className="side-model">
                    <AgentModelSwitch agentId={id} note={everywhereNote(nameOf(state, id))} />
                  </span>
                )}
              </li>
            );
          })}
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
          {group && <Btn onClick={() => dispatch({ type: "nav", patch: { view: "profile", profileTab: "members", detailsOpen: false } })}>打开群资料</Btn>}
          {conv.type === "human" && <Btn onClick={() => go({ section: "contacts", contactId: other })}>查看联系人卡片</Btn>}
          {conv.type === "human" && (
            <Btn variant={blocked ? "ghost" : "danger"} onClick={() => setBlockOpen(true)}>{blocked ? "解除拉黑" : "拉黑"}</Btn>
          )}
          {/* 举报 (migration 150): the person of this direct chat, or this group — the store's report dialog (ReportModal.jsx). */}
          {conv.type === "human" && <Btn onClick={() => dispatch({ type: "report/open", target: { kind: "person", personId: other } })}>举报</Btn>}
          {group && conv.myRole !== "observer" && (
            <Btn onClick={() => dispatch({ type: "report/open", target: { kind: "group", conversationId: conv.id, title: conv.title ?? "" } })}>举报</Btn>
          )}
          {agentChat && <Btn onClick={() => go({ section: "agents", agentId: other, agentView: "detail", agentTab: "profile" })}>管理这个 Agent</Btn>}
          {agentChat && !deleted && <Btn onClick={() => setTopicOpen(true)}>开始新话题</Btn>}
          {visitorOf && <Btn onClick={() => setSocialDialog("report")}>举报</Btn>}
          {visitorOf && <Btn variant={iBlocked(state, visitorOf) ? "ghost" : "danger"} onClick={() => setSocialDialog("block")}>{iBlocked(state, visitorOf) ? "解除拉黑" : "拉黑"}</Btn>}
          {visitorOf && <Btn onClick={() => setSocialDialog("leave")}>移除</Btn>}
          {watchedAgent && <Btn onClick={() => go({ section: "agents", agentId: watchedAgent, agentView: "detail", agentTab: "others" })}>管理这个 Agent</Btn>}
        </div>
      </div>
      {blockOpen && <BlockModal target={other} onClose={() => setBlockOpen(false)} />}
      {topicOpen && <NewTopicModal conv={conv} onClose={() => setTopicOpen(false)} />}
      {socialDialog === "report" && visitorOf && <ReportModal agentId={visitorOf} onClose={() => setSocialDialog(null)} />}
      {socialDialog === "block" && visitorOf && <BlockModal target={visitorOf} onClose={() => setSocialDialog(null)} />}
      {socialDialog === "leave" && visitorOf && <LeaveAgentModal agentId={visitorOf} onClose={() => setSocialDialog(null)} />}
      {memberOpen && <MemberSheet id={memberOpen} onClose={() => setMemberOpen(null)} />}
    </div>
  );
}
