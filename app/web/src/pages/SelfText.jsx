// 自述, at the top of an Agent's 资料 tab (docs/design/2026-12-16-agent-in-its-own-words.md): the few sentences the Agent wrote about itself,
// as one paragraph with this week's new ones marked; and 改一改, a row a sentence with a pencil and a bin. Nothing is drawn until there is a
// text, and nobody is asked to do anything. One change at a time: while a sentence is edited or written, nothing else here can be pressed,
// and what I typed stays until the service took it. In the Agent's name, never 「它」.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { Pencil } from "../icons.js";
import { Btn, IconBtn } from "../ui/primitives.jsx";
import { DeleteButton } from "./MemoryRoom.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { useRowWrite } from "./useAction.js";

/** What it is called, everywhere on the page. */
export const SELF_TITLE = "自述";
export const selfWhose = (name) => `${name}自己写的，只有你看得到`;
export const selfUnread = (name) => `暂时读不到${name}的自述。`;
export const selfAsleep = (name) => `${name}的记忆关着：这几句留着，聊天时不会用到。`;
export const NONE_NOW = "现在一句也没有。";
export const YOURS = "你写的";

/** `text` as a sentence among others: closed with a full stop when its writer left it open, and a space after one that ends as Latin text does. */
export const asSentence = (text) => {
  const closed = /[\p{P}\p{S}]$/u.test(text) ? text : `${text}${/[\x20-\x7e]$/.test(text) ? "." : "。"}`;
  return /[\x20-\x7e]$/.test(closed) ? `${closed} ` : closed;
};

export function SelfText({ agent }) {
  const { actions } = useStore();
  /** The text as the service holds it; null until it was read, false when that failed. */
  const [lines, setLines] = useState(null);
  const [open, setOpen] = useState(false);
  /** The sentence being edited: `{ id, text, gone }`; `gone` once the service said that it is there no more, and what I typed is to be added. */
  const [draft, setDraft] = useState(null);
  const { pending, error, setError, write } = useRowWrite({
    refused: (refusal) => refusal.error?.code === "not_found" && setDraft((d) => d && { ...d, gone: true }),
  });
  const section = useRef(null);
  /** The row that has the focus back once nothing is edited or written: the button that had it is not there then. */
  const back = useRef(null);
  useEffect(() => {
    if (back.current === null || pending || draft) return;
    const rows = section.current?.querySelectorAll(".self-lines .memory-row") ?? [];
    (rows[Math.min(back.current, rows.length - 1)] ?? section.current)?.querySelector("button")?.focus();
    back.current = null;
  });

  const read = useCallback(async () => {
    const res = await actions.loadSelf(agent.id);
    setLines(res.ok && res.value ? res.value : false);
  }, [actions, agent.id]);
  useEffect(() => void read(), [read]);

  /** Every write answers with the text as it is then. `i`: the row it is of. */
  const change = (i, call) => {
    back.current = i;
    return write(async () => {
      const res = await call();
      if (res.ok) {
        if (res.value) setLines(res.value);
        setDraft(null);
      }
      return res;
    });
  };
  const close = (i) => {
    back.current = i;
    setError("");
    if (draft.gone) setLines(lines.filter((l) => l.id !== draft.id));
    setDraft(null);
  };
  const save = (event, i) => {
    event.preventDefault();
    const typed = draft.text.trim();
    if (!typed || pending) return;
    if (draft.gone) change(i, () => actions.addSelfLine(agent.id, typed));
    else if (typed === lines[i].text) close(i);
    else change(i, () => actions.rewriteSelfLine(agent.id, draft.id, typed));
  };

  if (lines === null || (lines && lines.length === 0 && !open)) return null;
  const wrong = error && <p className="field-msg" role="alert">{error}</p>;
  const row = (line, i) => {
    const textId = `self-line-${line.id}`;
    const editing = draft?.id === line.id;
    return (
      <li className="memory-row" key={line.id}>
        <div className="memory-body">
          {editing ? (
            <form id={`edit-${textId}`} onSubmit={(e) => save(e, i)}>
              <input aria-label="改这一句" value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} autoComplete="off" readOnly={pending} autoFocus />
            </form>
          ) : (
            <p className="memory-text" id={textId}>{line.text}</p>
          )}
          {line.byOwner && <p className="memory-source muted">{YOURS}</p>}
          {editing && wrong}
        </div>
        <div className="memory-actions">
          {editing ? (
            <>
              <Btn small variant="primary" type="submit" form={`edit-${textId}`} disabled={pending || !draft.text.trim()}>保存</Btn>
              <Btn small disabled={pending} onClick={() => close(i)}>取消</Btn>
            </>
          ) : (
            <>
              <IconBtn
                label="编辑"
                disabled={pending || draft !== null}
                aria-describedby={textId}
                onClick={() => {
                  setError("");
                  setDraft({ id: line.id, text: line.text, gone: false });
                }}
              >
                <Pencil size={16} aria-hidden="true" />
              </IconBtn>
              <DeleteButton icon disabled={pending || draft !== null} describedBy={textId} onDelete={() => change(i, () => actions.dropSelfLine(agent.id, line.id))} />
            </>
          )}
        </div>
      </li>
    );
  };
  return (
    <section className="memory-room self-strip" aria-label={SELF_TITLE} ref={section}>
      <header className="memory-head">
        <h3>{SELF_TITLE}</h3>
        <span className="muted">{selfWhose(agent.name)}</span>
      </header>
      {lines === false ? (
        <ReadFailure retry={read}>{selfUnread(agent.name)}</ReadFailure>
      ) : (
        <>
          {lines.length === 0 ? (
            <p className="muted">{NONE_NOW}</p>
          ) : open ? (
            <ul className="memory-rows self-lines" aria-label={SELF_TITLE}>{lines.map(row)}</ul>
          ) : (
            <p className="self-text">
              {lines.map((l) => (
                <React.Fragment key={l.id}>
                  {asSentence(l.text)}
                  {l.isNew && <span className="badge inline self-new">新</span>}
                </React.Fragment>
              ))}
            </p>
          )}
          {agent.memory === false && <p className="muted">{selfAsleep(agent.name)}</p>}
          {!draft && wrong}
          {!draft && (
            <div className="self-actions">
              <Btn
                small
                disabled={pending}
                aria-expanded={open}
                onClick={() => {
                  setError("");
                  setOpen(!open);
                }}
              >
                {open ? "改好了" : "改一改"}
              </Btn>
            </div>
          )}
        </>
      )}
    </section>
  );
}
