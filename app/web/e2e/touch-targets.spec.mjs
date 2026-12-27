// What a finger really has of the small controls of an Agent's chat and of the page 「定时任务」, at the narrowest phone and at an ordinary one: 44 px each way, by the point it
// touches (support/touch.mjs). They are drawn smaller, and reach further than they are drawn: whether that reach is there, only the page can say.
import { randomUUID } from "node:crypto";
import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, goTo, openChat, sendText } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { addWebSources } from "./support/db.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";
import { hitArea } from "./support/touch.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

for (const width of [320, 390]) {
  test(`at ${width} px a reminder's 改 and 停掉, a block of code's 复制, the answer's own and the model's name each take a finger`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
    const chat = await openChat(ann.page, agent.name);
    const tag = uniq(4);
    await modelStub.callTools([{ name: "timer", input: { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" } }]);
    await modelStub.reply(`好，下周一开始。${tag}\n\n\`\`\`js\nconst a = 1;\n\`\`\``);
    await sendText(ann.page, agent.name, `每周一早上八点告诉我这周的天气 ${tag}`);
    const reply = agentMessagesWith(chat, `好，下周一开始。${tag}`);
    await expect(reply.locator(".timer-line").getByRole("button")).toHaveText(["改", "停掉"]);

    const small = { 改: reply.getByRole("button", { name: "改" }), 停掉: reply.getByRole("button", { name: "停掉" }), 复制: reply.locator(".md-code").getByRole("button", { name: "复制" }), 复制整条: reply.getByRole("button", { name: "复制整条消息" }) };
    // (Under 340 px the header has the Agent's name alone.)
    if (width >= 340) small.model = chat.locator(".chat-head .ams-trigger");
    for (const [name, control] of Object.entries(small)) {
      const { width: w, height: h } = await hitArea(control);
      // (Half a pixel is lost at each edge of a whole one.)
      expect(Math.min(w, h), `${name}: ${w}×${h}`).toBeGreaterThanOrEqual(43);
    }
  });
}

for (const width of [320, 390]) {
  test(`at ${width} px the answer's 复制 and the folded line of its pages right over it each take a finger where both are, and a long name of a model gives way`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
    const chat = await openChat(ann.page, agent.name);
    const tag = uniq(4);
    await modelStub.reply(`晴，有点凉。${tag}`);
    await sendText(ann.page, agent.name, `明天的天气 ${tag}`);
    const reply = agentMessagesWith(chat, tag);
    await expect(reply).toHaveCount(1);
    const stored = (await (await ann.request.get(`/api/conversations/${agent.conversationId}/messages`)).json()).messages.find((m) => m.senderId === agent.id && m.text.includes(tag));
    await addWebSources(agent.conversationId, stored.seq, [1, 2, 3].map((n) => ({ n, url: `https://news.example.com/${n}`, title: `第 ${n} 条` })));
    const copy = reply.getByRole("button", { name: "复制整条消息" });
    const pages = reply.getByRole("button", { name: /3 个来源/ });
    const eachTakesAFinger = async (where) => {
      await expect(pages).toBeVisible();
      const x = (await copy.boundingBox()).x + 8;
      for (const [name, control] of Object.entries({ 复制: copy, 来源: pages })) {
        const { height } = await hitArea(control, x);
        expect(height, `${name}, ${where}`).toBeGreaterThanOrEqual(43);
      }
    };
    // As a friend of the Agent's owner is sent it, without what it was made with: 复制 stands in the foot, right under that line.
    const read = /\/api\/(sync|conversations\/[^/]+\/messages)(\?|$)/;
    await ann.page.route(read, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      for (const message of json.messages ?? []) delete message.via;
      await route.fulfill({ response, json });
    });
    await ann.page.reload();
    await eachTakesAFinger("in the foot");
    await expect(reply.locator(".msg-via")).toHaveCount(0);
    await ann.page.unroute(read);
    await ann.page.reload();
    await expect(reply.locator(".msg-via")).toBeVisible();
    await eachTakesAFinger("in the model's line");
    // At the end of the model's line, however long a name stands in it: cut, not the button.
    const line = reply.locator(".msg-via-row");
    const before = (await line.boundingBox()).height;
    const cut = await line.locator(".msg-via-name").evaluate((name) => {
      name.textContent = "a-model-of-a-provider-with-a-very-long-name-2026-12";
      return name.scrollWidth > name.clientWidth;
    });
    const [row, button, column] = await Promise.all([line, copy, reply.locator(".msg-main")].map((part) => part.boundingBox()));
    expect(cut).toBe(true);
    expect(row.height).toBe(before);
    expect(button.x + button.width).toBeLessThanOrEqual(column.x + column.width + 0.5);
  });
}

for (const width of [320, 390]) {
  test(`at ${width} px what can be pressed on the page 「定时任务」 and in its form each takes a finger`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    const { page } = ann;
    const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
    const made = await ann.request.post("/api/timers", { data: { id: randomUUID(), agentId: agent.id, what: "这周的天气", rule: { repeat: "weekly", weekdays: [1], time: "08:00" } } });
    expect(made.status()).toBe(201);
    const takesAFinger = async (name, control) => {
      const { width: w, height: h } = await hitArea(control);
      expect(Math.min(w, h), `${name}: ${w}×${h}`).toBeGreaterThanOrEqual(43);
    };
    await goTo(page, "Agent");
    await page.getByRole("button", { name: /^定时任务/ }).tap();
    const card = page.getByRole("region", { name: "定时任务" }).getByRole("listitem");
    for (const name of ["改", "停掉"]) await takesAFinger(name, card.getByRole("button", { name }));
    // (As wide as the name of its Agent, however short: its height is what can be too small.)
    expect((await hitArea(card.getByRole("button", { name: agent.name }))).height).toBeGreaterThanOrEqual(43);
    await card.getByRole("button", { name: "改" }).tap();
    const form = page.getByRole("dialog", { name: "改定时任务" });
    await takesAFinger("每月", form.getByRole("radio", { name: "每月" }));
    for (const day of ["周一", "周四", "周日"]) await takesAFinger(day, form.getByRole("checkbox", { name: day }));
    // The list of days is a sheet over the form: a day chosen, the form is there as it was.
    await form.getByRole("radio", { name: "每月" }).tap();
    await form.getByRole("combobox", { name: "几号" }).tap();
    await page.getByRole("option", { name: "3 日", exact: true }).tap();
    await form.getByRole("button", { name: "保存" }).tap();
    await expect(card).toContainText("每月 3 日 8:00");
  });
}

for (const width of [320, 390]) {
  test(`at ${width} px the × that closes a chat's search and the one that closes 表情 each take a finger`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    const agent = await agentApi(ann, { name: `朵朵${uniq(4)}`, model: null });
    const chat = await openChat(ann.page, agent.name);
    const takesAFinger = async (name) => {
      const { width: w, height: h } = await hitArea(chat.getByRole("button", { name }));
      expect(Math.min(w, h), `${name}: ${w}×${h}`).toBeGreaterThanOrEqual(43);
    };
    await chat.getByRole("button", { name: "搜索本会话" }).tap();
    await takesAFinger("关闭会话搜索");
    await chat.getByRole("button", { name: "关闭会话搜索" }).tap();
    await expect(chat.getByRole("textbox", { name: "在本会话中搜索" })).toHaveCount(0);
    await chat.getByRole("button", { name: "表情", exact: true }).tap();
    await takesAFinger("关闭表情");
  });
}

/** Ann on a phone of 390 px, and three friends of hers. */
async function withFriends(people) {
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
  const names = [];
  for (const label of ["Bo", "Cy", "Di"]) {
    const friend = await people.member(label, { open: false });
    await befriend(ann, friend);
    names.push(friend.displayName);
  }
  return { page: ann.page, names };
}

/** 新建 → 发起群聊: the rows of its list. */
async function openPicker(page) {
  await goTo(page, "消息");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "发起群聊" }).click();
  const rows = page.getByRole("dialog", { name: "发起群聊" }).locator(".checks label");
  await expect(rows).toHaveCount(3);
  return rows;
}

test("of boxes one under another each takes a finger, and none of its neighbour's", async ({ people }) => {
  const { page, names } = await withFriends(people);
  const rows = await openPicker(page);
  for (const row of await rows.all()) expect((await hitArea(row)).height).toBeGreaterThanOrEqual(43);
  await page.keyboard.press("Escape");

  await openChat(page, names[0]);
  await page.getByRole("button", { name: "会话资料" }).click();
  const choices = page.locator(".side-choices > .check");
  await expect(choices).toHaveText(["消息免打扰", "置顶聊天"]);
  for (const row of await choices.all()) expect((await hitArea(row)).height).toBeGreaterThanOrEqual(43);
});
test("the list of 发起群聊 keeps its place while one ticks", async ({ people }) => {
  const { page } = await withFriends(people);
  const rows = await openPicker(page);
  // Three taps where the rows stood before the first of them.
  const places = await rows.evaluateAll((all) => all.map((row) => row.getBoundingClientRect().toJSON()));
  for (const [i, place] of places.entries()) {
    await page.touchscreen.tap(place.x + 60, place.y + place.height / 2);
    await expect(rows.nth(i).getByRole("checkbox")).toBeChecked();
  }
  expect(await rows.evaluateAll((all) => all.map((row) => row.getBoundingClientRect().toJSON()))).toEqual(places);
});
