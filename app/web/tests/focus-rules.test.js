// @vitest-environment jsdom
// Where the focus may go when what had it went away (ui/focusRules.js): never a line kept from a screen reader, and the outline a
// keyboard needs is not drawn round a heading nobody pressed.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { neighboursOf, restoreFocus, shown } from "../src/ui/focusRules.js";
import { rulesFor, stylesheet } from "./css-rules.js";

beforeEach(() => {
  // (jsdom draws nothing: every element that is in the page counts as drawn.)
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}]);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("an empty line hidden from screen readers never takes the focus: the item that names itself does", () => {
  document.body.innerHTML = `<ol aria-label="消息"><li><input></li><li aria-hidden="true"></li></ol>`;
  const field = document.querySelector("input");
  const neighbours = neighboursOf(field);
  field.focus();
  field.remove();
  expect(shown(document.querySelector("[aria-hidden]"))).toBe(false);
  expect(restoreFocus({ neighbours, anchors: [document.querySelector("ol")] })).toBe(true);
  expect(document.activeElement).toBe(document.querySelector("ol"));
});

it("a heading that takes the focus as the page changes is not outlined (it cannot be pressed); everything else is", () => {
  const rules = stylesheet();
  const outline = (selector) => rulesFor(rules, selector, null).map((r) => r.decl.outline);
  expect(outline(':is(h1, h2, h3)[tabindex="-1"]:focus-visible')).toEqual(["none"]);
  expect(outline(":focus-visible")).toEqual(["2px solid var(--focus)"]);
});
