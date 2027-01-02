import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { groupErrorText } from "../data/errorTexts.js";
import { groupTitle } from "../auth/validation.js";
import { ME } from "../data/identities.js";
import { convTitle, isMyAgent, nameOf } from "../state/selectors.js";
import { groupTakesChanges, pictureConv } from "../state/social.js";
import { useUp } from "../state/appHistory.js";
import { ConvAvatar, Btn, Field, KV, focusInvalid } from "../ui/primitives.jsx";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { ClearChat } from "./ClearChat.jsx";
import { GroupMembers, begunWithAgents } from "./GroupMembers.jsx";
import { HandOverModal, LeaveModal, heirsOf } from "./GroupModals.jsx";
import { GroupNotice } from "./GroupNotice.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { ChatChoices, SidePanel } from "./SidePanel.jsx";
import { useAction } from "./useAction.js";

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

/** 群资料, the one page about a group (`/chat/<id>/info`): who is in it, its notice, my own choices, its name and picture, who can read it, and last what ends it for me. */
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
      <GroupMembers conv={conv} />
      <GroupNotice conv={conv} />
      <ChatChoices conv={conv} />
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
          // (The creator has the tag among the members, unless they only watch by now.)
          ...(conv.members.includes(conv.admin) ? [] : [["群主", nameOf(state, conv.admin)]]),
          ["谁能看到这里的消息", watchers.length ? `群成员，还有旁观的${watchers.join("、")}` : "群成员"],
        ]}
      />
      <div className="stack-actions">
        {/* 举报 (migration 150): this group — the store's report dialog (ReportModal.jsx). */}
        {!watching && <Btn onClick={() => dispatch({ type: "report/open", target: { kind: "group", conversationId: conv.id, title: conv.title ?? "" } })}>举报</Btn>}
        <ClearChat conv={conv} />
        {!watching && <Leave conv={conv} />}
      </div>
    </SidePanel>
  );
}
