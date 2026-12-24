// An errand to a person (替主人去问一位真人好友; docs/design/2026-12-04-errand-to-person.md, Revision 2), task P7a: the browser walk, in a real
// browser against the real service, the model and the judgement model being the local stubs (as errands.spec.mjs). Names: A the owner
// (阿夏), X A's Agent (小记), P the friend asked (小周; P owns no Agent). A tells X 「问问小周周六能不能来」; A's preview card (发给小周,
// @handle · 好友, the countdown, 撤回 / 立即发送); 立即发送; P opens the P–X conversation (S): the question card 「小记替阿夏来问 · 阿夏
// 看得到这里的对话」, the question, the time left, 不回答, and the chip 「回复阿夏的问题」 on by default; P answers with the chip; X's step
// (scripted) is routed done, X's report reaches A in A–X; P's card reads ended; A's card links to S, where A reads the thread with no chip.
// Then: 不回答 (and 撤销), the chip (off, an ordinary message, 回复这个问题, a draft kept across conversations), a reply to a card A has
// ended (refused, the words back), A's answer to X's report, an unreachable P, and the 360px measures with keyboard reach.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, grantPoints } from "./support/accounts.mjs";
import { chatPane, composer, expectStored, listRow, goTo, messageList, messagesWith, openChat, sendText, toList } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { settleNames } from "./support/db.mjs";
import { ERRAND_SETTLED, judgeStub } from "./support/judge-stub.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const PHONE_402 = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const PHONE_360 = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const DESKTOP = { viewport: { width: 1280, height: 860 } };
const PHONE_390 = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const SIZES = [
  ["402x874", PHONE_402],
  ["360x740", PHONE_360],
  ["1280x860", DESKTOP],
];
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** A scripted step's usage: one output token (errands.spec.mjs `SMALL`: the suite's day is 1 point). */
const SMALL = { usage: { input: 20, output: 1 } };

const A_NAME = "阿夏";
const P_NAME = "小周";
const X_NAME = "小记";
/** A's words to X: one friend named, no Agent of that name. */
const ASK = `问问${P_NAME}周六能不能来`;
/** X's opening, as the opening run writes it (scripted). */
const OPENING = `${P_NAME}你好，我是${A_NAME}的 Agent ${X_NAME}。${A_NAME}想问你这周六能不能来？`;
/** P's answer: it closes the matter (the route question then reads X's next post as done: judge-stub.mjs `ERRAND_SETTLED`). */
const ANSWER = `周六可以来，${ERRAND_SETTLED}。`;
/** X's step after P's answer, and X's report to A (one final: P gets none). */
const STEP = `好的，我会告诉${A_NAME}你周六能来。`;
const LATE_ANSWER = "对了，我可能会晚到半小时。";
const LATE_STEP = "好的，我跟阿夏说你会晚半小时到。";
const LATE_REPORT = "小周补充说周六可能会晚到半小时。";
const REPORT = `${P_NAME}说周六可以来。`;

// The page's words (app/web/src/data/errandCopy.js; the service's lines, app/service/src/conversations/system.ts).
const questionHead = (x, a) => `${x}替${a}来问 · ${a}看得到这里的对话`;
const ownerQuestionHead = (x, p) => `${x}替你问${p}`;
const chipText = (a) => `回复${a}的问题`;
const chipRemove = (a) => `取消回复${a}的问题`;
const threadTag = (a) => `${a}的问题`;
const ANSWER_WITHIN = /\d+ (天|小时|分钟)内可以回答/;
/** Task R2 B: A's card to P (and A's banner in S) while P can still answer. */
const OPEN_FOR_P = new RegExp(`${P_NAME}还可以回复，\\d+ (天|小时|分钟)内有效。`);
const QUESTION_ENDED = "这个问题已经结束";
const observerNote = (x, p) => `你在旁观${x}和${p}的对话。你发言时，对方会看到你是主人。`;
/** A's three lines in A–X (the web words them with a space after the name; the service's own sentence has none — either is read). */
const declinedLine = (p) => new RegExp(`${p} ?没有回答。`);
const unreachableLine = (p) => new RegExp(`联系不上 ?${p}，这次已结束。`);
/** How long 不回答 can be taken back before its request goes (app/web/src/data/actions.js `DECLINE_UNDO_MS`). */
const DECLINE_UNDO_MS = 5_000;

test.beforeAll(async () => {
  if (!canControlService) return;
  // As errands.spec.mjs: errands as shipped, the Agent social switch on.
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
  // (A run an earlier test left going — X's step after a reply — must not take this test's scripted steps: wait until the stub is quiet.)
  await modelStub.quiet(3_000);
  await modelStub.reset();
  await judgeStub.reset();
});

/**
 * A (阿夏), P (小周, A's friend; no Agent) and X (小记, A's Agent), A given points for X's steps (errands.spec.mjs). `visitor`: P may also
 * chat with X ordinarily (X's policy lets A's friends in; P has added X) — S then exists before the errand, and P's composer stays once
 * the card is closed. `pOpen: false`: P's page is not opened (the caller installs something on P's context first). `aName`: A's name.
 */
async function threeOf(people, contextOptions, { visitor = false, pOpen = true, aName = A_NAME } = {}) {
  const ann = await people.member("etpA", { displayName: aName, contextOptions });
  const pat = await people.member("etpP", { displayName: P_NAME, contextOptions, open: pOpen });
  const direct = await befriend(ann, pat);
  await grantPoints(ann, "100");
  const x = await agentApi(ann, { name: X_NAME });
  let social = null;
  if (visitor) {
    expect((await ann.request.put(`/api/agents/${x.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
    const added = await pat.request.post("/api/agent-contacts", { data: { agentId: x.id } });
    expect(added.status()).toBe(201);
    social = (await added.json()).conversationId;
  }
  expect(await settleNames([ann.id, pat.id, x.id])).toBe(3);
  return { ann, pat, x, direct, social };
}

/**
 * A asks X (`ask`) in A–X; X's tool call, its acknowledgement and its opening are scripted in the order errands.spec.mjs measured for an
 * Agent errand. Resolves with A–X's pane and A's preview card once it shows the opening whole and its countdown.
 */
async function askAndPreview(ann, { ask = ASK, opening = OPENING, ack = `好，我去问问${P_NAME}。` } = {}) {
  await modelStub.callTools([{ name: "ask_agent", input: {} }], SMALL);
  await modelStub.reply(ack, SMALL);
  await modelStub.reply(opening, SMALL);
  await ann.page.reload();
  const chat = await openChat(ann.page, X_NAME);
  await sendText(ann.page, X_NAME, ask);
  const card = messageList(chat).locator(".errand-card").last();
  await expect(card).toContainText(opening, { timeout: 30_000 });
  await expect(card).toContainText(/\d+ 秒后发出/);
  return { chat, card };
}

/** A's preview card for a friend: 发给{P}, @handle · 好友, its name 托办 · {P} @handle, 撤回 and 立即发送. */
async function expectPersonPreview(card, pat) {
  await expect(card).toContainText(`发给${P_NAME}`);
  await expect(card).toContainText(`@${pat.handle} · 好友`);
  // (The head never calls a friend an Agent; the opening's own words may name X as one.)
  await expect(card.locator(".errand-who")).not.toContainText("Agent");
  await expect(card.getByRole("button", { name: "撤回" })).toBeVisible();
  await expect(card.getByRole("button", { name: "立即发送" })).toBeVisible();
}

/** 立即发送 on A's card; resolves with S's id (from the card's 查看对话 link, `/chat/<id>`). */
async function sendNow(card) {
  await card.getByRole("button", { name: "立即发送" }).click();
  // (Task R2 B: once sent, A's card to a friend says only that P can still reply, and until when.)
  await expect(card).toContainText(OPEN_FOR_P, { timeout: 10_000 });
  await expect(card.getByRole("button", { name: "结束" })).toBeVisible();
  const link = card.getByRole("link", { name: "查看对话" });
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  const id = /\/chat\/([^/?#]+)/.exec(href ?? "")?.[1];
  expect(id, "A's card links to S").toBeTruthy();
  return id;
}

/** P's page loaded again, S (titled X's name) opened from the list; resolves with S's pane and the question card (open, by its name). */
/** With E2E_SHOTS set (a folder), the walk saves what each person sees — for the owner to look at; never in CI. */
async function shot(page, size, name) {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${size}-${name}.png` });
}

async function openQuestion(pat, aName = A_NAME) {
  await pat.page.goto("/");
  const chat = await openChat(pat.page, X_NAME);
  const card = chat.getByRole("group", { name: questionHead(X_NAME, aName) });
  await expect(card).toBeVisible({ timeout: 30_000 });
  return { chat, card };
}

/** The composer's chip of S (P's), and its ×. */
const chipOf = (chat) => chat.locator(".errand-reply-chip");

/** S's messages as `person` reads them (the service's history). */
async function historyOf(person, conversationId) {
  const res = await person.request.get(`/api/conversations/${conversationId}/messages`);
  expect(res.status()).toBe(200);
  return (await res.json()).messages ?? [];
}

/** `locator`'s box lies inside the viewport, across (and, `down`, from top to bottom once scrolled to). */
async function insideViewport(page, locator, what, { down = true } = {}) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  const { width, height } = page.viewportSize();
  expect(box, `${what} is drawn`).not.toBeNull();
  expect(box.x, `${what}: left edge inside`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what}: right edge inside ${width}`).toBeLessThanOrEqual(width + 0.5);
  if (down) {
    expect(box.y, `${what}: top inside`).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, `${what}: bottom inside ${height}`).toBeLessThanOrEqual(height + 0.5);
  }
}

/**
 * Presses `key` (Tab, or Shift+Tab to go back) until `locator` has the focus (at most `max` presses); fails when it never does. From the
 * box, going back reaches the chip's × (just above it) and then the last message's buttons — the question card's — before anything else.
 */
async function tabTo(page, locator, what, key = "Shift+Tab", max = 40) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(key);
    if (await locator.evaluate((el) => el === document.activeElement).catch(() => false)) return;
  }
  throw new Error(`${what} was never reached by ${key} (${max} presses)`);
}

// ── 1. The walk, at each width.
for (const [size, contextOptions] of SIZES) {
  test(`the walk, ${size}: A's preview for a friend, 立即发送, P's question card and chip, P answers, X's step settles it, A reads the report; P's card ended; A reads S with no chip`, async ({ people }) => {
    test.setTimeout(180_000);
    const { ann, pat } = await threeOf(people, contextOptions);

    // ── A's preview card for a friend.
    const { chat, card } = await askAndPreview(ann);
    await expectPersonPreview(card, pat);
    await shot(ann.page, size, "1-a-preview");
    expect(await noSideways(ann.page)).toBe(true);
    // The steps after P's answer, scripted before it is sent: X's step, then X's final (its report to A).
    await modelStub.reply(STEP, SMALL);
    await modelStub.reply(REPORT, SMALL);
    const s = await sendNow(card);

    // ── P: the question card, the time left, 不回答, the chip on by default.
    const { chat: pChat, card: question } = await openQuestion(pat);
    await expect(question).toContainText(`${X_NAME}替${A_NAME}来问`);
    await expect(question).toContainText(`${A_NAME}看得到这里的对话`);
    await expect(question).toContainText(OPENING);
    await expect(question).toContainText(ANSWER_WITHIN);
    await expect(question.getByRole("button", { name: "不回答" })).toBeVisible();
    await expect(chipOf(pChat)).toContainText(chipText(A_NAME));
    // (Nothing but the answer can be sent here: the chip has no × to take it off.)
    await expect(pChat.getByRole("button", { name: chipRemove(A_NAME) })).toHaveCount(0);
    // (The chip is on: the card does not offer 回复这个问题.)
    await expect(question.getByRole("button", { name: "回复这个问题" })).toHaveCount(0);
    expect(await noSideways(pat.page)).toBe(true);
    await shot(pat.page, size, "2-p-question");

    // ── P answers with the chip: the message carries the thread's tag.
    await sendText(pat.page, X_NAME, ANSWER);
    await expect(messagesWith(pChat, ANSWER).locator(".tag", { hasText: threadTag(A_NAME) })).toBeVisible();
    expect((await historyOf(pat, s)).find((m) => m.text === ANSWER)?.errandReplyOf, "P's answer is tagged with the errand").toBeTruthy();

    // ── X's step is routed done; X's report reaches A in A–X. (One life §6: the route settles nothing — A's card stays open, says P can
    // reply and until when, with 结束; no 已办完.)
    await expect
      .poll(async () => (await judgeStub.requests()).some((r) => r.answer?.answers?.next?.choice === "done"), { message: "X's step routed done", timeout: 60_000 })
      .toBe(true);
    await expect(messageList(chat)).toContainText(REPORT, { timeout: 60_000 });
    await expect(card).toContainText(OPEN_FOR_P);
    await expect(card.getByRole("button", { name: "结束" })).toBeVisible();
    await expect(messageList(chat)).not.toContainText("已办完");
    await shot(ann.page, size, "3-a-report");
    // X's step was posted in S, tagged; nothing was posted there for X's report (A's own chat only).
    const thread = await historyOf(pat, s);
    expect(thread.find((m) => m.text === STEP)?.errandReplyOf, "X's step in S is tagged").toBeTruthy();
    expect(thread.some((m) => m.text === REPORT)).toBe(false);

    // ── P's card after X's post: still open (one life, design 2026-12-08 §6: a card is open until its one close, whatever X's post
    // routed) — answerable, the chip on, and 不回答 still offered while it is open.
    // (Loaded again so the state is S's as the service has it now, whatever the socket brought before.)
    await pat.page.goto("/");
    const pChatAgain = await openChat(pat.page, X_NAME);
    const settled = pChatAgain.getByRole("group", { name: questionHead(X_NAME, A_NAME) });
    await expect(settled).toContainText(ANSWER_WITHIN, { timeout: 30_000 });
    await expect(settled).not.toContainText(QUESTION_ENDED);
    await expect(settled.getByRole("button", { name: "不回答" })).toBeVisible();
    await expect(chipOf(pChatAgain)).toContainText(chipText(A_NAME));
    await expect(messagesWith(pChatAgain, STEP)).toHaveCount(1);
    // P says one more thing later: X answers, and A reads a further report in A–X.
    await modelStub.reply(LATE_STEP, SMALL);
    await modelStub.reply(LATE_REPORT, SMALL);
    await sendText(pat.page, X_NAME, LATE_ANSWER);
    await expect(messagesWith(pChatAgain, LATE_STEP)).toHaveCount(1, { timeout: 60_000 });
    await expect(messageList(chat)).toContainText(LATE_REPORT, { timeout: 60_000 });
    await shot(pat.page, size, "4-p-ended");

    // ── A's card links to S; A reads the thread there as an observer: the card as A reads it, P's answer tagged 你的问题, no chip.
    await card.getByRole("link", { name: "查看对话" }).click();
    const watched = chatPane(ann.page, `${X_NAME}和${P_NAME}`);
    await expect(watched).toBeVisible();
    await expect(watched.getByTestId("social-note")).toHaveText(observerNote(X_NAME, P_NAME));
    await expect(watched.getByRole("group", { name: ownerQuestionHead(X_NAME, P_NAME) })).toBeVisible();
    await expect(messagesWith(watched, ANSWER).locator(".tag", { hasText: "你的问题" })).toBeVisible();
    await expect(messageList(watched)).toContainText(STEP);
    await expect(chipOf(watched)).toHaveCount(0);
    await shot(ann.page, size, "5-a-watching");
    await expect(watched.getByRole("button", { name: "不回答" })).toHaveCount(0);
    expect(await noSideways(ann.page)).toBe(true);
    expect(await noSideways(pat.page)).toBe(true);
    expect((await modelStub.state()).pending).toBe(0);
  });
}

// ── 2. 不回答: closed at once with 撤销; after it passes A reads 「{P}没有回答。」. And 撤销: open again, nothing sent.
test("不回答, 402x874: the card closes at once with 撤销; once the window passes the request goes, the card is ended and A reads that P did not answer", async ({ people }) => {
  test.setTimeout(150_000);
  const { ann, pat } = await threeOf(people, PHONE_402);
  const { chat, card } = await askAndPreview(ann);
  await sendNow(card);
  const { card: question } = await openQuestion(pat);

  const declined = pat.page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/errands\/[^/]+\/decline$/.test(new URL(r.url()).pathname), {
    timeout: DECLINE_UNDO_MS + 15_000,
  });
  await question.getByRole("button", { name: "不回答" }).click();
  // At once, before any request: 已选择不回答 and 撤销 (the focus on it); 不回答 is gone.
  await expect(question).toContainText("已选择不回答");
  await expect(question.getByRole("button", { name: "撤销" })).toBeFocused();
  await expect(question.getByRole("button", { name: "不回答" })).toHaveCount(0);
  expect((await declined).status()).toBe(200);
  await expect(question).toContainText(QUESTION_ENDED, { timeout: 15_000 });
  await expect(question.getByRole("button")).toHaveCount(0);
  // A reads it in A–X.
  await expect(messageList(chat)).toContainText(declinedLine(P_NAME), { timeout: 30_000 });
});

test("不回答 then 撤销, 402x874: the card is open again with 不回答 focused, and nothing is sent", async ({ people }) => {
  test.setTimeout(150_000);
  const { ann, pat } = await threeOf(people, PHONE_402);
  const { chat, card } = await askAndPreview(ann);
  await sendNow(card);
  const declines = [];
  pat.page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/errands\/[^/]+\/decline$/.test(new URL(r.url()).pathname)) declines.push(r.url());
  });
  const { card: question } = await openQuestion(pat);
  await question.getByRole("button", { name: "不回答" }).click();
  await question.getByRole("button", { name: "撤销" }).click();
  await expect(question.getByRole("button", { name: "不回答" })).toBeFocused();
  await expect(question).toContainText(ANSWER_WITHIN);
  await expect(question).not.toContainText("已选择不回答");
  // Nothing goes once the window would have passed. (An absence has no event to wait on: the one fixed wait of this spec.)
  await pat.page.waitForTimeout(DECLINE_UNDO_MS + 1_500);
  expect(declines).toEqual([]);
  await expect(question.getByRole("button", { name: "不回答" })).toBeVisible();
  await expect(messageList(chat)).not.toContainText(declinedLine(P_NAME));
});

// ── 3. The chip.
test("the chip, 402x874: removed, P's message is ordinary (not of the thread); 回复这个问题 brings it back; a draft keeps its destination across conversations", async ({ people }) => {
  test.setTimeout(150_000);
  // P may chat with X ordinarily (X lets A's friends in; P added X): an untagged message is then an ordinary visitor's message.
  const { ann, pat, social } = await threeOf(people, PHONE_402, { visitor: true });
  const { card } = await askAndPreview(ann);
  const s = await sendNow(card);
  expect(s).toBe(social);
  const { chat, card: question } = await openQuestion(pat);
  await expect(chipOf(chat)).toContainText(chipText(A_NAME));

  // × takes the chip off (the focus goes to the box); the card offers 回复这个问题.
  await chat.getByRole("button", { name: chipRemove(A_NAME) }).click();
  await expect(chipOf(chat)).toHaveCount(0);
  await expect(composer(chat)).toBeFocused();
  await expect(question.getByRole("button", { name: "回复这个问题" })).toBeVisible();

  // An ordinary message: stored without the tag, no errandReplyOf at the service (so no step of X's is queued for it: only a tagged reply
  // queues one). X's ordinary visitor reply may follow (the stub's default answer); it is no thread message either.
  const ordinary = "顺便问一下，你平时都帮阿夏做什么？";
  await sendText(pat.page, X_NAME, ordinary);
  await expect(messagesWith(chat, ordinary).locator(".tag", { hasText: threadTag(A_NAME) })).toHaveCount(0);
  const stored = (await historyOf(pat, s)).find((m) => m.text === ordinary);
  expect(stored, "P's ordinary message is stored").toBeTruthy();
  expect(stored.errandReplyOf).toBeUndefined();
  // (Nothing of X's after the opening is of the thread.)
  expect((await historyOf(pat, s)).filter((m) => m.errandReplyOf && m.text !== OPENING && m.senderId !== pat.id)).toEqual([]);

  // 回复这个问题 puts the chip back and the focus in the box.
  await question.getByRole("button", { name: "回复这个问题" }).click();
  await expect(chipOf(chat)).toContainText(chipText(A_NAME));
  await expect(composer(chat)).toBeFocused();
  await expect(question.getByRole("button", { name: "回复这个问题" })).toHaveCount(0);

  // A draft with the chip survives switching to P's direct chat with A and back: the words and their destination.
  const draft = "周六应该可以";
  await composer(chat).fill(draft);
  await toList(pat.page);
  await openChat(pat.page, A_NAME);
  await toList(pat.page);
  const back = await openChat(pat.page, X_NAME);
  await expect(composer(back)).toHaveValue(draft);
  await expect(chipOf(back)).toContainText(chipText(A_NAME));
  // Sent: it is of the thread (tagged), as its chip said.
  await back.getByRole("button", { name: "发送", exact: true }).click();
  await expectStored(back, draft);
  await expect(messagesWith(back, draft).locator(".tag", { hasText: threadTag(A_NAME) })).toBeVisible();
  expect((await historyOf(pat, s)).find((m) => m.text === draft)?.errandReplyOf).toBeTruthy();
  // (X's step after it takes the stub's default answer; nothing more is asserted of it here. The next test waits for the stub's quiet.)
});

// ── 4. Closed: A ends the errand while P has typed a reply.
test("closed, 402x874: A ends the errand while P has typed a reply; P's send is refused errand_closed, the words stay in the box, 「这个问题已经结束」", async ({ people }) => {
  test.setTimeout(150_000);
  // P chats with X ordinarily too, so P's composer stays once the card is closed (without it the conversation reads closed to P).
  const { ann, pat } = await threeOf(people, PHONE_402, { visitor: true, pOpen: false });
  // P's socket is held at a gate while A ends the errand: P's page must not hear of the ending before P sends (else the card closes on
  // P's screen first and the send goes as an ordinary message — the other path, not this one).
  const gate = { hold: false, held: [], page: null };
  await pat.context.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    gate.page = ws;
    server.onMessage((m) => (gate.hold ? gate.held.push(m) : ws.send(m)));
    ws.onMessage((m) => server.send(m));
  });
  pat.page = await people.openApp(pat);

  const { card } = await askAndPreview(ann);
  const s = await sendNow(card);
  const { chat, card: question } = await openQuestion(pat);
  await expect(chipOf(chat)).toContainText(chipText(A_NAME));
  const words = "周六我可以，几点？";
  await composer(chat).fill(words);

  // A ends it from S (the banner's 结束).
  gate.hold = true;
  await card.getByRole("link", { name: "查看对话" }).click();
  const watched = chatPane(ann.page, `${X_NAME}和${P_NAME}`);
  await expect(watched).toBeVisible();
  const ended = ann.page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/errands\/[^/]+\/end$/.test(new URL(r.url()).pathname));
  await watched.getByTestId("errand-banner").getByRole("button", { name: "结束" }).click();
  expect((await ended).status()).toBe(200);

  // P sends: refused, the words back in the box, the line under it, the chip gone, the card ended; nothing stored.
  const refused = pat.page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${s}/messages`);
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  const answer = await refused;
  expect(answer.status()).toBe(409);
  expect((await answer.json()).error).toBe("errand_closed");
  await expect(composer(chat)).toHaveValue(words);
  await expect(chat.locator(".composer").getByRole("status").filter({ hasText: QUESTION_ENDED })).toBeVisible();
  await expect(chipOf(chat)).toHaveCount(0);
  await expect(question).toContainText(QUESTION_ENDED);
  await expect(question.getByRole("button")).toHaveCount(0);
  await expect(messageList(chat).locator("li.msg").filter({ hasText: words })).toHaveCount(0);
  expect((await historyOf(pat, s)).some((m) => m.text === words)).toBe(false);

  // The gate opens again (what was held is delivered).
  gate.hold = false;
  for (const m of gate.held.splice(0)) gate.page?.send(m);
});

// ── 4b. The same where the question is all P and X have: there is no box once it is over.
for (const [size, contextOptions] of [
  ["390x844", PHONE_390],
  ["1100x860", { viewport: { width: 1100, height: 860 } }],
]) {
  test(`an answer half written, ${size}: A ends the question, and P's words stay to be read; A's next question is answered by writing and 发送; 「发给${A_NAME}」 takes the words to their own chat, not sent`, async ({ people }) => {
    test.setTimeout(180_000);
    const { ann, pat, direct } = await threeOf(people, contextOptions);
    const kept = (chat) => chat.getByRole("textbox", { name: "没有发出去的话" });
    const unsent = (chat) => chat.locator(".composer").getByRole("status");
    const { card } = await askAndPreview(ann);
    const s = await sendNow(card);
    const { chat } = await openQuestion(pat);
    const words = "周六我可以，几点？";
    await composer(chat).fill(words);
    await card.getByRole("button", { name: "结束" }).click();
    await expect(kept(chat)).toHaveValue(words, { timeout: 30_000 });
    await expect(unsent(chat)).toHaveText(`${QUESTION_ENDED}，这段话没有发出去。`);
    await insideViewport(pat.page, chat.getByRole("button", { name: `发给${A_NAME}` }), `发给${A_NAME}`);
    expect(await noSideways(pat.page)).toBe(true);
    await shot(pat.page, size, "6-p-words-kept");

    // A asks again: P's box is there with the words, for the question open now; nothing is said of the one that is over.
    await toList(ann.page);
    const again = await askAndPreview(ann, { ask: `问问${P_NAME}周日能不能来`, opening: `${P_NAME}你好，${A_NAME}想问你周日能不能来？` });
    await sendNow(again.card);
    await expect(composer(chat)).toHaveValue(words, { timeout: 30_000 });
    await expect(chipOf(chat)).toContainText(chipText(A_NAME));
    await expect(chat.locator(".composer")).not.toContainText(QUESTION_ENDED);
    await shot(pat.page, size, "7-p-next-question");
    await modelStub.reply(STEP, SMALL);
    await modelStub.reply(REPORT, SMALL);
    await sendText(pat.page, X_NAME, ANSWER);
    expect((await historyOf(pat, s)).find((m) => m.text === ANSWER)?.errandReplyOf, "P's answer is the second question's").toBeTruthy();
    await expect(messageList(again.chat)).toContainText(REPORT, { timeout: 60_000 });

    // Ended over words once more: they go on to P's own chat with A, in its box and not sent.
    await composer(chat).fill(words);
    await again.card.getByRole("button", { name: "结束" }).click();
    await chat.getByRole("button", { name: `发给${A_NAME}` }).click();
    const own = chatPane(pat.page, A_NAME);
    await expect(composer(own)).toHaveValue(words);
    await shot(pat.page, size, "8-p-own-chat");
    expect((await historyOf(pat, direct)).some((m) => m.text === words)).toBe(false);

    // That it is over is said once: to A on the card (not again in a line under it), to P on the question with what to do next where the box
    // was, and to A who looks at P's conversation in the banner under it.
    await expect(again.card.locator(".errand-foot-state")).toHaveText("已结束。");
    await expect(messageList(again.chat).getByText("已结束。", { exact: true })).toHaveCount(2); // (The two cards.)
    await shot(ann.page, size, "9-a-ended");
    await toList(pat.page);
    const over = await openChat(pat.page, X_NAME);
    await expect(messageList(over).locator(".errand-question").last()).toContainText(QUESTION_ENDED);
    await expect(over.locator(".composer")).toContainText(`想接着聊，可以直接找${A_NAME}。`);
    await insideViewport(pat.page, over.getByRole("button", { name: "发消息" }), "发消息");
    await expect(over.locator(".notice-pause")).toHaveCount(0);
    await shot(pat.page, size, "10-p-over");
    await again.card.getByRole("link", { name: "查看对话" }).click();
    const watched = chatPane(ann.page, `${X_NAME}和${P_NAME}`);
    await expect(watched.getByTestId("errand-banner")).toContainText("已结束。");
    await expect(watched.locator(".notice-pause")).toHaveCount(0);
    await shot(ann.page, size, "11-a-watches");
  });
}

// ── 5. A's reply to X's report, with no name.
test("A's reply to the report, 402x874: 「那就改到周日」 under X's report is a supplement on the same card, with its own preview there", async ({ people }) => {
  test.setTimeout(180_000);
  const { ann, pat } = await threeOf(people, PHONE_402);
  const { chat, card } = await askAndPreview(ann);
  await modelStub.reply(STEP, SMALL);
  await modelStub.reply(REPORT, SMALL);
  const s = await sendNow(card);
  await openQuestion(pat);
  await sendText(pat.page, X_NAME, ANSWER);
  await expect(messageList(chat)).toContainText(REPORT, { timeout: 60_000 });
  // (One life §6: whatever X's post routed, the card stays open to P — no 已办完.)
  await expect(card).toContainText(OPEN_FOR_P);
  await modelStub.quiet(3_000);

  // A answers the report, naming nobody. The continuation question reads it as an answer (judge-stub.mjs `ERRAND_ANSWERS`). (Task R3 A1,
  // tester's s07; one life §2: the open card is A's one reply target to P — so A's answer is a SUPPLEMENT on that card; never a second
  // card telling A that P can still reply. Only a card really closed would start a new errand.)
  const again = `${P_NAME}你好，${A_NAME}想把时间改到周日，可以吗？`;
  await modelStub.callTools([{ name: "ask_agent", input: {} }], SMALL);
  await modelStub.reply(`好，我去跟${P_NAME}说改到周日。`, SMALL);
  await modelStub.reply(again, SMALL);
  const cards = messageList(chat).locator(".errand-card");
  const before = await cards.count();
  await sendText(ann.page, X_NAME, "那就改到周日");
  await expect
    .poll(async () => (await judgeStub.requests()).some((r) => r.answer?.answers?.continues?.choice === "answer"), { message: "A's words read as an answer to the report", timeout: 30_000 })
    .toBe(true);
  // The supplement's own preview, on the same card: X's words, the countdown, 撤回 and 立即发送. No new card.
  const supplement = card.locator(".errand-supplement");
  await expect(supplement).toContainText(again, { timeout: 30_000 });
  await expect(supplement).toContainText(/\d+ 秒后发出/);
  await expect(supplement.getByRole("button", { name: "撤回" })).toBeVisible();
  await expect(supplement.getByRole("button", { name: "立即发送" })).toBeVisible();
  await expect(cards).toHaveCount(before);
  await expect(card).toContainText(OPEN_FOR_P);
  // Withdrawn: nothing more reaches P; the card stays as it was (P can still answer it).
  await supplement.getByRole("button", { name: "撤回" }).click();
  await expect(card.locator(".errand-supplement")).toHaveCount(0);
  await expect(card).toContainText(OPEN_FOR_P);
  expect((await historyOf(pat, s)).some((m) => m.text === again)).toBe(false);
});

// ── 6. Unreachable: P blocks X before the post.
test("unreachable, 402x874: P blocks X while A's card waits; A reads that P cannot be reached, and P sees nothing", async ({ people }) => {
  test.setTimeout(150_000);
  const { ann, pat, x } = await threeOf(people, PHONE_402);
  const { chat, card } = await askAndPreview(ann);
  // During the preview window: P blocks X (no reason is ever given to A).
  const blocked = await pat.request.put(`/api/blocks/${x.id}`);
  expect(blocked.ok(), await blocked.text()).toBe(true);
  // The card ends without a post (by the block itself, or at the post's reach check when the window passes).
  await expect(messageList(chat)).toContainText(unreachableLine(P_NAME), { timeout: 30_000 });
  await expect(card).not.toContainText(OPEN_FOR_P);
  // P: no conversation with X, nothing of the question.
  await pat.page.goto("/");
  await goTo(pat.page, "消息");
  await expect(listRow(pat.page, X_NAME)).toHaveCount(0);
  await expect(pat.page.getByText(OPENING)).toHaveCount(0);
});

// ── 7. 360px: nothing clipped (long names, a long question); keyboard reach of the chip's × and 不回答.
test("360x740: the question card, the chip and the buttons inside the viewport with long names and a long question; the chip's × and 不回答 reached by keyboard", async ({ people }) => {
  test.setTimeout(150_000);
  const longA = "阿夏阿夏阿夏阿夏阿夏阿夏";
  const longQuestion = `${P_NAME}你好，我是${longA}的 Agent ${X_NAME}。${longA}想问你这周六下午三点能不能来家里一起吃饭、顺便帮忙把书架搬到阳台上去，如果不方便的话也没关系，告诉我一声就好。`;
  // (P may also chat with X ordinarily: only then can the chip be taken off.)
  const { ann, pat } = await threeOf(people, PHONE_360, { aName: longA, visitor: true });
  const { card } = await askAndPreview(ann, { opening: longQuestion });
  // A's card at 360: its buttons inside.
  await insideViewport(ann.page, card, "A's preview card", { down: false });
  await insideViewport(ann.page, card.getByRole("button", { name: "撤回" }), "撤回");
  await insideViewport(ann.page, card.getByRole("button", { name: "立即发送" }), "立即发送");
  await sendNow(card);

  const { chat, card: question } = await openQuestion(pat, longA);
  await expect(question).toContainText(longQuestion);
  await insideViewport(pat.page, question, "P's question card", { down: false });
  await insideViewport(pat.page, question.getByRole("button", { name: "不回答" }), "不回答");
  const chip = chipOf(chat);
  const remove = chat.getByRole("button", { name: chipRemove(longA) });
  await insideViewport(pat.page, chip, "the chip");
  await insideViewport(pat.page, remove, "the chip's ×");
  await insideViewport(pat.page, chat.getByRole("button", { name: "发送", exact: true }), "发送");
  // The chip's words end in an ellipsis rather than pushing the × out: the text box is no wider than the chip.
  const fits = await chip.evaluate((el) => {
    const text = el.querySelector("span");
    const c = el.getBoundingClientRect();
    const t = text.getBoundingClientRect();
    return t.right <= c.right + 0.5 && t.left >= c.left - 0.5;
  });
  expect(fits, "the chip's words stay inside the chip").toBe(true);
  // The footer: the time left and 不回答 on one row (their vertical centres within 2px), as A's held footer is measured.
  const centres = await question.locator(".errand-foot").evaluate((foot) =>
    [foot.querySelector(".errand-foot-state"), ...foot.querySelectorAll("button")].map((el) => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2;
    }),
  );
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(2);
  expect(await noSideways(pat.page)).toBe(true);

  // Keyboard: the chip's × by Tab, named for a screen reader; Enter takes the chip off and the box has the focus.
  await expect(remove).toHaveAccessibleName(chipRemove(longA));
  await composer(chat).focus();
  await tabTo(pat.page, remove, "the chip's ×");
  await pat.page.keyboard.press("Enter");
  await expect(chipOf(chat)).toHaveCount(0);
  await expect(composer(chat)).toBeFocused();
  // 不回答 by Tab; Enter closes the card with 撤销 focused; Enter on 撤销 opens it again with 不回答 focused (nothing sent: 撤销 within the
  // window).
  const decline = question.getByRole("button", { name: "不回答" });
  await tabTo(pat.page, decline, "不回答");
  await pat.page.keyboard.press("Enter");
  const undo = question.getByRole("button", { name: "撤销" });
  await expect(undo).toBeFocused();
  await pat.page.keyboard.press("Enter");
  await expect(decline).toBeFocused();
  await expect(question).toContainText(ANSWER_WITHIN);
});
