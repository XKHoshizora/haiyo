import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { backInput, historyLine, numberOf, setInput, typedTwice } from "../src/screens/SiteNumbers.jsx";
import { formatTime } from "../src/kit/format.js";
import { ALL_PERMISSIONS, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/**
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4): one row per number — today's value and where it comes from, a change waiting
 * for the next reset — and the last changes. 修改 (`siteNumber.set`) sends the value in micro-points with the entry as the page opened it,
 * typed twice past threefold, after showing today's → new and when; 撤回 / 恢复 (`siteNumber.clear`). Synthetic numbers only.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESETS_AT = "2026-12-16T15:00:00.000Z";
const TODAY = "2026-12-16";
const row = (name, kind, value, o = {}) => ({
  name,
  kind,
  available: true,
  on: true,
  value,
  deployed: value,
  source: "deployment",
  entry: null,
  next: null,
  min: kind === "daily" ? "50" : "0",
  max: kind === "daily" ? "2000" : "100",
  whole: kind === "daily",
  ...o,
});
const FREE = row("freeDaily", "daily", "200", {
  entry: { value: 300_000_000, from: "2026-12-17", earlier: null },
  next: { value: "300", from: "2026-12-17", at: RESETS_AT, source: "backOffice" },
});
const OTHERS = row("othersDaily", "daily", "150", { source: "backOffice", deployed: "300", entry: { value: 150_000_000 }, min: "10" });
const MEMORY = row("memoryDaily", "daily", "20", { min: "0", max: "200" });
const SEARCH = row("searchPrice", "price", "13", { on: false });
const PICTURE = row("picturePrice", "price", null, { available: false, deployed: null, max: "500" });
const HISTORY = [
  { at: "2026-12-16T05:00:00.000Z", name: "freeDaily", kind: "set", before: "200", after: "300", from: "2026-12-17", effectiveAt: RESETS_AT, operator: "所有者" },
  { at: "2026-12-15T05:00:00.000Z", name: "searchPrice", kind: "set", before: "13", after: "7", from: "2026-12-15", effectiveAt: null, operator: "所有者" },
];

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: {} } }),
});
function numbersServer(extra = {}, { numbers = [FREE, OTHERS, MEMORY, SEARCH, PICTURE], history = HISTORY, permissions = ALL_PERMISSIONS } = {}) {
  return fakeServer({
    ...signedInRoutes(permissions),
    ...stepUp(),
    "GET /api/admin/site-numbers": () => ({ json: { today: TODAY, resetsAt: RESETS_AT, timeZone: "UTC", pictureInputPoints: "1", searchesPerReply: 1, numbers, history } }),
    ...extra,
  });
}
const prove = () => {
  if (screen.queryByLabelText("登录邮箱")) type("登录邮箱", "owner@example.test");
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};
async function rowOf(name) {
  await waitFor(() => expect(document.querySelector(`tr[data-row-key="${name}"]`)).toBeTruthy());
  return document.querySelector(`tr[data-row-key="${name}"]`);
}
const cells = (r) => [...r.querySelectorAll("td")].map((td) => td.textContent);
const buttonsOf = (r) => within(r).queryAllByRole("button").map((b) => b.textContent);
const at = formatTime(RESETS_AT);

describe("每日额度: the list", () => {
  it("one row per number: what it is, today's value and its source, what happens next; 撤回 for a change still waiting, 恢复 for one in effect; the last changes", async () => {
    const server = numbersServer();
    renderApp(server, "/site-numbers");
    // (The first screen of the file loads the app: given more than the default second on a busy machine.)
    expect(await screen.findByRole("heading", { name: "每日额度" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "每日额度" })).toBeTruthy();
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["项目", "现在", "什么时候生效", ""]);
    const free = await rowOf("freeDaily");
    expect(cells(free).slice(1, 3)).toEqual(["200 点 部署配置", `${at} 起改为 300 点`]);
    expect(buttonsOf(free)).toEqual(["修改", "撤回"]);
    const others = await rowOf("othersDaily");
    expect(cells(others).slice(1, 3)).toEqual(["150 点 后台改过部署配置是 300 点", "改了从下次恢复时起"]);
    expect(buttonsOf(others)).toEqual(["修改", "恢复"]);
    expect(buttonsOf(await rowOf("memoryDaily"))).toEqual(["修改"]);
    const search = await rowOf("searchPrice");
    expect(cells(search)[0]).toContain("联网搜索现在没有开启。");
    // How many searches a reply may make: the price never changes it.
    expect(cells(search)[0]).toContain("一条回复最多搜 1 次，不随价格变，每次都按这个价格扣点。");
    expect(cells(search).slice(1, 3)).toEqual(["13 点 部署配置", "改了从下一条回复起"]);
    const picture = await rowOf("picturePrice");
    expect(cells(picture)[0]).toContain("画图还没有在部署配置里定价，不能在这里改。");
    expect(cells(picture)[1]).toBe("没有开启");
    expect(cells(picture)[0]).not.toContain("参考图");
    expect(buttonsOf(picture)).toEqual([]);
    expect([...screen.getByTestId("history").querySelectorAll("li")].map((li) => li.firstChild.textContent)).toEqual([
      `每人每天的免费点数：200 点 → 300 点（${at} 起）`,
      "联网搜索一次：13 点 → 7 点（从下一条回复起）",
    ]);
    expect(screen.getByTestId("history").textContent).toContain("所有者");
    // Whose midnight the reset is, that the last spend may pass the amount, and what a picture made from pictures adds.
    expect(screen.getByText(`每天按站点时区（UTC）的 0 点恢复，下一次是你这里的 ${at}。额度只看已经用掉的：还有剩余就放行，最后一次可能超出一点。`)).toBeTruthy();
  });

  it("at a phone's width: each number a card, its buttons at the bottom; 修改 opens its dialog", async () => {
    window.innerWidth = 375;
    renderApp(numbersServer({}, { numbers: [FREE, OTHERS, MEMORY, SEARCH, row("picturePrice", "price", "25", { max: "500" })] }), "/site-numbers");
    await waitFor(() => expect(document.querySelector('.ant-card[data-row-key="freeDaily"]')).toBeTruthy());
    expect(document.querySelector(".ant-table")).toBeNull();
    const card = (name) => document.querySelector(`.ant-card[data-row-key="${name}"]`);
    const footer = (name) => within(card(name).querySelector(".ant-card-actions")).getAllByRole("button").map((b) => b.textContent);
    expect(footer("freeDaily")).toEqual(["修改", "撤回"]);
    // A picture's price says what each picture sent adds — the deployment's, not changed here.
    expect(card("picturePrice").textContent).toContain("照着图片画时，每张参考图另加 1 点（部署配置）。");
    expect(screen.getByText(/^每天按站点时区（UTC）的 0 点恢复/)).toBeTruthy();
    fireEvent.click(within(card("memoryDaily")).getByRole("button", { name: "修改" }));
    expect(within(await screen.findByRole("dialog")).getByText("修改：记忆整理，站点每天出")).toBeTruthy();
  });

  it("a role without site.numbers is not offered 每日额度, and the list is never read", async () => {
    const server = numbersServer({}, { permissions: ALL_PERMISSIONS.filter((p) => p !== "site.numbers") });
    renderApp(server, "/site-numbers");
    expect(await screen.findByRole("menuitem", { name: "邀请码" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "每日额度" })).toBeNull();
    await waitFor(() => expect(window.location.pathname).toBe("/invites"));
    expect(server.to("GET", "/api/admin/site-numbers")).toHaveLength(0);
  });

  it("the rules the service holds to: the range, whole points for a daily amount, threefold typed twice, no change sends nothing", () => {
    expect([numberOf("50", FREE), numberOf(" 2000 ", FREE), numberOf("49", FREE), numberOf("2001", FREE), numberOf("300.5", FREE), numberOf("abc", FREE)]).toEqual([
      50_000_000n,
      2_000_000_000n,
      null,
      null,
      null,
      null,
    ]);
    expect([numberOf("7.25", SEARCH), numberOf("0", SEARCH), numberOf("100.000001", SEARCH), numberOf("1.1234567", SEARCH)]).toEqual([7_250_000n, 0n, null, null]);
    expect([typedTwice(200n, 600n), typedTwice(200n, 601n), typedTwice(13n, 0n), typedTwice(0n, 0n)]).toEqual([false, true, true, false]);
    // 300 waits for tomorrow: typing it again is no change; today's 200 is (it drops the change).
    expect(setInput(FREE, { value: "300" }, TODAY)).toBeNull();
    expect(setInput(FREE, { value: "200" }, TODAY)).toEqual({ name: "freeDaily", expected: FREE.entry, day: TODAY, value: 200_000_000 });
    expect(setInput(FREE, { value: "700" }, TODAY)).toBeNull();
    expect(setInput(FREE, { value: "700", again: "700" }, TODAY)).toEqual({ name: "freeDaily", expected: FREE.entry, day: TODAY, value: 700_000_000, again: 700_000_000 });
    expect(setInput(SEARCH, { value: "7" }, TODAY)).toEqual({ name: "searchPrice", expected: null, day: TODAY, value: 7_000_000 });
    // 撤回 and 恢复 are two intentions, each bound to the entry and the day; 恢复 past threefold typed again.
    expect(backInput(FREE, {}, TODAY)).toEqual({ name: "freeDaily", expected: FREE.entry, day: TODAY, action: "withdraw" });
    expect(backInput(OTHERS, {}, TODAY)).toEqual({ name: "othersDaily", expected: OTHERS.entry, day: TODAY, action: "restore" });
    const free = row("searchPrice", "price", "0", { source: "backOffice", deployed: "13", entry: { value: 0 } });
    expect([backInput(free, {}, TODAY), backInput(free, { again: "12" }, TODAY)]).toEqual([null, null]);
    expect(backInput(free, { again: "13" }, TODAY)).toEqual({ name: "searchPrice", expected: { value: 0 }, day: TODAY, action: "restore", again: 13_000_000 });
    expect(historyLine({ name: "searchPrice", kind: "restore", before: "7", after: "13", from: "2026-12-16", effectiveAt: null })).toBe("联网搜索一次：恢复为部署配置，7 点 → 13 点（从下一条回复起）");
    expect(historyLine({ name: "freeDaily", kind: "withdraw", before: "300", after: "200", from: "2026-12-16" })).toBe("每人每天的免费点数：撤回了还没生效的改动（300 点），仍是 200 点");
  });
});

describe("修改", () => {
  it("a daily amount: today's → new and from the next reset, typed again past threefold, sent in micro-points with the entry as opened; the list is read again", async () => {
    const server = numbersServer({ "POST /api/admin/commands/siteNumber.set": ({ body }) => receipt(body, "siteNumber.set", { name: "memoryDaily", kind: "set", before: "20", after: "100", from: "2026-12-17", at: RESETS_AT, entry: null }) });
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("memoryDaily")).getByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("现在 20 点")).toBeTruthy();
    expect(within(dialog).queryByText("原因")).toBeNull();
    type("新的数量（点）", "100");
    expect(within(dialog).getByTestId("change").textContent).toBe(`20 点 → 100 点${at} 起生效，今天谁的点数都不变。在那之前可以撤回。`);
    // Five times: the number is asked for again, and nothing is sent until it matches.
    expect(within(dialog).getByText("改动超过三倍，请把新的数字再输一遍。")).toBeTruthy();
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(dialog.querySelector(".ant-form-item-explain-error")?.textContent).toBe("改动超过三倍，请把新的数字再输一遍。"));
    type("再输一遍新的数量", "10");
    expect(await within(dialog).findByText("两次输入的数字不一样")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(server.to("POST", "/api/admin/commands/siteNumber.set")).toHaveLength(0);
    type("再输一遍新的数量", "100");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(new RegExp(`^已保存，${at} 起生效 · 操作号 `))).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/siteNumber.set");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { name: "memoryDaily", expected: null, day: TODAY, value: 100_000_000, again: 100_000_000 }, reasonCategory: "other" });
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verify.body.proof).toEqual({ command: "siteNumber.set", ...sent.body });
    click("完成");
    await waitFor(() => expect(server.to("GET", "/api/admin/site-numbers").length).toBeGreaterThanOrEqual(2));
  });

  it("a price: from the next reply; out of range is stopped before anything is sent, in the service's words", async () => {
    const server = numbersServer({ "POST /api/admin/commands/siteNumber.set": ({ body }) => receipt(body, "siteNumber.set", { name: "searchPrice", kind: "set", before: "13", after: "7.5", from: "2026-12-16", at: null, entry: { value: 7_500_000 } }) });
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("searchPrice")).getByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog");
    type("新的数量（点）", "101");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect((await within(dialog).findAllByText("请填 0 到 100 之间的点数，最多 6 位小数")).length).toBeGreaterThan(0);
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    type("新的数量（点）", "7.5");
    expect(within(dialog).getByTestId("change").textContent).toBe("13 点 → 7.5 点从下一条回复起生效；已经开始的回复仍按开始时的价格。");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已保存，从下一条回复起生效 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteNumber.set")[0].body.input).toEqual({ name: "searchPrice", expected: null, day: TODAY, value: 7_500_000 });
  });

  it("someone changed it since: 别人刚改过，请重新打开, nothing shown as saved, and closing reads the list again", async () => {
    const server = numbersServer({ "POST /api/admin/commands/siteNumber.set": () => ({ status: 409, json: { error: "site_number_changed", message: "别人刚改过，请重新打开" } }) });
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("othersDaily")).getByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog");
    type("新的数量（点）", "200");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText("别人刚改过，请重新打开")).toBeTruthy();
    expect(screen.queryByText(/^已保存/)).toBeNull();
    click("取消");
    await waitFor(() => expect(server.to("GET", "/api/admin/site-numbers")).toHaveLength(2));
  });
});

describe("撤回 and 恢复", () => {
  it("撤回 a change still waiting: what stays; sent with the entry as opened", async () => {
    const server = numbersServer({ "POST /api/admin/commands/siteNumber.clear": ({ body }) => receipt(body, "siteNumber.clear", { name: "freeDaily", kind: "withdraw", before: "300", after: "200", from: "2026-12-16", at: null, entry: null }) });
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("freeDaily")).getByRole("button", { name: "撤回" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("撤回：每人每天的免费点数")).toBeTruthy();
    expect(within(dialog).getByTestId("change").textContent).toBe(`${at} 起的 300 点 不改了，仍是 200 点`);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "撤回" }));
    expect(await screen.findByText(/^已撤回 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteNumber.clear")[0].body.input).toEqual({ name: "freeDaily", expected: FREE.entry, day: TODAY, action: "withdraw" });
  });

  it("恢复 a daily amount in effect: the deployment's value from the next reset", async () => {
    const server = numbersServer({ "POST /api/admin/commands/siteNumber.clear": ({ body }) => receipt(body, "siteNumber.clear", { name: "othersDaily", kind: "restore", before: "150", after: "300", from: "2026-12-17", at: RESETS_AT, entry: {} }) });
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("othersDaily")).getByRole("button", { name: "恢复" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("恢复：别人每天最多能用多少")).toBeTruthy();
    expect(within(dialog).getByTestId("change").textContent).toBe(`恢复为部署配置：150 点 → 300 点${at} 起生效，今天谁的点数都不变。在那之前可以撤回。`);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect(await screen.findByText(new RegExp(`^已恢复为部署配置，${at} 起生效 · 操作号 `))).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteNumber.clear")[0].body.input).toEqual({ name: "othersDaily", expected: { value: 150_000_000 }, day: TODAY, action: "restore" });
  });

  it("恢复 more than threefold (0 → 13 a search) asks for the number it restores again, as a change does", async () => {
    const zero = row("searchPrice", "price", "0", { source: "backOffice", deployed: "13", entry: { value: 0 } });
    const server = numbersServer(
      { "POST /api/admin/commands/siteNumber.clear": ({ body }) => receipt(body, "siteNumber.clear", { name: "searchPrice", kind: "restore", before: "0", after: "13", from: TODAY, at: null, entry: null }) },
      { numbers: [FREE, zero] },
    );
    renderApp(server, "/site-numbers");
    fireEvent.click(within(await rowOf("searchPrice")).getByRole("button", { name: "恢复" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("恢复：联网搜索一次")).toBeTruthy();
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(dialog.querySelector(".ant-form-item-explain-error")?.textContent).toBe("改动超过三倍，请把新的数字再输一遍。"));
    type("再输一遍恢复后的数量（点）", "12");
    expect(await within(dialog).findByText("恢复后是 13 点，请输入这个数")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteNumber.clear")).toHaveLength(0);
    type("再输一遍恢复后的数量（点）", "13");
    fireEvent.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect(await screen.findByText(/^已恢复为部署配置，从下一条回复起生效 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteNumber.clear")[0].body.input).toEqual({ name: "searchPrice", expected: { value: 0 }, day: TODAY, action: "restore", again: 13_000_000 });
  });
});
