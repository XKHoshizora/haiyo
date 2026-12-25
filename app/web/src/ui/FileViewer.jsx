// A file opened inside the app (design 2026-12-22, docs/design/2026-12-22-file-viewer.md): a layer over the whole screen, a bar with ←, the
// file's name and 下载, and the content under it. A workbook, a Word file, slides and a text are the beginning of what the service's reader
// says of them (data/fileText.js); a PDF is drawn page by page (ui/pdfDocument.js, loaded when a PDF is first opened). Whatever goes wrong, the
// person is told one plain thing and can download. Nothing of a file is ever set as HTML: it is React text and table cells, and a Markdown or
// Word file is drawn by what draws an Agent's text (ui/AgentText.jsx), its links as their words and their hosts: nothing in a file opens anything.
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { attachmentText } from "../api/routes.js";
import { fileTextView } from "../data/fileText.js";
import { optionalChunk } from "../staleChunk.js";
import { ChevronLeft, Download } from "../icons.js";
import { AgentText, loadMarkdown } from "./AgentText.jsx";
import { CitesContext } from "./cites.jsx";
import { FileName } from "./FileCard.jsx";
import { isReadable, textForm } from "./fileKind.js";
import { useLayer } from "./layers.js";
import { markdownClient } from "./markdownClient.js";
import { MarkdownView } from "./markdownView.jsx";
import { Pills } from "./Pills.jsx";
import { IconBtn } from "./primitives.jsx";

const GOES_ON = "后面还有内容，下载后查看完整文件。";
const BOOK_GOES_ON = "只显示了前一部分，后面的行和工作表下载后查看。";
const NO_PICTURES = "图片和图表在这里不显示，下载后查看。";
const CANNOT_OPEN = "现在打不开，稍后再试，或者下载后查看。";
const NOT_HERE = "这个文件在这里打不开，下载后查看。";
const LOCKED = "这个文件设了密码，下载后打开。";
const NOT_THIS_PAGE = "这一页显示不出来，下载后查看。";

const PDF = "application/pdf";

/**
 * Whether a sent file (`data/viewmodel.js` `attachmentView`) opens here: a PDF, a file of a kind the service can read, or one it did read,
 * whatever its name. (A preview alone does not decide: an Agent's text file has none, nor has a file sent while the reader was busy.)
 */
export const canOpenFile = (file) => file.mime === PDF || Boolean(file.preview) || isReadable(file.name);

/**
 * What is said of a file that did not open: that it has a password; that it never will open here (413 and 422: the service's reader read enough
 * of it to know; pdf.js names its reasons), so that nobody tries again tomorrow; else that it cannot be shown now.
 */
function whyNot(err) {
  if (err?.name === "PasswordException" || err?.code === "encrypted") return LOCKED;
  return err?.name === "InvalidPDFException" || err?.status === 413 || err?.status === 422 ? NOT_HERE : CANNOT_OPEN;
}

/** A file dragged onto the view is not for the chat under it (React hands the view's events on to the message that opened it). */
const stay = (e) => {
  e.preventDefault();
  e.stopPropagation();
};

/** `file`: `{id, name, url, mime}`; `opener`: what was pressed, where the focus goes back to. */
export function FileViewer({ file, opener = null, onClose }) {
  const box = useRef(null);
  const nameId = useId();
  useLayer(box, { onClose, returnTo: () => opener });
  return createPortal(
    <div className="file-view" role="dialog" aria-modal="true" aria-labelledby={nameId} tabIndex={-1} ref={box} onDragOver={stay} onDrop={stay}>
      <header className="file-view-bar">
        <IconBtn label="返回" className="file-view-back" data-autofocus="" onClick={onClose}>
          <ChevronLeft size={24} aria-hidden="true" />
        </IconBtn>
        {/* (Named as a whole: the name is drawn in two parts, and a screen reader would hear a space between them.) */}
        <h2 id={nameId} aria-label={file.name}>
          <FileName name={file.name} />
        </h2>
        <SaveLink file={file} />
      </header>
      {file.mime === PDF ? <PdfFile file={file} /> : <TextFile file={file} />}
    </div>,
    document.body,
  );
}

function SaveLink({ file }) {
  return (
    <a className="btn btn-ghost btn-sm" href={file.url} download={file.name} aria-label={`下载 ${file.name}`}>
      <Download size={14} aria-hidden="true" /> 下载
    </a>
  );
}

/** One plain line about the file, with 下载 beside it. */
function Note({ file, children }) {
  return (
    <p className="file-view-note" role="status">
      <span>{children}</span> <SaveLink file={file} />
    </p>
  );
}

/** What the view leaves out of a file, said before its first line: quietly, under the bar and its 下载. Nothing when nothing is. */
const Hint = ({ says }) =>
  says.some(Boolean) && (
    <p className="file-view-hint" role="status">
      {says.filter(Boolean).join("")}
    </p>
  );

const Loading = () => (
  <p className="file-view-note" role="status">
    加载中…
  </p>
);

const PLAIN_LINKS = Object.freeze({ cites: [], onJump: null, plainLinks: true });
/**
 * A Markdown file, drawn as an Agent's text is. `scroller`: the view's own (the chat's list, under it, would never call this text near).
 * `readable`: its source is a text to read until it is drawn, as a Word file's is only where it cannot be.
 */
const MarkdownFile = ({ text, scroller, readable }) => (
  <MarkdownView listRef={scroller}>
    <CitesContext.Provider value={PLAIN_LINKS}>
      <div className="file-view-text">
        <AgentText text={text} readable={readable} />
      </div>
    </CitesContext.Provider>
  </MarkdownView>
);

/** Whether this page can draw a Markdown: not one with a very large table, say, or where there is no worker. */
const drawable = (markdown) =>
  Promise.all([markdownClient().request(markdown), loadMarkdown()]).then(
    ([answer]) => !answer.plain,
    () => false,
  );

/**
 * The file as the service's reader has it, as what is drawn of it. A Word file whose Markdown cannot be drawn is asked for again without it: one
 * somebody sent comes as its lines, one an Agent made as the same Markdown, which is then a text to read.
 */
async function openText(file, signal) {
  let got = await attachmentText(file.id, { signal, markdown: true });
  let view = fileTextView(got, textForm(file.name));
  let readable = got.kind !== "markdown";
  if (!readable && view.markdown !== undefined && !(await drawable(view.markdown))) {
    got = await attachmentText(file.id, { signal });
    view = fileTextView(got);
    readable = true;
  }
  return { ...view, readable, goesOn: !got.end, pictures: got.pictures === true };
}

function TextFile({ file }) {
  const body = useRef(null);
  const [shown, setShown] = useState(null);
  const [failed, setFailed] = useState(null);
  useEffect(() => {
    // Closing the view ends its request, and with it the read on the service.
    const leaving = new AbortController();
    openText(file, leaving.signal).then(setShown, (err) => leaving.signal.aborted || setFailed(whyNot(err)));
    return () => leaving.abort();
  }, [file.id, file.name]);
  if (failed) return <Note file={file}>{failed}</Note>;
  if (!shown) return <Loading />;
  const pictures = shown.pictures && NO_PICTURES;
  if (shown.sheets) return <Workbook sheets={shown.sheets} hint={<Hint says={[shown.goesOn && BOOK_GOES_ON, pictures]} />} />;
  return (
    <div className="file-view-body" tabIndex={0} role="region" aria-label="文件内容" ref={body}>
      <Hint says={[pictures]} />
      <div className="file-view-paper">
        {shown.markdown !== undefined && <MarkdownFile text={shown.markdown} scroller={body} readable={shown.readable} />}
        {shown.slides
          ? shown.slides.map(({ title, blocks }) => (
              <section key={title}>
                <h3>{title}</h3>
                <Blocks blocks={blocks} />
              </section>
            ))
          : <Blocks blocks={shown.blocks ?? []} />}
      </div>
      {shown.goesOn && <Note file={file}>{GOES_ON}</Note>}
    </div>
  );
}

/** `hint` stands between the tabs and the rows: a sheet the part shown did not reach has no tab, and is missed there. */
function Workbook({ sheets, hint }) {
  const [at, setAt] = useState(0);
  const sheet = sheets[at];
  // (The place of a sheet names it: two of one file may have the same name here.)
  const tabs = useMemo(() => sheets.map(({ name }, i) => [i, name]), [sheets]);
  return (
    <>
      <Pills options={tabs} value={at} onChange={setAt} label="工作表" />
      {hint}
      {/* (Another sheet starts at its own top: a new scroller.) */}
      <div key={at} className="file-view-body" tabIndex={0} role="tabpanel" aria-label={sheet?.name}>
        {sheet && <Table rows={sheet.rows.map((row) => row.cells)} numbers={sheet.rows.map((row) => row.n)} />}
      </div>
    </>
  );
}

const Blocks = ({ blocks }) =>
  blocks.map((block, i) =>
    typeof block === "string" ? (
      <p key={i} className="file-view-text">
        {block}
      </p>
    ) : (
      <div key={i} className="file-view-wide">
        <Table rows={block} />
      </div>
    ),
  );

/** `numbers`: the file's own row numbers. A row shorter than the longest ends in one empty cell over the rest. */
function Table({ rows, numbers = null }) {
  const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
  return (
    <table className="file-view-table">
      <tbody>
        {rows.map((cells, r) => (
          <tr key={r}>
            {numbers && <th scope="row">{numbers[r]}</th>}
            {cells.map((value, c) => (
              <td key={c}>
                <span>{value}</span>
              </td>
            ))}
            {cells.length < width && <td colSpan={width - cells.length} />}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PdfFile({ file }) {
  const [doc, setDoc] = useState(null);
  const [failed, setFailed] = useState(null);
  useEffect(() => {
    if (failed) return undefined;
    let left = false;
    let opened = null;
    optionalChunk(() => import("./pdfDocument.js"))
      .then(async ({ openPdf }) => {
        if (left) return;
        opened = openPdf(file.url);
        const ready = await opened.ready;
        if (!left) setDoc(ready);
      })
      .catch((err) => left || setFailed(whyNot(err)));
    return () => {
      left = true;
      opened?.close();
    };
  }, [file.url, failed]);
  if (failed) return <Note file={file}>{failed}</Note>;
  if (!doc) return <Loading />;
  return (
    <div className="file-view-body" tabIndex={0} role="region" aria-label="文件内容">
      {Array.from({ length: doc.pages }, (_, i) => (
        <PdfPage key={i} file={file} doc={doc} number={i + 1} />
      ))}
    </div>
  );
}

/**
 * A page's place, in its shape. It is drawn while it is within a screen of what is on screen, and its memory is given back when it is not.
 * One that cannot be drawn says so in its own place, and is tried again when the reader comes back to it.
 */
function PdfPage({ file, doc, number }) {
  const box = useRef(null);
  const [ratio, setRatio] = useState(doc.ratio);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const watcher = new IntersectionObserver((entries) => setNear(entries.at(-1).isIntersecting), { root: box.current.parentElement, rootMargin: "100% 0px" });
    watcher.observe(box.current);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => {
    if (!near) return undefined;
    setFailed(false);
    const drawing = doc.draw(number, box.current, setRatio);
    drawing.done.catch(() => {
      drawing.stop();
      setFailed(true);
    });
    return drawing.stop;
  }, [doc, number, near]);
  return (
    <div className="file-view-page" ref={box} role={failed ? "group" : "img"} aria-label={`第 ${number} 页`} style={{ aspectRatio: `1 / ${ratio}` }}>
      {failed && <Note file={file}>{NOT_THIS_PAGE}</Note>}
    </div>
  );
}
