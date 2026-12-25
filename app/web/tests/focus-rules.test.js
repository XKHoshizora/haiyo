// @vitest-environment jsdom
// Where the focus may go when what had it went away (ui/focusRules.js): never a line kept from a screen reader; and a keyboard sees where it is,
// on whatever it can act on.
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

it("whatever a person can act on shows the focus to a keyboard; a heading, which the app focuses for a screen reader when a page opens, never draws a ring, on any page", () => {
  const rules = stylesheet();
  expect(rulesFor(rules, ":focus-visible", null).map((r) => r.decl.outline)).toEqual(["2px solid var(--focus)"]);
  expect(rulesFor(rules, ":is(h1, h2, h3, h4, h5, h6):focus-visible", null).map((r) => r.decl.outline)).toEqual(["none"]);
  // The one place for all pages: no rule gives a heading its ring back, and nothing else that takes the focus by tabindex loses its own.
  const naming = (pattern) => rules.filter((r) => "outline" in r.decl).flatMap((r) => r.selectors).filter((s) => pattern.test(s));
  expect(naming(/\bh[1-6]\b/)).toEqual([":is(h1, h2, h3, h4, h5, h6):focus-visible"]);
  expect(naming(/tabindex/)).toEqual([]);
});

it("a list that takes the focus itself on opening draws no frame round all of its options: the one the keyboard is on is marked in it; where forced colours take that mark away, the frame is there", () => {
  const rules = stylesheet();
  // (A transparent outline: forced colours draw it in a colour of theirs.)
  for (const list of [".select-list", ".model-select .ams-list"]) expect(rulesFor(rules, `${list}:focus-visible`, null).map((r) => r.decl), list).toEqual([{ "outline-color": "transparent" }]);
  expect(rulesFor(rules, ".select-option.active", null)[0].decl.background).toBe("var(--purple-tint)");
});
