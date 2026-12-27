// A picture made from source, in a message (design 2026-12-10, slice 2): a closed `mermaid` or `svg` fence — in an Agent's rendered text
// (ui/Markdown.jsx) and in a person's text alike (`TextWithDiagrams`: it is how a message is shown, not who wrote it) — and an `.svg`
// file (`SvgFile`). Safe by construction, not by cleaning: whatever the source holds, it is only ever shown through an <img> whose
// source is a blob of SVG (`image/svg+xml`). A picture cannot run script, load anything from the network or reach the page — the
// browser's own rules for images, the same reason an uploaded SVG is never shown inline — and nothing of the source, or of what Mermaid
// makes of it (ui/mermaidRender.js), is ever put into the page as markup: no innerHTML, no inline <svg>, no <object>, <embed> or <iframe>.
//
// Under the picture: 看代码 (its source, as a code block; 看图 back) and 复制. A tap opens it in the picture viewer, on the surface of the
// page (zoom, save as an .svg). Its box is reserved before it is drawn and fitted to its own shape once known (ui/diagramSource.js
// `diagramBox`). A source that is empty, too big, does not parse or cannot be drawn stays code, with one quiet line: 这段图没画出来 —
// never an error box. A file that cannot be shown stays its file card.
import React, { createContext, useContext, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { CodeBlock, CopyButton } from "./CodeBlock.jsx";
import { Layers, Ratings } from "./DisplayCards.jsx";
import { parseLayers, parseRatings } from "./displayCards.js";
import { FileCard } from "./FileCard.jsx";
import { SingleImageViewer } from "./ImageViewer.jsx";
import { MentionText } from "./MentionText.jsx";
import { useTapToOpen } from "./tapOpen.js";
import { useTheme } from "./theme.js";
import { useGrowOnSize } from "./useGrowOnSize.js";
import { WideTable } from "./WideTable.jsx";
import { DIAGRAM_BOX, SVG_MAX_BYTES, WAITING_BOX, diagramBox, diagramParts, isSvgName, svgPicture } from "./diagramSource.js";
import { MERMAID_LOST, peekMermaid, renderMermaid } from "./mermaidRender.js";
import { useBackAgain } from "./usePictureLoad.js";
import { formatSize } from "../data/viewmodel.js";
import { Download } from "../icons.js";

/** The one line under a block that was not drawn. */
export const DIAGRAM_FAILED = "这段图没画出来";
/** What a drawn block is called (its picture's alt text, the viewer's name for it), and the name it is saved under. */
const ALT = { mermaid: "Mermaid 图", svg: "SVG 图" };
const SAVED_AS = "图.svg";

/**
 * Who sent the message a picture is in, and when (`{ who, at, atTitle, createdAt }`, pages/Messages.jsx): what the viewer's bar says
 * of it, as it says of a sent picture. Null (a reply still being written): the bar names nothing.
 */
export const DiagramFrom = createContext(null);

/** A blob: address for the SVG text, made when it is first shown and given back when the text changes or the picture goes. */
function useBlobUrl(svg) {
  const [held, setHeld] = useState(null);
  useEffect(() => {
    if (!svg) return undefined;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    setHeld({ svg, url });
    return () => URL.revokeObjectURL(url);
  }, [svg]);
  return held?.svg === svg ? held.url : null;
}
/** Whether this page can make a blob: address at all (where it cannot, nothing is drawn: the source stays code). */
const blobs = () => typeof URL.createObjectURL === "function" && typeof Blob === "function";

/** Whether the element has come near the visible part of its message list (once near, it stays so); at once without an observer. */
function useNear(ref) {
  const [near, setNear] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    const node = ref.current;
    if (near || !node) return undefined;
    // (Measured against the message scroller, as a player is: a margin on the viewport would be cut by the scroller's own clipping.)
    const watcher = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { root: node.closest("ol.messages"), rootMargin: "400px 0px" });
    watcher.observe(node);
    return () => watcher.disconnect();
  }, [near]);
  return near;
}

/** A block not drawn: its source as code, and the quiet line. */
function DiagramFailed({ source, hostRef = null }) {
  return (
    <div className="diagram" ref={hostRef}>
      <CodeBlock>
        <code>{source}</code>
      </CodeBlock>
      <p className="diagram-note">{DIAGRAM_FAILED}</p>
    </div>
  );
}

/**
 * The picture of a source, with 看代码 and 复制 under it; `picture` (`{ svg, width, height }`) null while it is being drawn — its box
 * is held. `source` null: not known yet (a file being fetched; no 看代码 then). `alt`: what it is called; `name`: the name it is saved
 * under (and, for a file, shown, `named`), from `saveUrl` (the file's own) or else from the picture itself; `tools`: more under it (a
 * file's 下载); `failed`: what it is when the browser cannot draw it after all (an <img> that fails to load).
 */
function DiagramPicture({ picture, source, alt, name, named = false, saveUrl = null, tools = null, failed, hostRef = null }) {
  const [code, setCode] = useState(false);
  /** The SVG the browser could not draw: its blob is given back, and it is `failed` from then on. */
  const [broken, setBroken] = useState(null);
  const [loaded, setLoaded] = useState(null);
  const [opener, setOpener] = useState(null);
  const failedNow = Boolean(picture) && (!blobs() || broken === picture.svg);
  const url = useBlobUrl(failedNow ? null : picture?.svg ?? null);
  const from = useContext(DiagramFrom);
  const id = `diagram:${useId()}`;
  const tap = useTapToOpen((node) => url && setOpener(node));
  // Its own size, or — an SVG that does not say one — the size the browser gave it once loaded (its default for a picture without one).
  const size = picture?.width ? picture : loaded?.url === url ? loaded : null;
  const box = diagramBox(size) ?? WAITING_BOX;
  // A file keeps its fitted preview. In a fence the labels need the drawing's own scale, even on a phone.
  const width = named ? box.width : size?.width ?? box.width;
  useGrowOnSize(width, box.ratio);
  if (failedNow) return failed;
  const measure = (img) => !picture.width && setLoaded({ url, width: img.naturalWidth, height: img.naturalHeight });
  const image = { id, src: url, text: named ? name : alt, unnamed: !named, surface: true, who: from?.who ?? "", at: from?.at, atTitle: from?.atTitle, createdAt: from?.createdAt };
  return (
    <figure className={named ? "diagram diagram-file" : "diagram"} ref={hostRef}>
      {code ? (
        <CodeBlock copy={false}>
          <code>{source}</code>
        </CodeBlock>
      ) : (
        <WideTable data-diagram-scroll="" style={{ maxHeight: DIAGRAM_BOX.maxHeight }}>
          <button
            type="button"
            className="diagram-open"
            aria-haspopup="dialog"
            aria-label={alt}
            data-image={id}
            data-waiting={url ? undefined : ""}
            disabled={!url}
            style={{ width, aspectRatio: box.ratio, maxWidth: named || !size ? "100%" : undefined }}
            {...tap}
          >
            {url && <img src={url} alt={alt} draggable={false} onLoad={(e) => measure(e.currentTarget)} onError={() => setBroken(picture.svg)} />}
          </button>
        </WideTable>
      )}
      <div className="diagram-tools">
        {named && <span className="diagram-name" data-line="">{name}</span>}
        {source !== null && (
          <>
            <button type="button" className="btn btn-sm" onClick={() => setCode((was) => !was)}>
              {code ? "看图" : "看代码"}
            </button>
            <CopyButton text={source} />
          </>
        )}
        {tools}
      </div>
      {opener && url && (
        <SingleImageViewer
          image={image}
          opener={opener}
          onClose={() => setOpener(null)}
          extra={
            <a className="icon-btn viewer-btn" href={saveUrl ?? url} download={name} aria-label={`下载 ${name}`} title="下载">
              <Download size={20} aria-hidden="true" />
            </a>
          }
        />
      )}
    </figure>
  );
}

/** A fenced SVG: the drawing it is, at once (its text is its file). */
function SvgDiagram({ source }) {
  const picture = useMemo(() => svgPicture(source), [source]);
  const failed = <DiagramFailed source={source} />;
  if (!picture) return failed;
  return <DiagramPicture picture={picture} source={source} alt={ALT.svg} name={SAVED_AS} failed={failed} />;
}

/**
 * A fenced Mermaid diagram: drawn once it comes near the visible part of the list, for the page's theme (ui/mermaidRender.js); its box
 * held meanwhile. When the theme changes it is drawn again, the picture of the old theme shown until the new one is there. Where what it is
 * drawn with did not come it is code, until the connection is back.
 */
function MermaidDiagram({ source }) {
  const { resolved: theme } = useTheme();
  const host = useRef(null);
  const near = useNear(host);
  const key = `${theme}\n${source}`;
  const [held, setHeld] = useState(() => ({ key, source, result: peekMermaid(source, theme) }));
  const result = held.key === key ? held.result : peekMermaid(source, theme);
  useBackAgain(() => setHeld((was) => (was.result === MERMAID_LOST ? { ...was, result: null } : was)));
  useEffect(() => {
    if (result || !near) return undefined;
    let alive = true;
    renderMermaid(source, theme).then((answer) => alive && setHeld({ key, source, result: answer }));
    return () => {
      alive = false;
    };
  }, [key, near, result]);
  const failed = <DiagramFailed source={source} hostRef={host} />;
  // (Until the new theme's picture is there, the old one's: the same shape, nothing moves.)
  const shown = result ?? (held.source === source && held.result && !held.result.failed ? held.result : null);
  if (shown?.failed) return failed;
  return <DiagramPicture picture={shown} source={source} alt={ALT.mermaid} name={SAVED_AS} failed={failed} hostRef={host} />;
}

/** Display cards are React text. Only the two picture languages go through the image path. */
export function DiagramBlock({ kind, source }) {
  if (kind === "ratings") {
    const card = parseRatings(source);
    return card ? <Ratings card={card} source={source} /> : <DiagramFailed source={source} />;
  }
  if (kind === "layers") {
    const card = parseLayers(source);
    return card ? <Layers card={card} /> : <DiagramFailed source={source} />;
  }
  return kind === "mermaid" ? <MermaidDiagram source={source} /> : <SvgDiagram source={source} />;
}

/** The mentions (`[{ id, start, length }]`) that lie wholly between `from` and `to` of a text, as places in that part of it. */
const mentionsWithin = (mentions, from, to) =>
  (Array.isArray(mentions) ? mentions : []).filter((m) => m?.start >= from && m.start + m.length <= to).map((m) => ({ ...m, start: m.start - from }));

/**
 * A person's text: its closed display fences drawn (ui/diagramSource.js `diagramParts`), the rest as ever — plain text with
 * its mentions as tags and its web addresses as links. A mention inside a fence is part of the source (plain text there, as in an Agent's code).
 */
export function TextWithDiagrams({ text, mentions }) {
  const parts = useMemo(() => diagramParts(text), [text]);
  if (!parts) return <MentionText text={text} mentions={mentions} links />;
  return parts.map((part) =>
    part.kind ? (
      <DiagramBlock key={part.start} kind={part.kind} source={part.source} />
    ) : (
      <MentionText key={part.start} text={part.text} mentions={mentionsWithin(mentions, part.start, part.start + part.text.length)} links />
    ),
  );
}

/**
 * A file: an `.svg` within SVG_MAX_BYTES, once sent, is fetched (it is served as a download, so its bytes are read here and shown as
 * any picture made from source) and shown as the drawing, with its name and 下载 under it; anything else — and one that cannot be
 * fetched, is not an SVG or cannot be drawn — is its file card (ui/FileCard.jsx), as before. One that did not come is asked for again when the
 * connection is back.
 */
export function SvgFile({ name, size, mime = null, url = null, upload = null }) {
  const showable = isSvgName(name) && Boolean(url) && !upload && Number.isFinite(size) && size <= SVG_MAX_BYTES && blobs();
  const [fetched, setFetched] = useState(null);
  const [asked, ask] = useReducer((n) => n + 1, 0);
  useBackAgain(() => fetched?.lost && ask());
  useEffect(() => {
    if (!showable) return undefined;
    const stop = new AbortController();
    fetch(url, { credentials: "same-origin", signal: stop.signal })
      .then((response) => (response.ok ? response.text() : null))
      .then((text) => setFetched({ url, text, picture: typeof text === "string" ? svgPicture(text) : null }))
      .catch(() => !stop.signal.aborted && setFetched({ url, text: null, picture: null, lost: true }));
    return () => stop.abort();
  }, [showable, url, asked]);
  const card = <FileCard name={name} size={size} mime={mime} url={url} upload={upload} />;
  if (!showable) return card;
  const known = fetched?.url === url ? fetched : null;
  if (known && !known.picture) return card;
  const save = (
    <a className="btn btn-sm" href={url} download={name} aria-label={`下载 ${name}，${formatSize(size)}`}>
      <Download size={14} aria-hidden="true" /> 下载
    </a>
  );
  return <DiagramPicture picture={known?.picture ?? null} source={known?.text ?? null} alt={name} name={name} named saveUrl={url} tools={save} failed={card} />;
}
