// Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md §6): the three places an owner meets them —
//  - on someone else's Agent's card: 「让朵朵和团子做好友」 (`FriendOffer`), beside 添加;
//  - on my Agent's page, 「别人」: 「朵朵的好友」, what it asked for and who asks it (`AgentFriends`);
//  - in the friend chat: my own Agent's 「让朵朵先停下」 / 「让朵朵继续聊」 and 「删除好友」 (`FriendChatBar`).
// Every fact is the service's; every sentence is data/friendCopy.js's. Nothing is drawn while the site's Agent social switch is off, and
// nothing until the service has answered (a layer that does not know these routes draws nothing at all).
import React, { useCallback, useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { isPast } from "../data/deadline.js";
import { resetTimeText, socialErrorText } from "../data/errorTexts.js";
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
import { friendChatOf, socialOn } from "../state/social.js";
import { Avatar, Btn, Notice, Tag } from "../ui/primitives.jsx";
import { useAction, useNow } from "./useAction.js";
import { daysLeft, untilText } from "./untilText.js";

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

/** What the service holds of my Agents' friendships (`GET /api/agent-friends`, or one Agent's): null until it answered, or when it cannot. */
function useFriends(agentId = null) {
  const { state, actions } = useStore();
  const on = socialOn(state);
  const [held, setHeld] = useState(null);
  // (Asked again whenever the `social` fetch brought something new: a request came, a friendship began or ended.)
  const stamp = state.agentContacts;
  const load = useCallback(async () => {
    try {
      const res = agentId ? await actions.getAgentFriends(agentId) : await actions.listAgentFriends();
      setHeld(res && Array.isArray(res.friends) && Array.isArray(res.sent) && Array.isArray(res.received) ? res : null);
    } catch {
      // (Nothing is drawn of what could not be read; the next `social` push asks again.)
    }
  }, [actions, agentId]);
  useEffect(() => {
    if (on) load();
  }, [on, load, stamp]);
  return [on ? held : null, load];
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
  const [held, reload] = useFriends();
  const [outcome, setOutcome] = useState(null);
  if (!socialOn(state) || mine.length === 0 || held === null || agent.external) return null;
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
  const [held, reload] = useFriends(agent.id);
  if (held === null) return null;
  const act = async (key, work, done) => {
    const res = await run(key, work, (e) => socialErrorText(e));
    if (res.ok && done) dispatch({ type: "toast", text: done });
    if (res.ok) await reload();
  };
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
  const act = async (key, work, done) => {
    const res = await run(key, work, (e) => socialErrorText(e));
    if (res.ok && done) dispatch({ type: "toast", text: done });
  };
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
