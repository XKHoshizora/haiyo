import { describe, expect, it } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { formatTime } from "../src/kit/format.js";
import { ALL_PERMISSIONS, LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp } from "./render.jsx";

/** 举报 (§1.2, §2d, §2f). The list holds no material and the dialog waits for a receipt before opening it. */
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
const page = (rows, next = null) => ({ json: { rows, next } });

function reports(extra = {}, permissions = ALL_PERMISSIONS) {
  const server = fakeServer({
    ...signedInRoutes(permissions),
    [`GET ${BASE}`]: () => page([ROW]),
    ...extra,
  });
  renderApp(server, "/reports");
  return server;
}

const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
async function open(label) {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.queryByText("试用补充")).toBeNull();
  expect(dialog.getByText("选填，只能用字母、数字和横线")).toBeTruthy();
  return dialog;
}
async function confirm(server, dialog, label, command) {
  fireEvent.click(dialog.getByRole("button", { name: label }));
  const path = `/api/admin/commands/${command}`;
  await waitFor(() => expect(server.to("POST", path).length).toBe(1));
  const sent = server.to("POST", path)[0].body;
  expect(sent.input).toEqual(command === "agent.enable" ? { agentId: ROW.agentId } : { reportId: ROW.id });
  expect(sent.reasonCategory).toBe("other");
  return sent.operationId;
}

describe("举报", () => {
  // Reading the queue, deciding a report and opening the material are three separate permissions. Leave the other action on the
  // very same row: there should be a row with controls, and the missing permission alone should account for the missing control.
  for (const [command, permission, label, disabled = false] of [
    ["agent.disable", "agents.moderate", "停用这个 Agent"],
    ["agent.enable", "agents.moderate", "恢复 Agent", true],
    ["report.dismiss", "agents.moderate", "驳回举报"],
    ["report.material", "reports.material", "查看举报材料"],
  ]) {
    it(`a reader of the queue without ${permission} sees no control for ${command}`, async () => {
      const server = reports({ [`GET ${BASE}`]: () => page([{ ...ROW, disabled }]) }, ALL_PERMISSIONS.filter((p) => p !== permission));
      await screen.findByRole("button", { name: permission === "agents.moderate" ? "查看举报材料" : "驳回举报" });
      expect(screen.queryByRole("button", { name: label })).toBeNull();
      expect(server.to("POST", `/api/admin/commands/${command}`)).toHaveLength(0);
    });
  }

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
    expect(row.getByText(formatTime(ROW.createdAt))).toBeTruthy();
    // Without people.read the service names nobody: the columns are the ids, as they were, and nothing opens a person's page.
    for (const name of ["举报 ID", "举报对象 ID", "举报人 ID"]) expect(screen.getByRole("columnheader", { name })).toBeTruthy();
    for (const id of [ROW.id, ROW.agentId, ROW.reporterId]) expect(row.getByTitle(id).textContent).toBe(id.slice(0, 8));
    expect(row.queryAllByRole("link")).toHaveLength(0);
    // No action: only each id's copy control.
    expect(row.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["复制", "复制", "复制"]);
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
    const card = (await screen.findByTitle(ROW.agentId)).closest(".ant-card");
    expect(document.querySelector(".ant-table")).toBeNull();
    expect(within(card.querySelector(".ant-card-actions")).getByText("驳回举报")).toBeTruthy();
    expect(screen.queryByText("查看举报材料")).toBeNull();
    const stop = await open("停用这个 Agent");
    expect(stop.getByText("会同时处理这条举报。停用后只有主人能用这个 Agent。给其他人的回复会停止，排队的也会取消。")).toBeTruthy();
    expect(stop.getByRole("button", { name: "确认停用" }).className).toContain("ant-btn-dangerous");
    await confirm(server, stop, "确认停用", "agent.disable");
    expect(await screen.findByText(/已停用这个 Agent 并处理举报 · 已结束 2 个正在进行的回复、1 个排队的回复 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    click("完成");
    expect(await screen.findByText("没有待处理的举报")).toBeTruthy();
    tab("已处理");
    const back = await open("恢复 Agent");
    expect(back.getByText("只解除这个 Agent 的停用。不会恢复主人的账号，也不会改变举报的处理结果。")).toBeTruthy();
    // A restore is not a stop: its button is not red.
    expect(back.getByRole("button", { name: "确认恢复" }).className).not.toContain("ant-btn-dangerous");
    await confirm(server, back, "确认恢复", "agent.enable");
    expect(await screen.findByText(/已恢复 Agent · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    click("完成");
    // Two facts: what was decided then, and how the Agent is now.
    expect(await screen.findByText("已停用 Agent")).toBeTruthy();
    expect(screen.getByText("已恢复")).toBeTruthy();
    expect(screen.queryByText("按停用处理")).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复 Agent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "驳回举报" })).toBeNull();
  });

  it("驳回举报 only closes the report; a lost answer is checked with its original operation", async () => {
    let lost = true;
    const server = reports({
      "POST /api/admin/commands/report.dismiss": ({ body }) => lost ? LOST : receipt(body, "report.dismiss", { reportId: ROW.id, agentId: ROW.agentId, outcome: "dismissed" }, { replayed: true }),
    });
    const d = await open("驳回举报");
    expect(d.getByText("只把这条举报记为已驳回，别的都不变。")).toBeTruthy();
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
    const record = await open("记为已停用");
    expect(record.getByText("这个 Agent 已经停用；这条举报会记为已停用 Agent。")).toBeTruthy();
    click("取消");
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

describe("举报 at a desktop's width", () => {
  it("each id as its first 8 characters, the whole id in its title and in what 复制 copies; the decisions in a column fixed at the right edge", async () => {
    const copied = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => void copied.push(text) }, configurable: true });
    reports();
    const row = within((await screen.findByText("垃圾信息或广告")).closest("tr"));
    for (const id of [ROW.id, ROW.agentId, ROW.reporterId]) expect(row.queryByText(id)).toBeNull();
    fireEvent.click(row.getAllByRole("button", { name: "复制" })[1]);
    await waitFor(() => expect(copied).toEqual([ROW.agentId]));
    for (const name of ["查看举报材料", "停用这个 Agent", "驳回举报"]) expect(row.getByRole("button", { name }).closest("td").className).toContain("ant-table-cell-fix");
  });

  it("形象举报 says how one is closed", async () => {
    reports({ [`GET ${BASE}`]: () => page([]) });
    await screen.findByText("没有待处理的举报");
    expect(screen.queryByText(/隐藏被举报的形象/)).toBeNull();
    tab("形象举报");
    expect(await screen.findByText("形象举报在这里只能查看材料。隐藏被举报的形象后，这条举报就会结案（目前在命令行用 look:hide）。")).toBeTruthy();
  });
});

describe("举报: who is involved (people.read)", () => {
  // Synthetic names; one with markup, which must stay text.
  const OWNER_ID = "44444444-4444-4444-8444-444444444444";
  const NAMED = {
    ...ROW,
    agent: { name: "<b>小助手</b>", handle: "xiaolin.helper" },
    owner: { id: OWNER_ID, name: "小林", handle: "xiaolin" },
    reporter: { name: "阿明", handle: "aming" },
  };
  const named = (rows = [NAMED]) => ({ [`GET ${BASE}`]: ({ query }) => page(query.get("queue") === "handled" ? rows.filter((r) => r.disabled) : rows.filter((r) => !r.disabled)) });

  it("the Agent's name opens its owner's page, with its handle and owner beneath; the reporter's opens theirs; names are text; each id is still there to copy", async () => {
    const copied = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => void copied.push(text) }, configurable: true });
    reports(named());
    const row = within((await screen.findByText("垃圾信息或广告")).closest("tr"));
    for (const name of ["举报对象", "举报人"]) expect(screen.getByRole("columnheader", { name })).toBeTruthy();
    const agent = row.getByRole("link", { name: "<b>小助手</b>" });
    expect(agent.getAttribute("href")).toBe(`/people/${OWNER_ID}`);
    expect(document.querySelector("tr b")).toBeNull();
    expect(row.getByText("@xiaolin.helper")).toBeTruthy();
    expect(row.getByText("主人：")).toBeTruthy();
    expect(row.getByRole("link", { name: "小林" }).getAttribute("href")).toBe(`/people/${OWNER_ID}`);
    expect(row.getByRole("link", { name: "阿明" }).getAttribute("href")).toBe(`/people/${ROW.reporterId}`);
    expect(row.getByText("@aming")).toBeTruthy();
    for (const id of [ROW.id, ROW.agentId, ROW.reporterId]) expect(row.getByTitle(id).textContent).toBe(id.slice(0, 8));
    fireEvent.click(row.getAllByRole("button", { name: "复制" })[2]);
    await waitFor(() => expect(copied).toEqual([ROW.reporterId]));
    // A plain click opens the page in place (no reload).
    fireEvent.click(row.getByRole("link", { name: "阿明" }));
    await waitFor(() => expect(window.location.pathname).toBe(`/people/${ROW.reporterId}`));
    expect(await screen.findByText("没有这个人")).toBeTruthy();
  });

  it("an operator without people.read gets no link, even to a name", async () => {
    reports(named(), ALL_PERMISSIONS.filter((p) => p !== "people.read"));
    const row = within((await screen.findByText("垃圾信息或广告")).closest("tr"));
    expect(row.getByText("<b>小助手</b>")).toBeTruthy();
    expect(row.queryAllByRole("link")).toHaveLength(0);
  });

  it("a deleted Agent and erased people are said so; their ids stay", async () => {
    reports(named([{ ...NAMED, agentGone: true, agent: null, owner: null, reporter: null }]));
    const row = within((await screen.findByText("垃圾信息或广告")).closest("tr"));
    expect(row.getByText("Agent 已删除")).toBeTruthy();
    expect(row.getByText("主人：已注销")).toBeTruthy();
    expect(row.getByText("已注销")).toBeTruthy();
    expect(row.queryAllByRole("link")).toHaveLength(0);
    for (const id of [ROW.id, ROW.agentId, ROW.reporterId]) expect(row.getByTitle(id).textContent).toBe(id.slice(0, 8));
  });

  it("a phone's card names them too, with the ids to copy", async () => {
    window.innerWidth = 390;
    reports(named());
    const card = within((await screen.findByRole("link", { name: "阿明" })).closest(".ant-card"));
    expect(document.querySelector(".ant-table")).toBeNull();
    expect(card.getByRole("link", { name: "<b>小助手</b>" }).getAttribute("href")).toBe(`/people/${OWNER_ID}`);
    expect(card.getAllByRole("button", { name: "复制" })).toHaveLength(3);
  });

  const title = () => document.querySelector(".ant-modal-title");
  it.each([
    ["驳回举报", NAMED],
    ["停用这个 Agent", NAMED],
    ["查看举报材料", NAMED],
    ["恢复 Agent", { ...NAMED, disabled: true, outcome: "disabled" }],
  ])("%s: the dialog's title names the Agent (as text), its id beneath", async (label, row) => {
    reports(named([row]));
    if (row.disabled) {
      await screen.findByText("没有待处理的举报");
      tab("已处理");
    }
    await open(label);
    expect(within(title()).getByText(`${label}：<b>小助手</b>`)).toBeTruthy();
    expect(title().querySelector("b")).toBeNull();
    expect(within(title()).getByText(`Agent ID：${ROW.agentId}`)).toBeTruthy();
  });

  it("without a name (no people.read, or the Agent deleted) the title is the decision and the id", async () => {
    reports();
    await open("驳回举报");
    expect(within(title()).getByText("驳回举报")).toBeTruthy();
    expect(within(title()).getByText(`Agent ID：${ROW.agentId}`)).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByText(`举报 ID：${ROW.id}`)).toBeTruthy();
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
    expect(dialog.getByText("这次查看会记入操作记录。只能查看举报人提交的说明，以及举报人附上的那一条消息或被举报的形象图片。")).toBeTruthy();
    expect(screen.queryByText("驳回举报")).toBeNull();
    expect(screen.queryByText("停用这个 Agent")).toBeNull();
    const operation = await confirm(server, dialog, "确认查看", "report.material");
    expect(server.to("GET", MATERIAL)).toHaveLength(0);
    release();
    expect(await screen.findByText(/已记录本次查看 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    expect((await screen.findByText(note)).childElementCount).toBe(0);
    expect(screen.getByText("举报人的说明：")).toBeTruthy();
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

describe("a person's, a group's and a message's report (migration 150)", () => {
  const PERSON = "44444444-4444-4444-8444-444444444444";
  const GROUP = "55555555-5555-4555-8555-555555555555";
  const message = { ...ROW, kind: "message", agentId: null, personId: PERSON, conversationId: GROUP, attached: true, reason: "harassment" };
  const FILES = [["6", "图1.png", true], ["7", "图2.png", true], ["8", "名单.pdf", false]].map(([n, name, inline], i) => ({ id: ROW.id.replaceAll("1", n), name, inline, index: i + 1 }));

  it("a message's report: 举报对象 says 消息 and whether it is attached; 移除这条消息 instead of an Agent's decision; its receipt", async () => {
    const server = reports({
      [`GET ${BASE}`]: () => page([message]),
      "POST /api/admin/commands/message.hide": ({ body }) => receipt(body, "message.hide", { reportId: ROW.id, messageRemoved: true, files: 0, told: true }),
    });
    expect(await screen.findByText("消息 · 附消息")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "停用这个 Agent" })).toBeNull();
    const dialog = await open("移除这条消息");
    expect(dialog.getByText(/所有人看到的都会是“已被管理员移除”/)).toBeTruthy();
    expect(dialog.getByText(`用户 ID：${PERSON}`)).toBeTruthy();
    await confirm(server, dialog, "确认移除", "message.hide");
    expect(await screen.findByText(/已移除这条消息，并已发邮件告诉发消息的人 · 操作号/)).toBeTruthy();
  });

  it("the attached message is the material: its words as text, its files' names", async () => {
    const words = "<b>过分的话</b>";
    const server = reports({
      [`GET ${BASE}`]: () => page([message]),
      "POST /api/admin/commands/report.material": ({ body }) => receipt(body, "report.material", { reportId: ROW.id, agentId: PERSON, kind: "message", hasNote: false, hasPicture: false, hasMessage: true }),
      [`GET ${MATERIAL}`]: () => ({ json: { kind: "message", note: "", hasPicture: false, message: { text: words, files: [{ ...FILES[0], name: "截图.png" }] } } }),
    }, ["reports.read", "reports.material"]);
    await confirm(server, await open("查看举报材料"), "确认查看", "report.material");
    expect(await screen.findByText("举报人附上的消息：")).toBeTruthy();
    expect(screen.getByText(words).childElementCount).toBe(0);
    expect(screen.getByText("附带的文件：截图.png")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("a message that asks something or offers a draft: what its card says stands under its words, as text", async () => {
    const more = [{ label: "选项", text: "<i>选哪个</i>\n○ 甲\n○ 乙" }, { label: "人设草稿（待你确认）", text: "爽快" }];
    const server = reports({
      [`GET ${BASE}`]: () => page([message]),
      "POST /api/admin/commands/report.material": ({ body }) => receipt(body, "report.material", { reportId: ROW.id, agentId: PERSON, kind: "message", hasNote: false, hasPicture: false, hasMessage: true }),
      [`GET ${MATERIAL}`]: () => ({ json: { kind: "message", note: "", hasPicture: false, message: { text: "", files: [], more } } }),
    }, ["reports.read", "reports.material"]);
    await confirm(server, await open("查看举报材料"), "确认查看", "report.material");
    expect((await screen.findByText(/选哪个/)).textContent).toBe(more[0].text);
    for (const words of ["选项：", "人设草稿（待你确认）：", "爽快"]) expect(screen.getByText(words)).toBeTruthy();
    expect(screen.queryByText("（没有文字）")).toBeNull();
  });

  describe("one file of a message, chosen in its material", () => {
    const server = (message_, result, rows = [message]) => reports({
      [`GET ${BASE}`]: () => page(rows),
      "POST /api/admin/commands/report.material": ({ body }) => receipt(body, "report.material", { reportId: ROW.id, agentId: PERSON, kind: "message", hasNote: false, hasPicture: false, hasMessage: true }),
      [`GET ${MATERIAL}`]: () => ({ json: { kind: "message", note: "", hasPicture: false, message: message_ } }),
      "POST /api/admin/commands/message.hide": ({ body }) => receipt(body, "message.hide", { reportId: ROW.id, ...result }),
    });
    const read = async (s) => confirm(s, await open("查看举报材料"), "确认查看", "report.material");
    const sent = (s) => s.to("POST", "/api/admin/commands/message.hide")[0].body.input;

    it("移除选中的文件 asks for those alone: which ones, that the rest stays, that it cannot be undone; the receipt says files", async () => {
      const s = server({ text: "周末", files: FILES }, { messageRemoved: false, files: 1, told: true });
      await read(s);
      const button = await screen.findByRole("button", { name: "只移除选中的文件" });
      expect(button.disabled).toBe(true);
      fireEvent.click(screen.getByRole("checkbox", { name: "第 2 个：图2.png（图片）" }));
      fireEvent.click(button);
      const dialog = within(await screen.findByRole("dialog", { name: /移除 1 个文件/ }));
      expect(dialog.getByText("第 2 个：图2.png（图片）")).toBeTruthy();
      expect(dialog.getByText(/消息的其他内容都还在/).textContent).toContain("不能恢复");
      fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
      expect(await screen.findByText(/已移除 1 个文件，并已发邮件告诉发消息的人 · 操作号/)).toBeTruthy();
      expect(sent(s)).toEqual({ reportId: ROW.id, files: [FILES[1].id] });
    });

    it("every file of a message without words is the whole message", async () => {
      const s = server({ text: "", files: FILES.slice(0, 2) }, { messageRemoved: true, files: 2, told: true });
      await read(s);
      for (const box of await screen.findAllByRole("checkbox")) fireEvent.click(box);
      click("只移除选中的文件");
      const dialog = within(await screen.findByRole("dialog", { name: /移除这条消息/ }));
      fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
      expect(await screen.findByText(/已移除这条消息，并已发邮件/)).toBeTruthy();
      expect(sent(s)).toEqual({ reportId: ROW.id });
    });

    it("the one file of a message without words that asks something can go alone", async () => {
      const s = server({ text: "", files: [FILES[0]], more: [{ label: "选项", text: "选哪个\n○ 甲" }] }, { messageRemoved: false, files: 1, told: true });
      await read(s);
      fireEvent.click(await screen.findByRole("checkbox"));
      click("只移除选中的文件");
      const dialog = within(await screen.findByRole("dialog", { name: /移除 1 个文件/ }));
      fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
      expect(await screen.findByText(/已移除 1 个文件/)).toBeTruthy();
      expect(sent(s)).toEqual({ reportId: ROW.id, files: [FILES[0].id] });
    });

    it("no choice for a message that is one file, nor on a report already handled, which says 已移除文件", async () => {
      const one = server({ text: "", files: [FILES[0]] }, {});
      await read(one);
      expect(await screen.findByText("附带的文件：图1.png")).toBeTruthy();
      expect(screen.queryByRole("checkbox")).toBeNull();
      cleanup();
      const handled = server({ text: "周末", files: FILES }, {}, [{ ...message, outcome: "files" }]);
      fireEvent.click(await screen.findByRole("tab", { name: "已处理" }));
      expect(await screen.findByText("已移除文件")).toBeTruthy();
      await read(handled);
      expect(await screen.findByText("附带的文件：图1.png、图2.png、名单.pdf")).toBeTruthy();
      expect(screen.queryByRole("checkbox")).toBeNull();
    });
  });

  it("a message of the reporter's own Agent: the row says so, and each dialog says what can be done then", async () => {
    const own = { ...message, agentId: ROW.agentId, personId: null, ownAgent: true };
    reports({ [`GET ${BASE}`]: () => page([own, { ...own, id: ROW.id.replace(/1$/, "2"), ownAgent: false }]) });
    expect(await screen.findAllByText("举报人自己的 Agent")).toHaveLength(1);
    for (const label of ["查看举报材料", "移除这条消息", "驳回举报"]) {
      const row = screen.getByText("举报人自己的 Agent").closest("tr");
      fireEvent.click(within(row).getByRole("button", { name: label }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByText("这是举报人自己的 Agent 说的。可以移除这条消息，或者驳回举报；停用这个 Agent 对主人自己不起作用。")).toBeTruthy();
      click("取消");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    // (Somebody else's Agent: nothing of it.)
    fireEvent.click(screen.getAllByRole("button", { name: "驳回举报" })[1]);
    expect(within(await screen.findByRole("dialog")).queryByText(/举报人自己的 Agent/)).toBeNull();
  });

  it("a group's report: its tag and id; no Agent's decision, no 移除这条消息, 记为已处理 or 驳回举报", async () => {
    reports({ [`GET ${BASE}`]: () => page([{ ...ROW, kind: "group", agentId: null, personId: null, conversationId: GROUP, attached: false }]) });
    expect(await screen.findByText("群")).toBeTruthy();
    for (const name of ["记为已处理", "驳回举报"]) expect(await screen.findByRole("button", { name })).toBeTruthy();
    for (const name of ["停用这个 Agent", "移除这条消息"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  const about = (disabled) => ({ ...ROW, kind: "person", agentId: null, personId: PERSON, conversationId: null, attached: false, agent: null, owner: null, reporter: null, person: { id: PERSON, name: "小周", handle: "zhou", disabled } });

  it("a report of a person closes as handled; where that account is stopped now, the row and both decisions say so, with the way to its page", async () => {
    const server = reports({
      [`GET ${BASE}`]: () => page([about(true)]),
      "POST /api/admin/commands/report.handle": ({ body }) => receipt(body, "report.handle", { reportId: ROW.id, agentId: null, outcome: "handled" }),
    });
    expect(await screen.findByText("账号已停用")).toBeTruthy();
    for (const [label, says] of [["驳回举报", "只把这条举报记为已驳回，别的都不变。"], ["记为已处理", "只把这条举报记为已处理，别的都不变。"]]) {
      const d = await open(label);
      expect(d.getByText(says)).toBeTruthy();
      expect(d.getByText(/这个账号现在已停用/)).toBeTruthy();
      expect(d.getByRole("link", { name: "打开个人页" }).getAttribute("href")).toBe(`/people/${PERSON}`);
      if (label === "驳回举报") {
        click("取消");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      }
    }
    await confirm(server, within(screen.getByRole("dialog")), "确认已处理", "report.handle");
    expect(await screen.findByText(/已把举报记为已处理 · 操作号/)).toBeTruthy();
  });

  it("nothing is said of an account in use; a report closed so reads 已处理", async () => {
    reports({ [`GET ${BASE}`]: ({ query }) => page([query.get("queue") === "handled" ? { ...about(false), outcome: "handled" } : about(false)]) });
    const d = await open("记为已处理");
    expect(d.queryByText(/这个账号现在已停用/)).toBeNull();
    click("取消");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("账号已停用")).toBeNull();
    tab("已处理");
    await waitFor(() => expect(screen.getAllByText("已处理").length).toBe(2));
  });

  it("an Agent, or a message, is acted on: 记为已处理 stands only where nothing is left to act on", async () => {
    reports({ [`GET ${BASE}`]: () => page([ROW, { ...message, id: ROW.id.replace(/1$/, "2") }]) });
    expect(await screen.findAllByRole("button", { name: "驳回举报" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "记为已处理" })).toBeNull();
    cleanup();
    reports({ [`GET ${BASE}`]: () => page([{ ...ROW, agentGone: true }]) });
    expect(await screen.findByRole("button", { name: "记为已处理" })).toBeTruthy();
  });
});
