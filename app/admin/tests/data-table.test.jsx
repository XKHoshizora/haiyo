import { describe, expect, it, vi } from "vitest";
import { fireEvent, render as renderBare, screen, within } from "@testing-library/react";
import { Button, Tag } from "antd";
import { DataTable } from "../src/kit/DataTable.jsx";
import { AdminProviders, makeQueryClient } from "../src/kit/providers.jsx";

/** Inside the app's own providers (antd's zh_CN, no space put inside a two-character button). */
const render = (element) => renderBare(<AdminProviders api={null} queryClient={makeQueryClient()}>{element}</AdminProviders>);

/**
 * kit/DataTable.jsx, every list of the back office: antd's Table from a tablet's width up, exactly as before; at a phone's width one card
 * per row — each titled column a 「label：value」 line (empty ones left out), the untitled column's buttons at the bottom of the card.
 */

const ROWS = [
  { id: "a1", name: "第一", count: 0, note: "", state: "open" },
  { id: "b2", name: "第二", count: 12, note: "备注", state: "done" },
];

function list(onOpen, props = {}) {
  const columns = [
    { title: "名称", dataIndex: "name" },
    { title: "次数", dataIndex: "count" },
    { title: "备注", dataIndex: "note" },
    { title: "状态", dataIndex: "state", render: (s) => <Tag>{s === "open" ? "可用" : "已用完"}</Tag> },
    { title: "", key: "act", render: (_, row) => (row.state === "open" ? <Button size="small" onClick={() => onOpen(row.id)}>打开</Button> : null) },
  ];
  return <DataTable rowKey="id" columns={columns} dataSource={ROWS} pagination={false} locale={{ emptyText: "还没有" }} {...props} />;
}

const cards = () => [...document.querySelectorAll(".ant-card[data-row-key]")];
const lines = (card) => [...card.querySelectorAll(".ant-descriptions-item")].map((item) => [item.querySelector(".ant-descriptions-item-label").textContent, item.querySelector(".ant-descriptions-item-content").textContent]);

describe("DataTable", () => {
  it("from a tablet's width up: antd's Table, columns as wide as their content, its rows keyed as before", () => {
    render(list(() => {}));
    expect(document.querySelector(".ant-table")).toBeTruthy();
    expect(cards()).toHaveLength(0);
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["名称", "次数", "备注", "状态", ""]);
    expect([...document.querySelectorAll("tbody tr[data-row-key]")].map((r) => r.getAttribute("data-row-key"))).toEqual(["a1", "b2"]);
    // (`scroll.x: max-content`: antd's scrolling table, which sizes the columns to their content.)
    expect(document.querySelector(".ant-table-content table").style.minWidth).toBe("100%");
    expect(document.querySelector(".ant-table-content table").style.width).toBe("max-content");
  });

  it("a screen's own scroll is kept", () => {
    render(list(() => {}, { scroll: { x: 890 }, tableLayout: "fixed" }));
    const table = document.querySelector(".ant-table-content table");
    expect(table.style.width).toBe("890px");
    expect(table.style.tableLayout).toBe("fixed");
  });

  it("at a phone's width: no table, one card per row, each titled column a 「label：value」 line (an empty one left out, 0 kept), the row's button at the bottom", () => {
    window.innerWidth = 390;
    const onOpen = vi.fn();
    render(list(onOpen));
    expect(document.querySelector(".ant-table")).toBeNull();
    expect(cards().map((c) => c.getAttribute("data-row-key"))).toEqual(["a1", "b2"]);
    const [first, second] = cards();
    expect(lines(first)).toEqual([
      ["名称", "第一"],
      ["次数", "0"],
      ["状态", "可用"],
    ]);
    expect(lines(second)).toEqual([
      ["名称", "第二"],
      ["次数", "12"],
      ["备注", "备注"],
      ["状态", "已用完"],
    ]);
    // The button is in the card's footer, under its lines, and works; a row without one has no footer.
    const button = within(first).getByRole("button", { name: "打开" });
    expect(first.querySelector(".ant-card-actions").contains(button)).toBe(true);
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledWith("a1");
    expect(second.querySelector(".ant-card-actions")).toBeNull();
  });

  it("at a phone's width, an empty list says the table's empty line", () => {
    window.innerWidth = 390;
    render(list(() => {}, { dataSource: [] }));
    expect(screen.getByText("还没有")).toBeTruthy();
    expect(document.querySelector(".ant-table")).toBeNull();
  });
});
