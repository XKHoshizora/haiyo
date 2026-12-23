// @vitest-environment jsdom
// Where the focus may go when what had it went away (ui/focusRules.js): never a line kept from a screen reader; and a keyboard sees where it is.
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

it("whatever has the focus shows it to a keyboard, the heading of a page that opened included", () => {
  const rules = stylesheet();
  expect(rulesFor(rules, ":focus-visible", null).map((r) => r.decl.outline)).toEqual(["2px solid var(--focus)"]);
  const unseen = rules.filter((r) => /^(none|0)$/.test(r.decl.outline ?? "")).flatMap((r) => r.selectors);
  expect(unseen.filter((s) => /\bh[1-6]\b|tabindex/.test(s))).toEqual([]);
});
