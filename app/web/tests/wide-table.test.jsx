// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("the stylesheet fades the side that is cut, and only that one", () => {
    const rules = stylesheet();
    const said = (selector, name) => rulesFor(rules, selector, null).map((r) => r.decl[name]).filter(Boolean);
    expect(said(".wide-table[data-cut]", "mask-image")).toEqual(["linear-gradient(to right, transparent, black var(--cut-before), black calc(100% - var(--cut-after)), transparent)"]);
    expect(said(".wide-table[data-cut]", "--cut-before")).toEqual(["0px"]);
    expect(said(".wide-table[data-cut]", "--cut-after")).toEqual(["0px"]);
    expect(said('.wide-table:is([data-cut="before"], [data-cut="both"])', "--cut-before")).toEqual(["28px"]);
    expect(said('.wide-table:is([data-cut="after"], [data-cut="both"])', "--cut-after")).toEqual(["28px"]);
  });
});
