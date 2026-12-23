// 自述, at the top of an Agent's 资料 tab (docs/design/2026-12-16-agent-in-its-own-words.md): the few sentences the Agent wrote about itself,
// as one paragraph with this week's new ones marked; 改一改, a row a sentence with where it comes from, a pencil and a bin; and 以前怎么写的,
// the earlier texts, any of which can be brought back. Nothing is drawn until there is a text, and nobody is asked to do anything: a
// sentence taken out is among the earlier texts at once, so taking one out asks nothing either. In the Agent's name, never 「它」.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { formatAt } from "../data/viewmodel.js";
import { Pencil, Trash2 } from "../icons.js";
import { Btn, IconBtn } from "../ui/primitives.jsx";
import { useRefocus } from "./MemoryRoom.jsx";
import { useRowWrite } from "./useAction.js";

/** What it is called, everywhere on the page. */
export const SELF_TITLE = "自述";
export const selfWhose = (name) => `${name}自己写的，只有你看得到`;
export const EARLIER = "以前怎么写的";
export const TAKEN_OUT = `删掉了。想找回来，看「${EARLIER}」。`;
export const NONE_NOW = "现在一句也没有。";

/** `text` as a sentence among others: closed with a full stop when its writer left it open, and a space after one that ends as Latin text does. */
export const asSentence = (text) => {
  const closed = /[\p{P}\p{S}]$/u.test(text) ? text : `${text}${/[\x20-\x7e]$/.test(text) ? "." : "。"}`;
  return /[\x20-\x7e]$/.test(closed) ? `${closed} ` : closed;
};

/** Where a sentence comes from, in the Agent's name. */
export function fromLine(name, from) {
  if (from.kind === "owner") return "你写的";
  if (from.kind === "did") return `来自${name}做过的事`;
  if (from.kind === "note") return `来自${name}的笔记：${from.text}`;
  const rooms = from.rooms.map((r) => (r.room === "own" ? "和你的聊天" : r.room === "friend" ? `和${r.name ?? "朋友"}的聊天` : r.name ? `群「${r.name}」` : "一个群"));
  return `来自${name}说过的话${rooms.length > 0 ? `：${[...new Set(rooms)].join("、")}` : ""}`;
}

function Paragraph({ lines }) {
  return (
    <p className="self-text">
      {lines.map((l) => (
        <React.Fragment key={l.id}>
          {asSentence(l.text)}
          {l.isNew && <span className="badge inline self-new">新</span>}
        </React.Fragment>
      ))}
    </p>
  );
}

/** One sentence: its text (or the box it is edited in), where it comes from, a pencil and a bin. `change` keeps the text the service answers with. */
function SentenceRow({ agent, line, change, refused, leaving }) {
  const { actions } = useStore();
  const { pending, error, write } = useRowWrite({ refused });
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(line.text);
  const pencil = useRef(null);
  const back = useRef(false);
  const typed = text.trim();
  const textId = `self-line-${line.id}`;
  useEffect(() => {
    if (editing || !back.current) return;
    back.current = false;
    pencil.current?.focus();
  }, [editing]);
  const close = () => {
    back.current = true;
    setEditing(false);
  };
  /** A write after which this row is another one, or gone: the focus goes to the one in its place. */
  const leave = async (said, call) => {
    leaving(true);
    if (!(await write(() => change(said, call)))) leaving(false);
  };
  const save = (event) => {
    event.preventDefault();
    if (!typed || pending) return;
    if (typed === line.text) close();
    else leave("", () => actions.rewriteSelfLine(agent.id, line.id, typed));
  };
  return (
    <li className="memory-row">
      <div className="memory-body">
        {editing ? (
          <form id={`edit-${textId}`} onSubmit={save}>
            <input aria-label="改这一句" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" readOnly={pending} autoFocus />
          </form>
        ) : (
          <p className="memory-text" id={textId}>{line.text}</p>
        )}
        <p className="memory-source muted">{fromLine(agent.name, line.from)}</p>
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        {editing ? (
          <>
            <Btn small variant="primary" type="submit" form={`edit-${textId}`} disabled={pending || !typed}>保存</Btn>
            <Btn small disabled={pending} onClick={close}>取消</Btn>
          </>
        ) : (
          <>
            <IconBtn
              ref={pencil}
              label="编辑"
              disabled={pending}
              aria-describedby={textId}
              onClick={() => {
                setText(line.text);
                setEditing(true);
              }}
            >
              <Pencil size={16} aria-hidden="true" />
            </IconBtn>
            <IconBtn label="删除" disabled={pending} aria-describedby={textId} onClick={() => leave(TAKEN_OUT, () => actions.dropSelfLine(agent.id, line.id))}>
              <Trash2 size={16} aria-hidden="true" />
            </IconBtn>
          </>
        )}
      </div>
    </li>
  );
}

function EarlierRow({ agent, version, change, refused }) {
  const { actions } = useStore();
  const { pending, error, write } = useRowWrite({ refused });
  const textId = `self-at-${version.at}`;
  return (
    <li className="memory-row">
      <div className="memory-body">
        <p className="memory-text" id={textId}>{version.lines.map(asSentence).join("")}</p>
        <p className="memory-source muted">{formatAt(Date.parse(version.at), Date.now())}</p>
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        <Btn small disabled={pending} aria-describedby={textId} onClick={() => write(() => change("换回来了。", () => actions.restoreSelf(agent.id, version.at)))}>
          换回这一版
        </Btn>
      </div>
    </li>
  );
}

export function SelfText({ agent }) {
  const { actions } = useStore();
  const [page, setPage] = useState(null);
  /** What is open under it: "edit", "earlier" or nothing. */
  const [open, setOpen] = useState(null);
  const [said, setSaid] = useState("");
  const alive = useRef(true);
  const latest = useRef(0);
  const section = useRef(null);
  const refocus = useRefocus(page);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    const res = await actions.loadSelf(agent.id);
    if (alive.current && mine === latest.current && res.ok && res.value) setPage(res.value);
  }, [actions, agent.id]);
  // Read as the page opens, and again when the Agent's memory is switched (off, there is nothing to show).
  useEffect(() => {
    alive.current = true;
    read();
    return () => {
      alive.current = false;
    };
  }, [read, agent.memory]);
  if (!page || page.lines.length + page.earlier.length === 0) return null;

  /** Every write answers with the text as it is now: kept at once, and `words` said of it. */
  const change = async (words, call) => {
    setSaid("");
    const mine = ++latest.current;
    const res = await call();
    if (res.ok && alive.current) {
      if (res.value && mine === latest.current) setPage(res.value);
      setSaid(words);
    }
    return res;
  };
  // (Refused: something here is not as the service has it, so it is read again.)
  const refused = () => void read();
  const toggle = (what) => {
    setSaid("");
    setOpen(open === what ? null : what);
  };
  const row = (i) => {
    const rows = section.current?.querySelectorAll(".self-lines .memory-row") ?? [];
    return rows[Math.min(i, rows.length - 1)]?.querySelector(".memory-actions button") ?? section.current?.querySelector(".self-actions button") ?? null;
  };
  const editing = open === "edit" && page.lines.length > 0;
  const earlier = open === "earlier" && page.earlier.length > 0;
  return (
    <section className="memory-room self-strip" aria-label={SELF_TITLE} ref={section}>
      <header className="memory-head">
        <h3>{SELF_TITLE}</h3>
        <span className="muted">{selfWhose(agent.name)}</span>
      </header>
      {editing ? (
        <ul className="memory-rows self-lines" aria-label={SELF_TITLE}>
          {page.lines.map((l, i) => (
            <SentenceRow key={l.id} agent={agent} line={l} change={change} refused={refused} leaving={(gone) => refocus(gone ? () => row(i) : null)} />
          ))}
        </ul>
      ) : page.lines.length > 0 ? (
        <Paragraph lines={page.lines} />
      ) : (
        <p className="muted">{NONE_NOW}</p>
      )}
      <div className="self-actions">
        {page.lines.length > 0 && <Btn small aria-expanded={editing} onClick={() => toggle("edit")}>{editing ? "改好了" : "改一改"}</Btn>}
        {page.earlier.length > 0 && <Btn small aria-expanded={earlier} onClick={() => toggle("earlier")}>{EARLIER}</Btn>}
        <span className="muted self-said" role="status">{said}</span>
      </div>
      {earlier && (
        <ul className="memory-rows" aria-label={EARLIER}>
          {page.earlier.map((v) => (
            <EarlierRow key={v.at} agent={agent} version={v} change={change} refused={refused} />
          ))}
        </ul>
      )}
    </section>
  );
}
