import { openOthersSettings } from "./useOthersUse.js";
import { useMounted } from "../ui/lifecycle.js";
import { ChoiceCard } from "./ChoiceCard.jsx";
import { DeskLine } from "./Desk.jsx";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { ME } from "../data/identities.js";
import { calledNow, entity, isAgent, isMyAgent, nameOf, ownerOf, publishBlock, senderName } from "../state/selectors.js";
import { isGroupConv, isObserved, isPairChat, socialOn, supervisorLabel } from "../state/social.js";
import { noticeWords } from "../state/notices.js";
import { EXTERNAL_COPY, REMOVED_TEXT, namesAgent, replyPoints } from "../data/viewmodel.js";
import { REPORT_QUOTE } from "../data/errandCopy.js";
import { useShowReplyPoints } from "../data/prefs.js";
import { TURNED_AWAY_TEXT, failureText } from "../data/uploadErrors.js";
import { Avatar, Btn, ExternalMark, Tag, TextLink } from "../ui/primitives.jsx";
import { MediaBody } from "../ui/MediaBody.jsx";
import { FileCard } from "../ui/FileCard.jsx";
import { FileViewer, canOpenFile } from "../ui/FileViewer.jsx";
import { textForm } from "../ui/fileKind.js";
import { previewOfMarkdown } from "../ui/markdownPreview.js";
import { firstChars } from "../ui/graphemes.js";
import { ChartPreview } from "../ui/ChartPreview.jsx";
import { DocumentPreview, TablePreview } from "../ui/TablePreview.jsx";
import { CardMotion } from "../ui/DisplayCards.jsx";
import { DiagramFrom, SvgFile, TextWithDiagrams } from "../ui/DiagramBlock.jsx";
import { isSvgName } from "../ui/diagramSource.js";
import { cardLines } from "../ui/cardLines.js";
import { useGrowDuring, useGrowOnSize } from "../ui/useGrowOnSize.js";
import { PICTURE_SETTLE_MS } from "../ui/pictureTiming.js";
import { thumbMaxWidth, thumbSize } from "../ui/thumbSize.js";
import { PictureWaitBox, usePictureArrival } from "../ui/PictureWait.jsx";
import { PictureLoader } from "../ui/AiImageLoader.jsx";
import { useTapToOpen } from "../ui/tapOpen.js";
import { usePictureLoad } from "../ui/usePictureLoad.js";
import { useBubbleMenu } from "../ui/BubbleMenu.jsx";
import { canReply, copiedText, copyAction, lineOf, messageActions, quoteWords, replyTarget, wordsOf } from "./messageActions.js";
import { ForwardedTag, RecordCard } from "./Forwarded.jsx";
import { useImageViewer } from "../ui/ImageViewer.jsx";
import { LabLogo, labOfModel } from "../ui/LabLogo.jsx";
import { AgentModelSwitch, everywhereNote, levelLabel } from "./ModelPicker.jsx";
import { AgentText, ProposalCard, Thinking, TopicDivider } from "./AgentChatBits.jsx";
import { LearnedWeek, learnedWeekDraws } from "./LearnedWeek.jsx";
import { MemoryNotice, memoryNoticeDraws } from "./MemoryChip.jsx";
import { memberOpens } from "./PersonProfile.jsx";
import { PersonaFactCard } from "./SocialCards.jsx";
import { ErrandCard, errandCardDraws } from "./ErrandCard.jsx";
import { ErrandVaultCard } from "./ErrandVaultCard.jsx";
import { ErrandReceivedCard, receivedCardDraws } from "./ErrandReceivedCard.jsx";
import { ErrandQuestion } from "./ErrandQuestion.jsx";
import { isQuestionCard, threadTagOf, writingHeld } from "../state/question.js";
import { ErrandLine, ErrandReportBody, drawnLine } from "./ErrandBits.jsx";
import { ReplyLookups } from "./ReplyLookups.jsx";
import { TIMED_MARK, TimerLines } from "./Timers.jsx";
import { ShownNotes } from "./ShownNotes.jsx";
import { UsedNotes } from "./UsedNotes.jsx";
import { citingOf } from "./WebSources.jsx";
import { CitesContext } from "../ui/cites.jsx";
import { PlainWords } from "../ui/MentionText.jsx";
import { Reply, RotateCw, FileText, ImageOff, Check, CircleAlert, Copy } from "../icons.js";
import { OTHERS_NOTICE_LINK } from "../data/othersCopy.js";

/**
 * The service says whether the reader may see the original. Only then is the whole preview a way back to it: even when
 * the bubble has room for just the first few lines, the chat's jump can bring an older message back into the list.
 */
function Quote({ quote, onJump }) {
  const { state } = useStore();
  if (!quote.visible) return <blockquote><span>{quote.recalled ? "引用的消息已撤回" : "引用的消息不在你的可见范围内"}</span></blockquote>;
  const words = quoteWords(state, quote);
  return (
    <blockquote>
      <button type="button" onClick={onJump}>
        <strong>{quote.from ? senderName(state, quote.from) : ""}{quote.report ? ` · ${REPORT_QUOTE}` : ""}</strong>
        <span>{words}</span>
      </button>
    </blockquote>
  );
}

/**
 * What a file message says besides the file: the caption (its mentions as tags, its diagram fences drawn; an Agent's as its words are), and the
 * quote when it replies to something.
 */
function Caption({ msg, quote }) {
  if (!msg.caption && !quote) return null;
  return (
    <div className="bubble">
      {quote}
      {msg.agentText ? <CitingAgentText msg={{ ...msg, text: msg.caption }} onJump={null} /> : <TextWithDiagrams text={msg.caption} mentions={msg.mentions} />}
    </div>
  );
}

/** Who sent the message and when, for the viewer's bar of a picture made from source in it (ui/DiagramBlock.jsx). */
function MessageFrom({ msg, fresh, children }) {
  const [motion] = useState(() => fresh ? new Set() : null);
  const { state } = useStore();
  const who = senderName(state, msg.from);
  const value = useMemo(() => ({ who, at: msg.at, atTitle: msg.atTitle, createdAt: msg.createdAt }), [who, msg.at, msg.atTitle, msg.createdAt]);
  return <DiagramFrom.Provider value={value}><CardMotion.Provider value={motion}>{children}</CardMotion.Provider></DiagramFrom.Provider>;
}

/** In the place of a picture that did not load (ui/usePictureLoad.js), in its box: a press asks for it again. */
function PictureAgain({ name, onPress, className = "", style }) {
  return (
    <button type="button" className={`picture-again ${className}`} style={style} aria-label={`${name}：图片没加载出来，点一下重试`} onClick={onPress}>
      图片没加载出来，点一下重试
    </button>
  );
}

/** A file that cannot be shown or fetched (no longer visible to me, removed): neutral, no reason given. */
function UnavailableCard({ name }) {
  return (
    <div className="card file-card">
      <FileText size={28} aria-hidden="true" />
      <div>
        <strong>文件不可用</strong>
        <p className="muted">{name}</p>
      </div>
    </div>
  );
}

/** In the place of a file or picture an operator took out of a message that stays (`msg.removedFiles`). */
function RemovedCard({ inline }) {
  const Icon = inline ? ImageOff : FileText;
  return (
    <div className="card file-card">
      <Icon size={28} aria-hidden="true" />
      <p className="muted">{REMOVED_TEXT}</p>
    </div>
  );
}

/**
 * A picture: only the picture (its file name is its accessible name); pressing it opens the viewer (ui/ImageViewer.jsx). It is
 * drawn in its own shape inside a box (ui/thumbSize.js; only an extreme shape is cut, from the middle). The wire carries no
 * width and height, so the box is reserved from the picture's natural size as soon as it is known (at once for a cached one);
 * until then the placeholder (3:2, styles.css) holds the place. What opens it: ui/tapOpen.js. An Agent's picture whose waiting
 * box the reader just watched (`arrives`: that drawing's key, read when it is first shown; ui/PictureWait.jsx `usePictureArrival`)
 * holds that box's place and shape, the drawing's loader over it (ui/AiImageLoader.jsx), until it is decoded; then the box eases to
 * its own shape (the engine chooses each picture's; styles.css `[data-arrival]`) while the loader, filling the box, develops it — and
 * then the picture itself shows, as any other.
 */
function ImageBody({ msg, arrives = null }) {
  const load = usePictureLoad(msg.src);
  const [box, setBox] = useState(null);
  const img = useRef(null);
  const viewer = useImageViewer();
  const tap = useTapToOpen((node) => viewer.open(msg.id, node));
  const { state } = useStore();
  const measure = (node) => setBox(thumbSize({ width: node.naturalWidth, height: node.naturalHeight }, { maxWidth: thumbMaxWidth(window.innerWidth) }));
  // (Waiting, it holds the box of the site's picture size — the drawing's own box — until its own shape is known.)
  const arrival = usePictureArrival(arrives, img, measure, state.pictureSize);
  const frame = arrival.size ?? box;
  const aspect = frame ? `${frame.width} / ${frame.height}` : undefined;
  useLayoutEffect(() => {
    if (img.current?.complete && img.current.naturalWidth) measure(img.current);
  }, [msg.src]);
  // (The box is its final size now: a list that was at its newest message stays there; scrolled up, nothing moves.)
  useGrowOnSize(frame?.width, frame?.height);
  // (A drawn picture's box eases from the waiting shape to its own while it develops: the list follows it all the way.)
  useGrowDuring(arrival.phase === "revealing", PICTURE_SETTLE_MS + 80);
  if (load.fault === "gone") return <UnavailableCard name={msg.text} />;
  if (load.fault) {
    return (
      <figure className="attachment-image" style={frame ? { width: frame.width } : undefined}>
        <PictureAgain name={msg.text} onPress={load.again} style={aspect ? { aspectRatio: aspect } : undefined} />
      </figure>
    );
  }
  return (
    <figure className="attachment-image" data-sized={box ? "" : undefined} data-arrival={arrival.phase ?? undefined} style={frame ? { width: frame.width } : undefined}>
      <button
        type="button"
        className="image-open"
        aria-haspopup="dialog"
        data-image={msg.id}
        style={aspect ? { aspectRatio: aspect } : undefined}
        {...tap}
      >
        <img
          ref={img}
          src={msg.src}
          alt={msg.text}
          loading={arrival.phase ? "eager" : "lazy"}
          onLoad={(e) => measure(e.currentTarget)}
          onError={load.onError}
        />
      </button>
      {arrival.phase && <PictureLoader drawKey={arrival.key} aspect={aspect} result={arrival.result} onDone={arrival.done} />}
    </figure>
  );
}

/**
 * The failed card of a reply whose picture did not come (`pictureFailed`), in the waiting box's shape (the site's picture size): the loader
 * of the drawing whose box the reader just watched (`arrives`, read when it is first shown — the card goes on as it was), else one of its
 * own. Its owner's (`msg.pictureRetry`: the Agent's owner, after a picture not made or a drawing service that failed) carries 重新生成
 * (docs/design/2026-12-08-picture-retry.md): a press turns the card back to waiting at once and asks for the picture again — a new reply
 * of the Agent's; refused, the card fails again and why is said (the Agent by its name). While that reply draws (`redrawing`: its run
 * redraws this message — also after a reload) the card waits.
 */
function FailedPicture({ msg, conv, arrives = null, redrawing = false }) {
  const { state, dispatch, actions } = useStore();
  const [drawKey] = useState(() => arrives ?? `message:${msg.id}`);
  const [pressed, setPressed] = useState(false);
  const retry = msg.pictureRetry === true;
  // (The card is made with its 重新生成 or without: when it goes, as a new topic begins, the card made with it is shut, never left with a dead button.)
  const [made] = useState(retry);
  const alive = useMounted();
  // (Its run held: the run says the card waits from now on.)
  useEffect(() => {
    if (redrawing) setPressed(false);
  }, [redrawing]);
  const waiting = pressed || redrawing;
  const press = async () => {
    setPressed(true);
    const agentId = conv.type === "group" ? msg.from : null;
    const res = await actions.redrawPicture(conv.id, msg.seq, { agentId, name: nameOf(state, msg.from) });
    if (!alive.current || res.ok) return;
    setPressed(false);
    dispatch({ type: "toast", text: res.text });
  };
  return <PictureWaitBox drawKey={drawKey} shape={state.pictureSize} failed={!waiting} canRetry={made} onRetry={retry && !waiting ? press : null} />;
}

/** One picture of an album: a square cell of the grid (cropped from the middle), a button that opens the viewer at it. */
function AlbumCell({ msg, item, place, of }) {
  const load = usePictureLoad(item.url);
  const viewer = useImageViewer();
  const id = `${msg.id}:${item.index}`;
  const tap = useTapToOpen((node) => viewer.open(id, node));
  if (load.fault === "gone") return <UnavailableCard name={item.name} />;
  if (load.fault) return <PictureAgain name={item.name} onPress={load.again} className="album-cell" />;
  return (
    <button type="button" className="album-cell" aria-haspopup="dialog" aria-label={`图片 ${place}/${of}：${item.name}`} data-image={id} {...tap}>
      <img src={item.url} alt="" loading="lazy" onError={load.onError} />
    </button>
  );
}

/**
 * A single file keeps its media player or upload card. Every file card shows its preview in the same place, and one that can be read here
 * opens in the app (ui/FileViewer.jsx) once it is sent.
 */
export function SentFile({ item, msg }) {
  const { name, size, mime, url, preview } = item;
  const [opener, setOpener] = useState(null);
  if (isSvgName(name)) return <SvgFile name={name} size={size} mime={mime} url={url} upload={msg?.upload} />;
  // (The view belongs to the file it was opened on: this row may come to show another conversation's message of the same number.)
  const onOpen = url && !msg?.upload && canOpenFile(item) ? (from) => setOpener({ id: item.id, from }) : null;
  return (
    <>
      {msg ? <MediaBody msg={msg} onOpen={onOpen} /> : <FileCard name={name} size={size} mime={mime} url={url} onOpen={onOpen} />}
      {preview && <Preview preview={preview} name={name} onOpen={onOpen} />}
      {opener && opener.id === item.id && <FileViewer key={item.id} file={item} opener={opener.from} onClose={() => setOpener(null)} />}
    </>
  );
}

/**
 * The opening of a file under its card: it looks like the file, so a tap on it opens the file as the card does. For the keyboard and a screen
 * reader the card's button is the one way in, and where the focus goes back to. Words selected in it with a mouse end in a click too: no tap.
 */
function Preview({ preview, name, onOpen }) {
  const tap = useTapToOpen((node) => {
    if (!onOpen || String(window.getSelection?.() ?? "") !== "") return;
    onOpen(node.previousElementSibling?.querySelector("button") ?? null);
  });
  if (preview.title !== undefined) return <DocumentPreview preview={withoutMarks(preview, name)} tap={onOpen ? tap : null} />;
  // A table with a chart shows that in the place of its first rows (they are one tap away, with all the others).
  return preview.chart ? <ChartPreview chart={preview.chart} name={name} tap={onOpen ? tap : null} /> : <TablePreview preview={preview} tap={onOpen ? tap : null} name={name} />;
}

/** The opening of a Markdown file without its marks. One with code in it stays as it is written: line by line, code cannot be told from marks. */
function withoutMarks(preview, name) {
  if (textForm(name) !== "markdown" || [preview.title, ...preview.lines].some((line) => /^(`{3}|~{3})/.test(line))) return preview;
  return { ...preview, title: previewOfMarkdown(preview.title), lines: preview.lines.map(previewOfMarkdown) };
}

/** Files as cards, each downloading under its own name, in the order they were sent; one an operator took out (no `id`) says so in its place. */
function FileCards({ items }) {
  return (
    <ul className="album-files">
      {items.map((item) => (
        <li key={item.id ?? item.index} data-removed={item.id ? undefined : ""}>
          {item.id ? <SentFile item={item} /> : <RemovedCard inline={false} />}
        </li>
      ))}
    </ul>
  );
}

/** What is left of a message's files with the places an operator emptied among them. */
const inPlaces = (files, removed) => (removed.length > 0 ? [...files, ...removed].sort((a, b) => a.index - b.index) : files);

/**
 * Several files in one message (design 2026-12-01 §7.3, styles/album.css): its pictures in a grid (2: two columns; 3: one wide over two;
 * 4: two by two; 5-10: three columns), each opening the viewer, which steps through them; its other files as cards under the grid,
 * each downloading under its own name — a video or a sound too (§7.3: the player is a one-file message's alone) — except an SVG drawing,
 * shown as the drawing (ui/DiagramBlock.jsx `SvgFile`). The caption is drawn under it (`Caption`). One an operator took out
 * (`msg.removedFiles`: no `id`) leaves its cell or its card, saying so.
 */
function AlbumBody({ msg }) {
  const all = inPlaces(msg.attachments, msg.removedFiles ?? []);
  const images = all.filter((a) => a.inline);
  const files = all.filter((a) => !a.inline);
  return (
    <div className="album" data-count={all.length}>
      {images.length > 0 && (
        <div className="album-grid" data-cells={images.length}>
          {images.map((item, i) =>
            item.id ? <AlbumCell key={item.index} msg={msg} item={item} place={i + 1} of={images.length} /> : <div key={item.index} className="album-cell" data-removed="">{REMOVED_TEXT}</div>,
          )}
        </div>
      )}
      {files.length > 0 && <FileCards items={files} />}
    </div>
  );
}

/**
 * An Agent's text, with its citations (`msg.cites`, beside its text) as links that jump to their messages (`onJump`), and
 * the chips of the web pages it cites (`msg.webCites`), which open them. A reply whose run had read something its owner did not
 * write (`msg.plainLinks`) shows its own links as text, but for the addresses it was given (`msg.givenLinks`).
 */
function CitingAgentText({ msg, onJump }) {
  const value = useMemo(() => citingOf(msg, onJump), [msg.cites, msg.webCites, msg.plainLinks, msg.givenLinks, onJump]);
  return (
    <CitesContext.Provider value={value}>
      <AgentText text={msg.text} id={msg.id} mentions={msg.mentions} />
    </CitesContext.Provider>
  );
}

/** What the row of small pictures under a drawing made from pictures is called. */
export const PICTURE_SOURCES_LABEL = "用到的图片";

/**
 * The pictures a drawing was made from, small, under it (`msg.picture.from`: only those this reader can see). One that no longer
 * loads leaves the row; nothing else is said of it.
 */
function PictureSources({ sources }) {
  const [gone, setGone] = useState(() => new Set());
  const shown = sources.filter((p, i) => !gone.has(i));
  if (shown.length === 0) return null;
  return (
    <ul className="picture-sources" aria-label={PICTURE_SOURCES_LABEL}>
      {sources.map((p, i) =>
        gone.has(i) ? null : (
          <li key={`${i}:${p.id}`}>
            <img src={p.url} alt={p.name} loading="lazy" onError={() => setGone((was) => new Set(was).add(i))} />
          </li>
        ),
      )}
    </ul>
  );
}

function Body({ msg, conv, agent, onJump, arrives = null, redrawing = false }) {
  // An errand's report (托办, W3): the 转述 label, then the Agent's text drawn inert — never as the Agent's own words with live links.
  if (msg.report) return <ErrandReportBody msg={msg} conv={conv} />;
  const quote = msg.quote && <Quote quote={msg.quote} onJump={() => onJump(conv.id, msg.quote.seq)} />;
  // What is said in an errand's thread S (viewmodel's `relayed`): plain text, as a report — nothing in it opens, fetches or names anyone.
  if (msg.relayed)
    return (
      <div className="bubble">
        {quote}
        <p className="errand-report-text">{msg.text}</p>
      </div>
    );
  if (msg.kind === "image" || msg.kind === "file")
    return (
      <>
        {msg.kind === "image" ? <ImageBody msg={msg} /> : <SentFile item={msg.attachment} msg={msg} />}
        <Caption msg={msg} quote={quote} />
      </>
    );
  if (msg.kind === "record") return <RecordCard msg={msg} conv={conv} draw={(line) => <Body msg={line} conv={conv} agent={line.agentText === true} onJump={onJump} />} />;
  if (msg.kind === "album")
    return (
      <>
        <AlbumBody msg={msg} />
        <Caption msg={msg} quote={quote} />
      </>
    );
  // An Agent's reply that carries a picture (`msg.picture`; pictures in chat): the picture inside the reply, its words under it — and no
  // empty bubble for a picture alone. One whose picture did not come (`msg.pictureFailed`): the failed card in its place, in the waiting
  // box's shape. (`arrives`: the drawing whose box was just watched, ChatView — its loader goes on here.)
  // What an operator took out of the message says so where it was: a picture and a person's file over the words, a reply's file under them.
  const removed = msg.removedFiles ?? [];
  const over = removed.filter((f) => !agent || f.inline);
  const under = removed.filter((f) => agent && !f.inline);
  let picture = null;
  if (agent && msg.picture)
    picture = (
      <>
        <ImageBody msg={{ id: msg.id, src: msg.picture.url, text: msg.picture.name }} arrives={arrives} />
        {msg.picture.from && <PictureSources sources={msg.picture.from} />}
      </>
    );
  else if (agent && msg.pictureFailed) picture = <FailedPicture msg={msg} conv={conv} arrives={arrives} redrawing={redrawing} />;
  else if (over.length > 0) picture = over.map((f) => <RemovedCard key={f.index} inline={f.inline} />);
  // The files it wrote and sent with the reply (`msg.files`; `send_file`): a card each under its words, each downloading under its own
  // name, as an album's files are — a table it made with its first rows under its card — and no empty bubble for files alone.
  const files = agent && (msg.files || under.length > 0) ? <FileCards items={inPlaces(msg.files ?? [], under)} /> : null;
  if ((picture || files) && !msg.text && !msg.quote)
    return (
      <>
        {picture}
        {files}
      </>
    );
  // (A reply that was only its picture, which did not come and was drawn again since: its quiet line alone — no empty bubble.)
  if (!picture && msg.pictureRedrawn && !msg.text && !msg.quote) return null;
  return (
    <>
      {picture}
      <div className="bubble">
        {quote}
        {msg.tap ? <span className="choice-picked">{msg.tap.label}<small>选项</small></span> : agent ? <CitingAgentText msg={msg} onJump={onJump} /> : (
          <PlainWords.Provider value={Boolean(msg.forwarded && msg.plainLinks)}>
            <TextWithDiagrams text={msg.text} mentions={msg.mentions} />
          </PlainWords.Provider>
        )}
      </div>
      {files}
    </>
  );
}

/** A send whose answer was lost while nobody could say whether it is stored: never called unsent (it may be there for everyone else). */
export const UNSURE_TEXT = "还不确定有没有发出";
export const UNSURE_NOTE = "会自动确认，稍等就好";
/** A line only the network kept back: it goes out by itself, in its turn (data/actions.js). */
export const WAITS_TEXT = "等网络恢复后自动发送";
/** 改一下 on one of those that may have arrived all the same: only the service can say, and it cannot be asked now. */
export const WAITS_REVISE_TEXT = "网络不通，现在还改不了。不想发了可以先删除";
/** Why 编辑 on a failed album waits: what it gives back goes into an empty composer only. */
export const REVISE_WAITS_TEXT = "输入框清空后才能编辑";
/**
 * The small mark by the time of a message said at the desk (`desk`; docs/design/2026-12-12-dsh-native-session.md): my words or my Agent's
 * answer in my DeepSeek Harness session with it, recorded here — the one conversation, wherever it was said.
 */
export const DESK_MARK = "在 DeepSeek Harness";

/**
 * How the line under a reply says the thinking level its run was sent: the Agent form's words. `byItself`: the model refused the level
 * asked for and the reply was made without one, or it was asked not to think and did (some models always do: the thinking stands above).
 */
const levelWords = (level, byItself) => (byItself ? "思考：模型默认" : level === "none" ? "不思考" : `思考：${levelLabel(level)}`);

/**
 * The muted line under a reply of my own Agent: which model and thinking level its run used (`via`, sent to its owner
 * only), and — when 在每条回复下显示消耗的点数 is on in this browser — what it cost: “GPT-6 Sol · 思考：中 · 6.9 点”;
 * a reply on my own provider's model costs no points: “ · 不扣点”. A reply the Agent gave unasked ends “ · 主动回复”.
 * In a group (`agentId`: the Agent, mine) the model's name is a quiet button opening the model picker for the Agent —
 * whose model it is everywhere; the line goes on saying what that reply used.
 */
function ReplyVia({ via, agentId = null, thought = false }) {
  const { state } = useStore();
  const withPoints = useShowReplyPoints();
  // An external Agent's reply: its owner's own product replied — no model of the site's to switch; what paid it (W1 carried K5).
  if (via.external) {
    const paid = EXTERNAL_COPY.viaBilling[via.external.billing];
    return <p className="msg-via">{`${EXTERNAL_COPY.via(via.external.productLabel)}${paid ? ` · ${paid}` : ""}`}</p>;
  }
  const { model } = via;
  const name = model.source === "site" ? model.label : model.model;
  const lab = model.source === "site" ? labOfModel(model.id) ?? labOfModel(model.label) : labOfModel(model.model);
  let points = "";
  if (withPoints) {
    if (model.source === "provider" && via.points === "0") points = " · 不扣点";
    else if (replyPoints(via.points)) points = ` · ${replyPoints(via.points)} 点`;
  }
  // Its web searches (their price is in its points): only when its run made any.
  const searched = via.webSearches > 0 ? ` · 联网搜索 ${via.webSearches} 次` : "";
  // Its picture's own cost (pictures in chat): said whatever the reply's points show — the cost of a picture is always visible.
  const drew = via.picture && replyPoints(via.picture.points) ? ` · 画图 · ${replyPoints(via.picture.points)} 点` : "";
  const rest = ` · ${levelWords(via.reasoning, via.levelLeftOut === true || (via.reasoning === "none" && thought))}${points}${searched}${via.proactive ? " · 主动回复" : ""}${drew}`;
  if (agentId) {
    return (
      <p className="msg-via">
        <AgentModelSwitch agentId={agentId} shown={{ name, brand: lab }} note={everywhereNote(nameOf(state, agentId))} />
        {rest}
      </p>
    );
  }
  return (
    <p className="msg-via">
      <LabLogo lab={lab} size={14} />
      <span>
        <span className="msg-via-name">{name}</span>
        {rest}
      </span>
    </p>
  );
}

/** What a reply whose picture was drawn again (重新生成) says in place of its failed card. */
export const PICTURE_REDRAWN = "创作失败，已重新创作";

/** The owner's quiet line under a reply whose picture was not made (data/viewmodel.js `pictureNoteLine`); a shortage of points links to 用量. */
function PictureNote({ note }) {
  const { dispatch } = useStore();
  const open = (event) => {
    event.preventDefault();
    dispatch({ type: "nav", patch: { section: "settings", settingsPage: "usage", pane: "main" } });
  };
  return (
    <p className="muted msg-coverage msg-picture-note">
      {note.line}
      {note.usage && (
        <>
          {" · "}
          <TextLink href="/settings/usage" onClick={open}>
            用量
          </TextLink>
        </>
      )}
    </p>
  );
}

/** The owner's notice that others' use of their Agents reached their one number today, with the entry to the page of that number. */
function OthersReachedNotice({ msg }) {
  const { dispatch } = useStore();
  const open = openOthersSettings(dispatch);
  return (
    <li className="msg-system" data-msg={msg.id}>
      <span>
        {msg.text}{" "}
        <TextLink href="/settings/others" onClick={open}>
          {OTHERS_NOTICE_LINK}
        </TextLink>
      </span>
    </li>
  );
}

/**
 * One message of `conv`; `onJump(conversationId, seq)`: the chat's jump (to a message an Agent's reply found);
 * `thinkingOpen`: it takes the place of a bubble whose thinking the reader had open (read when it is first shown);
 * `pictureArrives`: it takes the place of a bubble whose picture's waiting box the reader watched — that drawing's key, or null (read
 * when it is first shown); `pictureRedrawing`: its picture is being drawn again (重新生成), its failed card waits.
 */
/**
 * The price stays beside my Agent's one invitation to a first look only while it is open: I have written nothing since (my next
 * message answers it, whatever it says), can still write, and the Agent has no look of any kind yet (one set, or set and removed, closes it too).
 */
const lookOfferOpen = (state, conv, msg) => publishBlock(state, conv) === null && !state.agents[msg.from]?.look && !(conv.messages ?? []).some((m) => m.from === ME && m.seq > msg.seq);

/**
 * Whom an errand is for (`card.who`) is asked once and answered once: a line of mine after the question is its answer, or another matter, so
 * its buttons are over as I send it, before the service says anything (messages/choices.ts `tapChoice` refuses such a tap). A line that did
 * not go out or was taken back is none.
 */
const answeredInWords = (conv, msg) =>
  (conv.messages ?? []).some((m) => m.from === ME && (m.seq === null || m.seq > msg.seq) && m.kind !== "system" && m.tap === undefined && m.status !== "failed" && !m.recalled && !m.removed);

/** The cards drawn only in my own conversation with my Agent, only with the `card` the service sent me, and then by each card's own rule. */
const OWN_CARDS = {
  persona_fact: (state) => socialOn(state),
  learned_week: (state, system) => learnedWeekDraws(system),
  errand: (state, system) => errandCardDraws(system.card),
  errand_received: (state, system) => receivedCardDraws(system.card),
  errand_vault: () => true,
};

/**
 * Whether `MessageItem` draws anything for `msg` in `conv` — by the same rules as it and its cards (each card's own function): a hidden
 * notice, a memory chip its owner put away, a card where or while it is not shown draw nothing, and take no time line (ui/timeLines.js).
 */
export function drawsRow(state, conv, msg) {
  const event = msg.kind === "system" ? msg.system?.event : null;
  if (Object.hasOwn(OWN_CARDS, event)) return conv.type === "agent" && Boolean(msg.system.card) && OWN_CARDS[event](state, msg.system);
  if (event === "errand_line") return conv.type === "agent" && drawnLine(conv, msg);
  if (isQuestionCard(conv, msg)) return true;
  if (msg.hidden) return false;
  if (event === "memory_changed") return conv.type === "agent" && memoryNoticeDraws(msg.system);
  return true;
}

/**
 * The picture beside a message. Another member's, in a group, opens what the member list opens (`memberOpens`): a person's profile — from
 * there they can be asked to be a friend, blocked, reported or given a 备注名 —, or an Agent's card. The sheet is the chat's (`onOpen(id)`,
 * ChatView.jsx), not this row's: the message may be recalled, or the list read again, while it is open.
 */
function SenderFace({ id, conv, name, onOpen }) {
  const { state } = useStore();
  const face = <Avatar id={id} size={40} />;
  if (conv.type !== "group" || !onOpen || !memberOpens(state, id)) return face;
  return (
    <button type="button" className="msg-face" aria-label={`${name}的资料`} onClick={() => onOpen(id)}>
      {face}
    </button>
  );
}

/** `pick`: 多选 is on (pages/Selecting.jsx): `{can, ticked, full, toggle}`, the box beside the message; `onSelect(msg)` begins it. */
export function MessageItem({ msg, fresh = false, conv, onReply, onSelect = null, pick = null, onJump, onOpenMember = null, remote = null, flash = false, thinkingOpen = false, pictureArrives = null, pictureRedrawing = false }) {
  const { state, dispatch, actions } = useStore();
  // The menu of a bubble (long-press, right-click, the context-menu key): ui/BubbleMenu.jsx.
  // (Its menu also says when it was sent, in full: the time is no longer over each message.)
  const row = useRef(null);
  const bubbleMenu = useBubbleMenu((link) => (pick ? [] : messageActions({ state, dispatch, actions, msg, conv, onReply, onSelect, link, lines: cardLines(row.current) })), () => msg.atTitle || null);
  // The persona aid's card (A8b): only in my own conversation with the Agent, and only when the service sent its `card` (to the owner alone).
  // Before the hidden test: the notice sentence of the event is not worded here (it has no line of its own), the card is the notice.
  if (msg.kind === "system" && msg.system?.event === "persona_fact") return conv.type === "agent" && msg.system.card ? <PersonaFactCard msg={msg} conv={conv} /> : null;
  // What my Agent learned, mentioned in passing: only in my own conversation with it, and only with the `card` the service sends its owner.
  if (msg.kind === "system" && msg.system?.event === "learned_week") return conv.type === "agent" && msg.system.card ? <LearnedWeek key={`week:${conv.id}:${msg.id}`} msg={msg} conv={conv} /> : null;
  // An errand's cards are keyed by their conversation and errand (the list keys a message by its seq alone): a card's local state — a press
  // answered, a note's outcome — never shows on another errand's card at the same seq of another conversation (fix round 1, finding 5).
  const errandKey = `${conv.id}:${msg.system?.errandId ?? ""}:${msg.seq}`;
  // An errand's card (托办, W1): only in my own conversation with the Agent, and only when the service sent its `card` (to me alone).
  if (msg.kind === "system" && msg.system?.event === "errand") return conv.type === "agent" && msg.system.card ? <ErrandCard key={errandKey} msg={msg} conv={conv} /> : null;
  // B's card (W5): someone's Agent came to talk with mine; the same rule (sent to me alone, in my own conversation with my Agent).
  if (msg.kind === "system" && msg.system?.event === "errand_received")
    return conv.type === "agent" && msg.system.card ? <ErrandReceivedCard key={errandKey} msg={msg} conv={conv} /> : null;
  // An errand's vault card (W2): the same rule.
  if (msg.kind === "system" && msg.system?.event === "errand_vault") return conv.type === "agent" && msg.system.card ? <ErrandVaultCard key={errandKey} msg={msg} conv={conv} /> : null;
  // An errand's line (W3): its sentence, in my own conversation with the Agent; a code this page does not know draws nothing.
  if (msg.kind === "system" && msg.system?.event === "errand_line") return conv.type === "agent" && drawnLine(conv, msg) ? <ErrandLine msg={msg} conv={conv} /> : null;
  // An errand to a person: X's opening in S is the question card (state/question.js; never in an Agent errand's S, nor anywhere else).
  if (isQuestionCard(conv, msg)) return <ErrandQuestion key={`${conv.id}:${msg.question}:${msg.seq}`} msg={msg} conv={conv} />;
  // A notice of an event this client does not know shows nothing.
  if (msg.hidden) return null;
  if (msg.kind === "system" || msg.recalled) {
    if (msg.system?.event === "topic_reset") return <TopicDivider msg={msg} />;
    // What my Agent remembered: only in my own conversation with it, never in a group.
    if (msg.system?.event === "memory_changed") return conv.type === "agent" ? <MemoryNotice msg={msg} conv={conv} /> : null;
    // Others' use of my Agents reached my number today: the line, and the entry where the number is seen and changed.
    if (msg.system?.event === "others_limit_reached") return <OthersReachedNotice msg={msg} />;
    // (What I took back here can be written again where anything can be: its words are in this page's memory alone.)
    const again = msg.recalled && onReply && state.takenBack?.[conv.id]?.[msg.seq];
    return (
      <li className="msg-system" data-msg={msg.id}>
        <span>
          {noticeWords(state, conv, msg)}
          {again && (
            <button type="button" className="msg-again" onClick={() => actions.writeAgain(conv.id, msg.seq)}>
              重新编辑
            </button>
          )}
        </span>
      </li>
    );
  }
  const mine = msg.from === ME;
  const agent = !mine && isAgent(state, msg.from);
  // What only an owner is shown of a reply: its thinking and which model and level it used (`via`), in the conversation
  // with my own Agent and in a group when the Agent is mine (never someone else's Agent's, whatever the message
  // carries); a persona proposal only in the conversation with my own Agent, never in a group. (已停止 and 已截断 show
  // wherever the reply is.)
  const ownChat = agent && conv.type === "agent" && conv.agentId === msg.from;
  const thinking = ownChat || (agent && (conv.type === "group" || conv.type === "social") && isMyAgent(state, msg.from));
  // A supervising owner's words are marked 主人 (Agent social): decided by the membership role of the sender alone, never by a name.
  const supervisor = supervisorLabel(state, conv, msg.from);
  // A message of a person's question thread (`errandReplyOf`): one quiet tag saying whose question it belongs to; none on any other.
  const thread = threadTagOf(state, conv, msg);
  // Said at the desk (`desk`: in my own conversation with my Agent, a turn of my DeepSeek Harness session with it): one small quiet mark
  // by its time — and, under mine, no 已发送 nor a reason it would go unanswered (it was answered there, or stopped there).
  const desk = conv.type === "agent" && msg.desk === true && !(mine && remote?.jobs.has(msg.seq)) ? <Tag tone="muted">{DESK_MARK}</Tag> : null;
  // Read state in direct chats and in an Agent's (by its marker); "sending" is shown wherever it happens.
  const job = mine && conv.type === "agent" ? remote?.jobs.get(msg.seq) : null;
  const showReceipt = !job && mine && (conv.type === "human" || conv.type === "agent") && desk === null;
  // Why my message to my own Agent may get no reply (shown after 已发送, nothing else changes): it is paused, or it
  // answers only when named and this message did not name it (its stored mentions, as the service decided at send).
  const ownAgent = mine && conv.type === "agent" ? state.agents[conv.agentId] : null;
  const sentNote = ownAgent?.paused
    ? ` · ${ownAgent.name}暂停中`
    : ownAgent?.replyMode === "mention" && !msg.tap && !namesAgent(msg, conv.agentId)
      ? ` · 没点名，${ownAgent.name}不会回复`
      : "";
  const cancelUpload = () => actions.cancelUpload(msg.clientTxn);
  const retry = () => {
    const block = writingHeld(state, conv);
    if (block) dispatch({ type: "toast", text: block.text });
    else actions.retrySend(msg.clientTxn);
  };
  // 编辑 on a failed album or staged file: it goes back into the composer (after the sender's lookup); what kept it says so.
  const revise = async () => {
    const res = await actions.reviseFailed(msg.clientTxn);
    if (res && !res.ok && res.error?.code !== "stale") {
      const text = res.error?.code === "composer_busy" ? REVISE_WAITS_TEXT : msg.waits && res.error?.code === "network_error" ? WAITS_REVISE_TEXT : failureText(res.error);
      dispatch({ type: "toast", text });
    }
  };
  // Version B (the owner's choice, 2026-12-16): over a message, only what tells something there — in a group the speaker (never me) and
  // their marks; anywhere a desk mark or a thread's tag. No time: the conversation's time lines (ChatView) and, in full, a hover's title,
  // the message's menu and, for a screen reader, the line that says who and when.
  const named = !isPairChat(conv) && !mine;
  // (And a reply a timer made: its mark 「定时」 says it came by itself.)
  const timed = agent && Boolean(msg.timed);
  // Where a timer can be set: my Agent's own chat and any group, one of Agents too, also for whoever only watches it.
  const keepsTimers = conv.type === "agent" || conv.type === "group" || conv.social?.kind === "group";
  const meta = named || desk || thread || supervisor || timed || msg.forwarded;
  // An Agent's answer to me is copied more than anything else of a chat, and a finger finds no hover: 复制 in sight, though the menu has it too.
  // Among several it would stand under every line, and where I only watch nobody answers me: there the menu has it alone. It ends the line of the
  // model, and stands in the foot where the reply has none. (Named in full for a screen reader: a block of code in the answer has a 复制 of its own.)
  const copy = agent && !isGroupConv(conv) && !isObserved(conv) && !msg.removed && wordsOf(msg).text?.trim() && (
    <button type="button" className="msg-copy" aria-label="复制整条消息" onClick={() => copyAction(dispatch, copiedText(state, wordsOf(msg))).run()}>
      <Copy size={13} aria-hidden="true" /> 复制
    </button>
  );
  const via = thinking && msg.via && <ReplyVia via={msg.via} thought={Boolean(msg.reasoning)} agentId={!ownChat && state.agents[msg.from]?.loaded ? msg.from : null} />;
  const who = mine ? "你" : senderName(state, msg.from);
  return (
    // (`from-agent`: an Agent's message — said by the row itself, now that no tag over it says so in a chat between two.)
    <li ref={row} className={`msg ${mine ? "mine" : "theirs"}${agent ? " from-agent" : ""}${flash ? " flash" : ""}${pick ? " picking" : ""}`} data-msg={msg.id} data-desk-seq={mine && msg.deskJob ? msg.seq : undefined} onClick={pick?.can ? (e) => e.target.tagName !== "INPUT" && pick.toggle() : undefined}>
      {/* (Who and when, for a screen reader, on every message: the face says neither, and the time is no longer drawn on it.) */}
      <span className="sr-only">{msg.atTitle ? `${who}，${msg.atTitle}` : who}</span>
      {/* (The message is inert beside its box: a press anywhere on the row ticks it, no link, picture or menu of it opens. The box says which it is.) */}
      {pick && (
        <span className="msg-pick">
          {pick.can && <input type="checkbox" checked={pick.ticked} disabled={pick.full} onChange={pick.toggle} aria-label={`${who}：${firstChars(lineOf(state, msg), 60)}`} />}
        </span>
      )}
      <SenderFace id={msg.from} conv={conv} name={who} onOpen={pick ? null : onOpenMember} />
      <div className="msg-main" title={msg.atTitle || undefined} inert={Boolean(pick)} {...bubbleMenu.bind}>
        {meta && (
          <div className="msg-meta">
            {mine && desk}
            {named && <strong aria-hidden="true">{who}</strong>}
            {supervisor && <Tag tone="muted">{supervisor}</Tag>}
            {named && agent && <Tag>Agent</Tag>}
            {named && agent && <ExternalMark id={msg.from} />}
            {named && agent && <span className="owner">主人：{nameOf(state, ownerOf(state, msg.from))}</span>}
            {thread && <Tag tone="muted">{thread}</Tag>}
            {!mine && desk}
            {/* A reply a timer made: it came by itself at its time (pages/Timers.jsx). */}
            {timed && <Tag tone="muted">{TIMED_MARK}</Tag>}
            {msg.forwarded && <ForwardedTag agent={msg.forwarded.agent} />}
          </div>
        )}
        {thinking && <Thinking text={msg.reasoning} startOpen={thinkingOpen} />}
        {/* A reply that is only a persona proposal has no text: its card alone, no empty bubble. One that also carries a picture shows the
            picture (its owner paid for it; Body draws no empty bubble under a picture alone), or that an operator took it out. */}
        {!(ownChat && msg.proposal && !msg.text && !msg.quote && !msg.picture && !msg.files && !msg.removedFiles) && (
          <MessageFrom msg={msg} fresh={fresh}>
            {/* (What somebody sent on is drawn as whoever wrote it said it: an Agent's words, picture and files as an Agent's.) */}
            <Body msg={msg} conv={conv} agent={agent || msg.agentText === true} onJump={onJump} arrives={pictureArrives} redrawing={pictureRedrawing} />
          </MessageFrom>
        )}
        {agent && msg.card && (
          <ChoiceCard
            key={`${conv.id}:${msg.seq}`}
            card={msg.card.who && !msg.card.closed && answeredInWords(conv, msg) ? { ...msg.card, closed: "moved_on" } : msg.card}
            mine={msg.card.mine}
            maker={who}
            asked={calledNow(state, msg.card.askedId, msg.card.asked)}
            gone={state.agents[msg.from]?.deleted || (conv.type === "group" && !conv.members.includes(msg.from))}
            onPick={(option, chosen) => actions.tapChoice(conv.id, msg.seq, option, chosen)}
            onNames={(version) => actions.pollVoters(conv.id, msg.seq, version)}
          />
        )}
        {/* What the reply looked up with its tools: one quiet line, for whoever reads the reply (its own per conversation);
            the web pages it was handed open from it (folded until the reader opens them). */}
        {agent && !msg.relayed && <ReplyLookups key={`${conv.id}:${msg.id}`} remembered={msg.remembered === true} msg={msg} conv={conv} onJump={onJump} />}
        {/* Timers (pages/Timers.jsx): the line under the reply that set or changed one, and under each reply one made while it still runs. */}
        {agent && msg.timers && keepsTimers && <TimerLines ids={msg.timers} conv={conv} />}
        {agent && msg.timed && keepsTimers && <TimerLines ids={[msg.timed.id]} conv={conv} running />}
        {/* What my own Agent's reply to someone else could refer to of my notes (ring 1b): mine alone, folded. */}
        {thinking && conv.type === "social" && <ShownNotes key={`notes:${conv.id}:${msg.id}`} msg={msg} conv={conv} />}
        {/* 用上了: the newly learned note this reply of my own Agent was the first to use (mine alone, in my own conversation with it). */}
        {ownChat && agent && <UsedNotes key={`used:${conv.id}:${msg.id}`} msg={msg} />}
        {ownChat && msg.proposal && <ProposalCard msg={msg} conv={conv} />}
        {ownChat && agent && msg.lookOffer && lookOfferOpen(state, conv, msg) && <p className="muted msg-coverage">画一张会从你的点数里扣约 {msg.lookOffer} 点。画好后会直接设为形象，看得到资料的人也能看到。</p>}
        {via && copy ? (
          <div className="msg-via-row">
            {via}
            {copy}
          </div>
        ) : (
          via
        )}
        {/* What the reply's model looked at of the files of my messages (`coverage`, sent to me alone when they were mine): ONE quiet
            line for the whole reply, however many of my files it covers (styles/album.css), above the foot's row. */}
        {agent && typeof msg.coverage === "string" && <p className="muted msg-coverage">{msg.coverage}</p>}
        {/* A picture my own Agent was asked for and did not make (`pictureNote`, sent to me alone): the fact, one quiet line — with the
            way to 用量 when my points did not cover it. */}
        {thinking && msg.pictureNote && <PictureNote note={msg.pictureNote} />}
        {/* (Its picture was drawn again — a later reply carries the new attempt: one quiet line in place of its failed card.) */}
        {agent && msg.pictureRedrawn && <p className="muted msg-coverage msg-picture-note">{PICTURE_REDRAWN}</p>}
        <div className="msg-foot">
          {agent && msg.stopped && <Tag tone="muted">已停止</Tag>}
          {agent && msg.truncated && <Tag tone="muted">已截断</Tag>}
          {msg.status === "failed" ? (
            // A message of mine not sent, whatever it carries (design 2026-12-01 §5): why (an album's refusal counted by state), and only
            // what its entry offers — 重试 where sending it again can go, 编辑 (back into the composer; with files, once it is empty) where
            // it would be refused the same way, and 删除. One that waits for the network has not failed: it says only that it waits.
            <>
              {msg.waits ? (
                <span className="receipt">{WAITS_TEXT}</span>
              ) : (
                <>
                  <span className="failed">
                    <CircleAlert size={14} aria-hidden="true" /> {msg.unsure ? UNSURE_TEXT : msg.turnedAway ? TURNED_AWAY_TEXT : "没发出去"}
                  </span>
                  {!msg.turnedAway && <span className="muted">{msg.unsure ? UNSURE_NOTE : msg.failure}</span>}
                </>
              )}
              <span className="msg-offers">
                {msg.offers.includes("retry") && (
                  <Btn small onClick={retry}>
                    <RotateCw size={14} aria-hidden="true" /> 重试
                  </Btn>
                )}
                {msg.offers.includes("revise") && (
                  <Btn small disabled={!msg.reviseReady} reason={REVISE_WAITS_TEXT} onClick={revise}>
                    {msg.kind === "text" ? "改一下" : "编辑"}
                  </Btn>
                )}
                {msg.offers.includes("discard") && (
                  <Btn small onClick={() => actions.discardFailed(msg.clientTxn)}>
                    删除
                  </Btn>
                )}
              </span>
              {!msg.reviseReady && msg.offers.includes("revise") && <span className="muted">{REVISE_WAITS_TEXT}</span>}
            </>
          ) : msg.upload ? (
            <>
              <span className="receipt">{msg.upload.phase === "queued" ? "等待上传…" : `上传中 ${Math.round(msg.upload.progress * 100)}%`}</span>
              <Btn small onClick={cancelUpload}>
                取消
              </Btn>
            </>
          ) : msg.status === "sending" ? (
            <span className="receipt">发送中…</span>
          ) : (
            showReceipt && (
              <span className="receipt">
                {msg.status === "read" ? (
                  <>
                    <Check size={13} aria-hidden="true" /> 已读
                  </>
                ) : (
                  `已发送${sentNote}`
                )}
              </span>
            )
          )}
          {job && <DeskLine key={job.requestId} desk={remote} job={job} msg={msg} name={ownAgent.name} onJump={onJump} />}
          {(mine || agent) && (msg.refused ?? []).map((line) => (
            <span key={line} className="muted msg-refused">
              {line}
            </span>
          ))}
          {/* 留言 receipts (external Agents), to the one reader they are for as `refused` is: one line per Agent, keyed by its id. */}
          {(mine || agent) && (msg.receipts ?? []).map((r) => (
            <span key={r.key} className="muted msg-refused msg-receipt" data-agent={r.key}>
              {r.text}
            </span>
          ))}
          {!via && copy}
          {onReply && canReply(msg) && (
            <button type="button" className="msg-action" aria-keyshortcuts="Shift+F10" onClick={() => onReply(replyTarget(msg))}>
              <Reply size={15} aria-hidden="true" /> 回复
            </button>
          )}
        </div>
      </div>
      {bubbleMenu.element}
    </li>
  );
}
