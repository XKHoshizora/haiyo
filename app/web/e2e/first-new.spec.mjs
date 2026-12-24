// docs/design/2026-12-24-chat-list.md, A: a chat opened with more new lines than fit says where they begin, and one button goes up there.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
import { chatPane, messageList, messagesWith, openChat, scrollState, sendText } from "./support/app.mjs";

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const NEW = 60;

for (const [where, contextOptions] of [["a wide window", undefined], ["a phone", PHONE]]) {
  test(`${where}: 「N 条新消息」 goes up to 「以下是新消息」 over the first of them; read, it does not come again`, async ({ people }) => {
    const ann = await people.member("Ann", { open: false, contextOptions });
    const bo = await people.member("Bo", { open: false });
    const conversationId = await befriend(ann, bo);
    const tag = uniq(4);
    await sendApi(ann, conversationId, `读到这里 ${tag}`);
    // (More than the page a chat opens with: the first of them is not there until it is asked for.)
    for (let i = 1; i <= NEW; i += 1) await sendApi(bo, conversationId, `新的第${i}条 ${tag}`);
    ann.page = await people.openApp(ann);

    const chat = await openChat(ann.page, bo.displayName);
    const up = chat.getByRole("button", { name: `${NEW} 条新消息`, exact: true });
    await expect(up).toBeVisible();
    await expect(messagesWith(chat, `新的第${NEW}条 ${tag}`)).toBeInViewport();
    // Reading it all does not take the place away, nor does what comes now change the number. (The service is asked whether it is read: a phone
    // has no list beside the chat, and a chat is read only once its newest message has been on screen for a moment.)
    const allRead = () =>
      expect
        .poll(async () => {
          const { conversations } = await (await ann.request.get("/api/sync")).json();
          const { readSeq, lastSeq } = conversations.find((c) => c.id === conversationId);
          return lastSeq - readSeq;
        })
        .toBe(0);
    await allRead();
    await sendApi(bo, conversationId, `又来一条 ${tag}`);
    await expect(messagesWith(chat, `又来一条 ${tag}`)).toBeInViewport();
    await allRead();
    await expect(up).toBeVisible();

    await up.click();
    const first = messagesWith(chat, `新的第1条 ${tag}`);
    await expect(first).toBeInViewport();
    await expect(up).toHaveCount(0);
    const line = messageList(chat).getByText("以下是新消息", { exact: true });
    await expect(line).toBeInViewport();
    const [divider, own, below] = await Promise.all([line, messagesWith(chat, `读到这里 ${tag}`), first].map((x) => x.boundingBox()));
    expect(own.y + own.height).toBeLessThanOrEqual(divider.y);
    expect(divider.y + divider.height).toBeLessThanOrEqual(below.y);

    // Opened again (the address keeps the chat over a reload), all of it has been read.
    await ann.page.reload();
    await expect(chat).toBeVisible();
    await expect(messagesWith(chat, `又来一条 ${tag}`)).toBeInViewport();
    await expect(chat.getByRole("button", { name: /条新消息$/ })).toHaveCount(0);
    await expect(line).toHaveCount(0);
  });
}

test("scrolled up to by hand, the first new line takes the button away; a few new lines that fit show neither", async ({ people }) => {
  const [ann, bo, cy] = await people.friendsOf(["Ann", "Bo", "Cy"]);
  const tag = uniq(4);
  for (const [who, count] of [[bo, 25], [cy, 2]]) {
    await openChat(who.page, ann.displayName);
    for (let i = 1; i <= count; i += 1) await sendText(who.page, ann.displayName, `第${i}条 ${tag}`);
  }
  const small = await openChat(ann.page, cy.displayName);
  await expect(messagesWith(small, `第1条 ${tag}`)).toBeInViewport();
  await expect(small.getByRole("button", { name: /条新消息$/ })).toHaveCount(0);
  await expect(small.getByText("以下是新消息")).toHaveCount(0);

  const chat = await openChat(ann.page, bo.displayName);
  const up = chat.getByRole("button", { name: "25 条新消息", exact: true });
  await expect(up).toBeVisible();
  await expect(chat.getByText("以下是新消息")).toHaveCount(1);
  await messageList(chat).hover();
  await expect(async () => {
    await ann.page.mouse.wheel(0, -400);
    expect((await scrollState(chatPane(ann.page, bo.displayName))).top).toBeLessThan(40);
  }).toPass();
  await expect(messagesWith(chat, `第1条 ${tag}`)).toBeInViewport();
  await expect(up).toHaveCount(0);
  await expect(chat.getByText("以下是新消息")).toBeVisible();
});
