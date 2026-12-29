// A part of a message's words, selected and copied. With a mouse it is the browser's own work, in the bubble: a drag, Ctrl+C, its own menu on
// what is selected. A finger's long press on a bubble is the app's menu: its 选择文字 shows the words in a layer where a press selects. The same
// item is in the menu a right-click opens.
import { test, expect } from "./support/fixtures.mjs";
import { sendApi, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, openChat, sendText } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";
import { finger } from "./support/touch.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

const COPIES = { permissions: ["clipboard-read", "clipboard-write"] };
const PHONE = { ...COPIES, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const REPLY = [
  "# 三日行程",
  "",
  "周六上午九点在黄龙洞门口见面，先走一段平路，再上山。",
  "",
  "- 第一天：**西湖**和孤山",
  "- 第二天：苏州，住平江路",
  "",
  "| 城市 | 天数 |",
  "| --- | --- |",
  "| 杭州 | 2 |",
  "| 苏州 | 1 |",
  "",
  "```js",
  "const days = 3;",
  "```",
  "",
  ...Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 条提醒：出门前看一眼天气，带好水和雨衣。\n`),
  "就这些，玩得开心。",
].join("\n");

/** Ann, her Agent, and its reply above in their chat. */
async function withReply(people, contextOptions) {
  const ann = await people.member("Ann", { contextOptions });
  const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
  await modelStub.reply(REPLY);
  const chat = await openChat(ann.page, agent.name);
  await sendText(ann.page, agent.name, "排一下行程");
  const bubble = agentMessagesWith(chat, "三日行程").locator(".bubble");
  await expect(bubble.getByRole("table")).toBeVisible();
  return { ann, agent, page: ann.page, chat, bubble };
}

const selected = (page) => page.evaluate(() => window.getSelection().toString());
/** What is on the clipboard (Windows keeps its line ends as two characters). */
const copied = async (page) => (await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n");

/** Where the words `text` lie inside `locator` (in one text node or, in a reply being written, in several): their first and last points. */
const endsOf = (locator, text) =>
  locator.evaluate((el, wanted) => {
    const at = el.textContent.indexOf(wanted);
    if (at < 0) throw new Error(`no such words: ${wanted}`);
    const box = (offset) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let left = offset;
      while (walk.nextNode() && left >= walk.currentNode.length) left -= walk.currentNode.length;
      const range = document.createRange();
      range.setStart(walk.currentNode, left);
      range.setEnd(walk.currentNode, left + 1);
      return range.getBoundingClientRect();
    };
    const [first, last] = [box(at), box(at + wanted.length - 1)];
    return { from: { x: first.left + 1, y: first.top + first.height / 2 }, to: { x: last.right - 1, y: last.top + last.height / 2 } };
  }, text);

/** Drags the mouse over the words from `first` to the end of `last` in `locator`. */
async function sweep(page, locator, first, last = first) {
  const { from } = await endsOf(locator, first);
  const { to } = await endsOf(locator, last);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

/** What a double click on the words `text` inside `locator` selects. */
async function doubleClick(page, locator, text) {
  await locator.getByText(text).scrollIntoViewIfNeeded();
  const { from, to } = await endsOf(locator, text);
  await page.mouse.dblclick((from.x + to.x) / 2, from.y);
  return selected(page);
}

test("with a mouse: a drag over a part of a reply and Ctrl+C copy that part; it stays selected while messages come in; a right-click on it is the browser's own menu", async ({ people }) => {
  const { ann, agent, page, chat, bubble } = await withReply(people, COPIES);
  await bubble.getByRole("heading", { name: "三日行程" }).scrollIntoViewIfNeeded();
  await sweep(page, bubble, "九点在黄龙洞门口见面");
  await expect.poll(() => selected(page)).toBe("九点在黄龙洞门口见面");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await copied(page)).toBe("九点在黄龙洞门口见面");

  // My words from another device, and the reply that is written to them and stored, under it.
  await modelStub.reply("好，周日也行。", { chunkSize: 2, delayMs: 60 });
  await sendApi(ann, agent.conversationId, "周日呢？");
  await expect(agentMessagesWith(chat, "好，周日也行。")).toHaveCount(1);
  expect(await selected(page)).toBe("九点在黄龙洞门口见面");

  // The browser's own menu: nobody prevented it, and the app's is not there.
  await page.evaluate(() => window.addEventListener("contextmenu", (e) => (window.__menu = e.defaultPrevented)));
  await bubble.getByText("周六上午九点").scrollIntoViewIfNeeded();
  const { from, to } = await endsOf(bubble, "九点在黄龙洞门口见面");
  await page.mouse.click((from.x + to.x) / 2, from.y, { button: "right" });
  await expect.poll(() => page.evaluate(() => window.__menu)).toBe(false);
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await selected(page)).toBe("九点在黄龙洞门口见面");
});

test("with a mouse, while the reply is still being written: what is selected in it stays selected as more comes, also in the paragraph being written, and once it is stored", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: COPIES });
  const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
  const { page } = ann;
  const sentence = (n) => `第${n}句慢慢写。`;
  const slow = ["## 出发", "", "周六上午九点在黄龙洞门口见面。", "", "- 带水", "- 带**雨衣**", "", Array.from({ length: 60 }, (_, i) => sentence(i + 1)).join("")].join("\n");
  await modelStub.reply(slow, { chunkSize: 4, delayMs: 90 });
  const chat = await openChat(page, agent.name);
  await sendText(page, agent.name, "慢慢说");
  const reply = chat.locator(".md-text").last();
  /** Once `words` are there and still being added to: what is swept from `first` to `last` is selected. (The list may move under the mouse as it grows.) */
  const select = (first, last, words) =>
    expect(async () => {
      await sweep(page, reply, first, last);
      expect(await selected(page)).toBe(words);
    }).toPass({ timeout: 5000 });

  await expect(reply).toContainText(sentence(2));
  await select("九点在黄龙洞门口见面", "九点在黄龙洞门口见面", "九点在黄龙洞门口见面");
  await expect(reply).toContainText(sentence(18));
  expect(await selected(page)).toBe("九点在黄龙洞门口见面");
  await select("第3句", "第5句", "第3句慢慢写。第4句慢慢写。第5句");
  await expect(reply).toContainText(sentence(45));
  expect(await selected(page)).toBe("第3句慢慢写。第4句慢慢写。第5句");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await copied(page)).toBe("第3句慢慢写。第4句慢慢写。第5句");
  // It was still being written. The message stored at its end is drawn in the place of this bubble, and what is selected is selected there.
  await expect(reply).not.toContainText(sentence(60));
  await expect(chat.locator(".msg.streaming")).toHaveCount(0, { timeout: 20_000 });
  await expect(reply).toContainText(sentence(60));
  expect(await selected(page)).toBe("第3句慢慢写。第4句慢慢写。第5句");
});

test("with a mouse: what is swept over a block of code is the words and the code, without the word on its button", async ({ people }) => {
  const { page, bubble } = await withReply(people, COPIES);
  await bubble.locator(".md-code").scrollIntoViewIfNeeded();
  await sweep(page, bubble, "杭州", "第 1 条提醒");
  await page.keyboard.press("ControlOrMeta+c");
  const words = await copied(page);
  expect(words).toContain("const days = 3;");
  expect(words).toContain("第 1 条提醒");
  expect(words).not.toContain("复制");
});

test("with a mouse: 选择文字 is in the menu a right-click opens, and a drag over the words in its layer selects them", async ({ people }) => {
  const { page, bubble } = await withReply(people, COPIES);
  await bubble.getByText("周六上午九点").click({ button: "right" });
  await expect(page.getByRole("menu", { name: "消息操作" }).getByRole("menuitem")).toHaveText(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
  await page.getByRole("menuitem", { name: "选择文字" }).click();
  const layer = page.getByRole("dialog", { name: "选择文字" });
  await expect(layer.getByRole("cell", { name: "杭州" })).toBeVisible();
  await sweep(page, layer, "九点在黄龙洞门口见面");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await copied(page)).toBe("九点在黄龙洞门口见面");
});

test("with a finger: 选择文字 shows the reply as its bubble does, large, and there words can be selected; 复制全部 copies them all; Back closes it", async ({ people }) => {
  const { page, chat, bubble } = await withReply(people, PHONE);
  const press = async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    await finger(page, { x: box.x + 30, y: box.y + Math.min(box.height / 2, 14) }, { holdMs: 700 });
  };
  await press(bubble.getByRole("heading", { name: "三日行程" }));
  const menu = page.getByRole("menu", { name: "消息操作" });
  await expect(menu.getByRole("menuitem")).toHaveText(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
  await menu.getByRole("menuitem", { name: "选择文字" }).tap();

  const layer = page.getByRole("dialog", { name: "选择文字" });
  await expect(layer.getByRole("heading", { name: "三日行程" })).toBeVisible();
  await expect(layer.getByRole("cell", { name: "杭州" })).toBeVisible();
  await expect(layer.locator(".md-code").getByRole("button", { name: "复制" })).toBeVisible();
  const box = await layer.boundingBox();
  expect(box.width).toBeGreaterThan(340);
  expect(box.height).toBeGreaterThan(700);
  // (The bubble under it took none of the hold.)
  expect(await selected(page)).toBe("");

  // A long press here is left to the phone: the app's menu does not come. (What a phone does with it no headless browser shows: none of them
  // selects at a held touch. That the words can be selected at all, a double click says — in the layer, and not in the bubble.)
  await press(layer.getByText("黄龙洞"));
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(layer).toBeVisible();
  const word = await doubleClick(page, layer, "黄龙洞");
  expect(word).not.toBe("");
  expect("周六上午九点在黄龙洞门口见面，先走一段平路，再上山。").toContain(word);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await copied(page)).toBe(word);

  await layer.getByRole("button", { name: "复制全部" }).tap();
  await expect(page.locator(".toast")).toHaveText("已复制");
  expect(await copied(page)).toBe(REPLY);
  await page.goBack();
  await expect(layer).toHaveCount(0);
  await expect(chat.locator(".composer")).toBeVisible();
  expect(await doubleClick(page, bubble, "黄龙洞")).toBe("");
});
