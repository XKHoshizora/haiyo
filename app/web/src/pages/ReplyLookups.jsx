// What an Agent's reply looked up with its tools, under the reply (design rule 15): one quiet line — 查了 n 次聊天记录,
// 看了 n 个文件, 查了 n 次网页, joined with ，; time lookups never in it — that opens, when there is something to open, the
// words its searches were for (in my Agent's own conversation only) and the messages it found that I can see (the service
// sends no more), each loaded as any one message is (`actions.foundMessage`, GET …/messages/:seq) and each jumping to its
// place (`onJump`: useJumpTo, which finishes though the jump opens another conversation and this list goes — that chat
// scrolls to the message and it flashes). A row loaded (or found gone) is kept while the reply is shown, so opening
// the line again loads nothing again; a row that failed for any other reason says so and is tried again next time. A
// reply that looked nothing up, or only at the time, shows nothing here.
//
// The web pages a reply was handed (`msg.webSources`, WebSources.jsx) are folded: the web part of the line is then a
// button of its own, at the line's end — 查了 2 次网页 · 12 个来源 and a chevron — that opens their list in place, right
// under the line, and folds it again. For whoever reads the reply, as the list always was. With pages, the words are
// with them (their owner's still, in its own conversation only): the first line of the opened block, and not with the
// messages found too. What the reader chose (opened, 显示全部) is kept for the visit of the conversation
// (WebSources.jsx `sourcesChoice`): the row taken away and shown again within it is as it was left; the conversation
// opened again shows it folded. A reply being written has no pages yet (they come with the stored reply). Opened, the
// button stays where it is and the block grows into sight, as whatever is opened in a chat does (`useGrowOnOpen`).
// Folding while the focus is inside the block hands it to the button.
import { JUMP_FAILED, MESSAGE_GONE } from "./useJumpTo.js";
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { lookupLine, searchHitView, sourcesLine } from "../data/viewmodel.js";
import { messageGone } from "../state/selectors.js";
import { useGrowOnOpen } from "../ui/useGrowOnSize.js";
import { ChatHitRow } from "./SearchHits.jsx";
import { noteSourcesChoice, sourcesChoice, WebSources } from "./WebSources.jsx";
import { ChevronDown } from "../icons.js";

/**
 * The line under `msg` (a view message) in `conv`, or nothing; `onJump(conversationId, seq, attachmentId?)` opens a message found.
 * `remembered`: the caller also has the owner's line about thinking back. It stands alone even when a search opens:
 * it has nothing to open, and a reply that looked nothing up can still have thought back.
 */
export function ReplyLookups({ msg, conv, onJump, remembered = false }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(() => sourcesChoice(conv.id, msg.id));
  const pagesId = useId();
  const [toggle, block] = useGrowOnOpen(choice.open);
  /** What each row found loaded as, by `conversationId:seq`: kept across closing and opening the line. */
  const loaded = useRef(new Map());
  const [came, setCame] = useState(0);
  const [lookups] = useGrowOnOpen(open, came);
  const pagesOpen = choice.open;
  const pages = Array.isArray(msg.webSources) ? msg.webSources : [];
  const listed = pages.length > 0;
  // With pages to list, the web part of the line is their button; the rest of the line is as ever.
  const line = lookupLine(listed ? { ...msg.lookups, web: 0 } : msg.lookups);
  const gist = remembered ? <p className="msg-lookups">整理了前面的对话</p> : null;
  if (!line && !listed) return gist;
  // The words are its owner's, in its own conversation: never shown in a group, whatever the message carries.
  const words = conv.type === "agent" ? msg.queries ?? [] : [];
  const wordsLine = words.length > 0 ? <p className="lookup-words">搜索词：{words.join("、")}</p> : null;
  const found = msg.found ?? [];
  // (The words open with the pages when there are pages: one place.)
  const opens = line !== null && (found.length > 0 || (!listed && words.length > 0));
  if (!opens && !listed) return <><p className="msg-lookups">{line}</p>{gist}</>;
  // What is shown is this state; the record only says how a row shown again starts (it may have dropped this reply since).
  const note = (change) => {
    const next = { ...choice, ...change };
    setChoice(next);
    noteSourcesChoice(conv.id, msg.id, next);
  };
  const togglePages = () => {
    // Folded with the focus inside the block: the button has it, not nothing.
    if (pagesOpen && block.current?.contains(document.activeElement)) toggle.current?.focus();
    note({ open: !pagesOpen });
  };
  return (
    <>
      <div className="msg-lookups" ref={lookups}>
        {opens ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            {line}
          </button>
        ) : (
          line
        )}
        {line && listed && "，"}
        {listed && (
          <button type="button" ref={toggle} className="sources-toggle" aria-expanded={pagesOpen} aria-controls={pagesOpen ? pagesId : undefined} onClick={togglePages}>
            {sourcesLine(msg.lookups, pages.length)}
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        )}
        {opens && open && (
          <>
            {!listed && wordsLine}
            {found.length > 0 && (
              <ul className="lookup-rows">
                {found.map((ref) => (
                  <FoundRow key={`${ref.conversationId}:${ref.seq}`} found={ref} onJump={onJump} kept={loaded.current} onLoaded={() => setCame((n) => n + 1)} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {listed && pagesOpen && (
        <div className="sources-block" id={pagesId} ref={block}>
          {wordsLine}
          <WebSources sources={pages} all={choice.all} onAll={() => note({ all: true })} />
        </div>
      )}
      {gist}
    </>
  );
}

/**
 * One message the reply found: loading, then its sender, time and a line of it (a button that jumps to it); 看不到了 when
 * the service says it is not there for me (`not_found`) or it went out of my sight since, else that it could not be opened
 * now. `kept`: the rows loaded so far (a failure other than `not_found` is not kept: it is asked for again the next time
 * the line opens). `onLoaded()`: it is another height now.
 */
function FoundRow({ found, onJump, kept, onLoaded }) {
  const { state, actions } = useStore();
  const meId = state.account?.id ?? null;
  const key = `${found.conversationId}:${found.seq}`;
  const [loaded, setLoaded] = useState(() => kept.get(key) ?? null);
  useEffect(() => {
    if (kept.has(key)) return undefined;
    let live = true;
    actions.foundMessage(found.conversationId, found.seq).then((res) => {
      const now = res.ok ? { message: res.message } : res.error?.code === "not_found" ? { gone: true } : { failed: true };
      if (!now.failed) kept.set(key, now);
      if (!live) return;
      setLoaded(now);
      onLoaded();
    });
    return () => {
      live = false;
    };
  }, [actions, kept, key, found.conversationId, found.seq]);
  if (loaded === null) return <li className="muted">正在加载…</li>;
  if (loaded.gone || messageGone(state, found.conversationId, found.seq)) return <li className="muted">{MESSAGE_GONE}</li>;
  if (loaded.failed) return <li className="muted">{JUMP_FAILED}</li>;
  const hit = searchHitView(loaded.message, { meId, now: Date.now() });
  // (A found file, when the view names it, opens there as a cited one does: design 2026-12-01 §7.1.)
  return <ChatHitRow hit={hit} q="" onPick={() => (found.attachmentId ? onJump(found.conversationId, found.seq, found.attachmentId) : onJump(found.conversationId, found.seq))} />;
}
