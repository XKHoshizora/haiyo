// 多选 in a chat (docs/design/2026-12-29-forwarding.md): while it is on, a press on a message ticks it and does nothing else, and the bar stands where the
// composer does. Back, Escape and 取消 end it, as leaving the chat does.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { messageGone } from "../state/selectors.js";
import { isEscape } from "../ui/keys.js";
import { pageCovered, useBackEntry } from "../ui/layers.js";
import { Btn } from "../ui/primitives.jsx";
import { canForward } from "./messageActions.js";

/** How many messages go in one forward, and how many of them one by one: more would fill the other chat (the service's numbers). */
export const PICKED_MAX = 100;
export const ONE_BY_ONE_MAX = 20;

/** `list`: the chat's list (a ref). → `{on, picked, start(msg), end(), pickOf(msg)}`: `picked` the ticked messages in their order, `pickOf(msg)` what a row draws its box from. */
export function useSelecting(conv, shown, list) {
  const { state } = useStore();
  /** The ticked messages by their seq, as they were shown; null when it is off. */
  const [held, setHeld] = useState(null);
  const on = held !== null;
  const opener = useRef(null);
  const end = useCallback(() => setHeld(null), []);
  const start = useCallback((msg) => {
    // (The menu gave the focus back to the bubble it was opened on.)
    opener.current = document.activeElement;
    setHeld(new Map([[msg.seq, msg]]));
  }, []);
  // (Covered, it ends with that commit: the entry of what covers it is written in the place of this one, not over it.)
  useBackEntry(on && shown, end);
  useEffect(() => {
    if (!shown) end();
  }, [shown]);
  useEffect(() => {
    if (!on) return undefined;
    const onKey = (event) => {
      if (pageCovered() || event.defaultPrevented || !isEscape(event)) return;
      event.preventDefault();
      end();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on]);
  // The focus goes to the box of the message it began with, and back to that message.
  const was = useRef(false);
  useLayoutEffect(() => {
    if (on) list.current?.querySelector(".msg-pick input:checked")?.focus({ preventScroll: true });
    else if (was.current && shown && opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    was.current = on;
  }, [on]);

  const picked = on ? [...held.values()].filter((m) => !messageGone(state, conv.id, m.seq)).sort((a, b) => a.seq - b.seq) : [];
  const full = picked.length >= PICKED_MAX;
  const pickOf = (msg) => {
    if (!on) return null;
    if (!canForward(state, conv, msg)) return { can: false };
    const ticked = picked.some((m) => m.seq === msg.seq);
    const toggle = () => {
      if (!ticked && full) return;
      setHeld(new Map(ticked ? picked.filter((m) => m.seq !== msg.seq).map((m) => [m.seq, m]) : [...picked, msg].map((m) => [m.seq, m])));
    };
    return { can: true, ticked, full: full && !ticked, toggle };
  };
  return { on, picked, start, end, pickOf };
}

/** In the composer's place while 多选 is on. */
export function SelectBar({ conv, selecting: { picked, end } }) {
  const { dispatch } = useStore();
  const n = picked.length;
  const forward = (merged) => dispatch({ type: "forward/open", forward: { from: conv.id, msgs: picked, merged, onSent: end } });
  const said = n === 0 ? "点一下消息就能选中" : n > ONE_BY_ONE_MAX ? `已选 ${n} 条${n >= PICKED_MAX ? "，已到上限" : ""}。超过 ${ONE_BY_ONE_MAX} 条，请用合并转发` : `已选 ${n} 条`;
  return (
    <div className="select-bar" role="toolbar" aria-label="多选">
      <p className="select-said" role="status">{said}</p>
      <Btn disabled={n === 0 || n > ONE_BY_ONE_MAX} onClick={() => forward(false)}>逐条转发</Btn>
      <Btn disabled={n === 0} onClick={() => forward(true)}>合并转发</Btn>
      <Btn onClick={end}>取消</Btn>
    </div>
  );
}
