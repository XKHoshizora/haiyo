// Global search finds a Chinese fragment in an older message and jumps to it; in-conversation search hides the
// list while its results show and gives it back where it was (at the newest messages, or scrolled up).
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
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
