// An Agent makes a real Excel file or PDF (design 2026-12-16, docs/design/2026-12-16-office-files.md §3), in a real browser against the real
// service, the model being the local stub (support/model-stub.mjs) on a provider of the owner's own with file creation enabled.
// What the owner sees: 正在做表格… while the table is written and made, then the reply with the file card and, under it, the
// table's first rows, quiet and narrow enough for a phone (it scrolls sideways by itself, the page never does); the card downloads a
// real workbook. Nothing else on the page changes.
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { agentMessagesWith, openChat, sendText, streamingBubble } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi, slowLineAfter } from "./support/tools.mjs";

test.beforeAll(async () => {
  if (canControlService) await restartService({ SITE_MODEL_OFFICE: "on" });
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PHONE = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

/** A provider of `owner`'s on the stub (Chat Completions), with one model: the Agent model naming it. */
async function providerModel(owner, name) {
  const res = await owner.request.post("/api/providers", { data: { name: `prov-${uniq(6)}`, protocol: "openai_chat", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${uniq(8)}-not-real`, models: [{ name }] } });
  expect(res.status(), await res.text()).toBe(201);
  return { source: "provider", providerId: (await res.json()).id, model: name };
}

/** Three quotes, wide enough (seven columns) that its preview must scroll on a phone. */
const table = (tag) => ({
  name: `三家报价对比${tag}.xlsx`,
  sheets: [
    {
      name: "报价",
      columns: [
        { title: "供应商", type: "text" },
        { title: "单价（元）", type: "money" },
        { title: "运费（元）", type: "money" },
        { title: "含运费（元）", type: "money", calc: "[单价（元）]+[运费（元）]", total: "sum" },
        { title: "交货日", type: "date" },
        { title: "保修", type: "text" },
        { title: "出处", type: "source" },
      ],
      rows: [
        ["A公司", 12000, 1500, null, "2026-12-20", "一年整机保修", "A公司报价单 第4行"],
        ["B公司", "12300", 0, null, "2026-12-22", "两年", "B公司邮件"],
        ["C公司", 12500, 800, null, "2026-12-25", "一年", "C公司报价单"],
      ],
    },
  ],
});

test("the Agent makes a table: 正在做表格… while it is made, then the card with the table's first rows under it; on a phone the preview scrolls by itself and the page does not", async ({ people }) => {
  const ann = await people.member("Ann", { open: false, contextOptions: PHONE });
  const agent = await agentApi(ann, { name: `表格${uniq(4)}`, model: await providerModel(ann, `stub-${uniq(4)}`) });
  const gate = await slowLineAfter(ann.context, (frame) => frame.includes('"activity":"table"'));
  ann.page = await people.openApp(ann);
  const chat = await openChat(ann.page, agent.name);
  const tag = uniq(4);
  await modelStub.callTools([{ name: "send_file", input: table(tag) }]);
  await modelStub.reply(`做好了。${tag}`);
  await sendText(ann.page, agent.name, `把三家报价做成表 ${tag}`);

  // While it is made (the line from the service held where the page sits): what it does.
  await expect(streamingBubble(chat)).toContainText("正在做表格…");
  gate.release();

  const reply = agentMessagesWith(chat, `做好了。${tag}`);
  await expect(reply).toHaveCount(1);
  await expect(streamingBubble(chat)).toHaveCount(0);
  const card = reply.locator(".file-card a[download]");
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute("download", `三家报价对比${tag}.xlsx`);

  // The preview: titles, the rows as the file shows them (our numbers: the calc column filled in), at most six columns, its size.
  const preview = reply.locator(".table-preview");
  await expect(preview.locator("th")).toHaveText(["供应商", "单价（元）", "运费（元）", "含运费（元）", "交货日", "保修"]);
  await expect(preview.locator("tbody tr").first().locator("td")).toHaveText(["A公司", "12,000", "1,500", "13,500", "2026-12-20", "一年整机保修"]);
  await expect(preview.locator("tbody tr").nth(1).locator("td").nth(3)).toHaveText("12,300");
  await expect(preview.locator("figcaption")).toHaveText("共 3 行 · 7 列");

  // Narrow enough for a phone: the preview scrolls sideways inside itself, the page never does.
  const scroller = preview.locator(".table-preview-scroll");
  const sizes = await scroller.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, page: document.documentElement.scrollWidth, view: window.innerWidth }));
  expect(sizes.scroll).toBeGreaterThan(sizes.client);
  expect(sizes.page).toBeLessThanOrEqual(sizes.view);
  const box = await preview.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport.width);

  // A tap on the preview opens the file, as the card does (what the view says of a workbook is tests/file-viewer.test.jsx's: here the service may not read one).
  await preview.locator("tbody td").first().click();
  const view = ann.page.getByRole("dialog", { name: `三家报价对比${tag}.xlsx` });
  await expect(view).toBeVisible();
  await view.getByRole("button", { name: "返回" }).click();
  await expect(view).toHaveCount(0);

  // The card downloads a real workbook.
  const href = await card.getAttribute("href");
  const got = await ann.request.get(href);
  expect(got.status()).toBe(200);
  expect(got.headers()["content-type"]).toBe(XLSX);
  const bytes = await got.body();
  expect(bytes.subarray(0, 4).toString("hex")).toBe("504b0304");

  // What the model was told: our total, never its own arithmetic.
  const [, second] = await modelStub.calls();
  const [told] = second.body.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  expect(told.totals).toEqual([{ column: "含运费（元）", total: "sum", value: 39100 }]);
});

test("the Agent makes a PDF: 正在排 PDF… while it is made, then the card with its title, first lines and pages under it", async ({ people }) => {
  const ann = await people.member("Ann", { open: false });
  const agent = await agentApi(ann, { name: `文档${uniq(4)}`, model: await providerModel(ann, `stub-${uniq(4)}`) });
  const gate = await slowLineAfter(ann.context, (frame) => frame.includes('"activity":"pdf"'));
  ann.page = await people.openApp(ann);
  const chat = await openChat(ann.page, agent.name);
  const tag = uniq(4);
  const content = `# 周会纪要${tag}\n\n今天定了**三件事**。\n\n- 下周一交方案\n- 预算三千元\n\n| 事项 | 负责人 |\n|---|---|\n| 方案 | 小王 |`;
  await modelStub.callTools([{ name: "send_file", input: { name: `周会纪要${tag}.pdf`, content } }]);
  await modelStub.reply(`写好了。${tag}`);
  await sendText(ann.page, agent.name, `把会上定的做成 PDF ${tag}`);

  await expect(streamingBubble(chat)).toContainText("正在排 PDF…");
  gate.release();

  const reply = agentMessagesWith(chat, `写好了。${tag}`);
  await expect(reply).toHaveCount(1);
  const preview = reply.locator(".doc-preview");
  await expect(preview.locator(".doc-preview-title")).toHaveText(`周会纪要${tag}`);
  await expect(preview.locator("p")).toHaveText(["今天定了三件事。", "• 下周一交方案", "• 预算三千元"]);
  await expect(preview.locator("figcaption")).toHaveText("共 1 页");
  const got = await ann.request.get(await reply.locator(".file-card a[download]").getAttribute("href"));
  expect(got.headers()["content-type"]).toBe("application/pdf");
  expect((await got.body()).subarray(0, 5).toString()).toBe("%PDF-");
});
