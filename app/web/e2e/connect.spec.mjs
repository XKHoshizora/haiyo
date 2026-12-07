// External Agents (wiring 2026-12-08 §3 "For the owner", task W1): the connect card in a real browser against the real service.
//
// ⚠ NOT YET AGAINST THE REAL ROUTES. The pairing, creation and test-turn routes (task P1) and `/api/models` `external` (task X2) are built in
// other lanes; until they land, the card's requests are answered here (`page.route`) in the shapes of the service's
// agents/external/contracts.ts (`OwnerPairingMade`, `OwnerPairingView`, `ownerConfirm`, `externalAgentCreate`, `TestTurn`). AT INTEGRATION
// this spec is re-pointed: drop `answerConnectRoutes`, run the service with `EXTERNAL {"enabled": true}`, and drive the claim from the stub
// connector (app/connector-stub, which gains pairing in P1) — the six digits then come from `pairingCheck`, not from a constant here.
import { test, expect } from "./support/fixtures.mjs";
import { goTo } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service");
});

const CODE = "ABCD2345";
const CHECK = "048213";
const CONN = "00000000-0000-4000-8000-00000000cc01";
const AGENT = "00000000-0000-4000-8000-00000000ab01";
const RUN = "00000000-0000-4000-8000-00000000ae01";
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** The site's models as the service answers them, with `external` as given (`undefined`: not said). */
async function answerModels(page, external) {
  await page.route("**/api/models", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await json(route, external === undefined ? body : { ...body, external });
  });
}

/**
 * The connect routes, answered in the contracts' shapes (until P1 — see the header). The code is claimed on the second read; 确认 binds only
 * with the claimed digits (else 404, as the service refuses alike); the test turn waits once, then is answered. `sent`: what the card sent.
 */
async function answerConnectRoutes(page) {
  const sent = { confirm: [], create: [], test: 0 };
  let reads = 0;
  let confirmed = false;
  let testReads = 0;
  await page.route("**/api/external/pairings", (route) => json(route, { code: CODE, expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  await page.route(`**/api/external/pairings/${CODE}`, (route) => {
    reads += 1;
    const claim = { machine: "测试的笔记本", os: "windows", products: ["claude_code"], check: CHECK };
    if (confirmed) return json(route, { state: "confirmed", claim, connectionId: CONN });
    return json(route, reads < 2 ? { state: "open", claim: null, connectionId: null } : { state: "claimed", claim, connectionId: null });
  });
  await page.route(`**/api/external/pairings/${CODE}/confirm`, (route) => {
    const body = route.request().postDataJSON();
    sent.confirm.push(body);
    if (body?.check !== CHECK) return json(route, { error: "not_found" }, 404);
    confirmed = true;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/external/agents", (route) => {
    const body = route.request().postDataJSON();
    sent.create.push(body);
    return json(route, { id: AGENT, name: body.name, handle: `x.${body.namePart}`, conversationId: null, external: { product: body.product, family: "local", bound: true } }, 201);
  });
  await page.route(`**/api/external/agents/${AGENT}/test`, (route) => ((sent.test += 1), json(route, { runId: RUN }, 201)));
  await page.route(`**/api/external/agents/${AGENT}/test/${RUN}`, (route) =>
    json(route, (testReads += 1) < 2 ? { state: "waiting", code: null } : { state: "answered", code: null }),
  );
  return sent;
}

test("connect Claude Code: a code and the one line, the six digits and 确认, the profile, 知道了, the test turn — 可回复", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  await answerModels(page, true);
  const sent = await answerConnectRoutes(page);
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await page.getByRole("button", { name: "连接我自己的 Agent" }).click();
  const card = page.getByRole("region", { name: "连接我自己的 Agent" });
  // (1) Claude Code alone.
  await expect(card.locator(".member-rows strong")).toHaveText(["Claude Code"]);
  await card.getByRole("button", { name: "Claude Code" }).click();
  // (2) the one line, with this site and the code; nothing raw beside it.
  await expect(card.locator(".connect-command")).toContainText(`--code ${CODE}`);
  await expect(card.locator(".connect-command")).toContainText(`--site ${new URL(page.url()).origin}`);
  // (3) the machine's name and the six digits; 确认 sends them.
  await expect(card.getByRole("status").filter({ hasText: `电脑上显示的是 ${CHECK} 吗？把「测试的笔记本 · Windows」连接到你的账号？` })).toBeVisible();
  await card.getByRole("button", { name: "确认" }).click();
  await card.getByLabel("名称", { exact: true }).fill("代码助手");
  await card.getByRole("button", { name: "下一步" }).click();
  await expect(card).toContainText("仅主人");
  await card.getByRole("button", { name: "下一步" }).click();
  await expect(card).toContainText("代码助手 由你自己的 Claude Code 回复");
  await card.getByRole("button", { name: "知道了" }).click();
  await expect(card.getByRole("status").filter({ hasText: "连接好了，代码助手 可回复。" })).toBeVisible();
  expect(sent.confirm).toEqual([{ check: CHECK }]);
  expect(sent.create).toHaveLength(1);
  expect(Object.keys(sent.create[0]).sort()).toEqual(["billing", "connectionId", "name", "namePart", "product"]);
  expect(sent.create[0]).toMatchObject({ connectionId: CONN, product: "claude_code", billing: "subscription", name: "代码助手" });
  expect(sent.test).toBe(1);
  await expect(card).not.toContainText("定时处理");
});

test("the entry is not drawn while the site does not say external Agents are on", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  await answerModels(page, undefined);
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await expect(page.getByRole("region", { name: "创建 Agent" })).toBeVisible();
  await expect(page.getByRole("button", { name: "连接我自己的 Agent" })).toHaveCount(0);
});
