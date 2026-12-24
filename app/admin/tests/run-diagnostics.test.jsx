import { fireEvent, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { PersonScreen } from "../src/screens/Person.jsx";
import { fakeServer } from "./fake-server.js";
import { renderSignedIn } from "./render.jsx";

const person = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const page = `/api/admin/people/${person}`;
const path = `/api/admin/runs/${id}/diagnostics`;
const at = "2026-12-13T00:00:00.000Z";
const record = {
  version: 1, window_tokens: 16000, window_basis: "default", output_cap: 9024, thinking_allowance: 6976, reasoning_asked: "max", reasoning_sent: "high",
  system_tokens: 813, history_budget: 400, tool_reservation: 5000, shown_entries: 1, summary_backlog: 10, summary_carried: false,
  tools_offered: 2, tools_removed_for_room: false, drawing: "offered", tool_rounds: 1, forced_final: "room", plain_fallback: false,
};

async function open(diagnostics) {
  const server = fakeServer({
    [`GET ${page}`]: () => ({ json: { id: person, free: { used: "0", allowance: "1" }, joinedAt: at, grantLeft: null } }),
    [`GET ${page}/ledger`]: () => ({ json: { rows: [], next: null } }),
    [`GET ${page}/usage`]: () => ({ json: { since: at, days: [{ day: "2026-12-13", runs: 1 }] } }),
    [`GET ${page}/usage/runs`]: () => ({ json: { rows: [{ id, at }], next: null } }),
    [`GET ${path}`]: () => ({ json: { diagnostics } }),
  });
  renderSignedIn(server, <PersonScreen id={person} />);
  fireEvent.click(await screen.findByRole("tab", { name: "用量" }));
  expect(await screen.findByText("2026-12-13")).toBeTruthy();
  const button = await screen.findByRole("button", { name: "查看记录" });
  expect(screen.getByText(id)).toBeTruthy();
  expect(server.to("GET", path)).toHaveLength(0);
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  expect(server.to("GET", path)).toHaveLength(1);
  return within(dialog);
}

it.each([1024, 390])("the reply line at %i pixels opens only the selected record and explains the room in Chinese", async (width) => {
  window.innerWidth = width;
  const dialog = await open(record);
  expect(await dialog.findByText("剩余空间不足")).toBeTruthy();
  expect(dialog.queryByText("缩小上下文后重试")).toBeNull();
  expect(dialog.queryByText("承诺后未调用工具")).toBeNull();
  for (const text of ["16,000", "默认值", "9,024", "6,976", "最高", "高", "813", "400", "5,000", "已提供画图工具", "首次展示的对话条数", "待总结的消息数"]) {
    expect(dialog.getByText(text)).toBeTruthy();
  }
});

it("a count of waiting messages that stopped at its bound is shown as at least so many", async () => {
  const dialog = await open({ ...record, summary_backlog: 1080 });
  expect(await dialog.findByText("至少 1,080")).toBeTruthy();
});

it("shows whether the reply was checked, continued and called a tool on that turn", async () => {
  const dialog = await open({ ...record, version: 8, window_retry: false, floor_kept: true, gist_outcome: null,
    promise: { asked: true, followed_up: true, acted: false } });
  expect(await dialog.findByText("承诺后未调用工具")).toBeTruthy();
  expect(dialog.getByText("已判断，跟进时未调用工具")).toBeTruthy();
});

it("a level the upstream refused shows the model's own default as the level sent", async () => {
  const dialog = await open({ ...record, version: 9, window_retry: false, floor_kept: true, gist_outcome: null, reasoning_basis: "saved", audio: null,
    promise: { asked: false, followed_up: false, acted: false }, reasoning_left_out: true, cache_read_tokens: null, cache_write_tokens: null });
  expect(await dialog.findByText("模型默认（不接受设定的强度）")).toBeTruthy();
  expect(dialog.queryByText("高")).toBeNull();
});

it("shows what the vendor says came from its cache and went into it, and tells silence from zero", async () => {
  const dialog = await open({ ...record, version: 9, window_retry: false, floor_kept: true, gist_outcome: null,
    promise: { asked: false, followed_up: false, acted: false }, cache_read_tokens: 12345, cache_write_tokens: null });
  expect(await dialog.findByText("从缓存读取的输入")).toBeTruthy();
  expect(dialog.getByText("12,345")).toBeTruthy();
  expect(dialog.getByText("写入缓存的输入")).toBeTruthy();
  expect(dialog.getByText("供应商没有报告")).toBeTruthy();
});

it("shows a smaller second plan only when the record says whether the reply tried again", async () => {
  const dialog = await open({ ...record, version: 2, window_retry: true });
  expect(await dialog.findByText("缩小上下文后重试")).toBeTruthy();
});

it("a reply that kept its last exchanges still says whether it retried", async () => {
  const dialog = await open({ ...record, version: 3, window_retry: false, floor_kept: true });
  expect(await dialog.findByText("保留了最近的对话")).toBeTruthy();
  expect(dialog.getByText("缩小上下文后重试")).toBeTruthy();
});

it("the outcome says when the writer had no allowance", async () => {
  const dialog = await open({ ...record, version: 4, window_retry: false, floor_kept: true, gist_outcome: "no_allowance" });
  expect(await dialog.findByText("记忆额度不足")).toBeTruthy();
});

it("a plan whose call never opened shows all seven observations as unsent", async () => {
  const dialog = await open({
    ...record, reasoning_sent: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
  });
  expect(await dialog.findAllByText("未发出")).toHaveLength(7);
  for (const text of ["16,000", "最高", "400", "5,000", "10"]) expect(dialog.getByText(text)).toBeTruthy();
  expect(dialog.queryByText("没有强制结束")).toBeNull();
});

it("an opened stream whose tool offer is unknown is distinct from an unsent reply", async () => {
  const dialog = await open({ ...record, drawing: "unknown" });
  expect(await dialog.findByText("不确定是否提供了画图工具")).toBeTruthy();
  expect(dialog.queryByText("未发出")).toBeNull();
});

it("an unknown reply has no invented counts or reason", async () => {
  const dialog = await open(null);
  expect(await dialog.findByText("没有这次回复的记录")).toBeTruthy();
  expect(dialog.queryByText("首次展示的对话条数")).toBeNull();
});

it("a reply that had room for no tools was never forced to end a tool round", async () => {
  const dialog = await open({ ...record, tools_offered: 0, tools_removed_for_room: true, drawing: "removed_for_room", tool_rounds: 0, forced_final: null });
  expect(await dialog.findByText("空间不足，已移除画图工具")).toBeTruthy();
  expect(dialog.getByText("没有强制结束")).toBeTruthy();
});
