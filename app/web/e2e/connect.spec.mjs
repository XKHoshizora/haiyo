// External Agents (wiring 2026-12-08 §3 "For the owner", tasks W1 and X2): the connect card in a real browser against the REAL routes —
// the service runs with `EXTERNAL {"enabled": true}` (restored after), the code is claimed by the stub connector (app/connector-stub:
// its pairing and its socket client, no product), so the six digits the card shows are the service's own `pairingCheck` of that claim, and
// the test turn is offered to the stub's socket and answered by it. Nothing is answered here in the service's place.
import { test, expect } from "./support/fixtures.mjs";
import { goTo } from "./support/app.mjs";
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
  await restartService({ EXTERNAL: JSON.stringify({ enabled: true }) });
  const ann = await people.member("Ann");
  const page = ann.page;
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await page.getByRole("button", { name: "连接我自己的 Agent" }).click();
  const card = page.getByRole("region", { name: "连接我自己的 Agent" });
  // (1) Claude Code alone.
  await expect(card.locator(".member-rows strong")).toHaveText(["Claude Code"]);
  await card.getByRole("button", { name: "Claude Code" }).click();
  // (2) the one line, with this site and the service's own code; nothing raw beside it.
  const origin = new URL(page.url()).origin;
  const line = card.locator(".connect-command");
  await expect(line).toContainText(`--site ${origin}`);
  const code = /--code ([A-Z2-9]{8})\b/.exec(await line.innerText())?.[1];
  expect(code, "the line carries the code").toBeTruthy();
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
  const stub = new StubClient({ url: `${origin.replace(/^http/, "ws")}/api/connector/ws`, key: { connectionId: state.connectionId, generation: state.generation, privateKey: key.privateKey }, vendorMs: 200 });
  stubs.push(stub);
  await stub.start();
  await stub.until(() => stub.ready, 10_000, "the connector's socket ready");
  await card.getByLabel("名称", { exact: true }).fill("代码助手");
  await card.getByRole("button", { name: "下一步" }).click();
  await expect(card).toContainText("仅主人");
  await card.getByRole("button", { name: "下一步" }).click();
  await expect(card).toContainText("代码助手 由你自己的 Claude Code 回复");
  await card.getByRole("button", { name: "知道了" }).click();
  // The test turn: offered to the stub's socket, answered by it — and the card says so.
  await expect(card.getByRole("status").filter({ hasText: "连接好了，代码助手 可回复。" })).toBeVisible({ timeout: 30_000 });
  expect(stub.frames.filter((f) => f.type === "run.offer")).toHaveLength(1);
  // Once paired: the line that brings it back online, with no code (the pairing's is spent).
  await expect(card.locator(".connect-restart .connect-command")).toHaveText(`node app/connector/bin/haiyo-connect.mjs --site ${origin}`);
  await expect(card).not.toContainText("定时处理");
  // Left as it was found: the Agent deleted (断开 first, its connection revoked), so the service's next start — the switch off again —
  // finds nothing external alive and is the service every other spec runs against (src/agents/external/wire.ts).
  const mine = await (await page.request.get("/api/agents")).json();
  const made = (mine.agents ?? mine).find((a) => a.name === "代码助手");
  expect(made, "the connected Agent is listed").toBeTruthy();
  expect((await page.request.delete(`/api/agents/${made.id}`, { headers: { origin } })).status()).toBeLessThan(300);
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
