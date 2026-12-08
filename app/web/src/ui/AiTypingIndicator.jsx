// The status line of an Agent's reply while it works — what it is doing now (正在回复…, 正在思考…, 正在上网查找…, a picture's stage) —
// drawn by the owner's AiTypingIndicator (vendor/hoshizora-design): in a bubble its `shimmer` form (an icon for the kind of work, a sheen
// across the words each time they change); under a picture being drawn its `wave` form (the words alone, their letters rising in turn —
// the black card above already says work goes on, and drawing has no icon of its own). Ours: one indicator a line, made when the line
// shows and destroyed when it goes; it is told the words and the icon (`label`, `icon`: think | search | read | write | code — chosen by
// the caller from what the reply is doing, never by the component's guess from the words) and nothing else (no rotating phrases, and no
// elapsed time of its own: its count reads 9s / 3:01 — the page's is `after`, 12 秒 / 1 分 05 秒 — so it runs no timer).
// How it is read: as the line always was — its words in the reading order, never announced (the reply being written is busy for
// assistive technology; its stored message is announced once, pages/ChatView.jsx). So it makes no announcement (`announce: false`),
// and the words are given once, plainly (`sr-only`), the component itself hidden: unannounced, it is a named image, and a reader would
// hear "image" after the words, which the line never said. `after` (the seconds of 正在思考… N 秒, of a picture being drawn) follows the
// words as plain text, outside the component, so a count changing every second neither rolls the words nor is announced.
// Its colours are the page's (styles.css `.typing-indicator`); its theme the page's (the class `light` / `dark` on <html>, ui/theme.js).
import React, { useLayoutEffect, useRef } from "react";
import { AiTypingIndicator } from "../vendor/hoshizora-design/ai-typing-indicator.mjs";

/** `size`: the component's own (sm 13 px, md 14 px, lg 16 px) — the one of the text the line sits in; `variant`: `shimmer` or `wave` (made once). */
export function TypingStatus({ label, icon, after = "", size = "lg", variant = "shimmer" }) {
  const host = useRef(null);
  const indicator = useRef(null);
  // (Made once, with the words and icon of its first showing; they change through `update` below.)
  useLayoutEffect(() => {
    const className = variant === "wave" ? "typing-indicator typing-wave" : "typing-indicator";
    const made = new AiTypingIndicator(host.current, { variant, label, icon, size, showElapsed: false, announce: false, className });
    indicator.current = made;
    return () => {
      indicator.current = null;
      made.destroy();
    };
  }, []);
  useLayoutEffect(() => {
    indicator.current?.update({ label, icon });
  }, [label, icon]);
  return (
    <span className="typing-status">
      <span className="sr-only">{label}</span>
      <span ref={host} className="typing-host" aria-hidden="true" />
      {after && <span className="typing-after">{after}</span>}
    </span>
  );
}
