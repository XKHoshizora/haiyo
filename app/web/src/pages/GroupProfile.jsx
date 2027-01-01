import React, { useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { groupErrorText } from "../data/errorTexts.js";
import { pauseLabel, resumeLabel } from "../data/friendCopy.js";
import { externalOf } from "../data/viewmodel.js";
import { groupTitle } from "../auth/validation.js";
import { ME } from "../data/identities.js";
import { convTitle, entity, isAgent, isMyAgent, nameOf } from "../state/selectors.js";
import { groupMembers } from "../state/nameOrder.js";
import { groupFull, groupTakesChanges, pictureConv } from "../state/social.js";
import { useUp } from "../state/appHistory.js";
import { Avatar, ConvAvatar, Tag, Btn, Field, IdentityLine, KV, Reason, focusInvalid } from "../ui/primitives.jsx";
import { AgentPicker, groupAgentError } from "./AgentFriends.jsx";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { AddMemberModal, HandOverModal, LeaveModal, RemoveMemberModal, heirsOf } from "./GroupModals.jsx";
import { GroupNotice } from "./GroupNotice.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { LookAvatarButton } from "./LookPicture.jsx";
import { AgentModelSwitch, everywhereNote } from "./ModelPicker.jsx";
import { MemberSheet, memberOpens } from "./PersonProfile.jsx";
import { ChatChoices, SidePanel } from "./SidePanel.jsx";
import { useAction } from "./useAction.js";

/** An Agent's intro and field, as one line ("" for a person, or an Agent with neither). */
const aboutOf = (state, id) => {
  const agent = state.agents[id];
  return agent ? [agent.intro, agent.field].filter(Boolean).join(" · ") : "";
};

/** A group begun with Agents: its members have controls of their own. */
const begunWithAgents = (conv) => conv.social?.kind === "group";
/** Whether those controls are here: the site's switch for groups of Agents. */
const agentControls = (state, conv) => begunWithAgents(conv) && groupTakesChanges(state, conv);

/** With more members than FOLD_OVER the list shows the first FOLD_TO and my own Agents (they have controls here), and one button shows everybody,
 * and folds them again: what stands under the list stays within reach. */
export const FOLD_OVER = 12;
const FOLD_TO = 10;

/** What I may do to a member, at the end of the row. In a group begun with Agents each Agent's owner stops it and takes it out in one tap, and
 * the maker takes anybody out; in any other the creator removes anyone else and an Agent's owner their own, asked first. */
function MemberActions({ conv, id, onRemove }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  const creator = conv.admin === ME;
  const mine = isMyAgent(state, id);
  if (!begunWithAgents(conv)) return id !== ME && (creator || mine) ? <Btn small onClick={onRemove}>移除</Btn> : null;
  if (!agentControls(state, conv)) return null;
  const name = nameOf(state, id);
  const change = (work) => run("change", work, groupAgentError);
  const takeOut = () => change(() => actions.removeGroupAgent(conv.id, id));
  if (mine) {
    const stopped = Boolean(conv.social.paused?.includes(id));
    return (
      <>
        <Btn small disabled={busy !== null} onClick={() => change(() => actions.pauseGroupAgent(conv.id, id, !stopped))}>{stopped ? resumeLabel(name) : pauseLabel(name)}</Btn>
        <Btn small disabled={busy !== null} onClick={takeOut}>让{name}退出</Btn>
      </>
    );
  }
  return creator && id !== ME ? <Btn small disabled={busy !== null} onClick={isAgent(state, id) ? takeOut : onRemove}>移出{name}</Btn> : null;
}

function Members({ conv }) {
  const { state } = useStore();
  const [dialog, setDialog] = useState(null); // {kind: "add" | "pull"} | {kind: "remove" | "open", id}
  const [all, setAll] = useState(false);
  const close = () => setDialog(null);
  // (Me first, then the creator, then the people by the name shown, each Agent after its owner: state/nameOrder.js.)
  const ids = groupMembers(state, conv);
  const long = ids.length > FOLD_OVER;
  const folded = long && !all;
  const full = groupFull(ids.length);
  const shown = folded ? ids.filter((id, i) => i < FOLD_TO || isMyAgent(state, id)) : ids;
  // (Folded again: the rows over the button are gone, and the page with them. The button that was pressed stays in sight.)
  const fold = useRef(null);
  const wasAll = useRef(false);
  useLayoutEffect(() => {
    if (wasAll.current && !all) fold.current?.scrollIntoView({ block: "nearest" });
    wasAll.current = all;
  }, [all]);
  return (
    <>
      <h3>群成员</h3>
      <ul className="member-rows people-rows">
        {shown.map((id) => {
          const agent = state.agents[id];
          const about = aboutOf(state, id);
          const face = (
            <>
              <Avatar id={id} size={40} />
              <span className="member-body">
                <IdentityLine id={id} extra={id === conv.admin ? <Tag tone="solid">群主</Tag> : null} />
                <span className="muted">{entity(state, id)?.handle ?? ""}</span>
                {about && <span className="muted">{about}</span>}
              </span>
            </>
          );
          return (
            <li key={id}>
              {/* A member that opens (a person's profile, an Agent's card) is a button of its own, apart from the row's controls. An Agent whose card
                  the site's switch keeps shut: with a look I may see, the button that opens it (with 举报这张形象). */}
              {memberOpens(state, id) ? (
                <button type="button" className="member-open" onClick={() => setDialog({ kind: "open", id })}>
                  {face}
                </button>
              ) : agent ? (
                <LookAvatarButton agentId={id} className="member-open">{face}</LookAvatarButton>
              ) : (
                face
              )}
              <div className="member-actions">
                {/* An Agent of mine: its model, switched right here (for every conversation it is in). */}
                {agent?.mine && agent.loaded && !externalOf(state, id) && <AgentModelSwitch agentId={id} note={everywhereNote(nameOf(state, id))} />}
                <MemberActions conv={conv} id={id} onRemove={() => setDialog({ kind: "remove", id })} />
              </div>
            </li>
          );
        })}
      </ul>
      <div className="stack-actions">
        {long && <Btn ref={fold} aria-expanded={all} onClick={() => setAll(!all)}>{all ? "收起成员" : `查看全部 ${ids.length} 位成员`}</Btn>}
        {agentControls(state, conv) && !full && <Btn onClick={() => setDialog({ kind: "pull" })}>拉 Agent 进群</Btn>}
        {groupTakesChanges(state, conv) && !full && <Btn variant="primary" onClick={() => setDialog({ kind: "add" })}>添加成员</Btn>}
        {full ? <Reason>{groupErrorText("add", { code: "group_full" })}</Reason> : !begunWithAgents(conv) && <Reason>只能添加你的好友和你自己的 Agent，群里最多 500 人。</Reason>}
      </div>
      {dialog?.kind === "add" && <AddMemberModal conv={conv} onClose={close} />}
      {dialog?.kind === "pull" && <AgentPicker conv={conv} onClose={close} />}
      {dialog?.kind === "remove" && <RemoveMemberModal conv={conv} memberId={dialog.id} onClose={close} />}
      {dialog?.kind === "open" && <MemberSheet id={dialog.id} onClose={close} />}
    </>
  );
}

function Rename({ conv }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  const current = conv.title ?? "";
  const [title, setTitle] = useState(current);
  const [error, setError] = useState("");
  // The group's name the box was last in step with. Renamed since: a box nobody typed in has the new name, and so has one that holds just
  // that (what I saved); anything else in it was typed and stays.
  const [known, setKnown] = useState(current);
  if (current !== known) {
    setKnown(current);
    if (title === known || title.trim() === current) setTitle(current);
  }
  const unchanged = title.trim() === current;
  const rename = begunWithAgents(conv) ? actions.renameAgentGroup : actions.renameGroup;
  const save = async (event) => {
    event.preventDefault();
    if (busy !== null || unchanged) return;
    const problem = groupTitle(title);
    setError(problem);
    if (problem) {
      focusInvalid();
      return;
    }
    const res = await run("rename", () => rename(conv.id, title.trim()), (e) => groupErrorText("rename", e));
    if (res.ok) dispatch({ type: "toast", text: "群名称已修改" });
  };
  return (
    <form className="apply-box" onSubmit={save} noValidate>
      <Field label="群名称" hint="只有群主可以修改，1–60 个字" error={error}>
        <input value={title} data-saved={current} onChange={(e) => setTitle(e.target.value)} autoComplete="off" />
      </Field>
      <Btn type="submit" variant="primary" disabled={busy !== null || unchanged} reason={unchanged ? "名称没有变化" : undefined}>
        {busy !== null ? "保存中…" : "保存"}
      </Btn>
    </form>
  );
}

/** 转让群主, among what only the creator has; not where there is nobody to hand the group to. */
function HandOver({ conv }) {
  const { state } = useStore();
  const [asking, setAsking] = useState(false);
  if (!asking && heirsOf(state, conv).length === 0) return null;
  return (
    <div className="stack-actions">
      <Btn onClick={() => setAsking(true)}>转让群主</Btn>
      {asking && <HandOverModal conv={conv} onClose={() => setAsking(false)} />}
    </div>
  );
}

/** 退出群聊, the page's last button. Only my Agents actually here give me a choice. */
function Leave({ conv }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const [leaving, setLeaving] = useState(false);
  const up = useUp();

  // Navigate away first: the conversation leaves the state when the service answers, and by then nothing of it
  // is on screen, so the "no longer in this conversation" notice (for removals) does not fire for my own action.
  const leave = async (keepAgents) => {
    const id = conv.id;
    if (keepAgents) {
      // This is still my conversation. Never mark it left, even briefly: on the next
      // sync the chat at this address has the owner's composer and the join button again.
      const res = await run("leave", () => actions.leaveGroup(id, true), (e) => groupErrorText("leave", e));
      if (res.ok) {
        setLeaving(false);
        up(`/chat/${id}/info`);
      }
      return;
    }
    setLeaving(false);
    dispatch({ type: "left", convId: id });
    dispatch({ type: "nav", replace: true, patch: { convId: null, view: "chat" } });
    const res = await run("leave", () => actions.leaveGroup(id), (e) => groupErrorText("leave", e));
    if (res.ok) dispatch({ type: "toast", text: "已退出群聊" });
    else dispatch({ type: "nav/openConv", convId: id, patch: { view: "profile" } });
  };

  return (
    <>
      <Btn variant="danger" disabled={busy !== null} onClick={() => setLeaving(true)}>退出群聊</Btn>
      {leaving && <LeaveModal conv={conv} agents={conv.members.filter((id) => isMyAgent(state, id))} busy={busy !== null} onLeave={leave} onClose={() => setLeaving(false)} />}
    </>
  );
}

/** 群资料, the one page about a group (`/chat/<id>/info`): my own choices, who is in it, its name and picture, who can read it, and last what ends it for me. */
export function GroupProfile({ conv }) {
  const { state, dispatch, actions } = useStore();
  const creator = conv.admin === ME;
  const watching = conv.myRole === "observer";
  // Everyone above reads it. So does the owner of an Agent in the group, who may have no place in the list: named here.
  const watchers = conv.memberRoles.filter((m) => m.role === "observer").map((m) => nameOf(state, m.id));
  return (
    <SidePanel title="群资料">
      <div className="side-hero">
        <FaceButton src={conv.avatar} name={convTitle(state, conv)}>
          <ConvAvatar conv={pictureConv(state, conv)} size={64} />
        </FaceButton>
        <strong>{convTitle(state, conv)}</strong>
        <span className="muted">共 {conv.members.length} 位成员</span>
      </div>
      <ChatChoices conv={conv} />
      <GroupNotice conv={conv} />
      <Members conv={conv} />
      {creator && groupTakesChanges(state, conv) && (
        <>
          <Rename conv={conv} />
          <h3>群头像</h3>
          {/* The creator's: pick, adjust, save; 移除 goes back to the members' faces. The picture itself is the one at the top. */}
          <AvatarEditor
            current={<></>}
            upload={(file) => actions.uploadGroupAvatar(conv.id, file)}
            errorText={(e) => groupErrorText("avatar", e)}
            doneText="群头像已更新"
            onRemove={() => actions.removeGroupAvatar(conv.id)}
            canRemove={Boolean(conv.avatar)}
            removedText="群头像已移除"
            removeErrorText={(e) => groupErrorText("avatar", e)}
            hint="支持常见图片格式，不超过 20 MB；不设置时显示成员头像的拼图。"
          />
          <HandOver conv={conv} />
        </>
      )}
      <KV
        rows={[
          // (The creator has the tag in the list, unless they only watch by now.)
          ...(conv.members.includes(conv.admin) ? [] : [["群主", nameOf(state, conv.admin)]]),
          ["谁能看到这里的消息", watchers.length ? `群成员，还有旁观的${watchers.join("、")}` : "群成员"],
        ]}
      />
      {!watching && (
        <div className="stack-actions">
          {/* 举报 (migration 150): this group — the store's report dialog (ReportModal.jsx). */}
          <Btn onClick={() => dispatch({ type: "report/open", target: { kind: "group", conversationId: conv.id, title: conv.title ?? "" } })}>举报</Btn>
          <Leave conv={conv} />
        </div>
      )}
    </SidePanel>
  );
}
