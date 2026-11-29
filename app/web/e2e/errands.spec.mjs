// Errands (托办), milestone 1, in a real browser against the real service (plan "Integration", I2): two accounts, the model and the
// judgement model being the local stubs (support/model-stub.mjs; support/judge-stub.mjs answers the errand questions as a calibrated
// judge would: `errandAnswer`). Walk 2 on screen: A tells the Agent to pass on what A is allergic to; the card shows the opening whole with
// its countdown; 撤回 once (nothing reaches B); then a second run through — 立即发送 (the footer's three on one line), B gets B's card, Y's answer is in S, X's
// report reaches A as 转述, and the ending line 已办完. At 402×874 and at 360×740, touch. Written to the plan; the integration part 2
// round did not run the browser suite (as instructed): its first run is the controller's. Integration part 5 (its first run timed out
// typing into a conversation it had never opened): every conversation is opened from the list (`openChat`), as on a phone one pane shows
// at a time; the four names are settled as the in-process walk settles them (`settleNames`: a name given this minute is held back from
// matching a recipient for `nameQuarantineDays`, 7 by default); the scripted steps start only once Y's reply to 你好 is stored.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi } from "./support/accounts.mjs";
import { composer, messageList, openChat, sendText } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { settleNames } from "./support/db.mjs";
import { judgeStub } from "./support/judge-stub.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const SIZES = [
  ["402x874", { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
  ["360x740", { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
];
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const ALLERGY = "我对花生和虾过敏";

test.beforeAll(async () => {
  if (!canControlService) return;
  // Errands run as shipped (integration part 3: on, for every owner, the measured thresholds, a 10-second hold); only the Agent social
  // switch, off by default, is turned on.
  await restartService({ SOCIAL: JSON.stringify({ enabled: true }) });
  test.setTimeout(360_000);
  await judgeStub.quiet();
  await modelStub.quiet();
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});
test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local suite's service control (the switches)");
  await modelStub.reset();
  await judgeStub.reset();
});

for (const [size, contextOptions] of SIZES) {
  test(`walk 2 on screen, ${size}: the card whole, the countdown, 撤回, then posted — B's card, Y's answer, X's report, 已办完`, async ({ people }) => {
    test.setTimeout(180_000);
    const ann = await people.member("errA", { displayName: "阿夏", contextOptions });
    const bo = await people.member("errB", { displayName: "小林", contextOptions });
    await befriend(ann, bo);
    const x = await agentApi(ann, { name: "小记" });
    const y = await agentApi(bo, { name: "阿默" });
    expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
    // History on the pair (resolver ruling R-c): A has written in A's own social conversation with Y, so 阿默 by name is strong.
    const added = await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } });
    expect(added.status()).toBe(201);
    const social = (await added.json()).conversationId;
    await sendApi(ann, social, "你好");
    // Y's ordinary reply there takes the stub's default answer; nothing is scripted until it is stored (and the stub is quiet after it).
    await expect
      .poll(
        async () => ((await (await ann.request.get(`/api/conversations/${social}/messages`)).json()).messages ?? []).some((m) => m.senderId === y.id && m.kind === "text"),
        { message: "Y's reply to 你好 in A's social conversation with Y", timeout: 30_000 },
      )
      .toBe(true);
    await modelStub.quiet(4_000);
    // The four names as old as the in-process walk makes them (errands-ring1-walks `settle()`): 阿默 and 小林 given this minute are held
    // back from matching a recipient by name (`fresh`, `nameQuarantineDays` 7) and the ask would ask back (whose) instead of starting.
    expect(await settleNames([ann.id, bo.id, x.id, y.id])).toBe(4);
    expect((await ann.request.post("/api/memory/notes", { data: { text: ALLERGY, vault: true } })).status()).toBe(201);

    // ── First run: the opening shown whole, the countdown, 撤回. Nothing reaches B.
    await modelStub.callTools([{ name: "ask_agent", input: {} }]);
    await modelStub.reply("好，我去跟阿默说。");
    await modelStub.reply(`阿默你好, 我主人${ALLERGY}. 麻烦转告小林, 买食物的时候留意一下.`);
    await ann.page.reload();
    // (A phone shows one pane: the list, then the conversation opened from it.)
    const chat = await openChat(ann.page, "小记");
    await sendText(ann.page, "小记", "让阿默告诉小林我对什么过敏，买食物的时候要注意一下");
    const card = messageList(chat).locator(".errand-card").last();
    await expect(card).toContainText(ALLERGY, { timeout: 30_000 });
    await expect(card).toContainText(/\d+ 秒后发出/);
    await expect(card).toContainText("用到了保险箱里的 1 条");
    expect(await noSideways(ann.page)).toBe(true);
    await card.getByRole("button", { name: "撤回" }).click();
    await expect(messageList(chat)).toContainText("已撤回，没有发出。");
    await bo.page.reload();
    const bChat = await openChat(bo.page, "阿默");
    await expect(messageList(bChat)).not.toContainText("替");

    // ── Second run: 立即发送 instead of waiting out the window; posted at once.
    await modelStub.callTools([{ name: "ask_agent", input: {} }]);
    await modelStub.reply("好，这次直接发。");
    await modelStub.reply(`阿默你好, 我主人${ALLERGY}. 麻烦转告小林.`);
    await modelStub.reply("好的, 我会转告小林, 买菜时避开花生和虾.");
    await modelStub.reply("阿默说会转告小林, 买菜时会避开花生和虾.");
    await sendText(ann.page, "小记", "再让阿默告诉小林我对什么过敏");
    const second = messageList(chat).locator(".errand-card").last();
    await expect(second).toContainText(/\d+ 秒后发出/, { timeout: 30_000 });
    // The held footer on one line: the countdown, 撤回 and 立即发送 share a row (their vertical centres within 2px), measured here.
    const centres = await second.locator(".errand-foot").evaluate((foot) =>
      [foot.querySelector(".errand-countdown"), ...foot.querySelectorAll("button")].map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      }),
    );
    expect(centres).toHaveLength(3);
    expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(2);
    await second.getByRole("button", { name: "立即发送" }).click();
    await expect(second).toContainText("已发给 阿默", { timeout: 5_000 });
    // B's card in B's own conversation with Y. (B's page shows that conversation since the first run — on a phone without the list or the
    // tab bar —, so the list is loaded again and the conversation opened from it.)
    await bo.page.goto("/");
    await openChat(bo.page, "阿默");
    await expect(messageList(bChat)).toContainText("阿夏 的 小记 替 阿夏 来找 阿默 谈一件事", { timeout: 30_000 });
    // X's report to A (转述) and the ending line.
    await expect(messageList(chat)).toContainText("转述", { timeout: 60_000 });
    await expect(messageList(chat)).toContainText("阿默说会转告小林", { timeout: 60_000 });
    await expect(messageList(chat)).toContainText("已办完");
    await expect(composer(chat)).toBeVisible();
    expect(await noSideways(ann.page)).toBe(true);
    expect(await noSideways(bo.page)).toBe(true);
  });
}
