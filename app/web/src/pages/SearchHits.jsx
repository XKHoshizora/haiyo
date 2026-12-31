import React, { useEffect, useRef } from "react";
import { searchErrorText } from "../data/errorTexts.js";
import { ME } from "../data/identities.js";
import { convTitle, drawnTextOf, saidByAgent, senderName } from "../state/selectors.js";
import { isPairChat } from "../state/social.js";
import { useStore } from "../data/store.jsx";
import { formatDay, hitText, withForwardLabel, withPictureLabel } from "../data/viewmodel.js";
import { PREVIEW_CHARS, previewOfMarkdown } from "../ui/markdownPreview.js";
import { firstChars, graphemeEnd } from "../ui/graphemes.js";
import { Avatar, Btn, ConvAvatar, Tag } from "../ui/primitives.jsx";

const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where the first match of `q` in `text` begins (ignoring case), and what stands there; the beginning, and nothing, where there is none. */
const firstMatch = (text, q) => {
  const term = q.trim();
  const match = term ? new RegExp(escapePattern(term), "iu").exec(text) : null;
  return { at: match?.index ?? 0, found: match?.[0] ?? "" };
};

/**
 * A hit's text shortened around its first match, which stays whole: a long one has less before it. The cut goes in no character a person
 * sees as one (ui/graphemes.js).
 */
export function excerpt(text, q, max = 120) {
  const length = [...text].length;
  if (length <= max) return text;
  const { at, found } = firstMatch(text, q);
  const before = [...text.slice(0, at)];
  const start = Math.max(0, Math.min(before.length - Math.max(0, Math.min(24, max - [...found].length)), length - max));
  const from = start > 0 ? graphemeEnd(text, 0, before.slice(0, start).join("").length, at) : 0;
  const shown = firstChars(text.slice(from), max);
  return `${from > 0 ? "…" : ""}${shown}${from + shown.length < text.length ? "…" : ""}`;
}

/**
 * What stands before a match in its row at most, in letters (a Chinese character is as wide as two): nine Chinese characters, five of them the
 * sender's name where one is said (styles.css `.hit-sender` cuts it there). A phone's line holds some twenty, the list column's of a wide window
 * eighteen: LINE is that without the 「…」 at both its ends, and a long match has less before it, so that its own end is seen.
 */
const LEAD = 18;
const SENDER = 10;
const LINE = 32;
const width = (char) => (char.codePointAt(0) < 0x2e80 ? 1 : 2);
const widthOf = (text) => [...text].reduce((sum, char) => sum + width(char), 0);

/** A hit's line begun a little before its first match, so that the match is on screen in one line, however narrow; `sender`: the name said before it. */
export function fromMatch(text, q, sender = "") {
  const { at, found } = firstMatch(text, q);
  const before = [...text.slice(0, at)];
  let from = before.length;
  for (let room = Math.min(LEAD, LINE - widthOf(found)) - Math.min(SENDER, widthOf(sender)); from > 0 && room >= width(before[from - 1]); from -= 1) room -= width(before[from - 1]);
  // (The 「…」 takes the place of more than one character, or it saves nothing.)
  return from > 1 ? `…${text.slice(graphemeEnd(text, 0, before.slice(0, from).join("").length, at))}` : text;
}

/** `text` with every match of `q` (ignoring case) in a `<mark>`; built from text nodes, never from HTML. */
export function Highlight({ text, q }) {
  const term = q.trim();
  if (!term) return text;
  const parts = [];
  let from = 0;
  for (const match of text.matchAll(new RegExp(escapePattern(term), "giu"))) {
    if (match[0].length === 0) continue;
    if (match.index > from) parts.push(text.slice(from, match.index));
    parts.push(<mark key={match.index}>{match[0]}</mark>);
    from = match.index + match[0].length;
  }
  if (parts.length === 0) return text;
  if (from < text.length) parts.push(text.slice(from));
  return parts.map((part, i) => (typeof part === "string" ? <React.Fragment key={`t${i}`}>{part}</React.Fragment> : part));
}

/**
 * The one line under a list of hits (a `<li>`; `search` is `useMessageSearch`'s result): searching, how far back it has looked while it
 * goes on, the button for the next ones, why it stopped, or that there is nothing. Hits come in above it, so nothing they push away can be
 * under a finger: there is a button only once nothing more comes by itself. `atEnd`: the line in sight, or nearly, is that button pressed
 * (after every answer it is looked at anew, by an observer of its own) — but not after an error, which only 重试 follows.
 */
export function SearchFooter({ search, emptyText, atEnd = false }) {
  const { status, hits, more, looking, lookedTo, error, goOn } = search;
  const line = useRef(null);
  const watched = atEnd && typeof IntersectionObserver === "function";
  const waits = watched && status === "ready" && more && !looking && !error;
  useEffect(() => {
    if (!waits) return undefined;
    const watcher = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && goOn(), { root: line.current.closest(".rows"), rootMargin: "0px 0px 400px" });
    watcher.observe(line.current);
    return () => watcher.disconnect();
  }, [waits, goOn]);
  const note = (text, action = null) => (
    <li className="rows-empty" role="status">
      {text}
      {action}
    </li>
  );
  if (status === "loading") return note("正在搜索…");
  if (error) return note(searchErrorText(error), <>{" "}<Btn small onClick={goOn}>重试</Btn></>);
  // (Not a `status`: read aloud, a line that changes every other second would talk over everything.)
  if (looking || (more && watched)) return <li ref={line} className="rows-empty">正在往前找，已找到 {formatDay(Date.parse(lookedTo), Date.now())}</li>;
  if (more) return <li className="rows-empty"><Btn small onClick={goOn}>继续向更早的记录搜索</Btn></li>;
  return status === "ready" && hits.length === 0 ? note(emptyText) : null;
}

/**
 * An Agent's words around the match without their Markdown markers, as the chat list's preview shows them (so short that the preview cuts
 * nothing more) — as written where a match would go with the markers (an address, a name in code).
 */
function withoutMarkdown(words, q) {
  const near = excerpt(words, q, PREVIEW_CHARS - 2);
  const plain = previewOfMarkdown(near);
  const term = q.trim();
  const matches = (text) => (term ? [...text.matchAll(new RegExp(escapePattern(term), "giu"))].length : 0);
  return matches(plain) === matches(near) ? plain : words;
}

/**
 * What a hit's row says, drawn as its bubble draws it (a mention is @name): its text; an album's the files it matched first, then its
 * caption, and so a reply's with files its Agent made, then its words — those drawn first with their mentions (ranges of them alone),
 * then the names put in front (`hitText`).
 */
function hitLine(state, hit, q) {
  // (An Agent's reply that carries a picture: 「[图片]」 before its words as drawn — after its mentions are, whose ranges are the words'.)
  const drawn = drawnTextOf(state, { text: Array.isArray(hit.files) ? hit.caption : hit.text, mentions: hit.mentions, from: hit.from, agentText: hit.agentText });
  const words = hit.from && saidByAgent(state, hit) ? withoutMarkdown(drawn, q) : drawn;
  const line = Array.isArray(hit.files) ? hitText(hit, q, words) : words;
  const named = hit.picture ? withPictureLabel(line) : line;
  return hit.forwarded ? withForwardLabel(named) : named;
}

/** Under a name another chat of mine bears too: the account name (state/selectors.js `accountNames`); nothing under any other. */
export function AccountLine({ name }) {
  return name ? <span className="row-sub"><span className="row-account">{name}</span></span> : null;
}

/** `sender`: who said it, before the line (cut short when it is long); null where the row's own name says so. `line`: what stands there in place of the hit's own words. */
function HitBody({ state, hit, q, title, account = null, count = null, sender = null, line = null }) {
  return (
    <span className="row-body">
      <span className="row-top">
        <span className="row-name">{title}</span>
        {count !== null && <Tag>{count} 条</Tag>}
        <time>{hit.at}</time>
      </span>
      <AccountLine name={account} />
      <span className="row-sub">
        <span className="row-preview">
          {sender !== null && <><span className="hit-sender">{sender}</span>：</>}
          <Highlight text={fromMatch(excerpt(line ?? hitLine(state, hit, q), q), q, sender ?? "")} q={q} />
        </span>
      </span>
    </span>
  );
}

/** The hits of the global search (newest first), by the chat they are in: a chat stands where its newest hit does. */
export function hitsByChat(hits) {
  const chats = new Map();
  for (const hit of hits) chats.set(hit.conversationId, [...(chats.get(hit.conversationId) ?? []), hit]);
  return [...chats.values()];
}

/** Who is named before a line found in `conv`: in a chat between two only I am (the other's name is the row's own), elsewhere whoever said it. */
const senderOf = (state, conv, id) => (!id || (id !== ME && isPairChat(conv)) ? null : senderName(state, id));

/**
 * What the global search found in one chat (`hits`, newest first): the chat, how many lines, and the newest of them — its sender (`senderOf`) and its text
 * with the match emphasised (an album's: the files it matched first). `all`: everything has been looked at; until then nobody knows how many
 * there are, and no number is said. The only one there is opens at its message, more than one open that chat's own results. `account`: the
 * account name, where another chat of mine has the same name.
 */
export function ChatHitsRow({ hits, account, all, q, onMessage, onChat }) {
  const { state } = useStore();
  const [newest] = hits;
  const conv = state.convs[newest.conversationId];
  if (!conv) return null;
  const only = all && hits.length === 1;
  return (
    <li>
      <button type="button" className="row" onClick={() => (only ? onMessage(newest) : onChat(conv.id))}>
        <ConvAvatar conv={conv} size={48} />
        <HitBody state={state} hit={newest} q={q} title={convTitle(state, conv)} account={account} count={all && !only ? hits.length : null} sender={senderOf(state, conv, newest.from)} />
      </button>
    </li>
  );
}

/** A hit of the search inside one conversation. `line`: the address found in it, where addresses are looked for. */
export function ChatHitRow({ hit, q, line = null, onPick }) {
  const { state } = useStore();
  return (
    <li>
      <button type="button" className="row slim" onClick={() => onPick(hit)}>
        <Avatar id={hit.from} size={40} />
        <HitBody state={state} hit={hit} q={q} title={senderName(state, hit.from)} line={line} />
      </button>
    </li>
  );
}
