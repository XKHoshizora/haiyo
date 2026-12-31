// Finding a picture, a file, a link, a day or a person's words in the open chat (docs/design/2026-12-31-find-in-chat.md): the presses under the box
// of 搜索本会话, and what was found, in the place of the messages. Everything found is drawn from the chat's own view of its message
// (data/viewmodel.js `found`), so that it looks, opens and goes as it does there.
import React, { useCallback, useId, useMemo, useState } from "react";
import { pictureSmallUrl } from "../api/routes.js";
import { useStore } from "../data/store.jsx";
import { searchHitView } from "../data/viewmodel.js";
import { File, Image, Link, X } from "../icons.js";
import { entity, isAgent, nameOf, senderName } from "../state/selectors.js";
import { groupMembers } from "../state/nameOrder.js";
import { isGroupConv, matchesPerson } from "../state/social.js";
import { DiagramFrom } from "../ui/DiagramBlock.jsx";
import { LayerViewerProvider, useImageViewer, viewerImages } from "../ui/ImageViewer.jsx";
import { withoutBidiControls } from "../ui/markdownRules.js";
import { useTouchScreen } from "../ui/pointer.js";
import { Avatar, Btn, IdentityLine, Modal, Tag } from "../ui/primitives.jsx";
import { useTapToOpen } from "../ui/tapOpen.js";
import { usePictureLoad } from "../ui/usePictureLoad.js";
import { WideTable } from "../ui/WideTable.jsx";
import { ChatCalendar } from "./ChatCalendar.jsx";
import { ForwardedTag } from "./Forwarded.jsx";
import { SearchField } from "./GroupModals.jsx";
import { FOLD_OVER } from "./GroupProfile.jsx";
import { SentFile } from "./Messages.jsx";
import { ChatHitRow, SearchFooter } from "./SearchHits.jsx";

/** What narrows the search beside its words: `kind` as the service names it, `from` a member's id here. */
export const NO_FILTER = { kind: null, from: null };
/** `filter` as the search is keyed by it ("": nothing). */
export const filterKey = ({ kind, from }) => [kind, from].filter(Boolean).join(" ");

const KINDS = [
  { kind: "picture", label: "图片", Icon: Image },
  { kind: "file", label: "文件", Icon: File },
  { kind: "link", label: "链接", Icon: Link },
];

/**
 * The presses under the box: 成员 (in a group I am one of the speakers of), 日期, and the three kinds, one at a time; a press that is on is pressed off.
 * `onFilter(patch)`: what changes of the filter; `onDay(seq)`: a day was chosen, by its first message.
 */
export function FindPresses({ conv, filter, onFilter, onDay, onKeyDown }) {
  const { state } = useStore();
  /** `member` or `day`: the dialog that is open. */
  const [open, setOpen] = useState(null);
  const close = () => setOpen(null);
  // (iOS leaves the focus in the box on a press, and the keyboard up over what was asked for.)
  const press = (run) => (e) => {
    e.currentTarget.focus({ preventScroll: true });
    run();
  };
  const name = filter.from && senderName(state, filter.from);
  return (
    <>
      <WideTable className="pills find-presses" role="group" aria-label="筛选" onKeyDown={onKeyDown}>
        {isGroupConv(conv) && conv.myRole !== "observer" && (
          <button
            type="button"
            className={name ? "active" : undefined}
            aria-pressed={name ? true : undefined}
            aria-haspopup={name ? undefined : "dialog"}
            aria-label={name ? `成员：${name}` : undefined}
            onClick={press(() => (name ? onFilter({ from: null }) : setOpen("member")))}
          >
            {name ? <><span className="find-name">{name}</span><X size={14} aria-hidden="true" /></> : "成员"}
          </button>
        )}
        <button type="button" aria-haspopup="dialog" onClick={press(() => setOpen("day"))}>日期</button>
        {KINDS.map(({ kind, label }) => {
          const on = filter.kind === kind;
          return <button key={kind} type="button" className={on ? "active" : undefined} aria-pressed={on} onClick={press(() => onFilter({ kind: on ? null : kind }))}>{label}</button>;
        })}
      </WideTable>
      {open === "member" && <MemberChooser conv={conv} onClose={close} onPick={(from) => { close(); onFilter({ from }); }} />}
      {open === "day" && <ChatCalendar conv={conv} onClose={close} onPick={(seq) => { close(); onDay(seq); }} />}
    </>
  );
}

/** Whose words are looked for: the people and Agents in the group now, me too, in its own page's order. */
function MemberChooser({ conv, onPick, onClose }) {
  const { state } = useStore();
  const [query, setQuery] = useState("");
  const touch = useTouchScreen();
  const ids = groupMembers(state, conv);
  const shown = ids.filter((id) => {
    const who = entity(state, id);
    return matchesPerson({ name: nameOf(state, id), displayName: who?.displayName, handle: who?.handle ?? "" }, query);
  });
  const many = ids.length > FOLD_OVER;
  return (
    <Modal title="成员" steady={many} onClose={onClose}>
      {/* (On a touch screen the box waits for a tap: the keyboard would cover the names.) */}
      {many && <SearchField value={query} onChange={setQuery} label="搜索成员" focused={!touch} />}
      {shown.length === 0 && <p className="muted" role="status">没有匹配的成员</p>}
      <ul className="member-rows people-rows">
        {shown.map((id) => (
          <li key={id}>
            <button type="button" className="member-open" onClick={() => onPick(id)}>
              <Avatar id={id} size={40} />
              <span className="member-body">
                <IdentityLine id={id} />
                <span className="muted">{entity(state, id)?.handle ?? ""}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** The files of a message that are cards in the chat, with what `SentFile` draws each from: a player is a one-file message's alone. */
function filesOf(view) {
  if (view.kind === "file") return [{ item: view.attachment, msg: view }];
  const files = view.kind === "album" ? view.attachments.filter((a) => !a.inline) : view.files ?? [];
  return files.map((item) => ({ item }));
}

/**
 * What `search` found, newest first, as the chat draws it now: pictures as the viewer has them for `picture`, messages with their `files` for `file`,
 * else rows (`searchHitView`), a link's with its address (`line`). What draws nothing there any more is not among them.
 */
export function useFound(conv, search, kind) {
  const { state } = useStore();
  const meId = state.account?.id ?? null;
  return useMemo(() => {
    const found = conv.found(search.hits);
    if (kind === "picture") return found.flatMap(({ view }) => viewerImages([view]).reverse().map((image) => ({ ...image, seq: view.seq })));
    if (kind === "file") return found.map(({ view }) => ({ key: view.id, seq: view.seq, view, files: filesOf(view) })).filter(({ files }) => files.length > 0);
    const words = search.q.toLowerCase();
    return found
      .map(({ wire, view }) => ({
        ...searchHitView(wire, { meId, now: Date.now() }),
        line: kind === "link" ? withoutBidiControls(search.links[wire.seq] ?? "") || null : null,
        lost: Boolean(view.removedFiles),
      }))
      // (A message that lost a file since may be here for that file alone.)
      .filter((hit) => {
        const said = (Array.isArray(hit.files) ? [...hit.files, hit.caption] : [hit.text]).join("\n");
        return !hit.lost || (words ? said.toLowerCase().includes(words) : said !== "" || hit.picture);
      });
  }, [conv.found, search.hits, search.links, search.q, kind, meId]);
}

/** The month of an instant, as the grid's line says it. */
function monthLabel(iso) {
  const [d, now] = [new Date(iso), new Date()];
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() ? "本月" : `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

/** `images` in their order, by the month each was sent in: [[label, images]]. */
function byMonth(images) {
  const months = new Map();
  for (const image of images) {
    const label = monthLabel(image.createdAt);
    months.set(label, [...(months.get(label) ?? []), image]);
  }
  return [...months];
}

/**
 * One picture found, small (`small`, by the service): a tile that opens the viewer at it. One that did not come, or cannot be made small, is a tile
 * with an icon, and opens the same. (Whether it is there at all is asked of the picture itself: the small one answers no HEAD.)
 */
function Tile({ image, small }) {
  const { state } = useStore();
  const load = usePictureLoad(image.src);
  const viewer = useImageViewer();
  const tap = useTapToOpen((node) => viewer.open(image.id, node));
  return (
    <button type="button" className="find-tile" aria-haspopup="dialog" aria-label={`${senderName(state, image.from)}，${image.at}`} data-image={image.id} {...tap}>
      {load.fault ? <Image size={26} aria-hidden="true" /> : <img src={small} alt="" loading="lazy" draggable={false} onError={load.onError} />}
    </button>
  );
}

/** A message with files, found: who and when, its cards as the chat draws them, and the way to it. */
function FileLine({ hit: { view, files }, onGo }) {
  const { state } = useStore();
  const head = useId();
  const who = senderName(state, view.from);
  const from = useMemo(() => ({ who, at: view.at, atTitle: view.atTitle, createdAt: view.createdAt }), [who, view]);
  return (
    <li className="record-line">
      <div className="find-file-head">
        <p className="record-head" id={head}>
          <strong>{who}</strong>
          {view.forwarded ? <ForwardedTag agent={view.forwarded.agent} /> : isAgent(state, view.from) && <Tag>Agent</Tag>}
          <time dateTime={view.createdAt} title={view.atTitle}>{view.at}</time>
        </p>
        <Btn small variant="text" aria-describedby={head} onClick={onGo}>在聊天中查看</Btn>
      </div>
      <DiagramFrom.Provider value={from}>
        <ul className="album-files">
          {files.map(({ item, msg }) => <li key={item.id}><SentFile item={item} msg={msg} /></li>)}
        </ul>
      </DiagramFrom.Provider>
    </li>
  );
}

/**
 * What was found (`found`: useFound), in the place of the messages; the end of the list in sight brings the next ones. `top` (a ref): how far it
 * is scrolled, kept while the search is put aside. `onPick(hit)`: to the message (`hit.seq`).
 */
export function FoundInChat({ kind, found, search, top, onPick, onKeyDown }) {
  const place = useCallback((list) => {
    if (list) list.scrollTop = top.current;
  }, []);
  /** A finger that moves the list is done typing: the keyboard goes from over it. (A player's slider in the list keeps the focus.) */
  const onTouchMove = (e) => {
    const field = document.activeElement;
    if (field?.matches("input") && !e.currentTarget.contains(field)) field.blur();
  };
  const list = { ref: place, "aria-label": "搜索结果", onKeyDown, onTouchMove, onScroll: (e) => (top.current = e.currentTarget.scrollTop) };
  const nothing = KINDS.find((k) => k.kind === kind)?.label ?? (search.q ? "相关消息，请换个关键词" : "消息");
  const foot = <SearchFooter search={{ ...search, hits: found }} emptyText={`没有找到${nothing}`} atEnd />;
  /** (The viewer steps in the order of the chat.) */
  const images = useMemo(() => (kind === "picture" ? [...found].reverse() : []), [kind, found]);
  if (kind === "picture") {
    return (
      <LayerViewerProvider images={images} older={search} extra={(image) => <button type="button" className="viewer-text-btn" onClick={() => onPick(image)}>在聊天中查看</button>}>
        <div className="rows search-hits" role="region" {...list}>
          {byMonth(found).map(([label, tiles]) => (
            <section key={label}>
              <h3 className="find-month">{label}</h3>
              <ul className="find-grid">
                {tiles.map((image) => <li key={image.id}><Tile image={image} small={pictureSmallUrl(image.attachment.id)} /></li>)}
              </ul>
            </section>
          ))}
          <ul className="find-foot">{foot}</ul>
        </div>
      </LayerViewerProvider>
    );
  }
  if (kind === "file") {
    return (
      <ul className="rows search-hits find-files" {...list}>
        {found.map((hit) => <FileLine key={hit.key} hit={hit} onGo={() => onPick(hit)} />)}
        {foot}
      </ul>
    );
  }
  return (
    <ul className="rows search-hits" {...list}>
      {found.map((hit) => <ChatHitRow key={hit.key} hit={hit} q={search.q} line={hit.line} onPick={onPick} />)}
      {foot}
    </ul>
  );
}
