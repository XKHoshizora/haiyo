// spec §7.5: the network goes away and comes back. What the peer sent meanwhile arrives exactly once (catch-up), and what was
// written meanwhile goes out by itself, once (docs/design/2026-12-24-chat-list.md, C) — also when the service stored it and
// only its answer was lost.
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { composer, expectStored, messageList, messagesWith, openChat, sendText } from "./support/app.mjs";

/** Waits long enough for the client's reconnect backoff (up to 8 s after a short outage) and its catch-up. */
const RECONNECT_MS = 45_000;

test("spec §7.5: offline, the peer's five messages arrive once; what was written meanwhile goes out by itself, once", async ({ people }) => {
  const [ann, bo] = await people.friendsOf(["Ann", "Bo"]);
  const annChat = await openChat(ann.page, bo.displayName);
  const boChat = await openChat(bo.page, ann.displayName);
  const tag = uniq(4);
  await sendText(bo.page, ann.displayName, `在线 ${tag}`);
  await expectStored(annChat, `在线 ${tag}`);

  await ann.context.setOffline(true);
  const burst = Array.from({ length: 5 }, (_, i) => `离线期间第${i + 1}条 ${tag}`);
  for (const text of burst) await sendText(bo.page, ann.displayName, text);
  const mine = `我断网时发的 ${tag}`;
  await composer(annChat).fill(mine);
  await composer(annChat).press("Enter");
  await expect(messagesWith(annChat, mine).getByText("等网络恢复后自动发送")).toBeVisible();
  await expect(messagesWith(annChat, "离线期间")).toHaveCount(0);

  await ann.context.setOffline(false);
  for (const text of burst) await expect(messagesWith(annChat, text)).toHaveCount(1, { timeout: RECONNECT_MS });
  const order = (await messageList(annChat).getByRole("listitem").allInnerTexts()).filter((t) => t.includes("离线期间"));
  expect(order.map((t) => burst.findIndex((b) => t.includes(b)))).toEqual([0, 1, 2, 3, 4]);

  // Back online it went by itself.
  await expectStored(annChat, mine);
  await expectStored(boChat, mine);

  // After reloads, still exactly one of each.
  for (const who of [ann, bo]) {
    await who.page.reload();
    const chat = await openChat(who.page, who === ann ? bo.displayName : ann.displayName);
    for (const text of [...burst, mine]) await expect(messagesWith(chat, text)).toHaveCount(1);
  }
});

test("spec §7.5: a send whose answer was lost shows as the stored message by itself, once", async ({ people }) => {
  const [ann, bo] = await people.friendsOf(["Ann", "Bo"]);
  const annChat = await openChat(ann.page, bo.displayName);
  const boChat = await openChat(bo.page, ann.displayName);
  const text = `答复丢了的消息 ${uniq(4)}`;

  // The request reaches the service and is stored; its answer never reaches the browser.
  await ann.page.route(
    "**/api/conversations/*/messages",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fetch();
      return route.abort("connectionreset");
    },
    { times: 1 },
  );
  await composer(annChat).fill(text);
  await composer(annChat).press("Enter");
  // The page asks the service what became of it: no 重试 is needed.
  await expectStored(annChat, text);
  await expectStored(boChat, text);
  await bo.page.reload();
  await expect(messagesWith(await openChat(bo.page, ann.displayName), text)).toHaveCount(1);
});
