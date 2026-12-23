// Several attachments in one message, STEP-1 ACCEPTANCE: open tabs and the switch (design 2026-12-01 §3 "Switch on" and the table's
// step-1 tab rows, §4.4, §5; §10; T9). albums.spec.mjs covers two tabs uploading at the same time; this one covers what tabs that stay open
// do when the operator turns albums on or off (the restart closes every socket; each tab reads `/api/site` again on its reconnect):
// - two tabs of one account, each holding two staged files with albums off (发送 disabled with the site-limit reason), follow the
//   switch turned on without a reload: both send their albums, which both tabs and the friend see;
// - the switch turned off again: a tab holding two staged files disables 发送 with the reason by itself; one file still goes;
// - a stale tab (its `/api/site` said 10 while the service says 1): its album is refused 409 `albums_unavailable`, nothing is stored, and the
//   whole draft — caption and both chips — returns to its composer with 「暂时不能一次发多个附件，内容都还在」.
// Local mode only: it restarts the local service.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { composer, expectStored, messagesWith, openChat, stageFiles, stagedChips, waitStagedDone } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { png } from "./support/files.mjs";

const picture = (name, w = 64, h = 48) => ({ name, mimeType: "image/png", buffer: png(w, h) });
const pdf = (name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`, "latin1") });
const ONE_FILE_ONLY = "现在一条消息只能带 1 个附件";
const REFILLED = "暂时不能一次发多个附件，内容都还在";
/** A tab reconnects by itself after the restart (its backoff, then the service's start): longer than one expect's default. */
const RECONNECT = { timeout: 60_000 };

const sendButton = (chat) => chat.getByRole("button", { name: "发送", exact: true });
/** The site's answer as the service gives it now. */
const siteSays = async (person) => (await (await person.request.get("/api/site")).json()).attachmentsPerMessage;

test.describe("open tabs and the album switch (local service only)", () => {
  test.afterAll(async () => {
    if (canControlService) await restartService({});
  });

  test("two open tabs follow the switch on their reconnect: off → on, both albums sent and seen; on → off, 发送 disabled again with the reason", async ({ people }) => {
    // (Skipped inside the test: `canControlService` is known only once the run's global setup started the service.)
    test.skip(!canControlService, "restarts the local service with the switch on and off");
    test.setTimeout(240_000);
    await restartService({ ATTACHMENTS_PER_MESSAGE: "1" });
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    await befriend(ann, bo);
    expect(await siteSays(ann)).toBe(1);

    const tab1 = ann.page;
    const tab2 = await people.openApp(ann);
    const chat1 = await openChat(tab1, bo.displayName);
    const chat2 = await openChat(tab2, bo.displayName);
    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);
    const files1 = [picture(`一页图-${tag}.png`), pdf(`一页文-${tag}.pdf`)];
    const files2 = [picture(`二页图-${tag}.png`), pdf(`二页文-${tag}.pdf`)];

    // With albums off each tab stages its own two files, and neither may send them together.
    await stageFiles(tab1, bo.displayName, files1);
    await stageFiles(tab2, bo.displayName, files2);
    for (const chat of [chat1, chat2]) {
      await waitStagedDone(chat, 2);
      await expect(sendButton(chat)).toBeDisabled();
      await expect(chat.locator(".composer")).toContainText(ONE_FILE_ONLY);
    }
    await expect(chat1.locator(".staging-name")).toHaveText(files1.map((f) => f.name));
    await expect(chat2.locator(".staging-name")).toHaveText(files2.map((f) => f.name));

    // The operator turns albums on: the restart closes both tabs' sockets; neither is reloaded.
    await restartService({});
    expect(await siteSays(ann)).toBe(10);
    for (const chat of [chat1, chat2]) {
      await expect(sendButton(chat)).toBeEnabled(RECONNECT);
      await expect(chat.locator(".composer")).not.toContainText(ONE_FILE_ONLY);
    }
    // The chips uploaded before the restart are still each tab's own, done.
    await waitStagedDone(chat1, 2);
    await waitStagedDone(chat2, 2);

    const cap1 = `开关打开后一页-${tag}`;
    const cap2 = `开关打开后二页-${tag}`;
    await composer(chat1).fill(cap1);
    await sendButton(chat1).click();
    await expect(stagedChips(chat1)).toHaveCount(0);
    await composer(chat2).fill(cap2);
    await sendButton(chat2).click();
    await expect(stagedChips(chat2)).toHaveCount(0);
    for (const chat of [chat1, chat2, boChat]) {
      for (const [cap, files] of [
        [cap1, files1],
        [cap2, files2],
      ]) {
        await expectStored(chat, cap);
        const album = messagesWith(chat, cap);
        await expect(album.locator(".album")).toHaveCount(1);
        await expect(album.getByRole("button", { name: `图片 1/1：${files[0].name}`, exact: true })).toBeVisible();
      }
    }

    // Tab 1 stages two more files while albums are on; then the operator turns them off again.
    const more = [picture(`关前图-${tag}.png`), pdf(`关前文-${tag}.pdf`)];
    await stageFiles(tab1, bo.displayName, more);
    await waitStagedDone(chat1, 2);
    await expect(sendButton(chat1)).toBeEnabled();
    await restartService({ ATTACHMENTS_PER_MESSAGE: "1" });
    expect(await siteSays(ann)).toBe(1);
    await expect(chat1.locator(".composer")).toContainText(ONE_FILE_ONLY, RECONNECT);
    await expect(sendButton(chat1)).toBeDisabled();
    // One file still goes, through the single-file route.
    await chat1.getByRole("button", { name: `移除 ${more[1].name}`, exact: true }).click();
    await waitStagedDone(chat1, 1);
    await sendButton(chat1).click();
    await expectStored(chat1, more[0].name);
    await expectStored(boChat, more[0].name);
  });

  test("a stale tab's album (its site said 10, the service says 1): 409 albums_unavailable, nothing stored, the whole draft back in its composer with the line", async ({ people }) => {
    // (Skipped inside the test: `canControlService` is known only once the run's global setup started the service.)
    test.skip(!canControlService, "restarts the local service with the switch on and off");
    test.setTimeout(180_000);
    await restartService({ ATTACHMENTS_PER_MESSAGE: "1" });
    const bo = await people.member("Bo");
    const ann = await people.member("Ann", { open: false });
    await befriend(ann, bo);
    expect(await siteSays(ann)).toBe(1);
    // A tab loaded while albums were on, the switch since turned off and its reconnect's answer not read yet: its site says 10.
    const stale = async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), attachmentsPerMessage: 10 } });
    };
    await ann.context.route("**/api/site", stale);
    ann.page = await people.openApp(ann);
    const chat = await openChat(ann.page, bo.displayName);
    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);
    const files = [picture(`旧页图-${tag}.png`), pdf(`旧页文-${tag}.pdf`)];
    const caption = `旧页的说明-${tag}`;

    await stageFiles(ann.page, bo.displayName, files);
    await waitStagedDone(chat, 2);
    await composer(chat).fill(caption);
    await expect(sendButton(chat)).toBeEnabled();
    await expect(chat.locator(".composer")).not.toContainText(ONE_FILE_ONLY);
    // From now on the tab reads the service's own answer (the refusal makes it ask again).
    await ann.context.unroute("**/api/site", stale);

    const refused = ann.page.waitForResponse((res) => res.request().method() === "POST" && /\/api\/conversations\/[^/]+\/albums$/.test(new URL(res.url()).pathname));
    await sendButton(chat).click();
    const answer = await refused;
    expect([answer.status(), await answer.json()]).toEqual([409, { error: "albums_unavailable" }]);

    // The whole draft is back — the caption and both chips, uploaded — with the line; the site read again says 1.
    await expect(chat).toContainText(REFILLED);
    await expect(composer(chat)).toHaveValue(caption);
    await waitStagedDone(chat, 2);
    await expect(chat.locator(".staging-name")).toHaveText(files.map((f) => f.name));
    await expect(sendButton(chat)).toBeDisabled();
    await expect(chat.locator(".composer")).toContainText(ONE_FILE_ONLY);
    // Nothing was stored: neither tab nor the friend shows the caption as a message.
    await expect(messagesWith(chat, caption)).toHaveCount(0);
    await expect(messagesWith(boChat, caption)).toHaveCount(0);
  });
});
