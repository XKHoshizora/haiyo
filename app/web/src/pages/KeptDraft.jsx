import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { forgetDraft, saveDraft } from "../data/drafts.js";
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

/** The one line over a form that opened with what was typed in it before; `also`, what could not be kept with it. */
export function KeptDraft({ also = "", onDrop }) {
  return (
    <p className="field-hint kept-draft" role="status">
      上次没保存的内容还在这里。{also}
      <Btn small variant="text" onClick={onDrop}>不要了</Btn>
    </p>
  );
}