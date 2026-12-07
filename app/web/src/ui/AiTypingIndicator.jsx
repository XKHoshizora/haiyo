// The status line of an Agent's reply while it works — what it is doing now (正在回复…, 正在思考…, 正在上网查找…, a picture's stage) —
// drawn by the owner's AiTypingIndicator (vendor/hoshizora-design, its `shimmer` form: an icon for the kind of work, a sheen across the
// words each time they change). Ours: one indicator a line, made when the line shows and destroyed when it goes; it is told the words
// and the icon (`label`, `icon`: think | search | read | write | code — chosen by the caller from what the reply is doing, never by the
// component's guess from the words) and nothing else (no elapsed time, no rotating phrases: it then runs no timer of its own).
// How it is read: as the line always was — its words in the reading order, never announced (the reply being written is busy for
// assistive technology; its stored message is announced once, pages/ChatView.jsx). So the component's own live region is hidden and
// the words are given once, plainly (`sr-only`); `after` (the seconds of 正在思考… N 秒) follows them as plain text, outside the
// component, so a count changing every second neither rolls the words nor is announced.
// Its colours are the page's (styles.css `.typing-indicator`): the page has one light theme, so nothing marks it dark.
import React, { useLayoutEffect, useRef } from "react";
import { AiTypingIndicator } from "../vendor/hoshizora-design/index.js";

/** `size`: the component's own (sm 13 px, md 14 px, lg 16 px) — the one of the text the line sits in. */
export function TypingStatus({ label, icon, after = "", size = "lg" }) {
  const host = useRef(null);
  const indicator = useRef(null);
  // (Made once, with the words and icon of its first showing; they change through `update` below.)
  useLayoutEffect(() => {
    const made = new AiTypingIndicator(host.current, { variant: "shimmer", label, icon, size, showElapsed: false, className: "typing-indicator" });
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
