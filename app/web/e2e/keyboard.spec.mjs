// The chat's header stays on screen with the on-screen keyboard up (a tester's iPhone, 2026-12-04: tapping the message box left only empty background and
// the composer above the keyboard). On iOS the keyboard shrinks the visual viewport, not the layout one, and Safari pans the visible part down to the field:
// the shell is fixed to the visible part (ui/visualViewport.js `screenFrameFor`), so the header is its first row and the list is what gets shorter.
// The keyboard is emulated (support/keyboard.mjs): Chromium at phone sizes with touch, the page's own visualViewport given a height and an offset.
// These guard where the app lays its boxes for a visual viewport — not what iOS paints, nor how Safari itself pans (that needs a real iPhone).
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
import { chatPane, composer, goTo, listRow, openAgentDetail } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { judgeStub } from "./support/judge-stub.mjs";
import { chatFrame, expectChatInVisiblePart, iosKeyboard, safeAreaInsets } from "./support/keyboard.mjs";
import { agentApi, groupApi } from "./support/tools.mjs";

const SIZES = [
  ["402x874", { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
  ["360x740", { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }],
];
/** The iPhone keyboard's height in the tester's shot (letters), and with the emoji / IME candidate bar above it. */
const KEYBOARD = 336;
const WITH_BAR = 380;

const shellStyle = (page) => page.evaluate(() => ({ style: document.querySelector(".app").getAttribute("style") ?? "", keyboard: document.querySelector(".app").hasAttribute("data-keyboard") }));

test.beforeEach(() => {
  test.skip(!canControlService, "needs the local service");
});

for (const [size, PHONE] of SIZES) {
  test(`${size}: a chat with an Agent — the keyboard opens, grows, the page is panned, it closes: the header stays in view, the composer on the keyboard`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: PHONE });
    const page = ann.page;
    const agent = await agentApi(ann, { name: `键盘${uniq(4)}` });
    await page.goto("/");
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await expect(chat).toBeVisible();
    // The header as the tester listed it: back, the name, the model picker, search, the menu.
    for (const label of ["返回列表", "搜索本会话", "会话资料"]) await expect(chat.getByRole("button", { name: label })).toBeVisible();
    const closed = await expectChatInVisiblePart(page, "keyboard closed");
    expect((await shellStyle(page)).style).toBe("");

    // The person taps the message box: it has the focus (and keeps it through every change below).
    await composer(chat).tap();
    await composer(chat).fill("键盘打开时的草稿");
    await iosKeyboard(page, { keyboard: KEYBOARD });
    const open = await expectChatInVisiblePart(page, "keyboard up");
    expect(open.listClient, "the list got shorter by the keyboard").toBeLessThan(closed.listClient - KEYBOARD + 2);
    expect(open.head.top, "the header did not move").toBeCloseTo(closed.head.top, 0);
    expect(await shellStyle(page)).toMatchObject({ keyboard: true });

    // The emoji keyboard / an IME's candidate bar: the keyboard grows; and shrinks back.
    await iosKeyboard(page, { keyboard: WITH_BAR });
    await expectChatInVisiblePart(page, "keyboard with the candidate bar");
    await iosKeyboard(page, { keyboard: KEYBOARD });
    await expectChatInVisiblePart(page, "candidate bar gone");

    // Safari panned the visible part down to the field (the whole keyboard's height, its usual move), or the page had been scrolled before the focus.
    await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
    const panned = await expectChatInVisiblePart(page, "panned by the keyboard's height");
    expect(panned.head.top, "the header followed the visible part down").toBeGreaterThanOrEqual(KEYBOARD - 0.5);
    await iosKeyboard(page, { keyboard: KEYBOARD, pan: 120 });
    await expectChatInVisiblePart(page, "panned 120px");

    await expect(composer(chat)).toBeFocused();
    await expect(composer(chat)).toHaveValue("键盘打开时的草稿");

    // The keyboard closes: the stylesheet's own box again, exactly where it was.
    await iosKeyboard(page, { keyboard: 0, pan: 0 });
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
    const after = await expectChatInVisiblePart(page, "keyboard closed again");
    expect(after.head.top).toBeCloseTo(closed.head.top, 0);
    expect(after.composer.bottom).toBeCloseTo(closed.composer.bottom, 0);
  });
}

test("402x874: a group chat at its newest message stays at the newest when the keyboard shortens the list; the header stays", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const group = await groupApi(ann, [bo, cy]);
  for (let i = 1; i <= 30; i += 1) await sendApi(bo, group.id, `合成测试消息 ${i}`);
  const page = ann.page;
  await page.goto("/");
  await goTo(page, "消息");
  await listRow(page, group.title).first().click();
  const chat = chatPane(page, group.title);
  await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeVisible();
  await expect.poll(async () => (await chatFrame(page)).listAtNewest).toBe(true);
  await composer(chat).tap();
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
  await expectChatInVisiblePart(page, "group, keyboard up and panned");
  await expect.poll(async () => (await chatFrame(page)).listAtNewest, { message: "the newest message is still the last one shown" }).toBe(true);
  await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeInViewport();
  await iosKeyboard(page, { keyboard: 0 });
  await expectChatInVisiblePart(page, "group, keyboard closed");
});

test("a window that itself shrinks for the keyboard (Android Chrome with resizes-content, or before 108) and a desktop window: the shell keeps the stylesheet's box, no frame is written", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  const agent = await agentApi(ann, { name: `安卓${uniq(4)}` });
  await page.goto("/");
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await composer(chat).tap();
  // Android: the layout viewport itself is cut by the keyboard (the visual viewport is all of it).
  await page.setViewportSize({ width: 402, height: 874 - KEYBOARD });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
  await expectChatInVisiblePart(page, "Android, keyboard up");

  const dee = await people.member("Dee", { contextOptions: { viewport: { width: 1280, height: 860 } } });
  const mine = await agentApi(dee, { name: `桌面${uniq(4)}` });
  await dee.page.goto("/");
  await listRow(dee.page, mine.name).first().click();
  await composer(chatPane(dee.page, mine.name)).click();
  expect(await shellStyle(dee.page)).toEqual({ style: "", keyboard: false });
  await expectChatInVisiblePart(dee.page, "desktop");
});

test("402x874 with the notch and the home indicator (47/34px insets): panned by the whole keyboard it is still the keyboard — the composer stands on it, no home-indicator gap (fix round 1, #2)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  const agent = await agentApi(ann, { name: `安全区${uniq(4)}` });
  await page.goto("/");
  await safeAreaInsets(page);
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await expect(chat).toBeVisible();
  // The inset is in force: with the keyboard closed the chat keeps the home indicator's room below the composer.
  const pad = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("section.chat")).paddingBottom));
  expect(await pad()).toBe(34);
  const closed = await chatFrame(page);
  expect(closed.vv.bottom - closed.composer.bottom).toBeCloseTo(34, 0);
  await composer(chat).tap();
  for (const pan of [KEYBOARD, 0, 200]) {
    await iosKeyboard(page, { keyboard: KEYBOARD, pan });
    expect(await pad(), `pan ${pan}: no home-indicator room on the keyboard`).toBe(0);
    await expectChatInVisiblePart(page, `insets, keyboard up, pan ${pan}`);
  }
  await iosKeyboard(page, { keyboard: 0 });
  expect(await pad()).toBe(34);
});

test("Android Chrome's default mode (resizes-visual: the keyboard overlays the layout viewport, only the visual one shrinks): framed exactly like iOS (fix round 1, #1)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  const agent = await agentApi(ann, { name: `覆盖${uniq(4)}` });
  await page.goto("/");
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await composer(chat).tap();
  // innerHeight stays 874 (the layout viewport is not resized); the visual viewport is cut by the keyboard and not panned.
  await iosKeyboard(page, { keyboard: KEYBOARD });
  expect(await shellStyle(page)).toMatchObject({ keyboard: true });
  await expectChatInVisiblePart(page, "Android resizes-visual, keyboard up");
  // Chrome scrolls the visible part to the field as well: the frame follows.
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: 150 });
  await expectChatInVisiblePart(page, "Android resizes-visual, scrolled to the field");
  await iosKeyboard(page, { keyboard: 0 });
  expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
});

// An Agent's social thread (agent_social, the kind an errand's Agent-to-Agent thread is): the visitor's chat with the Agent, and the owner watching it from
// the Agent's page. Needs the Agent social switch, so the service is restarted for these alone. The conversation is made through the API (no message is sent).
test.describe("an Agent's thread", () => {
  test.beforeAll(async () => {
    if (!canControlService) return;
    test.setTimeout(360_000);
    await restartService({ SOCIAL: JSON.stringify({ enabled: true }) });
    await judgeStub.quiet();
  });
  test.afterAll(async () => {
    if (canControlService) await restartService({});
  });

  test("402x874: the visitor's chat with an Agent and the owner watching it — the header stays in view with the keyboard up", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
    const bo = await people.member("Bo", { contextOptions: SIZES[0][1] });
    await befriend(ann, bo);
    const y = await agentApi(bo, { name: `线程${uniq(4)}` });
    expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
    expect((await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } })).status()).toBe(201);

    // The visitor's side.
    await ann.page.goto("/");
    await goTo(ann.page, "通讯录");
    await ann.page.locator(".social-row").filter({ hasText: y.name }).getByRole("button", { name: "聊天" }).click();
    const visit = chatPane(ann.page, y.name);
    await expect(visit.getByTestId("social-note")).toBeVisible();
    await composer(visit).tap();
    await iosKeyboard(ann.page, { keyboard: KEYBOARD, pan: KEYBOARD });
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard up");
    await iosKeyboard(ann.page, { keyboard: 0 });
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard closed");

    // The owner watches the thread from the Agent's page (the Agents section, not the chat list).
    await bo.page.goto("/");
    await openAgentDetail(bo.page, y.name);
    await bo.page.getByRole("tab", { name: "别人" }).click();
    const tab = bo.page.getByRole("region", { name: "Agent 管理" });
    await tab.getByRole("list", { name: `${y.name}和别人的对话` }).getByRole("button").first().click();
    const watched = chatPane(bo.page, `${y.name}和${ann.displayName}`);
    await expect(watched.getByTestId("social-note")).toBeVisible();
    await composer(watched).tap();
    await iosKeyboard(bo.page, { keyboard: KEYBOARD });
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard up");
    await iosKeyboard(bo.page, { keyboard: WITH_BAR, pan: WITH_BAR });
    await expectChatInVisiblePart(bo.page, "the watched thread, candidate bar, panned");
    await iosKeyboard(bo.page, { keyboard: 0 });
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard closed");
  });
});
