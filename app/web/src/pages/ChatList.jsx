import React, { useEffect, useMemo, useRef, useState } from "react";
import { namedIn } from "../../../shared/plain-name.mjs";
import { PRODUCT_NAME } from "../brand.js";
import { useStore } from "../data/store.jsx";
import { accountNames, agentPaused, quiet, convTitle, draftLines, entity, lastPreview, listedConvs, listUnread, TYPE_LABEL, otherMember } from "../state/selectors.js";
import { writingHeld } from "../state/question.js";
import { isGroupConv, isSocialConv, pictureConv } from "../state/social.js";
import { ConvAvatar, IconBtn, LoadingRow, Tag } from "../ui/primitives.jsx";
import { isEscape } from "../ui/keys.js";
import { useOneColumn } from "../ui/pointer.js";
import { NetLine } from "../ui/NetLine.jsx";
import { Pills } from "../ui/Pills.jsx";
import { BellOff, Plus, Search, UserPlus, Users } from "../icons.js";
import { NewGroupModal } from "./GroupModals.jsx";
import { AddFriendModal } from "./AddFriendModal.jsx";
import { AccountLine, ChatHitsRow, hitsByChat, SearchFooter } from "./SearchHits.jsx";
import { useJumpTo } from "./useJumpTo.js";
import { useMessageSearch } from "./useMessageSearch.js";
import { searchHitView } from "../data/viewmodel.js";
import { StartHere } from "./StartHere.jsx";
import { TakenOutLines } from "./TakenOut.jsx";

const FILTERS = [
  ["all", "全部"],
  ["unread", "未读"],
  ["group", "群聊"],
];

export function ListHeader({ title, action }) {
  return (
    <>
      <header className="list-head">
        <p className="brand-name">{PRODUCT_NAME}</p>
        <div className="list-title">
          <h1>{title}</h1>
          {action}
        </div>
      </header>
      <NetLine />
    </>
  );
}

export function SearchBox({ value, onChange, placeholder }) {
  return (
    <label className="search">
      <Search size={18} aria-hidden="true" />
      <input type="search" maxLength={100} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    </label>
  );
}

/**
 * Local filter: the conversation's name, a direct chat's other name (their own when the title is my 备注名 for them) and account name
 * (@handle), what I typed there (`draft`), or 私聊/群聊. What was said is 聊天记录's to find, below: its last line here would list the chat twice.
 */
function matches(state, conv, q, draft = "") {
  if (!q) return true;
  const peer = conv.type === "human" ? entity(state, otherMember(conv)) : null;
  return [convTitle(state, conv), peer?.displayName ?? "", peer?.handle ?? "", draft, TYPE_LABEL[conv.type] ?? ""].some((text) => namedIn(text.toLowerCase(), q));
}

/** The hits of one chat stand in one row (`hitsByChat`). */
const chatOf = (m) => m.conversationId;

/** `shown`: on screen, not behind the page that was opened from it (a phone shows one at a time). */
export function ChatList({ shown = true }) {
  const { state, dispatch, actions } = useStore();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  // Below the local matches: the messages that contain the text (searched at the service, in every conversation I am in).
  const search = useMessageSearch(query, (term, before, signal) => actions.searchAll({ q: term, before, signal }), { scope: "all", rowOf: chatOf, recalls: state.recalls, shown });
  const hits = useMemo(() => search.hits.map((m) => searchHitView(m, { meId: state.account?.id ?? null, now: Date.now() })), [search.hits, state.account?.id]);
  const jumpTo = useJumpTo();
  const [menu, setMenu] = useState(false);
  const [newGroup, setNewGroup] = useState(false);
  const [addFriend, setAddFriend] = useState(false);
  const menuRef = useRef(null);
  useEffect(() => {
    if (!menu) return;
    const outside = e => { if(!menuRef.current?.contains(e.target)) setMenu(false); };
    const escape = e => { if(isEscape(e)) { e.preventDefault(); setMenu(false); menuRef.current?.querySelector('button')?.focus(); } };
    document.addEventListener("pointerdown",outside);
    document.addEventListener("keydown",escape);
    return () => {document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);};
  },[menu]);
  const q = query.trim().toLowerCase();
  // The words of the chat that is open beside the list are in its box: its row keeps the last message.
  const oneColumn = useOneColumn();
  // (Not where nothing can be written: what stands there, to read and to take along, goes nowhere from there. It is here again once it can.)
  const drafts = useMemo(() => Object.fromEntries(Object.entries(draftLines(state)).filter(([id]) => state.convs[id] && !writingHeld(state, state.convs[id]))), [state]);
  const draftOn = (c) => (!oneColumn && state.nav.convId === c.id ? undefined : drafts[c.id]);

  // Groups stay in this list even when I only watch. The social kind distinguishes a group of Agents
  // from a pair chat, which never belongs under 群聊 however many of their owners can read it.
  const rows = listedConvs(state)
    .filter((c) => (filter === "unread" ? listUnread(state, c) > 0 : filter === "group" ? isGroupConv(c) : true))
    .filter((c) => matches(state, c, q, drafts[c.id]));
  // (Only among what a search found: that is where one of several is looked for by a name.)
  const accounts = q ? accountNames(state) : {};

  return (
    <>
      <ListHeader
        title="消息"
        action={
          <div className="menu-anchor" ref={menuRef}>
            <IconBtn label="新建" className="boxed" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              <Plus size={20} />
            </IconBtn>
            {menu && (
              <div className="menu" aria-label="新建选项">
                {/* (The focus goes to 新建 before this item goes away: the dialog gives it back there when it closes.) */}
                <button type="button" onClick={() => (menuRef.current?.querySelector("button")?.focus(), setMenu(false), setNewGroup(true))}>
                  <Users size={16} aria-hidden="true" /> 发起群聊
                </button>
                {/* (Over this list, as 发起群聊: one click is one entry — the dialog's — and Back closes it here.) */}
                <button type="button" onClick={() => (menuRef.current?.querySelector("button")?.focus(), setMenu(false), setAddFriend(true))}>
                  <UserPlus size={16} aria-hidden="true" /> 添加好友
                </button>
              </div>
            )}
          </div>
        }
      />
      <SearchBox value={query} onChange={setQuery} placeholder="搜索联系人、群聊、聊天记录" />
      <Pills options={FILTERS} value={filter} onChange={setFilter} label="会话筛选" />
      <ul className="rows">
        {!q && <TakenOutLines />}
        {rows.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              className={`row ${state.nav.convId === c.id ? "active" : ""}${c.pinned ? " pinned" : ""}${quiet(state, c) ? " quiet" : ""}`}
              aria-current={state.nav.convId === c.id ? "true" : undefined}
              onClick={() => dispatch({ type: "nav/openConv", convId: c.id })}
            >
              <ConvAvatar conv={pictureConv(state, c)} size={48} />
              <span className="row-body">
                <span className="row-top">
                  <span className="row-name">{convTitle(state, c)}</span>
                  {c.social?.kind === "group" ? <Tag>群 · {c.members.length}</Tag> : (c.type === "agent" || isSocialConv(c)) && !quiet(state, c) && (agentPaused(state, c) ? <Tag tone="muted">已暂停</Tag> : <Tag>Agent</Tag>)}
                  {c.type === "agent" && quiet(state, c) && <Tag tone="muted">已删除</Tag>}
                  {c.pinned && <span className="sr-only">已置顶</span>}
                  {c.muted && <BellOff size={14} role="img" aria-label="消息免打扰" />}
                  <time>{c.at}</time>
                </span>
                <AccountLine name={accounts[c.id]} />
                <span className="row-sub">
                  <span className="row-preview">{draftOn(c) ? <><span className="row-draft">[草稿]</span> {draftOn(c)}</> : lastPreview(state, c)}</span>
                  {listUnread(state, c) > 0 && (c.muted
                    ? <span className="watch-dot" role="img" aria-label="有未读消息" title="有未读消息" />
                    : <span className="badge inline">{c.unread}</span>)}
                  {c.hasNew && <span className="watch-dot" role="img" aria-label="有新动态" title="有新动态" />}
                  {/* My whispers there that wait for me (悄悄话): a small dot, gone once none is open and offering a button. */}
                  {c.openWhispers > 0 && <span className="whisper-dot" role="img" aria-label="有只给你的悄悄话" title="有只给你的悄悄话" />}
                </span>
              </span>
            </button>
          </li>
        ))}
        {/* (The empty state is for an answer that is really empty: until the first sync has answered the list is loading.) */}
        {rows.length === 0 && !state.loaded && !q && <LoadingRow />}
        {/* (No conversation at all: the two next steps, StartHere. A filter with nothing to show: says so. A search: 聊天记录's foot says it.) */}
        {rows.length === 0 && state.loaded && !q && (state.order.length === 0 ? <StartHere line="还没有会话" inList /> : <li className="rows-empty">没有符合条件的会话</li>)}
        {q && (
          <>
            <li className="rows-label">聊天记录</li>
            {hitsByChat(hits).map((found) => (
              <ChatHitsRow
                key={found[0].conversationId}
                hits={found}
                account={accounts[found[0].conversationId]}
                all={!search.more}
                q={search.q}
                onMessage={(h) => jumpTo(h.conversationId, h.seq)}
                onChat={(convId) => dispatch({ type: "nav/openConv", convId, reading: true, patch: { find: { convId, q: search.q } } })}
              />
            ))}
            <SearchFooter search={search} emptyText="没有找到相关聊天记录" />
          </>
        )}
      </ul>
      {newGroup && <NewGroupModal onClose={() => setNewGroup(false)} />}
      {addFriend && <AddFriendModal onClose={() => setAddFriend(false)} />}
    </>
  );
}
