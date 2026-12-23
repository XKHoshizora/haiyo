import React from "react";
import { searchErrorText } from "../data/errorTexts.js";
import { convTitle, drawnTextOf, senderName } from "../state/selectors.js";
import { useStore } from "../data/store.jsx";
import { formatDay, hitText, withPictureLabel } from "../data/viewmodel.js";
import { Avatar, Btn, ConvAvatar } from "../ui/primitives.jsx";

const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A hit's text shortened around its first match, so the match is on screen in a one-line preview. */
export function excerpt(text, q, max = 120) {
  const chars = [...text];
  if (chars.length <= max) return text;
  const term = q.trim();
  const at = term ? text.search(new RegExp(escapePattern(term), "iu")) : -1;
  const lead = at < 0 ? 0 : [...text.slice(0, at)].length;
  const start = Math.max(0, Math.min(lead - 24, chars.length - max));
  const end = Math.min(chars.length, start + max);
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`;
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
 * under a finger: there is a button only once nothing more comes by itself.
 */
export function SearchFooter({ search, emptyText }) {
  const { status, hits, more, looking, lookedTo, error, goOn } = search;
  const note = (text, action = null) => (
    <li className="rows-empty" role="status">
      {text}
      {action}
    </li>
  );
  if (status === "loading") return note("正在搜索…");
  if (error) return note(searchErrorText(error), <>{" "}<Btn small onClick={goOn}>重试</Btn></>);
  // (Not a `status`: read aloud, a line that changes every other second would talk over everything.)
  if (looking) return <li className="rows-empty">正在往前找，已找到 {formatDay(Date.parse(lookedTo), Date.now())}</li>;
  if (more) return <li className="rows-empty"><Btn small onClick={goOn}>继续向更早的记录搜索</Btn></li>;
  return status === "ready" && hits.length === 0 ? note(emptyText) : null;
}

/**
 * What a hit's row says, drawn as its bubble draws it (a mention is @name): its text; an album's the files it matched first, then its
 * caption, and so a reply's with files its Agent made, then its words — those drawn first with their mentions (ranges of them alone),
 * then the names put in front (`hitText`).
 */
function hitLine(state, hit, q) {
  // (An Agent's reply that carries a picture: 「[图片]」 before its words as drawn — after its mentions are, whose ranges are the words'.)
  const words = drawnTextOf(state, { text: Array.isArray(hit.files) ? hit.caption : hit.text, mentions: hit.mentions, from: hit.from });
  const line = Array.isArray(hit.files) ? hitText(hit, q, words) : words;
  return hit.picture ? withPictureLabel(line) : line;
}

function HitBody({ state, hit, q, title, showSender = false }) {
  return (
    <span className="row-body">
      <span className="row-top">
        <span className="row-name">{title}</span>
        <time>{hit.at}</time>
      </span>
      <span className="row-sub">
        <span className="row-preview">
          {showSender && hit.from ? `${senderName(state, hit.from)}：` : ""}
          <Highlight text={excerpt(hitLine(state, hit, q), q)} q={q} />
        </span>
      </span>
    </span>
  );
}

/** A hit of the global search: the conversation, the sender and the text with the match emphasised (an album's: the files it matched first). */
export function GlobalHitRow({ hit, q, onPick }) {
  const { state } = useStore();
  const conv = state.convs[hit.conversationId];
  if (!conv) return null;
  return (
    <li>
      <button type="button" className="row" onClick={() => onPick(hit)}>
        <ConvAvatar conv={conv} size={48} />
        <HitBody state={state} hit={hit} q={q} title={convTitle(state, conv)} showSender />
      </button>
    </li>
  );
}

/** A hit of the search inside one conversation. */
export function ChatHitRow({ hit, q, onPick }) {
  const { state } = useStore();
  return (
    <li>
      <button type="button" className="row slim" onClick={() => onPick(hit)}>
        <Avatar id={hit.from} size={40} />
        <HitBody state={state} hit={hit} q={q} title={senderName(state, hit.from)} />
      </button>
    </li>
  );
}
