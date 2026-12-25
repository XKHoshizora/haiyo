// The box I write in, in a real layout engine: it grows with its words and is back at its height without them, on a computer as on a phone, while the chat
// above it keeps its place; a press on 发送 leaves the focus in it; and a name that several here are called is asked about before it goes out.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, createGroupApi, sendApi, uniq } from "./support/accounts.mjs";
import { composer, messageList, messagesWith, openChat } from "./support/app.mjs";

const DESK = { viewport: { width: 1280, height: 860 } };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const devices = [["on a computer", DESK], ["on a phone", PHONE]];
const sendButton = (chat) => chat.getByRole("button", { name: "发送", exact: true });
/** A press as a hand makes it: a finger (`hasTouch`) or the mouse. It is not waited for that the button can be pressed. */
async function press(page, locator, { hasTouch }) {
  const { x, y, width, height } = await locator.boundingBox();
  const at = [x + width / 2, y + height / 2];
  if (hasTouch) await page.touchscreen.tap(...at);
  else await page.mouse.click(...at);
}

/** Ann, in the group she has with Bo and Cy (both called `sameName` when it is given), with `count` lines in it. */
async function inGroup(people, contextOptions, { count = 0, sameName } = {}) {
  const ann = await people.member("Ann", { contextOptions });
  const [bo, cy] = [await people.member("Bo", sameName ? { displayName: sameName } : {}), await people.member("Cy", sameName ? { displayName: sameName } : {})];
  await befriend(ann, bo);
  await befriend(ann, cy);
  const title = `输入框${uniq(6)}`;
  const groupId = await createGroupApi(ann, [bo, cy], title);
  for (let i = 1; i <= count; i += 1) await sendApi(bo, groupId, `第 ${i} 句`);
  const chat = await openChat(ann.page, title);
  if (count > 0) await expect(messagesWith(chat, `第 ${count} 句`).last()).toBeVisible();
  return { ann, cy, groupId, chat, page: ann.page, box: composer(chat) };
}

/** How high the box is, whether all of its words show in it, and where the list stands. */
const standing = (page) =>
  page.evaluate(() => {
    const box = document.querySelector(".composer textarea");
    const layer = document.querySelector(".composer-mirror");
    const list = document.querySelector('[data-testid="message-list"]');
    return {
      height: Math.round(box.getBoundingClientRect().height),
      layer: Math.round(layer.getBoundingClientRect().height),
      hidden: box.scrollHeight - box.clientHeight,
      top: Math.round(list.scrollTop),
      toEnd: Math.round(list.scrollHeight - list.clientHeight - list.scrollTop),
    };
  });

for (const [where, options] of devices) {
  test(`${where} the box grows with its words up to its greatest height, scrolls inside past that and is back once they are sent; the chat stays at its end`, async ({ people }) => {
    const { page, box, chat } = await inGroup(people, options, { count: 24 });
    const now = async () => (await expect.poll(async () => Math.abs((await standing(page)).toEnd), { message: "the chat stands at its end" }).toBeLessThanOrEqual(1), standing(page));
    await box.focus();
    const empty = await now();
    expect(empty.height).toBe(64);

    // A long line that wraps, without a line break in it.
    await page.keyboard.insertText("这一段文字很长，长到会在输入框里折行。".repeat(options === DESK ? 16 : 6));
    const wrapped = await now();
    expect(wrapped.height).toBeGreaterThan(empty.height + 40);
    expect(wrapped.hidden, "every line of it shows").toBeLessThanOrEqual(1);
    expect(wrapped.layer).toBe(wrapped.height);

    // More than fits.
    await box.fill(Array.from({ length: 40 }, (_, i) => `${i + 1}`).join("\n"));
    const most = await now();
    const greatest = Math.min(360, Math.floor(options.viewport.height * 0.42));
    expect(Math.abs(most.height - greatest)).toBeLessThanOrEqual(1);
    expect(most.hidden).toBeGreaterThan(400);
    expect(most.layer).toBe(most.height);

    await box.fill("一\n二\n三\n四\n五");
    expect((await now()).height).toBe(146);
    await press(page, sendButton(chat), options);
    await expect(box).toHaveValue("");
    expect((await now()).height).toBe(empty.height);
  });

  test(`${where} a chat read further up does not move while the box grows and shrinks`, async ({ people }) => {
    const { page, box, chat } = await inGroup(people, options, { count: 24 });
    await box.focus();
    // (Until the page has heard of it: nobody writes in the frame they scroll in.)
    await messageList(chat).evaluate((el) => new Promise((heard) => { el.addEventListener("scroll", () => requestAnimationFrame(heard), { once: true }); el.scrollTop -= 200; }));
    await expect.poll(async () => (await standing(page)).toEnd).toBeGreaterThan(150);
    const before = await standing(page);
    await page.keyboard.insertText("一\n二\n三\n四\n五\n六");
    await expect.poll(async () => (await standing(page)).height).toBe(170);
    expect((await standing(page)).top).toBe(before.top);
    await box.fill("");
    await expect.poll(async () => (await standing(page)).height).toBe(64);
    expect((await standing(page)).top).toBe(before.top);
  });

  test(`${where} a press on 发送 leaves the focus in the box, also with nothing to send; one made with the focus elsewhere does not bring it there`, async ({ people }) => {
    const { page, box, chat } = await inGroup(people, options);
    await box.focus();
    await page.keyboard.insertText("第一句");
    await press(page, sendButton(chat), options);
    await expect(messagesWith(chat, "第一句")).toHaveCount(1);
    await expect(box).toBeFocused();
    await page.keyboard.insertText("第二句");
    await expect(box).toHaveValue("第二句");
    await box.fill("");
    await press(page, sendButton(chat), options);
    await expect(box).toBeFocused();

    await box.fill("第三句");
    await box.evaluate((el) => el.blur());
    await press(page, sendButton(chat), options);
    await expect(messagesWith(chat, "第三句")).toHaveCount(1);
    await expect(box).not.toBeFocused();
  });
}

test("发送 by keyboard, by Enter or by Space, sends once and puts the focus into the box", async ({ people }) => {
  const { page, box, chat } = await inGroup(people, DESK);
  for (const [key, words] of [["Enter", "用回车"], ["Space", "用空格"]]) {
    await box.fill(words);
    await sendButton(chat).focus();
    await page.keyboard.press(key);
    await expect(messagesWith(chat, words)).toHaveCount(1);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("");
  }
});

test("the height the box was dragged to is its least height: it grows past that, comes back to it, and dragging a grown box down does not raise it", async ({ people }) => {
  const { page, box, chat } = await inGroup(people, DESK);
  const height = async () => (await standing(page)).height;
  const drag = async (by) => {
    const { x, y, width } = await chat.getByRole("separator", { name: "拖拽输入框上边框调整高度" }).boundingBox();
    await page.mouse.move(x + width / 2, y + 4);
    await page.mouse.down();
    await page.mouse.move(x + width / 2, y + 4 + by, { steps: 4 });
    await page.mouse.up();
  };
  await drag(-60);
  expect(await height()).toBe(124);
  await box.fill("一行");
  expect(await height()).toBe(124);
  await box.fill(Array(10).fill("行").join("\n"));
  const grown = await height();
  expect(grown).toBeGreaterThan(200);
  await drag(30);
  expect(await height()).toBe(grown);
  await box.fill("");
  expect(await height()).toBe(124);
});

test("a name two members have, typed by hand: 发送 asks which of them, and the one chosen is called", async ({ people }) => {
  const name = `小暖${uniq(3)}`;
  const { ann, cy, groupId, page, box, chat } = await inGroup(people, DESK, { sameName: name });
  const stored = async () => (await (await ann.request.get(`/api/conversations/${groupId}/messages`)).json()).messages.at(-1);
  await box.focus();
  await page.keyboard.insertText(`@${name} 你呢`);
  await page.keyboard.press("Enter");
  const list = page.getByRole("listbox", { name: "选择要提及的成员" });
  await expect(list.locator(".mention-heading")).toHaveText(`这里有 2 个“${name}”，选一个`);
  await expect(list.getByRole("option")).toHaveCount(2);
  await expect(box).toHaveValue(`@${name} 你呢`);
  await list.getByRole("option").filter({ hasText: `@${cy.handle}` }).click();
  await expect(box).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(messagesWith(chat, "你呢")).toHaveCount(1);
  await expect.poll(async () => (await stored())?.mentions).toEqual([{ id: cy.id, start: 0, length: name.length + 1 }]);

  // Not chosen: the next 发送 sends the words as they stand.
  await page.keyboard.insertText(`@${name} 随便谁`);
  await page.keyboard.press("Enter");
  await expect(list).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(messagesWith(chat, "随便谁")).toHaveCount(1);
});
