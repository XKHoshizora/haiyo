// @vitest-environment jsdom
// The chart of a table an Agent made (design 2026-12-23; ui/ChartPreview.jsx): every number printed is a word the service sent, every length
// is drawn from the number it sent beside it, and nothing of it is said by a drawing or a colour alone.
import "./markdown-ready.js";
import { openReplyChat, row } from "./message-chat.js";
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A1, AG1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, wire } from "./fixtures.js";
import { installBrowser } from "./harness.jsx";
import { ChartPreview } from "../src/ui/ChartPreview.jsx";
import * as M from "../src/data/model.js";
import { toView } from "../src/data/viewmodel.js";

beforeEach(() => installBrowser());
afterEach(cleanup);

const BARS = {
  kind: "bar",
  names: "日期",
  labels: ["9月", "10月", "11月"],
  series: [{ title: "支出（元）", unit: "元", values: ["3,420.00", "5,180.00", "2,960.00"], exact: [3420, 5180, 2960], total: "11,560.00" }],
  note: "按月合计，共 46 行",
};
const draw = (chart, props = {}) => render(<ChartPreview chart={{ rest: false, ...chart }} name="开销.xlsx" {...props} />).container.querySelector("figure");
const rowsOf = (table) => [...table.querySelectorAll("tr")].map((tr) => [...tr.children].filter((c) => c.getAttribute("aria-hidden") === null).map((c) => c.textContent));
const bars = (root) => [...root.querySelectorAll("tbody .chart-mark")].map((td) => td.querySelector("i") && { left: td.querySelector("i").style.left, width: td.querySelector("i").style.width });

describe("bars", () => {
  it("are a real table: a name, its number as it was sent, the total, the line that says what was added; the bars are hidden from a screen reader", () => {
    const figure = draw(BARS);
    expect(rowsOf(figure)).toEqual([["日期", "支出（元）"], ["9月", "3,420.00"], ["10月", "5,180.00"], ["11月", "2,960.00"], ["合计", "11,560.00"]]);
    expect(figure.querySelector("figcaption").textContent).toBe("按月合计，共 46 行");
    expect(figure.getAttribute("aria-label")).toBe("开销.xlsx 的图");
    expect([...figure.querySelectorAll("tbody th")].every((th) => th.getAttribute("scope") === "row")).toBe(true);
    expect(bars(figure)).toEqual([{ left: "0%", width: "66.02%" }, { left: "0%", width: "100%" }, { left: "0%", width: "57.14%" }]);
  });

  it("start from zero: below zero to the left of a line; an empty cell and a zero have no bar", () => {
    const one = (exact) => bars(draw({ kind: "bar", names: "名", labels: exact.map((_, i) => `n${i}`), series: [{ title: "数", values: exact.map((n) => String(n ?? "")), exact }] }));
    expect(one([30, -10, null, 0])).toEqual([{ left: "25%", width: "75%" }, { left: "0%", width: "25%" }, null, null]);
    cleanup();
    expect(one([-5, -10])).toEqual([{ left: "50%", width: "50%" }, { left: "0%", width: "100%" }]);
    cleanup();
    expect(one([0, 0])).toEqual([null, null]);
  });

  it("are as long as the numbers are, not as they are printed", () => {
    const figure = draw({ kind: "bar", names: "名", labels: ["甲", "乙"], series: [{ title: "数", values: ["2", "1"], exact: [1.5, 1.2] }] });
    expect(bars(figure).map((b) => b.width)).toEqual(["100%", "80%"]);
    expect(rowsOf(figure).slice(1)).toEqual([["甲", "2"], ["乙", "1"]]);
  });

  it("columns of one unit share a scale and a width, another unit has its own scale; the row of the rest has its number and no bar", () => {
    const chart = {
      kind: "bar",
      names: "店",
      labels: ["甲", "乙", "其余 188 项"],
      rest: true,
      series: [
        { title: "收入（元）", unit: "元", values: ["100", "50", "9,000"], exact: [100, 50, 9000], total: "9,150" },
        { title: "支出（元）", unit: "元", values: ["25", "10", "在表格里"], exact: [25, 10, null] },
        { title: "重量（kg）", unit: "kg", values: ["2", "1", "在表格里"], exact: [2, 1, null] },
      ],
    };
    const figure = draw(chart);
    const [a, b, c] = [...figure.querySelectorAll("table")];
    expect([a, b, c].map((t) => bars(t).map((x) => x?.width))).toEqual([["100%", "50%", undefined], ["25%", "10%", undefined], ["100%", "50%", undefined]]);
    expect(rowsOf(b).at(-1)).toEqual(["其余 188 项", "在表格里"]);
    // The widths are the figure's, not a table's: every track is as long as the others (e2e/charts.mjs measures them).
    expect(figure.style.getPropertyValue("--number")).toBe("4em");
    expect([a, b, c].map((t) => [t.getAttribute("style"), [...t.querySelectorAll("col")].map((col) => col.className)])).toEqual(Array(3).fill([null, ["chart-name", "", "chart-number"]]));
  });
});

describe("a share", () => {
  const SHARE = { kind: "pie", names: "类别", labels: ["房租", "吃饭", "车"], series: [{ title: "支出（元）", unit: "元", values: ["6,000", "3,000", ""], exact: [6000, 3000, null], shares: ["66.7%", "33.3%", ""], total: "9,000" }] };
  it("is a ring hidden from a screen reader, and its rows with amount and percent", () => {
    const figure = draw(SHARE);
    expect(figure.querySelector("svg.chart-ring").getAttribute("aria-hidden")).toBe("true");
    expect(figure.querySelectorAll("circle")).toHaveLength(2);
    expect(rowsOf(figure)).toEqual([["类别", "支出（元）", "占比"], ["房租", "6,000", "66.7%"], ["吃饭", "3,000", "33.3%"], ["车", "", ""], ["合计", "9,000", ""]]);
    // Before a name is the shade of its piece, and no bar: the ring shows the sizes. A name without a piece has none.
    const [circles, swatches] = [[...figure.querySelectorAll("circle")], [...figure.querySelectorAll("tbody th > .chart-swatch")]];
    expect(figure.querySelector(".chart-mark, .chart-track")).toBeNull();
    expect(swatches.map((i) => [i.getAttribute("aria-hidden"), i.style.opacity, i.style.visibility])).toEqual([...circles.map((c) => ["true", c.style.opacity, ""]), ["true", "", "hidden"]]);
  });

  it("has pieces of the numbers themselves: 1.49 and 1.51 are half each, printed as 1 and 2", () => {
    const figure = draw({ ...SHARE, labels: ["甲", "乙"], series: [{ title: "数", values: ["2", "1"], exact: [1.51, 1.49], shares: ["50.3%", "49.7%"] }] });
    expect([...figure.querySelectorAll("circle")].map((c) => c.getAttribute("stroke-dasharray"))).toEqual(["49.33 50.67", "48.67 51.33"]);
  });

  it("one name alone is the whole ring", () => {
    const [circle, ...more] = draw({ ...SHARE, labels: ["房租"], series: [{ title: "支出", values: ["5"], exact: [5], shares: ["100.0%"] }] }).querySelectorAll("circle");
    expect(more).toEqual([]);
    expect(circle.getAttribute("stroke-dasharray")).toBe("100.00 0.00");
  });
});

describe("a line", () => {
  const LINE = {
    kind: "line",
    names: "日期",
    labels: ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-11"],
    series: [{ title: "体重（kg）", unit: "kg", values: ["61.5", "", "60.0", "60.5"], exact: [61.5, null, 60, 60.5] }],
  };
  it("stands at the days' true distance with a gap where a cell is empty; its highest, lowest and every number can be read", () => {
    const figure = draw(LINE);
    expect(figure.querySelector(".chart-plot").getAttribute("aria-hidden")).toBe("true");
    expect(figure.querySelector(".chart-plot path").getAttribute("d")).toBe("M0 0h0.01M20 100L100 66.67");
    expect([...figure.querySelectorAll(".chart-ends > div")].map((d) => d.textContent)).toEqual(["最高2026-03-01 61.5", "最低2026-03-03 60.0"]);
    const details = figure.querySelector("details");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary").textContent).toBe("数字");
    expect(rowsOf(details)).toEqual([["日期", "体重（kg）"], ["2026-03-01", "61.5"], ["2026-03-02", ""], ["2026-03-03", "60.0"], ["2026-03-11", "60.5"]]);
  });

  it("months stand at their first days (`at`); days that go back stand evenly", () => {
    const pathOf = (chart) => draw({ kind: "line", names: "日期", series: [{ title: "数", values: ["1", "2", "3"], exact: [1, 2, 3] }], ...chart }).querySelector(".chart-plot path").getAttribute("d");
    expect(pathOf({ labels: ["2月", "3月", "4月"], at: ["2026-02-01", "2026-03-01", "2026-04-01"] })).toBe("M0 100L47.46 50L100 0");
    cleanup();
    expect(pathOf({ labels: ["2026-03-09", "2026-03-01", "2026-03-10"] })).toBe("M0 100L50 50L100 0");
  });

  it("all the same number is a level line with one point named; names that are no days stand evenly", () => {
    const figure = draw({ kind: "line", names: "周", labels: ["一", "二", "三"], series: [{ title: "数", values: ["5", "5", "5"], exact: [5, 5, 5] }] });
    expect(figure.querySelector(".chart-plot path").getAttribute("d")).toBe("M0 50L50 50L100 50");
    expect(figure.querySelectorAll(".chart-ends > div")).toHaveLength(1);
  });

  it("a tap on the drawing opens the file; a tap in the numbers does not", () => {
    const onClick = vi.fn();
    const figure = draw(LINE, { tap: { onClick } });
    fireEvent.click(figure.querySelector("summary"));
    fireEvent.click(figure.querySelector("details td"));
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(figure.querySelector(".chart-plot"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("in the chat", () => {
  const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const rows = { columns: ["日期"], rows: [["2026-09-03"]], rowCount: 1, columnCount: 1 };
  const file = (chart) => ({ id: "00000000-0000-4000-8000-0000000e0001", name: "开销.xlsx", size: 1200, inline: false, mime: xlsx, preview: { ...rows, chart } });
  const viewed = (chart) => {
    const model = M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 })], [wire(A1, 1, AG1, "好了", { files: [file(chart)] })], [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);
    return toView(model, { now: Date.now() }).convs[A1].messages[0].files[0].preview;
  };

  it("one whole chart is read; anything else leaves the first rows, as they were before there were charts", () => {
    expect(viewed(BARS)).toMatchObject({ ...rows, chart: BARS });
    const series = BARS.series[0];
    for (const bad of [undefined, null, "bar", { ...BARS, kind: "radar" }, { ...BARS, labels: [] }, { ...BARS, labels: [1, 2, 3] }, { ...BARS, series: [] }, { ...BARS, series: [null] }, { ...BARS, series: [{ ...series, values: ["1"] }] }, { ...BARS, series: [{ ...series, values: [1, 2, 3] }] }, { ...BARS, series: [{ ...series, exact: undefined }] }, { ...BARS, series: [{ ...series, exact: [1] }] }, { ...BARS, series: [{ ...series, exact: ["1", "2", "3"] }] }, { ...BARS, series: [{ ...series, shares: ["1%"] }] }, { ...BARS, at: ["2026-09-01"] }, { ...BARS, note: 3 }]) {
      expect(viewed(bad), JSON.stringify(bad)).toStrictEqual(rows);
    }
  });

  it("the chart stands right under the file's card, in the place of the first rows; its size and the download stay the card's", async () => {
    await openReplyChat([wire(A1, 1, ME_ID, "画成图"), wire(A1, 2, AG1, "十月最多。", { files: [file(BARS)] })]);
    const card = row(2).querySelector(".file-card");
    expect(card.nextElementSibling.className).toBe("chart-preview");
    expect(row(2).querySelector(".table-preview")).toBeNull();
    expect(card.querySelectorAll("a[download]")).toHaveLength(1);
  });
});
