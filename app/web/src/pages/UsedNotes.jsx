// 用上了, under a reply of my own Agent in my own conversation with it (docs/design/2026-12-08-knows-you-better.md, T0.3): the newly
// learned note this reply was the first to use — 「用上了刚记下的：…」, a quiet line that opens the note itself with the two things I can
// already do to a note: 改一下 (its text) and 忘掉 (delete it, in two steps). The service sends the list to the Agent's owner alone, only
// here, and only once the mark was proved (the reply's run carried that note); it appears after the Agent's next review, some minutes
// after the reply — nothing here says "now". Unlike a social reply's 「能参考」 line, this one does say used: there the claim could not be
// tied to anything, here it is one note, checked against what the reply was given.
import React, { useEffect, useId, useState } from "react";
import { useStore } from "../data/store.jsx";
import { Btn } from "../ui/primitives.jsx";
import { ChevronDown } from "../icons.js";
import { isEscape } from "../ui/keys.js";

/** The collapsed line: the note itself when it is one, else how many. */
export const usedLine = (notes) => (notes.length === 1 ? `用上了刚记下的：${notes[0].text}` : `用上了刚记下的 ${notes.length} 条记忆`);
export const EDIT = "改一下";
export const FORGET = "忘掉";
export const FORGET_SURE = "确定忘掉？";
export const FORGOTTEN = "已忘掉";

/** 忘掉 in two steps, in place (as the memory page's 删除): it turns back by itself after four seconds, on blur and on Escape. */
function ForgetButton({ disabled, onForget }) {
  const [sure, setSure] = useState(false);
  useEffect(() => {
    if (!sure) return undefined;
    const timer = setTimeout(() => setSure(false), 4000);
    return () => clearTimeout(timer);
  }, [sure]);
  const click = () => {
    if (!sure) return setSure(true);
    setSure(false);
    onForget();
  };
  const keyDown = (e) => {
    if (!sure || !isEscape(e)) return;
    e.preventDefault();
    setSure(false);
  };
  return (
    <button type="button" className={sure ? "btn btn-danger btn-sm" : "btn btn-ghost btn-sm"} disabled={disabled} onClick={click} onBlur={() => setSure(false)} onKeyDown={keyDown}>
      {sure ? FORGET_SURE : FORGET}
    </button>
  );
}

/** One used note: its text, 改一下 and 忘掉. `agentId`: the Agent whose own note it is (null for a note about me). */
function UsedNoteRow({ note, agentId }) {
  const { actions } = useStore();
  const [text, setText] = useState(note.text);
  const [draft, setDraft] = useState(null);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const room = note.kind === "self" ? agentId : null;
  const run = async (call, done) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const res = await call();
    setBusy(false);
    if (res.ok) done(res.value);
    else setError(res.text ?? "");
  };
  if (gone) {
    return (
      <li className="shown-note">
        <span className="muted">{FORGOTTEN}</span>
      </li>
    );
  }
  const typed = (draft ?? "").trim();
  const save = (event) => {
    event.preventDefault();
    if (!typed || typed === text) return setDraft(null);
    run(
      () => actions.patchMemoryNote(room, note.id, { text: typed }),
      (saved) => {
        setText(typeof saved?.text === "string" ? saved.text : typed);
        setDraft(null);
      },
    );
  };
  return (
    <li className="shown-note">
      {draft === null ? (
        <>
          <span className="shown-note-text">{text}</span>
          <Btn small disabled={busy} onClick={() => setDraft(text)}>{EDIT}</Btn>
          <ForgetButton disabled={busy} onForget={() => run(() => actions.deleteMemoryNote(room, note.id), () => setGone(true))} />
        </>
      ) : (
        <form className="shown-note-edit" onSubmit={save}>
          <input aria-label="改这条记忆" value={draft} onChange={(e) => setDraft(e.target.value)} autoComplete="off" readOnly={busy} autoFocus />
          <Btn small variant="primary" type="submit" disabled={busy || !typed}>保存</Btn>
          <Btn small disabled={busy} onClick={() => setDraft(null)}>取消</Btn>
        </form>
      )}
      {error && (
        <span className="field-msg" role="alert">
          {error}
        </span>
      )}
    </li>
  );
}

/** Under `msg` (a reply of my own Agent in my own conversation with it): the line, and the note it opens. Nothing when it used none. */
export function UsedNotes({ msg }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const notes = msg.usedNotes ?? [];
  if (notes.length === 0) return null;
  const line = usedLine(notes);
  return (
    <div className="shown-notes used-notes">
      <button type="button" className="shown-notes-toggle" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen((was) => !was)}>
        <span className="used-notes-line">{line}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <div className="shown-notes-block" id={listId}>
          <ul className="shown-note-rows" aria-label="用上了刚记下的记忆">
            {notes.map((note) => (
              <UsedNoteRow key={`${note.kind}:${note.id}`} note={note} agentId={msg.from} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
