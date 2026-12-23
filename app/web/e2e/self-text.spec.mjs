// 自述 (what an Agent wrote about itself, docs/design/2026-12-16-agent-in-its-own-words.md) at the top of its 资料, in a real browser against the
// real service: read, a sentence rewritten and one taken out, an earlier text brought back, the same after a reload; and nothing wider than
// a 320 px screen. The sentences are written straight into the suite's database (support/db.mjs): how an Agent comes to write is the
// service's tests. With SELF_SHOTS naming a folder the block is also photographed there: `<text>-<state>-<width>-<light|dark>.png`.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect } from "./support/fixtures.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { writeSelfText } from "./support/db.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const SHOTS = (process.env.SELF_SHOTS ?? "").trim();
const WIDTHS = [[320, 700], [1280, 860]];

test.beforeAll(async () => {
  // On for everybody here (it ships written and checked but seen by nobody); no sweep writes one of its own during the file.
  if (canControlService) await restartService({ MEMORY: JSON.stringify({ dreamSweepMs: 86_400_000, learn: { self: "on" } }) });
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});
test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service, its model stub and its database");
  await modelStub.reset();
});

const SHORT = [["我喜欢下雨天。", "words", 20]];
const LONG = [
  ["我喜欢下雨天，也喜欢听人慢慢把一件事从头讲完。", "words", 40],
  ["别人着急的时候，我会先把话说短，再问一句要不要细讲。", "note", 40],
  ["上个月我给主人画了三张海边的图，还是最喜欢有灯塔的那张。", "did", 12],
  ["I still get lost whenever somebody explains the rules of cricket to me.", "words", 12],
  ["我不太会讲笑话，可是一直在学。", "words", 9],
  ["最近常和团子聊旧书，我们都偏爱写坏了的结尾。", "words", 2],
].map(([text, basis, days]) => [text, basis === "note" ? "words" : basis, days]);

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

test("an Agent's few sentences about itself: read, changed, taken out and brought back", async ({ people }) => {
  test.setTimeout(240_000);
  const ann = await people.member("Ann");
  const short = await agentApi(ann, { name: "小满", intro: "陪我说说话" });
  const long = await agentApi(ann, { name: "一个名字特别长的写作搭子小满", intro: "陪我说说话" });
  const none = await agentApi(ann, { name: "阿默" });
  await writeSelfText(short.id, short.conversationId, SHORT);
  await writeSelfText(long.id, long.conversationId, [["我喜欢晴天。", "words", 60, 40], ...LONG]);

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
  await expect(block(page).locator(".self-text")).toContainText("我们都偏爱写坏了的结尾。新");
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
  await expect(rows).toHaveCount(LONG.length - 1);
  await expect(block(page).getByRole("status")).toContainText("删掉了");
  await look(page, "long-taken-out");
  await rows.nth(0).getByRole("button", { name: "编辑" }).click();
  await rows.nth(0).getByRole("textbox").fill("太长了".repeat(100));
  await rows.nth(0).getByRole("button", { name: "保存" }).click();
  await expect(rows.nth(0).getByRole("alert")).toContainText("写不下了");
  await look(page, "long-refused");
  await rows.nth(0).getByRole("button", { name: "取消" }).click();

  await block(page).getByRole("button", { name: "以前怎么写的" }).click();
  const earlier = block(page).getByRole("list", { name: "以前怎么写的" }).getByRole("listitem");
  await expect(earlier.first()).toContainText("上个月我给主人画了三张海边的图");
  await look(page, "long-earlier");
  // The one just before the bin: my own sentence and the one about the pictures.
  await earlier.first().getByRole("button", { name: "换回这一版" }).click();
  await expect(block(page).getByRole("status")).toHaveText("换回来了。");
  await page.reload();
  await expect(block(page).locator(".self-text")).toContainText("我喜欢下雨天。别人着急的时候");
  await expect(block(page).locator(".self-text")).toContainText("上个月我给主人画了三张海边的图");
});
