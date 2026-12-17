import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp } from "./render.jsx";

/**
 * 模型与功能 and 供应商 (docs/design/2026-12-16-admin-models-and-services.md, slice 1): what the owner sees and what each tap sends.
 * A change is sent at once. When the service asks for password and code, the same operation is sent again after confirmation.
 * A key is checked for another vendor's prefix before anything is sent. A model is tried before it can be offered.
 */

const KEY = "synthetic-vendor-key-0123456789";
const model = (id, over = {}) => ({ id, label: id, tier: "free", from: "deployment", connection: null, vendor: "api.example.test", audience: "all", vision: false, tools: true, thinks: false, contextTokens: 32000, replyMicro: "400000", tiers: ["free", "paid"], agents: 0, usable: true, deployed: true, ...over });
const PAGE = {
  version: "7",
  versions: [
    { id: "7", at: "2026-12-16T09:00:00.000Z", command: "site.publish" },
    { id: "6", at: "2026-12-15T09:00:00.000Z", command: "connection.save" },
    { id: "0", at: null, command: null },
  ],
  prices: { known: true, nextAt: new Date(Date.now() + 42 * 60_000).toISOString() },
  spent: { today: "1.25", todayEstimated: false, days: [{ day: "2026-12-16", usd: "1.25", estimated: false }, { day: "2026-12-15", usd: "2", estimated: false }], warnUsdPerDay: null },
  linked: false,
  models: [model("chat-small", { label: "小快模型", agents: 12 }), model("chat-eye", { label: "看图模型", vendor: "second.example.test", vision: true, tier: "paid", replyMicro: "3500000", audience: "no_new" })],
  jobs: { memory: { id: "chat-small", pinned: true }, look: { id: "chat-eye", pinned: true } },
  connections: [
    {
      id: "c0ffee00-0000-4000-8000-000000000001",
      vendor: "zhipu_zai",
      name: "Zhipu AI",
      host: "api.z.ai",
      moved: false,
      revision: 3,
      keyNeeded: false,
      keyLast4: "e05b",
      keySource: "table",
      models: [],
      offered: [],
      listing: [
        { name: "glm-5.3-flash", label: "GLM-5.3-Flash", vision: true, replyMicro: "500000", tiers: ["free", "paid"], offered: false },
        { name: "mystery-1", label: "mystery-1", vision: false, replyMicro: null, tiers: ["none"], offered: false },
      ],
    },
  ],
  routes: [{ token: "0123456789abcdef", host: "relay.example.test", protocol: "openai_chat", models: ["chat-small"], keyLast4: null, keySource: "variable" }],
  vendors: [
    { id: "openai", vendor: "openai", name: "OpenAI", sub: "OpenAI 开放平台", host: "api.openai.com" },
    { id: "anthropic", vendor: "anthropic", name: "Anthropic", sub: "克劳德", host: "api.anthropic.com" },
    { id: "minimax_global", vendor: "minimax", name: "MiniMax 国际", sub: null, host: "api.minimax.io" },
    { id: "minimax_cn", vendor: "minimax", name: "MiniMax 中国", sub: null, host: "api.minimax.cn" },
    { id: "zhipu_zai_intl", vendor: "zhipu_zai", name: "Zhipu AI 国际", sub: "智谱", host: "api.z.ai" },
    { id: "other", vendor: "other", name: "其他地址", sub: "中转或自己的机器", host: null },
  ],
};
const TRIAL = {
  id: "7a1a1a1a-0000-4000-8000-000000000002",
  vendor: "openai",
  name: "OpenAI",
  host: "api.openai.com",
  expiresAt: "2026-12-16T10:10:00.000Z",
  models: [
    { name: "gpt-big", label: "GPT Big", vision: true, replyMicro: "9000000", tiers: ["free", "paid"] },
    { name: "gpt-small", label: "GPT Small", vision: true, replyMicro: "300000", tiers: ["free", "paid"] },
    { name: "gpt-unknown", label: "gpt-unknown", vision: false, replyMicro: null, tiers: ["none"] },
  ],
};
function siteServer(extra = {}) {
  return fakeServer({ ...signedInRoutes(), "GET /api/admin/site": () => ({ json: PAGE }), ...extra });
}
const commands = (server, name) => server.to("POST", `/api/admin/commands/${name}`);

describe("模型与功能", () => {
  it("names the processor and price, warns about the shared connection and previews a replacement before saving", async () => {
    const [a, b] = PAGE.models;
    const m = { ...a, candidates: [{ id: b.id, company: "乙公司", sameConnection: true }] };
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, models: [m, b] } }),
      "POST /api/admin/commands/site.publish": ({ body }) => receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] }),
    });
    renderApp(server, "/models");
    const row = (await screen.findAllByText(a.label))[0].closest("tr");
    fireEvent.click(within(row).getByRole("button", { name: "设置" }));
    for (const label of ["备用模型", "换成另一个模型"]) {
      const menu = await screen.findByRole("combobox", { name: label });
      fireEvent.mouseDown(menu.closest(".ant-select"));
      const items = await screen.findAllByText(/看图模型.*乙公司.*3.5/);
      fireEvent.click(items.at(-1));
    }
    expect(screen.getByText("同一家：那家坏了会一起停")).toBeTruthy();
    expect(screen.getByText(/用着 小快模型 的 12 个 Agent 会改由 看图模型 回答，单价不会比现在高，差价由站点付。随时能换回来。/)).toBeTruthy();
    click("保存");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(1));
    expect(commands(server, "site.publish")[0].body.input).toEqual({ expected: "7", takeovers: [{ id: a.id, standIn: b.id, instead: b.id }] });
  });

  it("shows a refused key, the current answer and undo without saving anything on open", async () => {
    const [a, b] = PAGE.models;
    const m = { ...a, instead: b.id, replacedBy: b.label, rest: { since: "2026-12-18T05:02:00Z", reason: "provider_rejected", answering: b.label } };
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, models: [m, b] } }),
      "POST /api/admin/commands/site.publish": ({ body }) => receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] }),
    });
    renderApp(server, "/models");
    expect(await screen.findByText(/小快模型.*密钥.*正由 看图模型 回答/)).toBeTruthy();
    expect(screen.getByText("已由 看图模型 代替")).toBeTruthy();
    expect(commands(server, "site.publish")).toHaveLength(0);
    click("换回来");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(1));
    expect(commands(server, "site.publish")[0].body.input.takeovers).toEqual([{ id: a.id, instead: null }]);
  });

  it("lists every model with its vendor, 免费/付费, what one ordinary reply costs, its Agents and whom it is offered to; the jobs; 历史版本", async () => {
    const server = siteServer();
    renderApp(server, "/models");
    expect(await screen.findByRole("heading", { name: "模型与功能" }, { timeout: 5000 })).toBeTruthy();
    const small = screen.getAllByText("小快模型")[0].closest("tr");
    expect(within(small).getByText("免费")).toBeTruthy();
    expect(within(small).getByText("一条约 0.4 点")).toBeTruthy();
    expect(within(small).getByText("12 个 Agent")).toBeTruthy();
    const eye = screen.getAllByText("看图模型")[0].closest("tr");
    expect(within(eye).getByText("不给新的人选")).toBeTruthy();
    expect(within(eye).getByText("一条约 3.5 点")).toBeTruthy();
    expect(screen.getByText("记忆、整理长聊天").closest("tr").textContent).toContain("小快模型");
    expect(screen.getByRole("button", { name: "历史版本" })).toBeTruthy();
    // What the site spent on its models: today and the last 7 days.
    expect(screen.getByText(/本站今天在这些模型上花了 \$1\.25，最近 7 天 \$3\.25/)).toBeTruthy();
    // No price is typed anywhere on the page.
    expect(document.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);
  });

  it("a newly found price is a notice until the operator picks a paying tier", async () => {
    const local = model("local", { tier: "none", replyMicro: "0", officialReplyMicro: "700000" });
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, models: [local] } }),
      "POST /api/admin/commands/site.publish": ({ body }) => receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] }),
    });
    renderApp(server, "/models");
    const row = (await screen.findByText("官方价格查到了，去设置里选免费或付费")).closest("tr");
    expect(within(row).getByText("不花点数")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "设置" }));
    const paid = await screen.findByRole("radio", { name: "付费" });
    expect(screen.queryByRole("radio", { name: "不花点数" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存" }).disabled).toBe(true);
    fireEvent.click(paid);
    click("保存");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(1));
    expect(commands(server, "site.publish")[0].body.input.models).toEqual([{ id: "local", tier: "paid" }]);
  });

  it("设置 sends only what changed, at once (the window); when the service asks, password and code once, sent again under the same operation id", async () => {
    let sent = 0;
    const server = siteServer({
      "POST /api/admin/commands/site.publish": ({ body }) => (++sent === 1 ? { status: 403, json: { error: "proof_required", message: "验证码不对或已过期，请重新输入" } } : receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] })),
    });
    renderApp(server, "/models");
    await screen.findAllByText("小快模型", {}, { timeout: 5000 });
    fireEvent.click(within(screen.getAllByText("小快模型")[0].closest("tr")).getByRole("button", { name: "设置" }));
    fireEvent.click(await screen.findByRole("radio", { name: /不再给新的人选/ }));
    click("保存");
    expect(await screen.findByText("确认是你本人。接下来 6 小时内不再问。")).toBeTruthy();
    expect(screen.queryByText("确认是你本人")).toBeNull();
    fireEvent.change(screen.getByLabelText("登录邮箱"), { target: { value: "owner@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "owner-password-0001" } });
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    click("确认");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(2));
    const [first, second] = commands(server, "site.publish").map((c) => c.body);
    expect(first.input).toEqual({ expected: "7", models: [{ id: "chat-small", audience: "no_new" }] });
    expect(second).toEqual(first);
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body).toEqual({ code: "123456" });
    expect(server.to("GET", "/api/admin/session")).toHaveLength(2);
  });

  it("the session cannot be read again after the code: the page stays and the result is shown", async () => {
    let sent = 0;
    let reads = 0;
    const server = siteServer({
      "GET /api/admin/session": () => (++reads === 1 ? { json: { operatorId: "op-1", name: "站长", role: "owner", enrolmentOnly: false, proofUntil: null } } : { status: 503, json: {} }),
      "POST /api/admin/commands/site.publish": ({ body }) => (++sent === 1 ? { status: 403, json: { error: "proof_required", message: "x" } } : receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] })),
    });
    renderApp(server, "/models");
    await screen.findAllByText("小快模型", {}, { timeout: 5000 });
    fireEvent.click(within(screen.getAllByText("小快模型")[0].closest("tr")).getByRole("button", { name: "设置" }));
    fireEvent.click(await screen.findByRole("radio", { name: /不再给新的人选/ }));
    click("保存");
    fireEvent.change(await screen.findByLabelText("登录邮箱"), { target: { value: "owner@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "owner-password-0001" } });
    fireEvent.change(screen.getByLabelText("验证码"), { target: { value: "123456" } });
    click("确认");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(2));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.queryByText(/打不开后台/)).toBeNull();
    expect(screen.getByRole("heading", { name: "模型与功能" })).toBeTruthy();
  });

  it("explains a restricted offer in its row and blocks offering it again", async () => {
    const offer = { blocked: true, line: "这家服务商可能用聊天内容训练模型，不能给大家用。" };
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, linked: true, models: [model("kept", { offer }), model("private", { audience: "me", offer })] } }),
    });
    renderApp(server, "/models");
    const kept = (await screen.findByText("kept")).closest("tr");
    expect(kept.textContent).toContain("已经给大家用的模型可以继续用");
    expect(kept.textContent).toContain("训练模型");
    fireEvent.click(within(screen.getByText("private").closest("tr")).getByRole("button", { name: "设置" }));
    expect((await screen.findByRole("radio", { name: /^大家/ })).disabled).toBe(true);
    expect(screen.getByRole("radio", { name: /只给我/ }).disabled).toBe(false);
    expect(screen.getByText(offer.line)).toBeTruthy();
  });

  it.each([true, false])("keeps private trials available and only blocks giving a restricted model to everyone (%s)", async (blocked) => {
    const line = blocked ? "这家服务商只允许自己使用，不能给大家用。" : "没查到这家会不会用这些内容训练模型，给大家用之前请自己确认。";
    const trial = { ...TRIAL, models: TRIAL.models.map((m) => ({ ...m, offer: { blocked, line } })) };
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, linked: true } }),
      "POST /api/admin/site/trials": () => ({ json: { ok: true, trial } }),
      [`POST /api/admin/site/trials/${TRIAL.id}/models`]: () => ({ json: { ok: true, tried: { answered: true, tools: true, vision: true, latencyMs: 700 } } }),
    });
    renderApp(server, "/vendors");
    await screen.findByRole("heading", { name: "供应商" });
    click("添加供应商");
    fireEvent.click(await screen.findByRole("button", { name: /OpenAI/ }));
    fireEvent.change(screen.getByLabelText("密钥"), { target: { value: KEY } });
    click("连接");
    await screen.findByText("试过了，能用 · 会用工具 · 能看图");
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByRole("button", { name: "先只给我自己试" }).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "给大家用" }).disabled).toBe(blocked);
  });

  it("names the recipient when a private model is made available to everybody", async () => {
    const server = siteServer({
      "GET /api/admin/site": () => ({ json: { ...PAGE, linked: true, models: [...PAGE.models, model("private", { audience: "me" })] } }),
    });
    renderApp(server, "/models");
    const row = (await screen.findByText("private")).closest("tr");
    fireEvent.click(within(row).getByRole("button", { name: "设置" }));
    const all = await screen.findByRole("radio", { name: /^大家/ });
    const line = "大家用它聊天时，内容会发给 api.example.test。";
    expect(screen.queryByText(line)).toBeNull();
    fireEvent.click(all);
    expect(screen.getByText(line)).toBeTruthy();
  });

  it("换 a job's model: only a model that can do it; tried once (for looks: a picture described), then given the job with that trial", async () => {
    const server = siteServer({
      "POST /api/admin/site/trials": () => ({ json: { ok: true, trial: { ...TRIAL, id: "t-job", models: [{ name: "small-1", label: "小快模型", vision: false, replyMicro: "400000", tiers: ["free", "paid"] }] } } }),
      "POST /api/admin/site/trials/t-job/models": () => ({ json: { ok: true, tried: { answered: true, tools: true, vision: null, latencyMs: 800 } } }),
      "POST /api/admin/commands/site.publish": ({ body }) => receipt(body, "site.publish", { version: "8", changed: 1, recipients: [] }),
    });
    renderApp(server, "/models");
    await screen.findByText("记忆、整理长聊天");
    fireEvent.click(within(screen.getByText("记忆、整理长聊天").closest("tr")).getByRole("button", { name: "换" }));
    fireEvent.click(await screen.findByRole("radio", { name: /看图模型.*second\.example\.test/ }));
    click("试一次，然后换上");
    await waitFor(() => expect(commands(server, "site.publish")).toHaveLength(1));
    expect(server.to("POST", "/api/admin/site/trials")[0].body).toEqual({ siteModel: "chat-eye" });
    expect(commands(server, "site.publish")[0].body.input).toEqual({ expected: "7", jobs: { memory: "chat-eye" }, trialId: "t-job" });
  });
});

describe("模型与功能: versions", () => {
  it("历史版本: the one in use first, each earlier one with 恢复到这一版 (部署时的设置 last); restoring sends that version, against the live one", async () => {
    const server = siteServer({
      "POST /api/admin/commands/site.restore": ({ body }) => receipt(body, "site.restore", { version: "8", restored: "0", kept: ["chat-small"], recipients: [] }),
    });
    renderApp(server, "/models");
    await screen.findAllByText("小快模型", {}, { timeout: 5000 });
    click("历史版本");
    expect(await screen.findByText("现在用的")).toBeTruthy();
    expect(screen.getByText("部署时的设置")).toBeTruthy();
    expect(screen.getByText("接上供应商或加模型")).toBeTruthy();
    const restores = screen.getAllByRole("button", { name: "恢复到这一版" });
    expect(restores).toHaveLength(2);
    fireEvent.click(restores[1]);
    await waitFor(() => expect(commands(server, "site.restore")).toHaveLength(1));
    expect(commands(server, "site.restore")[0].body.input).toEqual({ expected: "7", version: "0" });
    expect(await screen.findByText(/小快模型 还有人在用，留着但不再给新的人选/)).toBeTruthy();
  });

  it("a job's model cannot be made the operator's alone, and a model only for the operator is no choice for a job", async () => {
    const server = fakeServer({
      ...signedInRoutes(),
      "GET /api/admin/site": () => ({ json: { ...PAGE, linked: true, models: [...PAGE.models, model("mine", { label: "我的试用模型", audience: "me" })] } }),
    });
    renderApp(server, "/models");
    await screen.findAllByText("小快模型", {}, { timeout: 5000 });
    fireEvent.click(within(screen.getAllByText("小快模型")[0].closest("tr")).getByRole("button", { name: "设置" }));
    expect((await screen.findByRole("radio", { name: /只给我自己试/ })).disabled).toBe(true);
    expect(screen.getByText("「记忆、整理长聊天」在用它，先在下面给它换一个模型")).toBeTruthy();
  });
});

describe("模型与功能: looks", () => {
  it("describing a look needs a model that sees: one that cannot is shown, and cannot be chosen", async () => {
    renderApp(siteServer(), "/models");
    await screen.findByText("描述 Agent 的样子");
    fireEvent.click(within(screen.getByText("描述 Agent 的样子").closest("tr")).getByRole("button", { name: "换" }));
    expect((await screen.findByRole("radio", { name: /小快模型/ })).disabled).toBe(true);
    expect(screen.getByText(/看不了图，做不了这件事/)).toBeTruthy();
  });
});

describe("添加模型 / 添加供应商", () => {
  it("another vendor's key is caught before anything is sent; the right key is tried at once, its models listed with their price, the cheapest tried and ticked; 给大家用 saves exactly what was tried", async () => {
    const server = siteServer({
      "POST /api/admin/site/trials": () => ({ json: { ok: true, trial: TRIAL } }),
      [`POST /api/admin/site/trials/${TRIAL.id}/models`]: () => ({ json: { ok: true, tried: { answered: true, tools: true, vision: true, latencyMs: 700 } } }),
      "POST /api/admin/commands/connection.save": ({ body }) => receipt(body, "connection.save", { connection: "c1", models: ["api.openai.com/gpt-small"], version: "8", recipients: ["OpenAI（api.openai.com）"] }),
    });
    renderApp(server, "/vendors");
    await screen.findByRole("heading", { name: "供应商" });
    click("添加供应商");
    fireEvent.click(await screen.findByRole("button", { name: /OpenAI/ }));
    expect(screen.getByText("api.openai.com")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("密钥"), { target: { value: "sk-ant-api03-synthetic-0000" } });
    expect(await screen.findByText("这是 Anthropic 的密钥，没有发出去。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "连接" }).disabled).toBe(true);
    expect(server.to("POST", "/api/admin/site/trials")).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("密钥"), { target: { value: KEY } });
    click("连接");
    expect(await screen.findByText("拿到模型列表，3 个")).toBeTruthy();
    expect(server.to("POST", "/api/admin/site/trials")[0].body).toEqual({ vendor: "openai", key: KEY });
    // The cheapest priced model ticked and tried at once; one without a price needs the operator to choose it.
    expect(screen.getByRole("checkbox", { name: "GPT Small" }).checked).toBe(true);
    expect(screen.getByRole("checkbox", { name: "gpt-unknown" }).disabled).toBe(false);
    expect(screen.getByText(/查不到这个模型的官方价格，只能选「不花点数」/)).toBeTruthy();
    expect(await screen.findByText("试过了，能用 · 会用工具 · 能看图")).toBeTruthy();
    expect(server.to("POST", `/api/admin/site/trials/${TRIAL.id}/models`)[0].body).toEqual({ model: "gpt-small" });
    fireEvent.click(screen.getByRole("checkbox", { name: "gpt-unknown" }));
    const choice = within(document.querySelector('[data-tier="gpt-unknown"]'));
    expect(choice.getAllByRole("radio")).toHaveLength(1);
    expect(choice.getByRole("radio", { name: "不花点数" }).checked).toBe(true);
    expect(choice.getByText("这家不收费、或者是你自己的机器时选。大家用它不扣点数；要是其实收费，钱由本站出。")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "给大家用" }).disabled).toBe(false));
    // Not linked: 先只给我自己试 is not offered yet, and says why.
    expect(screen.getByRole("button", { name: "先只给我自己试" }).disabled).toBe(true);
    expect(screen.getByText("大家用它聊天时，内容会发给 OpenAI。")).toBeTruthy();
    click("给大家用");
    await waitFor(() => expect(commands(server, "connection.save")).toHaveLength(1));
    expect(commands(server, "connection.save")[0].body.input).toEqual({ trialId: TRIAL.id, expected: "7", models: [{ model: "gpt-small", tier: "free", audience: "all" }, { model: "gpt-unknown", tier: "none", audience: "all" }] });
    // The key went once, to the trial; nowhere else, and into no storage of the browser.
    expect(JSON.stringify(commands(server, "connection.save"))).not.toContain(KEY);
    expect(JSON.stringify({ ...window.sessionStorage, ...window.localStorage })).not.toContain(KEY);
  });
});

describe("供应商", () => {
  it("connections and the deployment's routes; 搬进后台 sends its token; 打开 → 换一把: the new key tried with one of its models, then written", async () => {
    const server = siteServer({
      "POST /api/admin/commands/connection.moveIn": ({ body }) => receipt(body, "connection.moveIn", { connection: "c2", models: ["chat-small"], version: "8" }),
      "POST /api/admin/site/trials": () => ({ json: { ok: true, trial: { ...TRIAL, id: "t-key", models: [] } } }),
      "POST /api/admin/commands/connection.key": ({ body }) => receipt(body, "connection.key", { connection: PAGE.connections[0].id, last4: "9999", slots: 1 }),
    });
    renderApp(server, "/vendors");
    await screen.findByText("Zhipu AI");
    const route = screen.getAllByText("relay.example.test")[0].closest("tr");
    expect(within(route).getByText("来自部署配置")).toBeTruthy();
    expect(within(route).getByText("在部署配置里")).toBeTruthy();
    fireEvent.click(within(route).getByRole("button", { name: "搬进后台" }));
    await waitFor(() => expect(commands(server, "connection.moveIn")).toHaveLength(1));
    expect(commands(server, "connection.moveIn")[0].body.input).toEqual({ route: "0123456789abcdef", expected: "7" });
    fireEvent.click(within(screen.getByText("Zhipu AI").closest("tr")).getByRole("button", { name: "打开" }));
    expect((await screen.findAllByText("····e05b")).length).toBe(2);
    click("换一把");
    fireEvent.change(screen.getByLabelText("新密钥"), { target: { value: KEY } });
    click("换上");
    await waitFor(() => expect(commands(server, "connection.key")).toHaveLength(1));
    expect(server.to("POST", "/api/admin/site/trials")[0].body).toEqual({ connection: PAGE.connections[0].id, key: KEY });
    expect(commands(server, "connection.key")[0].body.input).toEqual({ connection: PAGE.connections[0].id, trialId: "t-key", expected: 3 });
  });

  it("a vendor with regions is one tile per region, each with its own address; a connected host's tile opens that connection; a key is checked against the tile's vendor", async () => {
    const server = siteServer();
    renderApp(server, "/vendors");
    await screen.findByText("Zhipu AI");
    click("添加供应商");
    expect(await screen.findByRole("button", { name: /MiniMax 国际/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /MiniMax 中国/ })).toBeTruthy();
    // (api.z.ai is connected: its tile says so, and opens the connection — never a second one.)
    fireEvent.click(screen.getByRole("button", { name: /Zhipu AI 国际.*已经接上，直接挑模型/ }));
    expect((await screen.findAllByText("····e05b")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "换一把" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    click("添加供应商");
    fireEvent.click(await screen.findByRole("button", { name: /MiniMax 中国/ }));
    expect(screen.getByText("api.minimax.cn")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("密钥"), { target: { value: "sk-ant-api03-synthetic-0000" } });
    expect(await screen.findByText("这是 Anthropic 的密钥，没有发出去。")).toBeTruthy();
  });

  it("a route moved in from the deployment stays usable: its tile and 已经接上的 open it, its vendor's list is read with its key, and another of its models can be offered", async () => {
    const moved = { ...PAGE.connections[0], moved: true, name: "api.z.ai", listing: [], models: ["chat-small"], offered: ["glm-4.7-flash"] };
    const server = fakeServer({
      ...signedInRoutes(),
      "GET /api/admin/site": () => ({ json: { ...PAGE, connections: [moved] } }),
      "POST /api/admin/site/trials": () => ({
        json: {
          ok: true,
          trial: { ...TRIAL, id: "t-moved", models: [{ name: "glm-4.7-flash", label: "GLM-4.7-Flash", vision: false, replyMicro: "300000", tiers: ["free", "paid"] }, { name: "glm-5.3-flash", label: "GLM-5.3-Flash", vision: true, replyMicro: "500000", tiers: ["free", "paid"] }] },
        },
      }),
    });
    renderApp(server, "/models");
    await screen.findAllByText("小快模型", {}, { timeout: 5000 });
    click("添加模型");
    expect(await screen.findByText("已经接上的，直接挑模型")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^api\.z\.ai/ }));
    // Its list read with the key it has: the model it has on the list marked, the other offered.
    expect(await screen.findByText("GLM-5.3-Flash")).toBeTruthy();
    expect(server.to("POST", "/api/admin/site/trials")[0].body).toEqual({ connection: moved.id });
    expect(within(screen.getByText("GLM-4.7-Flash").closest(".ant-card")).getByText("在列表里")).toBeTruthy();
    fireEvent.click(within(screen.getByText("GLM-5.3-Flash").closest(".ant-card")).getByRole("button", { name: "加上" }));
    expect(await screen.findByRole("checkbox", { name: "GLM-5.3-Flash" })).toBeTruthy();
  });

  it("a connection whose address its key was not entered for asks for the key again", async () => {
    const server = fakeServer({ ...signedInRoutes(), "GET /api/admin/site": () => ({ json: { ...PAGE, connections: [{ ...PAGE.connections[0], keyNeeded: true }] } }) });
    renderApp(server, "/vendors");
    await screen.findByText("Zhipu AI");
    expect(screen.getByText("地址变了，请重新填写")).toBeTruthy();
    fireEvent.click(within(screen.getByText("Zhipu AI").closest("tr")).getByRole("button", { name: "打开" }));
    expect(await screen.findByText("这家的地址变了，原来的密钥不会发到新地址。请重新填写密钥。")).toBeTruthy();
    expect(screen.getByLabelText("新密钥")).toBeTruthy();
  });

  it("on a phone's width every row is a card, its buttons in reach", async () => {
    window.innerWidth = 375;
    renderApp(siteServer(), "/vendors");
    expect(await screen.findByText("Zhipu AI")).toBeTruthy();
    expect(screen.getByTestId("cards")).toBeTruthy();
    expect(screen.getByRole("button", { name: "搬进后台" })).toBeTruthy();
  });
});
