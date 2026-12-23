// A file opened inside the app (design 2026-12-22), in a real browser against the real service and under the page's own policy: opened from
// its card and closed by Back, a PDF drawn page by page by pdf.js in its worker, a scanned one through the JavaScript decoder (the policy forbids
// WebAssembly), what is said of a file that is no PDF inside, and a text file. Not the Office formats: the service reads those only on Linux,
// so here they may have no preview and no view; what the view shows of them is tests/file-viewer.test.jsx's.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { openChat, sendFile } from "./support/app.mjs";
import { brokenPdf, firstPageBrokenPdf, lockedPdf, scannedPdf, twoPagePdf } from "../tests/pdf-files.js";

const PHONE = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const NOT_HERE = "这个文件在这里打不开，下载后查看。";
const LOCKED = "这个文件设了密码，下载后打开。";
const NOT_THIS_PAGE = "这一页显示不出来，下载后查看。";

async function chatOf(people, contextOptions) {
  const ann = await people.member("Ann", contextOptions ? { contextOptions } : {});
  const bo = await people.member("Bo");
  await befriend(ann, bo);
  const chat = await openChat(ann.page, bo.displayName);
  const send = (name, mimeType, buffer) => sendFile(ann.page, bo.displayName, { name, mimeType, buffer });
  return { page: ann.page, chat, send };
}
const open = async (page, chat, name) => {
  await chat.getByRole("button", { name: new RegExp(`^打开 ${name}`) }).click();
  const view = page.getByRole("dialog", { name });
  await expect(view).toBeVisible();
  return view;
};
/** How light page `n`'s drawing is at that part of it (0 black, 255 white); null while it has none, or is not drawn there yet. */
const dot = (view, n, x, y) =>
  view.getByRole("img", { name: `第 ${n} 页` }).evaluate((page, [px, py]) => {
    const canvas = page.querySelector("canvas");
    const data = canvas?.getContext("2d").getImageData(Math.floor(canvas.width * px), Math.floor(canvas.height * py), 1, 1).data;
    return data?.[3] === 255 ? data[0] : null;
  }, [x, y]);

test("on a phone a file opens from its card over the whole screen; Back closes the view and stays in the chat; 下载 on the card still downloads", async ({ people }) => {
  const { page, chat, send } = await chatOf(people, PHONE);
  const name = `合同${uniq(4)}.pdf`;
  await send(name, "application/pdf", twoPagePdf());
  const address = page.url();
  const view = await open(page, chat, name);
  await expect.poll(() => dot(view, 1, 0.5, 0.5)).toBe(0);
  expect(await view.boundingBox()).toEqual({ x: 0, y: 0, ...PHONE.viewport });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // The phone turned, and turned back: the page is drawn again for its new width, so it is as sharp as before (one canvas, a dot of it a dot of the screen).
  const sharp = () => view.getByRole("img", { name: "第 1 页" }).evaluate((box) => [...box.querySelectorAll("canvas")].map((c) => Math.abs(c.width - box.clientWidth * window.devicePixelRatio) <= 1));
  const { width, height } = PHONE.viewport;
  for (const turned of [{ width: height, height: width }, PHONE.viewport]) {
    await page.setViewportSize(turned);
    await expect.poll(sharp).toEqual([true]);
    await expect.poll(() => dot(view, 1, 0.5, 0.5)).toBe(0);
  }
  await page.goBack();
  await expect(view).toHaveCount(0);
  expect(page.url()).toBe(address);
  await expect(chat).toBeVisible();
  const download = page.waitForEvent("download");
  await chat.getByRole("link", { name: new RegExp(`^下载 ${name}`) }).click();
  expect((await download).suggestedFilename()).toBe(name);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a PDF is drawn page by page, and a scanned one through the JavaScript decoder, with nothing the page's policy refuses", async ({ people }) => {
  const { page, chat, send } = await chatOf(people);
  const refused = [];
  page.on("console", (line) => /Content Security Policy/i.test(line.text()) && refused.push(line.text()));
  const [two, scanned] = [`合同${uniq(4)}.pdf`, `扫描${uniq(4)}.pdf`];
  await send(two, "application/pdf", twoPagePdf());
  await send(scanned, "application/pdf", scannedPdf());

  let view = await open(page, chat, two);
  await expect(view.getByRole("img", { name: /^第 \d 页$/ })).toHaveCount(2);
  await expect.poll(() => dot(view, 1, 0.5, 0.5)).toBe(0);
  expect(await dot(view, 1, 0.05, 0.95)).toBe(255);
  await view.getByRole("img", { name: "第 2 页" }).scrollIntoViewIfNeeded();
  await expect.poll(() => dot(view, 2, 0.25, 0.5)).toBe(0);
  expect(await dot(view, 2, 0.75, 0.5)).toBe(255);
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await expect(chat.getByRole("button", { name: new RegExp(`^打开 ${two}`) })).toBeFocused();

  view = await open(page, chat, scanned);
  await expect.poll(() => dot(view, 1, 0.5, 0.5)).toBe(0);
  expect(await dot(view, 1, 0.02, 0.02)).toBe(255);
  expect(refused).toEqual([]);
});

test("a text file opens by its kind: its lines, markup as text, and a line with tabs as cells", async ({ people }) => {
  const { page, chat, send } = await chatOf(people);
  const name = `周报${uniq(4)}.txt`;
  await send(name, "text/plain", Buffer.from("# 周报\n<img src=x onerror=alert(1)>\n品名\t单价\n苹果\t3\n"));
  const view = await open(page, chat, name);
  await expect(view.locator(".file-view-text")).toHaveText("# 周报\n<img src=x onerror=alert(1)>");
  await expect(view.locator("img")).toHaveCount(0);
  await expect(view.getByRole("cell")).toHaveText(["品名", "单价", "苹果", "3"]);
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await expect(chat.getByRole("button", { name: new RegExp(`^打开 ${name}`) })).toBeFocused();
});

test("a Markdown file is drawn as Markdown over the chat it was sent in, and a .csv as its table", async ({ people }) => {
  const { page, chat, send } = await chatOf(people);
  const [notes, prices] = [`清单${uniq(4)}.md`, `价格${uniq(4)}.csv`];
  await send(notes, "text/markdown", Buffer.from("# 周末清单\n\n- 牛奶\n- 鸡蛋\n\n<img src=x onerror=alert(1)>\n\n看[菜谱](https://example.com/a)\n"));
  await send(prices, "text/csv", Buffer.from('\ufeff"名称",单价\r\n"苹果,红",3\r\n'));
  let view = await open(page, chat, notes);
  await expect(view.getByRole("heading", { name: "周末清单" })).toBeVisible();
  await expect(view.getByRole("listitem")).toHaveText(["牛奶", "鸡蛋"]);
  await expect(view.getByText("菜谱 (https://example.com/a)")).toBeVisible();
  await expect(view.locator(".file-view-paper").locator("img, a")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  view = await open(page, chat, prices);
  await expect(view.getByRole("cell")).toHaveText(["名称", "单价", "苹果,红", "3"]);
});

test("a PDF that is broken or has a password says which in one plain line beside 下载", async ({ people }) => {
  const { page, chat, send } = await chatOf(people);
  for (const [name, bytes, words] of [[`坏的${uniq(4)}.pdf`, brokenPdf(), NOT_HERE], [`工资单${uniq(4)}.pdf`, lockedPdf(), LOCKED]]) {
    await send(name, "application/pdf", bytes);
    const view = await open(page, chat, name);
    await expect(view.getByText(words)).toBeVisible();
    await expect(view.locator(".file-view-note a[download]")).toHaveAttribute("download", name);
    await page.keyboard.press("Escape");
    await expect(view).toHaveCount(0);
  }
});

test("a PDF whose first page is damaged says so in that page's place, and shows the other", async ({ people }) => {
  const { page, chat, send } = await chatOf(people);
  const name = `缺一页${uniq(4)}.pdf`;
  await send(name, "application/pdf", firstPageBrokenPdf());
  const view = await open(page, chat, name);
  await expect(view.getByRole("group", { name: "第 1 页" })).toContainText(NOT_THIS_PAGE);
  await view.getByRole("img", { name: "第 2 页" }).scrollIntoViewIfNeeded();
  await expect.poll(() => dot(view, 2, 0.25, 0.5)).toBe(0);
  expect(await dot(view, 2, 0.75, 0.5)).toBe(255);
});
