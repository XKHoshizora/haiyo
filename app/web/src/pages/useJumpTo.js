import { useCallback, useRef } from "react";
import { useStore } from "../data/store.jsx";

export const JUMP_FAILED = "没能打开这条消息，请稍后再试";
export const MESSAGE_GONE = "这条消息已经看不到了";
/** Answers that need no word: something newer replaced the request, or the session ended. */
const QUIET = ["stale", "stopped", "superseded"];

/**
 * `jumpTo(conversationId, seq, attachmentId?)`: opens the conversation, loads the window around that message when it is
 * not held, and asks the chat to scroll to it and highlight it (`nav.focus`). `attachmentId` (a reply's citation of one
 * file: design 2026-12-01 §7.1) goes with it, so the chat opens that file of an album (ChatView.jsx). A message that
 * cannot be shown any more leaves the conversation open at where it was, with a toast.
 */
export function useJumpTo() {
  const { state, dispatch, actions } = useStore();
  const counter = useRef(0);
  /** The conversation open now: a jump that finishes after I moved on does not scroll the other one. */
  const open = useRef(null);
  open.current = state.nav.convId;
  return useCallback(
    async (conversationId, seq, attachmentId = null) => {
      dispatch({ type: "nav/openConv", convId: conversationId });
      const res = await actions.jumpToMessage(conversationId, seq);
      if (res.ok) {
        if (open.current !== conversationId) return;
        counter.current += 1;
        const file = typeof attachmentId === "string" && attachmentId !== "" ? { attachmentId } : {};
        dispatch({ type: "nav", patch: { focus: { convId: conversationId, seq, n: counter.current, ...file } } });
      } else if (!QUIET.includes(res.error?.code)) {
        dispatch({ type: "toast", text: res.error?.code === "not_found" ? MESSAGE_GONE : JUMP_FAILED });
      }
    },
    [dispatch, actions],
  );
}
