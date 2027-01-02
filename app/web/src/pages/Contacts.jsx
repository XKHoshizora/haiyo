import React, { useEffect, useRef, useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { blockedLine } from "../data/blockCopy.js";
import { friendErrorText } from "../data/errorTexts.js";
import { isPast } from "../data/deadline.js";
import { expiryText } from "../data/viewmodel.js";
import { ME } from "../data/identities.js";
import { entity, isAgent, myAgents, nameOf } from "../state/selectors.js";
import { RealNameLine, RemarkRow } from "./RemarkRow.jsx";
import {
  CONTACT_KINDS,
  accountLine,
  agentContactsOf,
  directConvWith,
  friendIds,
  friendsRead,
  iBlocked,
  incomingRequests,
  matchesPerson,
  myAgentsAsks,
  myOwnAgentRows,
  outgoingRequests,
  requestWith,
  relationOf,
  socialOn,
} from "../state/social.js";
import { Avatar, ListSkeleton, LoadingRow, Tag, Btn, IconBtn, Modal, Reason, KV } from "../ui/primitives.jsx";
import { Pills } from "../ui/Pills.jsx";
import { folded } from "../ui/fold.js";
import { useTopWhenChosen } from "../ui/listTop.js";
import { byShownName } from "../state/nameOrder.js";
import { StartHere } from "./StartHere.jsx";
import { ListHeader, SearchBox } from "./ChatList.jsx";
import { BlockAndReport, BlockModal } from "./BlockModal.jsx";
import { AddFriendModal } from "./AddFriendModal.jsx";
import { AskFriend } from "./AskFriend.jsx";
import { useAction, useNow } from "./useAction.js";
import { openAgentChat } from "./AgentForm.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { FriendshipRequests } from "./AgentFriends.jsx";
import { AgentContactRows, AgentRequestRows, agentContactRowsFor } from "./AgentContactRows.jsx";
import { DealingsSection } from "./AgentDealings.jsx";
import { PersonAgents, openPersonChat } from "./PersonProfile.jsx";
import { ChevronLeft, MessageCircle, UserPlus } from "../icons.js";

const REL = {
  friend: ["已是好友", "ok"],
  outgoing: ["待对方确认", "pending"],
  incoming: ["待你确认", "pending"],
};
/** A request nobody answered in time (data/deadline.js `isPast`): it stays for a while, read so, and either of us can ask again from its card. */
const LAPSED = "已过期";
/** More requests than this are folded: they stand over everybody I know, and a code of mine may bring many at once. */
const FOLDED_REQUESTS = 3;

/**
 * Whether everything the address book is made of has answered: the sync (my Agents), /api/social (friends, requests) and, while Agent social
 * is on, my Agents' contacts (other people's Agents) — or that read failed (said apart: `state.agentContactsFailed`, with 重试).
 */
const addressBookRead = (state) => friendsRead(state) && (!socialOn(state) || state.agentContacts !== null || state.agentContactsFailed);

/** Nobody in my address book at all, as far as is really known: everything read, none of it failed, no friend, request, Agent of mine or Agent contact. */
export function addressBookEmpty(state) {
  if (!addressBookRead(state) || state.agentContactsFailed) return false;
  const on = socialOn(state);
  const waiting = on ? agentContactsOf(state).waiting.length : 0;
  const socialRows = (on ? myOwnAgentRows(state) : []).filter((r) => r.state !== "ended").length + waiting + (on ? myAgentsAsks(state).length : 0);
  return friendIds(state).length === 0 && incomingRequests(state).length === 0 && outgoingRequests(state).length === 0 && !myAgents(state).some((a) => !a.deleted) && socialRows === 0;
}

/** 添加好友 (重新添加, when I asked and it lapsed): asks this person to be my friend. On their card, and over a chat with somebody who is no friend any more. */
function AddFriendBtn({ id, ...rest }) {
  const { state } = useStore();
  return (
    <AskFriend key={id} person={{ id, handle: entity(state, id).handle.replace(/^@/, "") }} icon={<UserPlus size={16} aria-hidden="true" />} {...rest}>
      {requestWith(state, id)?.mine ? "重新添加" : "添加好友"}
    </AskFriend>
  );
}

/** Over a chat with somebody who is no friend any more: 添加好友, or where a request between us stands (it is answered on their card). */
export function FriendAgain({ id }) {
  const { state, dispatch } = useStore();
  const now = useNow();
  const rel = relationOf(state, id, now);
  // (Before friends and requests are read nothing is known of a request.)
  if (!state.socialLoaded || rel === "friend" || iBlocked(state, id)) return null;
  if (rel === null) return <AddFriendBtn id={id} plain small />;
  if (rel === "outgoing") return <Tag tone={REL.outgoing[1]}>{REL.outgoing[0]}</Tag>;
  return <Btn small variant="primary" onClick={() => dispatch({ type: "nav", patch: { section: "contacts", contactId: id, pane: "main" } })}>查看好友申请</Btn>;
}

/**
 * What waits for my answer stands on top whatever is pressed (the number on 通讯录 is of those); 好友 and Agent choose among the contacts under it,
 * so that my Agents are one press away however many friends I have.
 */
export function ContactsList() {
  const { state, dispatch, actions } = useStore();
  const [query, setQuery] = useState("");
  const addButton = useRef(null);
  const now = useNow();
  const open = (id) => dispatch({ type: "nav", patch: { contactId: id, pane: "main" } });
  const visible = (id) => id !== ME && state.people[id] && matchesPerson(state.people[id], query);
  const kind = state.nav.contactsKind ?? "all";
  const [withFriends, withAgents] = [kind !== "agent", kind !== "friend"];
  const list = useTopWhenChosen(`${kind} ${query.trim()}`);

  const incoming = incomingRequests(state);
  const outgoing = outgoingRequests(state);
  // (Those that can still be answered first; the lapsed after them.)
  const lapsed = (r) => isPast(r.expiresAt, now);
  const requests = [...incoming.map((r) => ({ ...r, kind: "incoming" })), ...outgoing.map((r) => ({ ...r, kind: "outgoing" }))]
    .filter((r) => visible(r.id) && (withFriends || (r.kind === "incoming" && !lapsed(r))))
    .sort((a, b) => Number(lapsed(a)) - Number(lapsed(b)));
  // (A search looks through all of them, and shows what it finds.)
  const [allRequests, setAllRequests] = useState(false);
  const shownRequests = folded(requests, FOLDED_REQUESTS, allRequests || query.trim() !== "");
  // (The button that brought the rest is gone: on with the first it brought. The requests are the list's first rows.)
  useEffect(() => {
    if (allRequests) list.current?.querySelectorAll(".row")[FOLDED_REQUESTS]?.focus();
  }, [allRequests, list]);
  // (Friends and my Agents by the name I am shown, as a person reads them — state/nameOrder.js —, never in the service's order by account name.)
  const allFriends = byShownName(state, friendIds(state));
  const friends = withFriends ? allFriends.filter(visible) : [];
  // My own Agents (never someone else's from a group); a deleted one is not a contact.
  const mineById = new Map(myAgents(state).filter((a) => !a.deleted).map((a) => [a.id, a]));
  const allAgents = byShownName(state, [...mineById.keys()]).map((id) => mineById.get(id));
  const agents = withAgents ? allAgents.filter((a) => matchesPerson(a, query)) : [];
  // Agent social: the Agents I let in or asked, and the requests waiting on my own Agents (nothing while the site's switch is off).
  // (My Agents' requests, 托办, are rows of their own: 「我的 Agent 发出的申请」; their other rows are not drawn here.)
  const on = socialOn(state);
  const social = on ? agentContactsOf(state) : { mine: [], waiting: [] };
  const socialRows = (on ? myOwnAgentRows(state) : []).filter((r) => r.state !== "ended").length + social.waiting.length + (on ? myAgentsAsks(state).length : 0);
  const nothing = allFriends.length === 0 && incoming.length === 0 && outgoing.length === 0 && allAgents.length === 0 && socialRows === 0;
  // My Agents come with the sync, my friends after it (/api/social), my Agents' contacts after those: drawn as each came, the later pushed the
  // earlier down, and somebody whose only contacts are other people's Agents read 还没有联系人 meanwhile. Until all are in (or the last
  // failed), the list is a still skeleton of rows; a search typed meanwhile shows what is there, and that it is still reading, not that
  // somebody is not there.
  const read = addressBookRead(state);
  const settling = !read && !query.trim();
  // Whether anything is there for the search and the kind pressed (what waits on my Agents is, under every kind).
  const ofAgents = agentContactRowsFor(state, query);
  const none = requests.length === 0 && friends.length === 0 && agents.length === 0 && (withAgents ? ofAgents.count : ofAgents.incoming.length) === 0;
  const what = kind === "all" ? "联系人" : kind === "friend" ? "好友" : " Agent";
  // (Under every kind: the requests on my Agents come with that read, and those stand on top of each.)
  const failedNote = state.agentContactsFailed && (
    <li className="rows-note" role="status">
      没能读取你添加的 Agent。 <Btn small onClick={() => actions.refreshSocial()}>重试</Btn>
    </li>
  );

  return (
    <>
      <ListHeader
        title="通讯录"
        action={
          <IconBtn ref={addButton} label="添加好友" className="boxed" onClick={() => dispatch({ type: "nav", patch: { addFriend: true } })}>
            <UserPlus size={20} />
          </IconBtn>
        }
      />
      <SearchBox value={query} onChange={setQuery} placeholder="搜索联系人的名字或账号" />
      <Pills options={CONTACT_KINDS} value={kind} onChange={(contactsKind) => dispatch({ type: "nav", patch: { contactsKind } })} label="联系人筛选" />
      <ul className="rows" ref={list}>
        {settling && (state.connectionFailed ? <LoadingRow /> : <ListSkeleton />)}
        {!settling && (
        <>
        {requests.length > 0 && <li className="rows-label">好友申请</li>}
        {shownRequests.map((r) => (
          <li key={`${r.kind}:${r.id}`}>
            <button type="button" className={`row ${state.nav.contactId === r.id ? "active" : ""}`} onClick={() => open(r.id)}>
              <Avatar id={r.id} size={48} />
              <span className="row-body">
                <span className="row-top">
                  <span className="row-name">{nameOf(state, r.id)}</span>
                  {lapsed(r) ? <Tag tone="muted">{LAPSED}</Tag> : <Tag tone="pending">{REL[r.kind][0]}</Tag>}
                </span>
                <span className="row-sub">
                  <span className="row-preview">
                    {/* (What somebody wrote to me stands for the rest. A lapsed one says so once, in its tag.) */}
                    {r.kind === "incoming" && r.note ? r.note : `${r.kind === "incoming" ? "申请添加你为好友" : "你发起的申请"}${lapsed(r) ? "" : ` · ${expiryText(r.expiresAt, now, r.createdAt)}`}`}
                  </span>
                </span>
              </span>
            </button>
          </li>
        ))}
        {shownRequests.length < requests.length && (
          <li className="rows-note">
            <Btn small onClick={() => setAllRequests(true)}>查看全部 {requests.length} 条申请</Btn>
          </li>
        )}
        {on && allAgents.length > 0 && <FriendshipRequests query={query} />}
        <AgentRequestRows query={query} />
        {friends.length > 0 && <li className="rows-label">好友</li>}
        {friends.map((id) => (
          <li key={id}>
            <button type="button" className={`row ${state.nav.contactId === id ? "active" : ""}`} onClick={() => open(id)}>
              <Avatar id={id} size={48} />
              <span className="row-body">
                <span className="row-top">
                  <span className="row-name">{nameOf(state, id)}</span>
                </span>
                <span className="row-sub">
                  <span className="row-preview">
                    {state.people[id].handle}
                    {iBlocked(state, id) ? " · 已拉黑" : ""}
                  </span>
                </span>
              </span>
            </button>
          </li>
        ))}
        {agents.length > 0 && <li className="rows-label">我的 Agent</li>}
        {agents.map((a) => (
          <li key={a.id}>
            <button type="button" className="row" onClick={() => openAgentChat(state, dispatch, actions, a.conversationId)}>
              <Avatar id={a.id} size={48} />
              <span className="row-body">
                <span className="row-top">
                  <span className="row-name">{a.name}</span>
                  <Tag>Agent</Tag>
                </span>
                <span className="row-sub">
                  <span className="row-preview">
                    {a.handle}
                    {a.paused ? " · 已暂停" : ""}
                  </span>
                </span>
              </span>
            </button>
          </li>
        ))}
        {withAgents && <AgentContactRows query={query} />}
        {failedNote}
        {/* (Nobody at all, and all of it read: the two next steps, StartHere. Nobody of the kind pressed, or a search with nothing found: says so.) */}
        {none &&
          (query.trim()
            ? (read ? <li className="rows-empty">没有找到匹配的{what}</li> : <LoadingRow />)
            : nothing && !failedNote ? <StartHere line="还没有联系人" inList />
              : kind !== "all" && !(withAgents && failedNote) && <li className="rows-empty">还没有{what}</li>)}
        </>
        )}
      </ul>
      {/* (Opened from the chat list's menu too: the focus then comes back to this list's own 添加好友.) */}
      {state.nav.addFriend && <AddFriendModal returnTo={() => addButton.current} onClose={() => dispatch({ type: "nav", patch: { addFriend: false } })} />}
    </>
  );
}

export function ContactCard() {
  const { state, dispatch, actions } = useStore();
  const up = useUp();
  const id = state.nav.contactId;
  const who = entity(state, id);
  const { busy, run } = useAction();
  const now = useNow();
  const [dialog, setDialog] = useState(null); // "block" | "unfriend"
  // (Nobody to choose — a new account — the main pane offers the two next steps instead of 「选择一位联系人」.)
  if (!who || id === ME) return addressBookEmpty(state) ? <StartHere line="还没有联系人" /> : <div className="empty-main">选择一位联系人</div>;

  const rel = relationOf(state, id, now);
  const request = requestWith(state, id);
  const lapsed = request !== null && rel === null;
  const blocked = iBlocked(state, id);
  const blockedNote = blocked ? <p className="muted">{blockedLine(who.name)}</p> : null;
  const handle = who.handle.replace(/^@/, "");
  const account = accountLine(state, id);
  const applyReason = blocked ? "你已拉黑对方，需先解除拉黑" : account;

  const go = async (key, work, action, done) => {
    const res = await run(key, work, (e) => friendErrorText(action, e));
    if (res.ok && done) dispatch({ type: "toast", text: done });
  };

  return (
    <section className="page" aria-label="联系人卡片">
      <button type="button" className="back only-mobile" onClick={up}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回通讯录
      </button>
      <header className="profile-head">
        <FaceButton id={id} name={who.name}>
          <Avatar id={id} size={84} />
        </FaceButton>
        <div>
          <h2>
            {who.name} {blocked && <Tag tone="warn">已拉黑</Tag>}
          </h2>
          {/* (`who.name` is my 备注名 for them when I gave one: their own name is then said here.) */}
          <RealNameLine id={id} />
          <p className="muted">{who.handle}</p>
        </div>
      </header>
      <div className="page-body">
        {/* The one thing a person comes here for (the owner's ruling, 2026-12-16, as WeChat's card): 发消息 with a friend; a request's answer
            while one is open; 添加好友 with anyone else. Everything else is a quiet list below; 解除好友 and 拉黑 come last, apart, as plain words. */}
        {/* (A friend I blocked: no message can be sent, so the main action is lifting the block.) */}
        {rel === "friend" && (
          <div className="contact-main">
            {blocked ? (
              <>
                {blockedNote}
                <Btn variant="primary" className="contact-go" onClick={() => setDialog("block")}>
                  解除拉黑
                </Btn>
              </>
            ) : (
              <>
                <Btn variant="primary" className="contact-go" disabled={Boolean(account)} reason={account} onClick={() => openPersonChat(state, dispatch, actions, id)}>
                  <MessageCircle size={18} aria-hidden="true" /> 发消息
                </Btn>
                <Reason>{account}</Reason>
              </>
            )}
          </div>
        )}
        {request && (
          <ul className="rel-rows contact-main">
            <li>
              <Avatar id={id} size={36} />
              <div className="member-body">
                <strong>{request.mine ? `你申请加${who.name}为好友` : "申请添加你为好友"}</strong>
                <p className="muted">{lapsed ? request.at : `${request.at} · ${expiryText(request.expiresAt, now, request.createdAt)}`}</p>
              </div>
              {lapsed ? <Tag tone="muted">{LAPSED}</Tag> : <Tag tone={REL[rel][1]}>{REL[rel][0]}</Tag>}
              {request.note && <p className="request-note">{request.mine ? `你写的：${request.note}` : request.note}</p>}
              <div className="member-actions">
                {rel === "outgoing" && (
                  <Btn small disabled={busy !== null} onClick={() => go("withdraw", () => actions.withdrawFriendRequest(request.requestId), "withdraw", "已撤回申请")}>
                    {busy === "withdraw" ? "处理中…" : "撤回"}
                  </Btn>
                )}
                {rel === "incoming" && (
                  <>
                    <Btn small variant="primary" disabled={busy !== null} onClick={() => go("accept", () => actions.acceptFriendRequest(request.requestId), "accept", `已添加${who.name}为好友`)}>
                      {busy === "accept" ? "处理中…" : "同意"}
                    </Btn>
                    <Btn small disabled={busy !== null} onClick={() => go("reject", () => actions.rejectFriendRequest(request.requestId), "reject", "已拒绝申请")}>
                      {busy === "reject" ? "处理中…" : "拒绝"}
                    </Btn>
                  </>
                )}
              </div>
            </li>
          </ul>
        )}
        {!rel && (
          <div className="contact-main">
            {!lapsed && <p className="muted">你们现在不是好友。</p>}
            <AddFriendBtn id={id} className="contact-go" reason={applyReason} />
            <Reason>{applyReason}</Reason>
          </div>
        )}

        <RemarkRow id={id} />
        {/* (Only where there is a conversation with them: a person reached from the use page may be no friend at all.) */}
        {directConvWith(state, id) && <KV rows={[["谁能看到你们的私聊", `只有你和${who.name}`]]} />}

        {/* Agent social: the Agents of theirs I may see (find-agent A), each opening its card. */}
        {socialOn(state) && !isAgent(state, id) && <PersonAgents key={`agents:${id}`} person={{ id, handle, displayName: who.name }} />}
        <DealingsSection key={id} personId={id} name={who.name} />

        <div className="contact-quiet">
          {rel === "friend" && (
            <button type="button" className="quiet-action" disabled={busy !== null} onClick={() => setDialog("unfriend")}>
              解除好友
            </button>
          )}
          {/* (A blocked friend's 解除拉黑 is the main action above; anyone else's is here, with what it means.) */}
          <BlockAndReport id={id} name={who.name} onBlock={() => setDialog("block")} report={!isAgent(state, id)} lift={rel !== "friend"} blockedNote={blockedNote} />
        </div>
      </div>
      {dialog === "block" && <BlockModal target={id} onClose={() => setDialog(null)} />}
      {dialog === "unfriend" && <UnfriendModal id={id} name={who.name} onClose={() => setDialog(null)} />}
    </section>
  );
}

function UnfriendModal({ id, name, onClose }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  const confirm = async () => {
    const res = await run("unfriend", () => actions.removeFriend(id), (e) => friendErrorText("unfriend", e));
    if (res.ok) {
      dispatch({ type: "toast", text: "已解除好友关系" });
      onClose();
    }
  };
  return (
    <Modal
      title={`解除与${name}的好友关系`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : "确认解除"}
          </Btn>
        </>
      }
    >
      <p>解除后，你们的私聊记录会保留，但双方都不能再发送新消息；需要重新申请并由对方同意才能恢复。</p>
    </Modal>
  );
}
