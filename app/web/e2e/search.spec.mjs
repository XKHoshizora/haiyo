// Global search finds a Chinese fragment in an older message and jumps to it; in-conversation search hides the
// list while its results show and gives it back where it was (at the newest messages, or scrolled up); its presses find
// pictures, files, links, a day and a member's words.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, createGroupApi, sendApi, uniq } from "./support/accounts.mjs";
import { storeOneFile, uploadApi } from "./support/albums.mjs";
import { canControlService } from "./support/control.mjs";
import { png, randomFile } from "./support/files.mjs";
import { withDatabase } from "./support/words.mjs";
import { chatPane, expectStored, hitFor, messageList, messagesWith, openChat, scrollState, searchEverywhere, sendText } from "./support/app.mjs";

const HAN = "春夏秋冬山水风云花月星河林海雪雨松竹梅兰江湖日光";
/** Chinese characters no other test writes: the fragment is found only where this test put it. */
const hanTag = (n = 4) => Array.from({ length: n }, () => HAN[Math.floor(Math.random() * HAN.length)]).join("");

/** Ann and Bo with `target` followed by `count` more messages (so the target is older than the first load holds). */
async function chatWithHistory(people, target, count) {
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo", { open: false });
  const conversationId = await befriend(ann, bo);
  if (target) await sendApi(bo, conversationId, target);
  for (let i = 1; i <= count; i += 1) await sendApi(i % 2 ? ann : bo, conversationId, `填充消息 第${i}条，只是为了让历史变长一些`);
  ann.page = await people.openApp(ann);
  bo.page = await people.openApp(bo);
  return { ann, bo };
}

test("global search finds a Chinese fragment in an older message and jumps to it", async ({ people }) => {
  const han = hanTag();
  const target = `周末一起去${han}爬山吧，记得带水`;
  const fragment = `去${han}爬山`;
  const { ann, bo } = await chatWithHistory(people, target, 45);

  await searchEverywhere(ann.page, fragment);
  const hit = hitFor(ann.page, fragment);
  await expect(hit).toHaveCount(1);
  await expect(hit).toContainText(bo.displayName);
  await hit.click();

  const chat = chatPane(ann.page, bo.displayName);
  await expect(chat).toBeVisible();
  await expect(messagesWith(chat, target)).toBeInViewport();
});

test("a search goes on by itself from where the service stopped, says how many lines a chat has once it has looked at all, and closed it asks no more", async ({ people }) => {
  const word = hanTag(6);
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo", { open: false });
  const conversationId = await befriend(ann, bo);
  for (const n of [1, 2, 3]) {
    await sendApi(bo, conversationId, `${word} 第${n}条`);
    await sendApi(ann, conversationId, "填充消息");
  }
  ann.page = await people.openApp(ann);
  // The service stops after one, as it does after two seconds of a long history; each answer waits to be let through.
  const waiting = [];
  let asked = 0;
  await ann.page.route("**/api/search?*", async (route) => {
    asked += 1;
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "1");
    await new Promise((go) => waiting.push(go));
    await route.continue({ url: url.toString() }).catch(() => {}); // (The page may have ended the request meanwhile.)
  });
  const answer = async (n) => {
    await expect.poll(() => waiting.length).toBe(1);
    expect(asked).toBe(n);
    waiting.shift()();
  };
  const hits = ann.page.getByRole("button").filter({ hasText: word });
  const looking = ann.page.getByText("正在往前找，已找到 今天");
  const goOn = ann.page.getByRole("button", { name: "继续向更早的记录搜索" });

  await searchEverywhere(ann.page, word);
  await answer(1);
  await expect(hits).toHaveText([/第3条/]);
  await expect(looking).toBeVisible();
  await expect(goOn).toHaveCount(0);
  await expect(hits).not.toContainText("3 条");
  const place = await hits.first().boundingBox();
  await answer(2);
  await answer(3);
  await expect.poll(async () => waiting.length > 0 || !(await looking.isVisible())).toBe(true);
  // (Behind the first of them the service has one more look, at what is left.)
  if (await looking.isVisible()) await answer(4);
  await expect(looking).toHaveCount(0);
  await expect(goOn).toHaveCount(0);
  // One row for the chat, where it stood: its newest line, and now how many there are. A tap opens the chat's own results.
  await expect(hits).toHaveText([/3 条.*第3条/s]);
  expect(await hits.first().boundingBox()).toEqual(place);
  await hits.first().click();
  const chat = chatPane(ann.page, bo.displayName);
  await expect(chat.getByRole("textbox", { name: "在本会话中搜索" })).toHaveValue(word);
  await expect(chat.getByRole("list", { name: "搜索结果" }).getByRole("button")).toHaveText([/第3条/, /第2条/, /第1条/]);

  // Another search, closed while it goes on.
  await searchEverywhere(ann.page, `${word} 第`);
  const before = asked;
  await expect.poll(() => asked).toBe(before + 1);
  await searchEverywhere(ann.page, "");
  waiting.shift()();
  await ann.page.waitForTimeout(1500);
  expect(asked).toBe(before + 1);
});

test("closing in-conversation search keeps the list where it was: at the newest message, or scrolled up", async ({ people }) => {
  const { ann, bo } = await chatWithHistory(people, null, 45);
  await openChat(bo.page, ann.displayName);
  const chat = await openChat(ann.page, bo.displayName);
  const search = chat.getByRole("textbox", { name: "在本会话中搜索" });
  const results = chat.getByRole("list", { name: "搜索结果" });
  await expect.poll(async () => (await scrollState(chat)).fromBottom).toBeLessThanOrEqual(1);

  // At the newest message: a message that arrives while the results cover the list is shown on return.
  await chat.getByRole("button", { name: "搜索本会话" }).click();
  await search.fill("填充消息");
  await expect(results.getByRole("button").first()).toBeVisible();
  await expect(messageList(chat)).toBeHidden();
  const late = `搜索时到的新消息 ${uniq(4)}`;
  await sendText(bo.page, ann.displayName, late);
  await chat.getByRole("button", { name: "关闭会话搜索" }).click();
  await expectStored(chat, late);
  await expect.poll(async () => (await scrollState(chat)).fromBottom).toBeLessThanOrEqual(1);

  // Scrolled up: the same position afterwards.
  const top = await messageList(chat).evaluate(
    (list) =>
      new Promise((resolve) => {
        list.addEventListener("scroll", () => resolve(list.scrollTop), { once: true });
        list.scrollTop = Math.floor((list.scrollHeight - list.clientHeight) / 2);
      }),
  );
  expect(top).toBeGreaterThan(200);
  await chat.getByRole("button", { name: "搜索本会话" }).click();
  await search.fill("第1条");
  await expect(results.getByRole("button").first()).toBeVisible();
  await chat.getByRole("button", { name: "关闭会话搜索" }).click();
  await expect(messageList(chat)).toBeVisible();
  await expect.poll(async () => Math.abs((await scrollState(chat)).top - top)).toBeLessThanOrEqual(1);
});

test.describe("finding things in a chat", () => {
  test.skip(!canControlService, "gives messages earlier days in the local suite's database");

  const now = new Date();
  /** 10:00 (the suite's time zone) on `day` of the month before this one. */
  const lastMonth = (day) => new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, day, 2));
  const lastMonthsName = `${lastMonth(5).getFullYear()}年${lastMonth(5).getMonth() + 1}月`;
  const sentAt = (conversationId, upTo, date) =>
    withDatabase((client) => client.query("update messages set created_at = $3 where conversation_id = $1 and seq <= $2 and created_at > $3", [conversationId, upTo, date]));

  /** What `sender` sent as one file; resolves with its seq. */
  const file = async (sender, conversationId, name, mimeType, buffer) => storeOneFile(sender, conversationId, await uploadApi(sender, conversationId, { name, mimeType, buffer }));

  /** Last month's 5th and 20th with a picture each, more since than a chat loads at first, and today a picture and a document. */
  async function fill(ann, bo, conversationId) {
    // (From the newest day to the oldest: each takes everything up to its last message.)
    await sendApi(bo, conversationId, "五号出发，路线在 https://example.com/route 这里");
    const fifth = await file(bo, conversationId, "山.png", "image/png", png(640, 400));
    await sendApi(ann, conversationId, "二十号的早安");
    const twentieth = await file(ann, conversationId, "海.png", "image/png", png(400, 640));
    for (let i = 1; i <= 55; i += 1) await sendApi(i % 2 ? ann : bo, conversationId, `填充消息 第${i}条，只是为了让历史变长一些`);
    await file(bo, conversationId, "行程.pdf", "application/pdf", randomFile(900));
    await file(bo, conversationId, "雪.png", "image/png", png(500, 500));
    await sentAt(conversationId, twentieth, lastMonth(20));
    await sentAt(conversationId, fifth, lastMonth(5));
  }

  async function filledChat(people, contextOptions) {
    const ann = await people.member("Ann", { open: false, contextOptions });
    const bo = await people.member("Bo", { open: false });
    const conversationId = await befriend(ann, bo);
    await fill(ann, bo, conversationId);
    const page = await people.openApp(ann);
    const chat = await openChat(page, bo.displayName);
    await chat.getByRole("button", { name: "搜索本会话" }).click();
    return { ann, bo, conversationId, page, chat, press: (name) => chat.getByRole("group", { name: "筛选" }).getByRole("button", { name, exact: true }).click() };
  }
  const box = (chat) => chat.getByRole("textbox", { name: "在本会话中搜索" });

  test("a picture is found in the grid, looked at with the others beside it, and gone to; Back leaves the viewer, then the search", async ({ people }) => {
    const { page, chat, press } = await filledChat(people);
    const grid = chat.getByRole("region", { name: "搜索结果" });
    const tiles = grid.getByRole("button");
    const viewer = page.getByRole("dialog");
    await press("图片");
    await expect(tiles).toHaveCount(3);
    await expect(grid.getByRole("heading")).toHaveText(["本月", lastMonthsName]);
    await expect(messageList(chat)).toBeHidden();
    // (The small ones, which the service makes of 500×500, 400×640 and 640×400.)
    for (const [i, size] of [[320, 320], [200, 320], [320, 200]].entries()) {
      const small = tiles.nth(i).getByRole("presentation");
      await expect(small).toHaveAttribute("src", /\/api\/pictures\/[^/]+\/small$/);
      await expect.poll(() => small.evaluate((img) => [img.naturalWidth, img.naturalHeight])).toEqual(size);
    }

    await tiles.nth(1).click();
    await expect(viewer).toContainText("海.png");
    await expect(viewer).toContainText(/2\s*\/\s*3/);
    await page.keyboard.press("ArrowLeft");
    await expect(viewer).toContainText("山.png");
    await viewer.getByRole("button", { name: "在聊天中查看" }).click();
    // (「正在查看较早的消息」 may be there or not: so few messages later, what it brings may have joined the newest ones already.)
    await expect(messagesWith(chat, "山.png")).toBeInViewport();
    await expect(box(chat)).toHaveCount(0);

    await chat.getByRole("button", { name: "搜索本会话" }).click();
    await expect(tiles).toHaveCount(3);
    await expect(box(chat)).not.toBeFocused();
    const address = page.url();
    await tiles.first().click();
    await expect(viewer).toContainText("雪.png");
    await page.goBack();
    await expect(viewer).toHaveCount(0);
    await expect(tiles).toHaveCount(3);
    await page.goBack();
    await expect(box(chat)).toHaveCount(0);
    await expect(messageList(chat)).toBeVisible();
    expect(page.url()).toBe(address);
  });

  test("a picture its sender recalls leaves the grid that is open, and closes the viewer that shows it", async ({ people }) => {
    const { bo, conversationId, page, chat, press } = await filledChat(people);
    const recall = async (seq) => expect((await bo.request.post(`/api/conversations/${conversationId}/messages/${seq}/recall`, { data: {} })).ok()).toBe(true);
    const [rain, wind] = [await file(bo, conversationId, "雨.png", "image/png", png(300, 200)), await file(bo, conversationId, "风.png", "image/png", png(200, 300))];
    const tiles = chat.getByRole("region", { name: "搜索结果" }).getByRole("button");
    const viewer = page.getByRole("dialog");
    await press("图片");
    await expect(tiles).toHaveCount(5);
    const address = await tiles.nth(1).getByRole("presentation").getAttribute("src");
    await recall(rain);
    await expect(tiles).toHaveCount(4);
    expect((await bo.request.get(address)).status()).toBe(404);
    await tiles.first().click();
    await expect(viewer).toContainText("风.png");
    await recall(wind);
    await expect(viewer).toHaveCount(0);
    await expect(tiles).toHaveCount(3);
  });

  test("files are the chat's cards, a link is its address, and words narrow them", async ({ people }) => {
    const { chat, press } = await filledChat(people);
    const results = chat.getByRole("list", { name: "搜索结果" });
    await press("文件");
    await expect(results).toContainText("行程.pdf");
    await box(chat).fill("没有这个");
    await expect(results).toHaveText("没有找到文件");
    await box(chat).fill("");
    await press("链接");
    await expect(results.getByRole("button")).toHaveText([/https:\/\/example\.com\/route/]);
    await results.getByRole("button").click();
    await expect(messagesWith(chat, "五号出发")).toBeInViewport();
  });

  test("a day of the calendar goes to its first message; Back closes the calendar and leaves the search", async ({ people }) => {
    const { page, chat, press } = await filledChat(people);
    const calendar = page.getByRole("dialog", { name: "日期" });
    await press("日期");
    await expect(calendar.getByRole("button", { name: "下个月" })).toBeDisabled();
    await calendar.getByRole("button", { name: "上个月" }).click();
    await expect(calendar.getByRole("grid", { name: lastMonthsName })).toBeVisible();
    await expect(calendar.getByRole("button", { name: "上个月" })).toBeDisabled();
    const day = (n) => calendar.getByRole("button", { name: new RegExp(`月${n}日 `) });
    await expect(day(20)).toBeEnabled();
    await expect(day(19)).toBeDisabled();
    await page.goBack();
    await expect(calendar).toHaveCount(0);
    await expect(box(chat)).toBeVisible();

    await press("日期");
    await calendar.getByRole("button", { name: "上个月" }).click();
    await day(20).click();
    await expect(calendar).toHaveCount(0);
    await expect(messagesWith(chat, "二十号的早安")).toBeInViewport();
    await chat.getByRole("button", { name: "回到最新消息" }).click();
    await expect(messagesWith(chat, "第55条")).toBeInViewport();
  });

  test("in a group a member's words are found alone and with others; a phone 320 px wide holds all the presses and three pictures in a row, and Back keeps the search under what was opened over it", async ({ people }) => {
    const ann = await people.member("Ann", { open: false, contextOptions: { viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true } });
    const [bo, cy] = [await people.member("Bo", { open: false }), await people.member("Cy", { open: false })];
    for (const friend of [bo, cy]) await befriend(ann, friend);
    const title = `旅行 ${uniq(4)}`;
    const conversationId = await createGroupApi(ann, [bo, cy], title);
    for (let i = 1; i <= 4; i += 1) await file(i % 2 ? bo : cy, conversationId, `图${i}.png`, "image/png", png(300 + i, 300));
    await sendApi(bo, conversationId, "周六见");
    await sendApi(cy, conversationId, "周六我晚点到");
    await sendApi(bo, conversationId, "好的");
    const page = await people.openApp(ann);
    const chat = await openChat(page, title);
    await chat.getByRole("button", { name: "搜索本会话" }).click();
    const presses = chat.getByRole("group", { name: "筛选" });
    for (const press of await presses.getByRole("button").all()) await expect(press).toBeInViewport({ ratio: 1 });

    await presses.getByRole("button", { name: "图片" }).click();
    const tiles = chat.getByRole("region", { name: "搜索结果" }).getByRole("button");
    await expect(tiles).toHaveCount(4);
    const tops = await tiles.evaluateAll((all) => all.map((tile) => Math.round(tile.getBoundingClientRect().top)));
    expect(tops.filter((top) => top === tops[0])).toHaveLength(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

    // 群资料 lies over it all: Back and Forward close and open it, and the search is where it was.
    await chat.getByRole("button", { name: "群资料" }).click();
    await expect(page).toHaveURL(/\/info$/);
    const entries = await page.evaluate(() => window.history.length);
    await page.goBack();
    await expect(tiles).toHaveCount(4);
    await page.goForward();
    await expect(page).toHaveURL(/\/info$/);
    await page.goBack();
    await expect(tiles).toHaveCount(4);
    await expect(page).not.toHaveURL(/\/info$/);
    expect(await page.evaluate(() => window.history.length)).toBe(entries);
    await presses.getByRole("button", { name: "图片" }).click();

    // With nothing typed the messages are there: so too over a picture of theirs.
    const viewer = page.getByRole("dialog");
    await messageList(chat).locator("[data-image]").last().click();
    await expect(viewer).toBeVisible();
    await page.goBack();
    await expect(viewer).toHaveCount(0);
    await page.goForward();
    await expect(viewer).toBeVisible();
    await page.goBack();
    await expect(box(chat)).toBeVisible();

    await presses.getByRole("button", { name: "成员" }).click();
    await page.getByRole("dialog", { name: "成员" }).getByRole("button", { name: bo.displayName }).click();
    const rows = chat.getByRole("list", { name: "搜索结果" }).getByRole("button");
    await expect(rows.first()).toContainText("好的");
    await box(chat).fill("周六");
    await expect(rows).toHaveText([/周六见/]);
    await expect(chat.getByText("1 条结果")).toBeVisible();
  });
});
