// 设置 → 我的资料 → 下载我的数据 (docs/design/2026-12-24-my-data.md): one tap saves one zip; opened from the disk, without a network and
// without a script, its first page leads to a chat of two and to one of a group, which read like chats. The names in them are the XSS probe.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { unzip } from "../../service/tests/helpers/ooxml.ts";
import { test, expect, HOSTILE } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { chatPane, createGroupUi, expectStored, goTo, openChat, sendFile, sendText } from "./support/app.mjs";

test("下载我的数据: one tap, and the file opens without a network: a chat of two and one of a group", async ({ people, browserName }, testInfo) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo", { displayName: "さくら🌸" });
  const cy = await people.member("Cy", { displayName: HOSTILE });
  await befriend(ann, bo);
  await befriend(ann, cy);
  const tag = uniq(4);

  await openChat(ann.page, bo.displayName);
  await sendText(ann.page, bo.displayName, `明天见 ${tag}`);
  const direct = await openChat(bo.page, ann.displayName);
  await expectStored(direct, `明天见 ${tag}`);
  await sendText(bo.page, ann.displayName, `はい、駅で 🚉 ${tag}`);
  await sendFile(bo.page, ann.displayName, { name: `切符 ${tag}.txt`, mimeType: "text/plain", buffer: Buffer.from("two tickets") });

  const title = `${HOSTILE}群${tag}`;
  await createGroupUi(ann.page, title, [bo.displayName, cy.displayName]);
  await openChat(cy.page, title);
  await sendText(cy.page, title, `${HOSTILE} from Cy ${tag}`);
  await expectStored(chatPane(ann.page, title), `from Cy ${tag}`);

  // One tap: no question, and the browser saves the file under its own name.
  await goTo(ann.page, "设置");
  const button = ann.page.getByRole("button", { name: "下载我的数据", exact: true });
  await expect(button).toBeVisible();
  const download = ann.page.waitForEvent("download");
  await button.click();
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/^Haiyo-我的数据-\d{4}-\d{2}-\d{2}\.zip$/);
  expect(await saved.failure()).toBeNull();
  await expect(ann.page.getByRole("status").filter({ hasText: "开始下载了" })).toBeVisible();

  const folder = testInfo.outputPath("mine");
  for (const [name, bytes] of unzip(await readFile(await saved.path()))) {
    const file = path.join(folder, name);
    expect(path.relative(folder, file).startsWith(".."), `${name} stays in the folder`).toBe(false);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }

  // Opened from the disk by a browser with no network. (The guards watch the page as they do the app's: a script in it would be seen.)
  // (WebKit's emulation of no network opens no file either; that nothing is asked of a network is seen below in both.)
  const context = await people.newContext({ offline: browserName !== "webkit", viewport: { width: 390, height: 844 } });
  const page = await people.watchedPage(context, "the file");
  const asked = [];
  page.on("request", (request) => asked.push(request.url()));
  await page.goto(pathToFileURL(path.join(folder, "打开我.html")).href);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${ann.displayName}在 Haiyo 的数据`);
  await expect(page.getByText(ann.email, { exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(bo.email);

  await page.getByRole("link", { name: bo.displayName, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(bo.displayName);
  const said = page.locator(".m");
  await expect(said).toHaveCount(3);
  await expect(said.nth(0)).toContainText(`明天见 ${tag}`);
  await expect(said.nth(0)).toHaveClass(/\bmine\b/);
  await expect(said.nth(1)).toContainText(`はい、駅で 🚉 ${tag}`);
  await expect(said.nth(2)).toContainText(`切符 ${tag}.txt`);

  await page.getByRole("link", { name: "返回", exact: true }).click();
  await page.getByRole("link", { name: title, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(page.locator(".m").filter({ hasText: `${HOSTILE} from Cy ${tag}` })).toHaveCount(1);
  await expect(page.locator("img, script")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing is wider than the phone").toBe(true);
  expect(asked.filter((url) => !url.startsWith("file:")), "nothing is asked of a network").toEqual([]);
});
