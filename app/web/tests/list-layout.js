// What jsdom lacks for a chat: a message list with a layout. (Its spies go with `vi.restoreAllMocks()`.)
import { vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";

export const ROW = 50;
export const BOX = 600;
export const messageList = () => document.querySelector("ol.messages");
export const isList = (node) => node.matches?.("ol.messages");
const hidden = (list) => list.style.display === "none";

/**
 * A message list 600 px high whose rows are 50 px each, which can be scrolled as far as its rows reach. (While the first page is on its way its
 * few rows stand at the bottom: styles.css `.first-read`.) While it is `display: none` nothing of it has a box, and it is at 0.
 */
export function layOutList() {
  const top = new WeakMap();
  const end = (node) => Math.max(0, node.children.length * ROW - BOX);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
    return isList(this) && !hidden(this) ? BOX : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function height() {
    return isList(this) && !hidden(this) ? Math.max(BOX, this.children.length * ROW) : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function read() {
    return Math.min(top.get(this) ?? 0, isList(this) && !hidden(this) ? end(this) : 0);
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function write(to) {
    top.set(this, isList(this) && !hidden(this) ? Math.max(0, Math.min(to, end(this))) : 0);
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
    const row = isList(this.parentNode ?? {}) && !hidden(this.parentNode) ? [...this.parentNode.children].indexOf(this) : -1;
    const above = row >= 0 && this.parentNode.classList.contains("first-read") ? Math.max(0, BOX - this.parentNode.children.length * ROW) : 0;
    const y = row < 0 ? 0 : above + row * ROW - this.parentNode.scrollTop;
    return { top: y, bottom: y + (row < 0 ? 0 : ROW), left: 0, right: 0, width: 0, height: row < 0 ? 0 : ROW, x: 0, y, toJSON: () => ({}) };
  });
  // (A browser tells of the scroll after the frame, not within the call.)
  Element.prototype.scrollIntoView = function toMiddle() {
    const box = this.parentNode;
    if (!isList(box ?? {})) return;
    box.scrollTop = [...box.children].indexOf(this) * ROW - (BOX - ROW) / 2;
    setTimeout(() => act(() => void fireEvent.scroll(box)), 0);
  };
}
