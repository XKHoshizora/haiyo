// docs/design/2026-12-24-chat-list.md, C: what is written while there is no network waits, and goes out by itself when it is back: in the order it
// was written, once. Until then it can be changed or taken back. (One line and five of the peer's: offline.spec.mjs.)
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { composer, expectOnce, expectStored, messageList, messagesWith, openChat } from "./support/app.mjs";

const WAITS = "等网络恢复后自动发送";
/** The page's own waits between two tries: 5 s, then twice as long each time. */
const AGAIN_MS = 45_000;

const write = async (chat, text) => {
  await composer(chat).fill(text);
  await composer(chat).press("Enter");
  await expect(messagesWith(chat, text).getByText(WAITS)).toBeVisible();
};
/** The lines of `chat` that carry `tag`, in their order. */
const linesOf = async (chat, tag) => (await messageList(chat).locator(".bubble").allInnerTexts()).filter((t) => t.includes(tag));

test("three lines written offline: one taken back, one changed; the network back, they go out in order, once each", async ({ people }) => {
  const [ann, bo] = await people.friendsOf(["Ann", "Bo"]);
  const annChat = await openChat(ann.page, bo.displayName);
  const boChat = await openChat(bo.page, ann.displayName);
  const tag = uniq(4);
  await ann.context.setOffline(true);
  for (const text of [`第一句 ${tag}`, `不说了 ${tag}`, `第二句 ${tag}`, `第三句 ${tag}`]) await write(annChat, text);

  await messagesWith(annChat, `不说了 ${tag}`).getByRole("button", { name: "删除" }).click();
  await expect(messagesWith(annChat, `不说了 ${tag}`)).toHaveCount(0);
  await messagesWith(annChat, `第三句 ${tag}`).getByRole("button", { name: "改一下" }).click();
  await expect(composer(annChat)).toHaveValue(`第三句 ${tag}`);
  await write(annChat, `第三句，改过 ${tag}`);
  await expect(annChat.getByText("没发出去")).toHaveCount(0);

  await ann.context.setOffline(false);
  const said = [`第一句 ${tag}`, `第二句 ${tag}`, `第三句，改过 ${tag}`];
  for (const text of said) await expect(messagesWith(annChat, text)).toHaveAttribute("data-msg", /^m\d+$/, { timeout: AGAIN_MS });
  await expect(annChat.getByText(WAITS)).toHaveCount(0);
  for (const chat of [annChat, boChat]) {
    for (const text of said) await expectOnce(chat, text);
    expect(await linesOf(chat, tag)).toEqual(said);
  }
});

test("the page is loaded again while lines wait: they still wait, and go out by themselves", async ({ people }) => {
  const [ann, bo] = await people.friendsOf(["Ann", "Bo"]);
  const annChat = await openChat(ann.page, bo.displayName);
  const boChat = await openChat(bo.page, ann.displayName);
  const tag = uniq(4);
  // (A page cannot be loaded offline: only what a message needs is out of reach.)
  const outOfReach = [/\/api\/conversations\/[^/]+\/messages$/, /\/api\/conversations\/[^/]+\/sent\//];
  const cut = (route) => (route.request().method() === "POST" || route.request().url().includes("/sent/") ? route.abort("internetdisconnected") : route.fallback());
  for (const url of outOfReach) await ann.page.route(url, cut);
  const said = [`先写的 ${tag}`, `后写的 ${tag}`];
  for (const text of said) await write(annChat, text);

  await ann.page.reload();
  await expect(annChat).toBeVisible();
  for (const text of said) await expect(messagesWith(annChat, text).getByText(WAITS)).toBeVisible();
  for (const url of outOfReach) await ann.page.unroute(url, cut);
  for (const text of said) await expect(messagesWith(annChat, text)).toHaveAttribute("data-msg", /^m\d+$/, { timeout: AGAIN_MS });
  for (const text of said) await expectStored(boChat, text);
  expect(await linesOf(boChat, tag)).toEqual(said);
});