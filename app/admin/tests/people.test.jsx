import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ALL_PERMISSIONS, OWNER, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/** 找人 → the person page (§3 B): summary, 点数流水, 用量, 操作记录; 发放点数 / 收回点数 / 撤销这笔 with §3's strings. Synthetic people only. */

const MIKA = "44444444-4444-4444-8444-444444444444";
const SUMMARY = {
  id: MIKA,
  handle: "mika",
  displayName: "Mika Test",
  email: "mika@example.test",
  emailVerified: true,
  disabled: false,
  disableMail: null,
  joinedAt: "2026-12-01T03:00:00.000Z",
  invite: "3fa9c2e1",
  tier: "free",
  agents: 3,
  balance: "512",
  unreserved: "498",
  held: "14",
  free: { used: "37", allowance: "100" },
  ownAccount: false,
  grantLeft: "2000",
};
const GRANT_ROW = { id: "901", at: "2026-12-05T01:02:00.000Z", points: "500", reason: "grant", reasonCategory: "trial", caseRef: "R-1205-3", operator: "星空", reverses: null, reversedBy: null, reversible: true };
const USAGE_ROW = { id: "900", at: "2026-12-04T01:00:00.000Z", points: "-12", reason: "usage", reasonCategory: null, caseRef: null, operator: null, reverses: null, reversedBy: null, reversible: false };

function peopleServer(extra = {}, permissions = ALL_PERMISSIONS) {
  return fakeServer({
    ...signedInRoutes(permissions),
    "GET /api/admin/people": ({ query }) => ({ json: { people: query.get("email") === "mika@example.test" || query.get("handle") === "mika" ? [{ id: MIKA, handle: "mika" }] : [] } }),
    [`GET /api/admin/people/${MIKA}`]: () => ({ json: SUMMARY }),
    [`GET /api/admin/people/${MIKA}/ledger`]: () => ({ json: { rows: [GRANT_ROW, USAGE_ROW], next: null } }),
    [`GET /api/admin/people/${MIKA}/usage`]: () => ({ json: { since: "2026-11-10T00:00:00.000Z", days: [{ day: "2026-12-04", runs: 5, failed: 1, free: "10", balance: "12", forgiven: "0", memory: "0.5" }] } }),
    [`GET /api/admin/people/${MIKA}/audit`]: () => ({ json: { rows: [{ id: "77", at: "2026-12-05T01:02:00.000Z", command: "account.grant", outcome: "ok", operator: "星空", reasonCategory: "trial", caseRef: "R-1205-3", fields: {} }], next: null } }),
    ...extra,
  });
}

const lookFor = async (value) => {
  fireEvent.change(await screen.findByPlaceholderText("完整的邮箱、用户名或 ID"), { target: { value } });
  click("查找");
};

/** The page of @mika, opened from the lookup. */
async function openMika(server) {
  const view = renderApp(server, "/people");
  await lookFor("mika@example.test");
  fireEvent.click(await screen.findByRole("button", { name: "打开" }));
  expect(await screen.findByText("512 点（可动用 498 点，14 点被正在进行的回复占用）")).toBeTruthy();
  return view;
}

describe("找人", () => {
  // Keep people.read and take away just the permission of the command. Someone who can open the page and read the ledger still
  // has no business seeing that action. Use an enabled person for a grant and a reversible entry for a reversal, and wait for the
  // entry itself: otherwise the state of the person, the kind of entry or just an unfinished read could hide the same button.
  for (const [command, permission, label, disabled = false] of [
    ["person.disable", "people.disable", "停用账号"],
    ["person.restore", "people.disable", "恢复账号", true],
    ["account.grant", "points.grant", "发放点数"],
    ["account.takeBack", "points.takeBack", "收回点数"],
    ["account.reverse", "points.reverse", "撤销这笔"],
    ["operator.linkAccount", "points.grant", "这是我自己的账号？关联为我的个人账号"],
  ]) {
    it(`a reader of the person's page without ${permission} sees no control for ${command}`, async () => {
      const server = peopleServer({ [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, disabled } }) }, ALL_PERMISSIONS.filter((p) => p !== permission));
      renderApp(server, `/people/${MIKA}`);
      await screen.findByText("+500");
      expect(screen.queryByRole("button", { name: label })).toBeNull();
      expect(server.to("POST", `/api/admin/commands/${command}`)).toHaveLength(0);
    });
  }

  it("an exact lookup by e-mail → the person → their page; what was typed never reaches the address bar", async () => {
    const server = peopleServer();
    await openMika(server);
    expect(server.to("GET", "/api/admin/people")[0].url).toBe("/api/admin/people?email=mika%40example.test");
    expect(window.location.pathname).toBe(`/people/${MIKA}`);
    expect(window.location.href).not.toContain("mika@");
    expect(window.sessionStorage.length).toBe(0);
    // The summary (§3 B's wireframe).
    expect(screen.getByText("mika@example.test")).toBeTruthy();
    expect(screen.getByText("已验证")).toBeTruthy();
    expect(screen.getByText("已用 37 / 100")).toBeTruthy();
    // 点数流水 first; 撤销这笔 only where the service says an entry may be reversed.
    const grantRow = (await screen.findByText("+500")).closest("tr");
    expect(within(grantRow).getByText("试用补充")).toBeTruthy();
    expect(within(grantRow).getByRole("button", { name: "撤销这笔" })).toBeTruthy();
    expect(within(screen.getByText("-12").closest("tr")).queryByRole("button")).toBeNull();
    // 用量 and 操作记录.
    fireEvent.click(screen.getByRole("tab", { name: "用量" }));
    expect(await screen.findByText("2026-12-04")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "操作记录" }));
    // The 操作记录 row: its outcome, and the command by its name (the page's own 发放点数 button is the other one).
    expect(await screen.findByText("完成")).toBeTruthy();
    expect(screen.getAllByText("发放点数")).toHaveLength(2);
  });

  it("no daily number set for the role: what sets it is said in place of 发放点数, which would be refused every day", async () => {
    const said = "还没有设置每天最多能发放多少点。请先在服务器上运行一次：node dist/cli.js ceiling:set --role owner --points <点数>";
    const server = peopleServer({ [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, grantLeft: "0", grantBlocked: said } }) });
    renderApp(server, `/people/${MIKA}`);
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "发放点数" })).toBeNull();
    expect(screen.getByRole("button", { name: "收回点数" })).toBeTruthy();
  });

  it("one box takes an e-mail, an account name (with or without its @) or an id, and nothing asks which it is", async () => {
    const server = peopleServer();
    renderApp(server, "/people");
    const asked = ["mika@example.test", "mika", " @mika ", MIKA.toUpperCase()];
    for (const [i, value] of asked.entries()) {
      await lookFor(value);
      await waitFor(() => expect(server.to("GET", "/api/admin/people")).toHaveLength(i + 1));
      await waitFor(() => expect(screen.getByRole("button", { name: "查找" }).disabled).toBe(false));
    }
    expect(server.to("GET", "/api/admin/people").map((c) => c.url.split("?")[1])).toEqual(["email=mika%40example.test", "handle=mika", "handle=mika", `id=${MIKA}`]);
    expect(screen.queryByRole("combobox")).toBeNull();
    // An @ alone names nobody: nothing is asked.
    await lookFor("@");
    expect(await screen.findByText("请输入要找的内容")).toBeTruthy();
    expect(server.to("GET", "/api/admin/people")).toHaveLength(asked.length);
  });

  it("nobody found is said plainly", async () => {
    const server = peopleServer();
    renderApp(server, "/people");
    await lookFor("nobody@example.test");
    expect(await screen.findByText("没有找到这个人（Agent 不在这里找）")).toBeTruthy();
  });

  it("at a phone's width: the person found is a card with 打开 at its bottom; on their page each ledger entry is a card, 撤销这笔 at its bottom where it may be reversed", async () => {
    window.innerWidth = 390;
    const server = peopleServer({ "POST /api/admin/commands/account.reverse": ({ body }) => receipt(body, "account.reverse", { message: "已撤销" }) });
    renderApp(server, "/people");
    await lookFor("mika@example.test");
    await waitFor(() => expect(document.querySelector(`.ant-card[data-row-key="${MIKA}"]`)).toBeTruthy());
    expect(document.querySelector(".ant-table")).toBeNull();
    const found = document.querySelector(`.ant-card[data-row-key="${MIKA}"]`);
    expect([...found.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent)).toEqual(["用户名", "ID"]);
    fireEvent.click(within(found.querySelector(".ant-card-actions")).getByRole("button", { name: "打开" }));
    expect(await screen.findByText("512 点（可动用 498 点，14 点被正在进行的回复占用）")).toBeTruthy();

    await waitFor(() => expect(document.querySelector('.ant-card[data-row-key="901"]')).toBeTruthy());
    expect(document.querySelector(".ant-table")).toBeNull();
    const grant = document.querySelector('.ant-card[data-row-key="901"]');
    const usage = document.querySelector('.ant-card[data-row-key="900"]');
    // An entry's empty fields (no case, no operator) are left out of its card.
    expect([...grant.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent)).toEqual(["时间", "点数", "类型", "原因", "工单号", "操作人"]);
    expect([...usage.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent)).toEqual(["时间", "点数", "类型"]);
    expect(usage.querySelector(".ant-card-actions")).toBeNull();
    fireEvent.click(within(grant.querySelector(".ant-card-actions")).getByRole("button", { name: "撤销这笔" }));
    expect(within(await screen.findByRole("dialog")).getByText(/\+500 点 · 发放 · 试用补充 · R-1205-3 · 星空/)).toBeTruthy();
  });

  it("the link offer: on another person's page while the operator may grant; not on the operator's own linked account", async () => {
    const OFFER = "这是我自己的账号？关联为我的个人账号";
    const { unmount } = renderApp(peopleServer(), `/people/${MIKA}`);
    expect(await screen.findByRole("button", { name: OFFER })).toBeTruthy();
    unmount();
    renderApp(peopleServer({ [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, ownAccount: true } }) }), `/people/${MIKA}`);
    expect(await screen.findByText("我的个人账号")).toBeTruthy();
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
    expect(screen.queryByRole("button", { name: "发放点数" })).toBeNull();
  });

  it("without audit.read there is no 操作记录 tab, and nothing is asked of it", async () => {
    const server = peopleServer({}, ALL_PERMISSIONS.filter((p) => p !== "audit.read"));
    await openMika(server);
    expect(screen.queryByRole("tab", { name: "操作记录" })).toBeNull();
    expect(server.to("GET", `/api/admin/people/${MIKA}/audit`)).toHaveLength(0);
  });
});

describe("停用账号 and 恢复账号", () => {
  it("shows the preview, the actual counts in the receipt and the audit rows for disabling and restoring", async () => {
    let disabled = false;
    const rows = [];
    const ended = { running: 1, queued: 4, errands: 0 };
    const decide = (command, fields, result) => ({ body }) => {
      disabled = command === "person.disable";
      rows.unshift({ id: command, at: SUMMARY.joinedAt, command, outcome: "ok", fields, reasonCategory: body.reasonCategory, caseRef: body.caseRef });
      return receipt(body, command, { personId: MIKA, ...result });
    };
    const server = peopleServer({
      [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, disabled, disableMail: disabled ? "queued" : null } }),
      [`GET /api/admin/people/${MIKA}/audit`]: () => ({ json: { rows, next: null } }),
      [`GET /api/admin/people/${MIKA}/disable-preview`]: () => ({ json: { personId: MIKA, disabled, running: 3, queued: 2, errands: 2 } }),
      "POST /api/admin/commands/person.disable": decide("person.disable", { ...ended, sessions: 2, alreadyDisabled: false }, { ended, sessions: 2, alreadyDisabled: false }),
      "POST /api/admin/commands/person.restore": decide("person.restore", { wasDisabled: true }, { wasDisabled: true }),
    });
    await openMika(server);
    fireEvent.click(screen.getByRole("tab", { name: "操作记录" }));
    expect(await screen.findByText("还没有操作记录")).toBeTruthy();
    expect(server.to("GET", `/api/admin/people/${MIKA}/disable-preview`)).toHaveLength(0);
    click("停用账号");
    expect(await screen.findByText("会立刻结束：3 个正在进行的回复、2 个排队的回复、2 个进行中的托办；恢复账号后它们不会自动继续。")).toBeTruthy();
    expect(screen.getByText("停用 @mika 的账号")).toBeTruthy();
    expect(screen.getByText("会让 @mika 退出登录，其他人将无法联系这个账号和名下的 Agent。已有的聊天记录会保留。系统会尝试发送停用通知邮件。")).toBeTruthy();
    expect(screen.queryByText("试用补充")).toBeNull();
    expect(screen.queryByText("补偿问题")).toBeNull();
    fireEvent.click(screen.getByLabelText("测试"));
    type("工单号", "R-1");
    click("确认停用");
    const actual = "已结束 1 个正在进行的回复、4 个排队的回复、0 个进行中的托办、2 个登录会话";
    expect(await screen.findByText(new RegExp(`已停用 @mika 的账号 · ${actual} · 操作号 [0-9a-f]{4}…`))).toBeTruthy();
    const sent = server.to("POST", "/api/admin/commands/person.disable")[0].body;
    expect(sent).toMatchObject({ input: { personId: MIKA }, reasonCategory: "test", caseRef: "R-1" });
    click("完成");
    expect(await screen.findByText("已停用")).toBeTruthy();
    expect(screen.getByText("等待发送")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "发放点数" })).toBeNull();
    expect(screen.getByRole("button", { name: "收回点数" })).toBeTruthy();
    expect(within((await screen.findByText("R-1")).closest("tr")).getByText("停用账号")).toBeTruthy();
    expect(screen.getByText(actual)).toBeTruthy();
    click("恢复账号");
    expect(await screen.findByText("恢复 @mika 的账号")).toBeTruthy();
    expect(screen.getByText("恢复后，@mika 需要重新登录。已结束的回复和托办不会自动继续，单独停用的 Agent 不会恢复。系统会尝试发送恢复通知邮件。")).toBeTruthy();
    click("确认恢复");
    expect(await screen.findByText(/已恢复 @mika 的账号 · 操作号 [0-9a-f]{4}…/)).toBeTruthy();
    const back = server.to("POST", "/api/admin/commands/person.restore")[0].body;
    expect(back).toMatchObject({ input: { personId: MIKA }, reasonCategory: "other" });
    expect(back.operationId).not.toBe(sent.operationId);
    click("完成");
    expect(await screen.findByRole("button", { name: "发放点数" })).toBeTruthy();
    expect(screen.queryByText("停用通知邮件")).toBeNull();
    expect(screen.getByText("恢复账号").closest("tr")).toBeTruthy();
    expect(server.to("GET", `/api/admin/people/${MIKA}/disable-preview`)).toHaveLength(1);
  });

  it("on a phone, the lookup card and the person page say 已停用 even to someone who cannot change that", async () => {
    window.innerWidth = 390;
    const server = peopleServer({
      "GET /api/admin/people": () => ({ json: { people: [{ id: MIKA, handle: "mika", disabled: true }] } }),
      [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, disabled: true, disableMail: "sent" } }),
    }, ["people.read"]);
    renderApp(server, "/people");
    await lookFor("mika@example.test");
    expect((await screen.findByText("已停用")).closest(".ant-card")).toBeTruthy();
    click("打开");
    expect(await screen.findByText("已发出")).toBeTruthy();
    expect(screen.getByText("已停用")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "恢复账号" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停用账号" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "操作记录" })).toBeNull();
  });

  it.each([["failed", "发送失败"], ["expired", "已过期，未发出"], ["capped", "超过发送上限，未发出"], ["outbox", "仅保存在发件箱，未发出"], [null, "没有这次停用的邮件记录"]])("the notice says what is known for %s", async (disableMail, line) => {
    renderApp(peopleServer({ [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, disabled: true, disableMail } }) }), `/people/${MIKA}`);
    expect(await screen.findByText(line)).toBeTruthy();
  });

  it("an account in its 14 days after its person asked to delete it says so, with the dates, and offers no grant", async () => {
    const server = peopleServer({
      [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, deleting: true, deletion: { requestedAt: "2026-12-16T01:00:00.000Z", finalAt: "2026-12-30T01:00:00.000Z" } } }),
    });
    renderApp(server, `/people/${MIKA}`);
    expect(await screen.findByText("注销中")).toBeTruthy();
    expect(screen.getByText(/申请，.*彻底删除。本人在这之前登录会取消；这里不能更改。/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "发放点数" })).toBeNull();
  });

  it("a failed preview never guesses zero and a retry can find the account already disabled", async () => {
    let attempt = 0;
    const server = peopleServer({
      [`GET /api/admin/people/${MIKA}/disable-preview`]: () => ++attempt === 1 ? { status: 429, json: { error: "rate_limited" } } : { json: { personId: MIKA, disabled: true } },
    });
    await openMika(server);
    click("停用账号");
    expect(await screen.findByText("操作太频繁了，请过一分钟再试")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认停用" })).toBeNull();
    click("重试");
    expect(await screen.findByText("这个账号已停用，请刷新个人页。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认停用" })).toBeNull();
    expect(server.to("POST", "/api/admin/commands/person.disable")).toHaveLength(0);
  });

  it("a disable whose answer was lost and that went through: once the preview says the account is disabled, the kept request is forgotten, so no later 停用账号 replays it", async () => {
    const key = `haiyo-admin.operation.${OWNER.operatorId}.person.disable.${MIKA}`;
    window.sessionStorage.setItem(key, JSON.stringify({ operationId: "55555555-5555-4555-8555-555555555555", input: { personId: MIKA }, reasonCategory: "other" }));
    const server = peopleServer({ [`GET /api/admin/people/${MIKA}/disable-preview`]: () => ({ json: { personId: MIKA, disabled: true } }) });
    await openMika(server);
    click("停用账号");
    expect(await screen.findByText("这个账号已停用，请刷新个人页。")).toBeTruthy();
    await waitFor(() => expect(window.sessionStorage.getItem(key)).toBeNull());
    expect(screen.queryByText("发出去了没有还不确定")).toBeNull();
    expect(server.to("POST", "/api/admin/commands/person.disable")).toHaveLength(0);
  });

  it.each([false, true])("the account has already changed by the time the command arrives (restore %s); the receipt and the audit row say so", async (restore) => {
    const command = restore ? "person.restore" : "person.disable";
    const counts = { running: 0, queued: 0, errands: 0 };
    const fields = restore ? { wasDisabled: false } : { ...counts, alreadyDisabled: true, sessions: 0 };
    const result = restore ? fields : { alreadyDisabled: true, ended: counts, sessions: 0 };
    const server = peopleServer({
      [`GET /api/admin/people/${MIKA}`]: () => ({ json: { ...SUMMARY, disabled: restore } }),
      [`GET /api/admin/people/${MIKA}/disable-preview`]: () => ({ json: { personId: MIKA, disabled: false, ...counts } }),
      [`GET /api/admin/people/${MIKA}/audit`]: () => ({ json: { rows: [{ id: "1", command, at: SUMMARY.joinedAt, outcome: "ok", fields }], next: null } }),
      [`POST /api/admin/commands/${command}`]: ({ body }) => receipt(body, command, { personId: MIKA, ...result }),
    });
    await openMika(server);
    click(restore ? "恢复账号" : "停用账号");
    fireEvent.click(await screen.findByRole("button", { name: restore ? "确认恢复" : "确认停用" }));
    expect(await screen.findByText(restore ? /@mika 的账号原本就未停用 · 操作号/ : /@mika 的账号原已停用 · 已结束 0 个正在进行的回复/)).toBeTruthy();
    click("完成");
    fireEvent.click(screen.getByRole("tab", { name: "操作记录" }));
    expect(await screen.findByText(restore ? "账号原本就未停用" : /账号原已停用，已结束 0 个正在进行的回复/)).toBeTruthy();
  });

  it("cancelling leaves the account alone and a new opening counts again", async () => {
    let n = 0;
    const server = peopleServer({
      [`GET /api/admin/people/${MIKA}/disable-preview`]: () => ({ json: { personId: MIKA, disabled: false, running: ++n, queued: 0, errands: 0 } }),
    });
    await openMika(server);
    click("停用账号");
    expect(await screen.findByText(/会立刻结束：1 个正在进行的回复/)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/person.disable")).toHaveLength(0);
    click("取消");
    click("停用账号");
    expect(await screen.findByText(/会立刻结束：2 个正在进行的回复/)).toBeTruthy();
  });

  it("without people.disable neither the button nor the direct page without people.read can ask for a preview", async () => {
    const server = peopleServer({}, ["people.read"]);
    const { unmount } = renderApp(server, `/people/${MIKA}`);
    await screen.findByText("+500");
    expect(screen.queryByRole("button", { name: "停用账号" })).toBeNull();
    unmount();
    const denied = peopleServer({}, ["people.disable"]);
    renderApp(denied, `/people/${MIKA}`);
    expect(await screen.findByText("你的角色暂时没有可以使用的功能")).toBeTruthy();
    expect(denied.to("GET", `/api/admin/people/${MIKA}`)).toHaveLength(0);
  });
});

describe("the person page's money dialogs", () => {
  it("发放点数 shows the preview and receipt and refreshes the page", async () => {
    const GRANTED = "已发放 500 点 · @mika 现在有 1012 点 · 操作号 7f3a…";
    const server = peopleServer({ "POST /api/admin/commands/account.grant": ({ body }) => receipt(body, "account.grant", { message: GRANTED }) });
    await openMika(server);
    click("发放点数");
    expect(await screen.findByText("给 @mika 发放点数")).toBeTruthy();
    type("点数", "500");
    expect(screen.getByText("发放后余额：512 → 1012 点 · 今天还能发放 2000 点")).toBeTruthy();
    expect(screen.getByText("点数会立刻到账，@mika 在「用量」页能看到余额变化。之后可以用「撤销这笔」整笔收回（已被用掉的部分不能收回），撤销也会记录。")).toBeTruthy();
    expect(screen.getByText("选填，只能用字母、数字和横线")).toBeTruthy();
    type("工单号", "R-1205-3");
    const before = server.to("GET", `/api/admin/people/${MIKA}`).length;
    click("发放 500 点");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    const sent = server.to("POST", "/api/admin/commands/account.grant")[0].body;
    expect(sent).toMatchObject({ input: { principalId: MIKA, points: "500" }, reasonCategory: "trial", caseRef: "R-1205-3" });
    await waitFor(() => expect(server.to("GET", `/api/admin/people/${MIKA}`).length).toBeGreaterThan(before));
    // The page reads itself again: marked as its own request, so the record says it was opened once. Opened anew, it is not marked.
    const marks = () => server.to("GET", `/api/admin/people/${MIKA}`).map((c) => c.init.headers["x-admin-background"] ?? null);
    expect(marks()).toEqual([null, "1"]);
    click("完成");
    fireEvent.click(screen.getByRole("button", { name: "找人" }));
    await lookFor("mika@example.test");
    fireEvent.click(await screen.findByRole("button", { name: "打开" }));
    await waitFor(() => expect(marks()).toEqual([null, "1", null]));
  });

  it("发放点数: a bad amount is stopped with §3's line before anything is sent", async () => {
    const server = peopleServer();
    await openMika(server);
    click("发放点数");
    await screen.findByLabelText("点数");
    type("点数", "0.0000001");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "发放点数" }));
    expect(await screen.findByText("点数要大于 0，最多 6 位小数")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
  });

  it("收回点数: the service's refusal is shown with its own §3 line", async () => {
    const server = peopleServer({ "POST /api/admin/commands/account.takeBack": () => ({ status: 409, json: { error: "over_unreserved", n: "20", message: "余额里有 492 点被正在进行的回复占用，现在最多能收回 20 点" } }) });
    await openMika(server);
    click("收回点数");
    expect(await screen.findByText("从 @mika 收回点数")).toBeTruthy();
    type("点数", "30");
    expect(screen.getByText("收回后余额：512 → 482 点 · 现在最多能收回 498 点")).toBeTruthy();
    click("收回 30 点");
    expect(await screen.findByText("余额里有 492 点被正在进行的回复占用，现在最多能收回 20 点")).toBeTruthy();
  });

  it("收回点数: more than can go says why truly — held by replies, or simply not there — sends nothing, and never shows less than will be there", async () => {
    let summary = SUMMARY;
    const server = peopleServer({ [`GET /api/admin/people/${MIKA}`]: () => ({ json: summary }) });
    const { unmount } = await openMika(server);
    const go = async (points) => {
      type("点数", points);
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: `收回 ${points} 点` }));
    };
    click("收回点数");
    await screen.findByLabelText("点数");
    for (const points of ["500", "600"]) {
      await go(points);
      expect(await screen.findByText("余额里有 14 点被正在进行的回复占用，现在最多能收回 498 点")).toBeTruthy();
      expect(screen.getByText("收回后余额：512 → 14 点 · 现在最多能收回 498 点")).toBeTruthy();
    }
    unmount();
    summary = { ...SUMMARY, unreserved: "512", held: "0" };
    renderApp(server, `/people/${MIKA}`);
    fireEvent.click(await screen.findByRole("button", { name: "收回点数" }));
    await screen.findByLabelText("点数");
    await go("600");
    expect(await screen.findByText("余额只有 512 点，最多能收回 512 点")).toBeTruthy();
    expect(screen.getByText("收回后余额：512 → 0 点 · 现在最多能收回 512 点")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/account.takeBack")).toHaveLength(0);
  });

  it("撤销这笔: the entry named, the receipt with the committed amount and the new balance", async () => {
    const REVERSED = "已撤销这笔：收回 500 点 · @mika 现在有 12 点 · 操作号 5e6f…";
    const server = peopleServer({ "POST /api/admin/commands/account.reverse": ({ body }) => receipt(body, "account.reverse", { message: REVERSED }) });
    await openMika(server);
    fireEvent.click(within((await screen.findByText("+500")).closest("tr")).getByRole("button", { name: "撤销这笔" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/\+500 点 · 发放 · 试用补充 · R-1205-3 · 星空/)).toBeTruthy();
    expect(within(dialog).getByText(/已被用掉或正被正在进行的回复占用的部分不能收回/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤销这笔" }));
    expect(await screen.findByText(REVERSED)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/account.reverse")[0].body.input).toEqual({ principalId: MIKA, entryId: "901" });
  });
});
