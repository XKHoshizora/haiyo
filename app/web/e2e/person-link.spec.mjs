// A person's QR code and the link in it (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 二), on a phone 360 px wide: 「我的二维码」
// from 「我的资料」 and from the add dialog, black on white in the dark too, its link copied and its picture saved; the link opened signed in
// (somebody else, myself, nobody), and opened signed out: the sign-in, then the person. What the code says is proven module for module in
// tests/qr.test.js: no camera reads it here. Works with the site's Agent social switch on or off.
import { readFile } from "node:fs/promises";
import { test, expect } from "./support/fixtures.mjs";
import { signInUi, goTo, rail } from "./support/app.mjs";
import { integShot as shot } from "./support/shots.mjs";
import { BASE_URL } from "./support/env.mjs";

const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const tall = async (locator) => expect((await locator.boundingBox()).height, "a 44px target").toBeGreaterThanOrEqual(43.5);
const myCard = (page) => page.getByRole("dialog", { name: "我的二维码" });

test("my QR code: from 「我的资料」, its link copied and its picture saved; from the add dialog, which stays as it was", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { ...PHONE, permissions: ["clipboard-read", "clipboard-write"] } });
  const page = ann.page;

  await goTo(page, "设置");
  await page.getByText("我的资料", { exact: true }).first().click();
  const entrance = page.getByRole("button", { name: "我的二维码" });
  await entrance.click();
  const card = myCard(page);
  await expect(card.getByText(ann.displayName, { exact: true })).toBeVisible();
  await expect(card.getByText(`@${ann.handle}`, { exact: true })).toBeVisible();
  await expect(card.getByText("用手机相机扫一扫，就能加我为好友")).toBeVisible();
  const code = card.getByRole("img", { name: `${ann.displayName}的二维码` });
  await expect(code).toBeVisible();
  expect(await noSideways(page)).toBe(true);
  await shot(page, "qr-01-card");

  // Black on white in the dark too: a camera reads nothing else for sure.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  expect(await code.evaluate((svg) => [...svg.querySelectorAll("rect, path")].map((el) => getComputedStyle(el).fill))).toEqual(["rgb(255, 255, 255)", "rgb(0, 0, 0)"]);
  await shot(page, "qr-02-card-dark");
  await page.emulateMedia({ colorScheme: "light" });

  await tall(card.getByRole("button", { name: "复制链接" }));
  await card.getByRole("button", { name: "复制链接" }).click();
  await expect(page.getByText("已复制")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${BASE_URL}/u/${ann.id}`);

  const download = page.waitForEvent("download");
  await tall(card.getByRole("button", { name: "保存图片" }));
  await card.getByRole("button", { name: "保存图片" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("我的二维码.png");
  const picture = await readFile(await saved.path());
  expect(picture.subarray(1, 4).toString("latin1")).toBe("PNG");
  expect(picture.readUInt32BE(16), "the picture's width").toBe(1080);

  // Back closes the card only.
  await page.goBack();
  await expect(card).toBeHidden();
  await expect(entrance).toBeFocused();

  // The add dialog: there while nothing is typed; the card over it leaves it as it was.
  await page.goto("/");
  await goTo(page, "通讯录");
  await page.getByRole("button", { name: "添加好友" }).click();
  const add = page.getByRole("dialog", { name: /^添加好友/ });
  const beside = add.getByRole("button", { name: "我的二维码" });
  await tall(beside);
  await shot(page, "qr-03-add-dialog");
  await beside.click();
  await expect(myCard(page)).toBeVisible();
  await myCard(page).getByRole("button", { name: "关闭", exact: true }).click();
  await expect(myCard(page)).toBeHidden();
  await expect(beside).toBeFocused();
  await add.getByLabel(/账号名$/).fill("a");
  await expect(beside).toHaveCount(0);
});

test("a person's link, signed in: their profile over the list; mine says so; nobody's is said and leaves nothing open", async ({ people }) => {
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo", { contextOptions: PHONE });
  const page = bo.page;

  await page.goto(`/u/${ann.id}`);
  const profile = page.getByRole("dialog", { name: ann.displayName, exact: true });
  await expect(profile.getByText(`@${ann.handle}`)).toBeVisible();
  await expect(profile.getByRole("button", { name: "发送好友申请" })).toBeVisible();
  await expect(rail(page)).toHaveCount(1);
  await expect(page).toHaveURL(`${BASE_URL}/`);
  expect(await noSideways(page)).toBe(true);
  await shot(page, "qr-04-link-profile");

  await page.goto(`/u/${bo.id}`);
  await expect(page.getByRole("dialog", { name: bo.displayName, exact: true }).getByText("这是你自己的账号。")).toBeVisible();

  // (Nobody has this id.)
  await page.goto("/u/00000000-0000-4000-8000-000000000000");
  await expect(page.getByText("没有找到这个账号。")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a person's link opened signed out: the sign-in, then the person", async ({ people }) => {
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo", { open: false });
  const elsewhere = await people.newContext(PHONE);
  const page = await people.watchedPage(elsewhere, "Bo, signed out");

  await page.goto(`/u/${ann.id}`);
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
  await expect(page).toHaveURL(`${BASE_URL}/signin`);
  await signInUi(page, bo);
  const profile = page.getByRole("dialog", { name: ann.displayName, exact: true });
  await expect(profile.getByRole("button", { name: "发送好友申请" })).toBeVisible();
  await expect(page).toHaveURL(`${BASE_URL}/`);
  expect(await page.evaluate(() => localStorage.getItem("agent-family:return-to"))).toBeNull();
  await shot(page, "qr-05-link-after-sign-in");
});
