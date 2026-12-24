import { useCallback } from "react";
import { useStore } from "../data/store.jsx";

export const JUMP_FAILED = "没能打开这条消息，请稍后再试";
export const MESSAGE_GONE = "这条消息已经看不到了";
/** Answers that need no word: something newer replaced the request, or the session ended. */
const QUIET = ["stale", "stopped", "superseded"];

/**
 * `jumpTo(conversationId, seq, attachmentId?)`: opens the conversation, loads the window around that message when it is
 * not held, and asks the chat to scroll to it and highlight it (`nav.focus`: the page that asked may be gone by then, the chat it was in
 * closed for the other one; and the reducer lets it go when I moved on meanwhile). `attachmentId` (a reply's citation of one
 * file: design 2026-12-01 §7.1) goes with it, so the chat opens that file of an album (ChatView.jsx). A message that
 * cannot be shown any more leaves the conversation open at where it was, with a toast. `firstUnread`: `seq` is a read mark, and the message
 * the first unread one after it. Resolves whether it is shown.
 */
export function useJumpTo() {
  const { dispatch, actions } = useStore();
  return useCallback(
    async (conversationId, seq, attachmentId = null, { firstUnread = false } = {}) => {
      dispatch({ type: "nav/openConv", convId: conversationId });
      const res = await (firstUnread ? actions.jumpToUnread(conversationId, seq) : actions.jumpToMessage(conversationId, seq));
      if (res.ok) {
        const file = typeof attachmentId === "string" && attachmentId !== "" ? { attachmentId } : {};
        dispatch({ type: "nav/focus", focus: { convId: conversationId, seq: res.seq ?? seq, ...file } });
      } else if (!QUIET.includes(res.error?.code)) {
        dispatch({ type: "toast", text: res.error?.code === "not_found" ? MESSAGE_GONE : JUMP_FAILED });
      }
      return res.ok;
    },
    [dispatch, actions],
  );
}
