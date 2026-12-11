import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { formatTime } from "../src/kit/format.js";
import { ALL_PERMISSIONS, LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/** 举报 (§1.2, §2d, §2f). The list knows nothing of the material; even a successful proof cannot open it before its receipt. */
const ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  agentId: "22222222-2222-4222-8222-222222222222",
  reporterId: "33333333-3333-4333-8333-333333333333",
  createdAt: "2026-12-05T01:02:00.000Z",
  reason: "spam",
  outcome: null,
  disabled: false,
  agentGone: false,
};
const BASE = "/api/admin/reports";
const MATERIAL = `${BASE}/${ROW.id}/material`;
const PICTURE = `${BASE}/${ROW.id}/picture`;
const VERIFY = "/api/admin/auth/two-factor/verify-totp";
const page = (rows, next = null) => ({ json: { rows, next } });

function reports(extra = {}, permissions = ALL_PERMISSIONS) {
  const server = fakeServer({
    ...signedInRoutes(permissions),
    [`GET ${BASE}`]: () => page([ROW]),
    "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
    [`POST ${VERIFY}`]: () => ({ json: { user: {} } }),
    ...extra,
  });
  renderApp(server, "/reports");
  return server;
}

const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
async function open(label) {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("为了安全，请再确认一次是你：")).toBeTruthy();
  expect(dialog.queryByText("试用补充")).toBeNull();
  expect(dialog.getByText("选填，只能用字母、数字和横线")).toBeTruthy();
  return dialog;
}
async function confirm(server, dialog, label, command, index = 0) {
  if (dialog.queryByLabelText("登录邮箱")) type("登录邮箱", "owner@example.test");
  type("密码", "test-password");
  type("验证码", "123456");
  fireEvent.click(dialog.getByRole("button", { name: label }));
  const path = `/api/admin/commands/${command}`;
  await waitFor(() => expect(server.to("POST", path).length).toBe(1));
  const sent = server.to("POST", path)[0].body;
  expect(sent.input).toEqual(command === "agent.enable" ? { agentId: ROW.agentId } : { reportId: ROW.id });
  expect(sent.reasonCategory).toBe("other");
  expect(server.to("POST", VERIFY)[index].body.proof).toEqual({ command, ...sent });
  return sent.operationId;
}

describe("举报", () => {
  it("the menu and the direct address require reports.read; permission to see material or moderate alone opens neither", async () => {
    const server = reports({}, ["reports.material", "agents.moderate", "people.read"]);
    expect(await screen.findByPlaceholderText("完整的邮箱、用户名或 ID")).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "举报" })).toBeNull();
    expect(server.to("GET", BASE)).toHaveLength(0);
  });

  it("a reader gets time, ids and the same four reasons as the people, by pages, with no action and no material", async () => {
    const next = ["harassment", "privacy", "other"].map((reason, i) => ({ ...ROW, reason, id: ROW.id.slice(0, -1) + (i + 2) }));
    const server = reports({ [`GET ${BASE}`]: ({ query }) => ["looks", "handled"].includes(query.get("queue")) ? page([]) : query.get("after") === ROW.id ? page(next) : page([ROW], ROW.id) }, ["reports.read"]);
    expect(await screen.findByRole("menuitem", { name: "举报" })).toBeTruthy();
    const row = within((await screen.findByText("垃圾信息或广告")).closest("tr"));
    for (const value of [ROW.id, ROW.agentId, ROW.reporterId, formatTime(ROW.createdAt)]) expect(row.getByText(value)).toBeTruthy();
    expect(row.queryByRole("button")).toBeNull();
    click("加载更多");
    expect(await screen.findByText("骚扰")).toBeTruthy();
    expect(screen.getByText("泄露隐私")).toBeTruthy();
    expect(screen.getByText("其他")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    expect(server.to("GET", MATERIAL)).toHaveLength(0);
    tab("已处理");
    expect(await screen.findByText("还没有处理过的举报")).toBeTruthy();
    tab("形象举报");
    expect(await screen.findByText("没有待处理的形象举报")).toBeTruthy();
  });

  it("a failed list can be read again; an empty one says so", async () => {
    let failed = true;
    reports({ [`GET ${BASE}`]: () => failed ? LOST : page([]) });
    expect(await screen.findByText("连不上服务器，请检查网络后再试")).toBeTruthy();
    failed = false;
    click("刷新");
    expect(await screen.findByText("没有待处理的举报")).toBeTruthy();
  });

  it("a phone has one card, with decisions at the bottom; a disable closes that report, and restoring from 已处理 leaves the decision in place", async () => {
    window.innerWidth = 390;
    let outcome = null;
    let disabled = false;
    const server = reports({
      [`GET ${BASE}`]: ({ query }) => page((query.get("queue") === "handled") === !!outcome ? [{ ...ROW, outcome, disabled }] : []),
      "POST /api/admin/commands/agent.disable": ({ body }) => {
        outcome = "disabled";
        disabled = true;
        return receipt(body, "agent.disable", { reportId: ROW.id, agentId: ROW.agentId, outcome, agentGone: false, wasDisabled: false, ended: { queued: 1, running: 2 } });
      },
      "POST /api/admin/commands/agent.enable": ({ body }) => {
        disabled = false;
        return receipt(body, "agent.enable", { agentId: ROW.agentId, wasDisabled: true });
      },
    }, ["reports.read", "agents.moderate"]);
    const card = (await screen.findByText(ROW.agentId)).closest(".ant-card");
    expect(document.querySelector(".ant-table")).toBeNull();
    expect(within(card.querySelector(".ant-card-actions")).getByText("驳回举报")).toBeTruthy();
    expect(screen.queryByText("查看举报材料")).toBeNull();
    const stop = await open("停用这个 Agent");
    expect(stop.getByText("会同时处理这条举报。这个 Agent 只有主人能用。给其他人的回复会停止，排队的也会取消。")).toBeTruthy();
    await confirm(server, stop, "确认停用", "agent.disable");
    expect(await screen.findByText(/已停用这个 Agent 并处理举报 · 已结束 2 个正在进行的回复、1 个排队的回复 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    click("完成");
    expect(await screen.findByText("没有待处理的举报")).toBeTruthy();
    tab("已处理");
    const back = await open("恢复 Agent");
    expect(back.getByText("只解除这个 Agent 的停用。不会恢复主人的账号，也不会改变举报的处理结果。")).toBeTruthy();
    await confirm(server, back, "确认恢复", "agent.enable", 1);
    expect(await screen.findByText(/已恢复 Agent · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    click("完成");
    expect(await screen.findByText("按停用处理")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "恢复 Agent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "驳回举报" })).toBeNull();
  });

  it("驳回举报 only closes the report; a lost answer is checked with its original operation", async () => {
    let lost = true;
    const server = reports({
      "POST /api/admin/commands/report.dismiss": ({ body }) => lost ? LOST : receipt(body, "report.dismiss", { reportId: ROW.id, agentId: ROW.agentId, outcome: "dismissed" }, { replayed: true }),
    });
    const d = await open("驳回举报");
    expect(d.getByText("只驳回这条举报，Agent 的状态不变。")).toBeTruthy();
    await confirm(server, d, "确认驳回", "report.dismiss");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    lost = false;
    click("核对这次操作");
    expect(await screen.findByText(/已驳回举报 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    const calls = server.to("POST", "/api/admin/commands/report.dismiss");
    expect(calls[1].body).toEqual(calls[0].body);
  });

  it("an open report on a disabled Agent can still be handled; when another operator has lifted the ban the receipt says so", async () => {
    const server = reports({
      [`GET ${BASE}`]: () => page([{ ...ROW, disabled: true }]),
      "POST /api/admin/commands/agent.enable": ({ body }) => receipt(body, "agent.enable", { agentId: ROW.agentId, wasDisabled: false }),
    });
    expect(await screen.findByText("已停用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "按停用处理" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "停用这个 Agent" })).toBeNull();
    await confirm(server, await open("恢复 Agent"), "确认恢复", "agent.enable");
    expect(await screen.findByText(/这个 Agent 原本就未停用 · 操作号/)).toBeTruthy();
  });

  it("a decision already made in another tab is said plainly", async () => {
    const server = reports({ "POST /api/admin/commands/report.dismiss": () => ({ status: 409, json: { error: "already_handled" } }) });
    await confirm(server, await open("驳回举报"), "确认驳回", "report.dismiss");
    expect(await screen.findByText("这条举报已经处理过了，请刷新列表")).toBeTruthy();
  });

  it.each([[true, false, "这个 Agent 已删除，已处理举报"], [false, true, "这个 Agent 原已停用，已处理举报"]])("the Agent changed while the decision was open (gone %s, disabled %s)", async (agentGone, wasDisabled, line) => {
    const server = reports({ "POST /api/admin/commands/agent.disable": ({ body }) => receipt(body, "agent.disable", { agentGone, wasDisabled, ended: { running: 0, queued: 0 } }) });
    await confirm(server, await open("停用这个 Agent"), "确认停用", "agent.disable");
    expect(await screen.findByText(new RegExp(line))).toBeTruthy();
  });

  it("a deleted Agent cannot be restored, even if the old decision was a dismissal and the ban still stands", async () => {
    reports({ [`GET ${BASE}`]: ({ query }) => page(query.get("queue") === "handled" ? [{ ...ROW, agentGone: true, disabled: true, outcome: "dismissed" }] : []) });
    await screen.findByText("没有待处理的举报");
    tab("已处理");
    expect(await screen.findByText("已驳回")).toBeTruthy();
    expect(screen.getByText("已删除")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "恢复 Agent" })).toBeNull();
  });
});

describe("查看举报材料", () => {
  const record = (kind = "agent") => ({ body }) => receipt(body, "report.material", { reportId: ROW.id, agentId: ROW.agentId, kind, hasNote: true, hasPicture: kind === "look" });

  it("waits for the recorded operation, shows the note only as text, and closing leaves nothing in the list or storage", async () => {
    const note = "<strong>TEST</strong>";
    let release;
    const server = reports({
      "POST /api/admin/commands/report.material": (request) => new Promise((resolve) => { release = () => resolve(record()(request)); }),
      [`GET ${MATERIAL}`]: () => ({ json: { kind: "agent", note, hasPicture: false } }),
    }, ["reports.read", "reports.material"]);
    const dialog = await open("查看举报材料");
    expect(dialog.getByText("这次查看会记入操作记录。只能查看举报人提交的说明和被举报的形象图片。")).toBeTruthy();
    expect(screen.queryByText("驳回举报")).toBeNull();
    expect(screen.queryByText("停用这个 Agent")).toBeNull();
    const operation = await confirm(server, dialog, "确认查看", "report.material");
    expect(server.to("GET", MATERIAL)).toHaveLength(0);
    release();
    expect(await screen.findByText(/已记录本次查看 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    expect((await screen.findByText(note)).childElementCount).toBe(0);
    expect(server.to("GET", MATERIAL)[0].url).toBe(`${MATERIAL}?operation=${operation}`);
    expect(document.querySelector('img[alt="被举报的形象图片"]')).toBeNull();
    click("完成");
    expect(screen.queryByText(note)).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
    expect(window.location.search).toBe("");
  });

  it("a refusal never reads the note; an expired grant calls for another recorded opening", async () => {
    const server = reports({ "POST /api/admin/commands/report.material": () => ({ status: 403, json: { error: "forbidden" } }) });
    await confirm(server, await open("查看举报材料"), "确认查看", "report.material");
    expect(await screen.findByText("你的角色不能做这件事")).toBeTruthy();
    expect(server.to("GET", MATERIAL)).toHaveLength(0);
    click("取消");
    server.routes["POST /api/admin/commands/report.material"] = record();
    server.routes[`GET ${MATERIAL}`] = () => ({ status: 403, json: { error: "material_not_granted" } });
    const d = await open("查看举报材料");
    type("密码", "test-password");
    type("验证码", "123456");
    fireEvent.click(d.getByRole("button", { name: "确认查看" }));
    expect(await screen.findByText("本次查看已失效，请重新查看举报材料")).toBeTruthy();
  });

  it.each([true, false])("the reported look has only a recorded view and only the authorized picture, when still there (%s)", async (hasPicture) => {
    window.innerWidth = 390;
    const server = reports({
      [`GET ${BASE}`]: ({ query }) => page(query.get("queue") === "looks" ? [{ ...ROW, reason: "look" }] : []),
      "POST /api/admin/commands/report.material": record("look"),
      [`GET ${MATERIAL}`]: () => ({ json: { kind: "look", note: "", hasPicture } }),
    });
    await screen.findByText("没有待处理的举报");
    tab("形象举报");
    expect(await screen.findByText("形象图片")).toBeTruthy();
    expect(screen.queryByText("停用这个 Agent")).toBeNull();
    expect(screen.queryByText("驳回举报")).toBeNull();
    const operation = await confirm(server, await open("查看举报材料"), "确认查看", "report.material");
    expect(await screen.findByText("举报人没有填写说明")).toBeTruthy();
    if (hasPicture) {
      const image = screen.getByAltText("被举报的形象图片");
      expect(image.getAttribute("src")).toBe(`${PICTURE}?operation=${operation}`);
      fireEvent.error(image);
    }
    expect(await screen.findByText("被举报的形象图片已无法查看")).toBeTruthy();
    expect(screen.queryByAltText("被举报的形象图片")).toBeNull();
  });
});
