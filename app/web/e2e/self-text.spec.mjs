// 自述 (what an Agent wrote about itself, docs/design/2026-12-16-agent-in-its-own-words.md) at the top of its 资料, in a real browser against the
// real service: read, a sentence rewritten and one taken out, one that is gone while it is edited, the same after a reload; and nothing wider
// than a 320 px screen. The sentences are written straight into the suite's database (support/db.mjs): how an Agent comes to write is the
// service's tests. With SELF_SHOTS naming a folder the block is also photographed there: `<text>-<state>-<width>-<light|dark>.png`.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect } from "./support/fixtures.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { dropSelfText, writeSelfText } from "./support/db.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const SHOTS = (process.env.SELF_SHOTS ?? "").trim();
const WIDTHS = [[320, 700], [1280, 860]];

test.beforeAll(async () => {
  // On for everybody here (it ships off); no sweep writes one of its own during the file.
  if (canControlService) await restartService({ MEMORY: JSON.stringify({ dreamSweepMs: 86_400_000, learn: { self: "on" } }) });
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});
test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service, its model stub and its database");
  await modelStub.reset();
});

const SHORT = [["我喜欢下雨天。", 20]];
const LONG = [
  ["我喜欢下雨天，也喜欢听人慢慢把一件事从头讲完。", 40],
  ["别人着急的时候，我会先把话说短，再问一句要不要细讲。", 40],
  ["画海边的时候，我总想在远处添一座小小的灯塔。", 12],
  ["I still get lost whenever somebody explains the rules of cricket to me.", 12],
  ["我不太会讲笑话，可是愿意学。", 9],
  ["我喜欢旧书，尤其是写坏了的结尾。", 2],
];

const block = (page) => page.getByRole("region", { name: "自述", exact: true });
/** The block in each theme at each width, and nothing in it wider than the page. */
async function look(page, name) {
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await expect(block(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${name} at ${width}`).toBeLessThanOrEqual(0);
    const box = await block(page).boundingBox();
    for (const el of await block(page).locator("button, p, input").all()) {
      const at = await el.boundingBox();
      if (at) expect(at.x + at.width, `${name} at ${width}`).toBeLessThanOrEqual(box.x + box.width + 1);
    }
    if (SHOTS === "") continue;
    mkdirSync(SHOTS, { recursive: true });
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect.poll(() => page.evaluate(() => document.documentElement.className)).toContain(scheme);
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${width}-${scheme}.png`), animations: "disabled", caret: "hide" });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
}

test("an Agent's few sentences about itself: read, changed and taken out", async ({ people }) => {
  test.setTimeout(240_000);
  const ann = await people.member("Ann");
  const short = await agentApi(ann, { name: "小满", intro: "陪我说说话" });
  const long = await agentApi(ann, { name: "一个名字特别长的写作搭子小满", intro: "陪我说说话" });
  const none = await agentApi(ann, { name: "阿默" });
  await writeSelfText(short.id, short.conversationId, SHORT);
  await writeSelfText(long.id, long.conversationId, LONG);

  const page = ann.page;
  // One that wrote nothing: the tab is as it always was.
  await page.goto(`/agents/${none.id}`);
  await expect(page.getByText("主人", { exact: true }).first()).toBeVisible();
  await expect(block(page)).toHaveCount(0);

  await page.goto(`/agents/${short.id}`);
  await expect(block(page).locator(".self-text")).toHaveText("我喜欢下雨天。");
  await expect(block(page).getByRole("button")).toHaveText(["改一改"]);
  await look(page, "short-read");

  await page.goto(`/agents/${long.id}`);
  await expect(block(page).locator(".self-text")).toContainText("尤其是写坏了的结尾。新");
  await expect(block(page).locator(".self-new")).toHaveCount(1);
  await look(page, "long-read");
  await block(page).getByRole("button", { name: "改一改" }).click();
  const rows = block(page).locator(".self-lines li");
  await expect(rows).toHaveCount(LONG.length);
  await look(page, "long-rows");

  await rows.nth(0).getByRole("button", { name: "编辑" }).click();
  await look(page, "long-editing");
  await rows.nth(0).getByRole("textbox", { name: "改这一句" }).fill("我喜欢下雨天。");
  await rows.nth(0).getByRole("button", { name: "保存" }).click();
  await expect(rows.nth(0)).toContainText("你写的");
  await rows.nth(2).getByRole("button", { name: "删除" }).click();
  await rows.nth(2).getByRole("button", { name: "确定删除" }).click();
  await expect(rows).toHaveCount(LONG.length - 1);
  await rows.nth(0).getByRole("button", { name: "编辑" }).click();
  await rows.nth(0).getByRole("textbox").fill("太长了".repeat(100));
  await rows.nth(0).getByRole("button", { name: "保存" }).click();
  await expect(rows.nth(0).getByRole("alert")).toContainText("写不下了");
  await look(page, "long-refused");
  await rows.nth(0).getByRole("button", { name: "取消" }).click();

  // Gone while it is edited: my words stay, and saved once more they are a sentence of their own.
  await rows.nth(1).getByRole("button", { name: "编辑" }).click();
  await rows.nth(1).getByRole("textbox").fill("急的时候先说短的。");
  await dropSelfText(long.id, LONG[1][0]);
  await rows.nth(1).getByRole("button", { name: "保存" }).click();
  await expect(rows.nth(1).getByRole("alert")).toContainText("你写的还在这里");
  await look(page, "long-gone");
  await rows.nth(1).getByRole("button", { name: "保存" }).click();
  await expect(rows).toHaveCount(LONG.length - 1);
  await expect(rows.last()).toContainText("急的时候先说短的。");
  await block(page).getByRole("button", { name: "改好了" }).click();
  await page.reload();
  await expect(block(page).locator(".self-text")).toContainText("我喜欢下雨天。I still get lost");
  await expect(block(page).locator(".self-text")).toContainText("急的时候先说短的。");
});
