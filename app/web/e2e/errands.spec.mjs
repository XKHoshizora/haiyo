// Errands (托办), milestone 1, in a real browser against the real service (plan "Integration", I2): two accounts, the model and the
// judgement model being the local stubs (support/model-stub.mjs; support/judge-stub.mjs answers the errand questions as a calibrated
// judge would: `errandAnswer`). Walk 2 on screen: A tells the Agent to pass on what A is allergic to; the card shows the opening whole with
// its countdown; 撤回 once (nothing reaches B); then a second run through — 立即发送 (the footer's three on one line), B gets B's card, Y's answer is in S, X's
// report reaches A as 转述, and the ending line 已办完. Milestone 2 (2026-12-05): after Y's answer X takes a step, the route judge reads it
// as done, the thread settles; B's card says 已谈完 and Y's end report reaches B. The scripted steps report one output token each
// (`SMALL`): the suite's day is 1 point (system.mjs), which milestone 2's extra runs would otherwise use up, and the control cannot raise
// FREE_DAILY_POINTS for one spec (its ADJUSTABLE list does not carry it). At 402×874 and at 360×740, touch. Written to the plan; the integration part 2
// round did not run the browser suite (as instructed): its first run is the controller's. Integration part 5 (its first run timed out
// typing into a conversation it had never opened): every conversation is opened from the list (`openChat`), as on a phone one pane shows
// at a time; the four names are settled as the in-process walk settles them (`settleNames`; since 2026-12-05 no name is held back from
// matching, so this only keeps the two walks alike); the scripted steps start only once Y's reply to 你好 is stored.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, grantPoints, sendApi } from "./support/accounts.mjs";
import { composer, messageList, openChat, sendText } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { settleNames } from "./support/db.mjs";
import { ERRAND_SETTLED, judgeStub } from "./support/judge-stub.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const SIZES = [
  ["402x874", { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
  ["360x740", { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
];
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const ALLERGY = "我对花生和虾过敏";
/** A scripted step's usage: one output token, so a reply costs about 0.01 of the suite's 1-point day (DEFAULT_USAGE's 10 cost 0.1). */
const SMALL = { usage: { input: 20, output: 1 } };
/** What each side's final report says in the walk (one text for both). */
const REPORT = "说定了: 买菜时会避开花生和虾.";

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
  test(`walk 2 on screen, ${size}: the card whole, the countdown, 撤回, then posted — B's card, Y's answer, X's step settles it, X's report, 已办完, 已谈完 and Y's report`, async ({ people }) => {
    test.setTimeout(180_000);
    const ann = await people.member("errA", { displayName: "阿夏", contextOptions });
    const bo = await people.member("errB", { displayName: "小林", contextOptions });
    await befriend(ann, bo);
    // Milestone 2: X takes a further step only while A's points cover that step and one final page at their largest (limits.ts
    // `stepCovered`; with the stub's prices about 17 points) — far above the suite's 1-point day, so A is given points for it.
    await grantPoints(ann, "100");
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
    // The four names as old as the in-process walk makes them (errands-ring1-walks `settle()`). Not needed for matching any more (the
    // 7-day rename rule was removed 2026-12-05); kept so both walks see the same rows.
    expect(await settleNames([ann.id, bo.id, x.id, y.id])).toBe(4);
    expect((await ann.request.post("/api/memory/notes", { data: { text: ALLERGY, vault: true } })).status()).toBe(201);

    // ── First run: the opening shown whole, the countdown, 撤回. Nothing reaches B.
    await modelStub.callTools([{ name: "ask_agent", input: {} }], SMALL);
    await modelStub.reply("好，我去跟阿默说。", SMALL);
    await modelStub.reply(`阿默你好, 我主人${ALLERGY}. 麻烦转告小林, 买食物的时候留意一下.`, SMALL);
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

    // ── Second run: 立即发送 instead of waiting out the window; posted at once. Then milestone 2's thread: Y answers (its answer closes the
    // matter: ERRAND_SETTLED), X takes a step, the route judge reads it as done (judge-stub.mjs), the thread settles, both sides report.
    // The model calls in the order the service makes them (measured by running it).
    await modelStub.callTools([{ name: "ask_agent", input: {} }], SMALL);
    await modelStub.reply("好，这次直接发。", SMALL);
    await modelStub.reply(`阿默你好, 我主人${ALLERGY}. 麻烦转告小林.`, SMALL);
    await modelStub.reply(`好的, 我会转告小林, 买菜时避开花生和虾. ${ERRAND_SETTLED}.`, SMALL);
    await modelStub.reply("谢谢阿默, 那就拜托了.", SMALL);
    // The two finals are queued in one commit and either may be claimed first (measured: Y's was): both are scripted the same text.
    await modelStub.reply(REPORT, SMALL);
    await modelStub.reply(REPORT, SMALL);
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
    // X's step routed done: the route question answered `done` (the post after Y's closing answer).
    await expect
      .poll(async () => (await judgeStub.requests()).some((r) => r.answer?.answers?.next?.choice === "done"), { message: "X's step routed done", timeout: 60_000 })
      .toBe(true);
    // X's report to A (转述, its text) and the ending line.
    await expect(messageList(chat)).toContainText("转述", { timeout: 60_000 });
    await expect(messageList(chat)).toContainText(REPORT, { timeout: 60_000 });
    await expect(messageList(chat)).toContainText("已办完");
    await expect(composer(chat)).toBeVisible();
    // B's side. (B's page shows that conversation since the first run — on a phone without the list or the tab bar —, so the list is loaded
    // again and the conversation opened from it.) B's card by its header's two lines, each on its own (an open card also carries the whole
    // sentence for a screen reader; a settled one only the two lines), then 已谈完; Y's end report under its label, with its text.
    await bo.page.goto("/");
    await openChat(bo.page, "阿默");
    const bCard = messageList(bChat).locator(".errand-received-card").last();
    await expect(bCard).toContainText("阿夏 的 小记", { timeout: 30_000 });
    await expect(bCard).toContainText("替 阿夏 来找 阿默 谈一件事");
    await expect(bCard).toContainText("已谈完", { timeout: 60_000 });
    await expect(messageList(bChat)).toContainText("转述 · 阿夏 的 小记 来谈的事", { timeout: 60_000 });
    await expect(messageList(bChat)).toContainText(REPORT);
    expect(await noSideways(ann.page)).toBe(true);
    expect(await noSideways(bo.page)).toBe(true);
    // Every scripted step was taken.
    expect((await modelStub.state()).pending).toBe(0);
  });
}
