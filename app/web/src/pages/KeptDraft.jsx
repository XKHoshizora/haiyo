import React, { useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { forgetDraft, peekDraft, saveDraft } from "../data/drafts.js";
import { useMounted } from "../ui/lifecycle.js";
import { Btn } from "../ui/primitives.jsx";
import { focusView } from "../ui/focusRules.js";

/**
 * For a form that keeps what is typed in it (data/drafts.js): `drop(key, draft)` throws that away, says so with a way to have it back, and
 * draws the form anew (`fresh` is its React key).
 */
export function useFreshForm() {
  const { dispatch } = useStore();
  const [fresh, setFresh] = useState(0);
  const again = () => {
    setFresh((n) => n + 1);
    // (The button that was pressed goes with the old form.)
    requestAnimationFrame(() => focusView(document.querySelector(".main-col")));
  };
  const drop = (key, draft) => {
    forgetDraft(key);
    again();
    const undo = () => {
      saveDraft(key, draft);
      again();
    };
    dispatch({ type: "toast", text: "已清掉", undo });
  };
  return { fresh, drop };
}

/**
 * The draft `key` of an open form. `kept`: what the form opened with (null: nothing). `keep(value)`: what is typed in it now (null: nothing
 * of mine). `done()`: saved, or 取消 — the draft goes, unless the form was left meanwhile and something newer was typed in the same form
 * opened again (false then: an answer that comes late closes nothing).
 */
export function useFormDraft(key) {
  const [kept] = useState(() => peekDraft(key));
  const here = useMounted();
  const mine = useRef(kept);
  const closed = useRef(false);
  const keep = (value) => {
    if (closed.current) return;
    mine.current = value;
    if (value === null) forgetDraft(key);
    else saveDraft(key, value);
  };
  const done = () => {
    closed.current = true;
    const newer = !here.current && JSON.stringify(peekDraft(key)) !== JSON.stringify(mine.current);
    if (!newer) forgetDraft(key);
    return !newer;
  };
  return { kept, keep, done };
}

/** The one line over a form that opened with what was typed in it before; `also`, what could not be kept with it. */
export function KeptDraft({ also = "", onDrop }) {
  return (
    <p className="field-hint kept-draft" role="status">
      上次没保存的内容还在这里。{also}
      <Btn small variant="text" onClick={onDrop}>不要了</Btn>
    </p>
  );
}