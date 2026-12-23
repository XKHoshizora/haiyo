// The account itself: every page of 设置, a new name, what a notification shows, the theme, a new password by mail, signing out and in
// again, and deleting the account: what it says before, the wrong password, the receipt, and coming back within the fourteen days.
import { home, test, expect, look, onAnOpenSite, screenOf, sendsMail } from "./walk.mjs";
import { mailLink, newPassword } from "../support/accounts.mjs";
import { goTo, signInUi, signOutUi } from "../support/app.mjs";

onAnOpenSite();

const PAGES = [
  ["502-profile", "我的资料"],
  ["503-providers", "模型供应商"],
  ["504-usage", "用量与余额"],
  ["505-others-use", "别人怎么用我的 Agent"],
  ["506-memory", "记忆宫殿"],
  ["507-blocks", "拉黑"],
];
/** A row of the 设置 list, by its name. */
const settingsRow = (page, name) => page.locator(".list-col .row.slim, .list-col button.row, .list-col a.row").filter({ has: page.getByText(name, { exact: true }) }).first();
/** What scrolls on the page beside the list (a phone: the page itself), down to its end. */
const toTheEnd = (page, column) => page.evaluate((selector) => {
  for (const el of document.querySelectorAll(selector)) if (el.scrollHeight > el.clientHeight + 4) el.scrollTop = el.scrollHeight;
}, `${column} *`);

test("设置: every page, a new name, notifications, the theme", async ({ people }) => {
  test.setTimeout(240_000);
  const ann = await people.member("walkO", { displayName: "小林", contextOptions: screenOf() });
  const page = ann.page;
  await goTo(page, "设置");
  await look(page, "501-settings");
  await toTheEnd(page, ".list-col");
  await look(page, "501b-settings-foot");
  for (const [shot, name] of PAGES) {
    await page.goto("/settings");
    await settingsRow(page, name).click();
    await page.waitForTimeout(900);
    await look(page, shot);
    const rule = page.locator(".main-col").getByText("怎么算的", { exact: true });
    if ((await rule.count()) > 0) {
      await rule.click();
      await look(page, `${shot}-rule`);
    }
    await toTheEnd(page, ".main-col");
    await look(page, `${shot}-foot`, { themes: ["light"] });
  }
  await page.goto("/settings");
  await settingsRow(page, "我的资料").click();
  await page.getByLabel("昵称").fill("");
  await page.getByRole("button", { name: /修改昵称|保存昵称|保存/ }).first().click({ force: true }).catch(() => {});
  await look(page, "508-name-empty", { themes: ["light"] });
  await page.getByLabel("昵称").fill("林小满");
  await page.getByLabel("昵称").press("Enter");
  await page.waitForTimeout(700);
  await look(page, "509-name-changed", { themes: ["light"] });
  await page.goto("/settings");
  // (It is saved first and shown chosen when the service has it.)
  await page.getByRole("radio", { name: "只显示是谁发的" }).click();
  await expect(page.getByRole("radio", { name: "只显示是谁发的" })).toBeChecked();
  await page.getByRole("radio", { name: /深色/ }).check();
  await page.waitForTimeout(500);
  await look(page, "510-notifications-and-theme", { themes: ["dark"] });
});

test("a new password by mail, signed in; signing out and in again", async ({ people }) => {
  test.setTimeout(240_000);
  const ann = await people.member("walkP", { displayName: "小林", contextOptions: screenOf() });
  const page = ann.page;
  await sendsMail(page);
  await page.goto("/settings");
  await settingsRow(page, "我的资料").click();
  await page.getByRole("button", { name: "修改密码" }).click();
  await expect(page.getByRole("heading", { name: "修改密码" })).toBeVisible();
  await expect(page.getByLabel("邮箱", { exact: true })).toHaveValue(ann.email);
  await look(page, "521-change-password");
  await page.getByRole("button", { name: "发送重置邮件" }).click();
  await expect(page.getByRole("heading", { name: "请查收邮箱" })).toBeVisible();
  await look(page, "522-change-password-sent");
  const link = await mailLink(ann.email, "reset_password");
  await page.goto(link);
  await expect(page.getByLabel("新密码", { exact: true })).toBeVisible();
  await look(page, "523-set-the-new-one");
  const password = newPassword();
  await page.getByLabel("新密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: /重置|设置|保存|确定/ }).first().click();
  await expect(page.getByRole("heading", { name: "密码已重置" })).toBeVisible();
  await look(page, "524-new-password-set");
  await page.getByRole("link", { name: "去登录" }).click();
  await signInUi(page, { email: ann.email, password });
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({ timeout: 20_000 });
  await signOutUi(page);
  await look(page, "525-signed-out");
  await signInUi(page, { email: ann.email, password });
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({ timeout: 20_000 });
  await home(page);
  await look(page, "526-signed-in-again", { themes: ["light"] });
});

test("deleting the account: what goes and what stays, the password, the receipt, and coming back", async ({ people }) => {
  test.setTimeout(240_000);
  const ann = await people.member("walkQ", { displayName: "小林", contextOptions: screenOf() });
  const page = ann.page;
  await page.goto("/settings");
  await settingsRow(page, "我的资料").click();
  await page.getByRole("button", { name: "删除账号" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await look(page, "531-delete-asks");
  await dialog.getByLabel("密码").fill("not-the-password");
  await dialog.getByRole("button", { name: "删除账号" }).click();
  await page.waitForTimeout(900);
  await look(page, "532-delete-wrong-password");
  await dialog.getByLabel("密码").fill(ann.password);
  await dialog.getByRole("button", { name: "删除账号" }).click();
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible({ timeout: 20_000 });
  await look(page, "533-deleted");
  await signInUi(page, ann);
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(700);
  await look(page, "534-back-again");
});
