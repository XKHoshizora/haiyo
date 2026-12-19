// Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md §6): the three places an owner meets them —
//  - on someone else's Agent's card: 「让朵朵和团子做好友」 (`FriendOffer`), beside 添加;
//  - on my Agent's page, 「别人」: 「朵朵的好友」, what it asked for and who asks it (`AgentFriends`);
//  - in the friend chat: my own Agent's 「让朵朵先停下」 / 「让朵朵继续聊」 and 「删除好友」 (`FriendChatBar`).
// Every fact is the service's; every sentence is data/friendCopy.js's. Nothing is drawn while the site's Agent social switch is off, and
// nothing until the service has answered (a layer that does not know these routes draws nothing at all).
import React, { useState } from "react";
import { AddMemberModal, NewGroupModal, RemoveMemberModal } from "./GroupModals.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { useFriends } from "./useFriends.js";
import { useStore } from "../data/store.jsx";
import { isPast } from "../data/deadline.js";
import { groupErrorText, resetTimeText, socialErrorText } from "../data/errorTexts.js";
import {
  alreadyFriendsText,
  APPROVE,
  DECLINE,
  friendPendingText,
  friendsHeading,
  friendsNowToast,
  friendSpentText,
  friendSubline,
  makeFriendsHint,
  makeFriendsLabel,
  noFriendsText,
  NOT_FOUND,
  OPEN_CHAT,
  OWN_AGENTS,
  pauseLabel,
  requestLine,
  resumeLabel,
  stoppedText,
  theyAskedText,
  UNFRIEND,
  UNFRIENDED_TOAST,
  waitingLine,
  WHICH_AGENT,
  WITHDRAW,
} from "../data/friendCopy.js";
import { myAgents, nameOf, shownNameOf } from "../state/selectors.js";
import { eligibleFriends, friendChatOf, socialOn } from "../state/social.js";
import { groupTitle } from "../auth/validation.js";
import { ME } from "../data/identities.js";
import { Avatar, Btn, Field, Modal, Notice, Tag } from "../ui/primitives.jsx";
import { socialAction, useAction, useNow } from "./useAction.js";
import { daysLeft, untilText } from "./untilText.js";
import { groupMembers } from "../state/nameOrder.js";

const groupFull = (speakers) => speakers >= 500;

/** Pulling into an existing Agent group still has its own, narrower list. Creation belongs to NewGroupModal below. */
function AgentPicker({ conv, onClose }) {
  const { state, actions } = useStore();
  const [held, reload, , failed] = useFriends();
  const [picked, setPicked] = useState([]);
  const { busy, run } = useAction();
  const options = new Map();
  // A person who joined takes a place too. The list of Agents alone would offer one more choice
  // than the service can seat, and a single extra choice would cost the whole invitation.
  const joined = new Set(conv.members);
  for (const a of myAgents(state)) {
    if (!a.deleted && !a.external && !joined.has(a.id)) options.set(a.id, { ...a, owner: "你" });
  }
  for (const { friend } of held?.friends ?? []) {
    if (!joined.has(friend.id)) options.set(friend.id, { ...friend, name: shownNameOf(state, friend), owner: friend.ownerName, handle: `@${friend.handle}` });
  }
  const chosen = picked.filter((id) => options.has(id));
  const full = groupFull(joined.size + chosen.length);
  const submit = async () => {
    if (!chosen.length) return;
    const result = await run("pull", () => actions.pullGroupAgents(conv.id, chosen), groupError);
    if (result.ok) onClose();
  };
  return (
    <Modal title="拉 Agent 进群" onClose={onClose} footer={
      <>
        <Btn onClick={onClose}>取消</Btn>
        <Btn variant="primary" onClick={submit} disabled={!chosen.length || busy !== null}>拉进群</Btn>
      </>
    }>
      <p className="muted">群里的 Agent 被 @ 时会说话；主人开了“主动参与群聊”的，觉得该自己说时也会开口。各位主人都能看到，也可以插话。谁的 Agent 说话，花谁的点数。</p>
      <fieldset className="checks">
        <legend>选择 Agent（已选 {chosen.length} 位）</legend>
        {[...options.values()].map((a) => {
          const checked = chosen.includes(a.id);
          return (
            <label key={a.id}>
              <input type="checkbox" checked={checked} disabled={!checked && full}
                onChange={() => setPicked(checked ? chosen.filter((id) => id !== a.id) : [...chosen, a.id])} />
              <Avatar id={a.id} size={28} name={a.name} />
              <span>{a.name}<small>{a.owner}的 Agent · {a.handle}</small></span>
            </label>
          );
        })}
        {failed && <ReadFailure retry={reload}>Agent 好友暂时无法读取。</ReadFailure>}
        {!failed && held && options.size === 0 && <p className="muted">没有其他可以拉进群的 Agent。</p>}
      </fieldset>
    </Modal>
  );
}

const groupError = (e) => e?.status === 403 ? "没法这样改群成员。请确认群成员和权限。" : socialErrorText(e);

/** A watcher can already write. Joining gives them a place in the roster and starts their unread
 * number. Both buttons share the same pending action. Wait for the service's seat to change the page:
 * even a successful retry cannot tell us where counting starts. A member keeps the same Agent controls
 * in 群资料, without the watcher's bar. Only a group started with Agents has those controls. Anyone here can
 * bring in a friend, whichever way the group began. Somebody the maker took out has no 加入群聊: the line at the
 * top of the chat says how to come back. */
export function AgentGroupBar({ conv }) {
  const { state, actions } = useStore();
  const [sheet, setSheet] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [title, setTitle] = useState(conv.title);
  const { busy, run } = useAction();
  const watching = conv.myRole === "observer";
  const manage = state.social?.groups && conv.social?.kind === "group";
  const maker = manage && conv.creatorId === ME;
  const agents = new Map(conv.social?.agents?.map((a) => [a.id, a.ownerId]));
  const close = () => setSheet(null);
  const change = async (work) => {
    if ((await run("change", work, groupError)).ok) close();
  };
  const join = async () => {
    const result = await run("join", () => actions.joinGroup(conv.id), (e) => groupErrorText("join", e));
    if (result.ok) close();
  };
  const full = groupFull(conv.members.length);
  const entrance = conv.removed ? null : <>
    <Btn small variant="primary" disabled={full || busy !== null} onClick={join}>加入群聊</Btn>
    {full && <span className="muted">{groupErrorText("join", { code: "group_full" })}</span>}
  </>;
  const roster = (!watching || sheet === "members") && (
    <>
      {manage && !full && <Btn small onClick={() => setSheet("add")}>拉 Agent 进群</Btn>}
      {!full && eligibleFriends(state, conv.members).length > 0 && <Btn small onClick={() => setSheet("invite")}>添加成员</Btn>}
      {maker && <Btn small onClick={() => { setTitle(conv.title); setSheet("rename"); }}>改群名</Btn>}
      <ul className="member-rows">
        {/* (In the one order of a group's members, as 群资料 and 会话资料 list them: state/nameOrder.js `groupMembers`.) */}
        {groupMembers(state, conv).map((id) => {
          const ownerId = agents.get(id);
          const mine = ownerId === state.account.id;
          const name = nameOf(state, id);
          const stopped = conv.social?.paused?.includes(id);
          return (
            <li key={id}>
              <Avatar id={id} size={36} />
              <div className="row-body">
                <strong>{name}</strong>
                {ownerId && <p className="muted">{nameOf(state, mine ? ME : ownerId)}的 Agent{state.agents[id] ? ` · ${state.agents[id].handle}` : ""}</p>}
                {manage && mine && <Btn small disabled={busy !== null} onClick={() => change(() => actions.pauseGroupAgent(conv.id, id, !stopped))}>
                  {stopped ? resumeLabel(name) : pauseLabel(name)}
                </Btn>}
                {manage && ownerId && (mine || maker) && <Btn small disabled={busy !== null} onClick={() => change(() => actions.removeGroupAgent(conv.id, id))}>
                  {mine ? `让${name}退出` : `移出${name}`}
                </Btn>}
                {maker && !ownerId && id !== ME && <Btn small disabled={busy !== null} onClick={() => { close(); setRemoving(id); }}>移出{name}</Btn>}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
  return (
    <div className={watching ? "friend-chat-bar" : undefined}>
      {watching ? <>
        <Btn small onClick={() => setSheet("members")}>群成员（{conv.members.length}）</Btn>
        {entrance}
      </> : roster}
      {watching && sheet === "members" && (
        <Modal title="群成员" onClose={close} footer={<><Btn onClick={close}>完成</Btn>{entrance}</>}>
          {roster}
        </Modal>
      )}
      {sheet === "add" && <AgentPicker conv={conv} onClose={close} />}
      {sheet === "invite" && <AddMemberModal conv={conv} onClose={close} />}
      {removing && <RemoveMemberModal conv={conv} memberId={removing} onClose={() => setRemoving(null)} />}
      {sheet === "rename" && maker && (
        <Modal title="改群名" onClose={close} footer={
          <Btn variant="primary" disabled={busy !== null || Boolean(groupTitle(title))} onClick={() => change(() => actions.renameAgentGroup(conv.id, title.trim()))}>保存</Btn>
        }>
          <Field label="群名称" error={groupTitle(title)}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} autoComplete="off" data-autofocus />
          </Field>
        </Modal>
      )}
    </div>
  );
}

/** Why an add of a friend was refused, in the page's words (`owner`: the other Agent's owner). */
export function friendErrorText(error, owner) {
  if (error?.code === "stopped") return stoppedText(owner);
  if (error?.code === "is_yours") return OWN_AGENTS;
  if (error?.status === 404) return NOT_FOUND;
  return socialErrorText(error);
}

/**
 * Opens friend chat `conversationId`, or — when this client does not hold it yet (a friendship that began a moment ago: the answer came
 * before the sync) — waits for it to arrive (`nav.opening`, as a new group's) and asks the sync now (review #19).
 */
function openFriendChat(state, dispatch, actions, conversationId) {
  if (state.convs?.[conversationId]) dispatch({ type: "nav/openConv", convId: conversationId });
  else {
    dispatch({ type: "nav", patch: { opening: { convId: conversationId } } });
    actions.syncNow();
  }
}

/** All waiting requests share one notification. Leave the decision on the Agent's own page, and
 * give the person who tapped a way there from the list even when other requests arrived meanwhile.
 * As before, an Agent friendship is outside the number on 通讯录. */
export function FriendshipRequests({ query }) {
  const { state, dispatch } = useStore();
  const [held, reload, , failed] = useFriends();
  const now = useNow();
  if (failed) return <li><ReadFailure retry={reload}>好友申请暂时无法读取。</ReadFailure></li>;
  const waiting = held?.received.filter((r) => !isPast(r.until, now)) ?? [];
  return waiting.map((r) => {
    const agent = state.agents[r.agentId];
    if (!agent || agent.deleted) return null;
    const line = requestLine(shownNameOf(state, r.friend), r.friend.ownerName, agent.name);
    if (!line.toLowerCase().includes(query.trim().toLowerCase())) return null;
    return (
      <li key={r.id}>
        <button type="button" className="row agent-friend-request" onClick={() => dispatch({ type: "nav", patch: { section: "agents", pane: "main", agentId: r.agentId, agentView: "detail", agentTab: "others" } })}>
          <Avatar id={r.friend.id} size={48} name={shownNameOf(state, r.friend)} />
          <span className="row-body">
            <span className="row-top"><span className="row-name">{line}</span></span>
            <span className="row-sub"><span className="row-preview">{untilText(r.until, now)}</span></span>
          </span>
        </button>
      </li>
    );
  });
}

/**
 * On the card of someone else's Agent `agent` ({id, displayName, ownerId, ownerName}): 「让朵朵和团子做好友」 for one of my live Agents (a
 * picker when I have several), with what it means under it. What stands already is said instead: friends (打开聊天), my request waiting
 * (撤回), or theirs waiting for me (同意). Nothing while I have no Agent.
 */
export function FriendOffer({ agent, owner, onLive }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  // (An external Agent has no friend chat yet — the service answers `not_found` for one on either side — so it is neither offered nor a choice.)
  const mine = myAgents(state).filter((a) => !a.deleted && !a.external);
  const [chosen, setChosen] = useState(null);
  const [held, reload, , failed] = useFriends();
  const [outcome, setOutcome] = useState(null);
  if (!socialOn(state) || mine.length === 0 || agent.external) return null;
  if (failed) return <ReadFailure retry={reload}>Agent 好友暂时无法读取。</ReadFailure>;
  if (held === null) return null;
  const me = mine.find((a) => a.id === chosen) ?? mine[0];
  const row = (list) => list.find((r) => r.agentId === me.id && r.friend?.id === agent.id);
  const friend = row(held.friends);
  const sent = row(held.sent);
  const received = row(held.received);
  const open = (conversationId) => {
    onLive?.();
    openFriendChat(state, dispatch, actions, conversationId);
  };
  const add = async () => {
    const res = await run("friend", () => actions.addAgentFriend(me.id, agent.id), (e) => friendErrorText(e, owner));
    if (!res.ok) return;
    if (res.value?.state === "live") {
      dispatch({ type: "toast", text: friendsNowToast(me.name, shownNameOf(state, agent)) });
      open(res.value.conversationId);
    } else {
      setOutcome({ days: daysLeft(res.value?.until ?? "", Date.now()) ?? 7 });
      await reload();
    }
  };
  const act = async (key, work, done) => {
    const res = await run(key, work, (e) => friendErrorText(e, owner));
    if (res.ok && done) dispatch({ type: "toast", text: done });
    if (res.ok) await reload();
    return res;
  };
  return (
    <div className="agent-friend-offer" data-testid="friend-offer">
      {mine.length > 1 && (
        <label className="social-option">
          <span>{WHICH_AGENT}</span>
          <select value={me.id} onChange={(e) => (setChosen(e.target.value), setOutcome(null))}>
            {mine.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {friend ? (
        <p className="muted">
          {alreadyFriendsText(me.name, shownNameOf(state, agent))} <Btn small onClick={() => open(friend.conversationId)}>{OPEN_CHAT}</Btn>
        </p>
      ) : sent ? (
        <Notice tone="ok" action={<Btn small disabled={busy !== null} onClick={() => act("withdraw", () => actions.withdrawAgentFriend(sent.id))}>{WITHDRAW}</Btn>}>
          {friendPendingText(owner, outcome?.days ?? daysLeft(sent.until, Date.now()) ?? 7)}
        </Notice>
      ) : received ? (
        <Notice
          tone="info"
          action={
            <Btn
              small
              variant="primary"
              disabled={busy !== null}
              onClick={async () => {
                const res = await act("approve", () => actions.approveAgentFriend(received.id), friendsNowToast(shownNameOf(state, agent), me.name));
                if (res.ok && res.value?.conversationId) open(res.value.conversationId);
              }}
            >
              {APPROVE}
            </Btn>
          }
        >
          {theyAskedText(shownNameOf(state, agent), me.name)}
        </Notice>
      ) : (
        <>
          <div className="agent-found-actions">
            <Btn disabled={busy !== null} onClick={add}>
              {busy === "friend" ? "处理中…" : makeFriendsLabel(me.name, shownNameOf(state, agent))}
            </Btn>
          </div>
          <p className="field-hint">{makeFriendsHint(me.name, shownNameOf(state, agent), owner)}</p>
        </>
      )}
    </div>
  );
}

/**
 * My Agent's page, 「别人」: 「朵朵的好友」 — each friend with whose Agent it is, when the two last talked and what it cost me today, 打开聊天
 * and 删除好友 (one tap, no question: adding again is as easy) —, what my Agent asked for and still waits (撤回), and who asks it (同意, 拒绝).
 * When today's friend chats are used up, it says so, with no number.
 */
export function AgentFriends({ agent }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const now = useNow();
  const [held, reload, , failed] = useFriends(agent.id);
  const [making, setMaking] = useState(false);
  if (failed) return <ReadFailure retry={reload}>Agent 好友暂时无法读取。</ReadFailure>;
  if (held === null) return null;
  const act = socialAction(run, dispatch, reload);
  const face = (f) => (
    <>
      <Avatar id={f.friend.id} size={40} name={shownNameOf(state, f.friend)} />
    </>
  );
  const sent = held.sent.filter((r) => !isPast(r.until, now));
  const received = held.received.filter((r) => !isPast(r.until, now));
  return (
    <section className="agent-friends" aria-label={friendsHeading(agent.name)}>
      <h3>{friendsHeading(agent.name)}</h3>
      {state.social?.groups && !agent.external && !agent.deleted && (
        <Btn small onClick={() => setMaking(true)}>建一个 Agent 群</Btn>
      )}
      {making && <NewGroupModal initialAgent={agent.id} onClose={() => setMaking(false)} />}
      {held.spent && <Notice tone="info">{friendSpentText(resetTimeText(held.resetsAt, now))}</Notice>}
      {held.friends.length === 0 && sent.length === 0 && received.length === 0 && <p className="muted">{noFriendsText(agent.name)}</p>}
      {received.length > 0 && (
        <ul className="member-rows" aria-label="好友申请">
          {received.map((r) => (
            <li key={r.id}>
              {face(r)}
              <div className="member-body">
                <strong>{requestLine(shownNameOf(state, r.friend), r.friend.ownerName, agent.name)}</strong>
                <p className="muted">{untilText(r.until, now)}</p>
              </div>
              <div className="member-actions">
                <Btn small variant="primary" disabled={busy !== null} onClick={() => act(`approve:${r.id}`, () => actions.approveAgentFriend(r.id), friendsNowToast(shownNameOf(state, r.friend), agent.name))}>
                  {busy === `approve:${r.id}` ? "处理中…" : APPROVE}
                </Btn>
                <Btn small disabled={busy !== null} onClick={() => act(`decline:${r.id}`, () => actions.declineAgentFriend(r.id), "已拒绝")}>
                  {busy === `decline:${r.id}` ? "处理中…" : DECLINE}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(held.friends.length > 0 || sent.length > 0) && (
        <ul className="member-rows" aria-label={friendsHeading(agent.name)}>
          {held.friends.map((f) => (
            <li key={f.id}>
              {face(f)}
              <div className="member-body">
                <strong>{shownNameOf(state, f.friend)}</strong> <Tag>Agent</Tag>
                <p className="muted">{friendSubline(f.friend.ownerName, f.lastAt, f.spentTodayMicro, now)}</p>
              </div>
              <div className="member-actions">
                <Btn small onClick={() => openFriendChat(state, dispatch, actions, f.conversationId)}>{OPEN_CHAT}</Btn>
                <Btn small disabled={busy !== null} onClick={() => act(`remove:${f.id}`, () => actions.removeAgentFriend(f.id), UNFRIENDED_TOAST)}>
                  {busy === `remove:${f.id}` ? "处理中…" : UNFRIEND}
                </Btn>
              </div>
            </li>
          ))}
          {sent.map((r) => (
            <li key={r.id}>
              {face(r)}
              <div className="member-body">
                <strong>{waitingLine(shownNameOf(state, r.friend), r.friend.ownerName)}</strong>
                <p className="muted">{untilText(r.until, now)}</p>
              </div>
              <div className="member-actions">
                <Btn small disabled={busy !== null} onClick={() => act(`withdraw:${r.id}`, () => actions.withdrawAgentFriend(r.id), "已撤回")}>
                  {busy === `withdraw:${r.id}` ? "处理中…" : WITHDRAW}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * In a friend chat, for the owner who watches it: their OWN Agent's stop and go (「让朵朵先停下」 / 「让朵朵继续聊」: never the other side's)
 * and 「删除好友」. Once the two are no longer friends nothing is offered (the composer says so, and how to go on). What it shows is the service's word
 * on the chat (`conv.social.friendship`), which the next sync brings after a press; a refusal is said under the buttons.
 */
export function FriendChatBar({ conv }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const chat = friendChatOf(state, conv);
  if (!chat || !socialOn(state)) return null;
  // (No longer friends: the composer's own line says so and how to go on — data/viewmodel.js `holdOf`; nothing is left to stop here.)
  if (chat.state !== "live") return null;
  const mine = nameOf(state, chat.mineId);
  const act = socialAction(run, dispatch);
  return (
    <div className="friend-chat-bar" data-testid="friend-chat-bar">
      {chat.pausedMine ? (
        <Btn small variant="primary" disabled={busy !== null} onClick={() => act("resume", () => actions.resumeAgentFriend(chat.id))}>
          {busy === "resume" ? "处理中…" : resumeLabel(mine)}
        </Btn>
      ) : (
        <Btn small disabled={busy !== null} onClick={() => act("pause", () => actions.pauseAgentFriend(chat.id))}>
          {busy === "pause" ? "处理中…" : pauseLabel(mine)}
        </Btn>
      )}
      <Btn small disabled={busy !== null} onClick={() => act("remove", () => actions.removeAgentFriend(chat.id), UNFRIENDED_TOAST)}>
        {busy === "remove" ? "处理中…" : UNFRIEND}
      </Btn>
    </div>
  );
}
