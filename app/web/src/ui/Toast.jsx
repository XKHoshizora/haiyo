import React from "react";
import { createPortal } from "react-dom";
import { useStore } from "../data/store.jsx";

/**
 * The toast's live region: on the page from the start and empty until a message is put in it — a region inserted together with
 * its text is often not announced (VoiceOver) — and drawn in document.body beside the app, marked `data-live`, so that a dialog,
 * which makes the rest inert (ui/layers.js), leaves it live. Each message is its own node (keyed): the same words twice are read
 * twice. It takes no tap (styles.css `.toast-region`) but on 撤销, which one that says what was just done may carry (`undo`: a function).
 * While a chat I asked for is still on its way (`nav.opening`: a new group, a friend's first chat) it says so.
 */
export function ToastRegion() {
  const { state, dispatch } = useStore();
  const { toast } = state;
  return createPortal(
    <div className="toast-region" role="status" data-live="">
      {!toast && state.nav.opening && <p className="toast toast-waiting">正在打开…</p>}
      {toast && (
        <p key={toast.id} className="toast">
          {toast.text}
          {toast.undo && (
            <button
              type="button"
              className="toast-undo"
              onClick={() => {
                dispatch({ type: "toast/clear", id: toast.id });
                toast.undo();
              }}
            >
              撤销
            </button>
          )}
        </p>
      )}
    </div>,
    document.body,
  );
}
