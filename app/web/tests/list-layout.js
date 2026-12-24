// What jsdom lacks for a chat: a message list with a layout. (Its spies go with `vi.restoreAllMocks()`.)
import { vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";

export const ROW = 50;
export const BOX = 600;
export const messageList = () => document.querySelector("ol.messages");
export const isList = (node) => node.matches?.("ol.messages");
const hidden = (list) => list.style.display === "none";

/**
 * A message list 600 px high whose rows are 50 px each (`tall`: other heights, by message or whisper), which can be scrolled as far as its rows reach.
 * (While the first page is on its way its few rows stand at the bottom: styles.css `.first-read`.) While it is `display: none` nothing of it
 * has a box, and it is at 0.
 */
export function layOutList(tall = {}) {
  const top = new WeakMap();
  const heightOf = (row) => tall[row.dataset.msg ?? row.dataset.whisper] ?? ROW;
  const heightOfAll = (rows) => rows.reduce((sum, row) => sum + heightOf(row), 0);
  const above = (row) => heightOfAll([...row.parentNode.children].slice(0, [...row.parentNode.children].indexOf(row)));
  const end = (node) => Math.max(0, heightOfAll([...node.children]) - BOX);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
    return isList(this) && !hidden(this) ? BOX : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function height() {
    return isList(this) && !hidden(this) ? Math.max(BOX, heightOfAll([...this.children])) : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function read() {
    return Math.min(top.get(this) ?? 0, isList(this) && !hidden(this) ? end(this) : 0);
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function write(to) {
    top.set(this, isList(this) && !hidden(this) ? Math.max(0, Math.min(to, end(this))) : 0);
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
    const drawn = isList(this.parentNode ?? {}) && !hidden(this.parentNode);
    const free = drawn && this.parentNode.classList.contains("first-read") ? Math.max(0, BOX - heightOfAll([...this.parentNode.children])) : 0;
    const y = drawn ? free + above(this) - this.parentNode.scrollTop : 0;
    const height = drawn ? heightOf(this) : 0;
    return { top: y, bottom: y + height, left: 0, right: 0, width: 0, height, x: 0, y, toJSON: () => ({}) };
  });
  // (A browser tells of the scroll after the frame, not within the call.)
  Element.prototype.scrollIntoView = function to({ block } = {}) {
    const box = this.parentNode;
    if (!isList(box ?? {})) return;
    box.scrollTop = above(this) - (block === "center" ? (BOX - heightOf(this)) / 2 : 0);
    setTimeout(() => act(() => void fireEvent.scroll(box)), 0);
  };
}
