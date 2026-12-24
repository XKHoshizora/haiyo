// docs/design/2026-12-24-chat-list.md, B: what was typed and not sent shows on the chat's row, on this device only; a pinned chat stands first on
// all of the person's devices, and nobody else's list changes.
import { test, expect } from "./support/fixtures.mjs";
import { signInApi, uniq } from "./support/accounts.mjs";
import { composer, goTo, listRow, openChat, sendText } from "./support/app.mjs";

const names = (page) => page.locator(".rows .row-name").allInnerTexts();
/** The names of `people` in the order `page` lists them. */
const orderOf = async (page, people) => (await names(page)).filter((name) => people.some((p) => p.displayName === name));

test("「[草稿]」 with the words on the row of a chat left with something typed, after a reload too, and on no other device", async ({ people }) => {
  const [ann, bo, cy] = await people.friendsOf(["Ann", "Bo", "Cy"]);
  const tag = uniq(4);
  await openChat(ann.page, bo.displayName);
  await sendText(ann.page, bo.displayName, `先说一句 ${tag}`);
  const context = await people.newContext();
  await signInApi(context.request, ann);
  const other = await people.openApp({ ...ann, context });

  const words = `写到一半 ${tag}`;
  const chat = await openChat(ann.page, bo.displayName);
  await composer(chat).fill(words);
  const row = listRow(ann.page, bo.displayName).first();
  await expect(row).toContainText(`先说一句 ${tag}`);
  await openChat(ann.page, cy.displayName);
  await expect(row).toContainText(`[草稿] ${words}`);
  await expect(row).not.toContainText("先说一句");
  await ann.page.reload();
  await goTo(ann.page, "消息");
  await expect(row).toContainText(`[草稿] ${words}`);
  await goTo(other, "消息");
  await expect(listRow(other, bo.displayName).first()).toContainText(`先说一句 ${tag}`);
  await expect(other.locator(".row-draft")).toHaveCount(0);

  // Sent, the row says the message again.
  await openChat(ann.page, bo.displayName);
  await expect(composer(chat)).toHaveValue(words);
  await sendText(ann.page, bo.displayName, words);
  await openChat(ann.page, cy.displayName);
  await expect(row).toContainText(words);
  await expect(row.locator(".row-draft")).toHaveCount(0);
});

test("置顶聊天: the chat stands first with a ground of its own, on both of the person's devices, and goes back when it is taken off", async ({ people }) => {
  const [ann, bo, cy] = await people.friendsOf(["Ann", "Bo", "Cy"]);
  const tag = uniq(4);
  for (const who of [bo, cy]) {
    await openChat(who.page, ann.displayName);
    await sendText(who.page, ann.displayName, `你好 ${tag}`);
  }
  const context = await people.newContext();
  await signInApi(context.request, ann);
  const other = await people.openApp({ ...ann, context });
  await goTo(other, "消息");
  await expect.poll(() => orderOf(other, [bo, cy])).toEqual([cy.displayName, bo.displayName]);

  const chat = await openChat(ann.page, bo.displayName);
  await chat.getByRole("button", { name: "会话资料" }).click();
  const toggle = ann.page.getByRole("switch", { name: "置顶聊天" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  for (const page of [ann.page, other]) await expect.poll(() => orderOf(page, [bo, cy])).toEqual([bo.displayName, cy.displayName]);
  await expect(listRow(other, bo.displayName).first()).toContainText("已置顶");
  const ground = (name) => listRow(other, name).first().evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(await ground(bo.displayName)).not.toBe(await ground(cy.displayName));

  // Something new elsewhere does not go over it, and in Bo's own list nothing is pinned.
  await sendText(cy.page, ann.displayName, `又一句 ${tag}`);
  await expect(listRow(other, cy.displayName).first()).toContainText(`又一句 ${tag}`);
  expect(await orderOf(other, [bo, cy])).toEqual([bo.displayName, cy.displayName]);
  await expect(listRow(bo.page, ann.displayName).first()).not.toContainText("已置顶");

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  for (const page of [ann.page, other]) await expect.poll(() => orderOf(page, [bo, cy])).toEqual([cy.displayName, bo.displayName]);
});
