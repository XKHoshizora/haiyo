import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ALL_PERMISSIONS, LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 2): the list of the site's keys, 更换 / 填写 (`secret.set`),
 * 清除 (`secret.clear`), 测试 (`secret.test`). Synthetic names and keys only. The rule above all: a typed key is in no storage of the
 * browser at any moment, and goes to the service once, in `secret.set` alone.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = "synthetic-key-0123456789-abcdef";
const STORED = (name) => `haiyo-admin.operation.secret.set.${name}`;
const CLEAR_LINE = "清除后将改用部署变量里的密钥（如果有），立即生效。";
const JUDGE_COST = "测试时真的问了它一个很短的问题，会花一点点费用。";

const SECRETS = [
  { purpose: "chat_models", name: "GATEWAY_A_KEY", source: "table", last4: "7Qx9", updatedAt: "2026-12-08T02:03:00.000Z" },
  { purpose: "chat_models", name: "GATEWAY_B_KEY", source: "variable", last4: null, updatedAt: null },
  { purpose: "judge", name: "JUDGE_KEY", source: "variable", last4: null, updatedAt: null },
  { purpose: "image", name: "PICTURE_KEY", source: "none", last4: null, updatedAt: null },
  { purpose: "image_edit", name: "PICTURE_KEY", source: "none", last4: null, updatedAt: null },
  { purpose: "web_search", name: "SEARCH_KEY", source: "unreadable", last4: null, updatedAt: "2026-12-07T02:03:00.000Z" },
];

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: {} } }),
});

function servicesServer(extra = {}, { secrets = SECRETS, permissions = ALL_PERMISSIONS } = {}) {
  return fakeServer({ ...signedInRoutes(permissions), ...stepUp(), "GET /api/admin/secrets": () => ({ json: { secrets } }), ...extra });
}

const setReceipt = (body) => receipt(body, "secret.set", { name: body.input.name, source: "table", last4: "6789", updatedAt: "2026-12-09T01:02:03.000Z" });

/** The page's proof (the sign-in address is not known after `renderApp`: it is asked too). */
const prove = () => {
  type("登录邮箱", "owner@example.test");
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};

const rowOf = async (text) => (await screen.findByText(text)).closest("tr");
const buttonsOf = (row) => within(row).queryAllByRole("button").map((b) => b.textContent);

/** Everything the browser keeps for the page: both storages, whole. */
const storageText = () =>
  [window.sessionStorage, window.localStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`)).join("\n");

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("外部服务: the list", () => {
  it("one row per use of a key: what for, where the key comes from, its last four, when it changed, and only the buttons that apply", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    expect(await screen.findByRole("heading", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByText("更换后立即生效，不用重启。密钥填入后不会再显示。")).toBeTruthy();

    // Kept in the back office: 后台, the last four, the time; 更换, 测试, 清除. Two chat-model rows: each names its key.
    const a = await rowOf("GATEWAY_A_KEY");
    expect(within(a).getByText("聊天模型")).toBeTruthy();
    expect(within(a).getByText("后台")).toBeTruthy();
    expect(within(a).getByText("····7Qx9")).toBeTruthy();
    expect(within(a).getByText(/^2026-12-0[78] \d\d:\d\d$/)).toBeTruthy();
    expect(buttonsOf(a)).toEqual(["更换", "测试", "清除"]);

    // From the deployment variable: no last four, no time, nothing to clear.
    const b = await rowOf("GATEWAY_B_KEY");
    expect(within(b).getByText("部署变量")).toBeTruthy();
    expect(within(b).getByText("—")).toBeTruthy();
    expect(b.textContent).not.toContain("····");
    expect(buttonsOf(b)).toEqual(["更换", "测试"]);

    // One judge row: no name beside it.
    const judge = (await screen.findByText("判断模型")).closest("tr");
    expect(within(judge).queryByText("JUDGE_KEY")).toBeNull();

    // Set nowhere: 填写 only (nothing to test or clear).
    const image = screen.getByText("画图").closest("tr");
    expect(within(image).getByText("未设置")).toBeTruthy();
    expect(buttonsOf(image)).toEqual(["填写"]);
    expect(screen.getByText("照图改图")).toBeTruthy();

    // Stored but no longer opens: 需要重新填写; 填写, or 清除 to let the deployment variable answer again.
    const search = screen.getByText("联网搜索").closest("tr");
    expect(within(search).getByText("需要重新填写")).toBeTruthy();
    expect(buttonsOf(search)).toEqual(["填写", "清除"]);

    // Nothing in the page was ever a key, and nothing was written for the list.
    expect(server.to("GET", "/api/admin/secrets")).toHaveLength(1);
    expect(storageText()).toBe("");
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

describe("更换 / 填写", () => {
  it("one hidden field; the key goes once, in secret.set; never in storage nor in the proof; the list is read again; the key is shown no more", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("GATEWAY_A_KEY")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("更换聊天模型（GATEWAY_A_KEY）的密钥")).toBeTruthy();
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
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "GATEWAY_A_KEY", value: KEY }, reasonCategory: "other" });
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verify.body).toEqual({ code: "123456", proof: { command: "secret.set", operationId: sent.body.operationId, input: { name: "GATEWAY_A_KEY" }, reasonCategory: "other" } });
    expect(server.calls.filter((c) => JSON.stringify(c.body ?? null).includes(KEY))).toHaveLength(1);

    // While the answer was awaited the request was kept for a reload — without the key.
    expect(setItem).toHaveBeenCalledWith(STORED("GATEWAY_A_KEY"), JSON.stringify({ operationId: sent.body.operationId, input: { name: "GATEWAY_A_KEY" }, reasonCategory: "other" }));
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");

    // The list is read again; the key is in no field and nowhere in the page.
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
    expect([...document.querySelectorAll("input")].some((i) => i.value.includes(KEY))).toBe(false);
    expect(document.body.innerHTML).not.toContain(KEY);
    click("完成");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a key shared by two uses says so; a lost answer keeps no key, and 核对 in this tab sends the same request from memory", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    let n = 0;
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => (++n === 1 ? LOST : { json: { ...setReceipt(body).json, replayed: true } }) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("画图")).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("填写画图的密钥")).toBeTruthy();
    expect(within(dialog).getByText(/这个密钥也用于照图改图，会一起填写。/)).toBeTruthy();
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();

    const first = server.to("POST", "/api/admin/commands/secret.set")[0].body;
    expect(JSON.parse(window.sessionStorage.getItem(STORED("PICTURE_KEY")))).toEqual({ operationId: first.operationId, input: { name: "PICTURE_KEY" }, reasonCategory: "other" });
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
    window.sessionStorage.setItem(STORED("PICTURE_KEY"), JSON.stringify({ operationId: OLD, input: { name: "PICTURE_KEY" }, reasonCategory: "other" }));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("画图")).getByRole("button", { name: "填写" }));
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
    expect(sent.body.input).toEqual({ name: "PICTURE_KEY", value: KEY });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof.operationId).toBe(sent.body.operationId);
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");
  });

  it("a key that is not one is stopped before anything is sent", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("GATEWAY_B_KEY")).getByRole("button", { name: "更换" }));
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
    fireEvent.click(within(await rowOf("GATEWAY_A_KEY")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("清除聊天模型（GATEWAY_A_KEY）的密钥")).toBeTruthy();
    expect(within(dialog).getByText(CLEAR_LINE)).toBeTruthy();
    expect(within(dialog).getByText("为了安全，请再确认一次是你：")).toBeTruthy();
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在改用部署变量里的密钥 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.clear");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "GATEWAY_A_KEY" }, reasonCategory: "other" });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof).toEqual({ command: "secret.clear", ...sent.body });
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
  });

  it("a stored key that no longer opens can be cleared too; with no variable behind it, the receipt says no key answers now", async () => {
    const server = servicesServer({
      "POST /api/admin/commands/secret.clear": ({ body }) => receipt(body, "secret.clear", { name: body.input.name, wasSet: true, source: "none", last4: null, updatedAt: null }),
    });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("联网搜索")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在没有可用的密钥 · 操作号 /)).toBeTruthy();
  });
});

describe("测试", () => {
  const TESTABLE = [
    { purpose: "chat_models", name: "GATEWAY_A_KEY", source: "table", last4: "7Qx9", updatedAt: "2026-12-08T02:03:00.000Z" },
    { purpose: "chat_models", name: "GATEWAY_B_KEY", source: "variable", last4: null, updatedAt: null },
    { purpose: "judge", name: "JUDGE_KEY", source: "variable", last4: null, updatedAt: null },
    { purpose: "image", name: "PICTURE_KEY", source: "variable", last4: null, updatedAt: null },
    { purpose: "web_search", name: "SEARCH_KEY", source: "variable", last4: null, updatedAt: null },
  ];
  const OUTCOMES = { GATEWAY_A_KEY: "works", GATEWAY_B_KEY: "refused", JUDGE_KEY: "works", PICTURE_KEY: "unreachable", SEARCH_KEY: "cannot_test" };

  it("each outcome in plain words under the table, with no proof asked; the judge's says it cost a little", async () => {
    const server = servicesServer(
      {
        "POST /api/admin/commands/secret.test": ({ body }) => {
          const name = body.input.name;
          const purpose = TESTABLE.find((r) => r.name === name).purpose;
          return receipt(body, "secret.test", { name, source: "variable", checks: [{ purpose, outcome: OUTCOMES[name] }] });
        },
      },
      { secrets: TESTABLE },
    );
    renderApp(server, "/services");
    for (const text of ["GATEWAY_A_KEY", "GATEWAY_B_KEY", "判断模型", "画图", "联网搜索"]) {
      fireEvent.click(within(await rowOf(text)).getByRole("button", { name: "测试" }));
    }
    const outcomes = await screen.findByTestId("test-outcomes");
    await waitFor(() => expect(within(outcomes).getAllByRole("alert")).toHaveLength(5));
    expect(within(outcomes).getByText("测试聊天模型（GATEWAY_A_KEY）：能正常调用")).toBeTruthy();
    expect(within(outcomes).getByText("测试聊天模型（GATEWAY_B_KEY）：密钥被拒绝")).toBeTruthy();
    expect(within(outcomes).getByText("测试判断模型：能正常调用")).toBeTruthy();
    expect(within(outcomes).getByText("测试画图：连不上")).toBeTruthy();
    expect(within(outcomes).getByText("测试联网搜索：这个服务没有免费的测试方法")).toBeTruthy();
    expect(within(outcomes).getAllByText(JUDGE_COST)).toHaveLength(1);
    expect(within(outcomes).getByText(JUDGE_COST).closest("[role=alert]").textContent).toContain("判断模型");

    const sent = server.to("POST", "/api/admin/commands/secret.test");
    expect(sent.map((c) => c.body.input.name)).toEqual(["GATEWAY_A_KEY", "GATEWAY_B_KEY", "JUDGE_KEY", "PICTURE_KEY", "SEARCH_KEY"]);
    expect(sent[0].body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "GATEWAY_A_KEY" }, reasonCategory: "test" });
    expect(new Set(sent.map((c) => c.body.operationId)).size).toBe(5);
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
  });

  it("a test that gets no answer says so plainly; a key changed afterwards drops its old outcome", async () => {
    let n = 0;
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": () => (++n === 1 ? { status: 502, json: undefined } : LOST),
      "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body),
    });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("GATEWAY_B_KEY")).getByRole("button", { name: "测试" }));
    expect(await screen.findByText("测试聊天模型（GATEWAY_B_KEY）没有完成：服务器出错了，请稍后再试")).toBeTruthy();
    fireEvent.click(within(await rowOf("GATEWAY_B_KEY")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("test-outcomes")).toBeNull());
  });
});
