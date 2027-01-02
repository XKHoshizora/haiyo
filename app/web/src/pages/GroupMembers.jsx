// Who is in a group: the faces in 群资料 (as many as three lines hold), everybody in a list of its own, with a search once they are many, and my own
// Agents here with their controls. A member opens (a person's profile, an Agent's card); what takes somebody out is asked for first (移出成员), so
// that no list of a hundred people is a hundred buttons. 搜索本会话 chooses a member from the same list (`MemberList` with `onPick`).
import React, { useMemo, useState } from "react";
import { useStore } from "../data/store.jsx";
import { groupErrorText } from "../data/errorTexts.js";
import { pauseLabel, resumeLabel } from "../data/friendCopy.js";
import { externalOf } from "../data/viewmodel.js";
import { ME } from "../data/identities.js";
import { ChevronRight, Minus, Plus } from "../icons.js";
import { entity, isAgent, isMyAgent, nameOf, ownerOf } from "../state/selectors.js";
import { groupMembers } from "../state/nameOrder.js";
import { groupFull, groupTakesChanges, matchesPerson } from "../state/social.js";
import { Pills } from "../ui/Pills.jsx";
import { useTouchScreen } from "../ui/pointer.js";
import { Avatar, Btn, IdentityLine, Modal, Reason, Tag } from "../ui/primitives.jsx";
import { AgentPicker, groupAgentError } from "./AgentFriends.jsx";
import { AddMemberModal, RemoveMemberModal, SearchField } from "./GroupModals.jsx";
import { LookAvatarButton } from "./LookPicture.jsx";
import { AgentModelSwitch, everywhereNote } from "./ModelPicker.jsx";
import { MemberSheet, memberOpens } from "./PersonProfile.jsx";
import { useAction } from "./useAction.js";

/** A group begun with Agents: its members have controls of their own. */
export const begunWithAgents = (conv) => conv.social?.kind === "group";
/** Whether those controls are here: the site's switch for groups of Agents. */
export const agentControls = (state, conv) => begunWithAgents(conv) && groupTakesChanges(state, conv);
/** Whether the group's members are mine to change as its creator: anybody but me, out. */
const iTakeOut = (state, conv) => conv.admin === ME && (!begunWithAgents(conv) || agentControls(state, conv));

/** With more members than this their list has a search, and keeps its height while one types. */
export const MANY_MEMBERS = 12;
/** What 群资料 itself shows: three lines of five, the ways to add and to take out among them. */
const TILES = 15;

const ownerLine = (state, id) => `主人：${nameOf(state, ownerOf(state, id))}`;

/** A member's face as the button (or not) that opens it. An Agent whose card the site's switch keeps shut: with a look I may see, the button that
 * opens that (with 举报这张形象). */
function Opens({ id, className, label, onOpen, children }) {
  const { state } = useStore();
  if (memberOpens(state, id)) return <button type="button" className={className} aria-label={label} onClick={() => onOpen(id)}>{children}</button>;
  if (isAgent(state, id)) return <LookAvatarButton agentId={id} className={className}>{children}</LookAvatarButton>;
  return children;
}

/** One member among the faces: the picture, what they are on its lower edge, the name on one line. */
function Tile({ conv, id, onOpen }) {
  const { state } = useStore();
  const name = nameOf(state, id);
  const agent = isAgent(state, id);
  const external = externalOf(state, id);
  const creator = id === conv.admin;
  const label = [name, creator && "群主", agent && (external?.mark ?? "Agent"), agent && ownerLine(state, id)].filter(Boolean).join("，");
  return (
    <li>
      <Opens id={id} className="member-tile" label={label} onOpen={onOpen}>
        <span className="tile-face">
          <Avatar id={id} size={48} />
          {(creator || agent) && <Tag tone={creator ? "solid" : "agent"}>{creator ? "群主" : external ? "外接" : "Agent"}</Tag>}
        </span>
        <span className="tile-name" title={name}>{name}</span>
      </Opens>
    </li>
  );
}

const ActTile = ({ label, text, Icon, onClick }) => (
  <li>
    <button type="button" className="member-tile" aria-label={label} onClick={onClick}>
      <span className="tile-face tile-act"><Icon size={20} aria-hidden="true" /></span>
      <span className="tile-name">{text}</span>
    </button>
  </li>
);

/** 群成员 in 群资料. */
export function GroupMembers({ conv }) {
  const { state } = useStore();
  const [dialog, setDialog] = useState(null); // {kind: "add" | "pull" | "all" | "out"} | {kind: "open", id}
  const close = () => setDialog(null);
  const open = (kind) => () => setDialog({ kind });
  // (Me first, then the creator, then the people by the name shown, each Agent after its owner: state/nameOrder.js.)
  const ids = groupMembers(state, conv);
  const full = groupFull(ids.length);
  const acts = [
    groupTakesChanges(state, conv) && !full && <ActTile key="add" label="添加成员" text="添加" Icon={Plus} onClick={open("add")} />,
    agentControls(state, conv) && !full && <ActTile key="pull" label="拉 Agent 进群" text="拉 Agent" Icon={Plus} onClick={open("pull")} />,
    iTakeOut(state, conv) && ids.some((id) => id !== ME) && <ActTile key="out" label="移出成员" text="移出" Icon={Minus} onClick={open("out")} />,
  ].filter(Boolean);
  return (
    <>
      <div className="members-head">
        <h3>群成员</h3>
        <Btn small variant="text" aria-label={`查看全部 ${ids.length} 位成员`} onClick={open("all")}>查看全部<ChevronRight size={16} aria-hidden="true" /></Btn>
      </div>
      <ul className="member-grid">
        {ids.slice(0, TILES - acts.length).map((id) => <Tile key={id} conv={conv} id={id} onOpen={(one) => setDialog({ kind: "open", id: one })} />)}
        {acts}
      </ul>
      {full && <Reason>{groupErrorText("add", { code: "group_full" })}</Reason>}
      <MyAgentsHere conv={conv} ids={ids.filter((id) => isMyAgent(state, id))} />
      {dialog?.kind === "add" && <AddMemberModal conv={conv} onClose={close} />}
      {dialog?.kind === "pull" && <AgentPicker conv={conv} onClose={close} />}
      {(dialog?.kind === "all" || dialog?.kind === "out") && <AllMembers conv={conv} takingOut={dialog.kind === "out"} onClose={close} />}
      {dialog?.kind === "open" && <MemberSheet id={dialog.id} onClose={close} />}
    </>
  );
}

/** My own Agents in this group: each one's model (for every conversation it is in) and its way out; in a group begun with Agents also its stop, each
 * in one tap. Anywhere else taking it out is asked first. */
function MyAgentsHere({ conv, ids }) {
  const { state } = useStore();
  const [dialog, setDialog] = useState(null); // {kind: "open" | "remove", id}
  const close = () => setDialog(null);
  if (!ids.length && !dialog) return null;
  return (
    <>
      {ids.length > 0 && <h3>我的 Agent</h3>}
      <ul className="member-rows people-rows my-agents-here">
        {ids.map((id) => (
          <li key={id}>
            <Opens id={id} className="member-open" onOpen={() => setDialog({ kind: "open", id })}>
              <Avatar id={id} size={36} />
              <span className="member-body"><strong>{nameOf(state, id)}</strong></span>
            </Opens>
            <div className="member-actions">
              {state.agents[id].loaded && !externalOf(state, id) && <AgentModelSwitch agentId={id} note={everywhereNote(nameOf(state, id))} />}
              {begunWithAgents(conv) ? <OwnerControls conv={conv} id={id} /> : <Btn small onClick={() => setDialog({ kind: "remove", id })}>移出</Btn>}
            </div>
          </li>
        ))}
      </ul>
      {dialog?.kind === "open" && <MemberSheet id={dialog.id} onClose={close} />}
      {dialog?.kind === "remove" && <RemoveMemberModal conv={conv} memberId={dialog.id} onClose={close} />}
    </>
  );
}

/** What an Agent's owner does to it in a group begun with Agents. */
function OwnerControls({ conv, id }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  if (!agentControls(state, conv)) return null;
  const name = nameOf(state, id);
  const stopped = Boolean(conv.social.paused?.includes(id));
  const change = (work) => run("change", work, groupAgentError);
  return (
    <>
      <Btn small disabled={busy !== null} onClick={() => change(() => actions.pauseGroupAgent(conv.id, id, !stopped))}>{stopped ? resumeLabel(name) : pauseLabel(name)}</Btn>
      <Btn small disabled={busy !== null} onClick={() => change(() => actions.removeGroupAgent(conv.id, id))}>让{name}退出</Btn>
    </>
  );
}

/** Everybody in the group. Its creator takes people out from here (`takingOut`: opened for that). */
function AllMembers({ conv, takingOut, onClose }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  const [taking, setTaking] = useState(takingOut);
  const [dialog, setDialog] = useState(null); // {kind: "open" | "remove", id}
  const mine = iTakeOut(state, conv);
  const out = taking && mine;
  // (An Agent leaves a group begun with Agents in one tap, as its owner takes it out; anybody else is asked about.)
  const takeOut = (id) => begunWithAgents(conv) && isAgent(state, id)
    ? run("out", () => actions.removeGroupAgent(conv.id, id), groupAgentError)
    : setDialog({ kind: "remove", id });
  return (
    <>
      <MemberList
        conv={conv}
        title={out ? "移出成员" : `群成员（${conv.members.length}）`}
        beside={out ? (id) => id !== ME && <Btn small disabled={busy !== null} aria-label={`移出${nameOf(state, id)}`} onClick={() => takeOut(id)}>移出</Btn> : null}
        onOpen={(id) => setDialog({ kind: "open", id })}
        footer={mine && <Btn onClick={() => (takingOut ? onClose() : setTaking(!out))}>{out ? "完成" : "移出成员"}</Btn>}
        onClose={onClose}
      />
      {dialog?.kind === "open" && <MemberSheet id={dialog.id} onClose={() => setDialog(null)} />}
      {dialog?.kind === "remove" && <RemoveMemberModal conv={conv} memberId={dialog.id} onClose={() => setDialog(null)} />}
    </>
  );
}

/**
 * The members of a group in a dialog, one line each, in 群资料's order; with many, a search and — people and Agents both there — a row to see the one
 * or the other. `onPick(id)`: a member is chosen, me too; else each opens (`onOpen(id)`), with what `beside(id)` puts at the end of its line.
 */
export function MemberList({ conv, title, onPick = null, onOpen, beside = null, footer, onClose }) {
  const { state } = useStore();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const touch = useTouchScreen();
  const ids = useMemo(() => groupMembers(state, conv), [state, conv]);
  /** The names more than one member goes by here: those have their account name under them. */
  const twice = useMemo(() => {
    const names = ids.map((id) => nameOf(state, id));
    return new Set(names.filter((name, i) => names.indexOf(name) !== i));
  }, [state, ids]);
  const many = ids.length > MANY_MEMBERS;
  const agents = ids.filter((id) => isAgent(state, id)).length;
  const both = many && agents > 0 && agents < ids.length;
  const shown = ids.filter((id) => {
    if (both && kind !== "all" && (kind === "agent") !== isAgent(state, id)) return false;
    const who = entity(state, id);
    return matchesPerson({ name: nameOf(state, id), displayName: who?.displayName, handle: who?.handle ?? "" }, query);
  });
  return (
    <Modal title={title} steady={many} footer={footer} onClose={onClose}>
      {many && (
        <div className="member-tools">
          {/* (On a touch screen the box waits for a tap: the keyboard would cover the names.) */}
          <SearchField value={query} onChange={setQuery} label="搜索成员" focused={!touch} />
          {/* (Said as the chat's head says it: nobody is labelled a person.) */}
          {both && <Pills options={[["all", "全部"], ["person", `${ids.length - agents} 人`], ["agent", `${agents} 个 Agent`]]} value={kind} onChange={setKind} label="看哪些成员" />}
        </div>
      )}
      {shown.length === 0 && <p className="muted" role="status">没有匹配的成员</p>}
      <ul className="member-rows people-rows member-list">
        {shown.map((id) => {
          const name = nameOf(state, id);
          const under = [isAgent(state, id) && ownerLine(state, id), twice.has(name) && entity(state, id)?.handle].filter(Boolean).join(" · ");
          const face = (
            <>
              <Avatar id={id} size={40} />
              <span className="member-body">
                <IdentityLine id={id} showOwner={false} extra={id === conv.admin ? <Tag tone="solid">群主</Tag> : null} />
                {under && <span className="muted">{under}</span>}
              </span>
            </>
          );
          const aside = beside?.(id);
          return (
            <li key={id}>
              {onPick ? <button type="button" className="member-open" onClick={() => onPick(id)}>{face}</button> : <Opens id={id} className="member-open" onOpen={onOpen}>{face}</Opens>}
              {aside && <div className="member-actions">{aside}</div>}
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
