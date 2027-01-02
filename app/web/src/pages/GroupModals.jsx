// The group dialogs: start a group, add a member, remove a member, leave. Built from the prototype's Modal, Field,
// Btn and the `.checks` / `.member-rows` classes.
import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { groupErrorText, socialErrorText } from "../data/errorTexts.js";
import { groupTitle } from "../auth/validation.js";
import { ME } from "../data/identities.js";
import { Search } from "../icons.js";
import { accountOf, convTitle, entity, isAgent, myAgents, nameOf, ownNameOf, ownerNameOf, ownerOf, shownNameOf } from "../state/selectors.js";
import { byShownName, rowsByName } from "../state/nameOrder.js";
import { CONTACT_KINDS, eligibleFriends, friendIds, friendsRead, groupFull, iBlocked, matchesPerson, myOwnAgentRows } from "../state/social.js";
import { Avatar, Btn, Field, IdentityLine, Modal, Notice, Tag, focusInvalid } from "../ui/primitives.jsx";
import { useMounted } from "../ui/lifecycle.js";
import { Pills } from "../ui/Pills.jsx";
import { openAgentChat } from "./AgentForm.jsx";
import { openPersonChat } from "./PersonProfile.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { useFriends } from "./useFriends.js";
import { useAction } from "./useAction.js";

/** The search over the people or Agents of a dialog, by name or account name. `focused`: whether the dialog opens with the focus in it. */
export function SearchField({ value, onChange, label = "搜索好友", focused = true }) {
  return (
    <label className="search">
      <Search size={18} aria-hidden="true" />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={label} aria-label={label} autoComplete="off" data-autofocus={focused ? "" : undefined} />
    </label>
  );
}

/** Under the search of a dialog that chooses among friends and Agents: 通讯录's own row, for the one or the other. */
const KindField = ({ value, onChange }) => <Pills options={CONTACT_KINDS} value={value} onChange={onChange} label="好友或 Agent" />;

/** The Agents mine are friends with (`held`: useFriends), to choose from: called as they are now, named as I name them, in 通讯录's order. */
export const othersByName = (state, held) =>
  rowsByName((held?.friends ?? []).map(({ friend }) => ({ ...friend, displayName: ownNameOf(state, friend), name: shownNameOf(state, friend), handle: accountOf(state, friend) })));

/**
 * Both entrances meet here. An Agent friendship gives me a choice in this list, never a private chat with that
 * Agent: the conversation on a friendship row is the two Agents' own. Only my visitor row can open a chat for me.
 * Nor is the list of people the directory of everyone I can see. Use the same unblocked friends as 添加成员.
 */
export function NewGroupModal({ initialAgent, onClose }) {
  const { state, dispatch, actions } = useStore();
  const mounted = useMounted();
  const { busy, run } = useAction();
  const groups = state.social?.groups === true;
  const [held, reload, heldKnown, failed] = useFriends(null, groups);
  const [title, setTitle] = useState(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [picked, setPicked] = useState(initialAgent ? [initialAgent] : []);
  const [error, setError] = useState("");
  const options = new Map();
  for (const id of eligibleFriends(state)) options.set(id, state.people[id]);
  for (const a of rowsByName(myAgents(state))) {
    if (!a.deleted) options.set(a.id, { ...a, agent: true });
  }
  for (const friend of othersByName(state, held)) {
    if (options.has(friend.id) || iBlocked(state, friend.id) || iBlocked(state, friend.ownerId)) continue;
    options.set(friend.id, { ...friend, agent: true });
  }
  const ofKind = [...options.values()].filter((p) => kind === "all" || (kind === "agent") === Boolean(p.agent));
  const shown = ofKind.filter((p) => matchesPerson(p, query));
  const chosen = picked.map((id) => options.get(id)).filter(Boolean);
  const single = chosen.length === 1;
  const people = chosen.filter((p) => !p.agent);
  const agents = chosen.filter((p) => p.agent);
  // The owner is a reader even when I did not pick them as a person. Use the name on the friendship
  // card: the owner need not be in my contacts. Two Agents of one owner still bring only one reader.
  const readers = new Map();
  for (const a of agents) if (!a.mine) readers.set(a.ownerId, ownerNameOf(state, a));
  // A remark belongs to me alone. It is useful in the search box, but the suggested title goes to everyone.
  const suggested = chosen.length < 2 ? "" : Array.from(chosen.slice(0, 3).map((p) => p.displayName).join("、")).slice(0, 60).join("");
  const name = title?.trim() ? title : suggested;

  // A refresh can take a row away between picking and submitting. Never turn the remainder into a different
  // group or a private chat. For a complete selection only the service can decide who may share the audience.
  const problem = picked.length !== chosen.length ? "成员有变化，请重新选择。"
    : !groups && agents.length >= 2 && !people.length ? "请再选一位好友。" : "";
  const toggle = (id) => {
    const ids = chosen.map((p) => p.id);
    setPicked(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
  };
  const open = async (one) => {
    if (!one.agent) {
      openPersonChat(state, dispatch, actions, one.id);
    } else if (one.mine) {
      openAgentChat(state, dispatch, actions, one.conversationId);
    } else {
      const row = myOwnAgentRows(state).find((r) => r.agentId === one.id);
      if (row?.state === "live" && row.conversationId) openAgentChat(state, dispatch, actions, row.conversationId);
      else {
        const result = await run("open", () => actions.openAgentContact(one.id), (e) => mounted.current ? socialErrorText(e) : "");
        if (!result.ok || !mounted.current) return;
        if (result.value.state === "live") openAgentChat(state, dispatch, actions, result.value.conversationId);
        else dispatch({ type: "nav", patch: {
          section: "chat", pane: "main", view: "visit", agentId: one.id, convId: null,
          visit: { id: one.id, name: one.name, ownerName: ownerNameOf(state, one), requested: result.value.state === "requested" },
        } });
      }
    }
    onClose();
  };
  const submit = async (event) => {
    event.preventDefault();
    if (busy !== null || !chosen.length || problem) return;
    if (single) return open(chosen[0]);
    const invalid = groupTitle(name);
    if (invalid) {
      setError(invalid);
      focusInvalid();
      return;
    }
    const result = await run(
      "create",
      () => actions.createGroup(name.trim(), people.map((p) => p.id), agents.map((a) => a.id)),
      (e) => groupErrorText("create", e),
    );
    if (!result.ok) return;
    openAgentChat(state, dispatch, actions, result.value.id);
    onClose();
  };

  // Nothing over the list comes or goes while one ticks, and the dialog keeps its height: the next tap is on the row it was meant for.
  // The name's field stands there from the start; what there is to say about the choice is said over the buttons.
  const said = problem ? <p className="field-msg" role="alert">{problem}</p>
    : chosen.length >= 2 && readers.size > 0 && <p className="muted">{[...readers.values()].join("、")}也能看到群里的消息。</p>;
  return (
    <Modal title="发起群聊" onClose={onClose} steady footer={
      <>
        {said}
        <Btn onClick={onClose}>取消</Btn>
        <Btn variant="primary" type="submit" form="new-group-form" disabled={!chosen.length || Boolean(problem) || busy !== null}>
          {busy === "create" ? "创建中…" : busy === "open" ? "正在打开…" : single ? "打开对话" : "发起群聊"}
        </Btn>
      </>
    }>
      <form id="new-group-form" onSubmit={submit} noValidate>
        <Field label="群名称" error={error}>
          <input value={title ?? suggested} onChange={(e) => { setTitle(e.target.value); setError(""); }} placeholder="可不填" autoComplete="off" />
        </Field>
        <SearchField value={query} onChange={setQuery} label="搜索好友或 Agent" />
        <KindField value={kind} onChange={setKind} />
        <fieldset className="checks" disabled={busy !== null}>
          <legend>已选 {chosen.length} 位</legend>
          {/* (Before my friends have come, and my Agents' friends too, not everybody is known yet: reading, not nobody.) */}
          {failed && <ReadFailure retry={reload}>Agent 好友暂时无法读取。</ReadFailure>}
          {!failed && !shown.length && (friendsRead(state) && heldKnown
            ? <p className="muted">{options.size === 0 ? "请先添加好友或创建 Agent。" : ofKind.length === 0 ? (kind === "agent" ? "还没有 Agent。" : friendIds(state).length === 0 ? "还没有好友。" : "没有可以选择的好友。") : "换个名字或账号试试。"}</p>
            : <p className="muted" role="status">正在读取…</p>)}
          {shown.map((p) => (
            <label key={p.id}>
              <input type="checkbox" checked={picked.includes(p.id)} onChange={() => toggle(p.id)} />
              <Avatar id={p.id} size={28} name={p.name} />
              <span>{p.name}{p.agent && <> <Tag>Agent</Tag></>} <small>{p.handle}</small></span>
            </label>
          ))}
        </fieldset>
      </form>
    </Modal>
  );
}

/** Whom 添加成员 looks among, by the kind pressed. */
const AMONG = { all: "好友或 Agent", friend: "好友", agent: " Agent" };
/** Why it has nobody of that kind to offer. */
function nobodyToAdd(kind, hasFriends, hasAgents) {
  const friends = hasFriends ? "你的好友都已在群里，或被你拉黑了" : "你还没有好友";
  const agents = hasAgents ? "你的 Agent 都已在群里" : "你还没有 Agent";
  return `没有可以添加的${AMONG[kind]}：${kind === "friend" ? friends : kind === "agent" ? agents : `${friends}；${agents}`}。`;
}

/** "添加成员": my friends, then my own Agents that are not deleted and not in it yet. A friend watching through an Agent
 * already reads here but has no speaking seat, so is offered as well. In a group started with Agents it offers friends
 * alone: bringing in Agents there belongs to its own picker, with its own friendship and block checks. */
export function AddMemberModal({ conv, onClose }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const [query, setQuery] = useState("");
  const [added, setAdded] = useState([]);
  const friendsOnly = conv.social?.kind === "group";
  const [kind, setKind] = useState(friendsOnly ? "friend" : "all");
  const offered = kind === "agent" ? [] : eligibleFriends(state, conv.members);
  const shown = offered.filter((id) => matchesPerson(state.people[id], query));
  const mine = myAgents(state).filter((a) => !a.deleted);
  const agents = kind === "friend" ? [] : rowsByName(mine.filter((a) => !conv.members.includes(a.id)));
  const shownAgents = agents.filter((a) => matchesPerson(a, query));
  // (The service refuses the 501st without a reason. The page sees it coming: the last place may have been taken while this list was open.)
  const full = groupFull(conv.members.length);

  const add = async (id) => {
    const res = await run(id, () => actions.addMember(conv.id, id), (e) => groupErrorText(isAgent(state, id) ? "addAgent" : "add", e));
    if (res.ok) {
      setAdded((list) => [...list, id]);
      dispatch({ type: "toast", text: `已添加${nameOf(state, id)}` });
    }
  };
  const addButton = (id) => (
    <div className="member-actions">
      <Btn small variant="primary" disabled={full || busy !== null || added.includes(id)} onClick={() => add(id)}>
        {added.includes(id) ? "已添加" : busy === id ? "添加中…" : "添加"}
      </Btn>
    </div>
  );
  return (
    <Modal title="添加成员" onClose={onClose} steady={!friendsOnly} footer={<Btn onClick={onClose}>完成</Btn>}>
      <SearchField value={query} onChange={setQuery} label={friendsOnly ? "搜索好友" : "搜索好友或我的 Agent"} />
      {!friendsOnly && <KindField value={kind} onChange={setKind} />}
      {full && <p className="muted" role="status">{groupErrorText("add", { code: "group_full" })}</p>}
      {shown.length + shownAgents.length === 0 && (kind !== "agent" && !friendsRead(state)
        ? <p className="muted" role="status">正在读取…</p>
        : <p className="muted">{offered.length + agents.length === 0 ? nobodyToAdd(kind, friendIds(state).length > 0, mine.length > 0) : `没有找到匹配的${AMONG[kind]}。`}</p>)}
      <ul className="member-rows people-rows" aria-label="可添加的好友">
        {shown.map((id) => (
          <li key={id}>
            <Avatar id={id} size={40} />
            <div className="member-body">
              <strong>{nameOf(state, id)}</strong>
              <p className="muted">{state.people[id].handle}</p>
            </div>
            {addButton(id)}
          </li>
        ))}
      </ul>
      {shownAgents.length > 0 && (
        <>
          <h3>我的 Agent</h3>
          <ul className="member-rows people-rows" aria-label="可添加的 Agent">
            {shownAgents.map((a) => (
              <li key={a.id}>
                <Avatar id={a.id} size={40} />
                <div className="member-body">
                  <IdentityLine id={a.id} showOwner={false} />
                  <p className="muted">{a.handle}</p>
                </div>
                {addButton(a.id)}
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  );
}

/** Agents by name, three at most: 「小助、阿福、书记员等 5 位」. */
const namesOf = (state, ids) => ids.slice(0, 3).map((id) => nameOf(state, id)).join("、") + (ids.length > 3 ? `等 ${ids.length} 位` : "");

/** The creator removes a member, or an owner their own Agent: confirm first (an Agent in words of its own). A person whose
 * Agents are here too leaves one question, as leaving does (`LeaveModal`). Taking them all comes first: while an Agent
 * stays its owner goes on reading, which is not what taking somebody out sounds like. Whoever has gone meanwhile leaves nothing
 * to ask: the dialog closes, with the line pressing it would have brought. */
export function RemoveMemberModal({ conv, memberId, onClose }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const name = nameOf(state, memberId);
  // (Somebody who has just come in may be a name only for a moment.)
  const handle = entity(state, memberId)?.handle ? `（${entity(state, memberId).handle}）` : "";
  const agent = isAgent(state, memberId);
  const theirs = agent ? [] : conv.members.filter((id) => isAgent(state, id) && ownerOf(state, id) === memberId);
  const started = conv.social?.kind === "group";
  const refused = (e) => groupErrorText(agent ? "removeAgent" : "remove", e);
  // (Not while my own removal is on its way: its answer says how that went, and closes the dialog before it is over.)
  const gone = busy === null && !conv.members.includes(memberId);
  useEffect(() => {
    if (!gone) return;
    dispatch({ type: "toast", text: refused({ code: "not_found" }) });
    onClose();
  }, [gone]);
  const remove = (keepAgents) => run("remove", async () => {
    if (agent && started) await actions.removeGroupAgent(conv.id, memberId);
    else if (!agent && (started || theirs.length)) await actions.removePerson(conv.id, memberId, keepAgents);
    else await actions.removeMember(conv.id, memberId);
    dispatch({ type: "toast", text: `已将${name}移出群聊` });
    onClose();
  }, refused);
  const confirm = () => remove(false);
  if (theirs.length) {
    const names = namesOf(state, theirs);
    return (
      <Modal title={`移出${name}`} onClose={onClose} locked={busy !== null} footer={<Btn data-autofocus disabled={busy !== null} onClick={onClose}>取消</Btn>}>
        <p>{name}{handle}的 Agent（{names}）也在群里，要一起移出吗？</p>
        <p className="muted">一起移出后，{name}就看不到这个群了。Agent 留下的话，{name}还能旁观和发言，有人邀请才能重新加入。</p>
        <div className="stack-actions">
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>连同 Agent 一起移出</Btn>
          <Btn disabled={busy !== null} onClick={() => remove(true)}>只移出{name}，Agent 留下</Btn>
        </div>
      </Modal>
    );
  }
  return (
    <Modal
      title={`移出${name}`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : "确认移出"}
          </Btn>
        </>
      }
    >
      {agent ? (
        <p>
          把 <strong>{name}</strong> 移出群聊？{name}将不再在这个群里回复。
        </p>
      ) : (
        <p>
          把 <strong>{name}</strong>{handle}移出「{convTitle(state, conv)}」？对方会立刻失去这个群聊的全部内容，群里会留下一条提示。
        </p>
      )}
    </Modal>
  );
}

/**
 * Only leaving together can pass the group on. An ordinary group uses the earliest remaining
 * person, including someone watching. In a group started with Agents the withdrawal of my last
 * Agent passes it to the owner of the earliest remaining Agent. Their join orders can differ.
 */
export function successorOf(state, conv) {
  const id = conv.social?.kind === "group"
    ? conv.social.agents.find((m) => m.ownerId !== state.account.id)?.ownerId
    : conv.memberRoles.find((m) => m.id !== ME && !isAgent(state, m.id))?.id;
  if (!id) return null;
  return state.people[id] ? id : undefined;
}

/** Whom I can hand the group to, by name: the other people in it. Who only watches an ordinary group has left it; in one begun with Agents every
 * person watches. */
export const heirsOf = (state, conv) =>
  byShownName(state, conv.memberRoles.filter((m) => m.id !== ME && state.people[m.id] && (m.role === "speaker" || conv.social?.kind === "group")).map((m) => m.id));

/** With more people than this to choose from there is a search over them. */
const SEARCH_OVER = 10;

/** 转让群主: one person is picked, and the button says who. What it means for me stands over the button, before it is pressed. */
export function HandOverModal({ conv, onClose }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(null);
  const heirs = heirsOf(state, conv);
  // (Gone from the group while this was open: nobody is picked.)
  const to = heirs.includes(picked) ? picked : null;
  const name = to && nameOf(state, to);
  const shown = heirs.filter((id) => matchesPerson(state.people[id], query));
  const give = async (event) => {
    event.preventDefault();
    if (busy !== null || !to) return;
    const res = await run("give", () => actions.handOverGroup(conv.id, to), (e) => groupErrorText("handOver", e));
    if (!res.ok) return;
    dispatch({ type: "toast", text: `已把群主转让给${name}` });
    onClose();
  };
  return (
    <Modal title="转让群主" onClose={onClose} locked={busy !== null} footer={
      <>
        {to && <p className="muted">以后由{name}管这个群：改群名、发群公告、移出成员都归{name}。你想要回来，得由{name}转给你。</p>}
        <Btn disabled={busy !== null} onClick={onClose}>取消</Btn>
        <Btn variant="primary" type="submit" form="hand-over-form" disabled={!to || busy !== null}>{busy !== null ? "转让中…" : to ? `转让给${name}` : "转让"}</Btn>
      </>
    }>
      <form id="hand-over-form" onSubmit={give} noValidate>
        {heirs.length > SEARCH_OVER && <SearchField value={query} onChange={setQuery} label="搜索成员" />}
        <fieldset className="checks" disabled={busy !== null}>
          <legend>转让给谁？</legend>
          {shown.map((id, i) => (
            <label key={id}>
              <input type="radio" name="heir" checked={to === id} onChange={() => setPicked(id)} data-autofocus={i === 0 && heirs.length <= SEARCH_OVER ? "" : undefined} />
              <Avatar id={id} size={28} />
              <span>{nameOf(state, id)} <small>{state.people[id].handle}</small></span>
            </label>
          ))}
          {!shown.length && <p className="muted">{heirs.length ? "没有找到匹配的成员。" : "群里没有别的人可以转让。"}</p>}
        </fieldset>
      </form>
    </Modal>
  );
}

/** What becomes of the group when its creator leaves it: said where leaving is asked. */
function LeaveNotice({ conv, together = false }) {
  const { state } = useStore();
  if (conv.admin !== ME) return null;
  const successor = successorOf(state, conv);
  if (successor === null) {
    return <Notice tone="warn">{together ? "一起退出后，这个群会关闭。" : "你是群里的最后一位成员，退出后这个群会关闭。"}</Notice>;
  }
  const next = conv.social?.kind === "group" ? "最早加入的 Agent 的主人" : "最早加入的成员";
  return (
    <Notice tone="info">
      你是群主。{together ? "一起退出后" : "退出后"}，{next}{successor ? nameOf(state, successor) : ""}会成为新的群主。
      {heirsOf(state, conv).length > 1 && "想交给别人，先在群资料里转让群主。"}
    </Notice>
  );
}

/**
 * 退出群聊 is asked once: the group's history is gone for me for good. `agents`: my Agents in the group; with any, the one question is
 * also whether they stay, and under each of its two buttons stands what that one does.
 */
export function LeaveModal({ conv, agents, onLeave, onClose, busy }) {
  const { state } = useStore();
  const names = namesOf(state, agents);
  const title = `退出群聊「${convTitle(state, conv)}」`;
  const cancel = <Btn data-autofocus disabled={busy} onClick={onClose}>取消</Btn>;
  if (agents.length === 0) {
    return (
      <Modal title={title} onClose={onClose} locked={busy} footer={<>{cancel}<Btn variant="danger" disabled={busy} onClick={() => onLeave(false)}>确认退出</Btn></>}>
        <p>退出后你不会再收到这个群的消息，也看不到群里的历史消息。</p>
        <LeaveNotice conv={conv} />
      </Modal>
    );
  }
  return (
    <Modal title={title} onClose={onClose} locked={busy} footer={cancel}>
      <div className="stack-actions leave-choices">
        <Btn variant="danger" disabled={busy} onClick={() => onLeave(false)}>我和我的 Agent 一起退出</Btn>
        <p className="muted">你和{names}都离开这个群，以后看不到群里的消息。</p>
        <LeaveNotice conv={conv} together />
        <Btn disabled={busy} onClick={() => onLeave(true)}>只有我退出，Agent 留下</Btn>
        <p className="muted">你改为旁观：不再是群成员，但还能看到群里的消息，也能发言，因为{names}还在群里。</p>
      </div>
    </Modal>
  );
}
