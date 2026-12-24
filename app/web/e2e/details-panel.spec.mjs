// 会话资料 on a computer: where there is room it stands beside the chat, which stays in use; in a narrower window it lies over the chat, and then
// nothing that is under it takes the focus. A keyboard sees where it is on whatever it can act on; the panel's heading is only read out.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { composer, openChat } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi, groupApi } from "./support/tools.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

/** The focus: whether it is drawn, and whether what has it is what a click at its middle would hit (nothing lies over it). */
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    const { left, top, width, height } = el.getBoundingClientRect();
    return {
      drawn: getComputedStyle(el).outlineStyle === "solid",
      free: el.contains(document.elementFromPoint(left + width / 2, top + height / 2)),
      inChat: Boolean(el.closest(".main-col")),
    };
  });

test("from 1100 px 会话资料 stands beside the chat and 发送 stays free; below that the chat under it is out of reach", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
  await page.setViewportSize({ width: 1280, height: 800 });
  const chat = await openChat(page, agent.name);
  await composer(chat).fill("写到一半");
  const opener = chat.getByRole("button", { name: "会话资料" });
  const send = chat.getByRole("button", { name: "发送", exact: true });
  const side = page.locator(".side-col");
  const main = page.locator(".main-col");
  const inert = () => main.evaluate((el) => el.inert);

  for (const width of [1280, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    await opener.focus();
    await page.keyboard.press("Enter");
    await expect(side.getByRole("heading", { name: "会话资料" })).toBeFocused();
    expect(await focused(page), `the panel's heading at ${width} px`).toEqual({ drawn: false, free: true, inChat: false });
    const [beside, over] = [await main.boundingBox(), await side.boundingBox()];
    expect(beside.x + beside.width, `the chat's right edge at ${width} px`).toBeLessThanOrEqual(over.x + 0.5);
    expect(await inert()).toBe(false);
    // Back over the panel's edge with the keyboard: 发送, which nothing covers.
    await page.keyboard.press("Shift+Tab");
    await expect(send).toBeFocused();
    expect(await focused(page), `发送 at ${width} px`).toEqual({ drawn: true, free: true, inChat: true });
    await side.getByRole("button", { name: "关闭" }).click();
    await expect(side).toHaveCount(0);
  }

  await page.setViewportSize({ width: 1099, height: 800 });
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(side.getByRole("heading", { name: "会话资料" })).toBeFocused();
  expect(await inert()).toBe(true);
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press("Shift+Tab");
    expect((await focused(page)).inChat).toBe(false);
  }
  await side.getByRole("button", { name: "关闭" }).click();
  await expect(opener).toBeFocused();
  expect(await inert()).toBe(false);
  await expect(composer(chat)).toHaveValue("写到一半");
});

test("in the narrowest window that shows both, the chat beside 群资料 still says which group it is, and its button closes the panel again", async ({ people }) => {
  const ann = await people.member("Ann");
  const others = [await people.member("Bo", { open: false }), await people.member("Cy", { open: false })];
  for (const other of others) await befriend(ann, other);
  const group = await groupApi(ann, others);
  const page = ann.page;
  await page.setViewportSize({ width: 1100, height: 800 });
  const chat = await openChat(page, group.title);
  const info = chat.getByRole("button", { name: "群资料" });
  await info.click();
  await expect(page.locator(".side-col").getByRole("heading", { name: "群资料" })).toBeFocused();
  const title = chat.getByRole("heading", { level: 2 });
  expect(await title.evaluate((el) => el.scrollWidth - el.clientWidth), "what is cut off the group's name").toBeLessThanOrEqual(0);
  await info.click();
  await expect(page.locator(".side-col")).toHaveCount(0);
  await expect(info).toBeFocused();
});
