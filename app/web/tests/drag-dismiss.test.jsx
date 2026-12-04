// @vitest-environment jsdom
// Drag to dismiss (ui/dragDismiss.js; "Automatic mode", item 2): while the composer has the focus, a vertical drag of the finger that scrolls the message
// list blurs it once per gesture. Not a tap, not a horizontal swipe, not a drag that starts in the composer, its emoji panel or @ list, or a sheet; not a
// scroll of the list that no finger made (a new message, the pin to the newest, the keyboard's relayout); nothing for a keyboard or a screen reader.
import React, { useRef } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composerFieldOf, useDragToDismiss } from "../src/ui/dragDismiss.js";

function Chat() {
  const listRef = useRef(null);
  useDragToDismiss(listRef, composerFieldOf, "c1");
  return (
    <section className="chat">
      <ol className="messages" ref={listRef}>
        <li className="msg">一条消息</li>
      </ol>
      <footer className="composer">
        <textarea aria-label="消息内容" />
        <div className="emoji-picker" role="dialog" aria-label="选择表情">
          <button type="button">😀</button>
        </div>
        <ul className="mention-picker" role="listbox">
          <li>Ann</li>
        </ul>
      </footer>
      <div role="dialog" className="sheet">
        <p>一个面板</p>
      </div>
    </section>
  );
}

let top;
let blurs;
let list;
let field;
beforeEach(() => {
  render(<Chat />);
  list = document.querySelector("ol.messages");
  field = document.querySelector("textarea");
  top = 400;
  Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });
  blurs = 0;
  field.addEventListener("blur", () => (blurs += 1));
  field.focus();
});
afterEach(cleanup);

/** A touch event of finger 0 at (x, y) on `target` (fingers: how many are down). */
function touch(type, { x = 200, y, target = list.querySelector("li"), fingers = 1 }) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const finger = { identifier: 0, clientX: x, clientY: y, target };
  const down = type === "touchend" || type === "touchcancel" ? [] : [finger, ...Array.from({ length: fingers - 1 }, (_, i) => ({ ...finger, identifier: i + 1 }))];
  Object.defineProperty(e, "touches", { value: down });
  Object.defineProperty(e, "changedTouches", { value: [finger] });
  act(() => void target.dispatchEvent(e));
}
/** The list scrolled to `to` (the browser's own scroll event). */
const scrollList = (to) => {
  top = to;
  act(() => void list.dispatchEvent(new Event("scroll")));
};

describe("drag to dismiss", () => {
  it("a downward drag that scrolls the list (content up): blurred, once per gesture — the focus given back during the same drag is not taken again", () => {
    touch("touchstart", { y: 300 });
    touch("touchmove", { y: 330 });
    scrollList(370);
    expect(blurs).toBe(1);
    expect(document.activeElement).not.toBe(field);
    // (Refocused by something else during the same gesture: the drag goes on, the field is not blurred again.)
    field.focus();
    touch("touchmove", { y: 380 });
    scrollList(320);
    expect(blurs).toBe(1);
    expect(document.activeElement).toBe(field);
    touch("touchend", { y: 380 });
    // The next gesture is a new one.
    touch("touchstart", { y: 300 });
    touch("touchmove", { y: 250 });
    scrollList(370);
    expect(blurs).toBe(2);
  });

  it("a tap on the list (no move), or a move within the slop: not blurred", () => {
    touch("touchstart", { y: 300 });
    touch("touchend", { y: 300 });
    touch("touchstart", { y: 300 });
    touch("touchmove", { y: 306 });
    scrollList(394);
    touch("touchend", { y: 306 });
    expect(blurs).toBe(0);
    expect(document.activeElement).toBe(field);
  });

  it("a programmatic scroll (a new message, the pin to the newest, the keyboard's relayout): not blurred — with no touch, and with a still finger", () => {
    scrollList(900);
    expect(blurs).toBe(0);
    touch("touchstart", { y: 300 });
    scrollList(1200);
    touch("touchend", { y: 300 });
    expect(blurs).toBe(0);
    expect(document.activeElement).toBe(field);
  });

  it("a vertical drag during which the list scrolls the same way as the finger (a pin to the newest under it, not the finger's doing): not blurred", () => {
    touch("touchstart", { y: 300 });
    touch("touchmove", { y: 360 });
    // The list moved the same way as the finger: not the finger's doing.
    scrollList(460);
    touch("touchend", { y: 360 });
    expect(blurs).toBe(0);
  });

  it("a horizontal swipe on the list: not blurred, even if the list scrolls during it", () => {
    touch("touchstart", { x: 100, y: 300 });
    touch("touchmove", { x: 180, y: 310 });
    scrollList(390);
    touch("touchend", { x: 180, y: 310 });
    expect(blurs).toBe(0);
  });

  it("a drag in the emoji panel, the @ list, the composer or a sheet: not blurred, even while the list scrolls", () => {
    for (const target of [document.querySelector(".emoji-picker button"), document.querySelector(".mention-picker li"), field, document.querySelector(".sheet p")]) {
      touch("touchstart", { y: 300, target });
      touch("touchmove", { y: 360, target });
      scrollList(top - 60);
      touch("touchend", { y: 360, target });
    }
    expect(blurs).toBe(0);
    expect(document.activeElement).toBe(field);
  });

  it("the composer not focused: nothing (a drag of the list with no keyboard is only a scroll); a second finger: no blur", () => {
    field.blur();
    blurs = 0;
    touch("touchstart", { y: 300 });
    touch("touchmove", { y: 360 });
    scrollList(340);
    touch("touchend", { y: 360 });
    expect(blurs).toBe(0);
    field.focus();
    touch("touchstart", { y: 300, fingers: 2 });
    touch("touchmove", { y: 360, fingers: 2 });
    scrollList(340);
    expect(blurs).toBe(0);
  });

  it("a keyboard's or a screen reader's scrolling (no touch events): never blurs", () => {
    for (const to of [300, 200, 100]) scrollList(to);
    expect(blurs).toBe(0);
  });
});
