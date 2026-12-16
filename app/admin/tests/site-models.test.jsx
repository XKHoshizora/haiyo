import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { changesOf, formValues, priceAllowed, priceOf, pricesFit, raisesPaid, replyCost } from "../src/screens/SiteModels.jsx";
import { siteSpendLine } from "../src/kit/copy.js";
import { ALL_PERMISSIONS, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/**
 * 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): one row per deployment model — name, 免费/付费, price
 * in and out per million tokens, 上架/下架, where its values come from; 编辑 (`siteModel.set`) sends only what changes with the entry as
 * the page opened it, showing each field old → new and one ordinary reply's cost before → after (and, under a raised paid price, that
 * people short of points owe the rest); 恢复 (`siteModel.clear`) says it is from now on. Synthetic models only.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const values = (label, tier, input, output, shelf = "on") => ({ label, tier, inputMicroPerToken: input, outputMicroPerToken: output, shelf });
/** What a model's largest hold is made of, as the list gives it (app/service/src/site-models.ts `holdShapeOf`): a 128k context, 16k out, tools. */
const HOLD = { inputTokens: 2 * 128_000 + 400, outputTokens: 16_384, calls: 2 };
const model = (id, now, deployed = now, entry = null, hold = HOLD) => ({ id, ...now, deployed, entry, hold });

const FAST = model("vendor/fast", values("Fast", "free", 1, 2));
const DEEP = model("vendor/deep", values("深度", "paid", 30, 6, "off"), values("Deep", "paid", 3, 6), { label: "深度", inputMicroPerToken: 30, shelf: "off" });

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: {} } }),
});
const SPENT = { today: "1.234567", days: [{ day: "2026-12-16", usd: "1.234567" }, { day: "2026-12-14", usd: "4" }], warnUsdPerDay: null };
function modelsServer(extra = {}, { models = [FAST, DEEP], permissions = ALL_PERMISSIONS, spent = SPENT } = {}) {
  return fakeServer({ ...signedInRoutes(permissions), ...stepUp(), "GET /api/admin/site-models": () => ({ json: { models, spent } }), ...extra });
}
const prove = () => {
  // (Asked only until a proof told the page the sign-in address.)
  if (screen.queryByLabelText("登录邮箱")) type("登录邮箱", "owner@example.test");
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};
async function rowOf(id) {
  await waitFor(() => expect(document.querySelector(`tr[data-row-key="${id}"]`)).toBeTruthy());
  return document.querySelector(`tr[data-row-key="${id}"]`);
}
const cells = (r) => [...r.querySelectorAll("td")].map((td) => td.textContent);
const buttonsOf = (r) => within(r).queryAllByRole("button").map((b) => b.textContent);

describe("站点模型: the list", () => {
  it("one row per model: name and id, 免费/付费, the price in and out per million tokens, 上架/下架, the source — 恢复 only where the back office changed something", async () => {
    const server = modelsServer();
    renderApp(server, "/site-models");
    expect(await screen.findByRole("heading", { name: "站点模型" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "站点模型" })).toBeTruthy();
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["模型", "免费/付费", "价格（每百万 token）", "上架/下架", "来源", ""]);
    const fast = await rowOf("vendor/fast");
    expect(cells(fast).slice(0, 5)).toEqual(["Fastvendor/fast", "免费", "输入 1 点 · 输出 2 点", "上架", "部署配置"]);
    expect(buttonsOf(fast)).toEqual(["编辑"]);
    const deep = await rowOf("vendor/deep");
    expect(cells(deep).slice(0, 5)).toEqual(["深度vendor/deep", "付费", "输入 30 点 · 输出 6 点", "下架", "后台改过名称、输入价格、上架/下架"]);
    expect(buttonsOf(deep)).toEqual(["编辑", "恢复"]);
    expect(server.to("GET", "/api/admin/site-models")).toHaveLength(1);
  });

  it("what the site spent on them: today and the last 7 days in dollars, and the amount a warning is logged at when the deployment set one", async () => {
    expect(siteSpendLine(SPENT)).toBe("本站今天在这些模型上花了 $1.23，最近 7 天 $5.23（按下面的价格折算，1 点是 $0.001；不含联网搜索和画图）。");
    expect(siteSpendLine({ today: "0.004", days: [{ day: "2026-12-16", usd: "0.004" }], warnUsdPerDay: null })).toContain("花了 不到 $0.01，最近 7 天 不到 $0.01");
    expect(siteSpendLine({ today: "0", days: [], warnUsdPerDay: null })).toContain("花了 $0.00，最近 7 天 $0.00（");
    // A figure with a count the service estimated (the vendor reported none) says so.
    const guessed = { today: "1.234567", todayEstimated: true, days: [{ day: "2026-12-16", usd: "1.234567", estimated: true }, { day: "2026-12-14", usd: "4", estimated: false }], warnUsdPerDay: null };
    expect(siteSpendLine(guessed)).toBe("本站今天在这些模型上花了约 $1.23，最近 7 天约 $5.23（按下面的价格折算，1 点是 $0.001；带“约”的有服务商没报用量、按字数估的调用；不含联网搜索和画图）。");
    expect(siteSpendLine({ ...guessed, todayEstimated: false, days: [{ day: "2026-12-16", usd: "1.234567", estimated: false }, { day: "2026-12-14", usd: "4", estimated: true }] })).toContain("花了 $1.23，最近 7 天约 $5.23（");
    renderApp(modelsServer({}, { spent: { ...SPENT, warnUsdPerDay: 20 } }), "/site-models");
    expect(await screen.findByText(/花了 \$1\.23，.*一天花到 \$20 的 80% 和 100% 时，服务日志里各提醒一次，不影响任何人使用。/)).toBeTruthy();
  });

  it("at a phone's width: each model a card — its lines, then 编辑 (and 恢复 where the back office changed it) at the bottom — and 编辑 opens its dialog", async () => {
    window.innerWidth = 390;
    renderApp(modelsServer(), "/site-models");
    await waitFor(() => expect(document.querySelector('.ant-card[data-row-key="vendor/deep"]')).toBeTruthy());
    expect(document.querySelector(".ant-table")).toBeNull();
    const card = (id) => document.querySelector(`.ant-card[data-row-key="${id}"]`);
    const lines = (c) => [...c.querySelectorAll(".ant-descriptions-item")].map((i) => `${i.querySelector(".ant-descriptions-item-label").textContent}：${i.querySelector(".ant-descriptions-item-content").textContent}`);
    expect(lines(card("vendor/fast"))).toEqual(["模型：Fastvendor/fast", "免费/付费：免费", "价格（每百万 token）：输入 1 点 · 输出 2 点", "上架/下架：上架", "来源：部署配置"]);
    const footer = (id) => within(card(id).querySelector(".ant-card-actions")).getAllByRole("button").map((b) => b.textContent);
    expect(footer("vendor/fast")).toEqual(["编辑"]);
    expect(footer("vendor/deep")).toEqual(["编辑", "恢复"]);
    fireEvent.click(within(card("vendor/deep")).getByRole("button", { name: "编辑" }));
    expect(within(await screen.findByRole("dialog")).getByText("编辑模型：深度")).toBeTruthy();
  });

  it("a role without site.models is not offered 站点模型, and the list is never read", async () => {
    const server = modelsServer({}, { permissions: ALL_PERMISSIONS.filter((p) => p !== "site.models") });
    renderApp(server, "/site-models");
    expect(await screen.findByRole("menuitem", { name: "邀请码" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "站点模型" })).toBeNull();
    await waitFor(() => expect(window.location.pathname).toBe("/invites"));
    expect(server.to("GET", "/api/admin/site-models")).toHaveLength(0);
  });

  it("the sums: one ordinary reply is 2000 tokens in and 500 out; only changed fields count; a raised price of a paid model, and only that, owes", () => {
    expect(replyCost(values("x", "free", 1, 2))).toBe("0.003");
    expect(replyCost(values("x", "paid", 3000, 15000))).toBe("13.5");
    expect(formValues({ label: "  A ", tier: "paid", inputMicroPerToken: " 4 ", outputMicroPerToken: "0", shelf: "on" })).toEqual(values("A", "paid", 4, 0));
    for (const bad of [{ label: " " }, { inputMicroPerToken: "1.5" }, { outputMicroPerToken: "-1" }, { tier: "gold" }, { label: "x".repeat(101) }]) {
      expect(formValues({ ...values("A", "free", "1", "2"), ...bad })).toBeNull();
    }
    expect(changesOf(values("A", "free", 1, 2), values("A", "free", 1, 2))).toEqual([]);
    expect(changesOf(values("A", "free", 1, 2), values("B", "free", 1, 3, "off")).map((c) => c.field)).toEqual(["label", "outputMicroPerToken", "shelf"]);
    expect(raisesPaid(values("A", "paid", 3, 6), values("A", "paid", 4, 6))).toBe(true);
    expect(raisesPaid(values("A", "paid", 3, 6), values("A", "paid", 2, 6))).toBe(false);
    expect(raisesPaid(values("A", "free", 3, 6), values("A", "free", 30, 60))).toBe(false);
  });

  it("a price is the service's: any whole number a JS number holds exactly — no digit count — and a changed one must fit the model's largest hold in a bigint", () => {
    expect([priceOf(" 0 "), priceOf("007"), priceOf("1000000000000000"), priceOf("9007199254740991")]).toEqual([0, 7, 1e15, Number.MAX_SAFE_INTEGER]);
    for (const bad of ["", " ", "1.5", "-1", "1e3", "9007199254740992", "１"]) expect([bad, priceOf(bad)]).toEqual([bad, null]);
    // 16 digits on a model that holds little: fits (no 15-digit rule).
    const small = { inputTokens: 2 * 8_192 + 400, outputTokens: 1_000, calls: 1 };
    expect(pricesFit(small, { inputMicroPerToken: 1, outputMicroPerToken: 1e15 })).toBe(true);
    // The review's case: 600 000 000 000 000 out on 16k output tokens passes a bigint whatever the input.
    expect(pricesFit(HOLD, { inputMicroPerToken: 0, outputMicroPerToken: 600_000_000_000_000 })).toBe(false);
    expect(pricesFit({ ...HOLD, calls: 1 }, { inputMicroPerToken: 0, outputMicroPerToken: 600_000_000_000_000 })).toBe(false);
    // At the edge: the largest output price that fits, and one more.
    const edge = (2n ** 63n - 1n) / (2n * BigInt(HOLD.outputTokens));
    expect([pricesFit(HOLD, { inputMicroPerToken: 0, outputMicroPerToken: Number(edge) }), pricesFit(HOLD, { inputMicroPerToken: 0, outputMicroPerToken: Number(edge) + 1 })]).toEqual([true, false]);
    // Only a CHANGED price is held to it: a label changed beside a price that does not fit is the deployment's, and allowed.
    const big = values("A", "paid", 1, 600_000_000_000_000);
    expect(priceAllowed(HOLD, big, { ...big, label: "B" })).toBe(true);
    expect(priceAllowed(HOLD, values("A", "paid", 1, 2), big)).toBe(false);
  });
});

describe("编辑", () => {
  it("a raised price of a paid model: old → new for each changed field, one ordinary reply before → after, the debt line; only the changed fields are sent, with the entry as opened; the list is read again", async () => {
    const server = modelsServer({ "POST /api/admin/commands/siteModel.set": ({ body }) => receipt(body, "siteModel.set", { id: body.input.id, changes: [] }) });
    renderApp(server, "/site-models");
    fireEvent.click(within(await rowOf("vendor/deep")).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("编辑模型：深度")).toBeTruthy();
    expect(within(dialog).getByText("还没有改动")).toBeTruthy();
    expect(within(dialog).getByText("下架后，新建 Agent 或更换模型时看不到它；已经在用它的 Agent 照常回复。")).toBeTruthy();
    expect(within(dialog).queryByText("原因")).toBeNull();

    type("输出价格（每百万 token 多少点）", "12");
    const changes = within(dialog).getByTestId("changes");
    expect([...changes.children].map((d) => d.textContent)).toEqual([
      "输出价格（每百万 token）：6 点 → 12 点",
      "一条普通回复（输入 2000 token、输出 500 token）：0.063 点 → 0.066 点",
      "余额不够的人会在回复后欠点数",
    ]);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已保存，从下一条回复起生效 · 操作号 /)).toBeTruthy();
    const [sent] = server.to("POST", "/api/admin/commands/siteModel.set");
    expect(sent.body).toEqual({
      operationId: expect.stringMatching(UUID),
      input: { id: "vendor/deep", expected: { label: "深度", inputMicroPerToken: 30, shelf: "off" }, fields: { outputMicroPerToken: 12 } },
      reasonCategory: "other",
    });
    // The proof is bound to that very request (a money command).
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verify.body.proof).toEqual({ command: "siteModel.set", ...sent.body });
    click("完成");
    await waitFor(() => expect(server.to("GET", "/api/admin/site-models").length).toBeGreaterThanOrEqual(2));
  });

  it("a free model, name and shelf: no debt line; a model with no entry sends expected null", async () => {
    const server = modelsServer({ "POST /api/admin/commands/siteModel.set": ({ body }) => receipt(body, "siteModel.set", { id: body.input.id, changes: [] }) });
    renderApp(server, "/site-models");
    fireEvent.click(within(await rowOf("vendor/fast")).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    type("名称", "快速");
    type("输入价格（每百万 token 多少点）", "5");
    fireEvent.click(within(dialog).getByRole("radio", { name: "下架" }));
    const changes = within(dialog).getByTestId("changes");
    expect([...changes.children].map((d) => d.textContent)).toEqual([
      "名称：Fast → 快速",
      "输入价格（每百万 token）：1 点 → 5 点",
      "上架/下架：上架 → 下架",
      "一条普通回复（输入 2000 token、输出 500 token）：0.003 点 → 0.011 点",
    ]);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已保存/)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteModel.set")[0].body.input).toEqual({
      id: "vendor/fast",
      expected: null,
      fields: { label: "快速", inputMicroPerToken: 5, shelf: "off" },
    });
  });

  it("a price too large for the model's largest hold is stopped before anything is sent, in the service's words; 16 digits that fit are sent; a name changed beside a price that does not fit is sent", async () => {
    const SMALL = { inputTokens: 2 * 8_192 + 400, outputTokens: 1_000, calls: 1 };
    const tiny = model("vendor/tiny", values("Tiny", "paid", 1, 2), undefined, null, SMALL);
    const huge = model("vendor/huge", values("Huge", "paid", 1, 600_000_000_000_000));
    const server = modelsServer({ "POST /api/admin/commands/siteModel.set": ({ body }) => receipt(body, "siteModel.set", { id: body.input.id, changes: [] }) }, { models: [FAST, tiny, huge] });
    renderApp(server, "/site-models");

    fireEvent.click(within(await rowOf("vendor/fast")).getByRole("button", { name: "编辑" }));
    let dialog = await screen.findByRole("dialog");
    type("输出价格（每百万 token 多少点）", "600000000000000");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText("价格太大了：按这个价格，这个模型一条回复最多要预留的点数超过了系统能记录的上限")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    expect(server.to("POST", "/api/admin/commands/siteModel.set")).toHaveLength(0);
    click("取消");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(within(await rowOf("vendor/tiny")).getByRole("button", { name: "编辑" }));
    dialog = await screen.findByRole("dialog");
    type("输出价格（每百万 token 多少点）", "1000000000000000");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已保存/)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteModel.set").at(-1).body.input).toEqual({ id: "vendor/tiny", expected: null, fields: { outputMicroPerToken: 1e15 } });
    click("完成");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(within(await rowOf("vendor/huge")).getByRole("button", { name: "编辑" }));
    dialog = await screen.findByRole("dialog");
    type("名称", "巨大");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/^已保存/)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteModel.set").at(-1).body.input).toEqual({ id: "vendor/huge", expected: null, fields: { label: "巨大" } });
  });

  it("someone changed it since: the dialog says 别人刚改过，请重新打开, nothing is shown as saved, and closing reads the list again", async () => {
    const server = modelsServer({
      "POST /api/admin/commands/siteModel.set": () => ({ status: 409, json: { error: "site_model_changed", message: "别人刚改过，请重新打开" } }),
    });
    renderApp(server, "/site-models");
    fireEvent.click(within(await rowOf("vendor/fast")).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog");
    type("输入价格（每百万 token 多少点）", "9");
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText("别人刚改过，请重新打开")).toBeTruthy();
    expect(screen.queryByText(/^已保存/)).toBeNull();
    click("取消");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(server.to("GET", "/api/admin/site-models")).toHaveLength(2));
  });
});

describe("恢复", () => {
  it("says it is from now on and what was charged stays; shows each field back to the deployment's; sends the entry as opened", async () => {
    const server = modelsServer({ "POST /api/admin/commands/siteModel.clear": ({ body }) => receipt(body, "siteModel.clear", { id: body.input.id, changes: [], hadEntry: true }) });
    renderApp(server, "/site-models");
    fireEvent.click(within(await rowOf("vendor/deep")).getByRole("button", { name: "恢复" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("恢复为部署配置：深度")).toBeTruthy();
    expect(within(dialog).getByText("从现在起恢复；已经扣的点数不变")).toBeTruthy();
    expect([...within(dialog).getByTestId("changes").children].map((d) => d.textContent)).toEqual([
      "名称：深度 → Deep",
      "输入价格（每百万 token）：30 点 → 3 点",
      "上架/下架：下架 → 上架",
      "一条普通回复（输入 2000 token、输出 500 token）：0.063 点 → 0.009 点",
    ]);
    prove();
    fireEvent.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect(await screen.findByText(/^已恢复为部署配置 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/siteModel.clear")[0].body).toEqual({
      operationId: expect.stringMatching(UUID),
      input: { id: "vendor/deep", expected: { label: "深度", inputMicroPerToken: 30, shelf: "off" } },
      reasonCategory: "other",
    });
  });
});
