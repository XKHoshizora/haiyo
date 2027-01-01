import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { pageInFront } from "../inFront.js";
import { ME } from "../data/identities.js";
import { agentPaused, convTitle, convSubtitle, drawnTextOf, groupCounts, isAgent, nameOf, publishBlock } from "../state/selectors.js";
import { FriendChatBar, WatcherBar } from "./AgentFriends.jsx";
import { NoticeBar } from "./GroupNotice.jsx";
import { LiftBlock } from "./BlockModal.jsx";
import { FriendAgain } from "./Contacts.jsx";
import { VisitApproval } from "./VisitChat.jsx";
import { blockedHere, disclosureOf, errandBanner, isGroupConv, isObserved, isSocialConv, pictureConv, socialEnds, socialOn, supervisionText, visitHint } from "../state/social.js";
import { ANSWER_TEXT_ONLY, END } from "../data/errandCopy.js";
import { composerQuestion, writingHeld } from "../state/question.js";
import { useExpiryTick } from "./ErrandQuestion.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { ConvAvatar, Btn, HeadCounts, IconBtn, Notice, Tag } from "../ui/primitives.jsx";
import { isEnter, isEscape } from "../ui/keys.js";
import { onUncovered, pageCovered, useBackEntry } from "../ui/layers.js";
import { AgentModelSwitch } from "./ModelPicker.jsx";
import { GistDivider, useGistFold } from "./GistDivider.jsx";
import { MarkdownView, NEWEST_NEAR } from "../ui/markdownView.jsx";
import { withoutBidiControls } from "../ui/markdownRules.js";
import { REVEAL_FINISH_MS } from "../ui/reveal.js";
import { DeskFact, useDesk } from "./Desk.jsx";
import { MessageItem, drawsRow } from "./Messages.jsx";
import { MemberSheet } from "./PersonProfile.jsx";
import { tailTimeLine, timeLinesFor } from "../ui/timeLines.js";
import { GrowContext, ImageViewerProvider } from "../ui/ImageViewer.jsx";
import {
  EmptyAgentHint,
  GroupReplying,
  GroupUnavailable,
  NoModelNotice,
  PausedNotice,
  ReplyStopped,
  HaltBar,
  IMAGE_HINT,
  NewTopic,
  RunStatusLine,
  StreamBubble,
  arrivingPicture,
  forgetRevealed,
  greetingLine,
  seesImages,
  thinkingLeftOpen,
  useDecision,
} from "./AgentChatBits.jsx";
import { forgetSourcesChoices } from "./WebSources.jsx";
import { FindPresses, FoundInChat, NO_FILTER, filterKey, useFound } from "./FindInChat.jsx";
import { useJumpTo } from "./useJumpTo.js";
import { useMessageSearch } from "./useMessageSearch.js";
import { externalRunLine, isReplying, placeWhispers, whispersBeside } from "../data/viewmodel.js";
import { Whisper } from "./Whisper.jsx";
import { LookAvatarButton, lookAgentOf } from "./LookPicture.jsx";
import { Search, Menu, ChevronLeft, ChevronsDown, ChevronsUp, X } from "../icons.js";
import { NetLine } from "../ui/NetLine.jsx";
import { useOneColumn, useOnScreenKeyboard } from "../ui/pointer.js";
import { afterListResize, listGeometry } from "../ui/listFollow.js";
import { PICTURE_FAILED_LINE } from "../ui/pictureTiming.js";

import { Composer } from "./Composer.jsx";
import { SelectBar, useSelecting } from "./Selecting.jsx";
import { droppedFiles, useStageFiles } from "./useSendFiles.js";
import { openViewerEntry } from "../state/appHistory.js";

/**
 * This close to the bottom, scrolled to, the list counts as "at the newest message" again and follows new ones. It
 * stops following only when the person scrolls up (never because what is in it grew).
 */
const BOTTOM_SLACK_PX = 48;
/** What the reader opens is brought into sight with this much room under it (the list's own gap). */
const OPENED_ROOM_PX = 12;
/** Scrolls `box` down as far as brings the end of what lies in it from `from` to `to` into sight, never so far that its top leaves. */
function showEnd(box, from, to) {
  const { top } = box.getBoundingClientRect();
  const hidden = to.getBoundingClientRect().bottom - top - box.clientHeight;
  if (hidden > 0) box.scrollTop += Math.max(0, Math.min(hidden + OPENED_ROOM_PX, from.getBoundingClientRect().top - top));
}
/** A bubble finishing after its stored message came gives way to it at the latest this long after (its frames stalled). */
const FINISH_GIVE_UP_MS = REVEAL_FINISH_MS + 1000;
/** This close to the top, the page of older messages is loaded. */
const TOP_SLACK_PX = 120;
/** The newest message is marked read once the open chat has been in view this long. */
export const READ_DELAY_MS = 500;
/** After older (or newer) history failed to load, scrolling asks again only after this long. */
const OLDER_RETRY_MS = 3000;
/** The first page of a chat, when it did not come, is asked for again after this long, then after twice as long each time, up to the longest. */
const FIRST_AGAIN_MS = 1000;
const FIRST_AGAIN_MAX_MS = 30_000;
/** What is said of a file where only the answer to a person's question can be sent. */
const WORDS_ALONE = { text: ANSWER_TEXT_ONLY };
/** A message jumped to stays highlighted this long. */
const FLASH_MS = 2000;
/** Search answers that need no word: a newer one replaced them, or the session ended. */
const hushed = (error) => ["stale", "stopped", "superseded"].includes(error?.code) || [401, 404].includes(error?.status);

const newestSeqOf = (messages) => messages.reduce((max, m) => (Number.isSafeInteger(m.seq) && m.seq > max ? m.seq : max), 0);
/** The person can see the page: the tab is visible, the window has focus, and nothing is open over it (a file, a picture, a dialog). */
const inView = () => pageInFront() && !pageCovered();
/** The element is laid out: not inside a `display: none` pane (the phone layout hides the chat while the list shows). */
const onScreen = (element) => Boolean(element) && element.getClientRects().length > 0;
/** The newest message `from` sent (not a notice), or null. */
function newestFrom(messages, from) {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].from === from && messages[i].kind !== "system") return messages[i];
  return null;
}
const topWithin = (node, list) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;
/** The first message on the screen and where in the list's box it stands; null when none is. */
function placeIn(list) {
  const edge = list.getBoundingClientRect().top;
  const node = [...list.children].find((li) => li.dataset.msg && li.getBoundingClientRect().bottom > edge);
  return node ? { id: node.dataset.msg, top: topWithin(node, list) } : null;
}
/**
 * The button over the list's corner: up to where what is new begins or, `down`, to the newest message, over the composer (styles.css
 * `.first-new`). It says what is new there (`count` 0 has no number to say; `called`: one of them calls me, and it goes there); with nothing
 * new (`count` null) it is round, the arrow alone.
 */
function NewPill({ count, called = false, down = false, onClick }) {
  const Arrow = down ? ChevronsDown : ChevronsUp;
  const round = count === null;
  return (
    <div className={`first-new${down ? " first-new-down" : ""}${round ? " first-new-round" : ""}`}>
      {round ? (
        <button type="button" aria-label="回到最新消息" title="回到最新消息" onClick={onClick}>
          <Arrow size={20} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" onClick={onClick}>
          <Arrow size={16} aria-hidden="true" /> {called ? "有人 @ 你" : count > 0 ? `${count} 条新消息` : "新消息"}
        </button>
      )}
    </div>
  );
}

/** What is new in a chat as it comes on screen: after which line (the read mark then), and how many the list says; null when nothing is. */
const newsOf = (conv) => (conv.unread > 0 || conv.hasNew ? { after: conv.readSeq, count: conv.unread } : null);

/**
 * The header line of my Agent's own conversation ends with the Agent's model now — a site model's label, a provider
 * model's name, 未选模型 when it has none — and its brand mark; it opens the model picker right there
 * (`AgentModelSwitch`). Nothing until the Agent's record is loaded (its model is not known before then), nothing for an
 * Agent not mine; a plain label once the Agent is deleted.
 */
function AgentModel({ agentId, deleted = false }) {
  const { state } = useStore();
  const agent = state.agents[agentId];
  // (An external Agent has no model here: its owner's own product replies, and the header carries its mark instead.)
  if (deleted || !agent?.loaded || !agent.mine || agent.deleted || agent.external) return null;
  // (The dot is an element of its own: on a phone the stylesheet lets it go with the subtitle before it, and the model reads whole.)
  return (
    <>
      <span className="head-dot" aria-hidden="true">{" · "}</span>
      <AgentModelSwitch agentId={agentId} />
    </>
  );
}

/**
 * An errand's thread (托办, W4), as an observing owner reads it: whose turn it is, or that it is done or ended (state/social.js
 * `errandBanner`), with 结束 while it is open. Nothing in a social conversation that is no errand's; no button while the site's Agent social
 * switch is off (the route answers 404 then). A press is answered by the service's next word on S (a `conversation` push); its refusal is
 * said here, and S is fetched again (another tab may have ended it: re-review M2) — the refusal is said only while 结束 is still offered.
 */
function ErrandBanner({ conv }) {
  const { state, actions } = useStore();
  const { busy, refusal, decide } = useDecision();
  /** The errand whose 结束 was pressed here (by its id: a later errand in the same S offers its own 结束). */
  const [pressed, setPressed] = useState(null);
  // (Task R2 B: a person card's banner says the time left — drawn again each minute, and at its expiry.)
  useExpiryTick(conv.errand?.targetKind === "person" ? conv.errand.expiresAt : null, { everyMinute: true });
  const banner = errandBanner(state, conv);
  if (!banner) return null;
  const errandId = conv.errand.id;
  const end = () =>
    decide(
      "end",
      actions.endErrand(errandId).then(
        () => {
          setPressed(errandId);
          return { ok: true };
        },
        (err) => {
          actions.refreshConversation(conv.id);
          return { ok: false, text: socialErrorText(err) };
        },
      ),
    );
  const offered = banner.end && socialOn(state) && pressed !== errandId;
  return (
    <div className="errand-banner" data-testid="errand-banner">
      <Notice
        tone="info"
        action={
          offered ? (
            <Btn small disabled={busy !== null} onClick={end}>
              {busy === "end" ? "处理中…" : END}
            </Btn>
          ) : null
        }
      >
        {banner.text}
      </Notice>
      {refusal && offered && (
        <p className="field-msg" role="alert">
          {refusal}
        </p>
      )}
    </div>
  );
}

/**
 * Whether a bubble may finish revealing `stream` before `reply` (its stored message) takes its place: only when the
 * stored reply has every character the bubble would show, in the same order — so the finish never shows anything the
 * stored reply then takes away. Not when the service cut it (已截断: it streams on past what it keeps) or stopped it,
 * took a persona proposal out of it, or the stream was cut here; and its text must be the stream's, or begin with it (a
 * piece still on its way), both as the bubble shows text (bidi controls taken out), the stream trimmed at both ends as the service trims what it
 * stores. Marks and lengths first, then one comparison of the two texts: this is
 * asked once, when the stored reply comes, never at a frame.
 */
function finishable(reply, stream) {
  if (reply.truncated || reply.stopped || reply.proposal || stream.cut) return false;
  const stored = withoutBidiControls(reply.text);
  const streamed = withoutBidiControls(stream.text).trim();
  return stored.length >= streamed.length && stored.startsWith(streamed);
}

/**
 * Whether a group's picture steps aside on a phone (owner's ruling, 2026-12-16: no break inside a short name): when the name is cut beside it,
 * or when it breaks beside the picture but fits on one line without it (「两个人的小 / 群」). A long name that breaks anyway keeps the picture.
 * `measure(withPicture)`: `{clipped, lines}` of the name with the picture shown or not.
 */
export function groupPictureStepsAside(phone, measure) {
  if (!phone) return false;
  const beside = measure(true);
  if (beside.clipped) return true;
  return beside.lines > 1 && measure(false).lines === 1;
}

/** How many lines a box's text takes (by the tops of its line boxes). */
function linesOf(el) {
  const range = document.createRange?.();
  if (!range?.getClientRects) return 1;
  range.selectNodeContents(el);
  return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size || 1;
}

/**
 * On a phone, a group's picture above its conversation steps aside when the whole name cannot be shown beside it (owner,
 * 2026-12-13), or when a short name would break beside it (2026-12-16: `groupPictureStepsAside`); the name then has that room.
 * Everywhere else, and whenever the name fits, the picture stays. Measured on each change of the name, the picture or the header's
 * width; nothing is stored.
 */
function useRoomForGroupName(head, title, picture) {
  useLayoutEffect(() => {
    if (!head) return undefined;
    const fit = () => {
      const pic = head.querySelector(':scope > [aria-label="群头像"]');
      const name = head.querySelector(".chat-title h2");
      if (!pic || !name) return;
      const phone = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 860px)").matches;
      const measure = (shown) => {
        pic.style.display = shown ? "" : "none";
        return { clipped: name.scrollHeight > name.clientHeight + 1 || name.scrollWidth > name.clientWidth + 1, lines: linesOf(name) };
      };
      pic.style.display = groupPictureStepsAside(phone, measure) ? "none" : "";
    };
    fit();
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : null;
    watch?.observe(head);
    return () => watch?.disconnect();
  }, [head, title, picture]);
}

/** `covered`: the chat's panel (会话资料, a group's 群资料) lies over it (AppShell.jsx `sideOver`); `shown`: on screen, not behind a phone's list. */
export function ChatView({ conv, covered = false, shown = true }) {
  const { state, dispatch, actions } = useStore();
  const oneColumn = useOneColumn();
  const up = useUp();
  /**
   * 搜索本会话 is open, and what is looked for: the words, and the presses under them (`filter`). A hit that is opened puts the search aside with
   * both, what it found and where I was in it (`hitsTop`): 搜索本会话 brings all of it back, until it is closed (`closeSearch`) or the chat is left.
   */
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(NO_FILTER);
  const hitsTop = useRef(0);
  const narrow = (patch) => {
    setFilter((held) => ({ ...held, ...patch }));
    hitsTop.current = 0;
  };
  const closeSearch = () => {
    setSearching(false);
    setQuery("");
    narrow(NO_FILTER);
  };
  /** Closed from inside its row, which goes: the focus goes back to what opened it. */
  const searchButton = useRef(null);
  const leaveSearch = () => {
    closeSearch();
    searchButton.current?.focus();
  };
  const typedOnScreen = useOnScreenKeyboard();
  /** The keyboard's 搜索: what is typed is asked for already, so the key puts the keyboard away from over what was found. */
  const onBoxKey = (e) => {
    if (typedOnScreen && isEnter(e)) e.currentTarget.blur();
    else onSearchKey(e);
  };
  /** (Taken, so that it ends nothing else.) */
  const onSearchKey = (e) => {
    // (What lies over the page — a file opened from the results — takes it first.)
    if (pageCovered() || e.defaultPrevented || !isEscape(e)) return;
    e.preventDefault();
    leaveSearch();
  };
  /** Bumped when the person may have started looking (tab shown, window focused, scrolled to the newest). */
  const [attention, setAttention] = useState(0);
  const listRef = useRef(null);
  const atBottom = useRef(true);
  /** The last of the newest messages that has been in sight, by its seq (`sight`): what is new after it is `below`. */
  const seen = useRef(0);
  const lastSeen = useRef(null);
  /**
   * Where the reader is (`placeIn`) as lines come in above the first one: read at that moment, for they may have scrolled or jumped since those
   * lines were asked for.
   */
  const anchor = useRef({ firstId: null, place: null });
  /**
   * The lines (`topSeq`) whose page of older messages is on its way, and when one last failed to come. Each by itself: a page still on its way
   * for a place left by a jump, or for the line this list began with before one, holds up nothing above the line it begins with now.
   */
  const older = useRef({ busy: new Set(), failedAt: new Map() });
  /** How many times in a row it did not come: until one of the chat's own list does, for no other brings the chat's first page. */
  const [missed, setMissed] = useState(0);
  /** How many came for what was shown no longer (a window opened or closed meanwhile, or I left and came back): no failure, and what is shown now may need its own. */
  const [dropped, setDropped] = useState(0);
  /** The same for the messages after a detached window's newest one, by the window (`listNo`). */
  const newer = useRef({ busy: new Set(), failedAt: new Map() });
  const readFailed = useRef(null);
  /** The seq of the message just jumped to, highlighted for FLASH_MS. */
  const [flash, setFlash] = useState(null);
  const [dropping, setDropping] = useState(false);
  /** The member whose picture beside a message was pressed: their sheet, held here because the message may leave the list while it is open. */
  const [memberOpen, setMemberOpen] = useState(null);
  // An errand to a person, as P (state/question.js): the question the composer answers, the card open now. Redrawn at the open card's
  // expiry, so the card, the chip and the send change together (state/questionOpen.js); a 不回答 still in its 撤销 window goes when P leaves.
  useExpiryTick(conv.errand?.targetKind === "person" ? conv.errand.expiresAt : null);
  useEffect(() => () => actions.declineNow(conv.id), [conv.id]);
  const question = composerQuestion(state, conv);
  // Closed to ordinary messages (`canSend.ok` false) while P's card is open: the composer stays, for the answer alone (text, with the chip).
  const block = writingHeld(state, conv, question);
  const answerOnly = block === null && publishBlock(state, conv) !== null;
  /** Why no file can be added here. */
  const filesHeld = answerOnly ? WORDS_ALONE : block;
  /** Whose block of mine it is that shuts the chat: lifted right there. */
  const lift = block?.reason === "blocked" ? blockedHere(state, conv) : null;
  const group = conv.type === "group";
  const watchingGroup = (group || (conv.social?.kind === "group" && state.social?.groups)) && conv.myRole === "observer";
  /** The page about this chat, behind the head's one button: a group's 群资料 (an address of its own), any other chat's 会话资料. */
  const about = isGroupConv(conv)
    ? { label: "群资料", open: state.nav.view === "profile", patch: { view: "profile" } }
    : { label: "会话资料", open: state.nav.detailsOpen, patch: { detailsOpen: true } };
  const q = query.trim();
  // A detached window (around a search hit) is shown instead of the newest messages while it exists.
  const detached = Boolean(conv.detached);
  /** Which list that is: the window's number, 0 the newest messages (data/actions.js counts the pages asked for the same way). */
  const listNo = conv.window?.n ?? 0;
  const messages = conv.window ? conv.window.messages : conv.messages;
  const hasOlder = conv.window ? conv.window.hasOlder : conv.hasOlder;
  /** Opened for the first time: only what its row in the list showed is here, and the lines before it are on their way. */
  const firstRead = conv.tail && !detached;
  const firstId = messages[0]?.id ?? null;
  const topSeq = messages[0]?.seq ?? null;
  const narrowed = filterKey(filter);
  const showHits = searching && (q !== "" || narrowed !== "");
  const wasShowingHits = useRef(false);
  // (Here, while the list is drawn as it was. At its newest message there is no place to keep: it stays there. Under the results nothing is drawn:
  // the place is the one it had as they came, kept until they go.)
  if (!wasShowingHits.current && (showHits || anchor.current.firstId !== firstId)) {
    anchor.current = { firstId, place: listRef.current && (detached || !atBottom.current) ? placeIn(listRef.current) : null };
  }
  const last = messages[messages.length - 1] ?? null;
  /** The chat's own last message, also while a detached window is shown: what I send is there. */
  const newest = conv.messages[conv.messages.length - 1] ?? null;
  const newestSeq = newestSeqOf(conv.messages);
  // Loading history or returning from search must never start a rating animation.
  const previous = useRef({ id: conv.id, seq: conv.lastSeq });
  const freshAfter = previous.current.id === conv.id && !detached ? previous.current.seq : Infinity;
  // A local send was already drawn under its transaction key before the service assigned its sequence.
  const fresh = (msg) => msg.seq === null || (msg.seq > freshAfter && !(msg.from === ME && previous.current.sending));
  useLayoutEffect(() => {
    previous.current = { id: conv.id, seq: conv.lastSeq, sending: last?.seq === null };
  }, [conv.id, conv.lastSeq, last?.seq]);
  const search = useMessageSearch(
    query,
    (term, before, signal) =>
      actions.searchConversation(conv.id, { q: term || undefined, kind: filter.kind ?? undefined, from: (filter.from === ME ? state.account?.id : filter.from) ?? undefined, before, signal }),
    { scope: conv.id, shown: shown && searching, filter: narrowed },
  );
  const found = useFound(conv, search, filter.kind);
  const jumpTo = useJumpTo();
  const focus = state.nav.focus;
  // Where the unread begins (docs/design/2026-12-24-chat-list.md): taken once as the chat comes on screen with its lines (nothing new can be
  // seen before they are here: `firstRead`), before it is marked read, and then still until it is left. `reached`: the first new line has been
  // in sight, so the button that goes up to it is gone.
  const open = shown && !firstRead;
  const [news, setNews] = useState(() => (open ? newsOf(conv) : null));
  const [reached, setReached] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  const coming = useRef(true);
  if (open !== wasOpen) {
    setWasOpen(open);
    setNews(open ? newsOf(conv) : null);
    if (open) {
      coming.current = true;
      setReached(false);
    }
  }
  /** The first new line of `news`, kept once it is known (it may be taken back later: the place stays). */
  const firstNew = useRef({ of: null, seq: null });
  if (firstNew.current.of !== news) firstNew.current = { of: news, seq: null };
  if (news) firstNew.current.seq ??= actions.firstUnread(conv.id, news.after);
  /** The list's last known scroll position, kept by `onScroll`: a list hidden by the results reports 0, so it is never read then. */
  const lastTop = useRef(0);

  /** What others wrote below while I read further up; not at the newest message, which the list follows. */
  const below = detached || showHits || atBottom.current ? null : actions.unreadBelow(conv.id, seen.current);
  /** Read more than a screen above the newest message (`lookFar`): the way back to it is shown with nothing new there too, until it is reached. */
  const [far, setFar] = useState(false);
  const down = below ?? (far && !detached && !showHits && !atBottom.current ? { count: null, call: null } : null);

  // An Agent's conversation: its reply being written (a bubble at the end) or its failed reply (a status line at the
  // end), as the view model says; neither under a detached window, which does not reach the end.
  const agentChat = conv.type === "agent";
  const subtitle = convSubtitle(state, conv);
  const counts = groupCounts(state, conv);
  const agent = agentChat ? state.agents[conv.agentId] ?? null : null;
  const remote = useDesk(!showHits && agent?.external?.product === "deepseek_harness" ? conv.id : null, listRef, conv.messages);
  const run = agentChat && !detached ? conv.run : null;
  // An external Agent's reply shows as being written only once its run is running (§2.5, `runActive`); its owner reads where it is meanwhile.
  const replying = isReplying(run, Boolean(agent?.external));
  // Only the dedicated chat has a place. While the Agent tidies, the working line sits right above the reply being
  // written — where the person is looking — and goes with a fade when tidying ends (owner, 2026-12-14). The settled
  // line is at the actual place in the history, drawn quietly; it comes back beside its message when an older page arrives.
  const [divider, setDivider] = useState(null);
  const tidying = agentChat && replying && run?.tidyingAt;
  const [head, setHead] = useState(null);
  useRoomForGroupName(head, convTitle(state, conv), conv.avatar);
  const gistAt = agentChat ? conv.gistAt : null;
  // The service names the place by the owner's message a reply answered, and that reply is tidied with it. Draw the
  // line where the next exchange begins — after the Agent's lines that follow that message — so it never falls
  // between a question and its answer.
  const gistAfterId = useMemo(() => {
    if (!gistAt) return null;
    let last = null;
    for (const m of messages) {
      if (m.seq === null || m.seq === undefined) continue;
      if (m.seq > gistAt && m.from === ME) break;
      last = m;
    }
    return last && last.seq >= gistAt ? last.id : null;
  }, [messages, gistAt]);
  useGistFold(divider?.parentElement, divider, tidying ? "working" : "done");
  const externalLine = externalRunLine(agent, run);
  // The header's Agent (mine, or the one I talk to in a social conversation) carries its mark when it is external (§3.5).
  const headAgentId = agentChat ? conv.agentId : isSocialConv(conv) && !isObserved(conv) ? socialEnds(state, conv).agentId : null;
  const headMark = headAgentId ? state.agents[headAgentId]?.external?.mark ?? null : null;
  // A social conversation I watch (my Agent and the other end): each external end's mark, by name (fix round 1, finding 1).
  const watchedMarks = isObserved(conv)
    ? Object.values(socialEnds(state, conv)).flatMap((id) => {
        const mark = id ? state.agents[id]?.external?.mark : null;
        return mark ? [{ id, text: `${nameOf(state, id)} · ${mark}` }] : [];
      })
    : [];
  // (A deleted Agent's: there is nothing to see to any more, and its chat says why.)
  const failedRun = run?.status === "failed" && !agent?.deleted ? run : null;
  // Its greeting being written while nothing is in the conversation yet (`greetingLine`).
  const greeting = agentChat && !detached && replying && run.greets === true && messages.length === 0 && !hasOlder;
  const paused = !block && agentPaused(state, conv);
  // A reply whose stored message came while its bubble still had some of what it had received to reveal: the bubble
  // stays and finishes (within REVEAL_FINISH_MS: StreamBubble `finishing`), and the stored message waits meanwhile —
  // never both. Decided while rendering, so the bubble is never taken down for a moment. Only when the stored reply has
  // all the bubble would show (`finishable`: not cut, stopped — all of it was shown at the press — or changed); nor
  // with nothing left to reveal (reduced motion, a hidden tab: everything is shown). Otherwise the stored message
  // replaces the bubble at once. It ends when the bubble is done (in the same commit the stored message takes its
  // place), when anything comes after the reply, when the conversation changes or a new reply starts, and at the latest
  // FINISH_GIVE_UP_MS later.
  const shownStream = useRef(null);
  const revealedAll = useRef({ runId: null, done: true });
  const [finish, setFinish] = useState(null);
  if (agentChat && !replying && finish === null && shownStream.current) {
    const seen = shownStream.current;
    const reply = newestFrom(conv.messages, conv.agentId);
    const held = revealedAll.current;
    const posted = !detached && seen.convId === conv.id && conv.run?.id === seen.runId && conv.run.posted;
    if (posted && reply && last?.id === reply.id && held.runId === seen.runId && !held.done && finishable(reply, seen.stream)) {
      setFinish({ convId: conv.id, runId: seen.runId, stream: { ...seen.stream, text: seen.stream.text.trimEnd() }, run: conv.run, messageId: reply.id });
    }
  }
  const finishing = finish && finish.convId === conv.id && !replying && !detached && last?.id === finish.messageId ? finish : null;
  /** The reply whose bubble was shown at the last commit: `{ convId, runId }`, or null. */
  const bubbleShown = useRef(null);
  const showing = finishing ? finishing.runId : replying ? run.id : null;
  // What the reader chose for the web pages of this conversation's replies lasts for this visit (WebSources.jsx).
  useEffect(() => () => forgetSourcesChoices(conv.id), [conv.id]);
  // The bubble gives way in this render: `heir` is the stored reply that takes its place. Its text goes on from what the bubble showed
  // (MarkdownView), and where the reader had the bubble's thinking open it starts with its own open (MessageItem `thinkingOpen`), so
  // nothing moves under the reader. Known only in this one render — the stored reply shown again later (the conversation left and
  // opened again, a reload) is like any.
  const gone = bubbleShown.current;
  const handedOver = agentChat && gone && gone.convId === conv.id && !detached && gone.runId !== showing;
  const heir = handedOver ? newestFrom(conv.messages, conv.agentId)?.id ?? null : null;
  const openThinkingOf = handedOver && thinkingLeftOpen(gone.runId) ? heir : null;
  // The same moment, for a picture: the stored reply carries the picture whose waiting box the reader watched in the bubble, and it
  // develops in that box's loader (MessageItem `pictureArrives`: the drawing's key, the bubble's run id, read when it is first shown) —
  // any other picture is simply there. `arrivals`: message id → the key of the drawing it takes over.
  const arrivals = new Map();
  const arrivalOf = handedOver ? arrivingPicture(gone.runId, newestFrom(conv.messages, conv.agentId)) : null;
  if (arrivalOf !== null) arrivals.set(arrivalOf, gone.runId);
  // A picture drawn again (重新生成: its bubble showed no box — the failed card above waited): it develops in a loader of its own.
  const redrawn = handedOver && gone.redraws !== null ? newestFrom(conv.messages, conv.agentId) : null;
  if (redrawn?.picture && redrawn.seq > (gone.since ?? 0)) arrivals.set(redrawn.id, `message:${redrawn.id}`);
  useLayoutEffect(() => {
    shownStream.current = replying && conv.stream ? { convId: conv.id, runId: run.id, stream: conv.stream } : null;
    // A bubble that gave way here (to its stored message, its end, a newer reply) is not made again: what it had shown
    // is forgotten. Not when the conversation was left or a detached window hides it: made again, it goes on from there.
    const was = bubbleShown.current;
    if (was && was.convId === conv.id && !detached && was.runId !== showing) forgetRevealed(was.runId);
    const shownRun = finishing ? finishing.run : run;
    bubbleShown.current = showing ? { convId: conv.id, runId: showing, redraws: shownRun?.redraws ?? null, since: shownRun?.since ?? null } : null;
    if (finish && !finishing) setFinish(null);
  });
  useEffect(() => {
    if (!finish) return undefined;
    const timer = setTimeout(() => setFinish(null), FINISH_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [finish]);
  // My whispers (悄悄话) among the messages, each after the message it follows, and the reply's bubble: at the end while it is
  // written, in its stored message's place while it finishes — so a whisper after that message is below it, and stays (`placeWhispers`).
  const whispers = whispersBeside(conv.whispers ?? [], failedRun);
  const rows = placeWhispers(messages, whispers, { complete: !hasOlder, toEnd: !detached, bubble: finishing ? finishing.messageId : replying ? true : null });
  // The time, as a centred line of its own (the owner's choice, 2026-12-16: version B, as WeChat), before the first message shown and
  // before one after a pause (ui/timeLines.js) — no longer over each message. A line belongs to its message (its key), so loading older
  // messages above can take the first one's away without moving what is read (the list keeps that message where it was: `anchor`).
  // Only a message that draws a row counts (a pause is measured between what is seen): a hidden notice, a memory chip its owner put away,
  // a card that shows nothing in its state count for nothing — by the rules the rows themselves draw by (Messages.jsx `drawsRow`).
  const drawn = (m) => drawsRow(state, conv, m);
  /** Message `seq` among those shown, or, when it draws nothing itself, the first drawn after it, else the last before it; null when it is not among them. */
  const drawnFrom = (seq) => {
    const at = messages.findIndex((m) => m.seq === seq);
    return at < 0 ? null : messages.slice(at).find(drawn) ?? messages.slice(0, at).findLast(drawn) ?? null;
  };
  const newLine = firstNew.current.seq === null ? null : drawnFrom(firstNew.current.seq)?.seq ?? null;
  const timeLines = useMemo(() => timeLinesFor(messages, { drawn: (m) => drawsRow(state, conv, m) }), [messages, state, conv]);
  // A group: each Agent's reply being written, my Agent's status line, someone else's 暂时无法回复 — at the end of the
  // list (not under a detached window); and 让 Agent 停下 above the composer while its Agents talk to each other.
  // (A social conversation reads like a group where its Agent's replies are concerned: a row per Agent, and its state only.)
  const runsHeld = group || isSocialConv(conv);
  const groupRows = runsHeld && !detached ? conv.agentRuns ?? [] : [];
  // A reply still being written at the end (my Agent's bubble, a group's rows) has the line its message will take, drawn now: when the
  // message comes in its place, nothing moves. (One being finished in its stored message's place has that message's own.)
  const tailLine = (replying && !finishing) || groupRows.some((row) => row.kind === "replying") ? tailTimeLine(messages, { drawn }) : null;
  /** A time line (read by a screen reader with each message instead: Messages.jsx's hidden line says who and when). */
  const timeLine = (key, label) =>
    label ? (
      <li key={key} className="msg-time" aria-hidden="true">
        {label}
      </li>
    ) : null;
  // The pictures being drawn again (重新生成), by Agent and owner message: the latest failed card of each waits meanwhile — mine, by the
  // run that redraws it (in my Agent's conversation, or my Agent's row in a group).
  const redrawing = new Set();
  if (agentChat && replying && run.redraws) redrawing.add(`${conv.agentId}:${run.redraws}`);
  for (const r of groupRows) if (r.kind === "replying" && r.mine && r.run?.redraws) redrawing.add(`${r.agentId}:${r.run.redraws}`);
  // The group rows of replies that draw (`reply`), as shown at the last commit: `{ convId, rows: [{ agentId, key }] }`, or null. One
  // that gives way in this render (its reply is held) hands its picture over as the bubble does (`arrivals`): a picture whose box
  // the reader watched develops in it — for every member, as every member saw the box.
  const drawingShown = useRef(null);
  const drawingRows = groupRows.filter((r) => r.kind === "replying" && r.reply).map((r) => ({ agentId: r.agentId, key: r.reply.key }));
  const drew = drawingShown.current;
  if (drew && drew.convId === conv.id && !detached) {
    for (const r of drew.rows.filter((row) => !drawingRows.some((d) => d.key === row.key))) {
      const id = arrivingPicture(r.key, newestFrom(conv.messages, r.agentId));
      if (id !== null) arrivals.set(id, r.key);
    }
  }
  useLayoutEffect(() => {
    drawingShown.current = { convId: conv.id, rows: drawingRows };
  });
  const hasAgents = runsHeld && (isSocialConv(conv) || conv.members.some((id) => isAgent(state, id)));
  const live = state.connection === "live";
  /** What stands under each message of mine that is not sent (it grows when one fails: why, and its buttons). */
  const unsent = messages.filter((m) => m.seq === null).map((m) => `${m.id}:${m.status}:${m.waits ?? false}:${m.unsure ?? false}:${m.reviseReady ?? true}`).join(",");
  /** What changes at the end of the list besides messages: the bubble growing, the status lines coming or going. */
  const tail = `${replying ? `${run.id}:${conv.stream?.text.length ?? 0}:${conv.stream?.reasoning.length ?? 0}:${run.activity ?? ""}` : ""}|${finishing ? `finishing:${finishing.runId}` : ""}|${failedRun?.id ?? ""}|${groupRows
    .map((r) => `${r.agentId}:${r.kind}:${r.run?.id ?? ""}:${r.activity ?? ""}${r.line ? `:${r.line}` : ""}`)
    .join(",")}|${whispers.map((w) => `${w.id}:${w.status}`).join(",")}${externalLine ? `|${externalLine}` : ""}|${unsent}`;
  // On reconnect this also covers an open chat too old for the batch.
  useEffect(() => {
    if ((agentChat || hasAgents) && live) actions.loadChatRuns(conv.id);
  }, [conv.id, agentChat, hasAgents, live, actions]);
  // Files picked, pasted or dropped are staged the same way, as chips above the box until 发送 (design 2026-12-01 §5;
  // nothing is staged where sending is held), and the composer's live region says how many were added. A staged image
  // waiting for an Agent whose model cannot see images gets one line under the composer, for as long as it is staged.
  const stageFiles = useStageFiles(conv, filesHeld);
  const [stagedSaid, setStagedSaid] = useState(null);
  const stageAndSay = useCallback(
    (list) => {
      const res = stageFiles(list);
      if (res?.ok && res.added > 0) setStagedSaid((was) => ({ n: (was?.n ?? 0) + 1, text: `已添加 ${res.added} 个附件` }));
      return res;
    },
    [stageFiles],
  );
  // 回复 on a message: the quote is staged with this conversation's chips (it stays across a switch: design §5).
  const quote = useCallback((msg) => actions.setQuote(conv.id, msg?.seq ?? null), [actions, conv.id]);
  const imagePending = agentChat && (state.staged?.[conv.id]?.items ?? []).some((item) => item.mime?.startsWith("image/"));
  const imageHint = imagePending && seesImages(state, agent?.model) === false ? IMAGE_HINT : null;
  const providerNeeded = imagePending && agent?.model?.source === "provider" && !state.providers[agent.model.providerId] ? agent.model.providerId : null;
  // (A provider's model is looked up in my providers, read once when they are not held here.)
  useEffect(() => {
    if (providerNeeded) actions.loadProviders();
  }, [providerNeeded, actions]);
  // The Agent's reply is announced once, when its stored message arrives (never piece by piece while it streams).
  const newestReply = agentChat ? newestFrom(conv.messages, conv.agentId) : null;
  // The newest Agent texts: rendered first where the browser cannot tell which texts are near the visible part.
  const agentsHere = state.agents;
  const newestAgentTexts = useMemo(
    () => new Set(messages.filter((m) => m.kind === "text" && (Boolean(agentsHere[m.from]) || m.agentText)).slice(-NEWEST_NEAR).map((m) => m.id)),
    [messages, agentsHere],
  );
  const [announcement, setAnnouncement] = useState("");
  const announced = useRef({ convId: null, seq: 0 });

  // (The chat's panel lying over it ends it as well; a search is there again after the panel.)
  const selecting = useSelecting(conv, shown && !covered, listRef);
  useBackEntry(searching && shown, leaveSearch);
  /** 多选 or the search, never both (each is what Back ends first): begun, it puts the search aside, and 搜索本会话 is not there while it is on. */
  const pickSeveral = (msg) => {
    setSearching(false);
    selecting.start(msg);
  };

  // Left on a phone (its list is shown again): a search put aside is over.
  useEffect(() => {
    if (!shown && !searching) closeSearch();
  }, [shown]);
  // Opened for what the list's search found here: with those words already looked for (nav.find, asked for once); without words, for its messages.
  const find = state.nav.find;
  useEffect(() => {
    if (find?.convId !== conv.id) return;
    closeSearch();
    if (find.q !== "") selecting.end();
    setSearching(find.q !== "");
    setQuery(find.q);
    dispatch({ type: "nav", patch: { find: null } });
  }, [find, conv.id, dispatch]);

  // (A message of mine nobody knows the fate of is asked about by the data layer itself, whichever page is open: data/unsure.js.)

  useEffect(() => {
    const seq = newestReply?.seq ?? 0;
    if (announced.current.convId !== conv.id) {
      // (From the newest line held: a reply before it may come only now, with the older lines, and is not new.)
      announced.current = { convId: conv.id, seq: Math.max(seq, newestSeq) };
      setAnnouncement("");
    } else if (seq > announced.current.seq) {
      announced.current.seq = seq;
      // An errand's report is read as what it is, a 转述 (relayed), never as the Agent's own words (fix round 1, finding 9).
      const name = nameOf(state, conv.agentId);
      // (A reply whose picture did not come says so first: its failed card is announced with it, once.)
      const failed = newestReply.pictureFailed ? `${PICTURE_FAILED_LINE}。` : "";
      setAnnouncement(newestReply.report ? `${name} 转述：${newestReply.text}` : `${name}：${failed}${drawnTextOf(state, newestReply)}`);
    }
  }, [conv.id, newestReply?.seq]);

  // A chat opens at its newest message.
  useLayoutEffect(() => {
    atBottom.current = true;
    readFailed.current = null;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [conv.id]);

  // After the list changed: a list that was at the newest message stays there, and so does one where I just sent something. Scrolled up: no
  // jump, and an older page keeps what was on screen where it was. (The end of
  // the list also changes while an Agent's reply streams in, or its status line comes or goes, or a message changes where it stands — an
  // errand's card written out with its buttons: the same rule.) While there is a query the results cover the list, and it cannot be scrolled: it is
  // put where it belongs, by the same rule, as they go away.
  useLayoutEffect(() => {
    const list = listRef.current;
    const returning = wasShowingHits.current && !showHits;
    wasShowingHits.current = showHits;
    if (!list) return;
    const mineNew = newest !== null && newest.id !== lastSeen.current && newest.from === ME && newest.seq === null;
    lastSeen.current = newest?.id ?? null;
    if (showHits) {
      if (mineNew && !detached) atBottom.current = true;
      return;
    }
    if (returning) list.scrollTop = lastTop.current;
    // (A detached window is read from where the hit is: it never follows to its end.)
    const toEnd = !detached && (atBottom.current || mineNew);
    // (Under the results the reader may have gone to the newest message; what I sent from an old place took me from there: no place to keep.)
    const place = toEnd ? null : anchor.current.place;
    anchor.current = { firstId, place: null };
    if (place) {
      const node = [...list.children].find((li) => li.dataset.msg === place.id);
      if (node) list.scrollTop += topWithin(node, list) - place.top;
      return;
    }
    if (toEnd) {
      list.scrollTop = list.scrollHeight;
      lastTop.current = list.scrollTop;
      atBottom.current = true;
    }
  }, [conv.id, firstId, newest?.id, messages, detached, tail, showHits]);

  // An Agent's text shown rich once its tree has come (or plain again), and a reply being revealed at every frame,
  // change its height: a list that was at the newest message stays there — one read of its height, then the scroll (its
  // position read back after it costs no layout). Scrolled up: the browser keeps what is on screen in place, and only how far
  // away the end has gone is looked at.
  // What the reader opened, or folded again (`from` the element it begins with, `to` the one it ends with: useGrowOnOpen), is another thing, at
  // the end or scrolled up: it stays where it is, and what it scrolls in goes down only as far as brings its end into sight, never so far that
  // its top leaves (`showEnd`). That is the nearest that scrolls: what a whisper found has a scroller of its own on a phone; the list then does
  // the same for that one. It is read from there now: what comes at the end of the chat meanwhile leaves the list alone, unless it still
  // stands at that end.
  const keepNewestInView = (from = null, to = from) => {
    const list = listRef.current;
    if (!list || showHits) return;
    if (from) {
      let [first, end] = [from, to];
      for (let box = from.parentElement; box && box !== list; box = box.parentElement) {
        if (box.scrollHeight <= box.clientHeight || !/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
        showEnd(box, first, end);
        first = end = box;
      }
      showEnd(list, first, end);
      const followed = atBottom.current;
      // (Whoever scrolled away from the end is brought back to following by nothing they open or fold, but by the very end itself.)
      const near = followed || pushedOut.current;
      readFromHere(near ? BOTTOM_SLACK_PX : 1);
      pushedOut.current = near && !atBottom.current;
      noteGeometry(listGeometry(list));
      sight();
      // (Folded again, the chat's end came back: what came there meanwhile is in sight.)
      if (atBottom.current && !followed) setAttention((n) => n + 1);
      return;
    }
    if (detached || !atBottom.current) return lookFar();
    list.scrollTop = list.scrollHeight;
    lastTop.current = list.scrollTop;
  };
  /**
   * The list is read from where it stands, from now on and not from its next scroll event on (it may change before that): within `reach` of its
   * end it follows the newest message, else it stays.
   */
  const readFromHere = (reach = BOTTOM_SLACK_PX) => {
    const list = listRef.current;
    lastTop.current = list.scrollTop;
    atBottom.current = !detached && list.scrollHeight - list.scrollTop - list.clientHeight <= reach;
  };
  /** Something the reader opened pushed the end out of reach: they have not scrolled away from it, and folding that again follows it again. */
  const pushedOut = useRef(false);

  // Whatever changes the list's own height — the keyboard (the chat's height taken and given back), the header's title growing to a second line after
  // the chat is open (a rename, a late load), the search bar — keeps a list that was at the newest message there, its last message right above the
  // composer in the same frame; a list scrolled up keeps its first rows where they were (ui/listFollow.js: a grown list at its end is moved by a real
  // change of position, which iPhone Safari's scroller is sent — the end written again was not).
  const listGeom = useRef(null);
  /**
   * Keeps the list's geometry to compare the next one with. A hidden list (no box) is no reading. Nor is a detached window's: its end is not the
   * chat's, and as the window joins the newest messages the notice over it goes, the list grows, and whoever had read to that end stays there.
   */
  const noteGeometry = (geometry) => {
    if (geometry.client > 0) listGeom.current = detached ? null : geometry;
  };
  const followResize = () => {
    const list = listRef.current;
    if (!list) return;
    const was = listGeom.current;
    const now = listGeometry(list);
    noteGeometry(now);
    if (detached || showHits) return;
    const to = afterListResize(was, now, atBottom.current);
    if (!to) return lookFar();
    if (to.nudge) list.scrollTop = to.top - 1;
    list.scrollTop = to.top;
    lastTop.current = list.scrollTop;
    if (to.end) {
      atBottom.current = true;
      sight();
    }
    noteGeometry({ ...now, top: list.scrollTop });
  };
  const followRef = useRef(followResize);
  followRef.current = followResize;
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return undefined;
    listGeom.current = list.clientHeight > 0 ? listGeometry(list) : null;
    const watcher = new ResizeObserver(() => followRef.current());
    watcher.observe(list);
    return () => watcher.disconnect();
  }, [conv.id]);

  // The first new line in sight as the chat opens: everything new is, and nothing is added (no line, no button). Come into sight later: the
  // button has done its work.
  function lookForNews() {
    const list = listRef.current;
    if (!news || !onScreen(list)) return;
    const opening = coming.current;
    coming.current = false;
    if (newLine === null) {
      // (Everything is here, and none of it is new: the number was behind.)
      if (!detached && !conv.hasOlder) setNews(null);
      return;
    }
    const node = [...list.children].find((li) => li.dataset.msg === `m${newLine}`);
    if (!node || topWithin(node, list) < 0) return;
    if (opening && !detached) setNews(null);
    else setReached(true);
  }
  useLayoutEffect(() => {
    const list = listRef.current;
    // (A phone's chat behind the list was not laid out when these came: it opens at its newest message too.)
    if (coming.current && news && atBottom.current && !detached && onScreen(list)) list.scrollTop = list.scrollHeight;
    if (!reached) lookForNews();
  }, [news, reached, newLine, messages, detached, showHits, shown]);
  /** What is on the screen now has been in sight (at the newest message: all there is), and is no longer `below`. */
  function sight() {
    const list = listRef.current;
    if (detached || showHits || newestSeq <= seen.current || !onScreen(list)) return;
    let to = newestSeq;
    if (!atBottom.current) {
      const lowest = [...list.children].findLast((li) => li.dataset.msg && topWithin(li, list) < list.clientHeight);
      // (With those after it that draw nothing: there is no more of them to see.)
      const at = messages.findIndex((m) => m.id === lowest?.dataset.msg);
      const next = messages.findIndex((m, i) => i > at && drawn(m));
      to = newestSeqOf(next < 0 ? messages : messages.slice(0, next));
    }
    if (to <= seen.current) return;
    seen.current = to;
    if (below) setAttention((n) => n + 1);
  }
  /** (At the newest message nothing is measured, nor once it is far: that lasts until the end is reached.) */
  function lookFar() {
    const list = listRef.current;
    if (detached || showHits || (far && !atBottom.current) || !onScreen(list)) return;
    const away = !atBottom.current && list.scrollHeight - list.scrollTop - list.clientHeight > list.clientHeight;
    setFar((was) => away || (was && !atBottom.current));
  }
  useLayoutEffect(() => {
    sight();
    lookFar();
  }, [messages, detached, showHits, shown]);
  const toBelow = () => {
    if (down.call !== null) return jumpTo(conv.id, down.call);
    const list = listRef.current;
    list.scrollTop = list.scrollHeight;
    return backToNewest();
  };
  const toFirstNew = async () => {
    const there = await (firstNew.current.seq === null ? jumpTo(conv.id, news.after, null, { firstUnread: true }) : jumpTo(conv.id, firstNew.current.seq));
    if (there) setReached(true);
  };

  // A jump (nav.focus) scrolls to the message once it is shown, and highlights it for a moment. A jump to one file of an
  // album (`attachmentId`, a reply's file citation: design 2026-12-01 §7.1) opens it there: a picture in the viewer, another
  // file's card scrolled into view and marked for the same moment. A file no longer in the message is the message, as before.
  const citedCard = useRef(null);
  useLayoutEffect(() => {
    if (!focus || focus.convId !== conv.id) return;
    // (The chat's own results would lie over the message: they are put aside, and the jump is made once the messages are back.)
    if (showHits) {
      setSearching(false);
      return;
    }
    const seq = drawnFrom(focus.seq)?.seq;
    const node = [...(listRef.current?.children ?? [])].find((li) => li.dataset.msg === `m${seq}`);
    if (!node) return;
    dispatch({ type: "nav", patch: { focus: null } });
    // (A card an earlier jump marked is not this jump's: its mark goes first, whatever this jump opens.)
    citedCard.current?.removeAttribute("data-cited");
    citedCard.current = null;
    const land = (at) => {
      const list = listRef.current;
      at.scrollIntoView({ block: "center" });
      // One with no room for its beginning then (a long reply on a phone) is shown from there, under the lines that stand over it: its time, 「以下是新消息」.
      let head = at;
      while (at === node && head.previousElementSibling?.matches(".msg-time, .msg-divider:not([data-msg])")) head = head.previousElementSibling;
      if (topWithin(head, list) < 0) head.scrollIntoView({ block: "start" });
      // (A message that changes meanwhile — they come at any moment — must not take it back to its end.)
      readFromHere();
    };
    land(node);
    setFlash(seq);
    // (The chat was opened a moment ago for just this: its newest messages were passed, not seen.)
    if (focus.opened) seen.current = 0;
    sight();
    const msg = focus.attachmentId ? messages.find((m) => m.seq === focus.seq && m.kind === "album") : null;
    const item = msg?.attachments.find((a) => a.id === focus.attachmentId) ?? null;
    if (!item) return;
    if (item.inline && item.url) {
      openViewerEntry(`${msg.id}:${item.index}`);
      return;
    }
    // (The album's other files are its cards, in its order: AlbumBody, pages/Messages.jsx.)
    const card = node.querySelectorAll(".album-files > li:not([data-removed])")[msg.attachments.filter((a) => !a.inline).indexOf(item)];
    if (!card) return;
    card.setAttribute("data-cited", "");
    citedCard.current = card;
    land(card);
  }, [focus, conv.id, messages, showHits, dispatch]);

  useEffect(() => {
    if (flash === null) return undefined;
    const timer = window.setTimeout(() => {
      setFlash(null);
      citedCard.current?.removeAttribute("data-cited");
      citedCard.current = null;
    }, FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [flash]);

  /**
   * The answer to a page asked for above or below (`side`: `older`, `newer`) `of`. One that came for what is shown no longer (a window
   * opened or closed meanwhile) is no failure. → whether it failed.
   */
  function pageFailed(side, of, res) {
    side.current.busy.delete(of);
    const stale = res.error?.code === "stale";
    if (stale) setDropped((n) => n + 1);
    if (res.ok || stale) side.current.failedAt.delete(of);
    else side.current.failedAt.set(of, Date.now());
    return !res.ok && !stale;
  }

  /**
   * Loads the page before the oldest held message. `byScroll`: the person scrolled to the top — after a failure
   * that asks again once OLDER_RETRY_MS has passed. Otherwise (a history too short to scroll) a failure stops the
   * automatic path for this list until the person scrolls or opens the chat again, so nothing repeats on
   * its own while the service is unreachable (but for a chat's first page: `missed`). `again`: that one, asked for once more by itself; what
   * was said of the failure is not said twice.
   */
  function loadOlder({ byScroll, again = false }) {
    const list = listRef.current;
    const { busy, failedAt } = older.current;
    if (!list || showHits || !hasOlder || busy.has(topSeq)) return;
    if (failedAt.has(topSeq) && !again && (!byScroll || Date.now() - failedAt.get(topSeq) < OLDER_RETRY_MS)) return;
    busy.add(topSeq);
    actions.loadOlder(conv.id).then((res) => {
      const failed = pageFailed(older, topSeq, res);
      if (res.ok && listNo === 0) setMissed(0);
      else if (failed && ![401, 404].includes(res.error?.status)) setMissed((n) => n + 1);
      if (failed && !hushed(res.error) && !again) dispatch({ type: "toast", text: "更早的消息加载失败，请稍后再试" });
    });
  }

  // History shorter than the list's height cannot be scrolled, and that of a chat opened for the first time is not here yet: ask for older
  // messages straight away (once per page; not again on its own after a failure, see loadOlder).
  useEffect(() => {
    const list = listRef.current;
    if (list && hasOlder && list.clientHeight > 0 && (firstRead || list.scrollHeight <= list.clientHeight)) loadOlder({ byScroll: false });
  }, [conv.id, listNo, hasOlder, messages.length, showHits, firstRead, shown, dropped]);

  // Without that first page a chat is one line nobody can scroll: while there is a connection it is asked for until it comes, each time after
  // a longer wait (a short one again once the connection is back) — but not where the service says that there is no such chat for me.
  useEffect(() => {
    setMissed((n) => Math.min(n, 1));
  }, [shown, live]);
  useEffect(() => {
    if (!firstRead || missed === 0 || !shown || !live || showHits) return undefined;
    const timer = setTimeout(() => loadOlder({ byScroll: false, again: true }), Math.min(FIRST_AGAIN_MS * 2 ** (missed - 1), FIRST_AGAIN_MAX_MS));
    return () => clearTimeout(timer);
  }, [firstRead, missed, shown, live, showHits]);

  /**
   * Loads the messages after a detached window's newest one (the window joins the newest ones when it reaches them).
   * `byScroll`: the person scrolled to the end — after a failure that asks again once OLDER_RETRY_MS has passed.
   */
  function loadNewer({ byScroll }) {
    const { busy, failedAt } = newer.current;
    if (!detached || showHits || busy.has(listNo)) return;
    if (byScroll && Date.now() - (failedAt.get(listNo) ?? 0) < OLDER_RETRY_MS) return;
    busy.add(listNo);
    actions.loadNewer(conv.id).then((res) => {
      if (pageFailed(newer, listNo, res) && !hushed(res.error)) dispatch({ type: "toast", text: "更新的消息加载失败，请稍后再试" });
    });
  }

  function backToNewest() {
    atBottom.current = true;
    actions.closeWindow(conv.id);
    setAttention((n) => n + 1);
  }

  function pickHit(hit) {
    setSearching(false);
    jumpTo(conv.id, hit.seq);
  }

  /**
   * The list scrolled. Following the newest messages stops only when the person scrolls up (its position went up and is
   * not the very end: the browser moving it up to a shorter list's end is not the person), and starts again when they
   * come back within BOTTOM_SLACK_PX of the end; content that grew under it changes neither, nor does the list where it was
   * put for something opened in it. The scroll of the list's own follow (where it was put, still following) is not measured.
   */
  function onScroll() {
    const list = listRef.current;
    const top = list.scrollTop;
    const moved = top !== lastTop.current;
    const own = atBottom.current && !detached && !moved;
    let bottom = own;
    if (!own) {
      const gap = list.scrollHeight - top - list.clientHeight;
      bottom = gap <= BOTTOM_SLACK_PX;
      const up = top < lastTop.current && gap > 1;
      const back = moved && bottom && !up;
      if (back && !atBottom.current) {
        readFailed.current = null;
        setAttention((n) => n + 1);
      }
      if (moved) pushedOut.current = false;
      // (A detached window never counts as "at the newest message": when it joins them the view must stay where it is.)
      if (detached || up) atBottom.current = false;
      else if (back) atBottom.current = true;
    }
    lastTop.current = top;
    // Where it is before its box changes (`followResize`) — read only where the heights were read anyway: the list's own follow (still following) needs
    // no reading, and its box did not change with it.
    if (!own) noteGeometry(listGeometry(list));
    if (!own && !reached) lookForNews();
    if (!own) sight();
    lookFar();
    if (top <= TOP_SLACK_PX) loadOlder({ byScroll: true });
    if (bottom) loadNewer({ byScroll: true });
  }

  useEffect(() => {
    const look = () => {
      readFailed.current = null;
      setAttention((n) => n + 1);
    };
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    const stopWatching = onUncovered(look);
    return () => {
      stopWatching();
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, []);

  // Mark read up to the newest message once the chat has been in view for a moment: the tab is visible, the
  // window focused, nothing open over it (nor the details panel: `covered`), the chat laid out on screen (not behind the phone layout's
  // list pane), the list at the newest message, no search filtering it, and more of it here than its row in the list showed (`firstRead`). A
  // failed attempt is not repeated until something changes (a new message, the person looks again, the chat pane is shown again).
  const pane = state.nav.pane;
  useEffect(() => {
    if (covered || (conv.unread === 0 && !conv.hasNew) || newestSeq === 0 || showHits || detached || firstRead) return undefined;
    const key = `${conv.id}:${newestSeq}`;
    if (readFailed.current === key) return undefined;
    const timer = setTimeout(() => {
      // (A failure re-renders before it is recorded below, so this timer may predate it: check again.)
      if (readFailed.current === key || !inView() || !onScreen(listRef.current) || !atBottom.current) return;
      actions.markRead(conv.id, newestSeq).then((res) => {
        if (!res.ok) readFailed.current = key;
      });
    }, READ_DELAY_MS);
    return () => clearTimeout(timer);
  }, [conv.id, conv.unread, conv.hasNew, newestSeq, showHits, detached, firstRead, covered, attention, pane, actions]);

  // 标为未读 ends once the chat is opened, on all of my devices: in view for that moment, wherever in it I am. Only a mark that was there when
  // the chat came on screen: one made while it is on screen already (on my phone, say, while it stands open here) is not ended by that.
  const openedMarked = useRef(false);
  useEffect(() => {
    openedMarked.current = shown && conv.marked;
  }, [conv.id, shown]);
  useEffect(() => {
    if (!conv.marked) openedMarked.current = false;
    if (!openedMarked.current || covered) return undefined;
    const timer = setTimeout(() => {
      if (!inView()) return;
      // (Not said: it stays marked, and the next look tries again.)
      actions.setUnread(conv.id, false).then(() => (openedMarked.current = false), () => {});
    }, READ_DELAY_MS);
    return () => clearTimeout(timer);
  }, [conv.id, conv.marked, covered, shown, attention, actions]);

  // Files dropped anywhere on the chat are staged like picked ones (`stageAndSay`).
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
  const dropHandlers = {
    onDragOver: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (!filesHeld && !selecting.on) setDropping(true); // a chat that cannot send does not invite the drop (it still answers it with the hold notice)
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false);
    },
    onDrop: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDropping(false);
      if (!selecting.on) stageAndSay(droppedFiles(e.dataTransfer));
    },
  };

  return (
    <section className={`chat${dropping ? " dropping" : ""}`} aria-label={convTitle(state, conv)} {...dropHandlers}>
      <header className="chat-head" ref={setHead}>
        <IconBtn label={selecting.on ? "退出多选" : "返回列表"} className="only-mobile" onClick={selecting.on ? selecting.end : up}><ChevronLeft size={22} /></IconBtn>
        {/* An Agent's avatar with a look (形象) is the button that opens it large; anything else is drawn as it is.
            (On a phone a group's picture steps aside when its name would not fit beside it: `useRoomForGroupName`.) */}
        <LookAvatarButton agentId={lookAgentOf(state, conv)}>
          <ConvAvatar conv={pictureConv(state, conv)} size={56} />
        </LookAvatarButton>
        <div className="chat-title">
          <h2>
            {convTitle(state, conv)}
            {(agentChat || (isSocialConv(conv) && !isObserved(conv))) && (
              <>
                {" "}
                <Tag>Agent</Tag>
                {headMark && (
                  <>
                    {" "}
                    <Tag>{headMark}</Tag>
                  </>
                )}
              </>
            )}
            {watchedMarks.map((m) => (
              <React.Fragment key={m.id}>
                {" "}
                <Tag>{m.text}</Tag>
              </React.Fragment>
            ))}
          </h2>
          {(subtitle || counts || agentChat) && (
            <p>
              {(subtitle || counts) && <span className="chat-sub">{subtitle}{counts && <HeadCounts people={counts.people} agents={counts.agents} />}</span>}
              {agentChat && <AgentModel agentId={conv.agentId} deleted={Boolean(block)} />}
            </p>
          )}
        </div>
        <div className="chat-head-actions">
          {/* (With 会话资料 open beside the chat it is the first thing there, and the head has less room.) */}
          {!oneColumn && !about.open && <NewTopic conv={conv} inHead />}
          {!selecting.on && <IconBtn ref={searchButton} label="搜索本会话" className="boxed" aria-pressed={searching} onClick={() => (searching ? closeSearch() : setSearching(true))}><Search size={22} /></IconBtn>}
          <IconBtn label={about.label} className="boxed" aria-pressed={about.open} onClick={() => (about.open ? up() : dispatch({ type: "nav", patch: about.patch }))}><Menu size={22} /></IconBtn>
        </div>
      </header>
      {/* (Where the list stands beside the chat, the line is under the list's header.) */}
      {oneColumn && <NetLine />}

      <DeskFact desk={remote} name={agent?.name} />
      {(isSocialConv(conv) || watchingGroup) && (
        // Who watches this conversation (design §2): a participant always reads the disclosure, the supervising owner what their words become.
        <p className="social-note" role="note" data-testid="social-note">
          {isObserved(conv) || watchingGroup ? supervisionText(state, conv) : disclosureOf(state, conv)}
        </p>
      )}
      {!searching && <NoticeBar key={`notice:${conv.id}`} conv={conv} />}
      {searching && (
        <div className="chat-search">
          <Search size={16} aria-hidden="true" />
          {/* (Opened with something found there is something to look at: no keyboard comes up over it.) */}
          <input autoFocus={query === "" && !narrowed} enterKeyHint="search" value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} onKeyDown={onBoxKey} placeholder="在本会话中搜索" aria-label="在本会话中搜索" />
          <span className="muted">{showHits && !filter.kind && search.status === "ready" && (found.length > 0 || !search.more) ? `${found.length}${search.more ? "+" : ""} 条结果` : ""}</span>
          <IconBtn label="关闭会话搜索" onClick={leaveSearch}><X size={16}/></IconBtn>
        </div>
      )}
      {searching && <FindPresses conv={conv} filter={filter} onFilter={narrow} onDay={(seq) => pickHit({ seq })} onKeyDown={onSearchKey} />}
      {/* (While P's question card is open in a conversation closed to ordinary messages, nothing says a rule: the chip is simply the way.) */}
      {block && !block.saidThere && (
        <Notice
          tone="pause"
          action={
            lift ? <LiftBlock id={lift} />
            : block.reason === "not_friends" && conv.type === "human" ? <FriendAgain id={conv.peerId} />
            : block.again ? <Btn small onClick={() => dispatch({ type: "nav", patch: { agentCard: block.again } })}>重新添加</Btn>
            : null
          }
        >
          <strong>{block.text}</strong>
        </Notice>
      )}
      {detached && !showHits && (
        <Notice
          tone="info"
          action={
            <div className="notice-actions">
              <Btn small onClick={() => loadNewer({ byScroll: false })}>查看更新的消息</Btn>
              <Btn small variant="primary" onClick={backToNewest}>回到最新消息</Btn>
            </div>
          }
        >
          <strong>正在查看较早的消息</strong>
          {conv.unread > 0 ? `，有 ${conv.unread} 条新消息` : ""}
        </Notice>
      )}
      {showHits && <FoundInChat key={narrowed} kind={filter.kind} found={found} search={search} top={hitsTop} onPick={pickHit} onKeyDown={onSearchKey} />}
      {news && !reached && !detached && !showHits && (
        <NewPill count={news.count} onClick={toFirstNew} />
      )}
      <ImageViewerProvider messages={messages}>
       <GrowContext.Provider value={keepNewestInView}>
        <MarkdownView listRef={listRef} newest={newestAgentTexts} heir={heir} onChange={keepNewestInView}>
          <ol className={`messages${firstRead ? " first-read" : ""}${selecting.on ? " picking" : ""}`} data-testid="message-list" ref={listRef} onScroll={onScroll} style={showHits ? { display: "none" } : undefined}>
            {/* A new Agent greeting its owner (owner, 2026-12-04): one quiet line of the page above the reply being written — never a
                message, never the Agent speaking; gone with the first message, and once the greeting is no longer being written
                (a failed set-up greeting then shows the failed-reply line instead). */}
            {greeting && (
              <li className="msg-system greeting-wait" role="status">
                <span>{greetingLine(convTitle(state, conv))}</span>
              </li>
            )}
            {rows.flatMap(({ msg, whisper, bubble }) =>
              bubble ? [
                // (Its time line first: the working line stays right above the reply being written.)
                finishing ? timeLine(`t:${finishing.messageId}`, timeLines.get(finishing.messageId)) : timeLine("t:tail", tailLine),
                tidying ? <GistDivider key="gist-working" state="working" agentName={agent?.name ?? convTitle(state, conv)} ref={setDivider} /> : null,
                // One key wherever it is in the list: from written to finishing it is the same bubble, never made again.
                <StreamBubble
                  key="stream-bubble"
                  activity={tidying ? "gist" : null}
                  conv={conv}
                  finishing={finishing}
                  onReveal={(runId, done) => {
                    revealedAll.current = { runId, done };
                  }}
                  onFinished={() => setFinish(null)}
                />,
              ] : whisper ? (
                <Whisper key={`w:${whisper.id}`} whisper={whisper} conv={conv} />
              ) : [
                news && msg.seq !== null && msg.seq === newLine && newLine >= firstNew.current.seq ? <li key="first-new" className="msg-divider">以下是新消息</li> : null,
                timeLine(`t:${msg.id}`, timeLines.get(msg.id)),
                <MessageItem key={msg.id} fresh={fresh(msg)} remote={remote} msg={msg} conv={conv} thinkingOpen={msg.id === openThinkingOf} pictureArrives={arrivals.get(msg.id) ?? null} pictureRedrawing={Boolean(msg.pictureFailed) && redrawing.has(`${msg.from}:${msg.pictureFor}`)} flash={flash !== null && msg.seq === flash} onReply={block ? null : quote} onSelect={pickSeveral} pick={selecting.pickOf(msg)} onJump={jumpTo} onOpenMember={setMemberOpen} />,
                gistAfterId !== null && msg.id === gistAfterId ? <GistDivider key={`gist:${gistAt}`} state="done" agentName={agent?.name ?? convTitle(state, conv)} /> : null,
              ],
            )}
            {failedRun && <RunStatusLine key={failedRun.id} conv={conv} run={failedRun} />}
            {/* My external Agent's reply under way (§2.5): handed to its product, or waiting for my computer — the system's line, to me alone. */}
            {externalLine && (
              <li className="msg-system" data-testid="external-run-line">
                <span>{externalLine}</span>
              </li>
            )}
            {/* An Agent conversation with nothing in it yet (its greeting could not be made, or none was): the system's hint,
                never a line as the Agent. Not once the Agent is deleted: nothing can be said to it. */}
            {agentChat && !block && !detached && !hasOlder && messages.length === 0 && !replying && !failedRun && !externalLine && (
              <EmptyAgentHint conv={conv} title={convTitle(state, conv)} />
            )}
            {/* The same for a friend's Agent, until somebody writes (it begins with a notice of its own): whose it is, and that nothing
                needs to be done first. */}
            {isSocialConv(conv) && !isObserved(conv) && !block && !detached && !hasOlder && messages.every((m) => m.kind === "system") && groupRows.length === 0 && (
              <li className="msg-system">
                <span>{visitHint(state, conv)}</span>
              </li>
            )}
            {groupRows.length > 0 && timeLine("t:tail", tailLine)}
            {groupRows.map((row) =>
              row.kind === "replying" ? (
                <React.Fragment key={`${row.agentId}:replying`}>
                  <GroupReplying conv={conv} row={row} />
                  {/* My external Agent's reply under way (§2.5): the owner's line, under its row; an in-site row has none. */}
                  {row.line && (
                    <li className="msg-system" data-testid="external-run-line">
                      <span>{row.line}</span>
                    </li>
                  )}
                </React.Fragment>
              ) : row.kind === "external" ? (
                // Queued while my computer is offline (§8.3): no reply being written, the owner's line alone.
                <li key={`${row.agentId}:external`} className="msg-system" data-testid="external-run-line">
                  <span>{row.line}</span>
                </li>
              ) : row.kind === "status" ? (
                <RunStatusLine key={`${row.agentId}:${row.run.id}`} conv={conv} run={row.run} agentId={row.agentId} />
              ) : (
                <GroupUnavailable key={`${row.agentId}:unavailable`} agentId={row.agentId} />
              ),
            )}
            {/* (What is asked of an Agent on my computer has a line of its own, on the message: Desk.jsx.) */}
            {!detached && !remote && conv.stopped?.map((id) => <ReplyStopped key={`${id}:stopped`} agentId={id} />)}
            <li aria-hidden="true" />
          </ol>
        </MarkdownView>
       </GrowContext.Provider>
      </ImageViewerProvider>
      {down && <NewPill down count={down.count} called={down.call !== null} onClick={toBelow} />}

      {isObserved(conv) && <ErrandBanner key={conv.id} conv={conv} />}
      {watchingGroup && <WatcherBar key={`watcher:${conv.id}`} conv={conv} />}
      {isObserved(conv) && conv.social?.kind === "friends" && <FriendChatBar key={`friends:${conv.id}`} conv={conv} />}
      {paused && <PausedNotice key={`paused:${conv.id}`} agentId={conv.agentId} />}
      {agentChat && !block && !paused && agent && <NoModelNotice agent={agent} />}
      {conv.agentsTalking && <HaltBar key={`halt:${conv.id}`} conv={conv} />}
      {selecting.on && <SelectBar conv={conv} selecting={selecting} />}
      {/* (Unseen, not gone, while messages are ticked: what I typed, the quote and the files wait in it.) */}
      <div className="composer-place" hidden={selecting.on}>
        {block?.reason === "no_access" && state.social?.groups && headAgentId && state.nav.visit?.id === headAgentId
          ? <VisitApproval key={conv.id} id={headAgentId} name={nameOf(state, headAgentId)} inChat />
          : <Composer conv={conv} block={block} stageFiles={stageAndSay} said={stagedSaid} note={imageHint} question={question} answerOnly={answerOnly} />}
      </div>
      {agentChat && (
        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>
      )}
      {memberOpen && <MemberSheet id={memberOpen} onClose={() => setMemberOpen(null)} />}
    </section>
  );
}
