// Where the focus goes when the page changes, and what is said: one rule for every width, decided by what is on screen rather
// than by the width itself (the shown/focus rules are ui/focusRules.js, shared with the layers). After a change of what is drawn:
// - a chat's panel (会话资料, a group's 群资料) opened: the focus goes to its heading (it covers the button that opened it on all but the widest screens);
//   it closed: back to that button;
// - a page opened over the list or in place of another: if the focus was lost with what it was on (one column hides the list,
//   `display: none`; a page that went away takes its controls; a dialog that closed with it), it goes to the new page's heading;
// - back at the list: if the focus was lost, to the row (or control) of the list it was last on, else the list's heading;
// - a chat opened to be written in (`toWrite`), with the list beside it, by a mouse or a key: its box has the cursor, so that what is typed next goes
//   there. On a touch screen, and for the finger or pen that opened it on any other, it would bring the keyboard up unasked; Back, Forward and a
//   message found by a search are not that;
// - otherwise (the row that opened a page is still on screen, beside it) the focus stays.
// The page is said once: by its heading taking the focus, or else by the polite announcer — never both, never neither.
// And whenever something the focus was on is removed from under it (a row that went with an action, a list that re-sorted), the
// focus goes to the same element if it was only moved, else to the nearest place left of where it was — never <body>.
import { useEffect, useLayoutEffect, useRef } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { anchorsOf, focusBox, focusOn, focusView, lost, neighboursOf, restoreFocus } from "./focusRules.js";

/**
 * The tab's title: the page's, with the number of unread messages in front of it while there are any, 「(3) 小安 · 消息 · Haiyo」. The number is of
 * the tab alone: what is announced is the page's name (below), and the browser's history names its entries without it.
 */
function useTabTitle(title, unread) {
  const shown = unread > 0 ? `(${unread}) ${title}` : title;
  const now = useRef(shown);
  const page = useRef(title);
  // An entry keeps the title it is left with. (A layout effect: the history's own, state/appHistory.js, writes the next entry after it.)
  useLayoutEffect(() => {
    if (page.current !== title) document.title = page.current;
    page.current = title;
  }, [title]);
  useEffect(() => {
    now.current = shown;
    document.title = shown;
  }, [shown]);
  // Back at an entry, a browser shows the title it kept for it, and hears of `document.title` only when that changes: it is said again.
  useEffect(() => {
    const again = () => {
      document.title = PRODUCT_NAME;
      document.title = now.current;
    };
    window.addEventListener("popstate", again);
    return () => window.removeEventListener("popstate", again);
  }, []);
}

/**
 * In the signed-in shell: `where` {key, path, pane, overlay, toWrite} is what is drawn (`toWrite`: how many chats were opened to be written in,
 * state/reducer.js), `label` what the page is called, `title` the tab's title, `unread` the number in front of it, `toBox` whether such a chat's box takes the cursor here. Returns the ref of the announcer (`<p aria-live="polite">`, drawn by the shell, written here only).
 */
export function useRouteFocus({ where, label, title, unread = 0, toBox }) {
  const announcer = useRef(null);
  const before = useRef(null);
  /** The control of the list the focus was last on (a row): where Back from a page returns it. */
  const inList = useRef(null);
  /** What opened the chat's panel. */
  const opener = useRef(null);
  /** What the person pressed with last: "mouse", "touch", "pen", or null for a key. A device may have them all (a tablet with a mouse). */
  const pressedBy = useRef(null);

  useTabTitle(title, unread);

  useEffect(() => {
    /** What had the focus last, and where it sat, for when it is removed from under the focus. */
    let last = null;
    let anchors = [];
    let neighbours = [];
    const note = (e) => {
      if (!(e.target instanceof HTMLElement)) return;
      last = e.target;
      anchors = anchorsOf(e.target);
      neighbours = neighboursOf(e.target);
      if (e.target.closest(".list-col")) inList.current = e.target;
    };
    // A focus the person put on nothing (a click on text) is theirs: what they had pressed before is not given the focus back later.
    // (Checked after the event: an element taken out of the page is gone by then, one only blurred is still there.)
    const blurred = (e) => {
      const was = e.target;
      queueMicrotask(() => {
        if (was === last && was.isConnected && document.activeElement === document.body) last = null;
      });
    };
    const watch = new MutationObserver((records) => {
      if (!last || document.activeElement !== document.body) return;
      // Only when what had the focus was itself taken out (a press on nothing, which also leaves the focus on <body>, is the person's).
      const removed = records.some((r) => [...r.removedNodes].some((n) => n === last || n.contains?.(last)));
      if (!removed) return;
      restoreFocus({ candidates: [last], neighbours, anchors });
    });
    const pressed = (e) => (pressedBy.current = e.pointerType ?? null);
    window.addEventListener("pointerdown", pressed, true);
    window.addEventListener("keydown", pressed, true);
    document.addEventListener("focusin", note);
    document.addEventListener("focusout", blurred);
    watch.observe(document.body, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("pointerdown", pressed, true);
      window.removeEventListener("keydown", pressed, true);
      document.removeEventListener("focusin", note);
      document.removeEventListener("focusout", blurred);
      watch.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const was = before.current;
    before.current = where;
    if (!was) return;
    const main = document.querySelector(".main-col");
    const byHand = pressedBy.current === "touch" || pressedBy.current === "pen";
    if (toBox && !byHand && where.toWrite !== was.toWrite && !where.overlay) focusBox(main);
    // (The row of the chat that is open already, pressed again: nothing else changed.)
    if (was.key === where.key) return;
    const list = document.querySelector(".list-col");
    const side = document.querySelector(".side-col");
    let view = null;
    if (where.overlay && !was.overlay && where.path === was.path) {
      opener.current = document.activeElement;
      view = side;
      focusView(side);
    } else if (!where.overlay && was.overlay && where.path === was.path) {
      if (lost() && !focusOn(opener.current)) focusView(main);
    } else if (where.pane === "main") {
      // (A chat arrived at with its panel open: the panel is what is on top.)
      view = where.overlay ? side : main;
      if (lost()) focusView(view);
    } else {
      view = list;
      if (lost() && !focusOn(inList.current)) focusView(list);
    }
    // Said once: the new view's heading has the focus (it is read), or else the announcer says the page's name.
    const active = document.activeElement;
    const onHeading = Boolean(view && active?.matches?.("h1, h2") && view.contains(active));
    const line = announcer.current;
    if (!onHeading && line) line.textContent = line.textContent === label ? `${label} ` : label;
  }, [where.key, where.toWrite]);

  return announcer;
}
