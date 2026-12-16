// External Agents (wiring 2026-12-08 §3 "For the owner", tasks W1 and X2): the connect card in a real browser against the REAL routes —
// the service runs with `EXTERNAL {"enabled": true}` (restored after), the code is claimed by the stub connector (app/connector-stub:
// its pairing and its socket client, no product), so the six digits the card shows are the service's own `pairingCheck` of that claim, and
// the test turn is offered to the stub's socket and answered by it. Nothing is answered here in the service's place. Since 2026-12-07
// Claude Code on a subscription is 全部功能 (`full`): another member's @ in a group is a 留言 for the owner, and 让 代码助手 处理 has it answered.
import { test, expect } from "./support/fixtures.mjs";
import { agentMessagesWith, chatPane, goTo, openAgentDetail, openChat } from "./support/app.mjs";
import { createGroupApi, sendApi } from "./support/accounts.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { claim, fetchTransport, makeKey, status } from "../../connector-stub/pair.mjs";
import { StubClient } from "../../connector-stub/stub.mjs";

test.describe.configure({ mode: "serial" });

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service");
});

const stubs = [];
test.afterEach(() => {
  for (const c of stubs.splice(0)) c.stop();
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});

test("connect Claude Code: a code and the one line, the six digits and 确认, the profile, 知道了, the test turn — 可回复", async ({ people }) => {
  // (The site hands out the connector only with its distribution switch on too — review BLOCK 7; off, the next spec.)
  await restartService({ EXTERNAL: JSON.stringify({ enabled: true, download: true }) });
  const ann = await people.member("Ann");
  const page = ann.page;
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await page.getByRole("button", { name: "连接我自己的 Agent" }).click();
  const card = page.getByRole("region", { name: "连接我自己的 Agent" });
  // (1) the products the site has opened: Claude Code and, since 2026-12-11, Codex and DeepSeek Harness (its desktop plugin).
  await expect(card.locator(".member-rows strong")).toHaveText(["Claude Code", "Codex", "DeepSeek Harness"]);
  await card.getByRole("button", { name: "Claude Code" }).click();
  // (2) the one line, with this site — the code not in it (EXT-3: typed at the computer's prompt) but shown beside it.
  const origin = new URL(page.url()).origin;
  const line = card.locator(".connect-command");
  await expect(line).toHaveText(`node "$HOME/Downloads/haiyo-connect.mjs" --site ${origin} --pair`);
  // The program the line runs, handed out by this very site (the web build puts it there): the file itself, never the client's page.
  const program = await page.request.get(await card.getByRole("link", { name: "下载 haiyo-connect" }).getAttribute("href"));
  expect(program.status()).toBe(200);
  expect((await program.text()).split("\n")[0]).toBe("#!/usr/bin/env node");
  const code = /^[A-Z2-9]{8}$/.exec((await card.locator(".connect-code strong").innerText()).trim())?.[0];
  expect(code, "the card shows the code beside the line").toBeTruthy();
  // The computer's side: the stub connector claims the code for a machine it names.
  const post = fetchTransport(origin);
  const key = makeKey();
  const claimed = await claim(post, { code, key, machine: "测试的笔记本", os: "windows", products: ["claude_code"] });
  expect(claimed).toMatchObject({ ok: true, agrees: true });
  // (3) the machine's name and the SAME six digits (the service's check of that claim); 确认 sends them.
  await expect(card.locator(".connect-digits")).toHaveText(claimed.check);
  await expect(card.getByRole("status").filter({ hasText: `电脑上显示的是 ${claimed.check} 吗？把「测试的笔记本 · Windows」连接到你的账号？` })).toBeVisible();
  await card.getByRole("button", { name: "确认" }).click();
  // The connector learns it by its signed question, and connects: what the test turn is offered to.
  let state = { ok: false };
  await expect.poll(async () => (state = await status(post, code, key)).state, { timeout: 15_000 }).toBe("confirmed");
  const stub = new StubClient({ url: `${origin.replace(/^http/, "ws")}/api/connector/ws`, key: { connectionId: state.connectionId, generation: state.generation, privateKey: key.privateKey }, vendorMs: 200, version: "1.4.0" }); // (the command-line connector that proves its confinement: socket.ts CONNECTOR_PROOF_VERSION)
  stubs.push(stub);
  await stub.start();
  await stub.until(() => stub.ready, 10_000, "the connector's socket ready");
  await card.getByLabel("名称", { exact: true }).fill("代码助手");
  await card.getByRole("button", { name: "下一步" }).click();
  // 用什么付费 (§8.2, asked since the key is offered — 2026-12-07): by the Agent's name; the subscription is chosen here.
  await expect(card).toContainText("代码助手 用什么付费？");
  await expect(card).toContainText("我自己的 Anthropic API key");
  await card.getByRole("radio", { name: /我的订阅/ }).check();
  await card.getByRole("button", { name: "下一步" }).click();
  // 能回复谁: 全部功能 — and what that means on a subscription, by the Agent's name (§8.2).
  await expect(card).toContainText("全部功能");
  await expect(card).toContainText("别人找 代码助手（在群里 @代码助手，或单独给 代码助手 发消息），会先给你留言");
  await expect(card).not.toContainText("仅主人");
  await card.getByRole("button", { name: "下一步" }).click();
  await expect(card).toContainText("代码助手 由你自己的 Claude Code 回复");
  await card.getByRole("button", { name: "知道了" }).click();
  // The test turn: offered to the stub's socket, answered by it — and the card says so.
  await expect(card.getByRole("status").filter({ hasText: "连接好了，代码助手 可回复。" })).toBeVisible({ timeout: 30_000 });
  expect(stub.frames.filter((f) => f.type === "run.offer")).toHaveLength(1);
  // Once paired: the line that brings it back online, with no code (the pairing's is spent).
  await expect(card.locator(".connect-restart .connect-command")).toHaveText(`node "$HOME/Downloads/haiyo-connect.mjs" --site ${origin}`);
  await expect(card).not.toContainText("定时处理");
  // Left as it was found: the Agent deleted (断开 first, its connection revoked), so the service's next start — the switch off again —
  // finds nothing external alive and is the service every other spec runs against (src/agents/external/wire.ts).
  const mine = await (await page.request.get("/api/agents")).json();
  const made = (mine.agents ?? mine).find((a) => a.name === "代码助手");
  expect(made, "the connected Agent is listed").toBeTruthy();
  expect((await page.request.delete(`/api/agents/${made.id}`, { headers: { origin } })).status()).toBeLessThan(300);
});

test("the distribution switch off (the default): the card gives testers the line from Haiyo's code, offers nothing to download, and the site serves no connector", async ({ people }) => {
  await restartService({ EXTERNAL: JSON.stringify({ enabled: true }) });
  const ann = await people.member("Ann");
  const page = ann.page;
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await page.getByRole("button", { name: "连接我自己的 Agent" }).click();
  const card = page.getByRole("region", { name: "连接我自己的 Agent" });
  await card.getByRole("button", { name: "Claude Code" }).click();
  const origin = new URL(page.url()).origin;
  await expect(card.locator(".connect-command")).toHaveText(`node app/connector/bin/haiyo-connect.mjs --site ${origin} --pair`);
  await expect(card).toContainText("还没有公开下载");
  await expect(card.getByRole("link", { name: "下载 haiyo-connect" })).toHaveCount(0);
  expect((await page.request.get("/haiyo-connect.mjs")).status()).toBe(404);
});

test("全部功能 on a subscription: Bob @s it in a group — a 留言 for Ann, Bob told; Ann's 让 代码助手 处理 — the reply in the group", async ({ people }) => {
  await restartService({ EXTERNAL: JSON.stringify({ enabled: true }) });
  const [ann, bob, cy] = await people.friendsOf(["Ann", "Bob", "Cy"]);
  const page = ann.page;
  const origin = new URL(page.url()).origin;
  const asAnn = async (method, path, data) => {
    const res = await ann.request.fetch(path, { method, data, headers: { origin } });
    expect(res.status(), `${method} ${path}`).toBeLessThan(300);
    return res.status() === 204 ? null : res.json();
  };
  // Paired and made through the routes the card calls (the card's own steps are the test above): a code, the stub's claim, 确认, the Agent.
  const { code } = await asAnn("POST", "/api/external/pairings", {});
  const post = fetchTransport(origin);
  const key = makeKey();
  const claimed = await claim(post, { code, key, machine: "测试的笔记本", os: "windows", products: ["claude_code"] });
  expect(claimed).toMatchObject({ ok: true, agrees: true });
  const { connectionId } = await asAnn("POST", `/api/external/pairings/${code}/confirm`, { check: claimed.check });
  let state = { ok: false };
  await expect.poll(async () => (state = await status(post, code, key)).state, { timeout: 15_000 }).toBe("confirmed");
  const stub = new StubClient({ url: `${origin.replace(/^http/, "ws")}/api/connector/ws`, key: { connectionId: state.connectionId, generation: state.generation, privateKey: key.privateKey }, vendorMs: 200, version: "1.4.0" }); // (the command-line connector that proves its confinement: socket.ts CONNECTOR_PROOF_VERSION)
  stubs.push(stub);
  await stub.start();
  await stub.until(() => stub.ready, 10_000, "the connector's socket ready");
  const agent = await asAnn("POST", "/api/external/agents", { connectionId, product: "claude_code", billing: "subscription", namePart: "helper", name: "代码助手" });
  expect(agent.external).toMatchObject({ form: "full", billing: "subscription" });
  // Ann's group with Bob and Cy, the Agent added. Bob @s it: a 留言 — nothing offered to the computer — and Bob is told under his message.
  const g = await createGroupApi(ann, [bob, cy], "外接的群");
  await asAnn("POST", `/api/conversations/${g}/members`, { principalId: agent.id });
  await sendApi(bob, g, "@代码助手 帮我看看这段", [{ id: agent.id, start: 0, length: 5 }]);
  const bobChat = await openChat(bob.page, "外接的群");
  await expect(bobChat).toContainText(`代码助手 暂时不能自动回复，已告诉 ${ann.displayName}。`);
  expect(stub.frames.filter((f) => f.type === "run.offer")).toHaveLength(0);
  // Ann: the Agent's 留言 — Bob's, in the group, with 让 代码助手 处理 and 全部让 代码助手 处理 — and her 让 代码助手 处理.
  const detail = await openAgentDetail(page, "代码助手");
  await expect(detail).toContainText("全部功能");
  await expect(detail).toContainText("别人找 代码助手，会先给你留言，你同意后 代码助手 再回复。");
  await detail.getByRole("tab", { name: /^留言/ }).click();
  const waiting = detail.getByRole("region", { name: "留言" });
  await expect(waiting.getByRole("button", { name: "全部让 代码助手 处理" })).toBeVisible();
  const row = waiting.locator("li").filter({ hasText: bob.displayName });
  await expect(row).toContainText("「外接的群」");
  await expect(row).toContainText("@代码助手 帮我看看这段");
  await row.getByRole("button", { name: "让 代码助手 处理" }).click();
  await expect(waiting.getByRole("status")).toHaveText("已让 代码助手 处理 1 条。");
  // Offered to the computer once, answered — in the group, where Bob asked; Bob's line goes.
  await expect.poll(() => stub.frames.filter((f) => f.type === "run.offer").length, { timeout: 30_000 }).toBe(1);
  await expect(agentMessagesWith(bobChat, "E11 stub reply")).toHaveCount(1, { timeout: 30_000 });
  await expect(bobChat).not.toContainText("暂时不能自动回复");
  await openChat(page, "外接的群");
  await expect(agentMessagesWith(chatPane(page, "外接的群"), "E11 stub reply")).toHaveCount(1);
  // Left as it was found (as above): the Agent deleted, its connection revoked.
  expect((await page.request.delete(`/api/agents/${agent.id}`, { headers: { origin } })).status()).toBeLessThan(300);
});

test("the entry is not drawn while the site does not say external Agents are on", async ({ people }) => {
  await restartService({});
  const ann = await people.member("Ann");
  const page = ann.page;
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await expect(page.getByRole("region", { name: "创建 Agent" })).toBeVisible();
  await expect(page.getByRole("button", { name: "连接我自己的 Agent" })).toHaveCount(0);
});
