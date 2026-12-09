import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { byKey } from "../src/screens/Services.jsx";
import { ALL_PERMISSIONS, LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 2): the site's keys, one row per KEY; 更换 / 填写 (`secret.set`),
 * 清除 (`secret.clear`), 测试 (`secret.test`, its outcomes on the key's own row). Synthetic names and keys only. The rule above all: a
 * typed key is in no storage of the browser at any moment, and goes to the service once, in `secret.set` alone.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = "synthetic-key-0123456789-abcdef";
const STORED = (name) => `haiyo-admin.operation.secret.set.${name}`;
const CLEAR_LINE = "清除后将改用部署变量里的密钥（如果有），立即生效。";
const JUDGE_COST = "测试判断模型用的密钥时，会真的问它一个很短的问题，花一点点费用。";

/**
 * The owner's own case (his recording of 2026-12-09): ONE key serves the chat models, the judgement model's second channel and the
 * picture engine; the judgement model's first channel has a key of its own; the picture editor and web search one each. As the service
 * answers it: a row per use, in the configuration's order.
 */
const HIS = [
  { purpose: "chat_models", name: "SITE_UPSTREAM_KEY", source: "variable", last4: null, updatedAt: null },
  { purpose: "judge", name: "JUDGE_KEY", source: "table", last4: "7Qx9", updatedAt: "2026-12-08T02:03:00.000Z" },
  { purpose: "judge", name: "SITE_UPSTREAM_KEY", source: "variable", last4: null, updatedAt: null },
  { purpose: "image", name: "SITE_UPSTREAM_KEY", source: "variable", last4: null, updatedAt: null },
  { purpose: "image_edit", name: "PICTURE_EDIT_KEY", source: "unreadable", last4: null, updatedAt: "2026-12-07T02:03:00.000Z" },
  { purpose: "web_search", name: "SEARCH_KEY", source: "variable", last4: null, updatedAt: null },
];
const NAMES = ["SITE_UPSTREAM_KEY", "JUDGE_KEY", "PICTURE_EDIT_KEY", "SEARCH_KEY"];

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: {} } }),
});

function servicesServer(extra = {}, { secrets = HIS, permissions = ALL_PERMISSIONS } = {}) {
  return fakeServer({ ...signedInRoutes(permissions), ...stepUp(), "GET /api/admin/secrets": () => ({ json: { secrets } }), ...extra });
}

const setReceipt = (body) => receipt(body, "secret.set", { name: body.input.name, source: "table", last4: "6789", updatedAt: "2026-12-09T01:02:03.000Z" });
const tested = (body, checks) => receipt(body, "secret.test", { name: body.input.name, source: "variable", checks });

/** The page's proof (the sign-in address is not known after `renderApp`: it is asked too). */
const prove = () => {
  type("登录邮箱", "owner@example.test");
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};

/** A key's row: found by its tooltip (the variable's name is never visible text). */
async function rowOf(name) {
  await waitFor(() => expect(document.querySelector(`tr[title="${name}"]`)).toBeTruthy());
  return document.querySelector(`tr[title="${name}"]`);
}
/** A row's 测试 (by its text: while it spins, antd's icon adds "loading" to its accessible name, and in jsdom the icon's leave animation never ends). */
const testButton = (row) => [...row.querySelectorAll("button")].find((b) => b.textContent === "测试");
/** … once it has stopped spinning. */
async function idleTestButton(row) {
  await waitFor(() => expect(testButton(row).classList.contains("ant-btn-loading")).toBe(false));
  return testButton(row);
}
const buttonsOf = (row) => within(row).queryAllByRole("button").map((b) => b.textContent);
/** Each use's line of a row: `[label, outcome]` (outcome "" before a test). */
const usesOf = (row) => [...row.querySelectorAll("[data-use]")].map((line) => [line.firstChild.textContent, line.textContent.slice(line.firstChild.textContent.length)]);
const lineOf = (row, purpose) => row.querySelector(`[data-use="${purpose}"]`);

/** Everything the browser keeps for the page: both storages, whole. */
const storageText = () =>
  [window.sessionStorage, window.localStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`)).join("\n");

/** A test answer the test releases itself. */
function held() {
  let release;
  const answer = new Promise((r) => (release = r));
  return { answer, release: (out) => act(async () => release(out)) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("外部服务: one row per key", () => {
  it("the owner's case: one key with three uses is ONE row listing them; the judgement model's two keys are 主 and 备用; no variable name is shown", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    expect(await screen.findByRole("heading", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByText("更换后立即生效，不用重启。密钥填入后不会再显示。")).toBeTruthy();

    const upstream = await rowOf("SITE_UPSTREAM_KEY");
    const rows = [...document.querySelectorAll("tbody tr[title]")];
    expect(rows.map((r) => r.getAttribute("title"))).toEqual(NAMES);
    expect(usesOf(upstream)).toEqual([
      ["聊天模型", ""],
      ["判断模型（备用）", ""],
      ["画图", ""],
    ]);
    expect(within(upstream).getByText("部署变量")).toBeTruthy();
    expect(within(upstream).getByText("—")).toBeTruthy();
    expect(buttonsOf(upstream)).toEqual(["更换", "测试"]);

    // Kept in the back office: 后台, the last four, the time; 更换, 测试, 清除.
    const judge = await rowOf("JUDGE_KEY");
    expect(usesOf(judge)).toEqual([["判断模型（主）", ""]]);
    expect(within(judge).getByText("后台")).toBeTruthy();
    expect(within(judge).getByText("····7Qx9")).toBeTruthy();
    expect(within(judge).getByText(/^2026-12-0[78] \d\d:\d\d$/)).toBeTruthy();
    expect(buttonsOf(judge)).toEqual(["更换", "测试", "清除"]);

    // Stored but no longer opens: 需要重新填写; 填写, or 清除 to let the deployment variable answer again.
    const edit = await rowOf("PICTURE_EDIT_KEY");
    expect(usesOf(edit)).toEqual([["照图改图", ""]]);
    expect(within(edit).getByText("需要重新填写")).toBeTruthy();
    expect(buttonsOf(edit)).toEqual(["填写", "清除"]);

    expect(usesOf(await rowOf("SEARCH_KEY"))).toEqual([["联网搜索", ""]]);

    // The variables' names are tooltips for whoever deployed the site, never text on the page.
    for (const name of NAMES) expect(document.body.textContent).not.toContain(name);
    // A key serving the judgement model: the cost of its test is said once, quietly, under the intro.
    expect(screen.getAllByText(JUDGE_COST)).toHaveLength(1);
    expect(server.to("GET", "/api/admin/secrets")).toHaveLength(1);
    expect(storageText()).toBe("");
  });

  it("several keys for one use are told apart by their order: 聊天模型（1）/（2）, 判断模型（主）/（备用）/（备用 2）; a key set nowhere offers 填写 only", async () => {
    const MANY = [
      { purpose: "chat_models", name: "A_KEY", source: "variable", last4: null, updatedAt: null },
      { purpose: "chat_models", name: "B_KEY", source: "none", last4: null, updatedAt: null },
      { purpose: "judge", name: "J1_KEY", source: "variable", last4: null, updatedAt: null },
      { purpose: "judge", name: "A_KEY", source: "variable", last4: null, updatedAt: null },
      { purpose: "judge", name: "J3_KEY", source: "variable", last4: null, updatedAt: null },
    ];
    expect(byKey(MANY).map((k) => [k.name, k.uses.map((u) => u.label)])).toEqual([
      ["A_KEY", ["聊天模型（1）", "判断模型（备用）"]],
      ["B_KEY", ["聊天模型（2）"]],
      ["J1_KEY", ["判断模型（主）"]],
      ["J3_KEY", ["判断模型（备用 2）"]],
    ]);
    const server = servicesServer({}, { secrets: MANY });
    renderApp(server, "/services");
    const b = await rowOf("B_KEY");
    expect(usesOf(b)).toEqual([["聊天模型（2）", ""]]);
    expect(within(b).getByText("未设置")).toBeTruthy();
    expect(buttonsOf(b)).toEqual(["填写"]);
  });

  it("without a key serving the judgement model there is no cost line", async () => {
    const server = servicesServer({}, { secrets: HIS.filter((r) => r.purpose !== "judge") });
    renderApp(server, "/services");
    await rowOf("SITE_UPSTREAM_KEY");
    expect(screen.queryByText(JUDGE_COST)).toBeNull();
  });

  it("the columns have fixed widths, and 测试 keeps its width while it spins: nothing moves sideways", async () => {
    const test = held();
    const server = servicesServer({ "POST /api/admin/commands/secret.test": () => test.answer });
    renderApp(server, "/services");
    const row = await rowOf("SITE_UPSTREAM_KEY");
    const table = row.closest("table");
    expect(table.style.tableLayout).toBe("fixed");
    expect([...table.querySelectorAll("colgroup col")].map((c) => c.style.width)).toEqual(["320px", "170px", "150px", "200px"]);
    const button = testButton(row);
    expect(button.style.width).toBe("72px");
    fireEvent.click(button);
    await waitFor(() => expect(row.querySelector(".ant-btn-loading")).toBeTruthy());
    expect(row.querySelector(".ant-btn-loading").style.width).toBe("72px");
    await test.release(tested({ input: { name: "SITE_UPSTREAM_KEY" }, operationId: "x" }, []));
  });

  it("a role without site.secrets is not offered 外部服务, and the list is never read", async () => {
    const server = servicesServer({}, { permissions: ALL_PERMISSIONS.filter((p) => p !== "site.secrets") });
    renderApp(server, "/services");
    expect(await screen.findByRole("menuitem", { name: "邀请码" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "外部服务" })).toBeNull();
    await waitFor(() => expect(window.location.pathname).toBe("/invites"));
    expect(server.to("GET", "/api/admin/secrets")).toHaveLength(0);
  });
});

describe("测试: the outcome on the key's own row", () => {
  it("one click tests the key once, with one spinner; each use's line gets its dot and words; another key's test leaves them; nothing appears under the table", async () => {
    const upstream = held();
    const judgeKey = held();
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) =>
        ({ SITE_UPSTREAM_KEY: upstream.answer, JUDGE_KEY: judgeKey.answer, SEARCH_KEY: tested(body, [{ purpose: "web_search", outcome: "cannot_test" }]) })[body.input.name],
    });
    renderApp(server, "/services");
    const row = await rowOf("SITE_UPSTREAM_KEY");
    fireEvent.click(testButton(row));
    await waitFor(() => expect(document.querySelectorAll(".ant-btn-loading")).toHaveLength(1));
    expect(row.querySelector(".ant-btn-loading")).toBeTruthy();

    const [sent] = server.to("POST", "/api/admin/commands/secret.test");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "SITE_UPSTREAM_KEY" }, reasonCategory: "test" });
    await upstream.release(
      tested(sent.body, [
        { purpose: "chat_models", outcome: "works" },
        { purpose: "judge", outcome: "refused" },
        { purpose: "image", outcome: "unreachable" },
      ]),
    );
    await waitFor(() => expect(usesOf(row)).toEqual([["聊天模型", "能正常调用"], ["判断模型（备用）", "密钥被拒绝"], ["画图", "连不上"]]));
    expect(lineOf(row, "chat_models").querySelector(".ant-badge-status-success")).toBeTruthy();
    expect(lineOf(row, "judge").querySelector(".ant-badge-status-error")).toBeTruthy();
    expect(lineOf(row, "image").querySelector(".ant-badge-status-warning")).toBeTruthy();

    // A second key's test, still running: the first key's outcomes stay.
    const judge = await rowOf("JUDGE_KEY");
    fireEvent.click(testButton(judge));
    await waitFor(() => expect(judge.querySelector(".ant-btn-loading")).toBeTruthy());
    expect(usesOf(row).map(([, o]) => o)).toEqual(["能正常调用", "密钥被拒绝", "连不上"]);
    await judgeKey.release(tested(server.to("POST", "/api/admin/commands/secret.test")[1].body, [{ purpose: "judge", outcome: "not_set" }]));
    await waitFor(() => expect(usesOf(judge)).toEqual([["判断模型（主）", "还没有密钥"]]));
    expect(usesOf(row).map(([, o]) => o)).toEqual(["能正常调用", "密钥被拒绝", "连不上"]);

    fireEvent.click(testButton(await rowOf("SEARCH_KEY")));
    await waitFor(() => expect(usesOf(document.querySelector('tr[title="SEARCH_KEY"]'))).toEqual([["联网搜索", "没有免费的测试方法"]]));

    // No box anywhere: every outcome is on its row.
    expect(document.querySelector(".ant-alert")).toBeNull();
    expect(screen.queryByTestId("test-outcomes")).toBeNull();
    expect(screen.getAllByText(JUDGE_COST)).toHaveLength(1);
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
  });

  it("a new test of the same key replaces its outcome when it arrives; a test without an answer says so in a few words, the reason on hover", async () => {
    let n = 0;
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) =>
        ++n === 1 ? tested(body, [{ purpose: "judge", outcome: "works" }]) : { status: 502, json: undefined },
    });
    renderApp(server, "/services");
    const judge = await rowOf("JUDGE_KEY");
    fireEvent.click(testButton(judge));
    await waitFor(() => expect(usesOf(judge)).toEqual([["判断模型（主）", "能正常调用"]]));
    fireEvent.click(await idleTestButton(judge));
    await waitFor(() => expect(usesOf(judge)).toEqual([["判断模型（主）", "没有测完"]]));
    expect(lineOf(judge, "judge").querySelector("[title]").getAttribute("title")).toBe("服务器出错了，请稍后再试");
    expect(document.querySelector(".ant-alert")).toBeNull();
  });

  it("a key changed afterwards drops its old outcome; another key's stays", async () => {
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) =>
        tested(body, body.input.name === "JUDGE_KEY" ? [{ purpose: "judge", outcome: "refused" }] : [{ purpose: "web_search", outcome: "cannot_test" }]),
      "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body),
    });
    renderApp(server, "/services");
    const judge = await rowOf("JUDGE_KEY");
    const search = await rowOf("SEARCH_KEY");
    fireEvent.click(testButton(judge));
    fireEvent.click(testButton(search));
    await waitFor(() => expect(usesOf(judge)).toEqual([["判断模型（主）", "密钥被拒绝"]]));
    await waitFor(() => expect(usesOf(search)).toEqual([["联网搜索", "没有免费的测试方法"]]));
    fireEvent.click(within(judge).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥/)).toBeTruthy();
    await waitFor(() => expect(usesOf(document.querySelector('tr[title="JUDGE_KEY"]'))).toEqual([["判断模型（主）", ""]]));
    expect(usesOf(document.querySelector('tr[title="SEARCH_KEY"]'))).toEqual([["联网搜索", "没有免费的测试方法"]]);
  });
});

describe("更换 / 填写", () => {
  it("names the key's uses, not its variable; the key goes once, in secret.set; never in storage nor in the proof; the list is read again; the key is shown no more", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("SITE_UPSTREAM_KEY")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("更换密钥：聊天模型、判断模型（备用）、画图")).toBeTruthy();
    expect(dialog.textContent).not.toContain("SITE_UPSTREAM_KEY");
    expect(dialog.textContent).not.toContain("这个密钥也用于");
    const field = within(dialog).getByLabelText("密钥");
    expect(field.getAttribute("type")).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("off");
    // No reason to pick: the dialog's own.
    expect(within(dialog).queryByText("原因")).toBeNull();
    expect(within(dialog).getByText("为了安全，请再确认一次是你：")).toBeTruthy();

    type("密钥", `  ${KEY}  `);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····6789 · 操作号 /)).toBeTruthy();

    // Sent once, trimmed, in the command alone; the proof is bound to the request without it.
    const [sent] = server.to("POST", "/api/admin/commands/secret.set");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "SITE_UPSTREAM_KEY", value: KEY }, reasonCategory: "other" });
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verify.body).toEqual({ code: "123456", proof: { command: "secret.set", operationId: sent.body.operationId, input: { name: "SITE_UPSTREAM_KEY" }, reasonCategory: "other" } });
    expect(server.calls.filter((c) => JSON.stringify(c.body ?? null).includes(KEY))).toHaveLength(1);

    // While the answer was awaited the request was kept for a reload — without the key.
    expect(setItem).toHaveBeenCalledWith(STORED("SITE_UPSTREAM_KEY"), JSON.stringify({ operationId: sent.body.operationId, input: { name: "SITE_UPSTREAM_KEY" }, reasonCategory: "other" }));
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");

    // The list is read again; the key is in no field and nowhere in the page.
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
    expect([...document.querySelectorAll("input")].some((i) => i.value.includes(KEY))).toBe(false);
    expect(document.body.innerHTML).not.toContain(KEY);
    click("完成");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a lost answer keeps no key, and 核对 in this tab sends the same request from memory", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    let n = 0;
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => (++n === 1 ? LOST : { json: { ...setReceipt(body).json, replayed: true } }) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("PICTURE_EDIT_KEY")).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("填写密钥：照图改图")).toBeTruthy();
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();

    const first = server.to("POST", "/api/admin/commands/secret.set")[0].body;
    expect(JSON.parse(window.sessionStorage.getItem(STORED("PICTURE_EDIT_KEY")))).toEqual({ operationId: first.operationId, input: { name: "PICTURE_EDIT_KEY" }, reasonCategory: "other" });
    expect(storageText()).not.toContain(KEY);

    click("核对这次操作");
    expect(await screen.findByText(/这次操作之前已经完成/)).toBeTruthy();
    const calls = server.to("POST", "/api/admin/commands/secret.set");
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual(first);
    expect(first.input.value).toBe(KEY);
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");
  });

  it("after a reload with the answer still unknown: the key was not kept, so it is asked again and sent under a NEW operation id", async () => {
    const OLD = "33333333-3333-4333-8333-333333333333";
    window.sessionStorage.setItem(STORED("PICTURE_EDIT_KEY"), JSON.stringify({ operationId: OLD, input: { name: "PICTURE_EDIT_KEY" }, reasonCategory: "other" }));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("PICTURE_EDIT_KEY")).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("上次提交后没有收到服务器的回答，不确定有没有生效。填写的密钥不会留在浏览器里，请重新填写一次再提交。")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "核对这次操作" })).toBeNull();
    expect(within(dialog).getByLabelText("密钥").value).toBe("");

    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····6789 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.set");
    expect(sent.body.operationId).toMatch(UUID);
    expect(sent.body.operationId).not.toBe(OLD);
    expect(sent.body.input).toEqual({ name: "PICTURE_EDIT_KEY", value: KEY });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof.operationId).toBe(sent.body.operationId);
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");
  });

  it("a key that is not one is stopped before anything is sent", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("SEARCH_KEY")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    type("密钥", "has a space");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("密钥应为 8 到 1000 个英文字母、数字或符号，中间不能有空格")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    expect(server.to("POST", "/api/admin/commands/secret.set")).toHaveLength(0);
  });
});

describe("清除", () => {
  it("says exactly what happens, asks for the proof, sends secret.clear, and says what answers now", async () => {
    const server = servicesServer({
      "POST /api/admin/commands/secret.clear": ({ body }) => receipt(body, "secret.clear", { name: body.input.name, wasSet: true, source: "variable", last4: null, updatedAt: null }),
    });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("JUDGE_KEY")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("清除密钥：判断模型（主）")).toBeTruthy();
    expect(within(dialog).getByText(CLEAR_LINE)).toBeTruthy();
    expect(within(dialog).getByText("为了安全，请再确认一次是你：")).toBeTruthy();
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在改用部署变量里的密钥 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.clear");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "JUDGE_KEY" }, reasonCategory: "other" });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof).toEqual({ command: "secret.clear", ...sent.body });
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
  });

  it("a stored key that no longer opens can be cleared too; with no variable behind it, the receipt says no key answers now", async () => {
    const server = servicesServer({
      "POST /api/admin/commands/secret.clear": ({ body }) => receipt(body, "secret.clear", { name: body.input.name, wasSet: true, source: "none", last4: null, updatedAt: null }),
    });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("PICTURE_EDIT_KEY")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在没有可用的密钥 · 操作号 /)).toBeTruthy();
  });
});
