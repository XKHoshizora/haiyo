// The first five minutes: the invitation, registering, the mail, signing in, and the empty app — and what the same screens say when
// something is wrong with what was typed, with the link, or with the line.
import { test, expect, isPhone, look, onAnOpenSite, screenOf, sendsMail } from "./walk.mjs";
import { mailLink, mintInvite, newIdentity, registerVerified } from "../support/accounts.mjs";
import { goTo, rail, signInUi } from "../support/app.mjs";

onAnOpenSite();

async function arrive(people, label) {
  const context = await people.newContext(screenOf());
  const page = await people.watchedPage(context, label);
  await sendsMail(page);
  return { context, page, request: context.request };
}

async function fillRegister(page, { invite, email, password, displayName, handle }) {
  if (invite) await page.getByLabel("邀请码").fill(invite);
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByLabel("昵称").fill(displayName);
  await page.getByLabel("账号名").fill(handle);
}

test("arriving: sign-in, register, the mail, the first screen", async ({ people }) => {
  const taken = newIdentity("taken");
  const other = await arrive(people, "somebody");
  await registerVerified(other.request, taken);

  const { page } = await arrive(people, "stranger");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
  await look(page, "101-sign-in");
  await page.getByRole("link", { name: "注册新账号" }).click();
  await expect(page.getByRole("checkbox").first()).toBeVisible();
  await look(page, "102-register-empty");
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await look(page, "103-register-nothing-typed");

  const me = { ...newIdentity("lin"), displayName: "小林" };
  const invite = await mintInvite();
  // An invitation that is no invitation; a name somebody has.
  await fillRegister(page, { ...me, invite: "AAAAAAAAAAAAAAAAAAAA" });
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.locator(".field-msg, .notice").first()).toBeVisible();
  await look(page, "104-register-bad-invite");
  await fillRegister(page, { ...me, invite, handle: taken.handle });
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.locator(".field-error")).toHaveCount(1);
  await look(page, "105-register-name-taken");
  // The invitation as it is sent, a link: nothing of the code to be seen or typed.
  await page.goto("about:blank");
  await page.goto(`/register#${invite}`);
  await expect(page.getByLabel("邮箱", { exact: true })).toBeVisible();
  await expect(page.getByLabel("邀请码")).toHaveCount(0);
  await look(page, "105b-register-from-a-link");
  await fillRegister(page, me);
  await page.getByRole("button", { name: "显示密码" }).click();
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await look(page, "106-register-filled");
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("heading", { name: "请查收邮箱" })).toBeVisible();
  await look(page, "107-mail-sent");

  // Signing in before the mail was opened; then three times with a wrong password.
  await page.getByRole("link", { name: "去登录" }).click();
  await signInUi(page, me);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await look(page, "108-sign-in-not-verified");
  for (let i = 0; i < 3; i += 1) {
    await signInUi(page, { email: me.email, password: `wrong-password-${i}` });
    await expect(page.getByRole("button", { name: "登录", exact: true })).toBeEnabled();
  }
  await look(page, "109-sign-in-wrong-password");

  // The link in the mail: a spoiled one, then the real one, then the same again.
  await page.goto("/verify?error=TOKEN_EXPIRED");
  await look(page, "110-verify-expired");
  const link = await mailLink(me.email, "verify_email");
  // Opened on another device first: verified, and the sign-in with the address in its box. Then where the person registered: in at once.
  const elsewhere = await arrive(people, "stranger elsewhere");
  await elsewhere.page.goto(link);
  await expect(elsewhere.page.getByText("邮箱已验证，现在可以登录了。")).toBeVisible();
  await expect(elsewhere.page.getByLabel("邮箱", { exact: true })).toHaveValue(me.email);
  await look(elsewhere.page, "111-verified");
  await page.goto(link);
  await expect(rail(page)).toBeVisible();
  await look(page, "112-first-screen", { settle: 800 });
  for (const [n, section] of [["113", "通讯录"], ["114", "Agent"], ["115", "设置"]]) {
    await goTo(page, section);
    await look(page, `${n}-first-${{ 通讯录: "contacts", Agent: "agents", 设置: "settings" }[section]}`);
  }
  // Back from each: where I was before.
  await goTo(page, "消息");
  if (isPhone()) await page.getByRole("searchbox").focus();
});

test("arriving: the forgotten password, a used link, a page that is not there, no line", async ({ people }) => {
  const me = newIdentity("forgot");
  const { page, context } = await arrive(people, "forgetful");
  // (Registered in another browser: in this one the link of the mail would have signed the person in.)
  await registerVerified((await arrive(people, "where they registered")).request, me);
  await page.goto("/signin");
  await page.getByRole("link", { name: "忘记密码" }).click();
  await look(page, "121-forgot");
  await page.getByLabel("邮箱", { exact: true }).fill(me.email);
  await page.getByRole("button", { name: "发送重置邮件" }).click();
  await expect(page.getByRole("heading", { name: "请查收邮箱" })).toBeVisible();
  await look(page, "122-forgot-sent");
  const link = await mailLink(me.email, "reset_password");
  await page.goto(link);
  await look(page, "123-reset");
  await page.getByLabel("新密码").fill("short");
  await page.getByRole("button", { name: "重置密码" }).click();
  await look(page, "124-reset-too-short");
  await page.getByLabel("新密码").fill(me.password);
  await page.getByRole("button", { name: "重置密码" }).click();
  await expect(page.getByRole("heading", { name: "密码已重置" })).toBeVisible();
  await look(page, "125-reset-done");
  await page.goto(link);
  await look(page, "126-reset-used-link");
  if (await page.getByLabel("新密码").count()) {
    await page.getByLabel("新密码").fill(me.password);
    await page.getByRole("button", { name: "重置密码" }).click();
    await expect(page.getByRole("link", { name: "重新申请" })).toBeVisible();
    await look(page, "127-reset-used-link-sent");
  }
  // No line: the button, and then the app that cannot open.
  await page.goto("/signin");
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
  await context.setOffline(true);
  await signInUi(page, me);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await look(page, "128-sign-in-offline");
  await context.setOffline(false);
  await page.route("**/api/me", (route) => route.abort());
  await page.goto("/");
  await expect(page.getByRole("button", { name: "重试" })).toBeVisible();
  await look(page, "129-app-cannot-open");
});
