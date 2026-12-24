// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pills } from "../src/ui/Pills.jsx";
import { TablePreview } from "../src/ui/TablePreview.jsx";
import { WideTable } from "../src/ui/WideTable.jsx";
import { rulesFor, stylesheet } from "./css-rules.js";

// A table wider than its place scrolls sideways inside it. On a phone nothing said so when a column happened to end at the edge: the side
// where more is fades, and is whole again at the end.

/** Boxes `inner` px wide in a place of `outer` px (jsdom lays nothing out). */
const widths = (outer, inner) => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(outer);
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(inner);
};
const scrollTo = (box, left) =>
  act(() => {
    box.scrollLeft = left;
    fireEvent.scroll(box);
  });
const cut = (box) => box.dataset.cut;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("a table that goes on past its box", () => {
  it("says at which side more is, while there is more: the right at first, both on the way, the left at the end", () => {
    widths(300, 700);
    const { container } = render(<WideTable className="md-table"><table /></WideTable>);
    const box = container.querySelector(".md-table");
    expect(cut(box)).toBe("after");
    scrollTo(box, 150);
    expect(cut(box)).toBe("both");
    scrollTo(box, 400);
    expect(cut(box)).toBe("before");
    scrollTo(box, 0);
    expect(cut(box)).toBe("after");
  });

  it("says nothing of a table that fits, nor of the part of a pixel a zoomed page leaves over", () => {
    widths(300, 301);
    const { container } = render(<WideTable className="md-table"><table /></WideTable>);
    expect(cut(container.querySelector(".md-table"))).toBeUndefined();
  });

  it("the first rows of a file are such a table too, and keep their name and their place in the order of Tab", () => {
    widths(300, 700);
    const { container } = render(<TablePreview name="报价.xlsx" preview={{ columns: ["名称", "价格"], rows: [["甲", "1"]] }} />);
    const box = container.querySelector(".table-preview-scroll");
    expect(cut(box)).toBe("after");
    expect([box.tabIndex, box.getAttribute("role"), box.getAttribute("aria-label")]).toEqual([0, "region", "报价.xlsx 的前几行"]);
  });

  it("a row of tabs says so too: on a phone the last ones may stand outside, and no tab is cut to show it", () => {
    widths(300, 700);
    const { container, rerender } = render(<Pills label="Agent 的资料" options={[["a", "资料"], ["b", "别人"]]} value="a" onChange={() => {}} />);
    const row = container.querySelector(".pills");
    expect([cut(row), row.getAttribute("role"), row.getAttribute("aria-label")]).toEqual(["after", "tablist", "Agent 的资料"]);
    // A tab more or less is measured again, without a scroll or a change of the row's own box.
    widths(300, 300);
    rerender(<Pills label="Agent 的资料" options={[["a", "资料"]]} value="a" onChange={() => {}} />);
    expect(cut(row)).toBeUndefined();
  });

  it("the chosen tab stands clear of the faded edge: when the page opens at it, by the finger and by the keys", () => {
    // Three tabs of 100px in a row of 150px.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
      const row = this.getAttribute("role") === "tablist" ? this : this.parentElement;
      return this === row ? { left: 0, width: 150 } : { left: [...row.children].indexOf(this) * 100 - row.scrollLeft, width: 100 };
    });
    const tabs = [["a", "资料"], ["b", "记忆宫殿"], ["c", "别人"]];
    const picked = vi.fn();
    const { getByRole, rerender } = render(<Pills label="Agent 的资料" options={tabs} value="c" onChange={picked} />);
    const row = getByRole("tablist");
    expect(row.scrollLeft).toBe(175);
    fireEvent.click(getByRole("tab", { name: "记忆宫殿" }));
    fireEvent.keyDown(getByRole("tab", { name: "记忆宫殿" }), { key: "Home" });
    expect(picked.mock.calls).toEqual([["b"], ["a"]]);
    rerender(<Pills label="Agent 的资料" options={tabs} value="b" onChange={picked} />);
    expect(row.scrollLeft).toBe(75);
  });

  it("a diagram taller than its box says it goes on below, and above once scrolled; the stylesheet fades those edges", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
    const { container } = render(<WideTable data-diagram-scroll=""><button type="button" /></WideTable>);
    const box = container.querySelector("[data-diagram-scroll]");
    expect([box.dataset.cutY, cut(box)]).toEqual(["after", undefined]);
    act(() => {
      box.scrollTop = 200;
      fireEvent.scroll(box);
    });
    expect(box.dataset.cutY).toBe("both");
    const rules = stylesheet();
    const said = (selector, name) => rulesFor(rules, selector, null).map((r) => r.decl[name]).filter(Boolean);
    expect(said(".diagram [data-cut-y]", "mask-image")[0]).toMatch(/var\(--cut-before, 0px\).*var\(--cut-above, 0px\).*var\(--cut-below, 0px\)/);
    expect(said(".diagram [data-cut-y]", "mask-composite")).toEqual(["intersect"]);
    expect(said('.diagram :is([data-cut-y="after"], [data-cut-y="both"])', "--cut-below")).toEqual(["28px"]);
    expect(said('.diagram :is([data-cut-y="before"], [data-cut-y="both"])', "--cut-above")).toEqual(["28px"]);
  });

  it("the stylesheet fades the side that is cut, and only that one", () => {
    const rules = stylesheet();
    const said = (selector, name) => rulesFor(rules, selector, null).map((r) => r.decl[name]).filter(Boolean);
    expect(said(".wide-table[data-cut]", "mask-image")).toEqual(["linear-gradient(to right, transparent, black var(--cut-before), black calc(100% - var(--cut-after)), transparent)"]);
    expect(said(".wide-table[data-cut]", "--cut-before")).toEqual(["0px"]);
    expect(said(".wide-table[data-cut]", "--cut-after")).toEqual(["0px"]);
    expect(said('.wide-table:is([data-cut="before"], [data-cut="both"])', "--cut-before")).toEqual(["28px"]);
    expect(said('.wide-table:is([data-cut="after"], [data-cut="both"])', "--cut-after")).toEqual(["28px"]);
    // Two tabs' words stand 30px apart and more: the fade is wider than that, so there is always a word in it. A chosen tab comes clear of it.
    expect(said('.pills:is([data-cut="after"], [data-cut="both"])', "--cut-after")).toEqual(["72px"]);
    expect(said('.pills:is([data-cut="before"], [data-cut="both"])', "--cut-before")).toEqual(["72px"]);
    expect(said(".pills", "scroll-padding-inline")).toEqual(["72px"]);
  });
});
