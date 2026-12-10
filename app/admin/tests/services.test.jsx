import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { rowsOf } from "../src/screens/Services.jsx";
import { ALL_PERMISSIONS, LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 3): the site's keys, ONE ROW PER USE (slot); 更换 / 填写
 * (`secret.set`), 清除 (`secret.clear`), 测试 (`secret.test`) act on that row's use alone. Synthetic slots and keys only — the slot ids
 * here are deliberately arbitrary: they are opaque to the page. The rule above all: a typed key is in no storage of the browser at any
 * moment, and goes to the service once, in `secret.set` alone.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = "synthetic-key-0123456789-abcdef";
const STORED = (slot) => `haiyo-admin.operation.secret.set.${slot}`;
const JUDGE_COST = "测试判断模型用的密钥时，会真的问它一个很短的问题，花一点点费用。";

const row = (slot, purpose, ordinal, source, sharedWith = [], extra = {}) => ({ slot, purpose, ordinal, source, last4: null, updatedAt: null, sharedWith, ...extra });

/**
 * The owner's own case: the chat models, the judgement model's spare channel and the picture engine all fall back to ONE deployment key;
 * the judgement model's main channel has a key of its own; the picture editor has none; web search its own. Answered in a scrambled
 * order: the page sorts by itself.
 */
const HIS = [
  row("u-image", "image", 1, "variable", ["u-chat", "u-judge2"]),
  row("u-search", "web_search", 1, "variable"),
  row("u-judge2", "judge", 2, "variable", ["u-chat", "u-image"]),
  row("u-chat", "chat_models", 1, "variable", ["u-judge2", "u-image"]),
  row("u-edit", "image_edit", 1, "none"),
  row("u-judge1", "judge", 1, "variable"),
];
/** The same after a key was stored on 画图: it no longer shares, and the other two share with each other only. */
const AFTER_IMAGE_SET = HIS.map((r) =>
  r.slot === "u-image"
    ? { ...r, source: "table", last4: "6789", updatedAt: "2026-12-10T01:02:03.000Z", sharedWith: [] }
    : r.slot === "u-chat"
      ? { ...r, sharedWith: ["u-judge2"] }
      : r.slot === "u-judge2"
        ? { ...r, sharedWith: ["u-chat"] }
        : r,
);
const ORDER = ["u-chat", "u-judge1", "u-judge2", "u-image", "u-edit", "u-search"];
const LABELS = ["聊天模型", "判断模型（主）", "判断模型（备用）", "画图", "照图改图", "联网搜索"];

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: {} } }),
});

function servicesServer(extra = {}, { secrets = HIS, permissions = ALL_PERMISSIONS } = {}) {
  return fakeServer({ ...signedInRoutes(permissions), ...stepUp(), "GET /api/admin/secrets": () => ({ json: { secrets } }), ...extra });
}

const setReceipt = (body) => receipt(body, "secret.set", { slot: body.input.slot, source: "table", last4: "6789", updatedAt: "2026-12-10T01:02:03.000Z" });
const tested = (body, outcome) => receipt(body, "secret.test", { slot: body.input.slot, source: "variable", outcome });

/** The page's proof (the sign-in address is not known after `renderApp`: it is asked too). */
const prove = () => {
  type("登录邮箱", "owner@example.test");
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};

/** A use's row, by its slot (antd's row key). */
async function rowOf(slot) {
  await waitFor(() => expect(document.querySelector(`tr[data-row-key="${slot}"]`)).toBeTruthy());
  return document.querySelector(`tr[data-row-key="${slot}"]`);
}
const cells = (r) => [...r.querySelectorAll("td")];
const labelOf = (r) => cells(r)[0].textContent;
const sharedOf = (r) => r.querySelector("[data-shared]")?.textContent ?? null;
const outcomeOf = (r) => cells(r)[3].textContent;
/** A row's 测试 (by its text: while it spins, antd's icon adds "loading" to its accessible name, and in jsdom the icon's leave animation never ends). */
const testButton = (r) => [...r.querySelectorAll("button")].find((b) => b.textContent === "测试");
/** … once it has stopped spinning. */
async function idleTestButton(r) {
  await waitFor(() => expect(testButton(r).classList.contains("ant-btn-loading")).toBe(false));
  return testButton(r);
}
const buttonsOf = (r) => within(r).queryAllByRole("button").map((b) => b.textContent);
const bodyRows = () => [...document.querySelectorAll("tbody tr[data-row-key]")];

/** Everything the browser keeps for the page: both storages, whole. */
const storageText = () =>
  [window.sessionStorage, window.localStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`)).join("\n");

/** An answer the test releases itself. */
function held() {
  let release;
  const answer = new Promise((r) => (release = r));
  return { answer, release: (out) => act(async () => release(out)) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("外部服务: one row per use", () => {
  it("the owner's case: six rows in the page's order with their labels, the uses sharing one deployment key told so, and only the buttons that apply", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    expect(await screen.findByRole("heading", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "外部服务" })).toBeTruthy();
    expect(screen.getByText("更换后立即生效，不用重启。密钥填入后不会再显示。")).toBeTruthy();
    await rowOf("u-chat");
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["用途", "密钥", "上次更换", "测试结果", ""]);
    expect(bodyRows().map((r) => r.getAttribute("data-row-key"))).toEqual(ORDER);
    expect(bodyRows().map(labelOf)).toEqual(LABELS);
    expect(bodyRows().map(sharedOf)).toEqual(["和 判断模型（备用）、画图 共用", null, "和 聊天模型、画图 共用", "和 聊天模型、判断模型（备用） 共用", null, null]);

    const chat = await rowOf("u-chat");
    expect(within(chat).getByText("部署变量")).toBeTruthy();
    expect(within(chat).getByText("—")).toBeTruthy();
    expect(buttonsOf(chat)).toEqual(["更换", "测试"]);
    const edit = await rowOf("u-edit");
    expect(within(edit).getByText("未设置")).toBeTruthy();
    expect(buttonsOf(edit)).toEqual(["填写"]);
    // A use with a key of its own says nothing of sharing.
    expect(sharedOf(await rowOf("u-judge1"))).toBeNull();

    // No slot id is text on the page; the cost of the judgement model's test is said once, quietly, under the intro.
    for (const slot of ORDER) expect(document.body.textContent).not.toContain(slot);
    expect(screen.getAllByText(JUDGE_COST)).toHaveLength(1);
    expect(server.to("GET", "/api/admin/secrets")).toHaveLength(1);
    expect(storageText()).toBe("");
  });

  it("a key kept in the back office and one that no longer opens: 后台 with its last four and time and 清除; 需要重新填写 with 填写 and 清除", async () => {
    const secrets = [
      row("t1", "judge", 1, "table", [], { last4: "7Qx9", updatedAt: "2026-12-08T02:03:00.000Z" }),
      row("t2", "image_edit", 1, "unreadable", [], { updatedAt: "2026-12-07T02:03:00.000Z" }),
    ];
    renderApp(servicesServer({}, { secrets }), "/services");
    const kept = await rowOf("t1");
    expect(labelOf(kept)).toBe("判断模型");
    expect(within(kept).getByText("后台")).toBeTruthy();
    expect(within(kept).getByText("····7Qx9")).toBeTruthy();
    expect(within(kept).getByText(/^2026-12-0[78] \d\d:\d\d$/)).toBeTruthy();
    expect(buttonsOf(kept)).toEqual(["更换", "测试", "清除"]);
    const broken = await rowOf("t2");
    expect(within(broken).getByText("需要重新填写")).toBeTruthy();
    expect(buttonsOf(broken)).toEqual(["填写", "清除"]);
  });

  it("several uses of one purpose are told apart by their order — 聊天模型（1）/（2）, 判断模型（主）/（备用）/（备用 2） — whatever order the service answers", () => {
    const rows = rowsOf([
      row("x5", "judge", 3, "variable"),
      row("x2", "chat_models", 2, "none"),
      row("x3", "judge", 1, "variable"),
      row("x1", "chat_models", 1, "variable"),
      row("x6", "web_search", 1, "variable"),
      row("x4", "judge", 2, "variable"),
    ]);
    expect(rows.map((r) => [r.slot, r.label])).toEqual([
      ["x1", "聊天模型（1）"],
      ["x2", "聊天模型（2）"],
      ["x3", "判断模型（主）"],
      ["x4", "判断模型（备用）"],
      ["x5", "判断模型（备用 2）"],
      ["x6", "联网搜索"],
    ]);
  });

  it("the mail's key is a row of its own, last, named by what it is for: 发邮件（验证邮箱、找回密码）; it acts like any other", async () => {
    const secrets = [row("m1", "mail", 1, "variable"), row("s1", "web_search", 1, "none"), row("c1", "chat_models", 1, "variable")];
    expect(rowsOf(secrets).map((r) => [r.slot, r.label])).toEqual([
      ["c1", "聊天模型"],
      ["s1", "联网搜索"],
      ["m1", "发邮件（验证邮箱、找回密码）"],
    ]);
    renderApp(servicesServer({}, { secrets }), "/services");
    const mail = await rowOf("m1");
    expect(bodyRows().map((r) => r.getAttribute("data-row-key"))).toEqual(["c1", "s1", "m1"]);
    expect(labelOf(mail)).toBe("发邮件（验证邮箱、找回密码）");
    expect(within(mail).getByText("部署变量")).toBeTruthy();
    expect(buttonsOf(mail)).toEqual(["更换", "测试"]);
    // (No word of how mail is sent: the row says what the key is for.)
    expect(document.body.textContent).not.toMatch(/Resend|RESEND|m1/);
  });

  it("without a use of the judgement model there is no cost line", async () => {
    renderApp(servicesServer({}, { secrets: HIS.filter((r) => r.purpose !== "judge") }), "/services");
    await rowOf("u-chat");
    expect(screen.queryByText(JUDGE_COST)).toBeNull();
  });

  it("the columns have fixed widths, and 测试 keeps its width while it spins: nothing moves sideways", async () => {
    const test = held();
    renderApp(servicesServer({ "POST /api/admin/commands/secret.test": () => test.answer }), "/services");
    const r = await rowOf("u-image");
    const table = r.closest("table");
    expect(table.style.tableLayout).toBe("fixed");
    expect([...table.querySelectorAll("colgroup col")].map((c) => c.style.width)).toEqual(["150px", "200px", "150px", "180px", "210px"]);
    expect(testButton(r).style.width).toBe("72px");
    fireEvent.click(testButton(r));
    await waitFor(() => expect(r.querySelector(".ant-btn-loading")).toBeTruthy());
    expect(r.querySelector(".ant-btn-loading").style.width).toBe("72px");
    await test.release(tested({ input: { slot: "u-image" }, operationId: "x" }, "works"));
  });

  it("at a phone's width: each use a card — its lines, then its buttons at the bottom — acting on that use: 测试's outcome in its card, 填写 its dialog", async () => {
    window.innerWidth = 390;
    renderApp(servicesServer({ "POST /api/admin/commands/secret.test": ({ body }) => tested(body, "works") }), "/services");
    const card = async (slot) => {
      await waitFor(() => expect(document.querySelector(`.ant-card[data-row-key="${slot}"]`)).toBeTruthy());
      return document.querySelector(`.ant-card[data-row-key="${slot}"]`);
    };
    const chat = await card("u-chat");
    expect(document.querySelector(".ant-table")).toBeNull();
    expect([...document.querySelectorAll(".ant-card[data-row-key]")].map((c) => c.getAttribute("data-row-key"))).toEqual(ORDER);
    const labels = (c) => [...c.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent);
    // Nothing tested yet: no 测试结果 line.
    expect(labels(chat)).toEqual(["用途", "密钥", "上次更换"]);
    expect(within(chat.querySelector(".ant-card-actions")).getAllByRole("button").map((b) => b.textContent)).toEqual(["更换", "测试"]);
    fireEvent.click(testButton(chat));
    await waitFor(() => expect(labels(chat)).toEqual(["用途", "密钥", "上次更换", "测试结果"]));
    expect(chat.textContent).toContain("能正常调用");
    fireEvent.click(within((await card("u-edit")).querySelector(".ant-card-actions")).getByRole("button", { name: "填写" }));
    expect(within(await screen.findByRole("dialog")).getByText("填写密钥：照图改图")).toBeTruthy();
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

describe("测试: one use, one spinner, one result in that row", () => {
  it("a test on 画图 spins and fills only 画图's row, though it shares its key; another row's test leaves it; nothing appears under the table", async () => {
    const image = held();
    const judge = held();
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) => ({ "u-image": image.answer, "u-judge1": judge.answer })[body.input.slot] ?? tested(body, "cannot_test"),
    });
    renderApp(server, "/services");
    const picture = await rowOf("u-image");
    fireEvent.click(testButton(picture));
    await waitFor(() => expect(document.querySelectorAll(".ant-btn-loading")).toHaveLength(1));
    expect(picture.querySelector(".ant-btn-loading")).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.test");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { slot: "u-image" }, reasonCategory: "test" });
    await image.release(tested(sent.body, "works"));
    await waitFor(() => expect(outcomeOf(picture)).toBe("能正常调用"));
    expect(picture.querySelector(".ant-badge-status-success")).toBeTruthy();
    // Only 画图's row: the two that share its deployment key show nothing.
    expect(bodyRows().map(outcomeOf)).toEqual(["", "", "", "能正常调用", "", ""]);

    // Another row's test, still running and then done: 画图's outcome stays.
    const main = await rowOf("u-judge1");
    fireEvent.click(testButton(main));
    await waitFor(() => expect(main.querySelector(".ant-btn-loading")).toBeTruthy());
    expect(outcomeOf(picture)).toBe("能正常调用");
    await judge.release(tested(server.to("POST", "/api/admin/commands/secret.test")[1].body, "refused"));
    await waitFor(() => expect(outcomeOf(main)).toBe("密钥被拒绝"));
    expect(bodyRows().map(outcomeOf)).toEqual(["", "密钥被拒绝", "", "能正常调用", "", ""]);

    fireEvent.click(testButton(await rowOf("u-search")));
    await waitFor(() => expect(outcomeOf(document.querySelector('tr[data-row-key="u-search"]'))).toBe("没有免费的测试方法"));
    expect(server.to("POST", "/api/admin/commands/secret.test").map((c) => c.body.input.slot)).toEqual(["u-image", "u-judge1", "u-search"]);
    expect(document.querySelector(".ant-alert")).toBeNull();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
  });

  it("each outcome in its few words; a new test of the same use replaces the last when it arrives; one without an answer says 没有测完, the reason on hover", async () => {
    const answers = ["unreachable", "not_set", null];
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) => {
        const outcome = answers.shift();
        return outcome ? tested(body, outcome) : { status: 502, json: undefined };
      },
    });
    renderApp(server, "/services");
    const chat = await rowOf("u-chat");
    fireEvent.click(testButton(chat));
    await waitFor(() => expect(outcomeOf(chat)).toBe("连不上"));
    expect(chat.querySelector(".ant-badge-status-warning")).toBeTruthy();
    fireEvent.click(await idleTestButton(chat));
    await waitFor(() => expect(outcomeOf(chat)).toBe("还没有密钥"));
    fireEvent.click(await idleTestButton(chat));
    await waitFor(() => expect(outcomeOf(chat)).toBe("没有测完"));
    expect(cells(chat)[3].querySelector("[title]").getAttribute("title")).toBe("服务器出错了，请稍后再试");
    expect(document.querySelector(".ant-alert")).toBeNull();
  });
});

describe("更换 / 填写", () => {
  it("on 画图 while it shares: names 画图 alone and says only it changes; afterwards, from the list read again, 画图 shows 后台 and shares with nobody, and the others no longer list it", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    let stored = false;
    const server = servicesServer({
      "GET /api/admin/secrets": () => ({ json: { secrets: stored ? AFTER_IMAGE_SET : HIS } }),
      "POST /api/admin/commands/secret.set": ({ body }) => {
        stored = true;
        return setReceipt(body);
      },
      "POST /api/admin/commands/secret.test": ({ body }) => tested(body, "works"),
    });
    renderApp(server, "/services");
    // A result on a row that shares with 画图: it is that row's, and stays.
    const chat = await rowOf("u-chat");
    fireEvent.click(testButton(chat));
    await waitFor(() => expect(outcomeOf(chat)).toBe("能正常调用"));

    fireEvent.click(within(await rowOf("u-image")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("更换密钥：画图")).toBeTruthy();
    expect(within(dialog).getByText("只更换 画图 的密钥，其他功能不变。")).toBeTruthy();
    const field = within(dialog).getByLabelText("密钥");
    expect(field.getAttribute("type")).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(within(dialog).queryByText("原因")).toBeNull();
    expect(within(dialog).getByText("为了安全，请再确认一次是你：")).toBeTruthy();

    type("密钥", `  ${KEY}  `);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····6789 · 操作号 /)).toBeTruthy();

    // Sent once, trimmed, for that one use, in the command alone; the proof is bound to the request without it.
    const [sent] = server.to("POST", "/api/admin/commands/secret.set");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { slot: "u-image", value: KEY }, reasonCategory: "other" });
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verify.body).toEqual({ code: "123456", proof: { command: "secret.set", operationId: sent.body.operationId, input: { slot: "u-image" }, reasonCategory: "other" } });
    expect(server.calls.filter((c) => JSON.stringify(c.body ?? null).includes(KEY))).toHaveLength(1);
    // While the answer was awaited the request was kept for a reload — without the key.
    expect(setItem).toHaveBeenCalledWith(STORED("u-image"), JSON.stringify({ operationId: sent.body.operationId, input: { slot: "u-image" }, reasonCategory: "other" }));
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");

    click("完成");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
    const picture = await rowOf("u-image");
    await waitFor(() => expect(within(picture).queryByText("后台")).toBeTruthy());
    expect(within(picture).getByText("····6789")).toBeTruthy();
    expect(sharedOf(picture)).toBeNull();
    expect(bodyRows().map(sharedOf)).toEqual(["和 判断模型（备用） 共用", null, "和 聊天模型 共用", null, null, null]);
    expect(buttonsOf(picture)).toEqual(["更换", "测试", "清除"]);
    // The chat models' own test outcome is untouched: its key did not change.
    expect(outcomeOf(await rowOf("u-chat"))).toBe("能正常调用");
    expect([...document.querySelectorAll("input")].some((i) => i.value.includes(KEY))).toBe(false);
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("a row with a key of its own has no 只更换 line", async () => {
    renderApp(servicesServer(), "/services");
    fireEvent.click(within(await rowOf("u-judge1")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("更换密钥：判断模型（主）")).toBeTruthy();
    expect(dialog.textContent).not.toContain("只更换");
  });

  it("a key changed drops that row's old outcome; another row's stays", async () => {
    const server = servicesServer({
      "POST /api/admin/commands/secret.test": ({ body }) => tested(body, body.input.slot === "u-judge1" ? "refused" : "cannot_test"),
      "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body),
    });
    renderApp(server, "/services");
    const main = await rowOf("u-judge1");
    const search = await rowOf("u-search");
    fireEvent.click(testButton(main));
    fireEvent.click(testButton(search));
    await waitFor(() => expect(outcomeOf(main)).toBe("密钥被拒绝"));
    await waitFor(() => expect(outcomeOf(search)).toBe("没有免费的测试方法"));
    fireEvent.click(within(main).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥/)).toBeTruthy();
    await waitFor(() => expect(outcomeOf(document.querySelector('tr[data-row-key="u-judge1"]'))).toBe(""));
    expect(outcomeOf(document.querySelector('tr[data-row-key="u-search"]'))).toBe("没有免费的测试方法");
  });

  it("a lost answer keeps no key, and 核对 in this tab sends the same request from memory", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    let n = 0;
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => (++n === 1 ? LOST : { json: { ...setReceipt(body).json, replayed: true } }) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("u-edit")).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("填写密钥：照图改图")).toBeTruthy();
    type("密钥", KEY);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();

    const first = server.to("POST", "/api/admin/commands/secret.set")[0].body;
    expect(JSON.parse(window.sessionStorage.getItem(STORED("u-edit")))).toEqual({ operationId: first.operationId, input: { slot: "u-edit" }, reasonCategory: "other" });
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
    window.sessionStorage.setItem(STORED("u-edit"), JSON.stringify({ operationId: OLD, input: { slot: "u-edit" }, reasonCategory: "other" }));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => setReceipt(body) });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("u-edit")).getByRole("button", { name: "填写" }));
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
    expect(sent.body.input).toEqual({ slot: "u-edit", value: KEY });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof.operationId).toBe(sent.body.operationId);
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(KEY);
    expect(storageText()).toBe("");
  });

  it("a key that is not one is stopped before anything is sent", async () => {
    const server = servicesServer();
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("u-search")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    type("密钥", "has a space");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("密钥应为 8 到 1000 个英文字母、数字或符号，中间不能有空格")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    expect(server.to("POST", "/api/admin/commands/secret.set")).toHaveLength(0);
  });
});

describe("手机推送: the key and its id, one value (revision 5)", () => {
  /** A synthetic `.p8` (the page only checks its shape; the service parses it): its middle line is looked for everywhere afterwards. */
  const P8_BODY = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawSYNTHETICKEYSYNTHETICKEYSYNTHETICKEY01";
  const P8 = `-----BEGIN PRIVATE KEY-----\n${P8_BODY}\n-----END PRIVATE KEY-----\n`;
  const KEY_ID = "NEWKEY0001";
  const ROTATION = "手机推送（iOS 通知）：在苹果后台新建密钥 → 在这里填入新的 → 等上面出现送达成功 → 再去苹果后台吊销旧的";
  const minutesAgo = (n) => new Date(Date.now() - n * 60_000 - 5_000).toISOString();
  const PUSH = row("p1", "push", 1, "table", [], {
    last4: "EY01",
    updatedAt: "2026-12-10T01:02:03.000Z",
    apple: [
      { env: "production", answer: "delivered", at: minutesAgo(2) },
      { env: "sandbox", answer: "refused", at: minutesAgo(5) },
    ],
  });
  const pushReceipt = (body) => receipt(body, "secret.set", { slot: body.input.slot, source: "table", last4: "0001", updatedAt: "2026-12-10T01:02:03.000Z" });
  /** Every text the page holds that could carry the key: inputs, text areas, the document. */
  const onPage = () => [...document.querySelectorAll("input, textarea")].map((i) => i.value).join("\n") + document.body.innerHTML;

  it("a row of its own, last, named 手机推送（iOS 通知）, the key id's last four; above its test's outcome what Apple last said per environment; the rotation in one line under the table", async () => {
    renderApp(servicesServer({}, { secrets: [PUSH, row("c1", "chat_models", 1, "variable")] }), "/services");
    const push = await rowOf("p1");
    expect(bodyRows().map((r) => r.getAttribute("data-row-key"))).toEqual(["c1", "p1"]);
    expect(labelOf(push)).toBe("手机推送（iOS 通知）");
    expect(within(push).getByText("····EY01")).toBeTruthy();
    expect(buttonsOf(push)).toEqual(["更换", "测试", "清除"]);
    const said = [...push.querySelectorAll("[data-apple] > div")].map((d) => d.textContent);
    expect(said).toEqual(["正式环境：最近一次送达成功 · 2 分钟前", "测试环境：被苹果拒绝（密钥或编号不对） · 5 分钟前"]);
    expect(screen.getByText(ROTATION)).toBeTruthy();
    expect(document.body.textContent).not.toContain("p1");
  });

  it("nothing said yet: 还没有发过 per environment with phones, or once with none; no push row, no rotation line", async () => {
    const quiet = { ...PUSH, apple: [{ env: "production", answer: "none", at: null }] };
    const { unmount } = renderApp(servicesServer({}, { secrets: [quiet] }), "/services");
    expect([...(await rowOf("p1")).querySelectorAll("[data-apple] > div")].map((d) => d.textContent)).toEqual(["正式环境：还没有发过"]);
    unmount();
    const { unmount: again } = renderApp(servicesServer({}, { secrets: [{ ...PUSH, apple: [] }] }), "/services");
    expect((await rowOf("p1")).querySelector("[data-apple]").textContent).toBe("还没有发过");
    again();
    renderApp(servicesServer({}, { secrets: [row("c1", "chat_models", 1, "variable")] }), "/services");
    await rowOf("c1");
    expect(screen.queryByText(ROTATION)).toBeNull();
  });

  it("测试 says only that Apple did not refuse the key — never that it works — under what Apple last said", async () => {
    const server = servicesServer({ "POST /api/admin/commands/secret.test": ({ body }) => tested(body, "not_refused") }, { secrets: [PUSH] });
    renderApp(server, "/services");
    const push = await rowOf("p1");
    fireEvent.click(testButton(push));
    await waitFor(() => expect(outcomeOf(push)).toContain("苹果没有拒绝这把密钥；有通知送达后上面会显示成功"));
    expect(outcomeOf(push).indexOf("正式环境")).toBeLessThan(outcomeOf(push).indexOf("苹果没有拒绝"));
    expect(outcomeOf(push)).not.toContain("能正常调用");
  });

  it("更换 asks for the key id and the .p8 (pasted), sends them as ONE value in secret.set alone — not in storage, not in the proof — and clears both after the receipt", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => pushReceipt(body) }, { secrets: [PUSH] });
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("p1")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("更换密钥：手机推送（iOS 通知）")).toBeTruthy();
    expect(within(dialog).getByLabelText("密钥编号（Key ID）").getAttribute("autocomplete")).toBe("off");
    expect(within(dialog).getByLabelText("密钥文件（.p8）").tagName).toBe("TEXTAREA");
    // One line under each field: where to find it.
    const hintUnder = (label) => within(dialog).getByLabelText(label).closest(".ant-form-item").querySelector(".ant-form-item-extra").textContent;
    expect(hintUnder("密钥编号（Key ID）")).toBe("苹果开发者后台 → Keys 里这把密钥的 Key ID，10 位字母和数字");
    expect(hintUnder("密钥文件（.p8）")).toBe("创建密钥时下载的 .p8 文件，只能下载一次");
    type("密钥编号（Key ID）", ` ${KEY_ID} `);
    type("密钥文件（.p8）", P8);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····0001 · 操作号 /)).toBeTruthy();

    const [sent] = server.to("POST", "/api/admin/commands/secret.set");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { slot: "p1", value: JSON.stringify({ keyId: KEY_ID, p8: P8 }) }, reasonCategory: "other" });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body).toEqual({ code: "123456", proof: { command: "secret.set", operationId: sent.body.operationId, input: { slot: "p1" }, reasonCategory: "other" } });
    for (const secret of [P8_BODY, KEY_ID]) {
      expect([secret, server.calls.filter((c) => JSON.stringify(c.body ?? null).includes(secret)).length]).toEqual([secret, 1]);
      expect([secret, setItem.mock.calls.flat().join("\n").includes(secret)]).toEqual([secret, false]);
      expect([secret, onPage().includes(secret)]).toEqual([secret, false]);
    }
    expect(storageText()).toBe("");
  });

  it("the .p8 chosen as a file is read here and sent the same way; nothing of the file stays in the chooser or the page afterwards", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const server = servicesServer({ "POST /api/admin/commands/secret.set": ({ body }) => pushReceipt(body) }, { secrets: [{ ...PUSH, source: "none", last4: null, apple: [] }] });
    renderApp(server, "/services");
    // With no key yet the row's button reads 填写, and the rotation line is still true of it.
    const push = await rowOf("p1");
    expect(screen.getByText(ROTATION)).toBeTruthy();
    fireEvent.click(within(push).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("填写密钥：手机推送（iOS 通知）")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "选择 .p8 文件" })).toBeTruthy();
    const chooser = within(dialog).getByTestId("p8-file");
    expect(chooser.getAttribute("accept")).toBe(".p8");
    fireEvent.change(chooser, { target: { files: [new File([P8], "AuthKey_NEWKEY0001.p8", { type: "application/octet-stream" })] } });
    await waitFor(() => expect(within(dialog).getByLabelText("密钥文件（.p8）").value).toBe(P8));
    type("密钥编号（Key ID）", KEY_ID);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····0001 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.set");
    expect(sent.body.input).toEqual({ slot: "p1", value: JSON.stringify({ keyId: KEY_ID, p8: P8 }) });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof.input).toEqual({ slot: "p1" });
    expect(setItem.mock.calls.flat().join("\n")).not.toContain(P8_BODY);
    expect(storageText()).toBe("");
    expect(onPage()).not.toContain(P8_BODY);
    expect(onPage()).not.toContain(KEY_ID);
  });

  it("an empty key id or file is stopped before anything is sent; anything typed goes to the service, whose refusal names the one that is wrong — and both inputs are emptied", async () => {
    let n = 0;
    const server = servicesServer(
      {
        "POST /api/admin/commands/secret.set": ({ body }) =>
          ++n === 1 ? { status: 400, json: { error: "push_pair_refused", wrong: "p8", message: "密钥文件不对：应为从苹果后台下载的 .p8 文件的全部内容。没有保存。" } } : pushReceipt(body),
      },
      { secrets: [PUSH] },
    );
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("p1")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText("密钥编号应为 10 位大写字母或数字，在苹果后台这把密钥的详情里")).toBeTruthy();
    expect(within(dialog).getByText("请粘贴 .p8 文件的全部内容，或选择这个文件")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    expect(server.to("POST", "/api/admin/commands/secret.set")).toHaveLength(0);

    // Not checked here: a key in another encoding (`BEGIN EC PRIVATE KEY`) is the service's to judge, as is anything else typed.
    const EC_P8 = `-----BEGIN EC PRIVATE KEY-----\n${P8_BODY}\n-----END EC PRIVATE KEY-----\n`;
    type("密钥编号（Key ID）", KEY_ID);
    type("密钥文件（.p8）", EC_P8);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText("密钥文件不对：应为从苹果后台下载的 .p8 文件的全部内容。没有保存。")).toBeTruthy();
    const [refused] = server.to("POST", "/api/admin/commands/secret.set");
    expect(["the pair as typed, sent", refused.body.input.value === JSON.stringify({ keyId: KEY_ID, p8: EC_P8 })]).toEqual(["the pair as typed, sent", true]);
    // A definite refusal: neither is kept in the form.
    expect([within(dialog).getByLabelText("密钥编号（Key ID）").value, within(dialog).getByLabelText("密钥文件（.p8）").value]).toEqual(["", ""]);
    expect(onPage().includes(P8_BODY)).toBe(false);

    type("密钥编号（Key ID）", KEY_ID);
    type("密钥文件（.p8）", P8);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已换上新密钥 ····0001 · 操作号 /)).toBeTruthy();
    expect(storageText()).toBe("");
  });

  it("a .p8 chosen empties the field while it is read; only the latest choice or paste fills it; a read that fails leaves it empty", async () => {
    renderApp(servicesServer({}, { secrets: [PUSH] }), "/services");
    fireEvent.click(within(await rowOf("p1")).getByRole("button", { name: "更换" }));
    const dialog = await screen.findByRole("dialog");
    const box = () => within(dialog).getByLabelText("密钥文件（.p8）");
    const chooser = within(dialog).getByTestId("p8-file");
    /** A file whose read the test ends itself (`resolve` its text, or `reject`). */
    const slowFile = (name) => {
      const f = new File(["unused"], name);
      let resolve, reject;
      f.text = () => new Promise((res, rej) => ((resolve = res), (reject = rej)));
      return { f, end: (text) => act(async () => resolve(text)), fail: () => act(async () => reject(new Error("unreadable"))) };
    };
    const OTHER = P8.replace("SYNTHETIC", "OTHERFILE");

    type("密钥文件（.p8）", P8);
    const first = slowFile("AuthKey_FIRST.p8");
    fireEvent.change(chooser, { target: { files: [first.f] } });
    // The read has started: the earlier key is gone at once.
    expect(box().value).toBe("");
    const second = slowFile("AuthKey_SECOND.p8");
    fireEvent.change(chooser, { target: { files: [second.f] } });
    await second.end(OTHER);
    expect(box().value === OTHER).toBe(true);
    // The first read ends late: it is not the latest choice, so it fills nothing.
    await first.end(P8);
    expect(box().value === OTHER).toBe(true);

    // A read that fails leaves the field empty.
    const broken = slowFile("AuthKey_BROKEN.p8");
    fireEvent.change(chooser, { target: { files: [broken.f] } });
    await broken.fail();
    expect(box().value).toBe("");

    // A paste after a choice wins over that choice's read.
    const third = slowFile("AuthKey_THIRD.p8");
    fireEvent.change(chooser, { target: { files: [third.f] } });
    type("密钥文件（.p8）", P8);
    await third.end(OTHER);
    expect(box().value === P8).toBe(true);
  });

  it("while the push row is on the page its row is read again every 15 s, so a push delivered later shows with no reload; a page without a push row reads once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const quiet = { ...PUSH, apple: [{ env: "production", answer: "none", at: null }] };
      const delivered = { ...PUSH, apple: [{ env: "production", answer: "delivered", at: new Date(Date.now() - 5_000).toISOString() }] };
      let n = 0;
      const server = servicesServer({ "GET /api/admin/secrets": () => ({ json: { secrets: [++n === 1 ? quiet : delivered] } }) });
      const { unmount } = renderApp(server, "/services");
      const said = async () => [...(await rowOf("p1")).querySelectorAll("[data-apple] > div")].map((d) => d.textContent);
      expect(await said()).toEqual(["正式环境：还没有发过"]);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      await waitFor(async () => expect(await said()).toEqual(["正式环境：最近一次送达成功 · 刚刚"]));
      expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2);
      unmount();

      const plain = servicesServer({}, { secrets: [row("c1", "chat_models", 1, "variable")] });
      renderApp(plain, "/services");
      await rowOf("c1");
      await act(async () => vi.advanceTimersByTimeAsync(45_000));
      expect(plain.to("GET", "/api/admin/secrets")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("清除", () => {
  it("names the one use and what happens to it, asks for the proof, sends secret.clear for that slot, and says what answers now", async () => {
    const server = servicesServer(
      { "POST /api/admin/commands/secret.clear": ({ body }) => receipt(body, "secret.clear", { slot: body.input.slot, wasSet: true, source: "variable", last4: null, updatedAt: null }) },
      { secrets: AFTER_IMAGE_SET },
    );
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("u-image")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("清除密钥：画图")).toBeTruthy();
    expect(within(dialog).getByText("清除后，画图 改用部署变量里的密钥（如果有），立即生效。")).toBeTruthy();
    expect(within(dialog).getByText("为了安全，请再确认一次是你：")).toBeTruthy();
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在改用部署变量里的密钥 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/secret.clear");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { slot: "u-image" }, reasonCategory: "other" });
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body.proof).toEqual({ command: "secret.clear", ...sent.body });
    await waitFor(() => expect(server.to("GET", "/api/admin/secrets")).toHaveLength(2));
  });

  it("a stored key that no longer opens can be cleared too; with no variable behind it, the receipt says no key answers now", async () => {
    const server = servicesServer(
      { "POST /api/admin/commands/secret.clear": ({ body }) => receipt(body, "secret.clear", { slot: body.input.slot, wasSet: true, source: "none", last4: null, updatedAt: null }) },
      { secrets: [row("t2", "image_edit", 1, "unreadable", [], { updatedAt: "2026-12-07T02:03:00.000Z" })] },
    );
    renderApp(server, "/services");
    fireEvent.click(within(await rowOf("t2")).getByRole("button", { name: "清除" }));
    const dialog = await screen.findByRole("dialog");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "清除" }));
    expect(await screen.findByText(/^已清除，现在没有可用的密钥 · 操作号 /)).toBeTruthy();
  });
});
