import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "./data/store.jsx";
import { entity, isMyAgent, unreadTotal, waitingForMe } from "./state/selectors.js";
import { isGroupConv, lapsedRequests } from "./state/social.js";
import { readOthersUse, storeOf } from "./data/othersUseCache.js";
import { ME } from "./data/identities.js";
import { Avatar, BrandMark, IconBtn, LoadingRow } from "./ui/primitives.jsx";
import { useMediaQuery, useOneColumn, usePhone, useTouchScreen } from "./ui/pointer.js";
import { SIDE_OVER_MAX } from "./ui/breakpoints.js";
import { useRouteFocus } from "./ui/routeFocus.js";
import { useShellFrame } from "./ui/composerKeyboard.js";
import { screenFrameFor, useVisibleLayer } from "./ui/visualViewport.js";
import { setBadge } from "./shell/push.js";
import { useKbdMode } from "./ui/kbdFlags.js";
import { usePlainShell } from "./ui/plainShell.js";
import { ToastRegion } from "./ui/Toast.jsx";
import { useSession } from "./auth/AuthRoot.jsx";
import { pageTitle } from "./state/pageTitle.js";
import { addressOf, keyOf, parentOf } from "./state/location.js";
import { alive, lastPageOf, sectionRoot, useAppHistory, useUp } from "./state/appHistory.js";
import { useShellOpen } from "./shell/useShell.js";
import { MessageCircle, Users, Bot, Settings, ChevronLeft } from "./icons.js";
import { ReadNotifications } from "./pages/BrowserNotifications.jsx";
import { ChatList } from "./pages/ChatList.jsx";
import { ChatView } from "./pages/ChatView.jsx";
import { VisitChat } from "./pages/VisitChat.jsx";
import { GroupProfile } from "./pages/GroupProfile.jsx";
import { DetailsPanel } from "./pages/DetailsPanel.jsx";
import { ContactsList, ContactCard } from "./pages/Contacts.jsx";
import { AgentsList, AgentMain } from "./pages/Agents.jsx";
import { SettingsList, SettingsMain } from "./pages/Settings.jsx";
import { SharedAgent } from "./pages/AgentCard.jsx";
import { SharedPerson } from "./pages/SharedPerson.jsx";
import { StartHere } from "./pages/StartHere.jsx";
import { AddFriendModal } from "./pages/AddFriendModal.jsx";
import { useNow } from "./pages/useAction.js";
import { useJumpTo } from "./pages/useJumpTo.js";
import { ForwardHost } from "./pages/ForwardSheet.jsx";
import { PickWordsHost } from "./pages/PickWords.jsx";
import { NewTopicHost } from "./pages/AgentChatBits.jsx";
import { ReportHost } from "./pages/ReportModal.jsx";

// `counts`: what an entry's number is, as its name says it to a screen reader (「消息，2 条未读」).
const NAV = [
  { id: "chat", label: "消息", icon: MessageCircle, counts: "条未读" },
  { id: "contacts", label: "通讯录", icon: Users, counts: "条待处理" },
  { id: "agents", label: "Agent", icon: Bot },
];

/**
 * The main navigation. On a wide screen the rail down the left edge (the brand mark, my avatar, the entries); on a phone
 * (`phone`) the same entries as the tab bar along the bottom, where the brand mark is left out (the list header says the
 * name) and so is my avatar (its one use is 设置, a tab of the bar; the settings list shows it).
 * `onePane`: the layout shows one pane at a time (a phone, one column).
 */
function Rail({ phone, onePane }) {
  const { state, dispatch } = useStore();
  // (The page's one clock, the one the contacts page and the cards read too: a request that runs out leaves 通讯录's number at the same
  // instant its row and its card read 已过期 and stop offering an answer.)
  const now = useNow();
  const numbers = { chat: unreadTotal(state), contacts: waitingForMe(state, now) };
  // Where two panes show, a section is the last address seen in it (its list if it was left on the list). Where one pane shows, it is
  // always its list: the page last seen there may be a conversation opened from another section, which fills the screen and has no
  // tab bar — a tab that opened it again would keep the list out of reach. A push like any other; the address says what is drawn.
  const go = (section) => dispatch({ type: "nav", patch: onePane ? sectionRoot(section) : lastPageOf(section, state) });
  return (
    <nav className="rail" aria-label="主导航">
      {!phone && <BrandMark size={38} />}
      {!phone && (
        <button type="button" className="rail-me" onClick={() => go("settings")} aria-label="我的资料与设置">
          <Avatar id={ME} size={48} />
        </button>
      )}
      <div className="rail-nav">
        {NAV.map(({ id, label, icon: Icon, counts }) => {
          const n = numbers[id] ?? 0;
          return (
            <button
              key={id}
              type="button"
              className={`rail-item ${state.nav.section === id ? "active" : ""}`}
              aria-current={state.nav.section === id ? "page" : undefined}
              aria-label={n > 0 ? `${label}，${n} ${counts}` : undefined}
              onClick={() => go(id)}
            >
              <span className="rail-icon">
                <Icon size={26} aria-hidden="true" />
                {n > 0 && <span className="badge">{n}</span>}
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      <div className="rail-bottom">
        <button type="button" className={`rail-item ${state.nav.section === "settings" ? "active" : ""}`} aria-current={state.nav.section === "settings" ? "page" : undefined} onClick={() => go("settings")}>
          <span className="rail-icon">
            <Settings size={26} aria-hidden="true" />
          </span>
          <span>设置</span>
        </button>
      </div>
    </nav>
  );
}

/**
 * The open conversation is not there once loaded: it disappeared (I left or was removed: `gone`, or missing from a sync), or its
 * address was opened (a link, a reload, a Forward) for one that is not mine. The list is shown, nothing of it stays on screen, the
 * entry is made the list (no Forward to it), and the reason is said once.
 */
function useCloseWhenRemoved(state, dispatch) {
  const { convId, section } = state.nav;
  const present = Boolean(convId && state.convs[convId]);
  const shown = useRef(null);
  useEffect(() => {
    if (present) {
      shown.current = convId;
      return;
    }
    // (No conversation is open: whatever was on screen before is not "removed" when a Back arrives at it later.)
    if (!convId) {
      shown.current = null;
      return;
    }
    if (!state.loaded || state.nav.opening) return;
    const was = convId === shown.current;
    shown.current = null;
    // The page is gone: the entry it is in becomes its parent (once: a replace carried by the move itself).
    dispatch({ type: "nav", replace: true, patch: { convId: null, view: "chat", detailsOpen: false, pane: "list" } });
    // (Removed: the notice says so. An address that never was mine: it cannot say "no longer".)
    // (A conversation I left on purpose says nothing at all; one I was taken out of says so over the list: TakenOut.jsx.)
    if (section === "chat" && !state.left?.includes(convId) && !state.takenOut?.some((t) => t.conversationId === convId)) dispatch({ type: "toast", text: was ? "你已不在该会话中" : "找不到这个会话，或你已不在其中" });
  }, [convId, present, section, state.loaded, state.nav.opening, dispatch]);
}

/** How long a conversation I asked for (a new group, a friend's chat) may take to arrive before I stop waiting. */
export const OPENING_WAIT_MS = 8000;

/**
 * `nav.opening` ({convId} or {peerId}; `replace` as the move that asked would have had) names a conversation the screen wants to show
 * as soon as it is in state (created or accepted a moment ago). It opens it, or gives up after OPENING_WAIT_MS. A `replace` is kept
 * only while the person is still on the page that asked: once they have moved on, the entry they are in is theirs, and the chat is a push —
 * which takes no cursor: what they are typing is not for it.
 */
function useOpenWhenPresent(state, dispatch) {
  const { opening } = state.nav;
  const jumpTo = useJumpTo();
  const here = addressOf(state.nav).path;
  const askedAt = useRef(null);
  useEffect(() => {
    askedAt.current = opening ? here : null;
    // (The page at the moment it was asked, not every page after: `here` is not a dependency.)
  }, [opening]);
  const target = opening
    ? opening.convId
      ? state.convs[opening.convId]
      : Object.values(state.convs).find((c) => c.type === "human" && c.peerId === opening.peerId)
    : null;
  const targetId = target?.id ?? null;
  useEffect(() => {
    if (!opening || !targetId) return;
    if (opening.seq) {
      dispatch({ type: "nav", patch: { opening: null } });
      jumpTo(targetId, opening.seq);
      return;
    }
    const stayed = askedAt.current === here;
    dispatch({ type: "nav/openConv", convId: targetId, reading: !stayed, replace: opening.replace === true && stayed, patch: { opening: null } });
  }, [opening, targetId, dispatch, jumpTo]);
  useEffect(() => {
    if (!opening) return undefined;
    const handle = window.setTimeout(() => {
      dispatch({ type: "nav", patch: { opening: null } });
      dispatch({ type: "toast", text: "会话还没有同步下来，请稍后在消息列表里查看" });
    }, OPENING_WAIT_MS);
    return () => window.clearTimeout(handle);
  }, [opening, dispatch]);
}

/** How many times one request (by its id and deadline) that has run out here is asked about: skews up to about two minutes heal. */
const LAPSED_ASKS = 3;

/**
 * In the iOS shell the app icon shows the two tab numbers together (the service's `unreadTotal` is the same number): said once this
 * account has synced (`state.loaded`) — never before, so an empty page's number is not shown — and at every change, 0 included. Always
 * mounted (the rail is not: a phone inside a conversation shows no tab bar), so a read made there reaches the icon at once.
 */
function IconNumber() {
  const { state } = useStore();
  const now = useNow();
  const icon = unreadTotal(state) + waitingForMe(state, now);
  const loaded = state.loaded;
  useEffect(() => {
    if (loaded) setBadge(icon);
  }, [loaded, icon]);
  return null;
}

/**
 * A request held here that the service lists no more by the page's one clock (state/social.js `lapsedRequests`: an Agent's once it runs out, a
 * friend request a week later) is asked about: the social fetch a `social` push
 * makes. Its answer takes the request off every page (its row, the number on 通讯录,
 * the Agent's 「别人」 tab, which loads again with it). Until that
 * answer, and while the service still lists it (this clock ahead of the service's), it reads 已过期 with nothing to press, and it is asked
 * about again on a later tick of the clock: at most LAPSED_ASKS times for one request and deadline in the shell's life, then never (a device
 * clock further off waits for the next ordinary fetch). One fetch per tick however many ran out; nothing while the first sync is not in or
 * the connection is not live (a reconnect fetches social anyway). Renders nothing: only it re-reads the clock each minute, not the shell.
 */
function RefetchLapsed() {
  const { state, actions } = useStore();
  const now = useNow();
  // key → {count, at}: how often it was asked about, the clock's time of the last ask. Never cleared or pruned while the shell is shown, so
  // the cap holds even for a request that leaves an answer and comes back with the same deadline.
  const asks = useRef(new Map());
  const lastAsk = useRef(null);
  const lapsed = state.loaded ? lapsedRequests(state, now).join("\n") : "";
  const live = state.loaded && state.connection === "live";
  useEffect(() => {
    if (!live || !lapsed || lastAsk.current === now) return;
    const due = lapsed.split("\n").filter((key) => {
      const asked = asks.current.get(key);
      return !asked || (asked.count < LAPSED_ASKS && asked.at < now);
    });
    if (due.length === 0) return;
    for (const key of due) asks.current.set(key, { count: (asks.current.get(key)?.count ?? 0) + 1, at: now });
    lastAsk.current = now;
    actions.refreshSocial();
  }, [lapsed, live, now, actions]);
  return null;
}

/** A detached search window belongs to the conversation that is open: once another one is, the window is dropped. */
function useDropStrayWindows(state, actions) {
  const stray = Object.values(state.convs)
    .filter((c) => c.detached && c.id !== state.nav.convId)
    .map((c) => c.id)
    .join(",");
  useEffect(() => {
    for (const id of stray ? stray.split(",") : []) actions.closeWindow(id);
  }, [stray, actions]);
}

/**
 * The list a page was pushed over keeps its place: where one column shows the list or the page, the list is `display: none`
 * while a page is open, and a browser forgets the scroll of what it hid. The place is noted as the list is scrolled — beside an open
 * page too, where it is in sight — and put back when the list shows again (Back from a conversation).
 */
function useKeepListScroll(pane, section) {
  const saved = useRef({ section: null, top: 0 });
  const note = (e) => {
    if (e.target.classList?.contains("rows") && (pane === "list" || e.target.clientHeight > 0)) saved.current = { section, top: e.target.scrollTop };
  };
  useLayoutEffect(() => {
    if (pane !== "list" || saved.current.section !== section) return;
    const rows = document.querySelector(".list-col .rows");
    if (rows && saved.current.top > 0 && rows.scrollTop !== saved.current.top) rows.scrollTop = saved.current.top;
  }, [pane, section]);
  return note;
}

/**
 * The chat an address names, before the first sync has said what there is: its own shell — the header with 返回列表 and, inside, the same
 * loading and cannot-connect states the lists have (ui/primitives.jsx `LoadingRow`) — so a page that never syncs is still one a person can leave.
 */
function PendingChat() {
  const up = useUp();
  return (
    <section className="chat" aria-label="会话">
      <header className="chat-head">
        <IconBtn label="返回列表" className="only-mobile" onClick={up}>
          <ChevronLeft size={22} />
        </IconBtn>
      </header>
      <ul className="rows">
        <LoadingRow />
      </ul>
    </section>
  );
}

/** The signed-in application: rail, list, chat and side panel. Loaded on demand (see App.jsx). */
export default function Shell() {
  const { state, dispatch, actions } = useStore();
  useCloseWhenRemoved(state, dispatch);
  useOpenWhenPresent(state, dispatch);
  useDropStrayWindows(state, actions);
  useShellOpen(); // (A tapped notification: the iOS app's, or a browser's.)
  // What the sign-in that opened this app has to say (a deletion taken back): once, at the top.
  const session = useSession();
  useEffect(() => {
    const text = session?.takeNews?.();
    if (text) dispatch({ type: "toast", text });
  }, []);
  const { nav } = state;
  const conv = state.convs[nav.convId];
  const phone = usePhone();
  // A phone shows one page at a time: the tab bar belongs to the top-level lists, not to a conversation or any page pushed
  // over them (those have their back button). A conversation that is gone leaves the list, not an empty page without a way out.
  // (Until the first sync has said what there is, an address's chat is drawn as itself — empty — not as the list it would fall back to.)
  const visiting = nav.section === "chat" && nav.view === "visit";
  const emptyChat = nav.section === "chat" && !conv && !visiting && state.loaded;
  const pane = emptyChat ? "list" : nav.pane;
  const tabbar = phone && pane === "list";
  // The address is where a person is (state/location.js); Back and the edge swipe walk its entries (state/appHistory.js).
  useAppHistory({ nav, dispatch, resolves: (page) => !state.loaded || alive(state, page) });
  // An address of a page that is not here (a conversation removed or never mine, a Forward to it, a contact nobody knows, an Agent that is not
  // mine, group info of a conversation that is not a group): the section's list or the conversation, once, with the reason; the entry is
  // made that page so that nothing shows it again.
  const seenPages = useRef(new Set());
  const askedPeople = useRef({ id: null, done: false });
  const [peopleRead, setPeopleRead] = useState(0);
  useEffect(() => {
    if (!state.loaded || nav.opening || nav.pane !== "main") return;
    // (A contact or an Agent that was on screen and went away says nothing more than its card or page already does; one never here says so.)
    const key = nav.section === "contacts" ? `c:${nav.contactId}` : `a:${nav.agentId}`;
    const was = seenPages.current.has(key);
    if (nav.section === "contacts" && entity(state, nav.contactId)) seenPages.current.add(key);
    if (nav.section === "agents" && isMyAgent(state, nav.agentId)) seenPages.current.add(key);
    const fall = (patch, text) => {
      dispatch({ type: "nav", replace: true, patch });
      if (text) dispatch({ type: "toast", text });
    };
    if (nav.section === "chat" && nav.view === "profile" && conv && !isGroupConv(conv)) fall({ view: "chat" }, null);
    // (An entry made before a group had one page: its 会话资料 is 群资料 now.)
    else if (nav.section === "chat" && nav.detailsOpen && conv && isGroupConv(conv)) fall({ view: "profile", detailsOpen: false }, null);
    else if (nav.section === "contacts" && nav.contactId && !entity(state, nav.contactId)) {
      // A person this client has not heard of may be one my use page lists (someone who called my Agent, someone I stopped: their profile is
      // where 停止往来 and 恢复往来 live). That list is read once for the address before it is given up, whatever the switch says: the read
      // puts its people into the model (data/actions.js `getOthersUse`), and this effect runs again with them.
      const asked = askedPeople.current;
      if (asked.id !== nav.contactId) {
        asked.id = nav.contactId;
        asked.done = false;
        readOthersUse(actions, storeOf(actions)).then(() => {
          asked.done = true;
          setPeopleRead((n) => n + 1);
        });
      } else if (asked.done) fall({ contactId: null, pane: "list" }, was ? null : "找不到这位联系人");
    }
    else if (nav.section === "agents" && nav.agentView !== "create" && nav.agentId && !isMyAgent(state, nav.agentId)) fall({ agentId: null, agentView: "detail", pane: "list" }, was ? null : "找不到这个 Agent");
  }, [state.loaded, state.convs, state.agents, state.people, conv, nav.section, nav.pane, nav.convId, nav.view, nav.detailsOpen, nav.contactId, nav.agentId, nav.agentView, nav.opening, dispatch, actions, peopleRead]);
  const noteScroll = useKeepListScroll(pane, nav.section);
  const oneColumn = useOneColumn();
  // The chat's panel (会话资料, a group's 群资料) lies over the conversation instead of beside it: what is under it cannot be used, nor counts as seen.
  const sideOver = useMediaQuery(`(max-width: ${SIDE_OVER_MAX}px)`);
  let list = null;
  let main = null;
  let side = null;

  if (nav.section === "chat") {
    list = <ChatList shown={!oneColumn || pane === "list"} />;
    if (visiting) main = <VisitChat key={nav.agentId} id={nav.agentId} />;
    // (Nothing to choose — a new account — the main pane offers the two next steps instead of 「选择一个会话开始聊天」.)
    else if (!conv)
      main = nav.convId && !state.loaded ? <PendingChat /> : state.loaded && state.order.length === 0 ? <StartHere line="还没有会话" /> : <div className="empty-main">选择一个会话开始聊天</div>;
    // (Keyed by the conversation: every chat counts its messages from 1, so without it the rows of one became the rows of the next, with
    // what was open or under way in them — a message's menu, whose 撤回 then took back a message of the chat before.)
    else {
      if (isGroupConv(conv)) side = nav.view === "profile" ? <GroupProfile key={conv.id} conv={conv} /> : null;
      else if (nav.detailsOpen) side = <DetailsPanel conv={conv} />;
      main = <ChatView key={conv.id} conv={conv} covered={sideOver && side !== null} shown={!oneColumn || pane === "main"} />;
    }
  } else if (nav.section === "contacts") {
    list = <ContactsList />;
    main = <ContactCard />;
  } else if (nav.section === "agents") {
    list = <AgentsList />;
    main = <AgentMain />;
  } else {
    list = <SettingsList />;
    main = <SettingsMain />;
  }

  // A change of page moves the focus somewhere sensible and names the page (ui/routeFocus.js); the tab's title is the page's.
  // (A chat's panel is a view over the chat's own page, whether it has an address of its own, 群资料, or not, 会话资料.)
  const { path } = side ? parentOf(addressOf(nav)) : addressOf(nav);
  const overlay = side && pane === "main" ? "details" : null;
  const { label, title } = pageTitle(state);
  // (What is drawn decides, not the address: an address of a page that is not here draws the list, and that is no change.)
  const drawn = pane === "main" ? keyOf({ path, overlay }) : `${nav.section}:list`;
  const touch = useTouchScreen();
  const announcer = useRouteFocus({ where: { key: drawn, path, pane, overlay, toWrite: nav.toWrite }, label, title, unread: unreadTotal(state), toBox: !oneColumn && !touch });
  const covered = Boolean(overlay) && sideOver;
  // With the on-screen keyboard up a chat's header stays on screen and its list is what gets shorter. By the keyboard mode (ui/kbdFlags.js): "old" the
  // shell is the visible part (ui/visualViewport.js `screenFrameFor`) for every field; "design3" (iOS Safari; ui/composerKeyboard.js `useShellFrame`) while
  // the composer has the focus the shell keeps its top at 0 and only its height follows the visible part, and for any other field it is the visible part;
  // "plain" (our shell, which sizes its web view to the keyboard; ui/plainShell.js) no frame at all, only the home indicator's padding dropped.
  const shellRef = useRef(null);
  const mode = useKbdMode();
  useShellFrame(shellRef, { enabled: mode === "design3" });
  useVisibleLayer(shellRef, screenFrameFor, mode === "old");
  // (Inside our shell — shell/bridge.js marks <html data-shell> before the first render — the keyboard-closed height is kept in every mode: plain may come
  // with a late `hello` while the keyboard is up.)
  usePlainShell(shellRef, mode === "plain", document.documentElement.hasAttribute("data-shell"));

  return (
    <div className="app" ref={shellRef} data-pane={pane} data-side={side ? "open" : "closed"} data-tabbar={tabbar ? "on" : "off"}>
      {!phone && <Rail phone={false} onePane={oneColumn} />}
      <aside className="list-col" onScrollCapture={noteScroll}>{list}</aside>
      <main className="main-col" inert={covered || undefined}>{main}</main>
      {side && pane === "main" && <aside className="side-col">{side}</aside>}
      {/* (On a phone the tab bar comes after the pages, in the page's order as well as on screen.) */}
      {tabbar && <Rail phone onePane />}
      <p className="sr-only" aria-live="polite" data-route-announcer="" ref={announcer} />
      <ToastRegion />
      <ReportHost />
      <PickWordsHost />
      <ForwardHost />
      <NewTopicHost />
      {/* A share link's Agent (`/a/<id>`) or person (`/u/<id>`): the card or the profile over the list. */}
      <SharedAgent />
      <SharedPerson />
      <RefetchLapsed />
      <IconNumber />
      <ReadNotifications />
      <AddFriendHost />
    </div>
  );
}

/**
 * 找朋友 asked for outside 通讯录 (`nav.addFriend`: a new account's StartHere on the chats page). Here, in the shell that stays, so that a request
 * or a conversation arriving meanwhile, which takes the asking block away, does not close it; 通讯录 opens its own (its list's 添加好友).
 */
function AddFriendHost() {
  const { state, dispatch } = useStore();
  if (!state.nav.addFriend || state.nav.section === "contacts") return null;
  return <AddFriendModal onClose={() => dispatch({ type: "nav", patch: { addFriend: false } })} />;
}
