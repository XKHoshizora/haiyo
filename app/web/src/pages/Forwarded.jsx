// What 合并转发 leaves in a chat (docs/design/2026-12-29-forwarding.md): one card — whose words they are, the first three lines, how many there are —
// and, opened, all of them, each with the name of who said it and when. Its lines are drawn by what draws a message in a chat (`draw`, Messages.jsx
// `Body`); they are read when it is opened, so the chat carries the card alone.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { DiagramFrom } from "../ui/DiagramBlock.jsx";
import { GrowContext, LayerViewerProvider, viewerImages } from "../ui/ImageViewer.jsx";
import { useMounted } from "../ui/lifecycle.js";
import { MarkdownView } from "../ui/markdownView.jsx";
import { Modal, Tag } from "../ui/primitives.jsx";
import { ReadFailure } from "./ReadFailure.jsx";

/** By the time of a message somebody sent on: that it is not theirs, and whether an Agent wrote it (whose, and where, is said to nobody). */
export const FORWARDED_MARK = "转发";
export const FORWARDED_AGENT_MARK = "转发自 Agent";
export const ForwardedTag = ({ agent }) => <Tag tone="muted">{agent ? FORWARDED_AGENT_MARK : FORWARDED_MARK}</Tag>;

export function RecordCard({ msg, conv, draw }) {
  const [open, setOpen] = useState(false);
  const { title, preview, count } = msg.record;
  return (
    <>
      {/* (Its lines are marked for 选择文字, as any card's are: ui/cardLines.js.) */}
      <button type="button" className="card record-card" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <strong className="record-title" data-line="">{title}</strong>
        {preview.map((line, i) => (
          <span key={i} data-line="">{line}</span>
        ))}
        <small className="record-count">共 {count} 条</small>
      </button>
      {open && <Record msg={msg} conv={conv} draw={draw} onClose={() => setOpen(false)} />}
    </>
  );
}

function Record({ msg, conv, draw, onClose }) {
  const { actions } = useStore();
  const box = useRef(null);
  const mounted = useMounted();
  /** null while it is read; its lines; false when they could not be read. */
  const [lines, setLines] = useState(null);
  const read = async () => {
    const res = await actions.readRecord(conv.id, msg.seq);
    if (mounted.current) setLines((res.ok && res.value) || false);
  };
  useEffect(() => {
    read();
  }, []);
  const images = useMemo(() => (lines || []).flatMap((line) => viewerImages([line.msg]).map((image) => ({ ...image, who: line.name }))), [lines]);
  return (
    <Modal title={msg.record.title} wide onClose={onClose}>
      <div ref={box}>
        {lines === null && <p className="muted" role="status">正在读取…</p>}
        {lines === false && <ReadFailure retry={read} />}
        {lines && (
          <GrowContext.Provider value={null}>
            <LayerViewerProvider images={images}>
              {/* (A view of its own: the chat's list, under this, would never call these texts near.) */}
              <MarkdownView listRef={box}>
                <ol className="record-lines">
                  {lines.map((line) => (
                    <Line key={line.msg.id} line={line} draw={draw} />
                  ))}
                </ol>
              </MarkdownView>
            </LayerViewerProvider>
          </GrowContext.Provider>
        )}
      </div>
    </Modal>
  );
}

function Line({ line: { name, agent, forwarded, msg }, draw }) {
  const from = useMemo(() => ({ who: name, at: msg.at, atTitle: msg.atTitle, createdAt: msg.createdAt }), [name, msg]);
  return (
    <li className="record-line">
      <p className="record-head">
        <strong>{name}</strong>
        {forwarded ? <ForwardedTag agent={agent} /> : agent && <Tag>Agent</Tag>}
        <time dateTime={msg.createdAt} title={msg.atTitle}>{msg.at}</time>
      </p>
      <DiagramFrom.Provider value={from}>{draw(msg)}</DiagramFrom.Provider>
    </li>
  );
}
