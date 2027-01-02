// The phone, in a touch browser (375×812 and 402×874, `pointer: coarse`, `hover: none`): the tab bar at the bottom, fields
// that cannot make iOS zoom, the viewer inside the screen, a picture in its own shape, Back and reload in a conversation.
// What only an iPhone can show (the focus zoom itself, the safe areas, the edge swipe) is listed in the lane's report.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, createGroupApi, sendApi, uniq } from "./support/accounts.mjs";
import { agentApi } from "./support/tools.mjs";
import { chatPane, chooseModelUi, composer, createAgentUi, expectStored, goTo, listRow, messageList, openAgentDetail, openChat, openGroupProfile, pickAvatarUi, sendFile } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { png } from "./support/files.mjs";
import { polishShot } from "./support/shots.mjs";
import { finger } from "./support/touch.mjs";

const PHONE = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const BIG_PHONE = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const bar = (page) => page.getByRole("navigation", { name: "主导航" });
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const picture = (name, width, height) => ({ name, mimeType: "image/png", buffer: png(width, height) });

test("Return on a phone grows the box and the button sends both lines together", async ({ people }) => {
  const ann = await people.member("a", { contextOptions: PHONE });
  const bo = await people.member("b");
  await befriend(ann, bo);
  const chat = await openChat(ann.page, bo.displayName);
  const box = composer(chat);
  await expect(chat.locator(".composer-hint")).toHaveCount(0);
  const height = async () => (await box.boundingBox()).height;
  await box.fill("1");
  const oneLine = await height();
  await box.fill("1\n2");
  expect(await height()).toBeGreaterThan(oneLine);
  await box.fill("1");
  // A real key: filling two lines at once would pass even if the composer intercepted Return and sent the first.
  await box.press("Enter");
  await box.press("2");
  expect((await box.inputValue()) === "1\n2").toBe(true);
  expect(await height()).toBeGreaterThan(oneLine);
  await expect(box).toHaveAttribute("enterkeyhint", "enter");
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  await expectStored(chat, "1\n2");
  await expect(box).toHaveValue("");
  expect(await height()).toBe(oneLine);
});

/** The font sizes of every field that is on the page now and could take the keyboard. */
const fieldSizes = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("input, textarea, select, [contenteditable]")]
      .filter((el) => !["checkbox", "radio", "range", "file", "hidden"].includes(el.type) && el.getClientRects().length > 0)
      .map((el) => ({ what: `${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ""}`, size: parseFloat(getComputedStyle(el).fontSize) })),
  );

test("the rail is a tab bar along the bottom on the top-level lists and is gone inside a conversation", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  const dm = await befriend(ann, bo);
  const page = ann.page;
  await sendApi(bo, dm, "你好呀");

  await expect(bar(page)).toBeVisible();
  const frame = await bar(page).boundingBox();
  expect(frame.x).toBe(0);
  expect(frame.width).toBe(375);
  expect(frame.y + frame.height).toBeGreaterThanOrEqual(812 - 1);
  expect(frame.height).toBeGreaterThanOrEqual(44);
  const entries = bar(page).getByRole("button");
  await expect(entries).toHaveCount(4);
  for (const entry of await entries.all()) expect((await entry.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await expect(bar(page).getByRole("button", { name: /^消息/ })).toHaveAttribute("aria-current", "page");
  // The unread badge, on 消息.
  await expect(bar(page).locator(".badge")).toHaveText("1");
  // No left rail: the list starts at the left edge.
  expect((await page.locator(".list-col").boundingBox()).x).toBe(0);
  expect(await noSideways(page)).toBe(true);
  await polishShot(page, "mobile-tabbar-list");

  await bar(page).getByRole("button", { name: "通讯录" }).click();
  await expect(bar(page)).toBeVisible();
  await polishShot(page, "mobile-tabbar-contacts");
  await bar(page).getByRole("button", { name: "Agent" }).click();
  await expect(page.getByRole("heading", { name: "Agent" }).first()).toBeVisible();
  await polishShot(page, "mobile-tabbar-agents");
  await bar(page).getByRole("button", { name: "设置" }).click();
  await expect(page.locator(".settings-me")).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await polishShot(page, "mobile-tabbar-settings");

  // Into a conversation: no bar; the composer is at the bottom of the screen; back returns to the list with the bar.
  await bar(page).getByRole("button", { name: /^消息/ }).click();
  const chat = await openChat(page, bo.displayName);
  await expect(bar(page)).toHaveCount(0);
  const composerBox = await chat.getByRole("textbox", { name: "消息内容" }).boundingBox();
  expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(812);
  await polishShot(page, "mobile-tabbar-chat");
  await chat.getByRole("button", { name: "返回列表" }).click();
  await expect(bar(page)).toBeVisible();
  await expect(listRow(page, bo.displayName).first()).toBeVisible();

  // A settings page is a pushed page: no bar.
  await bar(page).getByRole("button", { name: "设置" }).click();
  await page.getByText("模型供应商", { exact: true }).first().click();
  await expect(bar(page)).toHaveCount(0);
});

test("a wide screen keeps the rail on the left (the same page at 1280 and at tablet width)", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 860 });
    const frame = await bar(page).boundingBox();
    expect(frame.x).toBe(0);
    expect(frame.height).toBeGreaterThan(400);
    expect(frame.width).toBeLessThan(100);
  }
});

test("nothing scrolls sideways from 320 to 430", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  for (const width of [320, 360, 375, 402, 430]) {
    await ann.page.setViewportSize({ width, height: 800 });
    expect(await noSideways(ann.page), `${width}px`).toBe(true);
    expect((await bar(ann.page).boundingBox()).width).toBe(width);
  }
});

test("a phone of 360 at 200 %: a group's messages keep their room, and what can be done with an unsent one, or on the group's page, stands inside the page", async ({ people }) => {
  // (The browser's own zoom, not a pinch: the page is laid out in half the pixels.)
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 180, height: 390 }, hasTouch: true, deviceScaleFactor: 4 } });
  const others = [await people.member("Bo", { open: false }), await people.member("Cy", { open: false })];
  for (const other of others) await befriend(ann, other);
  const title = `山${uniq(4)}`;
  await createGroupApi(ann, others, title);
  const page = ann.page;
  const chat = await openChat(page, title);
  expect(await noSideways(page)).toBe(true);
  expect((await messageList(chat).boundingBox()).height).toBeGreaterThan(100);
  await page.route("**/api/conversations/*/messages", (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "rate_limited" }) }) : route.continue());
  await composer(chat).fill("早上八点见");
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  const again = await messageList(chat).getByRole("button", { name: "重试" }).boundingBox();
  const away = await messageList(chat).getByRole("button", { name: "删除" }).boundingBox();
  for (const box of [again, away]) expect(box.x + box.width).toBeLessThanOrEqual(180);
  expect(away.y).toBeGreaterThanOrEqual(again.y + again.height);
  const about = await openGroupProfile(page, title);
  for (const button of await about.getByRole("button").all()) {
    const box = await button.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(180);
  }
  // Everybody, to take one of them out: a name has room for more than one letter to a line, and 移出 is not on top of it.
  await about.getByRole("button", { name: "移出成员" }).click();
  const line = page.getByRole("dialog", { name: "移出成员" }).getByRole("listitem").filter({ hasText: others[0].displayName });
  const name = await line.locator("strong").boundingBox();
  const out = await line.getByRole("button", { name: `移出${others[0].displayName}` }).boundingBox();
  expect(name.width).toBeGreaterThanOrEqual(32);
  expect(out.y >= name.y + name.height || out.x >= name.x + name.width, JSON.stringify({ name, out })).toBe(true);
});

test("a phone of 360 at 200 %: the first steps of a new account hold their words", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 180, height: 390 }, hasTouch: true, deviceScaleFactor: 4 } });
  const button = ann.page.getByRole("button", { name: "创建我的第一个 Agent" });
  await expect(button).toBeVisible();
  const { words, box } = await button.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const inside = ({ left, right, top, bottom }) => ({ left, right, top, bottom });
    return { words: inside(range.getBoundingClientRect()), box: inside(node.getBoundingClientRect()) };
  });
  expect([words.left >= box.left, words.right <= box.right, words.top >= box.top, words.bottom <= box.bottom, box.right <= 180], JSON.stringify({ words, box })).toEqual([true, true, true, true, true]);
});

test("every field is 16px or more on a touch screen, so iOS does not zoom in; and a tap leaves no hover behind", async ({ people }) => {
  const context = await people.newContext(PHONE);
  const login = await people.watchedPage(context, "visitor");
  await login.goto("/signin");
  const email = login.getByLabel(/邮箱|电子邮件/).first();
  await email.focus();
  expect((await fieldSizes(login)).length).toBeGreaterThan(1);
  for (const field of await fieldSizes(login)) expect(field.size, field.what).toBeGreaterThanOrEqual(16);
  await polishShot(login, "mobile-login-375");

  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  await befriend(ann, bo);
  const page = ann.page;
  for (const field of await fieldSizes(page)) expect(field.size, `list: ${field.what}`).toBeGreaterThanOrEqual(16);
  const chat = await openChat(page, bo.displayName);
  await chat.getByRole("textbox", { name: "消息内容" }).focus();
  await chat.getByRole("button", { name: "搜索本会话" }).click();
  const sizes = await fieldSizes(page);
  expect(sizes.length).toBeGreaterThanOrEqual(2);
  for (const field of sizes) expect(field.size, `chat: ${field.what}`).toBeGreaterThanOrEqual(16);
  await chat.getByRole("textbox", { name: "消息内容" }).focus();
  await polishShot(page, "mobile-chat-composer-375");
  // The mirror of the composer lays out like its box.
  expect(await page.evaluate(() => [getComputedStyle(document.querySelector(".composer textarea")).fontSize, getComputedStyle(document.querySelector(".composer-mirror")).fontSize])).toEqual(["16px", "16px"]);
  // Hints for a keyboard are not shown on a touch screen.
  await expect(page.getByText("Shift+Enter")).toHaveCount(0);

  // The letter of the fallback avatar sits in the middle (a grid, not a block at the top left).
  expect(await page.evaluate(() => getComputedStyle(document.querySelector(".avatar-img.avatar-fallback")).display)).toBe("grid");

  // No hover on a screen without one: a pointer over a row leaves it unpainted.
  await chat.getByRole("button", { name: "返回列表" }).click();
  const row = listRow(page, bo.displayName).first();
  const before = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
  await row.hover();
  expect(await row.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(before);
  expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(false);
});

test("the settings page and the avatar dialog fit 375 and 402 wide; the help names a finger; 保存中… keeps its width", async ({ people }) => {
  for (const [options, label] of [[PHONE, "375"], [BIG_PHONE, "402"]]) {
    const ann = await people.member(`Ann${label}`, { contextOptions: options });
    const page = ann.page;
    await page.getByRole("button", { name: "设置" }).click();
    await page.getByText("我的资料", { exact: true }).first().click();
    await expect(page.getByRole("button", { name: "更换头像" })).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await polishShot(page, `mobile-settings-${label}`);
    const dialog = await pickAvatarUi(page, "更换头像", picture("p.png", 640, 480));
    await expect(dialog.getByText("拖动调整位置，双指或滑块缩放。")).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(options.viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(options.viewport.height);
    const save = dialog.getByRole("button", { name: "保存", exact: true });
    const width = (await save.boundingBox()).width;
    const reset = (await dialog.getByRole("button", { name: "重置" }).boundingBox()).x;
    await polishShot(page, `mobile-avatar-dialog-${label}`);
    // While it saves its label is longer; the button and its neighbours stay where they were.
    await page.route("**/api/me/avatar", async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.continue();
    });
    await save.click();
    const saving = dialog.getByRole("button", { name: "保存中…" });
    await expect(saving).toBeVisible(); // (the request is held for 600 ms: the state is there to be measured)
    expect(Math.abs((await saving.boundingBox()).width - width)).toBeLessThanOrEqual(1);
    expect(Math.abs((await dialog.getByRole("button", { name: "重置" }).boundingBox()).x - reset)).toBeLessThanOrEqual(1);
    await expect(dialog).toBeHidden();
  }
});

test("pictures keep their own shape; the viewer fits the screen with its bar and controls; the original opens under its name", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  await befriend(ann, bo);
  const page = ann.page;
  const chat = await openChat(page, bo.displayName);
  const long = `一张名字特别特别长的照片${"很长".repeat(25)}.png`;
  const pictures = [picture("竖.png", 300, 600), picture("横.png", 600, 300), picture("全景.png", 1000, 100), picture("长截图.png", 100, 1000), picture(long, 400, 300)];
  for (const item of pictures) await sendFile(page, bo.displayName, item, "选择图片或视频");

  const figureOf = (name) => chat.locator("figure.attachment-image").filter({ has: page.locator(`img[alt=${JSON.stringify(name)}]`) });
  const ratio = async (name) => {
    const box = await figureOf(name).boundingBox();
    return { box, ratio: box.width / box.height };
  };
  await expect.poll(async () => (await ratio("竖.png")).ratio).toBeCloseTo(0.5, 1);
  await expect.poll(async () => (await ratio("横.png")).ratio).toBeCloseTo(2, 1);
  expect((await ratio("全景.png")).ratio).toBeCloseTo(2.5, 1); // cut to 2.5:1
  expect((await ratio("长截图.png")).ratio).toBeCloseTo(0.4, 1); // cut to 1:2.5
  for (const item of pictures) {
    const { box } = await ratio(item.name);
    // (A panorama on a phone is 70% of the column wide, 201px: its 2.5:1 height of 80 is under the 96 floor, the width bound wins.)
    expect(Math.min(box.width, box.height), item.name).toBeGreaterThanOrEqual(item.name === "全景.png" ? 79 : 95);
    expect(box.height).toBeLessThanOrEqual(321);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  await polishShot(page, "mobile-thumbnails-375");

  // The viewer: the bar below the top edge, all three controls inside the screen, the name cut, the picture in the middle.
  await figureOf(long).getByRole("button").click();
  const viewer = page.getByRole("dialog");
  await expect(viewer).toBeVisible();
  await expect.poll(() => viewer.locator(".viewer-img").evaluate((img) => img.naturalWidth)).toBe(400);
  const inside = async (locator) => {
    const box = await locator.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375.5);
    expect(box.y + box.height).toBeLessThanOrEqual(812.5);
  };
  for (const name of ["关闭", `下载 ${long}`]) await inside(viewer.getByRole(name === "关闭" ? "button" : "link", { name }));
  await inside(viewer.locator(".viewer-bar"));
  expect(await viewer.locator(".viewer-name").evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis")).toBe(true);
  const img = await viewer.locator(".viewer-img").boundingBox();
  expect(Math.abs(img.x + img.width / 2 - 187.5)).toBeLessThanOrEqual(2);
  await polishShot(page, "mobile-viewer-375");

  await viewer.getByRole("button", { name: "关闭" }).click();
  await expect(viewer).toBeHidden();
});

test("Back: a conversation, the viewer over it, and a reload inside it", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  const tag = uniq(4);
  // Enough conversations that the list scrolls.
  const titles = [];
  for (let i = 1; i <= 16; i += 1) {
    const title = `群${String(i).padStart(2, "0")}-${tag}`;
    titles.push(title);
    await createGroupApi(ann, [bo, cy], title);
  }
  await page.reload();
  await expect(bar(page)).toBeVisible();
  const last = titles[0];
  const rows = page.locator(".list-col .rows");
  await expect(listRow(page, last).first()).toBeAttached();
  await rows.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const top = await rows.evaluate((el) => el.scrollTop);
  expect(top).toBeGreaterThan(100);

  // Into a conversation: an entry at its own address; Back returns to the list where it was.
  await listRow(page, last).first().click();
  const chat = chatPane(page, last);
  await expect(chat).toBeVisible();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
  await page.goBack();
  await expect(chat).toBeHidden();
  await expect(bar(page)).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  expect(Math.abs((await rows.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(2);

  // A picture, the viewer: Back closes the viewer and stays in the chat, Back again returns to the list.
  await listRow(page, last).first().click();
  await sendFile(page, last, picture("图.png", 80, 60), "选择图片或视频");
  await chat.getByRole("button", { name: "图.png" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(chat).toBeVisible();
  // (Closing it by hand leaves no entry behind: the next Back leaves the chat, not the viewer.)
  await chat.getByRole("button", { name: "图.png" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.goBack();
  await expect(chat).toBeHidden();
  await expect(bar(page)).toBeVisible();

  // Inside a conversation the page's own back button goes back too (no entry added), and a reload opens the conversation again.
  await listRow(page, last).first().click();
  await expect(chat).toBeVisible();
  await page.reload();
  await expect(chatPane(page, last)).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await page.goBack();
  await expect(bar(page)).toBeVisible();
});

/** A finger resting on `locator` for `ms`, then lifted. */
async function press(page, locator, ms) {
  const box = await locator.boundingBox();
  await finger(page, { x: box.x + Math.min(box.width / 2, 40), y: box.y + box.height / 2 }, { holdMs: ms });
}

test("a long-press on a bubble opens its menu: 回复 quotes it, 复制 copies the text; no 回复 is drawn under a bubble on touch", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { ...PHONE, permissions: ["clipboard-read", "clipboard-write"] } });
  const bo = await people.member("Bo");
  const dm = await befriend(ann, bo);
  await sendApi(bo, dm, "长按我试试");
  const page = ann.page;
  const chat = await openChat(page, bo.displayName);
  const bubble = chat.locator(".bubble", { hasText: "长按我试试" });
  await expect(bubble).toBeVisible();
  // Not drawn on touch (a 1px clipped box, there for a keyboard).
  expect((await chat.locator(".msg-action").first().boundingBox()).width).toBeLessThanOrEqual(1);

  // A short touch is a tap: nothing opens. The browser's own selection does not start on a held bubble.
  await press(page, bubble, 150);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await press(page, bubble, 700);
  const menu = page.getByRole("menu", { name: "消息操作" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["回复", "复制", "选择文字", "转发", "多选", "举报"]); // (Bo's message: someone else's ends its menu with 举报, migration 150)
  expect(await page.evaluate(() => window.getSelection().toString())).toBe("");
  const frame = await menu.boundingBox();
  expect(frame.x).toBeGreaterThanOrEqual(0);
  expect(frame.x + frame.width).toBeLessThanOrEqual(375);
  const composerTop = (await chat.locator(".composer").boundingBox()).y;
  expect(frame.y + frame.height).toBeLessThanOrEqual(composerTop);
  await polishShot(page, "mobile-bubble-menu");

  await menu.getByRole("menuitem", { name: "复制" }).click();
  await expect(page.locator(".toast")).toHaveText("已复制");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("长按我试试");

  await press(page, bubble, 700);
  await page.getByRole("menuitem", { name: "回复" }).click();
  await expect(chat.locator(".reply-chip")).toContainText("长按我试试");

  // A tap elsewhere closes an open menu.
  await press(page, bubble, 700);
  await expect(page.getByRole("menu")).toBeVisible();
  await page.mouse.click(10, 300);
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("the chat header is one row at 375 and at 320: back, picture, title, then search and menu, 44px each, nothing overlapping", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const title = `一行${uniq(4)}`;
  await createGroupApi(ann, [bo, cy], title);
  const page = ann.page;
  await page.reload();
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const chat = await openChat(page, title);
    const head = chat.locator(".chat-head");
    const parts = [
      head.getByRole("button", { name: "返回列表" }),
      head.locator(".chat-title"),
      head.getByRole("button", { name: "搜索本会话" }),
      head.getByRole("button", { name: "群资料" }),
    ];
    const boxes = [];
    for (const part of parts) boxes.push(await part.boundingBox());
    const middle = boxes[0].y + boxes[0].height / 2;
    for (const box of boxes) expect(Math.abs(box.y + box.height / 2 - middle), `${width}px: one row`).toBeLessThanOrEqual(30);
    for (const box of [boxes[0], boxes[2], boxes[3]]) expect(box.width).toBeGreaterThanOrEqual(43.5);
    // Left to right, no overlap (the picture's box is not counted: it is drawn smaller than its place).
    expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[2].x + 0.5);
    expect(boxes[2].x + boxes[2].width).toBeLessThanOrEqual(boxes[3].x + 0.5);
    expect(boxes[3].x + boxes[3].width).toBeLessThanOrEqual(width);
    expect(await noSideways(page)).toBe(true);
    if (width === 375) await polishShot(page, "mobile-chat-header-375");
    await chat.getByRole("button", { name: "返回列表" }).click();
  }
});

test("desktop: the 回复 button shows on hover and the right-click menu opens (on a link too: unit-tested)", async ({ people }) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo");
  const dm = await befriend(ann, bo);
  await sendApi(bo, dm, "右键我");
  const page = ann.page;
  const chat = await openChat(page, bo.displayName);
  const item = chat.getByRole("listitem").filter({ hasText: "右键我" });
  const button = item.locator(".msg-action");
  await expect(button).toHaveCSS("opacity", "0");
  await item.hover();
  await expect(button).toHaveCSS("opacity", "1");

  await item.locator(".bubble").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "消息操作" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["回复", "复制", "选择文字", "转发", "多选", "举报"]); // (Bo's message: someone else's ends its menu with 举报, migration 150)
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "复制" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  // The keyboard's own way to it, from the 回复 button of the message.
  await button.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
});

test("history at 375: group info and the details panel are pages; the viewer survives a rotation; Back walks them one by one", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const title = `页面${uniq(4)}`;
  await createGroupApi(ann, [bo, cy], title);
  const page = ann.page;
  await page.reload();
  // The page about a chat — 会话资料, and a group's 群资料, which has an address of its own — is a page like any other: Back closes it and shows
  // the chat. Closed by its own button it goes back too: the chat is the entry underneath, and Back from the chat is the list.
  const pageAbout = async (opened, name, url) => {
    for (const close of [() => page.goBack(), () => page.locator(".side-col").getByRole("button", { name: "关闭" }).click()]) {
      await opened.getByRole("button", { name }).click();
      await expect(page.getByRole("region", { name })).toBeVisible();
      await expect(page).toHaveURL(url);
      await close();
      await expect(page.locator(".side-col")).toHaveCount(0);
      await expect(opened).toBeVisible();
    }
  };
  await pageAbout(await openChat(page, bo.displayName), "会话资料", /\/chat\/[0-9a-f-]{36}$/);
  await page.goBack();
  await expect(bar(page)).toBeVisible();
  const chat = await openChat(page, title);
  await sendFile(page, title, picture("轮转.png", 120, 80), "选择图片或视频");
  await pageAbout(chat, "群资料", /\/chat\/[0-9a-f-]{36}\/info$/);

  // The viewer stays open while the phone turns (a width across 860px) and its entry is as it was.
  await chat.getByRole("button", { name: "轮转.png" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const entry = await page.evaluate(() => JSON.stringify(history.state));
  await page.setViewportSize({ width: 874, height: 402 });
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.setViewportSize({ width: 402, height: 874 });
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(history.state))).toBe(entry);
  await page.goBack();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(chat).toBeVisible();
  await page.goBack();
  await expect(chat).toBeHidden();
  await expect(bar(page)).toBeVisible();

  // Reload inside a chat and Back: one Back reaches the list, and another does not show the chat again.
  await listRow(page, title).first().click();
  await expect(chat).toBeVisible();
  await page.reload();
  await expect(chatPane(page, title)).toBeVisible();
  await page.goBack();
  await expect(bar(page)).toBeVisible();
  await expect(chatPane(page, title)).toBeHidden();
  await page.goBack().catch(() => {});
  await expect(chatPane(page, title)).toBeHidden();
});

test("history at 375: a new Agent ends in its chat and Back is the Agents list (the chat took the form's entry)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const page = ann.page;
  await bar(page).getByRole("button", { name: "Agent" }).click();
  await page.getByRole("button", { name: "创建 Agent" }).click();
  await expect(page).toHaveURL(/\/agents\/new$/);
  // The form's own back goes back (the Agents list is the entry below).
  await page.getByRole("button", { name: /^返回/ }).first().click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(bar(page)).toBeVisible();
  await createAgentUi(page, { name: `小新${uniq(3)}` });
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("region", { name: /^小新/ })).toBeVisible();
  // Back from its chat is the Agents list with the tab bar (the chat took the form's entry: history /agents → /chat/<id>): never the
  // empty form, and not the Agent's page, which the chat replaced.
  await page.goBack();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(bar(page)).toBeVisible();
  // Forward is the chat again.
  await page.goForward();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
});

test("the Agent form at 375 (the owner's layout, 2026-12-05): one column, the four setting cards closed until tapped, the bar above the home indicator never over the last field", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const page = ann.page;
  await bar(page).getByRole("button", { name: "Agent" }).click();
  await page.getByRole("button", { name: "创建 Agent" }).click();
  const form = page.getByRole("region", { name: "创建 Agent" });
  const titles = ["基本设置（必填）", "Agent 档案", "回复方式", "群聊", "记忆"];
  const boxes = [];
  for (const name of titles) boxes.push(await form.getByRole("region", { name, exact: true }).boundingBox());
  // One column, in this order, top to bottom.
  for (let i = 1; i < boxes.length; i += 1) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
  for (const name of ["回复方式", "群聊", "记忆"]) await expect(form.getByRole("button", { name, exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(form.getByLabel("私聊回复方式", { exact: true })).toBeHidden();
  // Each closed card says what it is set to, on one line under its title.
  await expect(form.locator(".form-card-head").filter({ hasText: "记忆" }).locator(".form-card-summary")).toHaveText("记忆：开 · 直接记");
  const summaryBox = await form.locator(".form-card-summary").first().boundingBox();
  expect(summaryBox.height).toBeLessThan(24);
  await form.getByRole("button", { name: "回复方式", exact: true }).tap();
  await expect(form.getByRole("button", { name: "回复方式", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(form.getByLabel("私聊回复方式", { exact: true })).toBeVisible();
  // Scrolled to the end: the last switch sits wholly above the bar, which is inside the screen.
  await form.getByRole("button", { name: "记忆", exact: true }).tap();
  const last = form.getByRole("switch", { name: "使用共用的“关于我”" });
  await page.locator(".main-col form").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const [lastBox, barBox] = [await last.locator("xpath=ancestor::div[contains(@class,'field')][1]").boundingBox(), await form.locator(".form-bar").boundingBox()];
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(barBox.y);
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(812);
  await expect(form.locator(".form-bar").getByRole("button", { name: "创建 Agent", exact: true })).toBeDisabled();
  await expect(form.locator(".form-bar [role='status']")).toContainText("名称");
  // The phone bar: the status line on its own row above; 取消 and the primary side by side across the width, the primary the wider.
  const [status, cancel, primary] = [
    await form.locator(".form-bar [role='status']").boundingBox(),
    await form.locator(".form-bar").getByRole("button", { name: "取消" }).boundingBox(),
    await form.locator(".form-bar").getByRole("button", { name: "创建 Agent", exact: true }).boundingBox(),
  ];
  expect(status.y + status.height).toBeLessThanOrEqual(cancel.y);
  expect(Math.abs(cancel.y - primary.y)).toBeLessThanOrEqual(1);
  expect(primary.width).toBeGreaterThan(cancel.width);
  expect(cancel.x - barBox.x).toBeLessThanOrEqual(16);
  expect(barBox.x + barBox.width - (primary.x + primary.width)).toBeLessThanOrEqual(16);
  expect(await noSideways(page)).toBe(true);
});

/** The Agent form's create page, opened at the window's present size; resolves with its region. */
async function openAgentCreate(page) {
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const form = page.getByRole("region", { name: "创建 Agent" });
  await expect(form.getByRole("region", { name: "回复方式", exact: true })).toBeVisible();
  return form;
}

/**
 * The Agent form's layout as drawn: the form's own content width, how many columns, the left column's share, and whatever does not fit
 * in a card (a select, a box, a switch row, a label, the read-only account name, a hint or a button of the 回顾 question reaching past
 * its card, a box whose text overflows it, a switch's label on more than one line, the form scrolling sideways).
 */
const formLayout = (page) =>
  page.locator("form.agent-form").evaluate((form) => {
    const style = getComputedStyle(form);
    const width = form.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const cols = [...form.querySelectorAll(".form-columns > .form-col")].map((c) => c.getBoundingClientRect());
    const twoColumns = cols.length === 2 && Math.abs(cols[0].top - cols[1].top) < 1 && cols[1].left >= cols[0].right;
    const misfits = [];
    const PARTS = ".select-trigger, .field input:not([type=checkbox]):not([type=file]), .switch-row > .check, .switch-row input[role=switch], .field-hint, .field > label, .field-label, .readonly, .memory-catch-up p, .memory-catch-up .btn";
    for (const card of form.querySelectorAll(".form-columns .form-card")) {
      const edge = card.getBoundingClientRect();
      const name = card.querySelector(".form-card-head, .form-card-title")?.textContent;
      for (const el of card.querySelectorAll(PARTS)) {
        const box = el.getBoundingClientRect();
        if (box.width === 0) continue;
        const what = `${name}: ${el.className || el.tagName} ${el.textContent.slice(0, 12)}`;
        if (box.left < edge.left - 0.5 || box.right > edge.right + 0.5) misfits.push(`${what} past the card`);
        if (el.matches("input, .select-trigger") && el.scrollWidth > el.clientWidth + 1) misfits.push(`${what} overflows`);
        if (el.matches(".switch-row > .check") && box.height > 32) misfits.push(`${what} on more than one line (${Math.round(box.height)}px)`);
      }
    }
    if (form.scrollWidth > form.clientWidth + 1) misfits.push("the form scrolls sideways");
    return { width, twoColumns, leftShare: cols.length === 2 ? cols[0].width / (cols[0].width + cols[1].width) : 1, misfits };
  });

/** Every setting it can show, shown: 主动参与群聊 on (话多话少 under it; the e2e site has a judgement model, so the switch is there). */
async function showEverySetting(form) {
  const proactive = form.getByRole("switch", { name: "主动参与群聊" });
  await expect(proactive, "the e2e site offers 主动参与群聊").toHaveCount(1);
  await proactive.check();
  await expect(form.getByLabel("话多话少", { exact: true })).toBeVisible();
}

/** A provider of `person`'s own (the model stub's address) with one model that thinks; resolves with the provider and the model's name. */
async function thinkingProvider(person) {
  const tag = uniq(6);
  const model = `think-${tag}`;
  const made = await person.request.post("/api/providers", {
    data: { name: `想${tag}`, protocol: "anthropic", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${tag}-not-real`, models: [{ name: model, reasoning: true }] },
  });
  expect(made.status(), await made.text()).toBe(201);
  return { provider: await made.json(), model };
}

/** The four thinking selects a model that thinks brings, with 主动参与 on: each is there before anything is measured. */
async function expectThinkingSelects(form) {
  for (const label of ["思考程度", "回复别人时的思考程度", "话多话少", "主动回复时的思考程度"]) await expect(form.getByLabel(label, { exact: true }), label).toBeVisible();
}

/** Widens the window 2px at a time from 1200 (a one-column form) until the form's own width reaches 720px; resolves with the layout then. */
async function widenToTwoColumns(page) {
  let layout = await formLayout(page);
  expect(layout.width).toBeLessThan(720);
  expect(layout.twoColumns).toBe(false);
  for (let width = 1200; width <= 1260 && !layout.twoColumns; width += 2) {
    await page.setViewportSize({ width, height: 900 });
    layout = await formLayout(page);
  }
  expect(layout.twoColumns, JSON.stringify(layout)).toBe(true);
  expect(layout.width).toBeGreaterThanOrEqual(720);
  expect(layout.width).toBeLessThan(722);
  return layout;
}

for (const width of [1280, 1440]) {
  test(`the Agent form at ${width}: two columns (the form's own width is 720px or more) — 基本设置 and Agent 档案 on the left (about 58%), the setting cards open on the right without heading buttons, every field fitting`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 900 } } });
    const page = ann.page;
    const form = await openAgentCreate(page);
    await showEverySetting(form);
    const layout = await formLayout(page);
    expect(layout.width).toBeGreaterThanOrEqual(720);
    expect(layout.twoColumns, JSON.stringify(layout)).toBe(true);
    expect(layout.leftShare).toBeGreaterThan(0.56);
    expect(layout.leftShare).toBeLessThan(0.61);
    expect(layout.misfits).toEqual([]);
    const box = (name) => form.getByRole("region", { name, exact: true }).boundingBox();
    const [basics, profile, reply] = [await box("基本设置（必填）"), await box("Agent 档案"), await box("回复方式")];
    expect(profile.y).toBeGreaterThanOrEqual(basics.y + basics.height);
    expect(reply.x).toBeGreaterThanOrEqual(basics.x + basics.width);
    expect(Math.abs(reply.y - basics.y)).toBeLessThanOrEqual(1);
    // Not a phone: no heading button, every card open.
    await expect(form.locator(".form-card-head button")).toHaveCount(0);
    await expect(form.getByLabel("私聊回复方式", { exact: true })).toBeVisible();
    await expect(form.getByRole("switch", { name: "使用共用的“关于我”" })).toBeVisible();
  });
}

test("the Agent form at its narrowest two columns (a 720px form): the right column (about 290px) still holds every select of a model that thinks, the number box and the switch rows", async ({ people }) => {
  test.skip(!canControlService, "needs the model stub as a provider's address");
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 1200, height: 900 } } });
  const page = ann.page;
  const { model } = await thinkingProvider(ann);
  const form = await openAgentCreate(page);
  await chooseModelUi(page, form, model);
  await showEverySetting(form);
  await expectThinkingSelects(form);
  // Widened 2px at a time from a one-column form until the form's own width reaches 720px (the window that gives it depends on the scrollbar).
  const layout = await widenToTwoColumns(page);
  await expectThinkingSelects(form);
  const right = await form.getByRole("region", { name: "群聊", exact: true }).boundingBox();
  expect(right.width).toBeGreaterThan(280);
  expect(right.width).toBeLessThan(300);
  expect(layout.misfits).toEqual([]);
  await expect(form.locator(".form-card-head button")).toHaveCount(0);
});

test("the Agent form at its narrowest two columns, editing: a 20-letter Latin name (群里谁可以叫…, …怎么称呼你, the 回顾 question), a 24-letter account name, the four thinking selects and the 回顾 question's buttons all stay inside their cards", async ({ people }) => {
  test.skip(!canControlService, "needs the model stub as a provider's address");
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 1200, height: 900 } } });
  const page = ann.page;
  const { provider, model } = await thinkingProvider(ann);
  // The widest valid name in one unbreakable run: twenty capital Ws. 记忆 saved off, so turning it on asks whether to look back.
  const name = "W".repeat(20);
  const namePart = `ag_${uniq(16)}_wide`;
  expect(namePart).toHaveLength(24);
  const created = await ann.request.post("/api/agents", {
    data: { namePart, name, persona: "你是一个乐于助人的助手。", model: { source: "provider", providerId: provider.id, model }, proactive: true, memory: false },
  });
  expect(created.status(), await created.text()).toBe(201);
  const detail = await openAgentDetail(page, name);
  await detail.getByRole("button", { name: /编辑/ }).click();
  const form = page.getByRole("region", { name: "编辑 Agent" });
  await expect(form.getByRole("region", { name: "记忆", exact: true })).toBeVisible();
  await expect(form.getByRole("switch", { name: "主动参与群聊" })).toBeChecked();
  await expectThinkingSelects(form);
  await expect(form.getByLabel(`群里谁可以叫${name}`, { exact: true })).toBeVisible();
  await expect(form.getByText(`${name}怎么称呼你`, { exact: true })).toBeVisible();
  await expect(form.locator(".readonly")).toContainText(namePart);
  const layout0 = await widenToTwoColumns(page);
  expect(layout0.misfits).toEqual([]);
  // 记忆 turned on: the question, by the Agent's name, with its two buttons, in the right column.
  await form.getByRole("switch", { name: "记忆" }).click();
  await expect(form.getByText(`关掉期间聊过的内容，要不要也让${name}回顾一下？`)).toBeVisible();
  for (const label of ["只记以后的", "也回顾一下"]) await expect(form.getByRole("button", { name: label, exact: true })).toBeVisible();
  const layout = await formLayout(page);
  expect(layout.twoColumns, JSON.stringify(layout)).toBe(true);
  expect(layout.misfits).toEqual([]);
});

test("the Agent form at 1000 (a narrow desktop window): one column, the setting cards open and not collapsible — only a phone has the heading buttons and summaries", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 1000, height: 900 } } });
  const page = ann.page;
  const form = await openAgentCreate(page);
  const layout = await formLayout(page);
  expect(layout.width).toBeLessThan(720);
  expect(layout.twoColumns).toBe(false);
  const titles = ["基本设置（必填）", "Agent 档案", "回复方式", "群聊", "记忆"];
  const boxes = [];
  for (const name of titles) boxes.push(await form.getByRole("region", { name, exact: true }).boundingBox());
  for (let i = 1; i < boxes.length; i += 1) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
  await expect(form.locator(".form-card-head button")).toHaveCount(0);
  await expect(form.locator(".form-card-summary")).toHaveCount(0);
  await expect(form.getByLabel("私聊回复方式", { exact: true })).toBeVisible();
  expect(layout.misfits).toEqual([]);
});

test("history at 1280: a conversation is an address, selecting another is a push, Back walks them; a link opens it", async ({ people }) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  await openChat(page, bo.displayName);
  const first = new URL(page.url()).pathname;
  expect(first).toMatch(/^\/chat\/[0-9a-f-]{36}$/);
  await listRow(page, cy.displayName).first().click();
  await expect(chatPane(page, cy.displayName)).toBeVisible();
  const second = new URL(page.url()).pathname;
  expect(second).not.toBe(first);
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe(first);
  await expect(chatPane(page, bo.displayName)).toBeVisible();
  await page.goForward();
  await expect(chatPane(page, cy.displayName)).toBeVisible();
  // A link (a cold start) opens it; the rail is there and there are no entries made up.
  const length = await page.evaluate(() => history.length);
  await page.reload();
  await expect(chatPane(page, cy.displayName)).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(length);
  const fresh = await ann.context.newPage();
  await fresh.goto(second);
  await expect(chatPane(fresh, cy.displayName)).toBeVisible();
});

test("a conversation I am not in: the address shows the list with the notice, at once", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = await ann.context.newPage();
  await page.goto("/chat/00000000-0000-4000-8000-0000000000ee");
  await expect(page.locator(".toast")).toHaveText("找不到这个会话，或你已不在其中");
  await expect(page).toHaveURL(/\/$/);
});

test("N1 at 1280: a section is its last address (消息 returns to the open chat, and says so); a plain / is the list with the empty pane; the details panel stays with its conversation", async ({ people }) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  await openChat(page, bo.displayName);
  const chatPath = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "会话资料" }).click();
  await expect(page.locator(".side-col")).toBeVisible();
  await goTo(page, "通讯录");
  expect(new URL(page.url()).pathname).toBe("/contacts");
  await expect(page.locator(".side-col")).toHaveCount(0);
  await goTo(page, "消息");
  expect(new URL(page.url()).pathname).toBe(chatPath);
  await expect(chatPane(page, bo.displayName)).toBeVisible();
  // The panel was part of the first conversation's address, not of the section: it is closed, and the next conversation does not inherit it.
  await expect(page.locator(".side-col")).toHaveCount(0);
  await page.getByRole("button", { name: "会话资料" }).click();
  await listRow(page, cy.displayName).first().click();
  await expect(chatPane(page, cy.displayName)).toBeVisible();
  await expect(page.locator(".side-col")).toHaveCount(0);
  // The address tells the truth: a reload of / shows the list and the empty pane, as the page was left at / only when it was.
  const fresh = await ann.context.newPage();
  await fresh.goto("/");
  await expect(fresh.getByText("选择一个会话开始聊天")).toBeVisible();
});

test("N1 at 390: a tab is its section's list — after creating an Agent, Back is the Agent list with the tab bar, and 消息 is the conversation list, not the new chat again", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { ...PHONE, viewport: { width: 390, height: 844 } } });
  const page = ann.page;
  const name = `导航${uniq(4)}`;
  await bar(page).getByRole("button", { name: "Agent" }).click();
  await expect(page).toHaveURL(/\/agents$/);
  // Creating lands in the Agent's chat, which takes the form's entry: no tab bar there (a conversation fills the screen).
  const chat = await createAgentUi(page, { name });
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
  const chatPath = new URL(page.url()).pathname;
  await expect(bar(page)).toHaveCount(0);
  // Back (the edge swipe on an iPhone) is the Agent list, not the form and not the Agent's page.
  await page.goBack();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(bar(page)).toBeVisible();
  // 消息 is the list of conversations with the tab bar; tapped again it stays there.
  for (let i = 0; i < 2; i += 1) {
    await bar(page).getByRole("button", { name: /^消息/ }).click();
    await expect(page).toHaveURL(/\/$/);
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(bar(page)).toBeVisible();
    await expect(listRow(page, name).first()).toBeVisible();
    await expect(chat).toBeHidden();
  }
  await expect(bar(page).getByRole("button", { name: /^消息/ })).toHaveAttribute("aria-current", "page");
  // The chat is one tap away, and its 返回列表 is the list again.
  await listRow(page, name).first().click();
  expect(new URL(page.url()).pathname).toBe(chatPath);
  await chat.getByRole("button", { name: "返回列表" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(bar(page)).toBeVisible();
  // The same from another tab: Agent, then 消息, is the list.
  await bar(page).getByRole("button", { name: "Agent" }).click();
  await bar(page).getByRole("button", { name: /^消息/ }).click();
  expect(new URL(page.url()).pathname).toBe("/");
  await expect(bar(page)).toBeVisible();
});

test("an avatar on a phone (390): the picker offers every picture; a GIF opens the adjust dialog at the first pick and is saved; a file that is no picture is refused where it cannot be missed", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { ...PHONE, viewport: { width: 390, height: 844 } } });
  const page = ann.page;
  await bar(page).getByRole("button", { name: "设置" }).click();
  await page.getByText("我的资料", { exact: true }).first().click();
  await expect(page.getByLabel("选择头像图片")).toHaveAttribute("accept", "image/*");
  await expect(page.locator(".avatar-editor .field-hint")).toHaveText("支持常见图片格式，不超过 20 MB；选好后可以拖动和缩放。");
  // A file that is no picture: the line under the buttons, and the notice (on screen, whatever the page's scroll).
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "更换头像", exact: true }).click();
  await (await chooser).setFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
  await expect(page.locator(".avatar-editor .field-msg")).toHaveText("这个文件不是图片，请换一张。");
  const toast = page.locator(".toast");
  await expect(toast).toHaveText("这个文件不是图片，请换一张。");
  const box = await toast.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await expect(page.getByRole("dialog", { name: "调整头像" })).toHaveCount(0);
  // A picture that was not on the old list (a 1 × 1 GIF): one pick opens the dialog, and its crop is saved.
  const gif = Buffer.from("R0lGODlhAQABAIAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
  const uploads = [];
  page.on("request", (r) => r.method() === "PUT" && r.url().includes("/avatar") && uploads.push(r.url()));
  const dialog = await pickAvatarUi(page, "更换头像", { name: "dot.gif", mimeType: "image/gif", buffer: gif });
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "头像已更新" })).toBeVisible();
  expect(uploads).toHaveLength(1);
  expect(await noSideways(page)).toBe(true);
});

test("N2 at 375: the add form of the providers is a page: Back is the list, Forward or another Add the typed form without its key, 不要了 an empty one", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const page = ann.page;
  await bar(page).getByRole("button", { name: "设置" }).click();
  await page.getByText("模型供应商", { exact: true }).first().click();
  await page.getByRole("button", { name: /添加供应商/ }).click();
  await expect(page).toHaveURL(/\/settings\/providers\/new$/);
  await page.getByLabel("名称").fill("草稿供应商");
  await page.getByLabel("密钥").fill("sk-draft-secret-1234567890");
  await page.goBack();
  await expect(page).toHaveURL(/\/settings\/providers$/);
  await expect(page.getByRole("button", { name: /添加供应商/ })).toBeVisible();
  await page.goForward();
  await expect(page.getByLabel("名称")).toHaveValue("草稿供应商");
  await expect(page.getByLabel("密钥")).toHaveValue("");
  const line = page.getByRole("status").filter({ hasText: "上次没保存的内容还在这里。密钥要重新填。" });
  await expect(line).toBeVisible();
  expect(page.url()).not.toContain("sk-draft");
  expect(await page.evaluate(() => JSON.stringify(history.state) + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain("sk-draft");
  await page.goBack();
  await page.getByRole("button", { name: /添加供应商/ }).click();
  await expect(page.getByLabel("名称")).toHaveValue("草稿供应商");
  await line.getByRole("button", { name: "不要了" }).click();
  await expect(page.getByLabel("名称")).toHaveValue("");
  await expect(line).toBeHidden();
});

test("profile-style headers at 320 and 375: the title keeps a sensible width (a long Latin name, a long CJK name), the actions wrap to a row of their own", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  const latin = "Wolfeschlegelsteinha";
  const cjk = "一个名字特别特别长的智能助手朋友";
  await createAgentUi(page, { name: latin });
  const groupTitle = `${cjk}${uniq(3)}`;
  await createGroupApi(ann, [bo, cy], groupTitle);
  await page.reload();

  // A list with the tab bar: waits for whichever of the tab bar and a chat's 返回列表 is on the page (the first paint after the reload is already the chat's), and goes back by the button.
  const toList = async () => {
    const back = page.getByRole("button", { name: "返回列表" });
    await expect(bar(page).or(back).first()).toBeVisible();
    if (!(await bar(page).isVisible())) await back.click();
    await expect(bar(page)).toBeVisible();
  };
  const check = async (header, what) => {
    const title = await header.locator("h2").first().boundingBox();
    expect(title.width, `${what}: the title column is not one letter wide`).toBeGreaterThanOrEqual(120);
    const actions = header.locator(".head-actions, .grow ~ *").first();
    if (await actions.count()) {
      const a = await actions.boundingBox();
      const apart = a.y >= title.y + title.height - 1 || a.x >= title.x + title.width - 1 || a.x + a.width <= title.x + 1;
      expect(apart, `${what}: actions do not overlap the title`).toBe(true);
    }
  };
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 800 });
    // An Agent's page (my own).
    await toList();
    await expect(bar(page)).toBeVisible();
    await bar(page).getByRole("button", { name: "Agent" }).click();
    await page.getByRole("button").filter({ hasText: latin }).first().click();
    await check(page.locator("section.page .profile-head").first(), `Agent page at ${width}`);
    expect(await noSideways(page)).toBe(true);
    await page.getByRole("button", { name: /^返回/ }).first().click();
    // Group info.
    await bar(page).getByRole("button", { name: /^消息/ }).click();
    // (On a phone a tab is its section's list: 消息 is the conversation list with the tab bar, never the chat that was open last.)
    await expect(page).toHaveURL(/\/$/);
    await expect(bar(page)).toBeVisible();
    const chat = await openChat(page, groupTitle);
    await chat.getByRole("button", { name: "群资料" }).click();
    const about = page.getByRole("region", { name: "群资料" });
    expect((await about.locator(".side-hero strong").boundingBox()).width, `the group's name at ${width}`).toBeGreaterThanOrEqual(120);
    expect(await noSideways(page)).toBe(true);
    await about.getByRole("button", { name: "关闭" }).click();
    await chat.getByRole("button", { name: "返回列表" }).click();
    // A contact's card, and my profile.
    await bar(page).getByRole("button", { name: "通讯录" }).click();
    await page.getByRole("button").filter({ hasText: bo.displayName }).first().click();
    await check(page.locator("section.page .profile-head").first(), `contact card at ${width}`);
    await page.getByRole("button", { name: /^返回/ }).first().click();
    await bar(page).getByRole("button", { name: "设置" }).click();
    await page.getByText("我的资料", { exact: true }).first().click();
    await check(page.locator("section.page .profile-head").first(), `my profile at ${width}`);
    await page.getByRole("button", { name: /^返回/ }).first().click();
    await bar(page).getByRole("button", { name: /^消息/ }).click();
  }
  await polishShot(page, "mobile-profile-header-320");
});

test("a quote draws the mention as @name, as the bubble does: the quoted message's mentions come with its preview", async ({ people }) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const title = `引用${uniq(4)}`;
  const g = await createGroupApi(ann, [bo, cy], title);
  const call = `@${cy.handle}`;
  await sendApi(ann, g, `${call} 你好`, [{ id: cy.id, start: 0, length: call.length }]);
  const page = bo.page;
  const chat = await openChat(page, title);
  const item = chat.getByRole("listitem").filter({ hasText: "你好" });
  await item.hover();
  await item.locator(".msg-action").click();
  await chat.getByRole("textbox", { name: "消息内容" }).fill("收到");
  await chat.getByRole("textbox", { name: "消息内容" }).press("Enter");
  const reply = chat.getByRole("listitem").filter({ hasText: "收到" });
  const quote = reply.locator("blockquote");
  await expect(quote).toContainText(`@${cy.displayName} 你好`);
  expect(await quote.textContent()).not.toContain(call);
  // A reload: the quote is drawn from the wire again (the quoted message need not be loaded for it).
  await page.reload();
  const again = chatPane(page, title);
  await expect(again.locator("blockquote").first()).toContainText(`@${cy.displayName} 你好`);
});

test("ui2 A: sign-in with the keyboard up (the window cut to 402×420): the focused field and 登录 are both on screen, the page stays put under the status bar", async ({ people }) => {
  const visitor = await people.stranger("Visitor");
  const context = await visitor.page.context().browser().newContext({ ...BIG_PHONE, locale: "zh-CN" });
  const page = await context.newPage();
  await page.goto("/signin");
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
  await polishShot(page, "ui2-signin-rest");
  await page.setViewportSize({ width: 402, height: 420 }); // (the keyboard takes the rest: the page is what is left)
  await page.getByLabel("密码", { exact: true }).focus();
  const inside = async (locator) => {
    const box = await locator.boundingBox();
    return box.y >= 0 && box.y + box.height <= 420;
  };
  expect(await inside(page.getByLabel("密码", { exact: true }))).toBe(true);
  expect(await inside(page.getByRole("button", { name: "登录", exact: true }))).toBe(true);
  // The document itself does not scroll (nothing slides under the status bar); the page layer does.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await polishShot(page, "ui2-signin-keyboard");
  await context.close();
});

test("ui2 B, C, F, M: the tab pages sit on the page itself, the detail pages scroll to their very bottom, one gutter, the group picture whole", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: BIG_PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  const title = `三人群${uniq(3)}`;
  await createGroupApi(ann, [bo, cy], title);
  await page.reload();
  // B: the list is not a panel of its own (no edge under the status bar).
  await expect(bar(page)).toBeVisible();
  expect(await page.locator(".list-col").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  await polishShot(page, "ui2-list");
  await goTo(page, "设置");
  await polishShot(page, "ui2-settings");
  const rows = page.locator(".list-col .row.slim");
  await expect(rows.first().locator("svg.row-chevron")).toBeVisible();
  // F: the list's text and a detail page's text start at the same x.
  const listX = await page.locator(".list-col .row.slim .row-name").first().evaluate((el) => el.getBoundingClientRect().left);
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  await expect(page.getByRole("region", { name: "记忆宫殿" })).toBeVisible();
  const pageX = await page.locator("section.page h2").first().evaluate((el) => el.getBoundingClientRect().left);
  expect(Math.abs(pageX - (await page.locator("section.page .back").evaluate((el) => el.getBoundingClientRect().left)))).toBeLessThanOrEqual(1);
  expect(pageX).toBeGreaterThanOrEqual(19);
  expect(listX - 20).toBeLessThanOrEqual(20); // (the row's own inner padding sits on the same 20px gutter plus its 17px: both start on the grid)
  // C: scrolled to the end, the last thing on the page is above the bottom edge and nothing is cut by a band under it.
  const scroller = page.locator("section.page .page-body");
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const metrics = await scroller.evaluate((el) => {
    const last = el.lastElementChild.getBoundingClientRect();
    return { bottomOfScroller: el.getBoundingClientRect().bottom, lastBottom: last.bottom, viewport: window.innerHeight, pad: parseFloat(getComputedStyle(el).paddingBottom) };
  });
  expect(metrics.bottomOfScroller).toBeGreaterThanOrEqual(metrics.viewport - 1); // (the scroller runs to the screen's bottom: no band under it)
  expect(metrics.lastBottom).toBeLessThanOrEqual(metrics.bottomOfScroller);
  expect(metrics.pad).toBeGreaterThanOrEqual(28);
  await polishShot(page, "ui2-memory-bottom");
  await page.getByRole("button", { name: /^返回/ }).first().click();
  // M: the composite picture in the header has its three members inside its own box.
  const chat = await openChat(page, title);
  const box = await chat.locator(".chat-head .group-avatar").boundingBox();
  for (const member of await chat.locator(".chat-head .group-avatar > .avatar").all()) {
    const m = await member.boundingBox();
    expect(m.x).toBeGreaterThanOrEqual(box.x - 2);
    expect(m.y).toBeGreaterThanOrEqual(box.y - 2);
    expect(m.x + m.width).toBeLessThanOrEqual(box.x + box.width + 2);
    expect(m.y + m.height).toBeLessThanOrEqual(box.y + box.height + 2);
  }
  await polishShot(page, "ui2-group-header");
});

test("ui2 H, I, J, N, O: deleted Agents behind one entry and quiet in the list, the providers page and the usage page on a phone, a long group title on two lines", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: BIG_PHONE });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const page = ann.page;
  const names = [`小查${uniq(3)}`, `小搜${uniq(3)}`];
  // (With no model: no hello, so the usage page below has nothing charged to show.)
  for (const name of names) await agentApi(ann, { name, model: null });
  await page.reload();
  // Delete one of them on its page.
  await goTo(page, "Agent");
  await page.getByRole("button").filter({ has: page.getByText(names[0], { exact: true }) }).first().click();
  await page.getByRole("button", { name: "删除 Agent" }).click();
  await page.getByRole("dialog", { name: `删除${names[0]}` }).getByRole("button", { name: "确认删除" }).click();
  await expect(page.getByRole("status").filter({ hasText: `已删除${names[0]}` })).toBeVisible();
  // H: the Agent tab lists the live one and one entry 已删除（1）; it opened itself on the deleted Agent's page and stays as it was left.
  await page.getByRole("button", { name: /^返回/ }).first().click();
  await expect(bar(page)).toBeVisible();
  const entry = page.getByRole("button", { name: "已删除（1）" });
  await expect(entry).toHaveAttribute("aria-expanded", "true");
  await polishShot(page, "ui2-agents-expanded");
  await entry.click();
  await expect(entry).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".list-col .row-name", { hasText: names[0] })).toHaveCount(0);
  await expect(page.locator(".list-col .row-name", { hasText: names[1] })).toHaveCount(1);
  await polishShot(page, "ui2-agents-collapsed");
  // The entry stays where it is: pressed again, the deleted Agent opens BELOW it (the entry does not jump down the list); a second press closes it.
  const entryAt = await entry.boundingBox();
  await entry.click();
  const deletedRow = page.locator(".list-col .row-name", { hasText: names[0] });
  await expect(deletedRow).toHaveCount(1);
  expect(Math.abs((await entry.boundingBox()).y - entryAt.y)).toBeLessThanOrEqual(1);
  expect((await deletedRow.boundingBox()).y).toBeGreaterThan(entryAt.y);
  await entry.click();
  await expect(deletedRow).toHaveCount(0);
  // From the keyboard: Space opens them below it and Enter closes them, the focus on the entry all along.
  await entry.focus();
  await page.keyboard.press("Space");
  await expect(entry).toHaveAttribute("aria-expanded", "true");
  await expect(deletedRow).toHaveCount(1);
  await expect(entry).toBeFocused();
  expect(Math.abs((await entry.boundingBox()).y - entryAt.y)).toBeLessThanOrEqual(1);
  expect((await deletedRow.boundingBox()).y).toBeGreaterThan(entryAt.y);
  await page.keyboard.press("Enter");
  await expect(entry).toHaveAttribute("aria-expanded", "false");
  await expect(deletedRow).toHaveCount(0);
  await expect(entry).toBeFocused();
  // O: the message list — the deleted Agent's conversation: one chip, muted, no badge.
  await goTo(page, "消息");
  const row = page.locator(".list-col .row", { hasText: names[0] });
  await expect(row.locator(".tag")).toHaveText(["已删除"]);
  await expect(row).toHaveClass(/quiet/);
  await expect(row.locator(".badge")).toHaveCount(0);
  await polishShot(page, "ui2-chats-quiet");
  // I, J: the providers page and the usage page on a phone.
  await goTo(page, "设置");
  await page.getByRole("button", { name: /模型供应商/ }).click();
  await expect(page.getByRole("heading", { name: "模型供应商", level: 2 })).toBeVisible();
  const actions = await page.locator("section.page .head-actions").boundingBox();
  const lead = await page.locator("section.page .profile-head p.muted").boundingBox();
  expect(actions.y).toBeGreaterThanOrEqual(lead.y + lead.height - 1); // (the button has a row of its own, below the text)
  expect(lead.width).toBeGreaterThan(402 * 0.8);
  await polishShot(page, "ui2-providers");
  await page.getByRole("button", { name: /^返回/ }).first().click();
  await page.getByRole("button", { name: /用量与余额/ }).click();
  await expect(page.getByRole("heading", { name: "用量与余额", level: 2 })).toBeVisible();
  await expect(page.locator("section.page")).not.toContainText(/\d\.\d{3,}/); // (no long decimals anywhere)
  await expect(page.locator(".toast")).toHaveCount(0); // (an earlier notice is gone: nothing covers the last paragraph)
  await polishShot(page, "ui2-usage");
  await page.getByRole("button", { name: /^返回/ }).first().click();
  // N: a long group title takes two lines, the controls stay.
  const title = `一个名字特别特别长的三人群聊${uniq(3)}`;
  await createGroupApi(ann, [bo, cy], title);
  await page.reload();
  const chat = await openChat(page, title);
  const h2 = await chat.locator(".chat-head h2").boundingBox();
  expect(h2.height).toBeGreaterThan(30); // (two lines)
  for (const control of ["搜索本会话", "群资料"]) expect((await chat.getByRole("button", { name: control }).boundingBox()).height).toBeGreaterThanOrEqual(44);
  await polishShot(page, "ui2-long-title-header");
});

test("ui2 I1: the loading line and the crash fallback are centred on the layer, at 402 and at desktop width", async ({ people }) => {
  for (const [label, viewport, options] of [["402", { width: 402, height: 874 }, BIG_PHONE], ["desktop", { width: 1280, height: 800 }, {}]]) {
    const ann = await people.member(`Ann${label}`, { contextOptions: { ...options, viewport }, open: false });
    // Loading: the first answer of /api/me never comes.
    const loading = await ann.context.newPage();
    await loading.route("**/api/me", () => {});
    await loading.goto("/");
    const line = loading.getByRole("status").filter({ hasText: "正在加载" });
    await expect(line).toBeVisible();
    const box = await line.boundingBox();
    expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(8);
    expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(40);
    await polishShot(loading, `ui2-loading-${label}`);
    await loading.close();
    // The crash fallback: the shell's chunk cannot be fetched (twice: the page may reload itself once for a stale chunk).
    const broken = await ann.context.newPage();
    await broken.addInitScript(() => sessionStorage.setItem("stale-chunk-reload", String(Date.now())));
    await broken.route("**/assets/AppShell-*.js", (route) => route.abort());
    await broken.goto("/");
    const alert = broken.getByRole("alert").filter({ hasText: "没能打开，请检查网络后重新加载" });
    await expect(alert).toBeVisible();
    const stack = await broken.locator(".auth-stack").boundingBox();
    expect(Math.abs(stack.x + stack.width / 2 - viewport.width / 2)).toBeLessThan(8);
    expect(Math.abs(stack.y + stack.height / 2 - viewport.height / 2)).toBeLessThan(40);
    // The message above the button, not beside it.
    expect((await broken.getByRole("button", { name: "重新加载" }).boundingBox()).y).toBeGreaterThan((await alert.boundingBox()).y);
    await polishShot(broken, `ui2-crash-${label}`);
    await broken.close();
  }
});
