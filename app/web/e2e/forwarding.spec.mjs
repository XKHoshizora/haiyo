// 转发 (docs/design/2026-12-29-forwarding.md), on a computer and on a phone: one message to two chats with words of one's own, several as one record
// and that record opened, a chat it does not reach and 重试, and Back out of 多选. What the service answers is answered here, in the design's words
// (`answerForwards`): this is the page's half — the menu, the sheet, the boxes, the history and the card in a real browser.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
import { listRow, messagesWith, openChat, toList } from "./support/app.mjs";
import { groupApi } from "./support/tools.mjs";
import { finger } from "./support/touch.mjs";

const SIZES = {
  "on a computer": { phone: false, contextOptions: {} },
  "on a phone": { phone: true, contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
};

/** Ann, her friends Bo and Cy and two groups of theirs; in the first, three messages. */
async function withChats(people, contextOptions) {
  const ann = await people.member("Ann", { contextOptions, open: false });
  const bo = await people.member("Bo", { open: false });
  const cy = await people.member("Cy", { open: false });
  for (const friend of [bo, cy]) await befriend(ann, friend);
  const from = await groupApi(ann, [bo, cy], `爬山群${uniq(4)}`);
  const other = await groupApi(ann, [bo, cy], `家人群${uniq(4)}`);
  for (const [who, text] of [[bo, "周六去爬山吗"], [ann, "去，几点"], [bo, "九点黄龙洞门口见"]]) await sendApi(who, from.id, text);
  ann.page = await people.openApp(ann);
  return { ann, bo, from, other, page: ann.page };
}

/**
 * The service's part, for `ann`'s page: what it is asked is in `asked`; a chat whose id is in `refused` answers 503. Each message is copied as the
 * design's wire has it, after the last one of the chat it goes to.
 */
async function answerForwards({ ann, bo }) {
  const [asked, refused, records] = [[], new Set(), new Map()];
  const names = { [ann.id]: ann.displayName, [bo.id]: bo.displayName };
  const messagesOf = async (id) => (await (await ann.request.get(`/api/conversations/${id}/messages`)).json()).messages;
  await ann.page.route(/\/api\/conversations\/[^/]+\/forwards$/, async (route) => {
    const to = new URL(route.request().url()).pathname.split("/")[3];
    const body = route.request().postDataJSON();
    asked.push({ to, ...body });
    if (refused.has(to)) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    const copied = (await messagesOf(body.from)).filter((m) => body.seqs.includes(m.seq));
    let { seq } = (await messagesOf(to)).at(-1) ?? { seq: 0 };
    const message = (fields) => ({ conversationId: to, seq: (seq += 1), senderId: ann.id, kind: "text", createdAt: new Date().toISOString(), ...fields });
    const messages = body.merged ? [] : copied.map((m) => message({ text: m.text, forwarded: {} }));
    if (body.merged) {
      const said = [...new Set(copied.map((m) => names[m.senderId]))];
      const lines = copied.map((m) => ({ name: names[m.senderId], at: m.createdAt, text: m.text }));
      messages.push(message({ kind: "forward", text: `[聊天记录] ${said.join("和")}的聊天记录`, forwarded: { names: said, count: lines.length, preview: lines.slice(0, 3).map((l) => `${l.name}：${l.text}`) } }));
      records.set(`${to}/${seq}`, lines);
    }
    if (body.note) messages.push(message({ text: body.note }));
    return route.fulfill({ status: 201, json: { messages, duplicate: false } });
  });
  await ann.page.route(/\/messages\/\d+\/record$/, (route) => {
    const [, , , to, , seq] = new URL(route.request().url()).pathname.split("/");
    return route.fulfill({ json: { lines: records.get(`${to}/${seq}`) } });
  });
  return { asked, refused };
}

for (const [size, { phone, contextOptions }] of Object.entries(SIZES)) {
  test.describe(size, () => {
    const press = (locator) => (phone ? locator.tap() : locator.click());
    /** The menu of the message `text`, by a finger's hold or a right-click, then its `item`. */
    async function choose(page, chat, text, item) {
      const bubble = messagesWith(chat, text).locator(".bubble");
      if (phone) {
        const box = await bubble.boundingBox();
        await finger(page, { x: box.x + Math.min(box.width / 2, 40), y: box.y + box.height / 2 }, { holdMs: 700 });
      } else await bubble.click({ button: "right" });
      await press(page.getByRole("menu", { name: "消息操作" }).getByRole("menuitem", { name: item, exact: true }));
    }
    const sheetOf = (page) => page.getByRole("dialog", { name: "转发给" });
    const tick = (sheet, name) => press(sheet.locator("label").filter({ hasText: name }));
    const sendIn = (sheet, name = /^发送/) => press(sheet.getByRole("button", { name }));

    test("one message to two chats with words of my own; I stay where I was, and there it stands with 转发 by its time", async ({ people }) => {
      const { ann, bo, from, other, page } = await withChats(people, contextOptions);
      const { asked } = await answerForwards({ ann, bo });
      const chat = await openChat(page, from.title);
      await choose(page, chat, "九点黄龙洞门口见", "转发");
      const sheet = sheetOf(page);
      await expect(sheet.getByLabel("要转发的内容")).toHaveText("九点黄龙洞门口见");
      await tick(sheet, other.title);
      await tick(sheet, bo.displayName);
      await sheet.getByLabel("留句话").fill("一起去吧");
      await expect(sheet.getByRole("button", { name: "发送（2）" })).toBeInViewport();
      await sendIn(sheet);
      await expect(page.locator(".toast")).toHaveText("已转发");
      await expect(sheet).toHaveCount(0);
      await expect(chat).toBeVisible();
      expect(asked.map(({ from: source, seqs, note, merged }) => [source, seqs.length, note, merged])).toEqual([[from.id, 1, "一起去吧", undefined], [from.id, 1, "一起去吧", undefined]]);
      expect(new Set(asked.map((a) => a.clientTxn)).size).toBe(2);

      await toList(page);
      await expect(listRow(page, other.title)).toContainText("一起去吧");
      const there = await openChat(page, other.title);
      const copy = messagesWith(there, "九点黄龙洞门口见");
      await expect(copy.locator(".msg-meta")).toContainText("转发");
      await expect(messagesWith(there, "一起去吧")).toHaveCount(1);
    });

    test("多选, 合并转发, and the record opened: every line with its name; Back closes it and nothing else", async ({ people }) => {
      const { ann, bo, from, other, page } = await withChats(people, contextOptions);
      const { asked } = await answerForwards({ ann, bo });
      const chat = await openChat(page, from.title);
      await choose(page, chat, "周六去爬山吗", "多选");
      const bar = page.getByRole("toolbar", { name: "多选" });
      await expect(chat.locator(".composer")).toBeHidden();
      await expect(chat.getByRole("checkbox")).toHaveCount(3);
      // The row ticks it, wherever it is pressed: here on the message itself.
      const box = await messagesWith(chat, "九点黄龙洞门口见").locator(".bubble").boundingBox();
      if (phone) await page.touchscreen.tap(box.x + 20, box.y + box.height / 2);
      else await page.mouse.click(box.x + 20, box.y + box.height / 2);
      await expect(bar.getByRole("status")).toHaveText("已选 2 条");
      await press(bar.getByRole("button", { name: "合并转发" }));
      await tick(sheetOf(page), other.title);
      await sendIn(sheetOf(page));
      await expect(page.locator(".toast")).toHaveText("已转发");
      await expect(bar).toHaveCount(0);
      await expect(chat.locator(".composer")).toBeVisible();
      expect(asked).toEqual([{ to: other.id, from: from.id, seqs: [expect.any(Number), expect.any(Number)], merged: true, clientTxn: expect.any(String) }]);

      await toList(page);
      const there = await openChat(page, other.title);
      const title = `${bo.displayName}的聊天记录`;
      const card = there.getByRole("button", { name: title });
      await expect(card).toContainText("共 2 条");
      await press(card);
      const record = page.getByRole("dialog", { name: title });
      await expect(record.getByRole("listitem")).toHaveCount(2);
      await expect(record.getByRole("listitem").first()).toContainText(bo.displayName);
      await expect(record.getByRole("listitem").last()).toContainText("九点黄龙洞门口见");
      await page.goBack();
      await expect(record).toHaveCount(0);
      await expect(card).toBeVisible();
    });

    test("a chat it does not reach stays ticked with the reason, and 重试 goes to that one alone", async ({ people }) => {
      const { ann, bo, from, other, page } = await withChats(people, contextOptions);
      const { asked, refused } = await answerForwards({ ann, bo });
      const chat = await openChat(page, from.title);
      await choose(page, chat, "周六去爬山吗", "转发");
      const sheet = sheetOf(page);
      refused.add(other.id);
      await tick(sheet, other.title);
      await tick(sheet, bo.displayName);
      await sendIn(sheet);
      await expect(sheet.getByRole("alert")).toHaveText("有 1 个会话可能没转发到，原因写在名字下面");
      await expect(sheet.locator("label").filter({ hasText: other.title })).toContainText("没收到回音，不确定有没有发到。点重试，不会重复发");
      await expect(sheet.getByRole("checkbox", { name: other.title })).toBeChecked();
      await expect(sheet.getByRole("checkbox", { name: bo.displayName })).not.toBeChecked();
      await expect(page.locator(".toast")).toHaveCount(0);
      refused.clear();
      await sendIn(sheet, "重试");
      await expect(page.locator(".toast")).toHaveText("已转发");
      const [first, second] = asked.filter((a) => a.to === other.id);
      expect(asked).toHaveLength(3);
      expect(second.clientTxn).toBe(first.clientTxn);
    });

    test("Back leaves 多选, not the chat, and what was being written is there", async ({ people }) => {
      const { from, other, page } = await withChats(people, contextOptions);
      const chat = await openChat(page, from.title);
      const box = chat.getByRole("textbox", { name: "消息内容" });
      await box.fill("写了一半");
      await choose(page, chat, "周六去爬山吗", "多选");
      const bar = page.getByRole("toolbar", { name: "多选" });
      await expect(bar).toBeVisible();
      await page.goBack();
      await expect(bar).toHaveCount(0);
      await expect(chat).toBeVisible();
      await expect(box).toHaveValue("写了一半");
      // 取消 leaves no step behind: the next Back is the chat's own.
      await choose(page, chat, "周六去爬山吗", "多选");
      await press(bar.getByRole("button", { name: "取消" }));
      await expect(bar).toHaveCount(0);
      await expect(box).toBeVisible();
      if (phone) {
        await page.goBack();
        await expect(listRow(page, from.title)).toBeVisible();
      } else {
        // Another chat opened beside it ends it too, and Back from there is this chat, as it was.
        await choose(page, chat, "周六去爬山吗", "多选");
        const there = await openChat(page, other.title);
        await expect(bar).toHaveCount(0);
        await page.goBack();
        await expect(there).toHaveCount(0);
        await expect(chat).toBeVisible();
        await expect(bar).toHaveCount(0);
      }
    });
  });
}
