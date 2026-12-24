// The chat column never scrolls sideways (the owner's phone: a reply that searched the web listed sources whose titles were far wider than the screen and
// the whole message column slid off). Every block a message can hold — an unbroken 300-character string, a long address, a code line, a wide table, a quote of a
// long text, a file with a long name, a picture, a sources list with long titles — at 320, 375 and 402 wide: the message scroller never scrolls horizontally and
// neither does the page. Wide content scrolls inside its own box.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, createGroupApi, sendApi, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, chatPane, goTo, openChat, openContact, sendFile } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { addWebSources } from "./support/db.mjs";
import { png } from "./support/files.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { polishShot } from "./support/shots.mjs";
import { agentApi } from "./support/tools.mjs";

const PHONE = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const LONG = `超长的没有空格的字符串${"x".repeat(300)}`;
const LONG_URL = `https://example.com/${"path-segment/".repeat(25)}?q=${"y".repeat(60)}`;
const WIDTHS = [320, 375, 402];

/** The message scroller and the page do not scroll sideways. */
async function expectNoSideways(page, what) {
  const m = await page.evaluate(() => {
    const list = document.querySelector("ol.messages");
    return { list: list ? list.scrollWidth - list.clientWidth : 0, page: document.documentElement.scrollWidth - window.innerWidth };
  });
  expect(m.list, `${what}: the message scroller's overflow`).toBeLessThanOrEqual(0);
  expect(m.page, `${what}: the page's overflow`).toBeLessThanOrEqual(0);
}

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service, its model stub and its database");
  await modelStub.reset();
});

test("a name of forty letters without a space breaks and stays on a phone's screen: over a group's messages, in its notices, in 群资料, on the card and among those to pick", async ({ people }) => {
  const NAME = "MaximilianAlexanderChristopherWolfesberg";
  const TITLE = "InternationalerGartenbauvereinOberammergau";
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const max = await people.member("Max", { displayName: NAME, open: false });
  const bo = await people.member("Bo", { open: false });
  await befriend(ann, max);
  await befriend(ann, bo);
  const group = await createGroupApi(ann, [max, bo], TITLE);
  await sendApi(max, group, "hello");
  const page = ann.page;
  /** Every line of `text` shown, its right edge inside the window. */
  const inside = async (scope, text, what) => {
    await expect(scope.getByText(text).first()).toBeVisible();
    const right = await scope.getByText(text).evaluateAll((els) =>
      Math.max(...els.map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return Math.max(...[...range.getClientRects()].map((r) => r.right));
      })),
    );
    expect(right, what).toBeLessThanOrEqual(page.viewportSize().width);
  };
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    const chat = await openChat(page, TITLE);
    await inside(chat.locator(".msg-meta"), NAME, `over a message at ${width}`);
    await inside(chat.locator(".msg-system"), TITLE, `the group's first notice at ${width}`);
    await chat.getByRole("button", { name: "群资料" }).click();
    await inside(page.locator(".side-hero"), TITLE, `群资料 at ${width}`);
    await page.goto("/");
    await openContact(page, NAME);
    const card = page.getByRole("region", { name: "联系人卡片" });
    await inside(card.locator("h2"), NAME, `the card at ${width}`);
    await page.goto("/");
    await goTo(page, "消息");
    await page.getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("button", { name: "发起群聊" }).click();
    await inside(page.getByRole("dialog", { name: "发起群聊" }), NAME, `picked from the list at ${width}`);
  }
});

test("hostile content in every kind of message never makes the column wider than the screen (320, 375, 402)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: PHONE });
  const bo = await people.member("Bo", { displayName: "名".repeat(32) });
  const dm = await befriend(ann, bo);
  const page = ann.page;
  const agent = await agentApi(ann, { name: `宽度${uniq(4)}` });

  // A person's chat: the unbroken string, an address, a quote of the long text, a file with a long name, a picture.
  const first = await bo.request.post(`/api/conversations/${dm}/messages`, { data: { text: LONG, clientTxn: `w${uniq(6)}` } });
  expect(first.status()).toBe(201);
  const seq = (await first.json()).message.seq;
  expect((await bo.request.post(`/api/conversations/${dm}/messages`, { data: { text: LONG_URL, clientTxn: `w${uniq(6)}` } })).status()).toBe(201);
  expect((await ann.request.post(`/api/conversations/${dm}/messages`, { data: { text: `回复${"z".repeat(300)}`, replyToSeq: seq, clientTxn: `w${uniq(6)}` } })).status()).toBe(201);
  await page.reload();
  const chat = await openChat(page, bo.displayName);
  await sendFile(page, bo.displayName, { name: `${"文件名".repeat(30)}.txt`, mimeType: "text/plain", buffer: Buffer.from("hello") });
  await sendFile(page, bo.displayName, { name: "图.png", mimeType: "image/png", buffer: png(600, 80) }, "选择图片或视频");
  await expect(chat.locator("ol.messages")).toContainText("zzzzzz");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoSideways(page, `a person's chat at ${width}`);
  }
  // A narrow column can fit the whole quote by breaking the speaker's name every other letter. Give both the name and the words
  // more than a line's width, and measure the lines the reader actually sees: one above three, with the whole preview tappable.
  await page.setViewportSize({ width: 360, height: 800 });
  const quote = chat.locator(".bubble > blockquote");
  const speaker = quote.locator("strong");
  const lines = (el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight);
  expect(await speaker.evaluate(lines)).toBeCloseTo(1, 1);
  await expect(speaker).toHaveCSS("text-overflow", "ellipsis");
  const words = quote.locator("button > span");
  expect(await words.evaluate(lines)).toBeCloseTo(3, 1);
  expect(await words.evaluate((el) => el.getBoundingClientRect().top >= el.previousElementSibling.getBoundingClientRect().bottom)).toBe(true);
  expect(await quote.evaluate(lines)).toBeLessThan(5);
  await expectNoSideways(page, "a long quote at 360");
  await quote.getByRole("button").tap();
  await expect(chat.locator(`.msg.flash[data-msg="m${seq}"]`)).toHaveCount(1);
  await page.setViewportSize({ width: 402, height: 874 });
  await polishShot(page, "ui2-width-person-chat");
  await page.getByRole("button", { name: "返回列表" }).click();

  // The Agent's reply: Markdown with a wide code line, a wide table, an unbroken string and an address, then a sources list with long titles.
  const tag = uniq(6);
  const reply = [
    `# 标题 ${tag}`,
    "",
    "```text",
    "c".repeat(300),
    "```",
    "",
    `| ${"列".repeat(40)} | ${"b".repeat(80)} |`,
    "| --- | --- |",
    `| ${"数".repeat(40)} | ${"d".repeat(80)} |`,
    "",
    LONG,
    "",
    LONG_URL,
  ].join("\n");
  await modelStub.reply(reply);
  await page.locator(".list-col .row", { hasText: agent.name }).click();
  const agentChat = chatPane(page, agent.name);
  await expect(agentChat).toBeVisible();
  await agentChat.getByLabel("消息内容").fill(`给我一段长内容 ${tag}`);
  await agentChat.getByRole("button", { name: "发送", exact: true }).click();
  await expect(agentMessagesWith(agentChat, tag)).toHaveCount(1);
  const res = await ann.request.get(`/api/conversations/${agent.conversationId}/messages`);
  const stored = (await res.json()).messages.find((m) => m.senderId === agent.id && m.text.includes(tag));
  const sources = [
    { n: 1, url: "https://news.example.com/a/1", title: "Max Verstappen wins the Las Vegas Grand Prix for the third time in four seasons after a late safety car" },
    { n: 2, url: "https://sport.example.org/b", title: "F1 Las Vegas Grand Prix: Oscar Piastri finishes third behind the McLaren of Lando Norris at the end of a chaotic race" },
    { n: 3, url: "https://www.formula1.example/c", title: "F1 – The Official Home of Formula 1 Racing" },
    { n: 4, url: "https://example.com/d", title: "一个特别特别长的中文标题，用来看一行放不下时是不是被省略号截断而不是把整列撑宽".repeat(2) },
  ];
  await addWebSources(agent.conversationId, stored.seq, sources, [{ at: 1, n: 2 }]);
  await page.reload();
  await expect(chatPane(page, agent.name)).toBeVisible();
  // The sources are folded until the reader opens them (web-sources.spec.mjs).
  await page.locator(".msg-lookups .sources-toggle").click();
  await expect(page.locator("ol.web-sources li")).toHaveCount(4);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoSideways(page, `the Agent's reply and its sources at ${width}`);
    // The sources: each inside the column, the host kept, every row the same font size.
    const rows = await page.locator("ol.web-sources li").evaluateAll((els) =>
      els.map((li) => ({
        right: li.querySelector("a").getBoundingClientRect().right,
        colRight: li.closest(".msg-main").getBoundingClientRect().right,
        size: getComputedStyle(li.querySelector(".web-source-title")).fontSize,
        host: li.querySelector(".web-source-host").getBoundingClientRect().width,
      })),
    );
    for (const row of rows) {
      expect(row.right, `a source row ends inside the column at ${width}`).toBeLessThanOrEqual(row.colRight + 1);
      expect(row.host, "the host is still shown").toBeGreaterThan(20);
    }
    expect(new Set(rows.map((r) => r.size)).size, "every row the same font size").toBe(1);
  }
  await page.setViewportSize({ width: 402, height: 874 });
  await polishShot(page, "ui2-width-sources");
});
